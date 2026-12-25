//! Agent passkeys (PLAN R10; latch docs/SEAM.md, Passkeys and WebAuthn): an
//! agent signs in with a passkey of its own, and a person approves each use.
//!
//! Relay makes the key, keeps it with the Identity's other secrets
//! (src/secret.rs) and signs here, outside the browser. The driver's extension
//! hands over each WebAuthn request of the browser (passkeys.ts), and gets back
//! one finished answer or a refusal. A page never has anything it could sign
//! with, so it has nothing to race.
//!
//! One approval gives at most one signature. `Signer::arm` checks the approval
//! against the request the browser holds open and, in one durable write, marks
//! it used and reserves the next counter value; `Signer::sign` then uses up
//! what `arm` left. A crash between the two leaves the approval used and
//! nothing signed. latch's spec/p5/passkey.qnt is replayed against `Signer`
//! (src/passkey/p5.rs).
//!
//! Off unless a person turned it on for the session (`browser-relay passkey
//! on`). `passkeys.json` says so, and lists the passkeys without their keys.
use crate::{Control, Event, Id, Role, Session, V, fresh, grants, host, now_ms, secret};
use anyhow::{Context, Result, anyhow, bail};
use latch_seam::{
    decode::{b64url_decode, b64url_encode, decode_value},
    meaning::Clock,
    passkey::{HeldCeremony, check_passkey_approval},
    types::{ApprovalOutcome, ErrorTag, PasskeyApproval, PasskeyCeremony},
    validate::Target,
};
use p256::ecdsa::{Signature, SigningKey, signature::Signer as _};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{ErrorKind, Read},
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    sync::{Arc, atomic::Ordering},
};
use tokio::sync::mpsc::Sender;
use zeroize::Zeroizing;

#[cfg(all(test, feature = "p4"))]
#[path = "passkey/p5.rs"]
mod p4;
#[cfg(test)]
mod tests;

pub const FILE: &str = "passkeys.json";
const LOCK: &str = "passkeys.lock";
/// Used approvals remembered, newest kept. Each names a browser run and is
/// good for minutes, so only the newest could ever be tried again.
const USED: usize = 1024;
/// How long a person has to answer, if the page waits that long.
const ASK_MS: u64 = 5 * 60 * 1000;
/// How long the browser has to say that a page got its answer.
const TAKE_MS: u64 = 10_000;
/// The capability both ends must offer before latch is asked.
pub const CAPABILITY: &str = "seam.passkey";

const ELSEWHERE: &str = "only a page an agent is using, on its own site, may ask for a passkey";
const NONE: &str = "this browser has no passkey for that site and account";
const SEVERAL: &str = "this browser has several passkeys for that site, and the site did not say which account it wants. Choose the account on the page first";
const BUSY: &str = "another passkey request waits for an answer";
const UNVERIFIED: &str = "the site wants proof of who approves, such as Touch ID, which Relay's own viewer cannot give. A sign-in there needs latch";
const UNVERIFIED_NEW: &str = "the site wants the person verified, such as with Touch ID, before it takes a passkey. Relay cannot do that for a new passkey, so this browser cannot have one there";
const PERSON_ADDS: &str = "only a person in control of the browser can add a passkey. Hand off";
const CANNOT_ASK: &str = "latch cannot ask a person about passkeys yet. Update latch";
const OFF: &str = "agent passkeys are off for this browser";
const STORE: &str = "the store of this browser's secrets did not answer";
const LEFT: &str = "the page stopped waiting for the passkey";
const MOVED: &str = "control or the page changed while a person was asked";
const UNSUPPORTED: &str = "agent passkeys are on, but this browser cannot use them. They need Chromium or Chrome for Testing, started by Relay. Google Chrome, the headless shell and a browser elsewhere do not take the extension";
const UNUSABLE: &str = "a person's approval could not be used";

/// What a person set for the session, and its passkeys. Never a private key.
#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Book {
    v: u8,
    on: bool,
    passkeys: Vec<Passkey>,
    used: Vec<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Passkey {
    /// Relay's opaque name for it, which receipts and latch see.
    credential: String,
    /// Its WebAuthn credential ID, the site's user handle and the public key.
    id: String,
    user: String,
    public_key: String,
    rp_id: String,
    account: String,
    counter: u32,
    created_at_ms: u64,
}

/// A damaged book is an error, never an empty one: it holds the counters and
/// which approvals were used.
fn read(dir: &Path) -> Result<Book> {
    let bytes = match fs::read(dir.join(FILE)) {
        Err(e) if e.kind() == ErrorKind::NotFound => {
            return Ok(Book {
                v: 1,
                ..Book::default()
            });
        }
        other => other?,
    };
    let book: Book =
        serde_json::from_slice(&bytes).with_context(|| format!("{FILE} is damaged"))?;
    if book.v != 1 {
        bail!("{FILE} is from another version of Browser Relay")
    }
    Ok(book)
}

/// Changes the book in one durable write, or not at all if `f` refuses. The
/// lock is held only this long, by the session and by `browser-relay passkey`.
fn change<T>(dir: &Path, f: impl FnOnce(&mut Book) -> Result<T>) -> Result<T> {
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .mode(0o600)
        .open(dir.join(LOCK))?;
    lock.lock()?;
    let mut book = read(dir)?;
    let out = f(&mut book)?;
    grants::durable_write(dir, FILE, &serde_json::to_vec(&book)?)?;
    Ok(out)
}

