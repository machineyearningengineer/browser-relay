//! The relay host's end of the provider channel to latch (latch docs/SEAM.md
//! C1, C5): what a session uses instead of the built-in provider once a
//! person has said so in `provider.json`. It proves this host's key, checks
//! latch's, follows latch's revocation log and its heartbeats, and says
//! whether a lease latch signed still holds.
//!
//! `Latch` does no I/O and reads no clock: `connect` carries the frames and
//! the actor (src/main.rs) passes them in with the time. It is shared with
//! the connections, which ask it about their leases.
//!
//! Nothing falls back to the built-in provider. A setting that cannot be
//! read, a latch that cannot be reached and a log not followed to its end all
//! refuse agents.
use crate::grants;
use anyhow::{Context, Result, anyhow, bail};
use ed25519_dalek::{SigningKey, VerifyingKey};
use latch_seam::{
    GENERATION, MAX_MESSAGE_BYTES,
    decode::{b64url_encode, decode_value},
    meaning::{
        Channel, RevocationLog, check_heartbeat, check_member, check_revocations, check_revoke,
        check_welcome, negotiate_for,
    },
    sign::{
        ProviderTranscript, Role, key_id, open_as, public_key, sign_provider_transcript,
        verify_provider_welcome,
    },
    types::{
        Approval, Capability, ChannelBinding, Decision, Envelope, ErrorTag, Heartbeat, Member,
        PasskeyApproval, PayloadType, Revoke, RevokeTarget,
    },
    validate::Target,
};
use serde_json::{Value as V, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::{ErrorKind, Read},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::UnixStream,
    sync::mpsc::{self, Receiver, Sender},
    time::timeout,
};

/// What a person set for one session. While it exists, latch decides there.
pub const FILE: &str = "provider.json";
/// This host's key, one for the account: latch pins it once for every session.
const HOST_KEY: &str = "host.key";
const OFFERED: [&str; 3] = ["seam.core", "seam.provider", "seam.passkey"];
/// Taken up only with a latch that offers them, so an older one sees no change.
const CALLER_META: &str = "seam.caller_meta";
/// Which devices may sync logins to this host (SEAM C2).
const SYNC: &str = "seam.sync";
/// Silence after which nothing is admitted (SEAM C5).
const SILENCE_MS: u64 = 15_000;
/// How long each side has to finish the handshake.
const HANDSHAKE_MS: u64 = 10_000;

pub const DAMAGED: &str = "this browser takes its decisions from latch, and that setting cannot be read, so nothing is allowed. Ask the person at the browser host to run browser-relay latch on again";
pub const CHANGED: &str = "who decides for this browser changed after it started, so nothing is allowed. Ask the person at the browser host to restart the session";
const AWAY: &str = "this browser takes its decisions from latch, which cannot be reached now, so nothing is allowed. Ask the person at the browser host to check that latch is running";

/// Where latch is and the key it must prove.
#[derive(Clone, Debug, PartialEq)]
pub struct Setting {
    socket: PathBuf,
    key: VerifyingKey,
}

/// The session's setting: `None` where the built-in provider decides, and an
/// error, never `None`, when it is there but cannot be read.
pub fn setting(dir: &Path) -> Option<Result<Setting, &'static str>> {
    let bytes = match fs::read(dir.join(FILE)) {
        Err(e) if e.kind() == ErrorKind::NotFound => return None,
        other => other,
    };
    let read = || -> Option<Setting> {
        let v: V = serde_json::from_slice(&bytes.ok()?).ok()?;
        let socket = PathBuf::from(v["socket"].as_str()?);
        Some(Setting {
            key: public_key(v["key"].as_str()?).ok()?,
            socket: (v["provider"] == "latch" && socket.is_absolute()).then_some(socket)?,
        })
    };
    Some(read().ok_or(DAMAGED))
}

fn offered(theirs: &[Capability]) -> Vec<Capability> {
    let extra = [CALLER_META, SYNC];
    OFFERED
        .iter()
        .chain(
            extra
                .iter()
                .filter(|e| theirs.iter().any(|c| c.as_str() == **e)),
        )
        .filter_map(|c| serde_json::from_value(json!(c)).ok())
        .collect()
}

pub fn failure(tag: ErrorTag) -> V {
    let mut frame = json!({"type": "error", "tag": tag});
    if tag == ErrorTag::MeaningVersionMismatch {
        frame["supported"] = json!([GENERATION]);
    }
    frame
}

/// What the actor does with a frame it passed in.
#[derive(Debug, Default)]
pub struct Out {
    pub send: Vec<V>,
    /// End the channel. `connect` opens another.
    pub close: bool,
    /// Entries of the revocation log were applied: end what they cover.
    pub revoked: bool,
    /// Something for whoever asked latch to decide.
    pub said: Option<Said>,
    /// Devices latch let sync logins here, and keys it removed.
    pub granted: Option<String>,
    pub removed: BTreeSet<String>,
}
/// Signed by latch, but not checked against what was asked.
#[derive(Debug)]
pub enum Said {
    Decision(Box<Decision>),
    /// It refused to decide the operation with this ID.
    Failed(String),
    Approval(Box<Approval>),
    Passkey(Box<PasskeyApproval>),
    /// It has the receipt with this operation ID and sequence number.
    Acked(V, V),
    /// It asks, under this query ID, what became of these operations.
    Query(V, Vec<V>),
}
impl Out {
    fn send(frame: V) -> Self {
        Self {
            send: vec![frame],
            ..Self::default()
        }
    }
    fn said(said: Option<Said>) -> Self {
        Self {
            said,
            ..Self::default()
        }
    }
}

/// What this host signed, to check `welcome` against.
struct Asked {
    provider_nonce: Vec<u8>,
    host_nonce: [u8; 32],
    hello: Vec<Capability>,
    ours: Vec<Capability>,
    /// Both offered `seam.caller_meta`.
    caller: bool,
}

enum Phase {
    Down,
    /// Connected; latch speaks first.
    Greeting,
    Proving(Asked),
    Open {
        id: String,
        heartbeats: u64,
        caller: bool,
    },
}

struct State {
    phase: Phase,
    /// When the channel was opened, on the clock nobody can set back.
    since: u64,
    /// The newest accepted heartbeat: how old it was when it arrived, and
    /// when that was.
    beat: Option<(u64, u64)>,
    log: RevocationLog,
    /// A `revocation_sync` is on its way.
    syncing: bool,
    /// Revoked leases, and grants whose leases are.
    leases: BTreeSet<String>,
    /// The last entry that revoked each agent, and each Identity. Each cuts
    /// the leases issued before it, as `latch_seam::revoke` says: one for an
    /// Identity also those that cover others besides.
    agents: BTreeMap<String, u64>,
    identities: BTreeMap<String, u64>,
    /// This host itself was. That is permanent for its key.
    host: bool,
    /// latch offered `seam.sync`, the devices it has yet to decide about, by
    /// key ID with their key and label, and every other key it removed.
    sync: bool,
    devices: BTreeMap<String, (String, String)>,
    removed: BTreeSet<String>,
    /// What both ends of this channel can do.
    agreed: Vec<Capability>,
    /// What a test says both ends can do, on every channel.
    #[cfg(test)]
    also: Vec<Capability>,
    /// Why there is no channel, for the person.
    problem: Option<&'static str>,
}

