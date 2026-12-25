//! Built-in grants and session leases (latch `docs/SEAM.md` C0 and C1, PLAN
//! R4): Relay as its own provider, with no latch.
//!
//! - `grants.json` in the account directory (`~/.browser-relay`): one grant
//!   per agent, for every Identity on this host or the ones it names, written
//!   by `browser-relay grant` through `browser-relay-core --grants
//!   ACCOUNT_DIR`. Account-wide, because some sessions are made on demand
//!   (Job Harness makes one per application). A revoke is written, and
//!   synced, before the reply that reports it, so a lease asked for after it
//!   never exists.
//! - `provider.key`: each Identity's Ed25519 provider key, a 0600 file in its
//!   0700 session directory, made at its first lease and never replaced. It
//!   signs that Identity's session leases; the agent handshake verifies them
//!   against its public half. SECURITY.md says why it is a file and not in
//!   the OS secret store.
//! - `agents-seen.json` in the account directory: which agents connected to
//!   which session's agent socket, by the name their client sent
//!   (`x-browser-relay-agent`, from `BROWSER_RELAY_AGENT`), and which
//!   connections sent none. A label, never authority: it tells a person,
//!   and an upgrade to a build that enforces grants, who still needs one.
//! - `lease.sock`: the built-in lease channel, the Direct topology of C1. One
//!   `lease_request` and one reply per connection, from this OS user only. A
//!   lease is delegated to the session key the request names, for the scopes
//!   asked, and lasts at most an hour and never past its grant. Every refusal
//!   about authority is `not_granted`, so a caller learns nothing about which
//!   agents exist or were revoked.
use crate::{devices, sites};
use anyhow::{Context, Result, bail};
use ed25519_dalek::SigningKey;
use latch_seam::{
    GENERATION,
    decode::{b64url_decode, b64url_encode, decode_bytes, decode_value},
    meaning::{LeaseChannel, LeaseGrant, LeaseState, check_lease_request, lease_refusal},
    sign::sign_envelope,
    types::{Capability, ErrorTag, LeaseRequest, PayloadType, Scope},
    validate::Target,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value as V, json};
use std::{
    collections::BTreeMap,
    fs,
    io::{ErrorKind, Read, Write},
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::Path,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;
use zeroize::Zeroizing;

pub const KEY: &str = "provider.key";
pub const GRANTS: &str = "grants.json";
const LOCK: &str = "grants.lock";
/// The longest a lease lasts. An adapter asks again for its next connection.
pub const LEASE_MS: u64 = 60 * 60 * 1000;
/// The longest a grant lasts, and its default.
const MAX_DAYS: u64 = 366;
const DEFAULT_DAYS: u64 = 90;
const DAY_MS: u64 = 24 * 60 * 60 * 1000;
/// Grants this close to expiry are flagged, so a person renews in time.
pub const EXPIRING_MS: u64 = 14 * DAY_MS;
pub const SEEN: &str = "agents-seen.json";
/// How recently a connection must have been seen to count.
pub const RECENT_MS: u64 = 30 * DAY_MS;
/// A sighting younger than this is not written again.
const SEEN_REFRESH_MS: u64 = 60 * 60 * 1000;
/// How long after its last sighting an unnamed entry can be forgotten. A
/// client that stays connected is written again at most two hours apart (the
/// hourly look can fall just inside SEEN_REFRESH_MS and skip one), so past
/// this none is still connected and hidden by forgetting it.
const SEEN_QUIET_MS: u64 = 3 * SEEN_REFRESH_MS;
/// Names are the client's to choose: keep the newest few agents, and the
/// newest sessions of each.
const SEEN_MAX: usize = 256;
const SEEN_SESSIONS: usize = 64;
/// Sessions listed per agent.
const SHOWN: usize = 8;
/// What the built-in lease channel offers.
const CAPABILITIES: [&str; 2] = ["seam.core", "seam.lease"];

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Grant {
    pub agent: String,
    /// Each lease names its grant as `parent_lease_id`, so a new grant for the
    /// same agent never revives a lease issued under an old one.
    pub grant_id: String,
    pub scopes: Vec<Scope>,
    /// The Identities it covers; absent means every Identity on this host.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identities: Option<Vec<String>>,
    pub issued_at_ms: u64,
    pub expires_at_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked_at_ms: Option<u64>,
}
impl Grant {
    pub fn live(&self, now: u64) -> bool {
        self.revoked_at_ms.is_none() && now < self.expires_at_ms
    }
    /// What a lease needs: live, and already issued by the clock now.
    pub fn valid(&self, now: u64) -> bool {
        self.live(now) && now >= self.issued_at_ms
    }
    pub fn covers(&self, identity: &str) -> bool {
        self.identities
            .as_ref()
            .is_none_or(|ids| ids.iter().any(|i| i == identity))
    }
}

#[derive(Serialize, Deserialize, Default, Debug)]
pub struct Grants {
    pub grants: Vec<Grant>,
}
impl Grants {
    /// The agent's latest grant, live or not.
    pub fn of(&self, agent: &str) -> Option<&Grant> {
        self.grants.iter().rev().find(|g| g.agent == agent)
    }
    /// How many revokes there have been, which a lease says it came after
    /// (SEAM C5). Grants are never removed, so it only grows.
    fn revokes(&self) -> usize {
        self.grants
            .iter()
            .filter(|g| g.revoked_at_ms.is_some())
            .count()
    }
}

/// Sessions in the account directory whose names grants cannot cover
/// (SEAM's Identity names are narrower than session names). They keep
/// working until grants are enforced; nothing renames or deletes them.
pub fn ineligible(account: &Path) -> Vec<String> {
    let Ok(entries) = fs::read_dir(account) else {
        return Vec::new();
    };
    let mut names: Vec<String> = entries
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| !n.starts_with('.') && !valid_identity(n))
        .collect();
    names.sort();
    names
}

/// SEAM's `IdentityName`: `^[a-z0-9][a-z0-9-]{0,62}$`, narrower than a
/// session name.
fn valid_identity(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 63
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        && name.as_bytes()[0] != b'-'
}

/// The session directory's Identity, which every lease names.
pub fn identity(dir: &Path) -> Result<String> {
    let name = dir
        .file_name()
        .and_then(|n| n.to_str())
        .context("Invalid session directory")?;
    if !valid_identity(name) {
        bail!(
            "Session {name:?} cannot hold grants: use a session named with lower-case letters, digits and -, starting with a letter or digit"
        )
    }
    Ok(name.into())
}

pub fn load(dir: &Path) -> Result<Grants> {
    match fs::read(dir.join(GRANTS)) {
        Ok(bytes) => serde_json::from_slice(&bytes).context("grants.json is damaged"),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(Grants::default()),
        Err(e) => Err(e.into()),
    }
}

/// Writes a file and syncs it and its directory before returning.
pub fn durable_write(dir: &Path, name: &str, bytes: &[u8]) -> Result<()> {
    let tmp = dir.join(format!(".{name}.tmp"));
    let mut file = fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .mode(0o600)
        .open(&tmp)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    fs::rename(&tmp, dir.join(name))?;
    fs::File::open(dir)?.sync_all()?;
    Ok(())
}

fn save(dir: &Path, grants: &Grants) -> Result<()> {
    durable_write(dir, GRANTS, &serde_json::to_vec_pretty(grants)?)
}

/// The Identity's provider key, made on first use. A key file that exists
/// is never replaced: leases issued under it must keep verifying.
pub fn provider_key(dir: &Path) -> Result<SigningKey> {
    key_file(dir, KEY)
}

/// The Ed25519 key in the file `name`, made on first use and never replaced.
pub fn key_file(dir: &Path, name: &str) -> Result<SigningKey> {
    make_key(dir, name, true)
}