/// Whether a person turned agent passkeys on. A damaged book is on, so the
/// browser's requests still come here, where each is refused.
pub fn on(dir: &Path) -> bool {
    read(dir).map_or(true, |b| b.on)
}

// The signer.

fn sha256(data: &[u8]) -> [u8; 32] {
    Sha256::digest(data).into()
}

/// The point of a public key: 0x04, x, y.
fn point(key: &SigningKey) -> Vec<u8> {
    key.verifying_key().to_sec1_point(false).as_bytes().to_vec()
}

const PRESENT: u8 = 0x01;
const VERIFIED: u8 = 0x04;
const ATTESTED: u8 = 0x40;

fn authenticator_data(rp_id: &str, flags: u8, counter: u32) -> Vec<u8> {
    let mut data = sha256(rp_id.as_bytes()).to_vec();
    data.push(flags);
    data.extend(counter.to_be_bytes());
    data
}

/// `CollectedClientData`, in the order WebAuthn fixes. Challenge and origin
/// passed the contract's checks, so neither needs escaping; `json!` does it
/// anyway.
fn client_data(kind: &str, challenge: &str, origin: &str) -> String {
    format!(
        r#"{{"type":"{kind}","challenge":{},"origin":{},"crossOrigin":false}}"#,
        json!(challenge),
        json!(origin)
    )
}

fn answer(id: &str, response: V) -> V {
    json!({"id":id,"rawId":id,"type":"public-key","authenticatorAttachment":"platform",
        "clientExtensionResults":{},"response":response})
}

/// What `arm` leaves for `sign` to use up.
#[cfg_attr(all(test, feature = "p4"), derive(Clone))]
struct Permit {
    ceremony: PasskeyCeremony,
    verified: bool,
    counter: u32,
    passkey: Passkey,
}
/// The approval in use: until the page has the assertion, or it expires.
#[cfg_attr(all(test, feature = "p4"), derive(Clone))]
struct Armed {
    approval_id: String,
    expires_at_ms: u64,
    permit: Option<Permit>,
}

/// Turns approvals into signatures, at most one for each, one at a time.
pub struct Signer {
    dir: PathBuf,
    armed: Option<Armed>,
}
impl Signer {
    pub fn new(dir: &Path) -> Self {
        Self {
            dir: dir.into(),
            armed: None,
        }
    }

    /// Checks an approval against what the browser holds open now. If it
    /// passes, it is used up from here on, whatever happens next.
    pub fn arm(&mut self, a: &PasskeyApproval, held: &HeldCeremony<'_>, now: u64) -> Result<()> {
        self.expire(now);
        if self.armed.is_some() {
            bail!(BUSY)
        }
        let permit = change(&self.dir, |book| {
            if !book.on {
                bail!(OFF)
            }
            let used: Vec<&str> = book.used.iter().map(String::as_str).collect();
            let clock = Clock {
                now_ms: now,
                consumed: &used,
            };
            check_passkey_approval(a, held, &clock).map_err(|tag| anyhow!("{tag}"))?;
            if a.outcome != ApprovalOutcome::Approved {
                bail!(host::SAID_NO)
            }
            let c = held.ceremony;
            let passkey = book
                .passkeys
                .iter_mut()
                .find(|p| {
                    p.credential == *c.credential && p.rp_id == *c.rp_id && p.account == *c.account
                })
                .context(NONE)?;
            passkey.counter = passkey.counter.checked_add(1).context("used up")?;
            let passkey = passkey.clone();
            book.used.push(a.approval_id.to_string());
            let old = book.used.len().saturating_sub(USED);
            book.used.drain(..old);
            Ok(Permit {
                ceremony: c.clone(),
                verified: *a.user_verified,
                counter: passkey.counter,
                passkey,
            })
        })?;
        self.armed = Some(Armed {
            approval_id: a.approval_id.to_string(),
            expires_at_ms: *a.expires_at_ms,
            permit: Some(permit),
        });
        Ok(())
    }

    /// Signs the armed ceremony, once.
    pub fn sign(&mut self, held: &PasskeyCeremony, key: &SigningKey, now: u64) -> Result<V> {
        self.expire(now);
        let armed = self.armed.as_mut().context("nothing is approved")?;
        let approved = |p: &mut Permit| {
            p.ceremony == *held && p.passkey.public_key == b64url_encode(&point(key))
        };
        let p = armed
            .permit
            .take_if(approved)
            .context("not what was approved")?;
        let client = client_data("webauthn.get", &p.ceremony.challenge, &p.ceremony.origin);
        let flags = PRESENT | if p.verified { VERIFIED } else { 0 };
        let data = authenticator_data(&p.ceremony.rp_id, flags, p.counter);
        let signature: Signature = key.sign(&[&data[..], &sha256(client.as_bytes())].concat());
        Ok(answer(
            &p.passkey.id,
            json!({"clientDataJSON":b64url_encode(client.as_bytes()),
                "authenticatorData":b64url_encode(&data),
                "signature":b64url_encode(signature.to_der().as_bytes()),
                "userHandle":p.passkey.user}),
        ))
    }

    /// The browser said what became of the assertion this approval gave.
    pub fn returned(&mut self, approval_id: &str) {
        self.armed.take_if(|a| a.approval_id == approval_id);
    }
    /// What is armed signs strictly before its approval ends.
    pub fn expire(&mut self, now: u64) {
        self.armed.take_if(|a| now >= a.expires_at_ms);
    }
    /// The request, the agent or its control is gone.
    pub fn disarm(&mut self) {
        self.armed = None;
    }
}