/// A lease as the revocation log sees it.
pub struct Leased<'a> {
    pub agent: &'a str,
    pub lease_id: &'a str,
    /// What it was issued under, or nothing.
    pub parent: &'a str,
    /// How far latch's log had got when it was issued, if it says.
    pub after: Option<u64>,
    /// Every Identity it covers, not only this session's.
    pub identities: &'a [String],
}

pub struct Latch {
    dir: PathBuf,
    setting: Setting,
    host: SigningKey,
    state: Mutex<State>,
}
impl std::fmt::Debug for Latch {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Latch")
    }
}
impl PartialEq for Latch {
    fn eq(&self, other: &Self) -> bool {
        std::ptr::eq(self, other)
    }
}

impl Latch {
    /// The session's client, or `None` where the built-in provider decides.
    pub fn open(dir: &Path) -> Result<Option<Arc<Self>>> {
        let setting = match setting(dir) {
            None => return Ok(None),
            Some(s) => s.map_err(|why| anyhow!("{FILE}: {why}"))?,
        };
        let account = dir.parent().context("No account directory")?;
        Ok(Some(Arc::new(Self {
            host: grants::key_file(account, HOST_KEY)?,
            dir: dir.into(),
            setting,
            state: Mutex::new(State {
                phase: Phase::Down,
                since: 0,
                beat: None,
                log: RevocationLog::default(),
                syncing: false,
                leases: BTreeSet::new(),
                agents: BTreeMap::new(),
                identities: BTreeMap::new(),
                host: false,
                sync: false,
                devices: BTreeMap::new(),
                removed: BTreeSet::new(),
                agreed: vec![],
                #[cfg(test)]
                also: vec![],
                problem: None,
            }),
        })))
    }

    #[cfg(test)]
    pub fn host(&self) -> VerifyingKey {
        self.host.verifying_key()
    }

    fn state(&self) -> MutexGuard<'_, State> {
        // Nothing panics while it holds the lock.
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The key every message and lease of latch's is checked against.
    pub fn key(&self) -> VerifyingKey {
        self.setting.key
    }

    /// That key's ID.
    pub fn kid(&self) -> String {
        key_id(&self.setting.key)
    }

    /// The ID of this host's own key, by which latch knows it.
    pub fn host_kid(&self) -> String {
        key_id(&self.host.verifying_key())
    }