fn make_key(dir: &Path, name: &str, first: bool) -> Result<SigningKey> {
    let path = dir.join(name);
    match fs::read_to_string(&path).map(Zeroizing::new) {
        Ok(text) => {
            let mode = fs::metadata(&path)?.permissions().mode();
            if mode & 0o077 != 0 {
                bail!("{name} is readable by others; it must be mode 0600")
            }
            let seed = Zeroizing::new(
                b64url_decode(text.trim()).map_err(|_| anyhow::anyhow!("{name} is damaged"))?,
            );
            let seed: [u8; 32] = seed[..]
                .try_into()
                .with_context(|| format!("{name} is damaged"))?;
            return Ok(SigningKey::from_bytes(&seed));
        }
        Err(e) if e.kind() == ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    let mut seed = Zeroizing::new([0u8; 32]);
    getrandom::fill(&mut seed[..]).map_err(|e| anyhow::anyhow!("No randomness: {e}"))?;
    // Written whole, then linked into place: a crash never leaves a torn key,
    // and of two processes making one at once, the second reads the first's.
    let tmp = dir.join(format!(".{name}.{}", Uuid::new_v4()));
    let mut file = fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(&tmp)?;
    file.write_all(Zeroizing::new(b64url_encode(&seed[..])).as_bytes())?;
    file.sync_all()?;
    let linked = fs::hard_link(&tmp, &path);
    fs::remove_file(&tmp)?;
    match linked {
        Ok(()) => {
            fs::File::open(dir)?.sync_all()?;
            Ok(SigningKey::from_bytes(&seed))
        }
        // Another process made it first: read theirs, once. A name that
        // exists but cannot be read, such as a dangling link, is an error.
        Err(e) if e.kind() == ErrorKind::AlreadyExists && first => make_key(dir, name, false),
        Err(e) => Err(e.into()),
    }
}

/// The writer's lock on the account's grants. Lease issuance holds it shared
/// from reading the grant to signing, so a revoke, once reported, orders
/// after every lease issued under the grant it ends.
fn lock(dir: &Path) -> Result<fs::File> {
    let file = open_lock(dir)?;
    file.lock()?;
    Ok(file)
}

fn lock_shared(dir: &Path) -> Result<fs::File> {
    let file = open_lock(dir)?;
    file.lock_shared()?;
    Ok(file)
}

/// `lock_shared`, waiting at most two seconds: the actor asks, and refuses
/// rather than stall behind a writer that hangs.
pub fn hold(dir: &Path) -> Option<fs::File> {
    let file = open_lock(dir).ok()?;
    let until = Instant::now() + Duration::from_secs(2);
    loop {
        match file.try_lock_shared() {
            Ok(()) => return Some(file),
            Err(fs::TryLockError::WouldBlock) if Instant::now() < until => {
                std::thread::sleep(Duration::from_millis(2))
            }
            Err(_) => return None,
        }
    }
}

fn open_lock(dir: &Path) -> Result<fs::File> {
    Ok(fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .mode(0o600)
        .open(dir.join(LOCK))?)
}

/// When each agent last connected to each session, and when each session
/// last had a connection that named no agent.
#[derive(Serialize, Deserialize, Default, Debug, PartialEq)]
pub struct Seen {
    /// When recording began. A file without it is not a history.
    pub since_ms: u64,
    /// The newest sighting dropped to stay within the caps, if any: the
    /// history is incomplete while that is recent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dropped_ms: Option<u64>,
    #[serde(default)]
    pub agents: BTreeMap<String, BTreeMap<String, u64>>,
    /// When each agent last sent a session anything but `status` (which
    /// also subscribes to events): it needs `act`, not only `observe`.
    #[serde(default)]
    pub acted: BTreeMap<String, BTreeMap<String, u64>>,
    /// When `acted` began to be kept. A core from before it rewrites the
    /// file without either, so `acted` is only known complete from here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acted_since_ms: Option<u64>,
    #[serde(default)]
    pub unnamed: BTreeMap<String, u64>,
}

/// The recorded history; `None` before anything was recorded.
pub fn load_seen(account: &Path) -> Result<Option<Seen>> {
    let damaged = || anyhow::anyhow!("agents-seen.json is damaged");
    match fs::read(account.join(SEEN)) {
        Ok(bytes) => {
            let seen: Seen = serde_json::from_slice(&bytes).map_err(|_| damaged())?;
            if seen.since_ms == 0 {
                return Err(damaged());
            }
            Ok(Some(seen))
        }
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

/// Drops the oldest entries past `max`, returning the newest time dropped.
fn trim<V>(map: &mut BTreeMap<String, V>, max: usize, last: impl Fn(&V) -> u64) -> Option<u64> {
    let mut dropped = None;
    while map.len() > max {
        let Some((key, at)) = map
            .iter()
            .map(|(k, v)| (k.clone(), last(v)))
            .min_by_key(|(_, at)| *at)
        else {
            break;
        };
        map.remove(&key);
        dropped = dropped.max(Some(at));
    }
    dropped
}

/// Records a connection to `session`'s agent socket, and whether it sent
/// anything but `status`. A name that is not a valid agent name counts as
/// none.
pub fn saw(
    account: &Path,
    session: &str,
    agent: Option<&str>,
    acted: bool,
    now: u64,
) -> Result<()> {
    let agent = agent.filter(|a| valid_agent(a));
    let last = |seen: &Seen| match agent {
        Some(a) if acted => seen.acted.get(a).and_then(|s| s.get(session)).copied(),
        Some(a) => seen.agents.get(a).and_then(|s| s.get(session)).copied(),
        None => seen.unnamed.get(session).copied(),
    };
    // A record without `acted_since_ms` is written now, so it starts.
    let fresh = |seen: &Option<Seen>| {
        seen.as_ref().is_some_and(|s| s.acted_since_ms.is_some())
            && seen
                .as_ref()
                .and_then(last)
                .is_some_and(|t| now.saturating_sub(t) < SEEN_REFRESH_MS)
    };
    if fresh(&load_seen(account)?) {
        return Ok(());
    }
    let _held = lock(account)?;
    let seen = load_seen(account)?;
    if fresh(&seen) {
        return Ok(());
    }
    let mut seen = seen.unwrap_or(Seen {
        since_ms: now,
        ..Seen::default()
    });
    seen.acted_since_ms.get_or_insert(now);
    let dropped = match agent {
        Some(a) => {
            let mut d = None;
            for (map, record) in [(&mut seen.agents, true), (&mut seen.acted, acted)] {
                if !record {
                    continue;
                }
                let sessions = map.entry(a.into()).or_default();
                sessions.insert(session.into(), now);
                d = d.max(trim(sessions, SEEN_SESSIONS, |t| *t));
                d = d.max(trim(map, SEEN_MAX, |s| {
                    s.values().copied().max().unwrap_or(0)
                }));
            }
            d
        }
        None => {
            seen.unnamed.insert(session.into(), now);
            trim(&mut seen.unnamed, SEEN_SESSIONS, |t| *t)
        }
    };
    seen.dropped_ms = seen.dropped_ms.max(dropped);
    durable_write(account, SEEN, &serde_json::to_vec_pretty(&seen)?)
}

/// Forgets that a client connected to `session` without a name, returning when
/// it last did. The rest of the history stays: what it covers, since when, and
/// whether it is complete.
fn forget_unnamed(account: &Path, session: &str, now: u64) -> Result<u64> {
    let seen = load_seen(account)?;
    let Some((mut seen, last)) = seen.and_then(|s| {
        let last = s.unnamed.get(session).copied()?;
        Some((s, last))
    }) else {
        bail!("No client without a name is recorded on {session}")
    };
    if now.saturating_sub(last) < SEEN_QUIET_MS {
        let left = (last + SEEN_QUIET_MS - now).div_ceil(60_000);
        bail!(
            "A client without a name used {session} in the last 3 hours and may still be connected. Name it or stop it, then run this again in {left} minutes"
        )
    }
    seen.unnamed.remove(session);
    durable_write(account, SEEN, &serde_json::to_vec_pretty(&seen)?)?;
    Ok(last)
}

/// What a person types to renew or widen a grant, keeping its limits.
pub fn grant_command(agent: &str, scopes: &[Scope], identities: Option<&[String]>) -> String {
    let mut out = format!("browser-relay grant --agent {agent}");
    if !scopes.contains(&Scope::Act) {
        out.push_str(" --observe")
    }
    if let Some([identity]) = identities {
        out.push_str(&format!(" --session {identity}"))
    }
    out
}

/// Agents seen lately on a session no valid grant of theirs covers, and
/// sessions with connections that named no agent: what enforcing grants
/// would cut off. `complete` is false when recent sightings were dropped
/// to stay within the caps.
///
/// A session the agent sent anything but `status` needs `act`: an
/// observe-only grant there is listed as `observe_only`.
pub fn ungranted(grants: &Grants, seen: Option<&Seen>, now: u64) -> V {
    let recent = |t: u64| now.saturating_sub(t) < RECENT_MS;
    let Some(seen) = seen else {
        return json!({"agents": [], "unnamed": [], "ineligible_used": [], "seen": {}, "since_ms": null, "acted_since_ms": null, "complete": true});
    };
    let entry =
        |agent: &str, mut sessions: Vec<(&String, u64)>, state: &str, grant: Option<&Grant>| {
            sessions.sort_by_key(|(_, t)| std::cmp::Reverse(*t));
            json!({
                "agent": agent,
                // The newest few: Job Harness makes a session per application.
                "sessions": sessions.iter().take(SHOWN).map(|(s, _)| s).collect::<Vec<_>>(),
                "more_sessions": sessions.len().saturating_sub(SHOWN),
                "last_seen_ms": sessions[0].1,
                "grant": state,
                "scopes": grant.map(|g| &g.scopes),
                "identities": grant.and_then(|g| g.identities.as_ref()),
            })
        };
    let mut agents: Vec<V> = Vec::new();
    for (agent, sessions) in &seen.agents {
        let grant = grants.of(agent);
        let covered = |s: &str| grant.is_some_and(|g| g.valid(now) && g.covers(s));
        let missing: Vec<(&String, u64)> = sessions
            .iter()
            .filter(|(s, t)| recent(**t) && !covered(s))
            .map(|(s, t)| (s, *t))
            .collect();
        if !missing.is_empty() {
            let state = match grant {
                None => "none",
                Some(g) if g.revoked_at_ms.is_some() => "revoked",
                Some(g) if now >= g.expires_at_ms => "expired",
                Some(g) if now < g.issued_at_ms => "not_yet_valid",
                Some(_) => "other_sessions",
            };
            agents.push(entry(agent, missing, state, grant));
        }
        // Sessions it acted on lately where its grant only observes.
        let observe_only: Vec<(&String, u64)> = seen
            .acted
            .get(agent)
            .into_iter()
            .flatten()
            .filter(|(s, t)| {
                recent(**t) && covered(s) && grant.is_some_and(|g| !g.scopes.contains(&Scope::Act))
            })
            .map(|(s, t)| (s, *t))
            .collect();
        if !observe_only.is_empty() {
            agents.push(entry(agent, observe_only, "observe_only", grant));
        }
    }
    // Everyone seen lately by session, granted or not: a route from another
    // machine must name each that comes through it.
    let mut by_session: BTreeMap<&String, Vec<&String>> = BTreeMap::new();
    for (agent, sessions) in &seen.agents {
        for (session, _) in sessions.iter().filter(|(_, t)| recent(**t)) {
            by_session.entry(session).or_default().push(agent);
        }
    }
    let unnamed: Vec<V> = seen
        .unnamed
        .iter()
        .filter(|(_, t)| recent(**t))
        .map(|(s, t)| json!({"session": s, "last_seen_ms": t}))
        .collect();
    // Sessions used lately whose names no lease can carry: once grants are
    // enforced, no agent gets in there, whatever its grant.
    let ineligible_used: std::collections::BTreeSet<&String> = seen
        .agents
        .values()
        .flatten()
        .chain(&seen.unnamed)
        .filter(|(s, t)| recent(**t) && !valid_identity(s))
        .map(|(s, _)| s)
        .collect();
    json!({
        "agents": agents,
        "unnamed": unnamed,
        "ineligible_used": ineligible_used,
        "seen": by_session,
        "since_ms": seen.since_ms,
        // Which agents act is known only since `acted_since_ms`.
        "acted_since_ms": seen.acted_since_ms,
        "complete": !seen.dropped_ms.is_some_and(recent) && seen.acted_since_ms.is_some(),
    })
}

fn scopes(request: &V) -> Result<Vec<Scope>> {
    let Some(list) = request.get("scopes") else {
        return Ok(vec![Scope::Act, Scope::Observe]);
    };
    let asked: Vec<Scope> = serde_json::from_value(list.clone()).context("Unknown scope")?;
    // One order, so the same scopes in another order are the same grant.
    let scopes: Vec<Scope> = [Scope::Act, Scope::Observe]
        .into_iter()
        .filter(|s| asked.contains(s))
        .collect();
    if scopes.is_empty() {
        bail!("A grant needs a scope")
    }
    Ok(scopes)
}

/// One request from `browser-relay grant` or `grants`: grant, revoke, forget_unnamed or list, on the
/// account directory's grants.
pub fn handle(dir: &Path, request: &V, now: u64) -> Result<V> {
    let agent = || -> Result<String> {
        let agent = request["agent"].as_str().context("Name the agent")?;
        if !valid_agent(agent) {
            bail!(
                "Invalid agent name. Use 1 to 64 letters, digits, '.', '_' or '-', starting with a letter or digit"
            )
        }
        Ok(agent.into())
    };
    let _held = lock(dir)?;
    let mut grants = load(dir)?;
    match request["op"].as_str() {
        Some("grant") => {
            let agent = agent()?;
            let scopes = scopes(request)?;
            let days = match request.get("days") {
                None => Some(DEFAULT_DAYS),
                Some(d) => d.as_u64(),
            };
            let Some(days) = days.filter(|d| (1..=MAX_DAYS).contains(d)) else {
                bail!("A grant lasts 1 to {MAX_DAYS} days")
            };
            let identities = match request.get("identity") {
                None => None,
                Some(V::String(id)) if valid_identity(id) => Some(vec![id.clone()]),
                Some(_) => bail!(
                    "Only sessions named with lower-case letters, digits and -, starting with a letter or digit, can hold grants"
                ),
            };
            let expires_at_ms = now + days * DAY_MS;
            // The same grant again extends it, so its open connections stay;
            // a different one replaces it, and its leases go with it.
            match grants.grants.iter_mut().rev().find(|g| g.agent == agent) {
                Some(g) if g.live(now) && g.scopes == scopes && g.identities == identities => {
                    g.expires_at_ms = g.expires_at_ms.max(expires_at_ms)
                }
                found => {
                    if let Some(g) = found.filter(|g| g.revoked_at_ms.is_none()) {
                        g.revoked_at_ms = Some(now)
                    }
                    grants.grants.push(Grant {
                        agent: agent.clone(),
                        grant_id: format!("grant-{}", Uuid::new_v4().simple()),
                        scopes,
                        identities,
                        issued_at_ms: now,
                        expires_at_ms,
                        revoked_at_ms: None,
                    })
                }
            }
            save(dir, &grants)?;
            Ok(json!({"granted": summary(grants.of(&agent).context("Grant lost")?, now)}))
        }
        Some("revoke") => {
            let agent = agent()?;
            let mut revoked = false;
            for g in grants.grants.iter_mut().filter(|g| g.agent == agent) {
                if g.revoked_at_ms.is_none() {
                    g.revoked_at_ms = Some(now);
                    revoked = true
                }
            }
            if revoked {
                save(dir, &grants)?
            }
            Ok(json!({"revoked": revoked}))
        }
        Some("forget_unnamed") => {
            let session = request["session"].as_str().context("Name the session")?;
            Ok(json!({"last_seen_ms": forget_unnamed(dir, session, now)?}))
        }
        Some(op @ ("allow_site" | "disallow_site")) => {
            let text = |k: &str| request[k].as_str().with_context(|| format!("Name the {k}"));
            let what = (&*agent()?, text("site")?);
            let changed = sites::set(
                dir,
                text("session")?,
                &grants,
                what,
                op == "allow_site",
                now,
            )?;
            Ok(json!({"changed": changed}))
        }
        Some("approvals") => {
            let session = request["session"].as_str().context("Name the session")?;
            Ok(json!({"approvals": devices::standing(dir, session, &grants, now)?}))
        }
        Some("sites") => {
            let session = request["session"].as_str().context("Name the session")?;
            let sites = sites::list(dir, session, &grants, now)?;
            Ok(
                json!({"sites": sites.iter().map(|s| json!({"agent": s.agent, "site": s.origin})).collect::<Vec<_>>()}),
            )
        }
        Some("list") => {
            let mut latest: Vec<&Grant> = Vec::new();
            for g in &grants.grants {
                match latest.iter_mut().find(|l| l.agent == g.agent) {
                    Some(l) => *l = g,
                    None => latest.push(g),
                }
            }
            // A damaged history still lists the grants, and says so.
            let (seen, history_error) = match load_seen(dir) {
                Ok(seen) => (seen, None),
                Err(e) => (None, Some(e.to_string())),
            };
            let mut gaps = ungranted(&grants, seen.as_ref(), now);
            if let Some(e) = history_error {
                gaps["complete"] = json!(false);
                gaps["error"] = json!(e);
            }
            Ok(json!({
                "grants": latest.iter().map(|g| summary(g, now)).collect::<Vec<_>>(),
                "ungranted": gaps,
                "ineligible": ineligible(dir),
            }))
        }
        _ => bail!("Unknown request"),
    }
}

fn summary(g: &Grant, now: u64) -> V {
    json!({
        "agent": g.agent,
        "scopes": g.scopes,
        "identities": g.identities,
        "renew": grant_command(&g.agent, &g.scopes, g.identities.as_deref()),
        "expires_at_ms": g.expires_at_ms,
        "expiring": g.live(now) && g.expires_at_ms - now < EXPIRING_MS,
        "state": if g.revoked_at_ms.is_some() { "revoked" } else if now >= g.expires_at_ms { "expired" } else { "live" },
    })
}

/// SEAM's `AgentName`: `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`.
pub fn valid_agent(agent: &str) -> bool {
    let ok = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-');
    (1..=64).contains(&agent.len())
        && agent.as_bytes()[0].is_ascii_alphanumeric()
        && agent.bytes().all(ok)
}

/// `browser-relay-core --grants ACCOUNT_DIR`: one JSON request on stdin, one
/// JSON reply on stdout.
pub fn main(dir: &Path) -> Result<()> {
    let mut input = String::new();
    std::io::stdin().take(4096).read_to_string(&mut input)?;
    let reply = serde_json::from_str::<V>(&input)
        .context("Invalid request")
        .and_then(|request| handle(dir, &request, now_ms()))
        .unwrap_or_else(|e| json!({"error": e.to_string()}));
    println!("{reply}");
    Ok(())
}

fn error_reply(tag: ErrorTag) -> V {
    let mut reply = json!({"type": "error", "tag": tag});
    if tag == ErrorTag::MeaningVersionMismatch {
        reply["supported"] = json!([GENERATION])
    }
    reply
}

/// Answers one line from the lease channel.
pub fn lease(dir: &Path, line: &[u8]) -> V {
    answer(dir, line, now_ms)
}

/// The clock is read under the lock, after the grant: a lease never starts
/// before the grant it is issued under.
fn answer(dir: &Path, line: &[u8], clock: impl FnOnce() -> u64) -> V {
    let request: LeaseRequest = match decode_bytes(Target::LeaseRequest, line) {
        Ok(r) => r,
        Err(tag) => return error_reply(tag),
    };
    let offered: Vec<Capability> = CAPABILITIES
        .iter()
        .filter_map(|c| serde_json::from_value(json!(c)).ok())
        .collect();
    let common = match check_lease_request(&request, GENERATION, &offered) {
        Ok(c) => c,
        Err(tag) => return error_reply(tag),
    };
    let refused = |reason: &str| json!({"type": "refused", "request_id": request.request_id, "reason": reason});
    // Where latch decides, only latch issues leases.
    if crate::latch::setting(dir).is_some() {
        return refused("unavailable");
    }
    // A store that cannot be read: the provider cannot sign now.
    let ready = identity(dir).and_then(|id| {
        let account = dir.parent().context("No account directory")?;
        let held = lock_shared(account)?;
        Ok((id, held, load(account)?, provider_key(dir)?))
    });
    let Ok((identity, _held, grants, key)) = ready else {
        return refused("unavailable");
    };
    let now = clock();
    // A grant for other Identities is no grant here.
    let grant = request
        .agent
        .as_ref()
        .and_then(|a| grants.of(a.as_str()))
        .filter(|g| g.covers(&identity));
    let ids = [identity.as_str()];
    let state = LeaseState {
        channel: LeaseChannel::Direct,
        grant: grant.map(|g| LeaseGrant {
            agent: &g.agent,
            identities: &ids,
            scopes: &g.scopes,
            direct: true,
            revoked: g.revoked_at_ms.is_some(),
            expired: now >= g.expires_at_ms || now < g.issued_at_ms,
        }),
        unavailable: false,
    };
    if let Some(reason) = lease_refusal(&request, &state) {
        // The agent learns only `not_granted`; the person reading the
        // service's log learns why, and how to fix it.
        if let Some(g) = grant.filter(|g| g.revoked_at_ms.is_none() && now >= g.expires_at_ms) {
            eprintln!(
                "Browser Relay: {}'s grant expired; renew it on this host with {}",
                g.agent,
                grant_command(&g.agent, &g.scopes, g.identities.as_deref())
            );
        }
        return json!({"type": "refused", "request_id": request.request_id, "reason": reason});
    }
    let Some(grant) = grant else {
        return refused("not_granted");
    };
    let lease_id = format!("lease-{}", Uuid::new_v4().simple());
    let expires_at_ms = grant.expires_at_ms.min(now + LEASE_MS);
    let payload = json!({
        "type": "session_lease",
        "lease_id": lease_id,
        "parent_lease_id": grant.grant_id,
        "agent": grant.agent,
        "identities": [identity],
        "scopes": request.scopes,
        "session_key": request.session_key,
        "issued_at_ms": now,
        "expires_at_ms": expires_at_ms,
        "parent_expires_at_ms": grant.expires_at_ms,
        "revocation_seq": grants.revokes(),
    });
    let Ok(payload) = serde_json::to_vec(&payload) else {
        return refused("unavailable");
    };
    let signed = decode_value(Target::SessionLease, &payload)
        .and_then(|_| sign_envelope(&key, PayloadType::SessionLease, &payload));
    match signed {
        Ok(envelope) => json!({
            "type": "lease",
            "request_id": request.request_id,
            "capabilities": common,
            "lease": envelope,
            "lease_id": lease_id,
            "expires_at_ms": expires_at_ms,
        }),
        Err(_) => refused("unavailable"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn lease(dir: &Path, line: &[u8], now: u64) -> V {
        answer(dir, line, || now)
    }
    use latch_seam::{
        decode::decode_bytes,
        sign::open_envelope,
        types::{LeaseReply, SessionLease},
    };

    fn acct(dir: &Path) -> &Path {
        dir.parent().unwrap()
    }
    fn session() -> (tempdir::Dir, std::path::PathBuf) {
        let base = tempdir::Dir::new();
        let dir = base.path().join("work");
        fs::create_dir(&dir).unwrap();
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
        (base, dir)
    }
    mod tempdir {
        pub struct Dir(std::path::PathBuf);
        impl Dir {
            pub fn new() -> Self {
                let p = std::env::temp_dir().join(format!("grants-{}", uuid::Uuid::new_v4()));
                std::fs::create_dir(&p).unwrap();
                Dir(p)
            }
            pub fn path(&self) -> &std::path::Path {
                &self.0
            }
        }
        impl Drop for Dir {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
    }
    const KEY_B64: &str = "c9PTXRESByL3b-gtfdlPQ3ymQY65N8ivte1EF4MnndI";
    fn ask(agent: Option<&str>, scopes: &[&str], identities: Option<&[&str]>) -> Vec<u8> {
        let mut r = json!({
            "type": "lease_request", "generation": "seam/v1",
            "tool": {"name": "browser-relay", "version": "0.4.0"},
            "capabilities": ["seam.core", "seam.lease"], "request_id": "lr-1",
            "session_key": KEY_B64, "scopes": scopes,
        });
        if let Some(a) = agent {
            r["agent"] = json!(a)
        }
        if let Some(ids) = identities {
            r["identities"] = json!(ids)
        }
        serde_json::to_vec(&r).unwrap()
    }
    fn reply(v: &V) -> LeaseReply {
        // Every reply must pass SEAM's own validator.
        decode_bytes(Target::LeaseReply, &serde_json::to_vec(v).unwrap()).unwrap()
    }
    fn reason(v: &V) -> String {
        match reply(v) {
            LeaseReply::Refused { reason, .. } => serde_json::to_value(reason)
                .unwrap()
                .as_str()
                .unwrap()
                .into(),
            other => panic!("expected a refusal, got {other:?}"),
        }
    }

    #[test]
    fn a_granted_agent_gets_a_lease_signed_for_its_session_key() {
        let (_base, dir) = session();
        let now = 1_800_000_000_000;
        handle(
            acct(&dir),
            &json!({"op":"grant","agent":"claude-code","days":1}),
            now,
        )
        .unwrap();
        let v = lease(&dir, &ask(Some("claude-code"), &["act"], None), now);
        let LeaseReply::Lease {
            lease: envelope,
            expires_at_ms,
            capabilities,
            ..
        } = reply(&v)
        else {
            panic!("no lease: {v}")
        };
        assert_eq!(*expires_at_ms, now + LEASE_MS);
        assert!(capabilities.0.iter().any(|c| c.as_str() == "seam.lease"));
        let key = provider_key(&dir).unwrap().verifying_key();
        let payload = open_envelope(&envelope, &[key], PayloadType::SessionLease).unwrap();
        let s: SessionLease = decode_bytes(Target::SessionLease, &payload).unwrap();
        assert_eq!(s.agent.as_str(), "claude-code");
        assert_eq!(
            s.identities
                .0
                .iter()
                .map(|i| i.as_str())
                .collect::<Vec<_>>(),
            ["work"]
        );
        assert_eq!(s.scopes.0, [Scope::Act]);
        assert_eq!(s.session_key.as_str(), KEY_B64);
        let grant = load(acct(&dir)).unwrap().grants[0].clone();
        assert_eq!(
            s.parent_lease_id.as_deref().map(|s| s.as_str()),
            Some(grant.grant_id.as_str())
        );
        assert_eq!(
            s.parent_expires_at_ms.map(|t| *t),
            Some(grant.expires_at_ms)
        );
        // Never past the grant.
        let late = grant.expires_at_ms - 1000;
        let LeaseReply::Lease { expires_at_ms, .. } = reply(&lease(
            &dir,
            &ask(Some("claude-code"), &["act"], None),
            late,
        )) else {
            panic!()
        };
        assert_eq!(*expires_at_ms, grant.expires_at_ms);
    }

    #[test]
    fn a_lease_says_which_revokes_it_came_after() {
        let (_base, dir) = session();
        let now = 1_800_000_000_000;
        let key = provider_key(&dir).unwrap().verifying_key();
        let run = |op: &str| {
            handle(acct(&dir), &json!({"op":op,"agent":"a"}), now).unwrap();
        };
        let leased = || {
            let v = lease(&dir, &ask(Some("a"), &["act"], None), now);
            let LeaseReply::Lease { lease, .. } = reply(&v) else {
                panic!("no lease: {v}")
            };
            let payload = open_envelope(&lease, &[key], PayloadType::SessionLease).unwrap();
            let lease: SessionLease = decode_bytes(Target::SessionLease, &payload).unwrap();
            lease
        };
        run("grant");
        let first = leased();
        assert_eq!(first.revocation_seq.map(|n| *n), Some(0));
        run("revoke");
        run("grant");
        let second = leased();
        assert_eq!(second.revocation_seq.map(|n| *n), Some(1));
        // Read later, the revoke ends the first lease and not the second.
        let revoke = serde_json::from_value(json!({"type":"revoke","seq":1,
            "target":{"type":"agent","agent":"a"},"issued_at_ms":now}))
        .unwrap();
        assert!(latch_seam::revoke::revoke_cuts(&revoke, &first));
        assert!(!latch_seam::revoke::revoke_cuts(&revoke, &second));
    }

    #[test]
    fn every_refusal_about_authority_is_not_granted() {
        let (_base, dir) = session();
        let now = 1_800_000_000_000;
        handle(
            acct(&dir),
            &json!({"op":"grant","agent":"watcher","scopes":["observe"],"days":1}),
            now,
        )
        .unwrap();
        handle(
            acct(&dir),
            &json!({"op":"grant","agent":"gone","days":1}),
            now,
        )
        .unwrap();
        handle(acct(&dir), &json!({"op":"revoke","agent":"gone"}), now).unwrap();
        for (request, at) in [
            (ask(Some("stranger"), &["act"], None), now),
            (ask(None, &["act"], None), now),
            (ask(Some("watcher"), &["act"], None), now),
            (ask(Some("watcher"), &["observe"], Some(&["other"])), now),
            (ask(Some("watcher"), &["observe"], None), now + DAY_MS),
            (ask(Some("gone"), &["act"], None), now),
        ] {
            assert_eq!(reason(&lease(&dir, &request, at)), "not_granted");
        }
        assert!(matches!(
            reply(&lease(
                &dir,
                &ask(Some("watcher"), &["observe"], Some(&["work"])),
                now
            )),
            LeaseReply::Lease { .. }
        ));
    }

    #[test]
    fn a_grant_covers_every_identity_or_only_the_one_it_names() {
        let (_base, dir) = session();
        let now = 1_800_000_000_000;
        let other = acct(&dir).join("jobs-a1");
        fs::create_dir(&other).unwrap();
        handle(
            acct(&dir),
            &json!({"op":"grant","agent":"all","days":1}),
            now,
        )
        .unwrap();
        handle(
            acct(&dir),
            &json!({"op":"grant","agent":"one","identity":"work","days":1}),
            now,
        )
        .unwrap();
        for d in [&dir, &other] {
            assert!(matches!(
                reply(&lease(d, &ask(Some("all"), &["act"], None), now)),
                LeaseReply::Lease { .. }
            ));
        }
        assert!(matches!(
            reply(&lease(&dir, &ask(Some("one"), &["act"], None), now)),
            LeaseReply::Lease { .. }
        ));
        assert_eq!(
            reason(&lease(&other, &ask(Some("one"), &["act"], None), now)),
            "not_granted"
        );
        // Each Identity signs with its own key.
        assert_ne!(
            provider_key(&dir).unwrap().to_bytes(),
            provider_key(&other).unwrap().to_bytes()
        );
        let listed = handle(acct(&dir), &json!({"op":"list"}), now).unwrap();
        assert_eq!(listed["grants"][1]["identities"], json!(["work"]));
        assert_eq!(listed["grants"][0]["identities"], V::Null);
    }

    #[test]
    fn a_regrant_keeps_its_leases_and_a_changed_one_cuts_them() {
        let (_base, dir) = session();
        let now = 1_800_000_000_000;
        handle(acct(&dir), &json!({"op":"grant","agent":"a","days":1}), now).unwrap();
        let first = load(acct(&dir)).unwrap().grants[0].grant_id.clone();
        handle(
            acct(&dir),
            &json!({"op":"grant","agent":"a","days":30}),
            now + 1,
        )
        .unwrap();
        let g = load(acct(&dir)).unwrap();
        assert_eq!(g.grants.len(), 1);
        assert_eq!(g.grants[0].grant_id, first);
        assert_eq!(g.grants[0].expires_at_ms, now + 1 + 30 * DAY_MS);
        handle(
            acct(&dir),
            &json!({"op":"grant","agent":"a","scopes":["observe"]}),
            now + 2,
        )
        .unwrap();
        let g = load(acct(&dir)).unwrap();
        assert_eq!(g.grants.len(), 2);
        assert_eq!(g.grants[0].revoked_at_ms, Some(now + 2));
        assert_ne!(g.of("a").unwrap().grant_id, first);
        // A revoke, then a grant: a new grant, never the old one revived.
        handle(acct(&dir), &json!({"op":"revoke","agent":"a"}), now + 3).unwrap();
        handle(
            acct(&dir),
            &json!({"op":"grant","agent":"a","scopes":["observe"]}),
            now + 4,
        )
        .unwrap();
        let g = load(acct(&dir)).unwrap();
        assert_eq!(g.grants.len(), 3);
        assert!(g.grants[..2].iter().all(|g| g.revoked_at_ms.is_some()));
        let listed = handle(acct(&dir), &json!({"op":"list"}), now + 5).unwrap();
        assert_eq!(listed["grants"].as_array().unwrap().len(), 1);
        assert_eq!(listed["grants"][0]["state"], "live");
    }

    #[test]
    fn malformed_requests_get_an_error_and_names_are_checked() {
        let (_base, dir) = session();
        let now = 1_800_000_000_000;
        for line in [&b"{"[..], b"{\"type\":\"lease_request\"}", b"[]"] {
            assert!(matches!(
                reply(&lease(&dir, line, now)),
                LeaseReply::Error { .. }
            ));
        }
        let mut old: V = serde_json::from_slice(&ask(Some("a"), &["act"], None)).unwrap();
        old["generation"] = json!("seam/v2");
        let v = lease(&dir, &serde_json::to_vec(&old).unwrap(), now);
        assert_eq!(v["tag"], "meaning.version_mismatch");
        assert_eq!(v["supported"], json!(["seam/v1"]));
        old["generation"] = json!("seam/v1");
        old["capabilities"] = json!(["seam.core"]);
        assert_eq!(
            lease(&dir, &serde_json::to_vec(&old).unwrap(), now)["tag"],
            "meaning.no_common_capability"
        );
        assert!(handle(acct(&dir), &json!({"op":"grant","agent":"-bad"}), now).is_err());
        assert!(handle(acct(&dir), &json!({"op":"grant","agent":"a","days":0}), now).is_err());
        assert!(
            handle(
                acct(&dir),
                &json!({"op":"grant","agent":"a","scopes":[]}),
                now
            )
            .is_err()
        );
        assert!(
            handle(
                acct(&dir),
                &json!({"op":"grant","agent":"a","identity":"Work"}),
                now
            )
            .is_err()
        );
        let upper = acct(&dir).join("WorkUpper");
        fs::create_dir(&upper).unwrap();
        handle(acct(&dir), &json!({"op":"grant","agent":"a"}), now).unwrap();
        assert_eq!(
            reason(&lease(&upper, &ask(Some("a"), &["act"], None), now)),
            "unavailable"
        );
    }

    /// Every `lease_request` fixture on the direct path, accepted or rejected,
    /// gets the reply SEAM expects from the built-in lease channel.
    #[test]
    fn the_seam_lease_request_fixtures_hold() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("seam/v1/fixtures");
        let mut ran = 0;
        for kind in ["accept", "reject"] {
            for entry in fs::read_dir(root.join(kind)).unwrap() {
                let f: V =
                    serde_json::from_slice(&fs::read(entry.unwrap().path()).unwrap()).unwrap();
                if f["message"] != "LeaseRequest" {
                    continue;
                }
                let state = &f["context"]["lease_state"];
                // Fronted is latch's (lane D2); built-in grants are all direct.
                if state["channel"] == "fronted" || state["grant"]["direct"] == false {
                    continue;
                }
                let (_base, dir) = session();
                let now = f["context"]["now_ms"].as_u64().unwrap_or(1_800_000_000_000);
                if let Some(g) = state.get("grant") {
                    let grant = Grant {
                        agent: g["agent"].as_str().unwrap().into(),
                        grant_id: "grant-1".into(),
                        scopes: serde_json::from_value(g["scopes"].clone()).unwrap(),
                        identities: serde_json::from_value(g["identities"].clone()).unwrap(),
                        issued_at_ms: 0,
                        expires_at_ms: if g["expired"] == true {
                            now
                        } else {
                            now + DAY_MS
                        },
                        revoked_at_ms: (g["revoked"] == true).then_some(now),
                    };
                    save(
                        acct(&dir),
                        &Grants {
                            grants: vec![grant],
                        },
                    )
                    .unwrap();
                }
                provider_key(&dir).unwrap();
                if state["unavailable"] == true {
                    fs::set_permissions(dir.join(KEY), fs::Permissions::from_mode(0o644)).unwrap();
                }
                let v = lease(&dir, f["input"].as_str().unwrap().as_bytes(), now);
                let why = format!("{}: {v}", f["description"]);
                if kind == "reject" {
                    assert_eq!(v["type"], "error", "{why}");
                    assert_eq!(v["tag"], f["expect"]["error"], "{why}");
                } else if let Some(r) = f["context"]["refusal"].as_str() {
                    assert_eq!(reason(&v), r, "{why}");
                } else {
                    assert!(matches!(reply(&v), LeaseReply::Lease { .. }), "{why}");
                }
                ran += 1;
            }
        }
        assert!(ran >= 9, "only {ran} fixtures ran");
    }

    #[test]
    fn the_provider_key_is_made_once_private_and_never_replaced() {
        let (_base, dir) = session();
        let a = provider_key(&dir).unwrap();
        let b = provider_key(&dir).unwrap();
        assert_eq!(a.to_bytes(), b.to_bytes());
        assert_eq!(
            fs::metadata(dir.join(KEY)).unwrap().permissions().mode() & 0o777,
            0o600
        );
        fs::set_permissions(dir.join(KEY), fs::Permissions::from_mode(0o644)).unwrap();
        assert!(provider_key(&dir).is_err());
        assert_eq!(
            reason(&lease(&dir, &ask(Some("a"), &["act"], None), 1)),
            "unavailable"
        );
        // No stray temporary files.
        let names: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(names, [std::ffi::OsString::from(KEY)]);
    }

    #[test]
    fn a_dangling_key_link_fails_once_and_does_not_loop() {
        let (_base, dir) = session();
        std::os::unix::fs::symlink(dir.join("nowhere"), dir.join(KEY)).unwrap();
        assert!(provider_key(&dir).is_err());
    }

    #[test]
    fn a_revoke_waits_for_a_lease_being_signed_and_orders_after_it() {
        let (_base, dir) = session();
        let now = now_ms();
        handle(acct(&dir), &json!({"op":"grant","agent":"a","days":1}), now).unwrap();
        // A writer holding the lock holds back issuance until it is done.
        let held = lock(acct(&dir)).unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let d = dir.clone();
        std::thread::spawn(move || tx.send(super::lease(&d, &ask(Some("a"), &["act"], None))));
        assert!(
            rx.recv_timeout(std::time::Duration::from_millis(300))
                .is_err()
        );
        let mut grants = load(acct(&dir)).unwrap();
        grants.grants[0].revoked_at_ms = Some(now);
        save(acct(&dir), &grants).unwrap();
        drop(held);
        let late = rx.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
        assert_eq!(reason(&late), "not_granted");
    }

    #[test]
    fn a_lease_never_starts_before_its_grant_and_scope_order_is_one_grant() {
        let (_base, dir) = session();
        let now = 1_800_000_000_000;
        handle(
            acct(&dir),
            &json!({"op":"grant","agent":"a","scopes":["act","observe"],"days":1}),
            now,
        )
        .unwrap();
        assert_eq!(
            reason(&lease(&dir, &ask(Some("a"), &["act"], None), now - 1)),
            "not_granted"
        );
        let id = load(acct(&dir)).unwrap().grants[0].grant_id.clone();
        handle(
            acct(&dir),
            &json!({"op":"grant","agent":"a","scopes":["observe","act"],"days":2}),
            now,
        )
        .unwrap();
        let grants = load(acct(&dir)).unwrap().grants;
        assert_eq!((grants.len(), grants[0].grant_id.clone()), (1, id));
        for days in [json!(0), json!(-1), json!(1.5), json!("7"), json!(367)] {
            assert!(
                handle(
                    acct(&dir),
                    &json!({"op":"grant","agent":"a","days":days}),
                    now
                )
                .is_err()
            );
        }
    }

    #[test]
    fn sightings_say_who_enforcing_grants_would_cut_off() {
        let (_base, dir) = session();
        let account = acct(&dir);
        let now = 1_800_000_000_000;
        handle(account, &json!({"op":"grant","agent":"all","days":1}), now).unwrap();
        handle(
            account,
            &json!({"op":"grant","agent":"one","identity":"work","days":1}),
            now,
        )
        .unwrap();
        for (session, agent) in [
            ("work", Some("all")),
            ("jobs-a1", Some("all")),
            ("work", Some("one")),
            ("jobs-a1", Some("one")),
            ("work", Some("new")),
            ("work", None),
            ("work", Some("bad name")),
        ] {
            saw(account, session, agent, false, now).unwrap();
        }
        let seen = load_seen(account).unwrap().unwrap();
        assert_eq!(seen.since_ms, now);
        assert_eq!(
            seen.agents.keys().collect::<Vec<_>>(),
            ["all", "new", "one"]
        );
        assert_eq!(seen.unnamed.keys().collect::<Vec<_>>(), ["work"]);
        let gaps = ungranted(&load(account).unwrap(), Some(&seen), now);
        assert_eq!(
            gaps["agents"],
            json!([
                {"agent":"new","sessions":["work"],"more_sessions":0,"last_seen_ms":now,
                 "grant":"none","scopes":null,"identities":null},
                {"agent":"one","sessions":["jobs-a1"],"more_sessions":0,"last_seen_ms":now,
                 "grant":"other_sessions","scopes":["act","observe"],"identities":["work"]},
            ])
        );
        assert_eq!(gaps["complete"], true);
        // A grant not yet issued by the clock (a clock moved back) covers nothing.
        let gaps = ungranted(&load(account).unwrap(), Some(&seen), now - 1);
        assert_eq!(gaps["agents"][0]["grant"], "not_yet_valid");
        assert_eq!(
            gaps["unnamed"],
            json!([{"session":"work","last_seen_ms":now}])
        );
        // A sighting within the hour is not written again; an old one ages out.
        let before = fs::metadata(account.join(SEEN))
            .unwrap()
            .modified()
            .unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        saw(account, "work", Some("new"), false, now + 1000).unwrap();
        assert_eq!(
            fs::metadata(account.join(SEEN))
                .unwrap()
                .modified()
                .unwrap(),
            before
        );
        let later = now + RECENT_MS;
        handle(
            account,
            &json!({"op":"grant","agent":"all","days":366}),
            later,
        )
        .unwrap();
        let gaps = ungranted(
            &load(account).unwrap(),
            load_seen(account).unwrap().as_ref(),
            later,
        );
        assert_eq!(
            gaps,
            json!({"agents": [], "unnamed": [], "ineligible_used": [], "seen": {}, "since_ms": now, "acted_since_ms": now, "complete": true})
        );
        // Expiring grants are flagged in the listing.
        let listed = handle(account, &json!({"op":"list"}), later - DAY_MS).unwrap();
        assert_eq!(listed["grants"][0]["expiring"], false);
        let listed = handle(account, &json!({"op":"list"}), now + DAY_MS - 1).unwrap();
        assert_eq!(listed["grants"][1]["expiring"], true);
    }

    #[test]
    fn a_fixed_unnamed_client_can_be_forgotten_and_counts_again_if_it_returns() {
        let (_base, dir) = session();
        let account = acct(&dir);
        let start = 1_800_000_000_000;
        let forget = |session: &str, now| {
            handle(
                account,
                &json!({"op":"forget_unnamed","session":session}),
                now,
            )
        };
        assert!(forget("work", start).is_err(), "nothing recorded yet");
        saw(account, "work", None, true, start).unwrap();
        saw(account, "other", None, false, start).unwrap();
        saw(account, "work", Some("jh"), true, start).unwrap();
        let before = load_seen(account).unwrap().unwrap();

        // A client that stays connected is seen hourly. The write can skip one
        // look, never two, so the entry never gets old enough to forget.
        let hour = SEEN_REFRESH_MS;
        for looks in 1..=6 {
            let now = start + looks * (hour - 1);
            assert!(forget("work", now).is_err(), "look {looks}");
            saw(account, "work", None, false, now).unwrap();
        }
        let last = load_seen(account).unwrap().unwrap().unnamed["work"];
        let now = last + SEEN_QUIET_MS;
        assert!(forget("work", now - 1).is_err());
        assert!(forget("missing", now).is_err());
        assert_eq!(forget("work", now).unwrap(), json!({"last_seen_ms": last}));

        // Only that entry went.
        let after = load_seen(account).unwrap().unwrap();
        assert_eq!(after.unnamed.keys().collect::<Vec<_>>(), ["other"]);
        assert_eq!(
            Seen {
                unnamed: before.unnamed.clone(),
                ..after
            },
            before
        );
        assert!(forget("work", now).is_err(), "already forgotten");

        // It is back, unnamed: recorded at once, and blocks again.
        saw(account, "work", None, false, now + 1).unwrap();
        let gaps = ungranted(
            &load(account).unwrap(),
            load_seen(account).unwrap().as_ref(),
            now + 1,
        );
        assert_eq!(
            gaps["unnamed"][1],
            json!({"session":"work","last_seen_ms":now + 1})
        );
        assert!(forget("work", now + 2).is_err());
    }

    #[test]
    fn sessions_grants_cannot_cover_are_listed_and_left_alone() {
        let (_base, dir) = session();
        let account = acct(&dir);
        for name in ["Batch_1", "jobs-ok", ".hidden"] {
            fs::create_dir(account.join(name)).unwrap();
        }
        fs::write(account.join("Not_a_dir"), "").unwrap();
        assert_eq!(ineligible(account), ["Batch_1"]);
        let listed = handle(account, &json!({"op":"list"}), 1).unwrap();
        assert_eq!(listed["ineligible"], json!(["Batch_1"]));
        assert_eq!(listed["ungranted"]["ineligible_used"], json!([]));
        // Used lately, by an agent with a grant for everything or by one
        // that named none, it is one enforcing grants would cut off.
        handle(account, &json!({"op":"grant","agent":"all"}), 1).unwrap();
        saw(account, "Batch_1", Some("all"), false, 2).unwrap();
        saw(account, "Other_2", None, false, 2).unwrap();
        let listed = handle(account, &json!({"op":"list"}), 3).unwrap();
        assert_eq!(listed["ungranted"]["agents"], json!([]));
        // Granted agents too, for the routes that must name them.
        assert_eq!(listed["ungranted"]["seen"], json!({"Batch_1": ["all"]}));
        assert_eq!(
            listed["ungranted"]["ineligible_used"],
            json!(["Batch_1", "Other_2"])
        );
        let later = handle(account, &json!({"op":"list"}), 2 + RECENT_MS).unwrap();
        assert_eq!(later["ungranted"]["ineligible_used"], json!([]));
        assert!(account.join("Batch_1").is_dir());
    }

    #[test]
    fn a_history_past_its_caps_or_damaged_says_it_is_incomplete() {
        let (_base, dir) = session();
        let account = acct(&dir);
        let now = 1_800_000_000_000;
        // One agent on more sessions than kept, the oldest dropped.
        for i in 0..SEEN_SESSIONS + 3 {
            saw(
                account,
                &format!("jobs-{i}"),
                Some("jh"),
                false,
                now + i as u64,
            )
            .unwrap();
        }
        let seen = load_seen(account).unwrap().unwrap();
        assert_eq!(seen.agents["jh"].len(), SEEN_SESSIONS);
        assert_eq!(seen.dropped_ms, Some(now + 2));
        let listed = handle(account, &json!({"op":"list"}), now + 100).unwrap();
        let gaps = &listed["ungranted"];
        assert_eq!(gaps["complete"], false);
        assert_eq!(
            gaps["agents"][0]["sessions"].as_array().unwrap().len(),
            SHOWN
        );
        assert_eq!(gaps["agents"][0]["more_sessions"], SEEN_SESSIONS - SHOWN);
        assert_eq!(
            gaps["agents"][0]["last_seen_ms"],
            now + SEEN_SESSIONS as u64 + 2
        );
        // Damaged, or not a history at all: grants still list, marked incomplete.
        handle(account, &json!({"op":"grant","agent":"jh","days":1}), now).unwrap();
        for text in ["{", "{}"] {
            fs::write(account.join(SEEN), text).unwrap();
            let listed = handle(account, &json!({"op":"list"}), now).unwrap();
            assert_eq!(listed["grants"][0]["agent"], "jh");
            assert_eq!(listed["ungranted"]["complete"], false);
            assert!(
                listed["ungranted"]["error"]
                    .as_str()
                    .unwrap()
                    .contains("damaged")
            );
            assert!(saw(account, "work", Some("jh"), false, now).is_err());
        }
    }

    #[test]
    fn renew_commands_keep_a_grants_limits() {
        assert_eq!(
            grant_command("w", &[Scope::Observe], Some(&["work".into()])),
            "browser-relay grant --agent w --observe --session work"
        );
        assert_eq!(
            grant_command("a", &[Scope::Act, Scope::Observe], None),
            "browser-relay grant --agent a"
        );
        let (_base, dir) = session();
        let account = acct(&dir);
        handle(
            account,
            &json!({"op":"grant","agent":"w","scopes":["observe"],"identity":"work","days":1}),
            1,
        )
        .unwrap();
        let listed = handle(account, &json!({"op":"list"}), 1).unwrap();
        assert_eq!(
            listed["grants"][0]["renew"],
            "browser-relay grant --agent w --observe --session work"
        );
    }

    #[test]
    fn an_agent_that_acts_needs_more_than_an_observe_only_grant() {
        let (_base, dir) = session();
        let account = acct(&dir);
        let now = 1_800_000_000_000;
        // Granted observe only by mistake, though it acts; a watcher that
        // only reads status is fine with observe.
        for (agent, scopes) in [
            ("job-harness", ["observe"]),
            ("job-harness-watch", ["observe"]),
        ] {
            handle(
                account,
                &json!({"op":"grant","agent":agent,"scopes":scopes,"days":1}),
                now,
            )
            .unwrap();
        }
        saw(account, "work", Some("job-harness"), false, now).unwrap();
        saw(account, "work", Some("job-harness"), true, now).unwrap();
        saw(account, "work", Some("job-harness-watch"), false, now).unwrap();
        let seen = load_seen(account).unwrap().unwrap();
        assert_eq!(seen.acted.keys().collect::<Vec<_>>(), ["job-harness"]);
        let gaps = ungranted(&load(account).unwrap(), Some(&seen), now);
        assert_eq!(gaps["agents"].as_array().unwrap().len(), 1);
        assert_eq!(gaps["agents"][0]["agent"], "job-harness");
        assert_eq!(gaps["agents"][0]["grant"], "observe_only");
        assert_eq!(gaps["agents"][0]["sessions"], json!(["work"]));
        // A full grant closes it.
        handle(
            account,
            &json!({"op":"grant","agent":"job-harness","days":1}),
            now,
        )
        .unwrap();
        let gaps = ungranted(&load(account).unwrap(), Some(&seen), now);
        assert_eq!(gaps["agents"], json!([]));
        // Acting is recorded at most hourly, like any sighting.
        let before = fs::metadata(account.join(SEEN))
            .unwrap()
            .modified()
            .unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        saw(account, "work", Some("job-harness"), true, now + 1000).unwrap();
        assert_eq!(
            fs::metadata(account.join(SEEN))
                .unwrap()
                .modified()
                .unwrap(),
            before
        );
    }

    #[test]
    fn a_record_rewritten_by_an_older_core_restarts_what_it_knows_about_acting() {
        let (_base, dir) = session();
        let account = acct(&dir);
        let now = 1_800_000_000_000;
        saw(account, "work", Some("jh"), true, now).unwrap();
        assert_eq!(
            load_seen(account).unwrap().unwrap().acted_since_ms,
            Some(now)
        );
        // An older core rewrites the record, keeping only what it knows.
        let older = json!({"since_ms": now, "agents": {"jh": {"work": now}}, "unnamed": {}});
        fs::write(account.join(SEEN), older.to_string()).unwrap();
        let listed = handle(account, &json!({"op":"list"}), now).unwrap();
        assert_eq!(listed["ungranted"]["complete"], false);
        assert_eq!(listed["ungranted"]["acted_since_ms"], V::Null);
        // The next sighting, even within the hour, starts it again.
        saw(account, "work", Some("jh"), false, now + 1000).unwrap();
        let seen = load_seen(account).unwrap().unwrap();
        assert_eq!(seen.acted_since_ms, Some(now + 1000));
        let listed = handle(account, &json!({"op":"list"}), now + 1000).unwrap();
        assert_eq!(listed["ungranted"]["complete"], true);
    }
}