/// A new key, and the answer that registers it, with attestation "none".
struct Made {
    key: SigningKey,
    passkey: Passkey,
    response: V,
}
fn make(new: &New) -> Result<Made> {
    let key = loop {
        let mut seed = Zeroizing::new([0u8; 32]);
        getrandom::fill(&mut *seed).map_err(|e| anyhow!("No randomness: {e}"))?;
        // Almost every 32 bytes are a key.
        if let Ok(key) = SigningKey::from_slice(&*seed) {
            break key;
        }
    };
    let id = uuid::Uuid::new_v4().into_bytes();
    let point = point(&key);
    let mut data = authenticator_data(&new.rp_id, PRESENT | ATTESTED, 0);
    // No model of authenticator, then the credential ID and its length.
    data.extend([0; 16]);
    data.extend((id.len() as u16).to_be_bytes());
    data.extend(id);
    // COSE_Key {1: 2, 3: -7, -1: 1, -2: x, -3: y}.
    data.extend([0xa5, 1, 2, 3, 0x26, 0x20, 1, 0x21, 0x58, 32]);
    data.extend(&point[1..33]);
    data.extend([0x22, 0x58, 32]);
    data.extend(&point[33..]);
    // {"fmt": "none", "attStmt": {}, "authData": data}, whose length fits a byte.
    let mut attestation = b"\xa3\x63fmt\x64none\x67attStmt\xa0\x68authData\x58".to_vec();
    attestation.push(data.len() as u8);
    attestation.extend(&data);
    // SubjectPublicKeyInfo of a P-256 key, up to the point.
    let mut spki = vec![
        0x30, 0x59, 0x30, 0x13, 6, 7, 0x2a, 0x86, 0x48, 0xce, 0x3d, 2, 1,
    ];
    spki.extend([6, 8, 0x2a, 0x86, 0x48, 0xce, 0x3d, 3, 1, 7, 3, 0x42, 0]);
    spki.extend(&point);
    let client = client_data("webauthn.create", &new.challenge, &new.origin);
    let id = b64url_encode(&id);
    let response = answer(
        &id,
        json!({"clientDataJSON":b64url_encode(client.as_bytes()),
            "attestationObject":b64url_encode(&attestation),
            "authenticatorData":b64url_encode(&data),
            "publicKey":b64url_encode(&spki),"publicKeyAlgorithm":-7,
            "transports":["internal"]}),
    );
    Ok(Made {
        response,
        passkey: Passkey {
            credential: format!("pk-{}", uuid::Uuid::new_v4().simple()),
            id,
            user: new.user.clone(),
            public_key: b64url_encode(&point),
            rp_id: new.rp_id.clone(),
            account: new.account.clone(),
            counter: 0,
            created_at_ms: now_ms(),
        },
        key,
    })
}

// Where the private keys are.

pub trait Keys: Send + Sync {
    fn load(&self, credential: &str) -> Result<SigningKey>;
    fn save(&self, credential: &str, key: &SigningKey) -> Result<()>;
    fn delete(&self, credential: &str) -> Result<()>;
}
/// The Identity's store of secrets. It can take seconds, so never the actor.
struct Stored(PathBuf);
impl Keys for Stored {
    fn load(&self, credential: &str) -> Result<SigningKey> {
        let kept = secret::passkey(&self.0, credential)?.context("The passkey's key is gone")?;
        let bytes = Zeroizing::new(b64url_decode(&kept).map_err(|tag| anyhow!("{tag}"))?);
        SigningKey::from_slice(&bytes).map_err(|_| anyhow!("The passkey's key is damaged"))
    }
    fn save(&self, credential: &str, key: &SigningKey) -> Result<()> {
        let bytes = Zeroizing::new(key.to_bytes().to_vec());
        secret::keep_passkey(&self.0, credential, &Zeroizing::new(b64url_encode(&bytes)))
    }
    fn delete(&self, credential: &str) -> Result<()> {
        secret::forget_passkey(&self.0, credential)
    }
}

// The session's part.

/// A page asked to sign in.
struct Get {
    ceremony: PasskeyCeremony,
    peer: Id,
    agent: String,
    /// Here once the store gave it, and only while the page waits.
    key: Option<SigningKey>,
    /// Asked of latch, rather than in the viewer.
    latch: bool,
    /// latch's answer, come before latch counts as back after a new channel.
    early: Option<PasskeyApproval>,
    /// The approval that signed. The browser has yet to say it has the answer.
    signed: Option<String>,
}
/// A page asked to add a passkey while a person drives.
struct New {
    challenge: String,
    rp_id: String,
    origin: String,
    account: String,
    user: String,
    peer: Id,
    /// Agreed to: being saved, then given to the page.
    made: Option<(Passkey, V)>,
    given: bool,
}
enum Kind {
    Get(Box<Get>),
    New(Box<New>),
}
struct Open {
    /// The browser's ID for the request, as it gave it.
    request: V,
    /// Names the operation, and the question about it.
    id: String,
    until: u64,
    kind: Kind,
}
impl Open {
    /// No answer has gone to the browser yet.
    fn waits(&self) -> bool {
        match &self.kind {
            Kind::Get(g) => g.signed.is_none(),
            Kind::New(n) => !n.given,
        }
    }
    /// A person can still say no.
    fn undecided(&self) -> bool {
        match &self.kind {
            Kind::Get(g) => g.key.is_some() && g.signed.is_none(),
            Kind::New(n) => n.made.is_none(),
        }
    }
}

/// What the store said, for the request it was asked about.
pub struct Kept {
    id: String,
    /// The new key it was asked to save.
    saving: Option<String>,
    key: Result<Option<SigningKey>>,
}

