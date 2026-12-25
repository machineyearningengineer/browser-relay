//! Replays traces of latch's model of an agent passkey's one signature
//! (spec/p5/passkey.qnt) against the real `Signer`: the book on disk, the
//! contract's own check, and signatures a site would accept. `cargo test
//! --features p4 passkey::p4`; needs `quint` (scripts/formal-tools.sh).
//!
//! After every step the driver also tries each use of an approval and each
//! signature the model could ask for, on a copy, so what the model refuses is
//! compared as well as what it does.
use super::*;
use p256::ecdsa::{VerifyingKey, signature::Verifier};
use serde::Deserialize;
use std::{
    collections::{BTreeMap, BTreeSet},
    process::Command,
};

const SPEC: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/spec/p5/passkey.qnt");
/// The model's clock starts here, and each of its ticks is a second.
const START: u64 = 1_800_000_000_000;
/// The model's TTL.
const TTL: u64 = 2;

#[derive(Debug, Deserialize)]
struct Act {
    kind: String,
    a: i64,
    i: i64,
    c: i64,
}
#[derive(Debug, Deserialize)]
struct Approval {
    ch: i64,
    exp: i64,
    st: String,
}
#[derive(Debug, Deserialize)]
struct Cer {
    ch: i64,
    live: bool,
}
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Deserialize)]
struct Assertion {
    n: i64,
    a: i64,
    ch: i64,
    ctr: i64,
    at: i64,
}
/// The model's state, without its ghosts that no program could show.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Model {
    ap: BTreeMap<i64, Approval>,
    cer: BTreeMap<i64, Cer>,
    loaded: bool,
    permit_ch: i64,
    armed_ap: i64,
    stored: i64,
    revoked: bool,
    now: i64,
    asserts: BTreeSet<Assertion>,
}

/// What both sides show after a step.
#[derive(Debug, PartialEq)]
struct Seen {
    loaded: bool,
    armed: i64,
    stored: i64,
    asserts: BTreeSet<Assertion>,
    /// Which approval could be used now for which request.
    armable: BTreeSet<(i64, i64)>,
    /// Which request could be signed now.
    signable: BTreeSet<i64>,
}
impl Model {
    fn seen(self) -> Seen {
        let mut armable = BTreeSet::new();
        for (&a, x) in &self.ap {
            for (&i, c) in &self.cer {
                if !self.revoked
                    && self.armed_ap == -1
                    && x.st == "open"
                    && self.now < x.exp
                    && c.live
                    && c.ch == x.ch
                {
                    armable.insert((a, i));
                }
            }
        }
        let signs = |c: &Cer| self.loaded && c.live && c.ch == self.permit_ch;
        Seen {
            signable: (self.cer.iter())
                .filter(|(_, c)| signs(c))
                .map(|(&i, _)| i)
                .collect(),
            armable,
            loaded: self.loaded,
            armed: self.armed_ap,
            stored: self.stored,
            asserts: self.asserts,
        }
    }
}

