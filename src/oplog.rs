//! The durable operation log (latch docs/SEAM.md, "Action lifecycle").
//!
//! One JSON line per state change of an agent's operation, appended and synced
//! before the change takes effect: `dispatching` is on disk before the driver
//! gets the command. A line holds the operation's ID, its ticket, the state
//! and a time, never page contents, selectors, text, credentials or
//! screenshots. It replaces the single latest-action record (`last.json`).
//!
//! On restart an operation in `dispatching` with no outcome becomes `unknown`,
//! and one that stopped before `dispatching` becomes `refused`: nothing is
//! ever dispatched twice.
use anyhow::{Context, Result, bail};
use serde_json::{Value as V, json};
use std::collections::VecDeque;
use std::fs;
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub const FILE: &str = "operations.jsonl";
/// The record this log replaces; read once to carry its receipt over.
const LEGACY: &str = "last.json";
/// Lines kept when the log is compacted, and the length that triggers it.
const KEEP: usize = 512;
const LIMIT: usize = 4096;

/// States after which nothing more happens to an operation in Relay.
pub fn finished(state: &str) -> bool {
    matches!(state, "done" | "unknown" | "refused")
}

/// The receipt the status reports under its older names, so clients that read
/// `last.state` keep working: `dispatching` is `pending`, `done` is `completed`.
pub fn legacy(state: &str) -> &str {
    match state {
        "dispatching" => "pending",
        "done" => "completed",
        // Before `dispatching`, whatever is being decided about it.
        "described" | "decided" | "awaiting" | "ready" => "admitted",
        other => other,
    }
}

pub struct Log {
    path: PathBuf,
    file: fs::File,
    // The latest line of every operation still in the file, oldest first.
    latest: VecDeque<V>,
    lines: usize,
}

fn now() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

fn sync_dir(dir: &Path) -> Result<()> {
    fs::File::open(dir)?.sync_all()?;
    Ok(())
}

/// The states of latch docs/SEAM.md's Action lifecycle that Relay records.
const STATES: [&str; 10] = [
    "admitted",
    "described",
    "decided",
    "awaiting",
    "ready",
    "reserved",
    "dispatching",
    "done",
    "unknown",
    "refused",
];

/// Every line of the log, and the length of its complete lines. A final line
/// without its newline was never synced, so it is not part of the log; any
/// other unreadable line, or an unknown state, fails, so a damaged log is
/// never silently trusted.
fn read(path: &Path) -> Result<(Vec<V>, u64)> {
    let raw = match fs::read(path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok((vec![], 0)),
        Err(e) => return Err(e.into()),
    };
    let whole = raw.iter().rposition(|&b| b == b'\n').map_or(0, |i| i + 1);
    let parts: Vec<&[u8]> = raw[..whole]
        .split(|&b| b == b'\n')
        .filter(|l| !l.is_empty())
        .collect();
    let mut out = vec![];
    for (i, line) in parts.iter().enumerate() {
        match serde_json::from_slice::<V>(line) {
            Ok(v)
                if v["operation_id"].is_string()
                    && v["state"].as_str().is_some_and(|s| STATES.contains(&s)) =>
            {
                out.push(v)
            }
            _ => bail!(
                "The operation log {} is damaged at line {}",
                path.display(),
                i + 1
            ),
        }
    }
    Ok((out, whole as u64))
}

/// The latest line of each operation, oldest operation first.
fn fold(lines: Vec<V>) -> VecDeque<V> {
    let mut latest: VecDeque<V> = VecDeque::new();
    for line in lines {
        if let Some(i) = latest
            .iter()
            .position(|v| v["operation_id"] == line["operation_id"])
        {
            latest.remove(i);
        }
        latest.push_back(line);
    }
    latest
}