pub struct Desk {
    /// This start of the browser: a request belongs to one.
    run: String,
    signer: Signer,
    /// One at a time; the browser's other requests are refused meanwhile.
    open: Option<Open>,
    keys: Arc<dyn Keys>,
    /// Where `Kept` goes. Without it the store is asked in place, as in tests.
    pub events: Option<Sender<Event>>,
    /// How the last request ended, for the agent.
    why: Option<&'static str>,
}
impl Desk {
    pub fn new(dir: &Path) -> Self {
        Self {
            run: format!("run-{}", uuid::Uuid::new_v4().simple()),
            signer: Signer::new(dir),
            open: None,
            keys: Arc::new(Stored(dir.into())),
            events: None,
            why: None,
        }
    }
    /// The browser started without the extension that asks.
    pub fn unsupported(&mut self) {
        eprintln!("Browser Relay: {UNSUPPORTED}");
        self.why = Some(UNSUPPORTED);
    }
    pub fn busy(&self) -> bool {
        self.open.is_some()
    }
    /// The page's answer was signed and is on its way.
    fn signed(&self) -> bool {
        let kind = self.open.as_ref().map(|o| &o.kind);
        matches!(kind, Some(Kind::Get(g)) if g.signed.is_some())
    }
    /// The question a person has yet to answer, as a viewer shows it.
    pub fn question(&self) -> Option<V> {
        let o = self.open.as_ref().filter(|o| o.undecided())?;
        let mut v = json!({"step":o.id,"until":o.until,"op":"passkey","stands":false});
        match &o.kind {
            Kind::Get(g) => {
                v["agent"] = json!(g.agent);
                v["class"] = json!("passkey");
                v["site"] = json!(g.ceremony.origin);
                v["account"] = json!(g.ceremony.account);
                if g.latch {
                    v["latch"] = json!(true);
                }
            }
            Kind::New(n) => {
                v["agent"] = V::Null;
                v["class"] = json!("passkey_new");
                v["site"] = json!(n.origin);
                v["account"] = json!(n.account);
            }
        }
        Some(v)
    }
    /// What the agent is told in its status.
    pub fn told(&self) -> Option<V> {
        match &self.open {
            Some(Open {
                kind: Kind::Get(g), ..
            }) if g.signed.is_none() => Some(json!({"waiting":g.ceremony.origin})),
            _ => self.why.map(|why| json!({"refused":why})),
        }
    }
    /// Asks the store something off the actor.
    fn ask(
        &self,
        id: &str,
        saving: Option<String>,
        f: impl FnOnce(&dyn Keys) -> Result<Option<SigningKey>> + Send + 'static,
    ) -> Option<Kept> {
        let (keys, id) = (self.keys.clone(), id.to_owned());
        let run = move || Kept {
            id,
            saving,
            key: f(&*keys),
        };
        match self.events.clone() {
            None => Some(run()),
            Some(events) => {
                // Not the runtime's, which would wait at the end for a store that hangs.
                std::thread::spawn(move || {
                    let _ = events.blocking_send(Event::Passkey(run()));
                });
                None
            }
        }
    }
    /// Deletes a key no page was given. One left behind signs nothing: the
    /// book does not name it.
    fn drop_key(&self, credential: &str) {
        let credential = credential.to_owned();
        self.ask("", None, move |keys| {
            if let Err(e) = keys.delete(&credential) {
                eprintln!("Browser Relay: could not delete an unused passkey's key: {e:#}");
            }
            Ok(None)
        });
    }
}

fn wants_verification(v: &V) -> bool {
    v == "required"
}

impl Session {
    /// What the driver says about the browser's WebAuthn requests.
    pub fn passkey(&mut self, said: &V) -> Result<()> {
        let request = &said["request"];
        let ours = |o: &Open| o.request == *request;
        if said["kind"].is_string() {
            return self.passkey_asked(said);
        }
        if !self.passkeys.open.as_ref().is_some_and(ours) {
            return Ok(());
        }
        if let Some(ok) = said["returned"].as_bool() {
            self.passkey_returned(ok)
        } else if said["canceled"] == true {
            self.end_passkey(LEFT, "revalidation_failed")
        } else {
            Ok(())
        }
    }

    fn passkey_asked(&mut self, said: &V) -> Result<()> {
        let opened = if said["kind"] == "get" {
            self.passkey_get(said)
        } else {
            self.passkey_new(said)
        };
        match opened {
            Ok(()) => Ok(()),
            Err((why, error)) => {
                // A second request must not hide what the first waits for.
                if !self.passkeys.busy() {
                    self.passkeys.why = Some(why);
                }
                self.tell_browser(&said["request"], "error", json!(error))
            }
        }
    }

    fn tell_browser(&mut self, request: &V, key: &str, value: V) -> Result<()> {
        let mut answer = json!({"request":request});
        answer[key] = value;
        self.pipe.try_send(json!({"passkey":answer}))?;
        Ok(())
    }

    /// Where a request comes from, as the browser and never the page says.
    fn source(&self, details: &V) -> Result<String, Refused> {
        let from = &details["extensions"]["remoteDesktopClientOverride"];
        match from["origin"].as_str() {
            Some(origin) if from["sameOriginWithAncestors"] == true => Ok(origin.into()),
            _ => Err((ELSEWHERE, NOT_ALLOWED)),
        }
    }

