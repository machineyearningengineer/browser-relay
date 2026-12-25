//! SEAM's agent handshake on `agent.sock` (latch docs/SEAM.md C1). The host
//! says it runs it in its upgrade response (`HEADER`), sends `hello`, and
//! checks the client's `auth`: a session lease this Identity's provider key
//! signed, the session key's proof over this connection's transcript, and a
//! grant that still allows it. Where a person had latch decide
//! (src/latch.rs), the key is latch's and its revocation log stands in for
//! the grant. `welcome` then binds the connection to the
//! lease's agent and scope. Not part of the fuzzed actor.
use crate::{
    grants,
    latch::{Latch, Leased},
};
use anyhow::Result;
use latch_seam::{
    GENERATION,
    decode::{b64url_encode, decode_value},
    meaning::negotiate,
    sign::{AuthContext, key_id, verify_auth},
    types::{Capability, ChannelBinding, Envelope, ErrorTag, Scope},
};
use serde::Deserialize;
use serde_json::{Value as V, json};
use std::{fs, path::Path, sync::Arc};

/// Set on the upgrade response of a host that runs the handshake; its value
/// is the generation.
pub const HEADER: &str = "x-browser-relay-seam";
/// Set beside it where latch issues the leases, so a client asks latch.
pub const PROVIDER: &str = "x-browser-relay-provider";
/// Set with that to the session's Identity, for the client to name to latch.
pub const IDENTITY: &str = "x-browser-relay-identity";
const OFFERED: [&str; 1] = ["seam.core"];
/// What a client from before the handshake hears in reply to its first
/// request.
pub const OLD_CLIENT: &str = "This machine's Browser Relay predates the browser host's, which now checks each agent's grant. Update Browser Relay on this machine.";

/// What `auth` carries, once the frame decoded as `Handshake`.
#[derive(Deserialize)]
struct Auth {
    generation: String,
    capabilities: Vec<Capability>,
    scope: Scope,
    lease: Envelope,
    proof: String,
}

/// One connection's greeting.
pub struct Hello {
    nonce: [u8; 32],
    capabilities: Vec<Capability>,
}
impl Hello {
    pub fn new() -> Result<Self> {
        let mut nonce = [0u8; 32];
        getrandom::fill(&mut nonce).map_err(|e| anyhow::anyhow!("No randomness: {e}"))?;
        let capabilities = OFFERED
            .iter()
            .map(|c| serde_json::from_value(json!(c)))
            .collect::<Result<_, _>>()?;
        Ok(Self {
            nonce,
            capabilities,
        })
    }
    pub fn frame(&self) -> V {
        json!({
            "type": "hello",
            "generation": GENERATION,
            "tool": {"name": "browser-relay", "version": env!("CARGO_PKG_VERSION")},
            "capabilities": OFFERED,
            "nonce": b64url_encode(&self.nonce),
            "binding": "unix",
        })
    }
}

/// What the lease itself says.
struct Issued {
    id: String,
    expires_at_ms: u64,
    parent_expires_at_ms: Option<u64>,
    revocation_seq: Option<u64>,
    identities: Vec<String>,
}