impl Log {
    /// Opens the session's log, finishing what a crash left open. When an
    /// operation was cut off in `dispatching` (or `reserved`), `review` runs
    /// and must make the need for a person's review durable before the
    /// outcome is written; the result says whether it ran.
    pub fn open(dir: &Path, review: impl FnOnce() -> Result<()>) -> Result<(Self, bool)> {
        let path = dir.join(FILE);
        let (lines, whole) = read(&path)?;
        let latest = fold(lines);
        // Carry over the record this log replaces. It exists only if an older
        // version ran since this log was last written, so it goes last and
        // is the newest. Its ID comes from its ticket, so a crash before the
        // old file is removed never imports it twice.
        let legacy = dir.join(LEGACY);
        let mut imported = None;
        if legacy.exists() {
            let last: V = serde_json::from_slice(&fs::read(&legacy)?)?;
            let state = match &last["state"] {
                // Only `next`: no action was ever recorded.
                V::Null => None,
                V::String(s) => Some(match s.as_str() {
                    "pending" => "dispatching",
                    "completed" => "done",
                    "unknown" => "unknown",
                    "refused" => "refused",
                    _ => bail!("Damaged {LEGACY}: unknown state"),
                }),
                _ => bail!("Damaged {LEGACY}: unknown state"),
            };
            if let Some(state) = state {
                let ticket = last["ticket"]
                    .as_str()
                    .context("Damaged last.json: no ticket")?;
                let id = format!("legacy-{ticket}");
                if !latest.iter().any(|v| v["operation_id"] == id.as_str()) {
                    imported = Some(json!({"operation_id":id,"ticket":ticket,
                        "state":state,"time":now()}));
                }
            }
        }
        let mut cut = false;
        let mut carried = vec![];
        let mut finish = |v: &V, carried: &mut Vec<V>| {
            let state = v["state"].as_str().unwrap_or("");
            if finished(state) {
                return;
            }
            let outcome = if matches!(state, "dispatching" | "reserved") {
                "unknown"
            } else {
                "refused"
            };
            cut |= outcome == "unknown";
            carried.push(
                json!({"operation_id":v["operation_id"],"ticket":v["ticket"],
                "state":outcome,"time":now()}),
            );
        };
        for v in &latest {
            finish(v, &mut carried);
        }
        if let Some(v) = imported {
            carried.push(v.clone());
            finish(&v, &mut carried);
        }
        if cut {
            review()?;
        }
        let file = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .mode(0o600)
            .open(&path)?;
        // A final line a crash cut short is removed before anything follows it.
        if file.metadata()?.len() > whole {
            file.set_len(whole)?;
            file.sync_all()?;
        }
        // The log's name must survive a crash before anything relies on it,
        // even if an earlier start died between creating and syncing it.
        file.sync_all()?;
        sync_dir(dir)?;
        let lines = read(&path)?.0.len();
        let mut log = Self {
            path,
            file,
            latest: VecDeque::new(),
            lines,
        };
        log.latest = latest;
        log.write(&carried)?;
        if legacy.exists() {
            fs::remove_file(&legacy)?;
            sync_dir(dir)?;
        }
        Ok((log, cut))
    }

    /// Appends lines and syncs them before returning.
    fn write(&mut self, lines: &[V]) -> Result<()> {
        if lines.is_empty() {
            return Ok(());
        }
        let mut bytes = vec![];
        for line in lines {
            bytes.extend(line.to_string().as_bytes());
            bytes.push(b'\n');
        }
        self.file.write_all(&bytes)?;
        self.file.sync_data()?;
        for line in lines {
            if let Some(i) = self
                .latest
                .iter()
                .position(|v| v["operation_id"] == line["operation_id"])
            {
                self.latest.remove(i);
            }
            self.latest.push_back(line.clone());
        }
        self.lines += lines.len();
        if self.lines > LIMIT {
            self.compact()?;
        }
        Ok(())
    }

    /// Records each state in order, for one operation.
    pub fn record(&mut self, operation_id: &str, ticket: &V, states: &[&str]) -> Result<()> {
        let lines: Vec<V> = states
            .iter()
            .map(|state| {
                json!({"operation_id":operation_id,"ticket":ticket,"state":state,"time":now()})
            })
            .collect();
        self.write(&lines)
    }

    /// The latest operation's line, if any.
    pub fn last(&self) -> Option<&V> {
        self.latest.back()
    }

