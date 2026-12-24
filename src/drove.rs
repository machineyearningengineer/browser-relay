//! Who drove a profile last, saved across restarts: whose the requests are
//! that a page makes by itself (latch docs/SEAM.md C3). Something an agent
//! left in the profile, such as a service worker, outlives a restart, so
//! forgetting who drove would let its requests pass as a person's.
//!
//! `drove.json` in the session directory, beside the one profile it is about,
//! is on disk before the first operation of whoever takes over is sent.
use crate::{handshake::Bound, latch::Latch};
use anyhow::Result;
use serde_json::{Value as V, json};
use std::{
    fs,
    io::{ErrorKind, Write},
    os::unix::fs::OpenOptionsExt,
    path::Path,
    sync::Arc,
};

pub const FILE: &str = "drove.json";

#[derive(Clone, Debug, Default, PartialEq)]
pub enum Drove {
    /// The profile was used, and no record says by whom.
    #[default]
    Unknown,
    /// No agent or person has driven this profile.
    Nobody,
    /// An agent, connected or not, and whether it handed off to a person
    /// who has not taken over yet.
    Agent {
        bound: Bound,
        handoff: bool,
    },
    Person,
}

impl Drove {
    /// The agent a page's own requests are judged as, or none once its lease
    /// no longer covers them. A handoff that waits for a person keeps it past
    /// its lease, until what the lease came from ends: a sign-in page polls
    /// while someone approves on a phone. Revokes wait for what this returns.
    pub fn asks(&self, dir: &Path, now: u64) -> Option<(Bound, Option<fs::File>)> {
        let Drove::Agent { bound, handoff } = self else {
            return None;
        };
        if let Some(hold) = bound.hold(dir) {
            return Some((bound.clone(), hold));
        }
        let hold = bound.lock(dir)?;
        (*handoff && bound.parent_expires_at_ms().is_some_and(|end| now < end))
            .then_some(())
            .filter(|()| bound.grant_live(dir))
            .map(|()| (bound.clone(), hold))
    }
}

/// Whether the session was used before. Asked before the driver starts,
/// because that makes the profile.
pub fn used(dir: &Path) -> bool {
    ["profile", "native-profile", "operations.jsonl"]
        .iter()
        // One that cannot be looked at may be there.
        .any(|name| {
            fs::symlink_metadata(dir.join(name))
                .map_or_else(|e| e.kind() != ErrorKind::NotFound, |_| true)
        })
}

/// The saved record. A new profile gets one that says nobody.
pub fn load(dir: &Path, used: bool, latch: Option<&Arc<Latch>>) -> Drove {
    match fs::read(dir.join(FILE)) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .ok()
            .and_then(|v| read(&v, latch))
            .unwrap_or_default(),
        Err(e) if e.kind() == ErrorKind::NotFound && !used => {
            save(dir, &Drove::Nobody);
            Drove::Nobody
        }
        Err(_) => Drove::Unknown,
    }
}

fn read(v: &V, latch: Option<&Arc<Latch>>) -> Option<Drove> {
    Some(match v["by"].as_str()? {
        "nobody" => Drove::Nobody,
        "person" => Drove::Person,
        "agent" => Drove::Agent {
            bound: Bound::restore(&v["lease"], latch)?,
            handoff: v["handoff"].as_bool()?,
        },
        _ => return None,
    })
}

/// Saves the record. If that fails the old one is removed: none at all reads
/// as unknown, while an old one could name a person for what an agent left.
pub fn save(dir: &Path, drove: &Drove) {
    let v = match drove {
        Drove::Unknown => return,
        Drove::Nobody => json!({"by":"nobody"}),
        Drove::Person => json!({"by":"person"}),
        Drove::Agent { bound, handoff } => {
            json!({"by":"agent","lease":bound.saved(),"handoff":handoff})
        }
    };
    if let Err(e) = write(dir, &v) {
        eprintln!("Browser Relay: could not save who drove last: {e}");
        let _ = fs::remove_file(dir.join(FILE));
    }
}

fn write(dir: &Path, v: &V) -> Result<()> {
    let tmp = dir.join(format!(".{FILE}.tmp"));
    let mut file = fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .mode(0o600)
        .open(&tmp)?;
    file.write_all(&serde_json::to_vec(v)?)?;
    file.sync_all()?;
    fs::rename(&tmp, dir.join(FILE))?;
    fs::File::open(dir)?.sync_all()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::handshake;

    #[test]
    fn a_restart_keeps_who_drove_last() {
        let account = std::env::temp_dir().join(format!("drove-{}", uuid::Uuid::new_v4()));
        let dir = account.join("work");
        fs::create_dir_all(&dir).unwrap();
        assert!(!used(&dir));
        assert_eq!(load(&dir, false, None), Drove::Nobody);
        // The profile exists from here on, and the record still says nobody.
        fs::create_dir(dir.join("profile")).unwrap();
        assert!(used(&dir));
        assert_eq!(load(&dir, true, None), Drove::Nobody);
        let bound = handshake::granted(&account, "a").unwrap();
        for handoff in [false, true] {
            let bound = bound.clone();
            save(&dir, &Drove::Agent { bound, handoff });
            let Drove::Agent {
                bound: back,
                handoff: h,
            } = load(&dir, true, None)
            else {
                panic!("not an agent");
            };
            assert_eq!((back.agent.as_str(), h), ("a", handoff));
            assert!(back.holds(&dir), "its lease still runs");
        }
        save(&dir, &Drove::Person);
        assert_eq!(load(&dir, true, None), Drove::Person);
        // Damaged, or missing from a used profile: unknown, never nobody.
        for bad in ["{", "{}", r#"{"by":"agent"}"#, r#"{"by":"x"}"#] {
            fs::write(dir.join(FILE), bad).unwrap();
            assert_eq!(load(&dir, false, None), Drove::Unknown, "{bad}");
        }
        fs::remove_file(dir.join(FILE)).unwrap();
        assert_eq!(load(&dir, true, None), Drove::Unknown);
        assert!(!dir.join(FILE).exists());
        // Not saved: the old record goes, so it cannot mislead.
        save(&dir, &Drove::Person);
        fs::create_dir(dir.join(format!(".{FILE}.tmp"))).unwrap();
        save(
            &dir,
            &Drove::Agent {
                bound,
                handoff: false,
            },
        );
        assert_eq!(load(&dir, true, None), Drove::Unknown);
        fs::remove_dir_all(account).unwrap();
    }
}