/// The agent a welcomed connection speaks for, and what it may do.
#[derive(Clone, Debug, PartialEq)]
pub struct Bound {
    pub agent: String,
    /// The lease's scope is `act`; otherwise only `status` (and its events).
    pub act: bool,
    grant_id: String,
    lease_id: String,
    lease_expires_at_ms: u64,
    /// When the grant ended as the lease was issued: how long a page it left
    /// for a person still counts under the lease (SEAM C3).
    parent_expires_at_ms: Option<u64>,
    /// Which revokes it was issued after, if it says (SEAM C5).
    revocation_seq: Option<u64>,
    /// Every Identity the lease covers: a revoke of any of them ends it.
    identities: Vec<String>,
    /// The same moment on `uptime_ms`, a clock nobody can set back.
    ends_ms: u64,
    /// Whose log says the lease was revoked; none for built-in grants.
    latch: Option<Arc<Latch>>,
}
impl Bound {
    fn new(
        agent: String,
        act: bool,
        grant_id: String,
        lease: Issued,
        now: u64,
        latch: Option<&Arc<Latch>>,
    ) -> Self {
        let expires = lease.expires_at_ms;
        Self {
            agent,
            act,
            grant_id,
            lease_id: lease.id,
            lease_expires_at_ms: expires,
            parent_expires_at_ms: lease.parent_expires_at_ms,
            revocation_seq: lease.revocation_seq,
            identities: lease.identities,
            ends_ms: uptime_ms() + expires.saturating_sub(now),
            latch: latch.cloned(),
        }
    }
    /// What a later start needs to check the lease and grant again.
    pub fn saved(&self) -> V {
        json!({"agent":self.agent,"act":self.act,"grant_id":self.grant_id,
            "lease_id":self.lease_id,"expires_at_ms":self.lease_expires_at_ms,
            "parent_expires_at_ms":self.parent_expires_at_ms,
            "revocation_seq":self.revocation_seq,"identities":self.identities,
            "provider":source(self.latch.as_ref())})
    }
    /// One from a provider that no longer decides here has ended.
    pub fn restore(v: &V, latch: Option<&Arc<Latch>>) -> Option<Self> {
        let ours = v["provider"].as_str() == source(latch).as_deref();
        let until = |ms: &V| ms.as_u64().map(|ms| if ours { ms } else { 0 });
        let grant = v["grant_id"].as_str()?;
        Some(Self::new(
            v["agent"].as_str()?.into(),
            v["act"].as_bool()?,
            if ours { grant.into() } else { String::new() },
            Issued {
                // Not in a record from before leases were judged.
                id: v["lease_id"].as_str().unwrap_or_default().into(),
                expires_at_ms: until(&v["expires_at_ms"])?,
                parent_expires_at_ms: until(&v["parent_expires_at_ms"]),
                revocation_seq: v["revocation_seq"].as_u64(),
                identities: serde_json::from_value(v["identities"].clone()).unwrap_or_default(),
            },
            grants::now_ms(),
            latch,
        ))
    }
    pub fn grant_id(&self) -> &str {
        &self.grant_id
    }
    pub fn lease_id(&self) -> &str {
        &self.lease_id
    }
    pub fn expires_at_ms(&self) -> u64 {
        self.lease_expires_at_ms
    }
    pub fn parent_expires_at_ms(&self) -> Option<u64> {
        self.parent_expires_at_ms
    }
    /// Whether the agent may still act: its lease has not expired, by the
    /// host's clock or by the time passed since it connected, and the grant
    /// it was issued under is still live (not revoked, replaced or expired).
    /// Reads the grants each time, so a revoke counts at once; a store that
    /// cannot be read refuses.
    pub fn holds(&self, dir: &Path) -> bool {
        self.holds_at(dir, grants::now_ms(), uptime_ms())
    }
    fn holds_at(&self, dir: &Path, now: u64, uptime: u64) -> bool {
        now < self.lease_expires_at_ms && uptime < self.ends_ms && self.live_at(dir, now)
    }
    /// `holds`, with the grants locked against a revoke until the result is
    /// dropped.
    pub fn hold(&self, dir: &Path) -> Option<Option<fs::File>> {
        let lock = self.lock(dir)?;
        self.holds(dir).then_some(lock)
    }
    /// The grants lock. latch's revokes reach the actor as events, between
    /// two things it does, so they need none.
    pub fn lock(&self, dir: &Path) -> Option<Option<fs::File>> {
        match self.latch {
            Some(_) => Some(None),
            None => grants::hold(dir.parent()?).map(Some),
        }
    }
    /// Whether the grant alone is still live, whatever became of the lease.
    /// latch's lease says when that ends; one that does not has no grant left.
    pub fn grant_live(&self, dir: &Path) -> bool {
        let now = grants::now_ms();
        let ended = || self.parent_expires_at_ms.is_none_or(|end| now >= end);
        self.live_at(dir, now) && !(self.latch.is_some() && ended())
    }
    fn live_at(&self, dir: &Path, now: u64) -> bool {
        if let Some(latch) = &self.latch {
            return !latch.revoked(&self.leased());
        }
        dir.parent()
            .and_then(|account| grants::load(account).ok())
            .and_then(|g| g.of(&self.agent).cloned())
            .is_some_and(|g| g.grant_id == self.grant_id && g.valid(now))
    }
    /// Whether latch's revocation log covers it.
    pub fn revoked(&self) -> bool {
        let latch = self.latch.as_ref();
        latch.is_some_and(|l| l.revoked(&self.leased()))
    }
    fn leased(&self) -> Leased<'_> {
        Leased {
            agent: &self.agent,
            lease_id: &self.lease_id,
            parent: &self.grant_id,
            after: self.revocation_seq,
            identities: &self.identities,
        }
    }
    /// The same binding with its lease run out.
    #[cfg(test)]
    pub fn lapsed(mut self) -> Self {
        self.ends_ms = 0;
        self
    }
    /// The same binding under an observe-only lease.
    #[cfg(test)]
    pub fn observing(mut self) -> Self {
        self.act = false;
        self
    }
}