    /// Relay's checks before it asks anyone: an agent in control on a live
    /// lease, and exactly one passkey the page can mean.
    fn passkey_get(&mut self, said: &V) -> Result<(), Refused> {
        let no = |why| (why, NOT_ALLOWED);
        if self.passkeys.busy() {
            return Err(no(BUSY));
        }
        self.passkeys.why = None;
        let details = &said["details"];
        let origin = self.source(details)?;
        let agent = self.driver.filter(|_| self.control == Control::Agent);
        let (peer, bound) = agent
            .and_then(|id| Some((id, self.peers.get(&id)?.bound.clone()?)))
            .filter(|(_, b)| b.act)
            .ok_or(no(ELSEWHERE))?;
        if let Some(why) = self.blocked() {
            return Err(no(why));
        }
        if let Some(Err(why)) = self.enforced() {
            return Err(no(why));
        }
        let _hold = self.granted(peer).ok_or(no(host::ENDED))?;
        let latch = match &self.latch {
            Some(l) if !l.offers(CAPABILITY) => return Err(no(CANNOT_ASK)),
            l => l.is_some(),
        };
        let required = wants_verification(&details["userVerification"]);
        if required && !latch {
            return Err(no(UNVERIFIED));
        }
        let book = read(&self.dir).map_err(|e| {
            eprintln!("Browser Relay: {e:#}");
            no(OFF)
        })?;
        if !book.on {
            return Err(no(OFF));
        }
        let allowed = details["allowCredentials"].as_array();
        let allowed: Vec<&V> = allowed.into_iter().flatten().map(|c| &c["id"]).collect();
        let mut meant = book.passkeys.iter().filter(|p| {
            details["rpId"] == *p.rp_id && (allowed.is_empty() || allowed.contains(&&json!(p.id)))
        });
        let passkey = meant.next().ok_or(no(NONE))?;
        if meant.next().is_some() {
            return Err(no(SEVERAL));
        }
        let id = format!("op-{}", uuid::Uuid::new_v4().simple());
        let ceremony = self
            .ceremony(json!({
                "operation_id":id,"lease_id":bound.lease_id(),
                "browser_request":said["request"],"challenge":details["challenge"],
                "rp_id":passkey.rp_id,"origin":origin,"account":passkey.account,
                "credential":passkey.credential,"verification_required":required,
            }))
            .ok_or(no(ELSEWHERE))?;
        let credential = passkey.credential.clone();
        let mut add = vec![
            ("credential", json!(credential)),
            ("rp_id", json!(passkey.rp_id)),
        ];
        if let Some(latch) = &self.latch {
            add.push(("latch", json!(latch.kid())));
            add.push(("epoch", json!(ceremony.epoch)));
        }
        self.log
            .record(&id, &V::Null, &["admitted"], &add)
            .map_err(|e| {
                eprintln!("Browser Relay: {e:#}");
                no(UNUSABLE)
            })?;
        self.passkeys.open = Some(Open {
            request: said["request"].clone(),
            id: id.clone(),
            until: now_ms() + waits(details),
            kind: Kind::Get(Box::new(Get {
                ceremony,
                peer,
                agent: bound.agent.clone(),
                key: None,
                latch,
                early: None,
                signed: None,
            })),
        });
        let kept = self
            .passkeys
            .ask(&id, None, move |keys| keys.load(&credential).map(Some));
        if let Some(kept) = kept {
            self.passkey_kept(kept).map_err(|_| no(STORE))?;
        }
        Ok(())
    }

    /// The parts of a ceremony every request shares, through the contract's
    /// own checks: the origin belongs to the RP ID, and nothing is malformed.
    fn ceremony(&self, mut c: V) -> Option<PasskeyCeremony> {
        c["identity"] = json!(self.dir.file_name()?.to_str()?);
        c["epoch"] = json!(self.epochs.load(Ordering::SeqCst));
        c["browser_run"] = json!(self.passkeys.run);
        let frame = json!({"type":"passkey_request","ceremony":c});
        let frame = decode_value(Target::HostToProvider, frame.to_string().as_bytes()).ok()?;
        serde_json::from_value(frame["ceremony"].clone()).ok()
    }

    /// A person adds a passkey to their account themselves, once.
    fn passkey_new(&mut self, said: &V) -> Result<(), Refused> {
        let no = |why| (why, NOT_ALLOWED);
        if self.passkeys.busy() {
            return Err(no(BUSY));
        }
        self.passkeys.why = None;
        let details = &said["details"];
        let origin = self.source(details)?;
        let Control::Human(peer) = self.control else {
            return Err(no(PERSON_ADDS));
        };
        if self.peers.get(&peer).is_none_or(|p| p.role != Role::Viewer) {
            return Err(no(PERSON_ADDS));
        }
        let book = read(&self.dir).map_err(|e| {
            eprintln!("Browser Relay: {e:#}");
            no(OFF)
        })?;
        if !book.on {
            return Err(no(OFF));
        }
        let of = |v: &V| v.as_array().cloned().unwrap_or_default();
        if !of(&details["pubKeyCredParams"])
            .iter()
            .any(|p| p["alg"] == -7)
        {
            return Err((UNUSABLE, "NotSupportedError"));
        }
        if of(&details["excludeCredentials"])
            .iter()
            .any(|c| book.passkeys.iter().any(|p| c["id"] == *p.id))
        {
            return Err((
                "this browser has a passkey for that account already",
                "InvalidStateError",
            ));
        }
        if wants_verification(&details["authenticatorSelection"]["userVerification"]) {
            return Err(no(UNVERIFIED_NEW));
        }
        let text = |v: &V| v.as_str().unwrap_or_default().to_owned();
        let account = text(&details["user"]["name"]);
        let user = text(&details["user"]["id"]);
        // A name that hides what it says could mislead who approves it later.
        let plain = |s: &str| !s.trim().is_empty() && !s.chars().any(hides);
        if !plain(&account) || !b64url_decode(&user).is_ok_and(|u| (1..=64).contains(&u.len())) {
            return Err(no("the site gave no usable account name"));
        }
        let id = format!("op-{}", uuid::Uuid::new_v4().simple());
        let checked = self
            .ceremony(json!({
                "operation_id":id,"lease_id":"none","browser_request":said["request"],
                "challenge":details["challenge"],"rp_id":details["rp"]["id"],"origin":origin,
                "account":account,"credential":"new","verification_required":false,
            }))
            .ok_or(no(ELSEWHERE))?;
        self.passkeys.open = Some(Open {
            request: said["request"].clone(),
            id,
            until: now_ms() + waits(details),
            kind: Kind::New(Box::new(New {
                challenge: checked.challenge.to_string(),
                rp_id: checked.rp_id.to_string(),
                origin,
                account,
                user,
                peer,
                made: None,
                given: false,
            })),
        });
        self.notify();
        Ok(())
    }