/// The signer, and what the session around it would hold.
struct Real {
    dir: PathBuf,
    probe: PathBuf,
    key: SigningKey,
    credential: String,
    signer: Signer,
    approvals: BTreeMap<i64, PasskeyApproval>,
    open: BTreeMap<i64, i64>,
    revoked: bool,
    now: u64,
    asserts: BTreeSet<Assertion>,
}
impl Drop for Real {
    fn drop(&mut self) {
        for dir in [&self.dir, &self.probe] {
            let _ = fs::remove_dir_all(dir);
        }
    }
}
impl Real {
    fn new() -> Result<Self> {
        let temp = || -> Result<PathBuf> {
            let dir = std::env::temp_dir().join(format!("p5-{}", fresh()));
            fs::create_dir(&dir)?;
            Ok(dir)
        };
        let made = make(&New {
            challenge: b64url_encode(&[0; 32]),
            rp_id: "site.example".into(),
            origin: "https://site.example".into(),
            account: "agent".into(),
            user: b64url_encode(&[1]),
            peer: 0,
            made: None,
            given: false,
        })?;
        let dir = temp()?;
        let credential = made.passkey.credential.clone();
        change(&dir, |book| {
            book.on = true;
            book.passkeys.push(made.passkey);
            Ok(())
        })?;
        Ok(Self {
            signer: Signer::new(&dir),
            probe: temp()?,
            dir,
            key: made.key,
            credential,
            approvals: BTreeMap::new(),
            open: BTreeMap::new(),
            revoked: false,
            now: START,
            asserts: BTreeSet::new(),
        })
    }
    /// What the browser holds open for this challenge. The model's challenge
    /// stands for everything an approval binds, so two requests with the same
    /// one differ in nothing: only the approval's one use keeps them apart.
    fn ceremony(&self, ch: i64) -> Result<PasskeyCeremony> {
        Ok(serde_json::from_value(json!({
            "operation_id":format!("op-{ch}"),"identity":"work","lease_id":"lease-1","epoch":7,
            "browser_run":"run-1","browser_request":ch,"challenge":b64url_encode(&[ch as u8; 32]),
            "rp_id":"site.example","origin":"https://site.example","account":"agent",
            "credential":self.credential,"verification_required":true,
        }))?)
    }
    fn arm(&self, signer: &mut Signer, a: i64, i: i64) -> Result<()> {
        // The session asks only for a request that is open, of an agent whose
        // lease it holds.
        let ch = self.open.get(&i).filter(|_| !self.revoked);
        let ceremony = self.ceremony(*ch.context("no such request")?)?;
        let approval = self.approvals.get(&a).context("not approved")?;
        let held = HeldCeremony {
            agent: "agent-1",
            ceremony: &ceremony,
        };
        signer.arm(approval, &held, self.now)
    }
    fn sign(&self, signer: &mut Signer, i: i64) -> Result<V> {
        let ch = *self.open.get(&i).context("no such request")?;
        signer.sign(&self.ceremony(ch)?, &self.key, self.now)
    }
    fn step(&mut self, act: &Act) -> Result<()> {
        let approval = |a: i64| format!("ap-{a}");
        match act.kind.as_str() {
            "init" => {}
            "approve" => {
                let a = json!({"type":"passkey_approval","approval_id":approval(act.a),
                    "agent":"agent-1","ceremony":self.ceremony(act.c)?,"outcome":"approved",
                    "user_verified":true,"issued_at_ms":self.now,
                    "expires_at_ms":self.now + TTL * 1000});
                self.approvals.insert(act.a, serde_json::from_value(a)?);
            }
            "startCeremony" => {
                self.open.insert(act.i, act.c);
            }
            "arm" => {
                let mut signer = std::mem::replace(&mut self.signer, Signer::new(&self.dir));
                let armed = self.arm(&mut signer, act.a, act.i);
                self.signer = signer;
                armed?;
            }
            "assertion" => {
                let mut signer = std::mem::replace(&mut self.signer, Signer::new(&self.dir));
                let signed = self.sign(&mut signer, act.i);
                self.signer = signer;
                let assertion = self.verified(&signed?, act)?;
                self.asserts.insert(assertion);
                self.open.remove(&act.i);
            }
            "observe" => self.signer.returned(&approval(act.a)),
            "cancel" => {
                let ch = self.open.remove(&act.i).context("no such request")?;
                let of = self.ceremony(ch)?;
                let permit = self.signer.armed.as_ref().and_then(|a| a.permit.as_ref());
                if permit.is_some_and(|p| p.ceremony == of) {
                    self.signer.disarm();
                }
            }
            "tick" => {
                self.now += 1000;
                self.signer.expire(self.now);
            }
            "revoke" => {
                self.revoked = true;
                self.signer.disarm();
            }
            // All that is left is what is on disk.
            "crash" => {
                self.signer = Signer::new(&self.dir);
                self.open.clear();
            }
            other => bail!("The model has a step this driver does not know: {other}"),
        }
        Ok(())
    }
    /// Checks an assertion as a site does, and says what it proves.
    fn verified(&self, answer: &V, act: &Act) -> Result<Assertion> {
        let part = |name: &str| -> Result<Vec<u8>> {
            let text = answer["response"][name].as_str().context("missing")?;
            b64url_decode(text).map_err(|tag| anyhow!("{tag}"))
        };
        let (client, data) = (part("clientDataJSON")?, part("authenticatorData")?);
        let public = VerifyingKey::from_sec1_bytes(&point(&self.key))?;
        let signature = Signature::from_der(&part("signature")?)?;
        public.verify(&[&data[..], &sha256(&client)].concat(), &signature)?;
        let client: V = serde_json::from_slice(&client)?;
        anyhow::ensure!(client["type"] == "webauthn.get");
        anyhow::ensure!(client["origin"] == "https://site.example");
        anyhow::ensure!(data[..32] == sha256(b"site.example") && data[32] == 5);
        let challenge = client["challenge"].as_str().context("no challenge")?;
        let challenge = b64url_decode(challenge).map_err(|tag| anyhow!("{tag}"))?;
        let armed = self.signer.armed.as_ref().context("nothing was armed")?;
        let armed = armed.approval_id.strip_prefix("ap-").context("ID")?;
        anyhow::ensure!(act.a.to_string() == armed, "signed for another approval");
        Ok(Assertion {
            n: self.asserts.len() as i64,
            a: act.a,
            ch: challenge[0].into(),
            ctr: u32::from_be_bytes(data[33..37].try_into()?).into(),
            at: ((self.now - START) / 1000) as i64,
        })
    }
    fn seen(&self) -> Result<Seen> {
        // Tried on a copy: an approval that passes is used up.
        let copy = |dir: &Path| Signer {
            dir: dir.into(),
            armed: self.signer.armed.clone(),
        };
        let (mut armable, mut signable) = (BTreeSet::new(), BTreeSet::new());
        for &i in self.open.keys() {
            for &a in self.approvals.keys() {
                fs::copy(self.dir.join(FILE), self.probe.join(FILE))?;
                if self.arm(&mut copy(&self.probe), a, i).is_ok() {
                    armable.insert((a, i));
                }
            }
            let mut signer = copy(&self.probe);
            if self.sign(&mut signer, i).is_ok() {
                signable.insert(i);
                anyhow::ensure!(self.sign(&mut signer, i).is_err(), "it signed twice");
            }
        }
        let armed = self.signer.armed.as_ref();
        let number = |a: &Armed| a.approval_id.strip_prefix("ap-")?.parse().ok();
        Ok(Seen {
            loaded: armed.is_some_and(|a| a.permit.is_some()),
            armed: armed.and_then(number).unwrap_or(-1),
            stored: read(&self.dir)?.passkeys[0].counter.into(),
            asserts: self.asserts.clone(),
            armable,
            signable,
        })
    }
}