/// Which provider issued a lease, as saved: latch by its key, and nothing for
/// the built-in one, as in records from before there was another.
fn source(latch: Option<&Arc<Latch>>) -> Option<String> {
    latch.map(|l| key_id(&l.key()))
}

/// Milliseconds since boot, asleep or awake. `Instant` stops while the
/// machine sleeps, on macOS and Linux, so a clock set back before a sleep
/// would have stretched a lease by the time asleep.
pub fn uptime_ms() -> u64 {
    use rustix::time::{ClockId, clock_gettime};
    #[cfg(target_os = "linux")]
    let now = clock_gettime(ClockId::Boottime);
    // On macOS this one runs on through sleep.
    #[cfg(not(target_os = "linux"))]
    let now = clock_gettime(ClockId::Monotonic);
    now.tv_sec as u64 * 1000 + now.tv_nsec as u64 / 1_000_000
}

fn error(tag: ErrorTag, message: Option<&str>) -> V {
    let mut e = json!({"type": "error", "tag": tag});
    if let Some(m) = message {
        e["message"] = json!(m);
    }
    if tag == ErrorTag::MeaningVersionMismatch {
        e["supported"] = json!([GENERATION]);
    }
    e
}

/// Checks one `auth` frame for the session in `dir`. Returns the bound
/// agent and its `welcome` (without `connection_id` and `epoch`, which the
/// caller adds), or the error frame to send; `None` when the client itself
/// sent an error, which needs no answer.
pub fn auth(
    dir: &Path,
    latch: Option<&Arc<Latch>>,
    hello: &Hello,
    frame: &[u8],
    now: u64,
) -> Result<(Bound, V), Option<V>> {
    let value = decode_value(latch_seam::validate::Target::Handshake, frame)
        .map_err(|tag| Some(error(tag, None)))?;
    match value["type"].as_str() {
        Some("auth") => {}
        Some("error") => return Err(None),
        _ => return Err(Some(error(ErrorTag::MeaningWrongOperation, None))),
    }
    let auth: Auth =
        serde_json::from_value(value).map_err(|_| Some(error(ErrorTag::SchemaInvalid, None)))?;
    // The provider key signs every lease for this Identity (src/grants.rs),
    // or latch's does.
    let key = match latch {
        Some(latch) => latch.key(),
        None => grants::provider_key(dir)
            .map_err(|_| Some(error(ErrorTag::AuthUnknownKey, None)))?
            .verifying_key(),
    };
    let ctx = AuthContext {
        provider_keys: &[key],
        nonce: &hello.nonce,
        binding: ChannelBinding::Unix,
        binding_value: &[],
        hello_capabilities: &hello.capabilities,
        now_ms: now,
    };
    let lease = verify_auth(
        &ctx,
        &auth.generation,
        &auth.capabilities,
        &auth.lease,
        &auth.proof,
        auth.scope,
    )
    .map_err(|tag| Some(error(tag, None)))?;
    let capabilities = negotiate(
        GENERATION,
        &hello.capabilities,
        &auth.generation,
        &auth.capabilities,
    )
    .map_err(|tag| {
        Some(error(
            tag,
            (tag == ErrorTag::MeaningVersionMismatch).then_some(
                "The browser host speaks seam/v1. Update Browser Relay on both machines.",
            ),
        ))
    })?;
    // The lease is genuine; is its grant still good here? The agent learns
    // what to run, not who else is granted.
    let agent = lease.agent.to_string();
    let fix = format!(
        "{agent}'s grant does not cover this browser now. On the browser host, {}",
        match latch {
            Some(_) => "check its grant in latch",
            None => "run browser-relay grants",
        }
    );
    let identity =
        grants::identity(dir).map_err(|_| Some(error(ErrorTag::AuthScope, Some(&fix))))?;
    if !lease.identities.0.iter().any(|i| i.as_str() == identity) {
        return Err(Some(error(ErrorTag::AuthScope, Some(&fix))));
    }
    let parent = lease.parent_lease_id.as_deref().map(|p| p.as_str());
    let grant_id = match latch {
        Some(_) => parent.unwrap_or_default().to_owned(),
        None => {
            let grant = dir
                .parent()
                .and_then(|account| grants::load(account).ok())
                .and_then(|g| g.of(&agent).cloned())
                .filter(|g| parent == Some(g.grant_id.as_str()));
            let Some(grant) = grant.filter(|g| g.valid(now)) else {
                return Err(Some(error(ErrorTag::AuthExpired, Some(&fix))));
            };
            if !grant.covers(&identity) || !grant.scopes.contains(&auth.scope) {
                return Err(Some(error(ErrorTag::AuthScope, Some(&fix))));
            }
            grant.grant_id
        }
    };
    let welcome = json!({
        "type": "welcome",
        "agent": agent,
        "lease_id": lease.lease_id,
        "scope": auth.scope,
        "capabilities": capabilities,
    });
    let bound = Bound::new(
        agent,
        auth.scope == Scope::Act,
        grant_id,
        Issued {
            id: lease.lease_id.to_string(),
            expires_at_ms: *lease.expires_at_ms,
            parent_expires_at_ms: lease.parent_expires_at_ms.map(|t| *t),
            revocation_seq: lease.revocation_seq.map(|n| *n),
            identities: lease.identities.0.iter().map(|i| i.to_string()).collect(),
        },
        now,
        latch,
    );
    if latch.is_some_and(|l| l.revoked(&bound.leased())) {
        return Err(Some(error(ErrorTag::AuthExpired, Some(&fix))));
    }
    Ok((bound, welcome))
}