    /// The store gave the key, or took a new one.
    pub fn passkey_kept(&mut self, kept: Kept) -> Result<()> {
        let Some(open) = self.passkeys.open.as_mut().filter(|o| o.id == kept.id) else {
            // No page waits for the new passkey any more.
            if let Some(credential) = kept.saving {
                self.passkeys.drop_key(&credential);
            }
            return Ok(());
        };
        let key = match kept.key {
            Ok(key) => key,
            Err(e) => {
                eprintln!("Browser Relay: a passkey's key: {e:#}");
                if let Some(credential) = kept.saving {
                    self.passkeys.drop_key(&credential);
                }
                return self.end_passkey(STORE, "revalidation_failed");
            }
        };
        match &mut open.kind {
            Kind::Get(get) => {
                get.key = key;
                let (id, latch) = (open.id.clone(), get.latch);
                self.log.record(&id, &V::Null, &["awaiting"], &[])?;
                if latch {
                    self.ask_latch()?;
                }
            }
            Kind::New(new) => {
                let Some((passkey, response)) = new.made.clone() else {
                    return Ok(());
                };
                let credential = passkey.credential.clone();
                let request = open.request.clone();
                let saved = change(&self.dir, |book| {
                    book.passkeys.push(passkey);
                    Ok(())
                });
                if let Err(e) = saved {
                    eprintln!("Browser Relay: could not save a passkey: {e:#}");
                    self.passkeys.drop_key(&credential);
                    return self.end_passkey(STORE, "revalidation_failed");
                }
                new.given = true;
                open.until = now_ms() + TAKE_MS;
                self.tell_browser(&request, "response", response)?;
            }
        }
        self.notify();
        Ok(())
    }

    /// Sends latch the request that waits for it: first, and again after each
    /// `welcome`. latch keeps one item for each operation. One that no longer
    /// takes such requests would never answer.
    pub fn ask_latch(&mut self) -> Result<()> {
        let Some(Open {
            kind: Kind::Get(get),
            ..
        }) = self.passkeys.open.as_ref()
        else {
            return Ok(());
        };
        if !get.latch || get.signed.is_some() {
            return Ok(());
        }
        if self.latch.as_ref().is_some_and(|l| !l.offers(CAPABILITY)) {
            return self.end_passkey(CANNOT_ASK, "provider_unreachable");
        }
        if get.key.is_some() {
            let frame = json!({"type":"passkey_request","ceremony":get.ceremony});
            self.wire_out(frame);
        }
        Ok(())
    }

    /// A person's answer in the viewer; `None` if it is not to such a question.
    pub fn answer_passkey(&mut self, who: Id, step: &V, yes: bool) -> Option<Result<bool>> {
        let open = self
            .passkeys
            .open
            .as_mut()
            .filter(|o| o.undecided() && *step == *o.id)?;
        let now = now_ms();
        match &mut open.kind {
            Kind::Get(get) => {
                if get.latch {
                    return None;
                }
                // The same message latch would send, put to the same checks.
                let approval = json!({
                    "type":"passkey_approval","approval_id":format!("ap-{}", fresh()),
                    "agent":get.agent,"ceremony":get.ceremony,
                    "outcome":if yes { "approved" } else { "denied" },
                    // Relay's viewer knows the device, not who holds it.
                    "user_verified":false,
                    "issued_at_ms":now,"expires_at_ms":open.until,
                });
                Some(match serde_json::from_value(approval) {
                    // Signed, or ended for one of many reasons: only that counts as a yes.
                    Ok(a) => self.approve_passkey(&a).map(|_| self.passkeys.signed()),
                    Err(e) => Err(e.into()),
                })
            }
            Kind::New(new) => {
                if new.peer != who || self.control != Control::Human(who) {
                    return None;
                }
                if !yes || now >= open.until {
                    return Some(
                        self.end_passkey(host::SAID_NO, "approval_denied")
                            .map(|()| false),
                    );
                }
                let made = match make(new) {
                    Ok(made) => made,
                    Err(e) => return Some(Err(e)),
                };
                let credential = made.passkey.credential.clone();
                new.made = Some((made.passkey, made.response));
                let id = open.id.clone();
                let saving = Some(credential.clone());
                let kept = self.passkeys.ask(&id, saving, move |keys| {
                    keys.save(&credential, &made.key).map(|()| None)
                });
                Some(match kept {
                    Some(kept) => self.passkey_kept(kept).map(|()| true),
                    None => Ok(true),
                })
            }
        }
    }

