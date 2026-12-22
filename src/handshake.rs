//! SEAM's agent handshake on `agent.sock` (latch docs/SEAM.md C1). The host
//! says it runs it in its upgrade response (`HEADER`), sends `hello`, and
//! checks the client's `auth`: a session lease this Identity's provider key
//! signed, the session key's proof over this connection's transcript, and a
//! grant that still allows it. `welcome` then binds the connection to the
//! lease's agent and scope. Not part of the fuzzed actor.
use crate::grants;
use anyhow::Result;
use latch_seam::{
    GENERATION,
    decode::{b64url_encode, decode_value},
    meaning::negotiate,
    sign::{AuthContext, verify_auth},
    types::{Capability, ChannelBinding, Envelope, ErrorTag, Scope},
};
use serde::Deserialize;
use serde_json::{Value as V, json};
use std::{
    path::Path,
    time::{Duration, Instant},
};

/// Set on the upgrade response of a host that runs the handshake; its value
/// is the generation.
pub const HEADER: &str = "x-browser-relay-seam";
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

/// The agent a welcomed connection speaks for, and what it may do.
#[derive(Clone)]
pub struct Bound {
    pub agent: String,
    /// The lease's scope is `act`; otherwise only `status` (and its events).
    pub act: bool,
    grant_id: String,
    lease_expires_at_ms: u64,
    /// The same moment on a clock nobody can set back.
    ends: Instant,
}
impl Bound {
    fn new(agent: String, act: bool, grant_id: String, expires: u64, now: u64) -> Self {
        Self {
            agent,
            act,
            grant_id,
            lease_expires_at_ms: expires,
            ends: Instant::now() + Duration::from_millis(expires.saturating_sub(now)),
        }
    }
    /// Whether the agent may still act: its lease has not expired, by the
    /// host's clock or by the time passed since it connected, and the grant
    /// it was issued under is still live (not revoked, replaced or expired).
    /// Reads the grants each time, so a revoke counts at once; a store that
    /// cannot be read refuses.
    pub fn holds(&self, dir: &Path) -> bool {
        self.holds_at(dir, grants::now_ms(), Instant::now())
    }
    fn holds_at(&self, dir: &Path, now: u64, instant: Instant) -> bool {
        now < self.lease_expires_at_ms
            && instant < self.ends
            && dir
                .parent()
                .and_then(|account| grants::load(account).ok())
                .and_then(|g| g.of(&self.agent).cloned())
                .is_some_and(|g| g.grant_id == self.grant_id && g.valid(now))
    }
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
pub fn auth(dir: &Path, hello: &Hello, frame: &[u8], now: u64) -> Result<(Bound, V), Option<V>> {
    let value = decode_value(latch_seam::validate::Target::Handshake, frame)
        .map_err(|tag| Some(error(tag, None)))?;
    match value["type"].as_str() {
        Some("auth") => {}
        Some("error") => return Err(None),
        _ => return Err(Some(error(ErrorTag::MeaningWrongOperation, None))),
    }
    let auth: Auth =
        serde_json::from_value(value).map_err(|_| Some(error(ErrorTag::SchemaInvalid, None)))?;
    // The provider key signs every lease for this Identity (src/grants.rs).
    let key = grants::provider_key(dir)
        .map_err(|_| Some(error(ErrorTag::AuthUnknownKey, None)))?
        .verifying_key();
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
        "{agent}'s grant does not cover this browser now. On the browser host, run browser-relay grants"
    );
    let identity =
        grants::identity(dir).map_err(|_| Some(error(ErrorTag::AuthScope, Some(&fix))))?;
    if !lease.identities.0.iter().any(|i| i.as_str() == identity) {
        return Err(Some(error(ErrorTag::AuthScope, Some(&fix))));
    }
    let grant = dir
        .parent()
        .and_then(|account| grants::load(account).ok())
        .and_then(|g| g.of(&agent).cloned())
        .filter(|g| {
            lease.parent_lease_id.as_deref().map(|p| p.as_str()) == Some(g.grant_id.as_str())
        });
    let Some(grant) = grant.filter(|g| g.valid(now)) else {
        return Err(Some(error(ErrorTag::AuthExpired, Some(&fix))));
    };
    if !grant.covers(&identity) || !grant.scopes.contains(&auth.scope) {
        return Err(Some(error(ErrorTag::AuthScope, Some(&fix))));
    }
    let welcome = json!({
        "type": "welcome",
        "agent": agent,
        "lease_id": lease.lease_id,
        "scope": auth.scope,
        "capabilities": capabilities,
    });
    Ok((
        Bound::new(
            agent,
            auth.scope == Scope::Act,
            grant.grant_id,
            *lease.expires_at_ms,
            now,
        ),
        welcome,
    ))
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
        now + 3_600_000,
        now,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn a_connection_holds_only_while_its_lease_and_grant_do() -> Result<()> {
        let account = std::env::temp_dir().join(format!("hs-{}", uuid::Uuid::new_v4()));
        let dir = account.join("work");
        fs::create_dir_all(&dir)?;
        let bound = granted(&account, "a")?;
        let (now, start) = (grants::now_ms(), Instant::now());
        let hour = 3_600_000;
        assert!(bound.holds(&dir));
        // The lease expires by the host's clock.
        assert!(!bound.holds_at(&dir, now + hour, start));
        // A clock set back does not extend it: the time passed counts too.
        assert!(!bound.holds_at(&dir, now, start + Duration::from_millis(hour)));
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
}
