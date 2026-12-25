//! Sites a person allowed an agent on in one session (latch docs/SEAM.md C3,
//! `site_granted`): there it may open, read and type without being asked. At
//! `strict` it may do that nowhere else.
//!
//! `sites.json` in the session directory is written only by `browser-relay
//! policy allow` and `policy disallow`, through `--grants`. The running service
//! reads it for each decision, so a change counts at once. Each site belongs to
//! the grant it was allowed under, and ends with it.
use crate::grants::{self, Grants};
use anyhow::{Context, Result, bail};
use latch_seam::types::Origin;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{fs, io::ErrorKind, path::Path};

pub const FILE: &str = "sites.json";
/// The most one session keeps.
const MAX: usize = 1000;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Site {
    pub agent: String,
    pub grant_id: String,
    pub origin: String,
}

/// The file as it is, or nothing if there is none.
pub fn read(dir: &Path) -> Result<Vec<u8>> {
    match fs::read(dir.join(FILE)) {
        Ok(bytes) => Ok(bytes),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(vec![]),
        Err(e) => Err(e).context("sites.json cannot be read"),
    }
}

pub fn parse(bytes: &[u8]) -> Result<Vec<Site>> {
    if bytes.is_empty() {
        return Ok(vec![]);
    }
    serde_json::from_slice(bytes)
        .context("sites.json is damaged. Move it away and allow the sites again")
}

/// The sites that count now: allowed under a grant that still holds here.
pub fn list(account: &Path, session: &str, grants: &Grants, now: u64) -> Result<Vec<Site>> {
    let mut sites = parse(&read(&account.join(session))?)?;
    sites.retain(|s| {
        grants
            .of(&s.agent)
            .is_some_and(|g| g.grant_id == s.grant_id && g.valid(now) && g.covers(session))
    });
    Ok(sites)
}

/// Allows the agent on a site, or takes that back. True if it changed. The
/// caller holds the grants' lock.
pub fn set(
    account: &Path,
    session: &str,
    grants: &Grants,
    (agent, origin): (&str, &str),
    allow: bool,
    now: u64,
) -> Result<bool> {
    let dir = account.join(session);
    grants::identity(&dir)?;
    if !dir.is_dir() {
        bail!("No session {session} on this host")
    }
    let web = origin.starts_with("http://") || origin.starts_with("https://");
    if !web || serde_json::from_value::<Origin>(json!(origin)).is_err() {
        bail!("Name a site by its address, such as https://shop.example")
    }
    let mut sites = list(account, session, grants, now)?;
    let there = sites
        .iter()
        .position(|s| s.agent == agent && s.origin == origin);
    match (there, allow) {
        (Some(_), true) | (None, false) => return Ok(false),
        (Some(at), false) => {
            sites.remove(at);
        }
        (None, true) => {
            let grant = grants
                .of(agent)
                .filter(|g| g.valid(now) && g.covers(session))
                .with_context(|| format!("{agent} has no grant for {session}. Grant it first: browser-relay grant --agent {agent} --session {session}"))?;
            if sites.len() >= MAX {
                bail!("{session} already has {MAX} allowed sites. Take one back first")
            }
            sites.push(Site {
                agent: agent.into(),
                grant_id: grant.grant_id.clone(),
                origin: origin.into(),
            });
        }
    }
    grants::durable_write(&dir, FILE, &serde_json::to_vec_pretty(&sites)?)?;
    Ok(true)
}