    /// Why no operation may be admitted now, if so: the setting is not what
    /// the session started with, there is no channel, the revocation log is
    /// behind, or latch has been silent (SEAM C5).
    pub fn blocked(&self, uptime: u64) -> Option<&'static str> {
        if setting(&self.dir) != Some(Ok(self.setting.clone())) {
            return Some(CHANGED);
        }
        let s = self.state();
        let alive = s
            .beat
            .is_some_and(|(age, at)| age + uptime.saturating_sub(at) < SILENCE_MS);
        let up = matches!(s.phase, Phase::Open { .. }) && s.log.synced() && alive && !s.host;
        (!up).then(|| s.problem.unwrap_or(AWAY))
    }

    /// Whether a revoke latch logged covers this lease.
    pub fn revoked(&self, l: &Leased<'_>) -> bool {
        let s = self.state();
        let before = |seq: &u64| l.after.is_none_or(|after| after < *seq);
        s.host
            || s.leases.contains(l.lease_id)
            || s.leases.contains(l.parent)
            || s.agents.get(l.agent).is_some_and(before)
            // Every lease covers one, so this names one saved without them.
            || l.identities.is_empty()
            || l.identities
                .iter()
                .any(|i| s.identities.get(i).is_some_and(before))
    }

    /// `connect` reached latch's socket.
    pub fn up(&self, uptime: u64) {
        let mut s = self.state();
        s.phase = Phase::Greeting;
        s.since = uptime;
        s.beat = None;
        s.syncing = false;
    }

    pub fn down(&self) {
        let mut s = self.state();
        s.phase = Phase::Down;
        s.beat = None;
    }

    /// The devices latch has yet to decide about, and what to send it now for
    /// those that are new.
    pub fn wants(&self, devices: BTreeMap<String, (String, String)>) -> Vec<V> {
        let mut s = self.state();
        let before = std::mem::take(&mut s.devices);
        s.devices = devices.clone();
        s.devices.retain(|kid, _| !before.contains_key(kid));
        let ask = members(&s);
        s.devices = devices;
        ask
    }

    /// Whether the handshake is done, so receipts can be sent.
    pub fn proven(&self) -> bool {
        matches!(self.state().phase, Phase::Open { .. })
    }

    /// Whether latch can do this too, as this channel or the last one agreed.
    pub fn offers(&self, capability: &str) -> bool {
        let s = self.state();
        #[cfg(test)]
        if s.also.iter().any(|c| json!(c) == capability) {
            return true;
        }
        s.agreed.iter().any(|c| json!(c) == capability)
    }

    /// As if both ends agreed on this too, or no longer on any such thing.
    #[cfg(test)]
    pub fn agree(&self, capability: Option<&str>) {
        let capability = capability.map(|c| serde_json::from_value(json!(c)));
        self.state().also = capability.into_iter().flatten().collect();
    }

    /// Whether latch agreed to be told the caller's tag (SEAM C6).
    pub fn takes_caller(&self) -> bool {
        matches!(self.state().phase, Phase::Open { caller: true, .. })
    }

    /// Whether latch took too long over the handshake.
    pub fn stalled(&self, uptime: u64) -> bool {
        let s = self.state();
        matches!(s.phase, Phase::Greeting | Phase::Proving(_))
            && uptime.saturating_sub(s.since) >= HANDSHAKE_MS
    }

    /// One line latch sent.
    pub fn line(&self, bytes: &[u8], now: u64, uptime: u64) -> Out {
        let mut s = self.state();
        let handled = match std::mem::replace(&mut s.phase, Phase::Down) {
            Phase::Down => return Out::default(),
            Phase::Greeting => self.greeted(&mut s, bytes),
            Phase::Proving(asked) => self.welcomed(&mut s, &asked, bytes),
            open @ Phase::Open { .. } => {
                s.phase = open;
                // A message refused after the handshake leaves the channel open.
                return self
                    .message(&mut s, bytes, now, uptime)
                    .unwrap_or_else(|tag| Out::send(failure(tag)));
            }
        };
        handled.unwrap_or_else(|(tag, why)| {
            s.problem = Some(why);
            Out {
                // latch's own error needs no answer.
                send: tag.map(failure).into_iter().collect(),
                close: true,
                ..Out::default()
            }
        })
    }

    fn greeted(&self, s: &mut State, bytes: &[u8]) -> Result<Out, Failed> {
        let hello = handshake(bytes, "hello")?;
        let theirs: Vec<Capability> =
            serde_json::from_value(hello["capabilities"].clone()).map_err(|_| BROKEN)?;
        let ours = offered(&theirs);
        let generation = hello["generation"].as_str().unwrap_or_default();
        let agreed = negotiate_for("seam.provider", GENERATION, &ours, generation, &theirs)
            .map_err(|tag| (Some(tag), mismatch(tag)))?;
        // Relay reaches latch over a Unix socket only, which the OS vouches for.
        if hello["binding"] != "unix" {
            return Err((Some(ErrorTag::AuthBadSignature), BROKEN.1));
        }
        let provider_nonce =
            latch_seam::decode::b64url_decode(hello["nonce"].as_str().unwrap_or_default())
                .map_err(|tag| (Some(tag), BROKEN.1))?;
        let mut host_nonce = [0u8; 32];
        getrandom::fill(&mut host_nonce).map_err(|_| (None, AWAY))?;
        let asked = Asked {
            provider_nonce,
            host_nonce,
            hello: theirs,
            ours,
            caller: agreed.iter().any(|c| c.as_str() == CALLER_META),
        };
        let kid = key_id(&self.host.verifying_key());
        let proof = sign_provider_transcript(&self.host, &asked.transcript(&kid), Role::Host, None);
        let capabilities = json!(asked.ours);
        s.phase = Phase::Proving(asked);
        Ok(Out::send(json!({
            "type": "auth", "generation": GENERATION,
            "tool": {"name": "browser-relay", "version": env!("CARGO_PKG_VERSION")},
            "capabilities": capabilities, "host_kid": kid,
            "nonce": b64url_encode(&host_nonce), "proof": proof,
        })))
    }

    fn welcomed(&self, s: &mut State, asked: &Asked, bytes: &[u8]) -> Result<Out, Failed> {
        let welcome = handshake(bytes, "welcome")?;
        let id = welcome["channel_id"].as_str().unwrap_or_default();
        let seq = welcome["revocation_seq"].as_u64().unwrap_or_default();
        let proof = welcome["proof"].as_str().unwrap_or_default();
        let kid = key_id(&self.host.verifying_key());
        verify_provider_welcome(&self.setting.key, &asked.transcript(&kid), id, seq, proof)
            .map_err(|tag| (Some(tag), "what answers as latch does not hold the key this browser was given for it, so nothing is allowed. Ask the person at the browser host to run browser-relay latch on with latch's key"))?;
        s.log = check_welcome(seq, s.log).map_err(|tag| {
            (Some(tag), "latch's record of revokes is shorter than it was, so nothing is allowed. Ask the person at the browser host whether latch was restored from an old copy")
        })?;
        s.phase = Phase::Open {
            id: id.into(),
            heartbeats: 0,
            caller: asked.caller,
        };
        s.problem = None;
        s.agreed = asked.ours.clone();
        s.agreed.retain(|c| asked.hello.contains(c));
        s.sync = asked.hello.iter().any(|c| c.as_str() == SYNC);
        // `sync` asks about devices too, but only when the log is behind.
        let mut send = sync(s);
        if send.is_empty() {
            send = members(s);
        }
        Ok(Out {
            send,
            ..Out::default()
        })
    }

    fn message(&self, s: &mut State, bytes: &[u8], now: u64, uptime: u64) -> Result<Out, ErrorTag> {
        let m = decode_value(Target::ProviderToHost, bytes)?;
        match m["type"].as_str().unwrap_or_default() {
            "heartbeat" => {
                let hb: Heartbeat =
                    self.signed(&m["heartbeat"], PayloadType::Heartbeat, Target::Heartbeat)?;
                let Phase::Open { id, heartbeats, .. } = &mut s.phase else {
                    return Ok(Out::default());
                };
                let channel = Channel {
                    channel_id: id,
                    heartbeat_seq: *heartbeats,
                    log: s.log,
                };
                match check_heartbeat(&hb, &channel) {
                    Ok(()) => {
                        *heartbeats = *hb.seq;
                        // Its age counts, so one held up on the way cannot
                        // stretch the window; one from ahead of this clock
                        // counts from now. An older one never replaces it.
                        let beat = (now.saturating_sub(*hb.issued_at_ms), uptime);
                        let left = |(age, at): (u64, u64)| at as i128 - age as i128;
                        if s.beat.is_none_or(|was| left(was) <= left(beat)) {
                            s.beat = Some(beat);
                        }
                        Ok(Out::default())
                    }
                    Err(ErrorTag::MeaningSequenceGap) => {
                        s.log = s.log.named(*hb.revocation_seq);
                        // An answer lost on the way is asked for again.
                        s.syncing = false;
                        Ok(self.behind(s))
                    }
                    Err(tag) => Err(tag),
                }
            }
            "revoke" => {
                let revoke: Revoke =
                    self.signed(&m["revoke"], PayloadType::Revoke, Target::Revoke)?;
                match check_revoke(&revoke, s.log.applied) {
                    Ok(()) => {
                        self.apply(s, &revoke);
                        s.log = RevocationLog {
                            applied: *revoke.seq,
                            head: s.log.head.max(*revoke.seq),
                        };
                        Ok(Out {
                            revoked: true,
                            removed: s.removed.clone(),
                            ..Out::default()
                        })
                    }
                    Err(ErrorTag::MeaningSequenceGap) => {
                        s.log = s.log.named(*revoke.seq);
                        Ok(self.behind(s))
                    }
                    Err(tag) => Err(tag),
                }
            }
            "revocations" => {
                s.syncing = false;
                let page = m["revokes"].as_array().into_iter().flatten();
                let page: Vec<Revoke> = page
                    .map(|r| self.signed(r, PayloadType::Revoke, Target::Revoke))
                    .collect::<Result<_, _>>()?;
                let latest = m["latest_seq"].as_u64().unwrap_or_default();
                let after = check_revocations(&page, latest, s.log)?;
                let applied = s.log.applied;
                for revoke in page.iter().filter(|r| *r.seq > applied) {
                    self.apply(s, revoke);
                }
                let revoked = after.applied > applied;
                s.log = after;
                Ok(Out {
                    revoked,
                    removed: s.removed.clone(),
                    send: sync(s),
                    ..Out::default()
                })
            }
            // Only for a device this host asked about, and never one the log
            // removed: that is for good.
            "member" if s.sync => {
                let member: Member =
                    self.signed(&m["member"], PayloadType::Member, Target::Member)?;
                let kid = member.key_id.to_string();
                if s.removed.contains(&kid) {
                    return Ok(Out::default());
                }
                let asked: Vec<&str> = s.devices.keys().map(String::as_str).collect();
                check_member(&member, &asked)?;
                Ok(Out {
                    granted: Some(kid),
                    ..Out::default()
                })
            }
            // latch refused something this host sent. It stays open.
            "error" => {
                eprintln!("Browser Relay: latch refused a message: {}", m["tag"]);
                let failed = m["operation_id"].as_str();
                Ok(Out::said(failed.map(|id| Said::Failed(id.into()))))
            }
            "decision" => {
                let kind = PayloadType::Decision;
                let d = self.signed(&m["decision"], kind, Target::Decision)?;
                Ok(Out::said(Some(Said::Decision(Box::new(d)))))
            }
            // Approvals go to every session of this host (SEAM C1), so one
            // for another session's operation is no error.
            "approval" => {
                let kind = PayloadType::Approval;
                let a = self.signed(&m["approval"], kind, Target::Approval)?;
                Ok(Out::said(Some(Said::Approval(Box::new(a)))))
            }
            "passkey_approval" => {
                let kind = PayloadType::PasskeyApproval;
                let a = self.signed(&m["approval"], kind, Target::PasskeyApproval)?;
                Ok(Out::said(Some(Said::Passkey(Box::new(a)))))
            }
            "receipt_ack" => {
                let acked = Said::Acked(m["operation_id"].clone(), m["seq"].clone());
                Ok(Out::said(Some(acked)))
            }
            "receipt_query" => {
                let ids = m["operation_ids"].as_array().cloned().unwrap_or_default();
                Ok(Out::said(Some(Said::Query(m["query_id"].clone(), ids))))
            }
            // Needs a capability this host did not offer.
            "member" | "dispatch_ack" => Err(ErrorTag::MeaningNoCommonCapability),
            // Nothing was asked that these could answer.
            _ => Err(ErrorTag::MeaningUnknownOperation),
        }
    }

    /// Refuses a message that skipped entries of the log, and asks for them.
    fn behind(&self, s: &mut State) -> Out {
        let mut out = Out::send(failure(ErrorTag::MeaningSequenceGap));
        out.send.extend(sync(s));
        out
    }

    fn signed<T: serde::de::DeserializeOwned>(
        &self,
        envelope: &V,
        kind: PayloadType,
        target: Target,
    ) -> Result<T, ErrorTag> {
        let envelope: Envelope =
            serde_json::from_value(envelope.clone()).map_err(|_| ErrorTag::SchemaInvalid)?;
        open_as(&envelope, &[self.setting.key], kind, target)
    }

    fn apply(&self, s: &mut State, revoke: &Revoke) {
        match &revoke.target {
            RevokeTarget::Lease { lease_id } => {
                s.leases.insert(lease_id.to_string());
            }
            RevokeTarget::Agent { agent } => {
                s.agents.insert(agent.to_string(), *revoke.seq);
            }
            RevokeTarget::Identity { identity } => {
                s.identities.insert(identity.to_string(), *revoke.seq);
            }
            RevokeTarget::Device { kid } if kid.as_str() == key_id(&self.host.verifying_key()) => {
                s.host = true;
                s.problem = Some(
                    "latch revoked this browser host, so nothing is allowed. Ask the person at the browser host to pair it with latch again",
                );
            }
            RevokeTarget::Device { kid } => {
                s.devices.remove(kid.as_str());
                s.removed.insert(kid.to_string());
            }
        }
    }
}