    /// A signed answer from latch, or one just given in the viewer: checked
    /// against what the browser holds open now, then used at once. Returns
    /// what to tell latch about one that fits nothing here.
    pub fn approve_passkey(&mut self, a: &PasskeyApproval) -> Result<Option<ErrorTag>> {
        let now = now_ms();
        let Some(Open {
            id,
            request,
            kind: Kind::Get(get),
            ..
        }) = self.passkeys.open.as_ref().filter(|o| o.undecided())
        else {
            return Ok(None);
        };
        // Answers go to every session of this host (SEAM C1).
        if a.ceremony.operation_id.as_str() != id {
            return Ok(None);
        }
        let (id, request, peer) = (id.clone(), request.clone(), get.peer);
        if self.control != Control::Agent || self.driver != Some(peer) {
            self.end_passkey(MOVED, "takeover")?;
            return Ok(None);
        }
        if let Some(why) = self.blocked() {
            // On a new channel latch sends what it holds before its first
            // heartbeat, and will not send it again.
            if self.latch.as_ref().is_some_and(|l| l.proven())
                && let Some(Open {
                    kind: Kind::Get(get),
                    ..
                }) = self.passkeys.open.as_mut()
            {
                get.early = Some(a.clone());
                return Ok(None);
            }
            self.end_passkey(why, "provider_unreachable")?;
            return Ok(None);
        }
        // A revoke that reported success comes before this, or waits for it.
        let Some(_hold) = self.granted(peer) else {
            self.end_passkey(host::ENDED, "revoked")?;
            return Ok(None);
        };
        let Some(open) = self.passkeys.open.as_mut() else {
            return Ok(None);
        };
        let Kind::Get(get) = &mut open.kind else {
            return Ok(None);
        };
        let held = PasskeyCeremony {
            epoch: serde_json::from_value(json!(self.epochs.load(Ordering::SeqCst)))?,
            ..get.ceremony.clone()
        };
        if a.outcome == ApprovalOutcome::Denied {
            self.end_passkey(host::SAID_NO, "approval_denied")?;
            return Ok(None);
        }
        let shown = HeldCeremony {
            agent: &get.agent,
            ceremony: &held,
        };
        if let Err(e) = self.passkeys.signer.arm(a, &shown, now) {
            eprintln!("Browser Relay: a passkey approval was not used: {e:#}");
            let tag: Option<ErrorTag> = e.to_string().parse().ok();
            let expired = tag == Some(ErrorTag::MeaningExpired);
            // One for something else signs nothing and is not used up, and
            // latch may still send one that fits. Any other failure is final:
            // latch answers once, and the viewer's was the only one.
            if !get.latch || expired || tag.is_none() {
                let (why, reason) = if expired {
                    (host::UNANSWERED, "approval_expired")
                } else {
                    (UNUSABLE, "revalidation_failed")
                };
                self.end_passkey(why, reason)?;
            }
            return Ok(tag);
        }
        // The key goes with its one use.
        let key = get.key.take().context("no key")?;
        let approval = a.approval_id.to_string();
        // On disk before the signature exists: a crash from here on leaves
        // the outcome unknown, never refused.
        let logged = self.log.record(
            &id,
            &V::Null,
            &["dispatching"],
            &[("approval_id", json!(approval))],
        );
        let signed = logged.and_then(|()| self.passkeys.signer.sign(&held, &key, now));
        match signed {
            Ok(response) => {
                get.signed = Some(approval);
                open.until = now + TAKE_MS;
                self.tell_browser(&request, "response", response)?;
                self.notify();
            }
            Err(e) => {
                eprintln!("Browser Relay: nothing was signed: {e:#}");
                self.end_passkey(UNUSABLE, "revalidation_failed")?;
            }
        }
        Ok(None)
    }

    /// latch counts as back: the answer that came before that, to use now.
    pub fn early_passkey(&mut self) -> Option<PasskeyApproval> {
        if self.blocked().is_some() {
            return None;
        }
        match &mut self.passkeys.open.as_mut()?.kind {
            Kind::Get(get) => get.early.take(),
            Kind::New(_) => None,
        }
    }

    /// The browser took the answer, or no page waited for it any more.
    fn passkey_returned(&mut self, ok: bool) -> Result<()> {
        let Some(open) = self.passkeys.open.take() else {
            return Ok(());
        };
        match open.kind {
            Kind::Get(get) => {
                let Some(approval) = get.signed else {
                    return Ok(());
                };
                self.passkeys.signer.returned(&approval);
                // An assertion that left here may have been seen.
                let state = if ok { "done" } else { "unknown" };
                self.passkeys.why = (!ok).then_some(LEFT);
                self.log.record(&open.id, &V::Null, &[state], &[])?;
            }
            Kind::New(new) => {
                if let Some((passkey, _)) = new.made {
                    if ok {
                        self.replace_older(&passkey);
                    } else {
                        self.forget(|p| p.credential == passkey.credential);
                    }
                }
            }
        }
        self.notify();
        Ok(())
    }

    /// As on any authenticator, a new passkey for the same account at a site
    /// takes the place of the one before it, once the site has the new one.
    fn replace_older(&mut self, new: &Passkey) {
        self.forget(|p| {
            p.credential != new.credential && p.rp_id == new.rp_id && p.user == new.user
        });
    }