/// Grants `agent` in `account` and binds it, as a welcomed connection is.
#[cfg(test)]
pub fn granted(account: &Path, agent: &str) -> Result<Bound> {
    let now = grants::now_ms();
    grants::handle(account, &json!({"op":"grant","agent":agent}), now)?;
    let grant = grants::load(account)?.of(agent).cloned().expect("granted");
    Ok(Bound::new(
        agent.into(),
        true,
        grant.grant_id,
        Issued {
            id: format!("lease-{}", uuid::Uuid::new_v4().simple()),
            expires_at_ms: now + 3_600_000,
            parent_expires_at_ms: Some(grant.expires_at_ms),
            revocation_seq: None,
            identities: vec!["work".into()],
        },
        now,
        None,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::SigningKey;
    use latch_seam::{
        decode::b64url_decode,
        sign::{Transcript, sign_transcript},
    };
    use sha2::{Digest, Sha256};
    use std::fs;

    #[test]
    fn a_connection_holds_only_while_its_lease_and_grant_do() -> Result<()> {
        let account = std::env::temp_dir().join(format!("hs-{}", uuid::Uuid::new_v4()));
        let dir = account.join("work");
        fs::create_dir_all(&dir)?;
        let bound = granted(&account, "a")?;
        let (now, start) = (grants::now_ms(), uptime_ms());
        let hour = 3_600_000;
        assert!(bound.holds(&dir));
        // The lease expires by the host's clock.
        assert!(!bound.holds_at(&dir, now + hour, start));
        // A clock set back does not extend it: the time passed counts too.
        assert!(!bound.holds_at(&dir, now, start + hour));
        // Set back to before the grant was made, nothing is granted.
        assert!(!bound.holds_at(&dir, now - hour, start));
        // A damaged, unreadable or missing store grants nothing.
        let file = account.join("grants.json");
        let good = fs::read(&file)?;
        fs::write(&file, &good[..good.len() / 2])?;
        assert!(!bound.holds(&dir));
        fs::remove_file(&file)?;
        assert!(!bound.holds(&dir));
        fs::create_dir(&file)?;
        assert!(!bound.holds(&dir));
        fs::remove_dir(&file)?;
        fs::write(&file, &good)?;
        assert!(bound.holds(&dir));
        // A revoke ends it, and a new grant does not revive it.
        grants::handle(&account, &json!({"op":"revoke","agent":"a"}), now)?;
        assert!(!bound.holds(&dir));
        assert!(granted(&account, "a")?.holds(&dir));
        assert!(!bound.holds(&dir));
        fs::remove_dir_all(account)?;
        Ok(())
    }

    /// Signs `auth` for `lease` as a client does.
    fn auth_frame(hello: &Hello, lease: &V, key: &SigningKey, generation: &str) -> Vec<u8> {
        let payload = b64url_decode(lease["payload"].as_str().unwrap()).unwrap();
        let proof = sign_transcript(
            key,
            &Transcript {
                generation,
                nonce: &hello.nonce,
                lease_sha256: Sha256::digest(&payload).into(),
                binding: ChannelBinding::Unix,
                binding_value: &[],
                scope: Scope::Act,
                hello_capabilities: &hello.capabilities,
                auth_capabilities: &hello.capabilities,
            },
        );
        serde_json::to_vec(&json!({
            "type": "auth", "generation": generation,
            "tool": {"name": "browser-relay", "version": "0.0.0"},
            "capabilities": OFFERED, "scope": "act", "lease": lease, "proof": proof,
        }))
        .unwrap()
    }

    #[test]
    fn auth_admits_only_a_current_lease_from_the_current_grant() -> Result<()> {
        let account = std::env::temp_dir().join(format!("hs-{}", uuid::Uuid::new_v4()));
        let (dir, other) = (account.join("work"), account.join("other"));
        fs::create_dir_all(&dir)?;
        fs::create_dir_all(&other)?;
        let key = SigningKey::from_bytes(&[7; 32]);
        let grant =
            |op: &str| grants::handle(&account, &json!({"op": op, "agent": "a"}), grants::now_ms());
        let lease = |dir: &Path| {
            let request = json!({
                "type": "lease_request", "generation": GENERATION,
                "tool": {"name": "browser-relay", "version": "0.0.0"},
                "capabilities": ["seam.core", "seam.lease"], "request_id": "lr-1",
                "session_key": b64url_encode(key.verifying_key().as_bytes()),
                "scopes": ["act"], "agent": "a",
            });
            let reply = grants::lease(dir, &serde_json::to_vec(&request).unwrap());
            assert!(reply["lease"].is_object(), "{reply}");
            reply["lease"].clone()
        };
        let hello = Hello::new()?;
        let tag = |dir: &Path, frame: &[u8], now: u64| match auth(dir, None, &hello, frame, now) {
            Ok((bound, welcome)) => {
                assert_eq!((bound.agent.as_str(), bound.act), ("a", true));
                assert_eq!(welcome["agent"], "a");
                "welcome".to_owned()
            }
            Err(e) => e.expect("an answer")["tag"].as_str().unwrap().to_owned(),
        };
        grant("grant")?;
        let first = lease(&dir);
        let good = auth_frame(&hello, &first, &key, GENERATION);
        let now = grants::now_ms();
        let hour = 3_600_000;
        assert_eq!(tag(&dir, &good, now), "welcome");
        // The lease expired, or the clock went back to before it was made.
        assert_eq!(tag(&dir, &good, now + hour), "auth.expired");
        assert_eq!(tag(&dir, &good, now - hour), "auth.not_yet_valid");
        // Another browser's lease, signed by that browser's own key.
        let elsewhere = auth_frame(&hello, &lease(&other), &key, GENERATION);
        assert_eq!(tag(&dir, &elsewhere, now + 1000), "auth.unknown_key");
        // A proof by another key, and one replayed to another connection.
        let thief = SigningKey::from_bytes(&[8; 32]);
        let stolen = auth_frame(&hello, &first, &thief, GENERATION);
        assert_eq!(tag(&dir, &stolen, now), "auth.bad_signature");
        let replayed = auth_frame(&Hello::new()?, &first, &key, GENERATION);
        assert_eq!(tag(&dir, &replayed, now), "auth.bad_signature");
        // A client on another generation hears which one this host speaks.
        let newer = auth_frame(&hello, &first, &key, "seam/v2");
        let answer = auth(&dir, None, &hello, &newer, now)
            .err()
            .flatten()
            .unwrap();
        assert_eq!(answer["tag"], "meaning.version_mismatch");
        assert_eq!(answer["supported"], json!([GENERATION]));
        // Grants that cannot be read admit nobody.
        let file = account.join("grants.json");
        let bytes = fs::read(&file)?;
        fs::write(&file, &bytes[..bytes.len() / 2])?;
        assert_eq!(tag(&dir, &good, now), "auth.expired");
        fs::write(&file, &bytes)?;
        assert_eq!(tag(&dir, &good, now), "welcome");
        // Revoked, then granted again: the old lease stays dead.
        grant("revoke")?;
        assert_eq!(tag(&dir, &good, now), "auth.expired");
        grant("grant")?;
        let now = grants::now_ms();
        assert_eq!(tag(&dir, &good, now), "auth.expired");
        let renewed = auth_frame(&hello, &lease(&dir), &key, GENERATION);
        assert_eq!(tag(&dir, &renewed, grants::now_ms()), "welcome");
        fs::remove_dir_all(account)?;
        Ok(())
    }
}