impl Asked {
    fn transcript<'a>(&'a self, kid: &'a str) -> ProviderTranscript<'a> {
        ProviderTranscript {
            generation: GENERATION,
            provider_nonce: &self.provider_nonce,
            host_nonce: &self.host_nonce,
            binding: ChannelBinding::Unix,
            binding_value: &[],
            hello_capabilities: &self.hello,
            auth_capabilities: &self.ours,
            host_kid: kid,
        }
    }
}

/// Why a handshake failed: what to tell latch, and the person.
type Failed = (Option<ErrorTag>, &'static str);
const BROKEN: Failed = (
    Some(ErrorTag::SchemaInvalid),
    "what answers on latch's socket does not speak as latch does, so nothing is allowed. Ask the person at the browser host to check browser-relay latch",
);

fn mismatch(tag: ErrorTag) -> &'static str {
    if tag == ErrorTag::MeaningVersionMismatch {
        "latch and Browser Relay speak different versions, so nothing is allowed. Ask the person at the browser host to update both"
    } else {
        "latch and Browser Relay have too little in common to work together, so nothing is allowed. Ask the person at the browser host to update both"
    }
}

/// The handshake frame that must come now.
fn handshake(bytes: &[u8], kind: &str) -> Result<V, Failed> {
    let v = decode_value(Target::ProviderHandshake, bytes).map_err(|tag| (Some(tag), BROKEN.1))?;
    if v["type"] == kind {
        return Ok(v);
    }
    if v["type"] != "error" {
        return Err(BROKEN);
    }
    let tag = serde_json::from_value(v["tag"].clone()).unwrap_or(ErrorTag::SchemaInvalid);
    Err((
        None,
        match tag {
            ErrorTag::MeaningVersionMismatch | ErrorTag::MeaningNoCommonCapability => mismatch(tag),
            _ => {
                "latch does not accept this browser host, so nothing is allowed. Ask the person at the browser host to pair it with latch"
            }
        },
    ))
}

/// Asks for the entries of the log this host lacks, once at a time, and first
/// about each device latch has yet to decide on: latch answers in that order,
/// so a grant that was lost comes with them (SEAM C2).
fn sync(s: &mut State) -> Vec<V> {
    if s.log.synced() || std::mem::replace(&mut s.syncing, true) {
        return vec![];
    }
    let mut ask = members(s);
    ask.push(json!({"type": "revocation_sync", "after_seq": s.log.applied}));
    ask
}

fn members(s: &State) -> Vec<V> {
    if !s.sync || !matches!(s.phase, Phase::Open { .. }) {
        return vec![];
    }
    s.devices.iter().map(|(_, (key, label))| {
        json!({"type": "member_request", "request_id": uuid::Uuid::new_v4().to_string(), "key": key, "label": label})
    }).collect()
}

/// What `connect` tells the actor.
pub enum Wire {
    Up(Sender<V>),
    Line(Vec<u8>),
    Down,
}

/// Keeps a connection to latch's socket, opening another when one ends, until
/// the actor stops listening. The actor ends one by dropping its sender.
pub async fn connect(latch: Arc<Latch>, events: Sender<Wire>) {
    let mut wait = Duration::from_millis(250);
    while !events.is_closed() {
        if let Ok(stream) = reach(&latch.setting.socket).await {
            let (tx, rx) = mpsc::channel(64);
            if events.send(Wire::Up(tx)).await.is_err() {
                return;
            }
            let started = tokio::time::Instant::now();
            // Whatever ended it, the actor hears that it did.
            let _ = carry(stream, rx, &events).await;
            if events.send(Wire::Down).await.is_err() {
                return;
            }
            if started.elapsed() > Duration::from_secs(30) {
                wait = Duration::from_millis(250);
            }
        }
        tokio::time::sleep(wait).await;
        wait = (wait * 2).min(Duration::from_secs(5));
    }
}