    /// Drops passkeys no site will ask for again, and their keys.
    fn forget(&mut self, unused: impl Fn(&Passkey) -> bool) {
        let gone = change(&self.dir, |book| {
            let gone = book.passkeys.extract_if(.., |p| unused(p));
            Ok(gone.map(|p| p.credential).collect::<Vec<_>>())
        });
        match gone {
            Ok(gone) => gone.iter().for_each(|c| self.passkeys.drop_key(c)),
            Err(e) => eprintln!("Browser Relay: could not forget an unused passkey: {e:#}"),
        }
    }

    /// Refuses the request that is open, if nothing was signed for it. One
    /// that was signed waits for the browser to say what became of it.
    pub fn end_passkey(&mut self, why: &'static str, reason: &str) -> Result<()> {
        let Some(open) = self.passkeys.open.take_if(|o| o.waits()) else {
            return Ok(());
        };
        self.passkeys.signer.disarm();
        match open.kind {
            Kind::Get(_) => {
                self.passkeys.why = Some(why);
                // Once an approval was used, only `unknown` is certain.
                let state = if self.log.dispatched(&open.id) {
                    "unknown"
                } else {
                    "refused"
                };
                let add = [("reason", json!(reason))];
                self.log.record(&open.id, &V::Null, &[state], &add)?;
            }
            // Its key, if it is being saved, goes once that is done.
            Kind::New(_) => {}
        }
        if why != LEFT {
            self.tell_browser(&open.request, "error", json!(NOT_ALLOWED))?;
        }
        self.notify();
        Ok(())
    }

    /// Looks every second whether the one that waits still may.
    pub fn lapse_passkey(&mut self) -> Result<()> {
        let now = now_ms();
        let Some(open) = &self.passkeys.open else {
            return Ok(());
        };
        if !open.waits() {
            // Nothing says what became of it.
            if now >= open.until {
                return self.passkey_returned(false);
            }
            return Ok(());
        }
        if let Kind::Get(get) = &open.kind {
            if let Some(why) = self.blocked() {
                return self.end_passkey(why, "provider_unreachable");
            }
            if self.granted(get.peer).is_none() {
                return self.end_passkey(host::ENDED, "revoked");
            }
        }
        if now >= open.until {
            return self.end_passkey(host::UNANSWERED, "approval_expired");
        }
        Ok(())
    }

    /// Control or the page changed: what waited was asked under the old epoch.
    pub fn moved_passkey(&mut self) -> Result<()> {
        let reason = if self.control == Control::Agent {
            "epoch_changed"
        } else {
            "takeover"
        };
        self.end_passkey(MOVED, reason)
    }

    /// latch would not take the request.
    pub fn failed_passkey(&mut self, operation: &str) -> Result<()> {
        let ours = |o: &Open| o.id == operation;
        if self.passkeys.open.as_ref().is_some_and(ours) {
            return self.end_passkey("latch refused to ask about it", "denied");
        }
        Ok(())
    }
}

/// Why not, for the agent, and the error the page gets.
type Refused = (&'static str, &'static str);
const NOT_ALLOWED: &str = "NotAllowedError";

/// How long to wait for a person: no longer than the page does.
fn waits(details: &V) -> u64 {
    details["timeout"]
        .as_u64()
        .map_or(ASK_MS, |t| t.min(ASK_MS))
}

/// Characters that change how others are shown, or show as nothing.
fn hides(c: char) -> bool {
    c.is_control()
        || matches!(c, '\u{ad}' | '\u{61c}' | '\u{180e}' | '\u{200b}'..='\u{200f}'
            | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}'
            | '\u{e0000}'..='\u{e007f}')
}

/// `browser-relay-core --passkeys SESSION_DIR`: one JSON request on stdin, one
/// JSON reply on stdout, for `browser-relay passkey`.
pub fn main(dir: &Path) -> Result<()> {
    let mut input = String::new();
    std::io::stdin().take(4096).read_to_string(&mut input)?;
    let reply = serde_json::from_str::<V>(&input)
        .context("Invalid request")
        .and_then(|request| handle(dir, &request, &Stored(dir.into())))
        .unwrap_or_else(|e| json!({"error": format!("{e:#}")}));
    println!("{reply}");
    Ok(())
}

fn handle(dir: &Path, request: &V, keys: &dyn Keys) -> Result<V> {
    match request["op"].as_str() {
        Some("on") => {
            grants::identity(dir)?;
            change(dir, |book| {
                book.on = true;
                Ok(json!({}))
            })
        }
        Some("off") => change(dir, |book| {
            book.on = false;
            Ok(json!({}))
        }),
        Some("show") => {
            let book = read(dir)?;
            let shown = |p: &Passkey| {
                json!({"credential":p.credential,"site":p.rp_id,"account":p.account,
                    "created_at_ms":p.created_at_ms,"uses":p.counter})
            };
            let passkeys: Vec<V> = book.passkeys.iter().map(shown).collect();
            Ok(json!({"on":book.on,"passkeys":passkeys}))
        }
        // Gone from the book first: from then on nothing is signed with it.
        Some("remove") => {
            let credential = request["credential"].as_str().unwrap_or_default();
            change(dir, |book| {
                let before = book.passkeys.len();
                book.passkeys.retain(|p| p.credential != credential);
                if book.passkeys.len() == before {
                    bail!("No such passkey here. browser-relay passkey lists them")
                }
                Ok(())
            })?;
            // Such as a store only the service can open.
            let kept = keys.delete(credential).err().map(|e| format!("{e:#}"));
            Ok(json!({"kept":kept}))
        }
        _ => bail!("Unknown request"),
    }
}