    /// Keeps the latest line of the newest operations: a new file, synced, then
    /// renamed over the old one.
    fn compact(&mut self) -> Result<()> {
        while self.latest.len() > KEEP {
            self.latest.pop_front();
        }
        let dir = self.path.parent().context("Log without a directory")?;
        let tmp = dir.join(format!(".{FILE}.{}.tmp", uuid::Uuid::new_v4()));
        let written = (|| -> Result<fs::File> {
            let mut f = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&tmp)?;
            for line in &self.latest {
                f.write_all(line.to_string().as_bytes())?;
                f.write_all(b"\n")?;
            }
            f.sync_all()?;
            fs::rename(&tmp, &self.path)?;
            sync_dir(dir)?;
            Ok(fs::OpenOptions::new().append(true).open(&self.path)?)
        })();
        match written {
            Ok(file) => {
                self.file = file;
                self.lines = self.latest.len();
                Ok(())
            }
            Err(e) => {
                let _ = fs::remove_file(&tmp);
                Err(e)
            }
        }
    }
}

/// The receipt a session in `dir` would report, read from disk: the latest
/// operation's ticket and state under the older names. For tests and the P4
/// adapter, which compare memory with disk.
#[cfg(any(test, fuzzing))]
pub fn receipt(dir: &Path) -> Result<V> {
    Ok(match fold(read(&dir.join(FILE))?.0).back() {
        Some(v) => json!({"ticket":v["ticket"],"state":legacy(v["state"].as_str().unwrap_or("")),
            "operation_id":v["operation_id"]}),
        None => V::Null,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn temp() -> PathBuf {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&dir).unwrap();
        dir
    }
    fn open(dir: &Path) -> Result<(Log, bool)> {
        Log::open(dir, || Ok(()))
    }

    #[test]
    fn a_restart_turns_dispatching_into_unknown_and_earlier_stages_into_refused() -> Result<()> {
        let dir = temp();
        let (mut log, cut) = open(&dir)?;
        assert!(!cut);
        log.record("a", &json!("t1"), &["admitted", "dispatching", "done"])?;
        log.record("b", &json!("t2"), &["admitted"])?;
        log.record("c", &json!("t3"), &["admitted", "dispatching"])?;
        drop(log);
        // The review is made durable before the outcome is written.
        let (log, cut) = Log::open(&dir, || {
            let (lines, _) = read(&dir.join(FILE))?;
            assert!(lines.iter().all(|v| v["state"] != "unknown"));
            fs::write(dir.join("reviewed"), [])?;
            Ok(())
        })?;
        assert!(cut && dir.join("reviewed").exists());
        let states: Vec<_> = log
            .latest
            .iter()
            .map(|v| {
                (
                    v["operation_id"].as_str().unwrap(),
                    v["state"].as_str().unwrap(),
                )
            })
            .collect();
        assert_eq!(states, [("a", "done"), ("b", "refused"), ("c", "unknown")]);
        assert_eq!(receipt(&dir)?["state"], "unknown");
        // A second restart finds nothing left to finish.
        drop(log);
        assert!(!open(&dir)?.1);
        fs::remove_dir_all(dir)?;
        Ok(())
    }

    #[test]
    fn a_review_that_fails_leaves_the_operation_to_finish_next_time() -> Result<()> {
        let dir = temp();
        let (mut log, _) = open(&dir)?;
        log.record("a", &json!("t1"), &["admitted", "dispatching"])?;
        drop(log);
        assert!(Log::open(&dir, || anyhow::bail!("disk full")).is_err());
        assert!(open(&dir)?.1, "still cut off, so still reviewed");
        fs::remove_dir_all(dir)?;
        Ok(())
    }

    #[test]
    fn a_torn_last_line_is_removed_and_a_damaged_log_refuses() -> Result<()> {
        let dir = temp();
        let (mut log, _) = open(&dir)?;
        log.record("a", &json!("t1"), &["admitted", "dispatching"])?;
        drop(log);
        for torn in [
            &br#"{"operation_id":"a","sta"#[..],
            br#"{"operation_id":"a","state":"done"}"#,
        ] {
            let mut f = fs::OpenOptions::new().append(true).open(dir.join(FILE))?;
            f.write_all(torn)?;
            drop(f);
            let (mut log, _) = open(&dir)?;
            log.record("b", &json!("t2"), &["admitted"])?;
            drop(log);
            // Every later restart still reads the log.
            open(&dir)?;
            open(&dir)?;
        }
        assert_eq!(receipt(&dir)?["state"], "refused");
        for damaged in [
            "not json\n{}\n",
            "{\"operation_id\":\"a\",\"state\":\"dispatChing\"}\n",
        ] {
            fs::write(dir.join(FILE), damaged)?;
            assert!(open(&dir).is_err(), "{damaged}");
        }
        fs::remove_dir_all(dir)?;
        Ok(())
    }

    #[test]
    fn the_old_record_is_carried_over_even_after_a_rollback() -> Result<()> {
        let dir = temp();
        fs::write(dir.join(LEGACY), r#"{"ticket":"t0","state":"completed"}"#)?;
        let (mut log, cut) = open(&dir)?;
        assert!(!cut && !dir.join(LEGACY).exists());
        assert_eq!(
            receipt(&dir)?,
            json!({"ticket":"t0","state":"completed","operation_id":log.last().unwrap()["operation_id"]})
        );
        log.record("a", &json!("t1"), &["admitted", "dispatching", "done"])?;
        // Left admitted, then an older version ran and crashed mid-action:
        // its record is newest, after this log's own unfinished operation.
        log.record("b", &json!("t2"), &["admitted"])?;
        drop(log);
        fs::write(dir.join(LEGACY), r#"{"ticket":"t9","state":"pending"}"#)?;
        let (log, cut) = open(&dir)?;
        assert!(cut);
        assert_eq!(log.last().unwrap()["ticket"], "t9");
        assert_eq!(receipt(&dir)?["state"], "unknown");
        let b = fold(read(&dir.join(FILE))?.0);
        assert!(
            b.iter()
                .any(|v| v["operation_id"] == "b" && v["state"] == "refused")
        );
        drop(log);
        // A crash before the old file was removed imports it only once.
        fs::write(dir.join(LEGACY), r#"{"ticket":"t9","state":"pending"}"#)?;
        let before = read(&dir.join(FILE))?.0.len();
        let (_, cut) = open(&dir)?;
        assert!(!cut && !dir.join(LEGACY).exists());
        assert_eq!(read(&dir.join(FILE))?.0.len(), before);
        // A record in no state it ever wrote refuses to start, and stays.
        fs::write(dir.join(LEGACY), r#"{"ticket":"t8","state":"pendIng"}"#)?;
        assert!(open(&dir).is_err());
        assert!(dir.join(LEGACY).exists());
        // One with only `next` recorded nothing.
        fs::write(dir.join(LEGACY), r#"{"next":"t7"}"#)?;
        open(&dir)?;
        assert_eq!(receipt(&dir)?["ticket"], "t9");
        fs::remove_dir_all(dir)?;
        Ok(())
    }

    #[test]
    fn the_log_stays_bounded_and_keeps_the_latest() -> Result<()> {
        let dir = temp();
        let (mut log, _) = open(&dir)?;
        for i in 0..(LIMIT / 3 + 10) {
            log.record(
                &format!("op{i}"),
                &json!(i),
                &["admitted", "dispatching", "done"],
            )?;
        }
        let lines = read(&dir.join(FILE))?.0.len();
        assert!(lines <= LIMIT, "{lines} lines");
        let last = LIMIT / 3 + 9;
        assert_eq!(receipt(&dir)?["ticket"], json!(last));
        assert_eq!(receipt(&dir)?["operation_id"], json!(format!("op{last}")));
        let leftovers = fs::read_dir(&dir)?.count();
        assert_eq!(leftovers, 1, "no temporary files");
        fs::remove_dir_all(dir)?;
        Ok(())
    }
}