/// Runs quint, which writes its traces, and replays each. Returns how often
/// each kind of step was replayed.
fn replay(args: &[&str]) -> Result<BTreeMap<String, usize>> {
    let out = std::env::temp_dir().join(format!("p5-traces-{}", fresh()));
    fs::create_dir(&out)?;
    let seed = std::env::var("P4_SEED").unwrap_or_else(|_| "0x5eed".into());
    let ran = Command::new("quint")
        .args([args[0], SPEC])
        .args(&args[1..])
        .args(["--seed", &seed, "--verbosity", "0", "--out-itf"])
        .arg(out.join("{test}_{seq}.itf.json"))
        .status()
        .context("quint is not on PATH. See scripts/formal-tools.sh")?;
    anyhow::ensure!(ran.success(), "quint {args:?} failed");
    let mut kinds = BTreeMap::new();
    for entry in fs::read_dir(&out)? {
        let path = entry?.path();
        let name = path.file_name().context("no name")?.to_string_lossy();
        // Its state was written by hand, to test a property of the model.
        if name.starts_with("identicalSignaturesTest") {
            continue;
        }
        let trace: itf::Trace<itf::Value> = serde_json::from_slice(&fs::read(&path)?)?;
        let mut real = Real::new()?;
        let last = trace.states.len() - 1;
        for (n, state) in trace.states.into_iter().enumerate() {
            let itf::Value::Record(mut state) = state.value else {
                bail!("{name}: state {n} is not a record")
            };
            // A scenario that ends with a step the model forbids leaves an
            // empty state for it. `seen` tries every such step anyway.
            if n == last && n > 0 && state.is_empty() {
                continue;
            }
            let mut field = |f: &str| state.remove(f).with_context(|| format!("{name}: no {f}"));
            let act = Act::deserialize(field("act")?)?;
            let model = Model::deserialize(field("s")?)?.seen();
            real.step(&act)
                .with_context(|| format!("{name}: step {n}, {act:?}"))?;
            let seen = real.seen()?;
            anyhow::ensure!(
                seen == model,
                "{name}: step {n}, {act:?}\nmodel: {model:#?}\nsigner: {seen:#?}"
            );
            *kinds.entry(act.kind).or_default() += 1;
        }
    }
    fs::remove_dir_all(&out)?;
    Ok(kinds)
}

#[test]
fn random_traces_replay_against_the_signer() -> Result<()> {
    let traces = std::env::var("P5_TRACES").unwrap_or_else(|_| "200".into());
    let kinds = replay(&[
        "run",
        "--max-steps",
        "20",
        "--max-samples",
        &traces,
        "--n-traces",
        &traces,
    ])?;
    // Every kind of step the model has, or this proved less than it says.
    for kind in [
        "approve",
        "startCeremony",
        "arm",
        "assertion",
        "observe",
        "cancel",
        "tick",
        "revoke",
        "crash",
    ] {
        assert!(kinds.contains_key(kind), "no {kind} in {kinds:?}");
    }
    Ok(())
}

#[test]
fn scenarios_replay_against_the_signer() -> Result<()> {
    let kinds = replay(&["test", "--max-samples", "1"])?;
    // Of the 22 scenarios, all but the one skipped above.
    assert_eq!(kinds["init"], 21);
    Ok(())
}