/// Only this OS user's own process may answer as latch (SEAM C1).
async fn reach(path: &Path) -> Result<UnixStream> {
    let stream = timeout(Duration::from_secs(5), UnixStream::connect(path)).await??;
    if stream.peer_cred()?.uid() != rustix::process::geteuid().as_raw() {
        bail!("latch's socket belongs to another user")
    }
    Ok(stream)
}

async fn carry(stream: UnixStream, mut rx: Receiver<V>, events: &Sender<Wire>) -> Result<()> {
    let (read, mut write) = stream.into_split();
    let mut read = BufReader::new(read);
    let mut line = Vec::new();
    loop {
        // One more byte than a frame and its LF may have.
        let limit = (MAX_MESSAGE_BYTES + 2).saturating_sub(line.len()) as u64;
        let mut next = (&mut read).take(limit);
        tokio::select! {
            // Keeps what it read in `line` if the other branch wins.
            n = next.read_until(b'\n', &mut line) => {
                n?;
                // Cut off or too long: the framing is lost.
                if line.pop() != Some(b'\n') {
                    return Ok(());
                }
                events.send(Wire::Line(std::mem::take(&mut line))).await?;
            }
            out = rx.recv() => {
                let Some(v) = out else { return Ok(()) };
                let bytes = format!("{v}\n");
                timeout(Duration::from_secs(5), write.write_all(bytes.as_bytes())).await??;
            }
        }
    }
}

/// `browser-relay-core --latch SESSION_DIR`: one JSON request on stdin, one
/// JSON reply on stdout, for `browser-relay latch`.
pub fn main(dir: &Path) -> Result<()> {
    let mut input = String::new();
    std::io::stdin().take(4096).read_to_string(&mut input)?;
    let reply = serde_json::from_str::<V>(&input)
        .context("Invalid request")
        .and_then(|request| handle(dir, &request))
        .unwrap_or_else(|e| json!({"error": format!("{e:#}")}));
    println!("{reply}");
    Ok(())
}

/// The key a request to have latch decide names, as sent and as read.
fn wanted<'a>(dir: &Path, request: &'a V) -> Result<(&'a str, VerifyingKey)> {
    grants::identity(dir)?;
    let key = request["key"].as_str().context("Give latch's key")?;
    let to = public_key(key).map_err(|_| anyhow!("That is not a key latch prints"))?;
    Ok((key, to))
}

