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

/// Every line of the log. A final line cut short by a crash is dropped; any
/// other unreadable line fails, so a damaged log is never silently trusted.
fn read(path: &Path) -> Result<Vec<V>> {
    let raw = match fs::read(path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(e) => return Err(e.into()),
    };
    let complete = raw.ends_with(b"\n");
    let parts: Vec<&[u8]> = raw
        .split(|&b| b == b'\n')
        .filter(|l| !l.is_empty())
        .collect();
    let mut out = vec![];
    for (i, line) in parts.iter().enumerate() {
        match serde_json::from_slice::<V>(line) {
            Ok(v) if v["operation_id"].is_string() && v["state"].is_string() => out.push(v),
            _ if i + 1 == parts.len() && !complete => {}
            _ => bail!(
                "The operation log {} is damaged at line {}",
                path.display(),
                i + 1
            ),
        }
    }
    Ok(out)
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
    /// Opens the session's log, finishing what a crash left open. Returns the
    /// log and whether an operation was cut off in `dispatching`.
    pub fn open(dir: &Path) -> Result<(Self, bool)> {
        let path = dir.join(FILE);
        let latest = fold(read(&path)?);
        // Carry over the receipt of the record this log replaces.
        let legacy = dir.join(LEGACY);
        let mut carried = vec![];
        if latest.is_empty() && legacy.exists() {
            let last: V = serde_json::from_slice(&fs::read(&legacy)?)?;
            let state = match last["state"].as_str() {
                Some("pending") => Some("dispatching"),
                Some("completed") => Some("done"),
                Some(s @ ("unknown" | "refused")) => Some(s),
                _ => None,
            };
            if let Some(state) = state {
                carried.push(json!({"operation_id":uuid::Uuid::new_v4().to_string(),
                    "ticket":last["ticket"],"state":state,"time":now()}));
            }
        }
        let mut cut = false;
        for v in latest
            .iter()
            .chain(carried.iter())
            .cloned()
            .collect::<Vec<_>>()
        {
            let state = v["state"].as_str().unwrap_or("");
            if !finished(state) {
                let outcome = if state == "dispatching" {
                    "unknown"
                } else {
                    "refused"
                };
                cut |= state == "dispatching";
                carried.push(
                    json!({"operation_id":v["operation_id"],"ticket":v["ticket"],
                    "state":outcome,"time":now()}),
                );
            }
        }
        let file = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .mode(0o600)
            .open(&path)?;
        let lines = read(&path)?.len();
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
    Ok(match fold(read(&dir.join(FILE))?).back() {
        Some(v) => json!({"ticket":v["ticket"],"state":legacy(v["state"].as_str().unwrap_or(""))}),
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

    #[test]
    fn a_restart_turns_dispatching_into_unknown_and_earlier_stages_into_refused() -> Result<()> {
        let dir = temp();
        let (mut log, cut) = Log::open(&dir)?;
        assert!(!cut);
        log.record("a", &json!("t1"), &["admitted", "dispatching", "done"])?;
        log.record("b", &json!("t2"), &["admitted"])?;
        log.record("c", &json!("t3"), &["admitted", "dispatching"])?;
        drop(log);
        let (log, cut) = Log::open(&dir)?;
        assert!(cut);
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
        assert_eq!(receipt(&dir)?, json!({"ticket":"t3","state":"unknown"}));
        // A second restart finds nothing left to finish.
        drop(log);
        assert!(!Log::open(&dir)?.1);
        fs::remove_dir_all(dir)?;
        Ok(())
    }

    #[test]
    fn a_torn_last_line_is_dropped_and_a_damaged_log_refuses() -> Result<()> {
        let dir = temp();
        let (mut log, _) = Log::open(&dir)?;
        log.record("a", &json!("t1"), &["admitted", "dispatching"])?;
        drop(log);
        let mut f = fs::OpenOptions::new().append(true).open(dir.join(FILE))?;
        f.write_all(br#"{"operation_id":"a","sta"#)?;
        drop(f);
        let (_, cut) = Log::open(&dir)?;
        assert!(cut, "the torn outcome is not an outcome");
        fs::write(dir.join(FILE), "not json\n{}\n")?;
        assert!(Log::open(&dir).is_err());
        fs::remove_dir_all(dir)?;
        Ok(())
    }

    #[test]
    fn the_old_record_is_carried_over_once() -> Result<()> {
        let dir = temp();
        fs::write(dir.join(LEGACY), r#"{"ticket":"t0","state":"pending"}"#)?;
        let (log, cut) = Log::open(&dir)?;
        assert!(cut);
        assert_eq!(log.last().unwrap()["state"], "unknown");
        assert!(!dir.join(LEGACY).exists());
        assert_eq!(receipt(&dir)?, json!({"ticket":"t0","state":"unknown"}));
        fs::remove_dir_all(dir)?;
        Ok(())
    }

    #[test]
    fn the_log_stays_bounded_and_keeps_the_latest() -> Result<()> {
        let dir = temp();
        let (mut log, _) = Log::open(&dir)?;
        for i in 0..(LIMIT / 3 + 10) {
            log.record(
                &format!("op{i}"),
                &json!(i),
                &["admitted", "dispatching", "done"],
            )?;
        }
        let lines = read(&dir.join(FILE))?.len();
        assert!(lines <= LIMIT, "{lines} lines");
        let last = LIMIT / 3 + 9;
        assert_eq!(receipt(&dir)?, json!({"ticket":last,"state":"completed"}));
        let leftovers = fs::read_dir(&dir)?.count();
        assert_eq!(leftovers, 1, "no temporary files");
        fs::remove_dir_all(dir)?;
        Ok(())
    }
}
