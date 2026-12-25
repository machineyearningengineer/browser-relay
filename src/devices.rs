//! Which of a session's paired devices a person's approvals came from, and
//! whether they still count.
//!
//! `devices.json` is written only by devices.ts. A device that `browser-relay
//! revoke --device ID` removes moves to `removed`, so what it approved for later
//! stands. With `--approvals` its ID is in neither list, and an approval from an
//! ID the file does not name counts for nothing, so a lost file ends them too.
//! The running service reads it before it goes by a device's approval, so a
//! change counts at once.
use crate::{grants::Grants, host::STANDING};
use anyhow::{Context, Result};
use serde::Deserialize;
use serde_json::{Value as V, json};
use std::{fs, io::ErrorKind, path::Path};

const FILE: &str = "devices.json";
/// An answer given in a viewer or client that is no paired device.
pub const VIEWER: &str = "viewer";

#[derive(Deserialize)]
struct Id {
    id: String,
}
#[derive(Deserialize, Default)]
pub struct Devices {
    devices: Vec<Id>,
    #[serde(default)]
    removed: Vec<Id>,
}

impl Devices {
    /// What the file says; without one, no device is known.
    pub fn read(dir: &Path) -> Result<Self> {
        match fs::read(dir.join(FILE)) {
            Ok(bytes) => serde_json::from_slice(&bytes).context("devices.json is damaged"),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(Self::default()),
            Err(e) => Err(e).context("devices.json cannot be read"),
        }
    }
    /// Whether a single answer given there may still be used: from a device,
    /// only while it is paired.
    pub fn paired(&self, from: Option<&str>) -> bool {
        device(from).is_none_or(|id| self.devices.iter().any(|d| d.id == id))
    }
    /// Whether what was approved there for later still stands.
    pub fn keeps(&self, from: Option<&str>) -> bool {
        self.paired(from) || self.removed.iter().any(|d| Some(&*d.id) == from)
    }
}

/// The paired device among the places an answer can come from.
pub fn device(from: Option<&str>) -> Option<&str> {
    from.filter(|f| *f != VIEWER)
}

/// Where a connection says it is from: a paired device's ID, or a viewer that
/// is none. Anything else is not known, and is never guessed at.
pub fn origin(header: &str) -> Option<String> {
    let id = header.len() == 8
        && header
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
    (id || header == VIEWER).then(|| header.into())
}

/// The approvals that still stand in a session, for the grants their agents
/// hold now.
pub fn standing(account: &Path, session: &str, grants: &Grants, now: u64) -> Result<Vec<V>> {
    let dir = account.join(session);
    let file: V = match fs::read(dir.join(STANDING)) {
        Ok(bytes) => serde_json::from_slice(&bytes).context("standing.json is damaged")?,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(vec![]),
        Err(e) => return Err(e).context("standing.json cannot be read"),
    };
    let devices = Devices::read(&dir)?;
    let all = file["standing"]
        .as_array()
        .context("standing.json is damaged")?;
    Ok(all
        .iter()
        .filter(|s| {
            let grant = s["agent"].as_str().and_then(|a| grants.of(a));
            s["expires_at_ms"].as_u64().is_some_and(|t| now < t)
                && grant.is_some_and(|g| {
                    s["grant_id"] == *g.grant_id && g.live(now) && g.covers(session)
                })
                && devices.keeps(s["from"].as_str())
        })
        .map(|s| {
            json!({"agent":s["agent"],"site":s["origin"],"class":s["class"],
                "expires_at_ms":s["expires_at_ms"],"from":s["from"]})
        })
        .collect())
}