fn handle(dir: &Path, request: &V) -> Result<V> {
    match request["op"].as_str() {
        // What "on" would refuse, with nothing written.
        Some("check") => {
            wanted(dir, request)?;
            let account = dir.parent().context("No account directory")?;
            let host = match account.join(HOST_KEY).try_exists()? {
                true => Some(grants::key_file(account, HOST_KEY)?),
                false => None,
            };
            let host = host.map(|k| b64url_encode(k.verifying_key().as_bytes()));
            Ok(json!({"host_key": host}))
        }
        Some("on") => {
            let (key, to) = wanted(dir, request)?;
            let socket = request["socket"].as_str().context("Give latch's socket")?;
            if !Path::new(socket).is_absolute() {
                bail!("Give the socket as an absolute path")
            }
            let account = dir.parent().context("No account directory")?;
            let host = grants::key_file(account, HOST_KEY)?;
            // With "keep", what is set already is left as it is.
            let same = Setting {
                socket: socket.into(),
                key: to,
            };
            if request["keep"] != true || setting(dir) != Some(Ok(same)) {
                let set = json!({"provider": "latch", "socket": socket, "key": key});
                grants::durable_write(dir, FILE, &serde_json::to_vec(&set)?)?;
            }
            Ok(json!({"host_key": b64url_encode(host.verifying_key().as_bytes())}))
        }
        Some("off") => {
            match fs::remove_file(dir.join(FILE)) {
                Err(e) if e.kind() != ErrorKind::NotFound => return Err(e.into()),
                _ => fs::File::open(dir)?.sync_all()?,
            }
            Ok(json!({}))
        }
        Some("show") => Ok(match setting(dir) {
            None => json!({"provider": "built-in"}),
            Some(Err(_)) => json!({"provider": "latch", "damaged": true}),
            Some(Ok(s)) => json!({"provider": "latch", "socket": s.socket}),
        }),
        _ => bail!("Unknown request"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider::{Out as Sent, Provider};
    use latch_seam::sign::sign_envelope;
    use std::os::unix::fs::MetadataExt;

    const NOW: u64 = 1_800_000_000_000;

    /// A session set to a latch played by the built-in provider, which speaks
    /// the same channel.
    struct Bench {
        account: PathBuf,
        key: SigningKey,
        provider: Provider,
        latch: Arc<Latch>,
        channel: u64,
    }
    impl Drop for Bench {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.account);
        }
    }
    fn set(dir: &Path, key: &SigningKey) -> V {
        let key = b64url_encode(key.verifying_key().as_bytes());
        handle(
            dir,
            &json!({"op": "on", "key": key, "socket": "/nowhere/provider.sock"}),
        )
        .unwrap()
    }
    impl Bench {
        fn new() -> Self {
            let account = std::env::temp_dir().join(format!("latch-{}", uuid::Uuid::new_v4()));
            let dir = account.join("work");
            fs::create_dir_all(&dir).unwrap();
            let key = SigningKey::from_bytes(&[1; 32]);
            let host = set(&dir, &key);
            let host = public_key(host["host_key"].as_str().unwrap()).unwrap();
            Self {
                provider: Provider::new(key.clone(), host),
                latch: Latch::open(&dir).unwrap().unwrap(),
                account,
                key,
                channel: 0,
            }
        }
        fn dir(&self) -> PathBuf {
            self.account.join("work")
        }
        /// Passes frames both ways until nobody has more to say.
        fn pump(&mut self, mut frames: Vec<Sent>, now: u64, uptime: u64) -> Out {
            let mut all = Out::default();
            while !frames.is_empty() {
                let mut next = vec![];
                for f in frames {
                    let Sent::Send(_, v) = f else { continue };
                    let out = self.latch.line(v.to_string().as_bytes(), now, uptime);
                    all.close |= out.close;
                    all.revoked |= out.revoked;
                    for v in out.send {
                        all.send.push(v.clone());
                        let line = v.to_string();
                        next.extend(self.provider.line(self.channel, line.as_bytes(), now));
                    }
                }
                frames = next;
            }
            all
        }
        fn connect(&mut self, uptime: u64) -> Out {
            self.channel += 1;
            self.latch.up(uptime);
            let hello = self.provider.open(self.channel).unwrap();
            self.pump(hello, NOW, uptime)
        }
        fn beat(&mut self, now: u64, uptime: u64) -> Out {
            let beat = self.provider.heartbeat(now).unwrap();
            self.pump(beat, now, uptime)
        }
        fn log(&mut self, target: V) -> Vec<Sent> {
            let target = serde_json::from_value(target).unwrap();
            self.provider.revoke(&target, NOW).unwrap()
        }
        fn tell(&self, v: &V) -> Out {
            self.latch.line(v.to_string().as_bytes(), NOW, 0)
        }
        fn hello(&self) -> V {
            json!({"type": "hello", "generation": GENERATION,
                "tool": {"name": "latch", "version": "9"},
                "capabilities": ["seam.core", "seam.new", "seam.provider"],
                "nonce": b64url_encode(&[5; 32]), "binding": "unix"})
        }
    }
    fn lease<'a>(agent: &'a str, lease_id: &'a str) -> Leased<'a> {
        static IDS: std::sync::LazyLock<[String; 2]> =
            std::sync::LazyLock::new(|| ["home".into(), "work".into()]);
        Leased {
            identities: &*IDS,
            agent,
            lease_id,
            parent: "grant-1",
            after: None,
        }
    }

    #[test]
    fn nothing_is_admitted_without_a_live_channel() {
        let mut b = Bench::new();
        assert_eq!(b.latch.blocked(0), Some(AWAY));
        assert!(!b.connect(0).close);
        assert_eq!(b.latch.blocked(0), Some(AWAY), "no heartbeat yet");
        b.beat(NOW, 100);
        assert_eq!(b.latch.blocked(100), None);
        assert_eq!(b.latch.blocked(100 + SILENCE_MS - 1), None);
        assert_eq!(b.latch.blocked(100 + SILENCE_MS), Some(AWAY));
        // One held up on the way counts from when it was sent, and one from
        // ahead of this clock from now.
        let late = b.provider.heartbeat(NOW).unwrap();
        b.pump(late, NOW + 14_000, 20_000);
        assert_eq!(b.latch.blocked(20_999), None);
        assert_eq!(b.latch.blocked(21_000), Some(AWAY));
        b.beat(NOW + 60_000, 30_000);
        let ahead = b.provider.heartbeat(NOW + 99_000).unwrap();
        b.pump(ahead, NOW + 60_000, 30_000);
        assert_eq!(b.latch.blocked(30_000 + SILENCE_MS), Some(AWAY));
        // The channel gone, at once; back, only after another heartbeat.
        b.beat(NOW, 50_000);
        assert_eq!(b.latch.blocked(50_000), None);
        b.latch.down();
        assert_eq!(b.latch.blocked(50_000), Some(AWAY));
        b.connect(50_000);
        assert_eq!(b.latch.blocked(50_000), Some(AWAY));
        b.beat(NOW, 50_000);
        assert_eq!(b.latch.blocked(50_000), None);
    }

    #[test]
    fn a_heartbeat_counts_once_and_only_from_latch() {
        let mut b = Bench::new();
        b.connect(0);
        let beats = b.provider.heartbeat(NOW).unwrap();
        let [Sent::Send(_, beat)] = &beats[..] else {
            panic!("{beats:?}")
        };
        assert!(b.tell(beat).send.is_empty());
        let again = b.latch.line(beat.to_string().as_bytes(), NOW, 9_000);
        assert_eq!(again.send[0]["tag"], "meaning.stale_sequence");
        assert!(!again.close, "a refused message leaves the channel open");
        assert_eq!(b.latch.blocked(SILENCE_MS), Some(AWAY), "not refreshed");
        // Signed by another key, and one for another channel.
        let payload = json!({"type": "heartbeat", "channel_id": "ch-x", "seq": 9,
            "revocation_seq": 0, "issued_at_ms": NOW});
        for (key, tag) in [
            (SigningKey::from_bytes(&[9; 32]), "auth.unknown_key"),
            (b.key.clone(), "meaning.wrong_channel"),
        ] {
            let bytes = payload.to_string();
            let hb = sign_envelope(&key, PayloadType::Heartbeat, bytes.as_bytes()).unwrap();
            let out = b.tell(&json!({"type": "heartbeat", "heartbeat": hb}));
            assert_eq!(out.send[0]["tag"], tag);
        }
    }

    #[test]
    fn a_latch_it_does_not_understand_is_refused() {
        let b = Bench::new();
        let with = |k: &str, v: V| {
            let mut hello = b.hello();
            hello[k] = v;
            hello
        };
        for (frame, tag) in [
            (
                with("generation", json!("seam/v2")),
                "meaning.version_mismatch",
            ),
            (
                with("capabilities", json!(["seam.core", "seam.provider2"])),
                "meaning.no_common_capability",
            ),
            (with("binding", json!("tls-exporter")), "auth.bad_signature"),
            (with("extra", json!(1)), "schema.invalid"),
            (json!({"type": "revocations"}), "schema.invalid"),
        ] {
            b.latch.up(0);
            let out = b.tell(&frame);
            assert!(out.close, "{frame}");
            assert_eq!(out.send.len(), 1, "no proof is sent: {frame}");
            assert_eq!(out.send[0]["tag"], tag, "{frame}");
            if tag == "meaning.version_mismatch" {
                assert_eq!(out.send[0]["supported"], json!([GENERATION]));
                assert!(b.latch.blocked(0).unwrap().contains("update both"));
            }
        }
        // latch's own refusal is not answered.
        b.latch.up(0);
        let refusal = json!({"type": "error", "tag": "auth.unknown_key"});
        assert_eq!(b.tell(&b.hello()).send[0]["type"], "auth");
        let out = b.tell(&refusal);
        assert_eq!((out.send.len(), out.close), (0, true));
        assert!(b.latch.blocked(0).unwrap().contains("does not accept"));
        // Capabilities it does not know are not taken up.
        b.latch.up(0);
        let auth = b.tell(&b.hello());
        assert_eq!(auth.send[0]["capabilities"], json!(OFFERED));
        // A latch that never finishes is given up on.
        assert!(!b.latch.stalled(HANDSHAKE_MS - 1));
        assert!(b.latch.stalled(HANDSHAKE_MS));
    }

    #[test]
    fn only_the_pinned_latch_is_believed() {
        let mut b = Bench::new();
        // The same handshake by another key.
        let host = b.latch.host.verifying_key();
        b.provider = Provider::new(SigningKey::from_bytes(&[2; 32]), host);
        let out = b.connect(0);
        assert!(out.close);
        assert_eq!(out.send[1]["tag"], "auth.bad_signature");
        assert!(
            b.latch
                .blocked(0)
                .unwrap()
                .contains("does not hold the key")
        );
    }

    #[test]
    fn a_revoke_cuts_what_it_names_and_nothing_else() {
        for (target, cut) in [
            (
                json!({"type": "lease", "lease_id": "l-a"}),
                ["l-a"].as_slice(),
            ),
            (
                json!({"type": "lease", "lease_id": "grant-1"}),
                &["l-a", "l-b"],
            ),
            (json!({"type": "agent", "agent": "a"}), &["l-a"]),
            (
                json!({"type": "identity", "identity": "work"}),
                &["l-a", "l-b"],
            ),
            // Another browser's, but these leases cover it too.
            (
                json!({"type": "identity", "identity": "home"}),
                &["l-a", "l-b"],
            ),
            (json!({"type": "identity", "identity": "other"}), &[]),
            (
                json!({"type": "device", "kid": b64url_encode(&[7; 32])}),
                &[],
            ),
        ] {
            let mut b = Bench::new();
            b.connect(0);
            b.beat(NOW, 0);
            let pushed = b.log(target.clone());
            assert!(b.pump(pushed, NOW, 0).revoked);
            for (agent, id) in [("a", "l-a"), ("b", "l-b")] {
                let revoked = b.latch.revoked(&lease(agent, id));
                assert_eq!(revoked, cut.contains(&id), "{id} after {target}");
            }
            assert_eq!(b.latch.blocked(0), None, "{target}");
        }
        // This host itself: nothing holds, and nothing is admitted.
        let mut b = Bench::new();
        b.connect(0);
        b.beat(NOW, 0);
        let kid = key_id(&b.latch.host.verifying_key());
        let pushed = b.log(json!({"type": "device", "kid": kid}));
        b.pump(pushed, NOW, 0);
        assert!(b.latch.revoked(&lease("a", "l-a")));
        assert!(
            b.latch
                .blocked(0)
                .unwrap()
                .contains("revoked this browser host")
        );
    }

    /// Read from the start, as after a restart, a revoke ends the leases
    /// issued before it and not one an agent granted again got since.
    #[test]
    fn a_revoke_leaves_leases_issued_after_it() {
        let targets = [
            json!({"type": "agent", "agent": "a"}),
            json!({"type": "identity", "identity": "work"}),
            json!({"type": "identity", "identity": "home"}),
            json!({"type": "identity", "identity": "other"}),
            json!({"type": "lease", "lease_id": "l-a"}),
        ];
        for target in targets {
            let mut b = Bench::new();
            for t in [&json!({"type": "agent", "agent": "x"}), &target, &target] {
                b.log(t.clone());
            }
            b.connect(0);
            b.beat(NOW, 0);
            let revoke: Revoke = serde_json::from_value(json!({"type": "revoke",
                "seq": 3, "target": target, "issued_at_ms": NOW}))
            .unwrap();
            for after in [None, Some(0), Some(2), Some(3), Some(4)] {
                let mut v = json!({"type": "session_lease",
                    "lease_id": "l-a", "parent_lease_id": "grant-1", "agent": "a",
                    "session_key": b64url_encode(b.key.verifying_key().as_bytes()),
                    "scopes": ["act"], "identities": ["home", "work"],
                    "issued_at_ms": NOW, "expires_at_ms": NOW + 1});
                if let Some(n) = after {
                    v["revocation_seq"] = json!(n);
                }
                let ours = b.latch.revoked(&Leased {
                    after,
                    ..lease("a", "l-a")
                });
                let whole = serde_json::from_value(v).unwrap();
                let theirs = latch_seam::revoke::revoke_cuts(&revoke, &whole);
                assert_eq!(ours, theirs, "{after:?} {target}");
                let kept =
                    target["identity"] == "other" || target["type"] != "lease" && after >= Some(3);
                assert_eq!(ours, !kept, "{after:?} {target}");
            }
        }
    }

    #[test]
    fn the_log_is_followed_to_its_end_before_anything_is_admitted() {
        let mut b = Bench::new();
        // More than a page, while this host was away.
        for i in 0..600 {
            b.log(json!({"type": "lease", "lease_id": format!("l-{i}")}));
        }
        // Without the answers it is behind.
        b.latch.up(0);
        b.channel = 1;
        let hello = b.provider.open(1).unwrap();
        let [Sent::Send(_, hello)] = &hello[..] else {
            panic!("{hello:?}")
        };
        let auth = b.tell(hello).send.remove(0).to_string();
        let mut replies = b.provider.line(1, auth.as_bytes(), NOW);
        let Some(Sent::Send(_, welcome)) = replies.pop() else {
            panic!("{replies:?}")
        };
        let out = b.tell(&welcome);
        assert_eq!(
            out.send,
            [json!({"type": "revocation_sync", "after_seq": 0})]
        );
        assert!(!b.latch.revoked(&lease("a", "l-599")));
        let ask = b.beat(NOW, 0);
        assert_eq!(ask.send[0]["tag"], "meaning.sequence_gap");
        assert_eq!(ask.send[1]["type"], "revocation_sync");
        assert!(ask.revoked);
        assert!(b.latch.revoked(&lease("a", "l-599")));
        assert_eq!(b.latch.blocked(0), Some(AWAY), "that beat was refused");
        b.beat(NOW, 0);
        assert_eq!(b.latch.blocked(0), None);
        // A push that skips one stops everything until the gap is filled.
        b.log(json!({"type": "lease", "lease_id": "m-1"}));
        let pushed = b.log(json!({"type": "lease", "lease_id": "m-2"}));
        let [Sent::Send(_, second)] = &pushed[..] else {
            panic!("{pushed:?}")
        };
        let out = b.tell(second);
        assert_eq!(out.send[0]["tag"], "meaning.sequence_gap");
        assert_eq!(out.send[1]["after_seq"], 600);
        assert_eq!(b.latch.blocked(0), Some(AWAY));
        b.beat(NOW, 0);
        b.beat(NOW, 0);
        assert_eq!(b.latch.blocked(0), None);
        assert!(b.latch.revoked(&lease("a", "m-1")));
        // A log shorter than it was is not latch's log.
        let host = b.latch.host.verifying_key();
        b.provider = Provider::new(b.key.clone(), host);
        let out = b.connect(0);
        assert!(out.close);
        assert!(b.latch.blocked(0).unwrap().contains("shorter"));
        assert!(b.latch.revoked(&lease("a", "m-1")), "still cut");
    }

    #[test]
    fn only_no_setting_at_all_means_the_built_in_provider() {
        let b = Bench::new();
        let dir = b.dir();
        let good = fs::read(dir.join(FILE)).unwrap();
        assert!(matches!(setting(&dir), Some(Ok(_))));
        let key = b64url_encode(b.key.verifying_key().as_bytes());
        for bad in [
            String::new(),
            "{".into(),
            "{}".into(),
            json!({"provider": "built-in", "socket": "/s", "key": key}).to_string(),
            json!({"provider": "latch", "socket": "s", "key": key}).to_string(),
            json!({"provider": "latch", "socket": "/s", "key": "x"}).to_string(),
        ] {
            fs::write(dir.join(FILE), &bad).unwrap();
            assert_eq!(setting(&dir), Some(Err(DAMAGED)), "{bad}");
            assert!(Latch::open(&dir).is_err(), "{bad}");
            assert_eq!(b.latch.blocked(0), Some(CHANGED), "{bad}");
        }
        fs::remove_file(dir.join(FILE)).unwrap();
        fs::create_dir(dir.join(FILE)).unwrap();
        assert_eq!(
            setting(&dir),
            Some(Err(DAMAGED)),
            "one that cannot be opened"
        );
        fs::remove_dir(dir.join(FILE)).unwrap();
        // Switched off under a running session: it stops, and does not fall
        // back to the built-in provider.
        assert_eq!(setting(&dir), None);
        assert_eq!(b.latch.blocked(0), Some(CHANGED));
        fs::write(dir.join(FILE), &good).unwrap();
        assert_ne!(b.latch.blocked(0), Some(CHANGED));
        // Given another latch's key, the running session stops too.
        set(&dir, &SigningKey::from_bytes(&[3; 32]));
        assert_eq!(b.latch.blocked(0), Some(CHANGED));
    }

    #[test]
    fn a_saved_lease_ends_when_who_decides_changes() {
        let b = Bench::new();
        let granted = crate::handshake::granted(&b.account, "a").unwrap();
        let live = |v: &V, latch| {
            let bound = crate::handshake::Bound::restore(v, latch).unwrap();
            (bound.holds(&b.dir()), bound.grant_live(&b.dir()))
        };
        let built_in = granted.saved();
        assert_eq!(live(&built_in, None), (true, true));
        assert_eq!(live(&built_in, Some(&b.latch)), (false, false));
        // As latch's, with the same words in it: good there and nowhere else.
        let mut latchs = built_in.clone();
        latchs["provider"] = json!(key_id(&b.latch.key()));
        assert_eq!(live(&latchs, Some(&b.latch)), (true, true));
        assert_eq!(live(&latchs, None), (false, false));
        // Which revokes it came after, and what it covers, is saved with it.
        latchs["revocation_seq"] = json!(7);
        latchs["identities"] = json!(["home", "work"]);
        let back = crate::handshake::Bound::restore(&latchs, Some(&b.latch));
        let back = back.unwrap().saved();
        assert_eq!(back["revocation_seq"], 7);
        assert_eq!(back["identities"], latchs["identities"]);
        let mut bare = latchs.clone();
        bare.as_object_mut().unwrap().remove("identities");
        assert_eq!(live(&bare, Some(&b.latch)), (false, false));
        latchs["provider"] = json!("another latch");
        assert_eq!(live(&latchs, Some(&b.latch)), (false, false));
        // A record from before this was saved is the built-in provider's.
        let mut old = built_in;
        old.as_object_mut().unwrap().remove("provider");
        assert_eq!(live(&old, None), (true, true));
        assert_eq!(live(&old, Some(&b.latch)), (false, false));
    }

    #[test]
    fn one_host_key_serves_every_session_and_stays_private() {
        let b = Bench::new();
        let other = b.account.join("other");
        fs::create_dir(&other).unwrap();
        // Checking says what is wrong and writes nothing.
        let check = |dir: &Path, key: &V| handle(dir, &json!({"op": "check", "key": key}));
        let key = json!(b64url_encode(b.key.verifying_key().as_bytes()));
        // `other` has no host key of its own, as an account that never had one.
        let fresh = other.join("work");
        assert_eq!(check(&fresh, &key).unwrap(), json!({"host_key": null}));
        assert!(check(&other, &json!("x")).is_err());
        assert_eq!(fs::read_dir(&other).unwrap().count(), 0);
        let first = set(&b.dir(), &b.key);
        assert_eq!(check(&other, &key).unwrap(), first);
        assert_eq!(first, set(&other, &b.key));
        // Kept, what is set already is not written again.
        let inode = |dir: &Path| fs::metadata(dir.join(FILE)).unwrap().ino();
        let before = inode(&other);
        let socket = setting(&other).unwrap().unwrap().socket;
        let keep = json!({"op": "on", "key": key, "socket": socket, "keep": true});
        assert_eq!(first, handle(&other, &keep).unwrap());
        assert_eq!(before, inode(&other));
        let secret = fs::read_to_string(b.account.join(HOST_KEY)).unwrap();
        for said in [
            first.to_string(),
            handle(&b.dir(), &json!({"op": "show"}))
                .unwrap()
                .to_string(),
            fs::read_to_string(b.dir().join(FILE)).unwrap(),
            format!("{:?}", b.latch),
        ] {
            assert!(!said.contains(&secret), "{said}");
        }
        for (request, why) in [
            (json!({"op": "on", "key": "x", "socket": "/s"}), "not a key"),
            (
                json!({"op": "on", "key": first["host_key"], "socket": "s"}),
                "absolute",
            ),
        ] {
            let e = handle(&other, &request).unwrap_err().to_string();
            assert!(e.contains(why), "{e}");
        }
        handle(&b.dir(), &json!({"op": "off"})).unwrap();
        handle(&b.dir(), &json!({"op": "off"})).unwrap();
        assert_eq!(setting(&b.dir()), None);
    }

    #[tokio::test]
    async fn it_connects_again_and_never_takes_a_cut_off_line() {
        let mut b = Bench::new();
        let path = b.account.join("p.sock");
        let listener = tokio::net::UnixListener::bind(&path).unwrap();
        Arc::get_mut(&mut b.latch).unwrap().setting.socket = path;
        let (tx, mut rx) = mpsc::channel(8);
        let task = tokio::spawn(connect(b.latch.clone(), tx));
        for _ in 0..2 {
            let (mut latch, _) = listener.accept().await.unwrap();
            let Some(Wire::Up(out)) = rx.recv().await else {
                panic!("not up")
            };
            latch.write_all(b"{\"a\":1}\n{\"b\"").await.unwrap();
            assert!(matches!(rx.recv().await, Some(Wire::Line(l)) if l == b"{\"a\":1}"));
            out.send(json!({"c": 2})).await.unwrap();
            let mut said = [0; 8];
            latch.read_exact(&mut said).await.unwrap();
            assert_eq!(&said, b"{\"c\":2}\n");
            drop(latch);
            assert!(matches!(rx.recv().await, Some(Wire::Down)));
        }
        // The actor ends a connection by dropping its sender.
        let (mut latch, _) = listener.accept().await.unwrap();
        assert!(matches!(rx.recv().await, Some(Wire::Up(_))));
        assert_eq!(latch.read(&mut [0; 8]).await.unwrap(), 0);
        assert!(matches!(rx.recv().await, Some(Wire::Down)));
        // A line longer than a message ends it.
        let (mut latch, _) = listener.accept().await.unwrap();
        let Some(Wire::Up(_out)) = rx.recv().await else {
            panic!("not up")
        };
        let _ = latch.write_all(&vec![b'x'; MAX_MESSAGE_BYTES + 2]).await;
        assert!(matches!(rx.recv().await, Some(Wire::Down)));
        drop(rx);
        timeout(Duration::from_secs(10), task)
            .await
            .unwrap()
            .unwrap();
    }
}
