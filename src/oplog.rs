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
//!
//! Where latch decides, a line also holds what the operation's receipt to
//! latch needs, under `receipt`: latch's key ID, the epoch, once it finished a
//! sequence number, and `acked` once latch has it. Built-in sessions write none.
//! The use of an agent's passkey (src/passkey.rs) is an operation too, with no
//! ticket. Its `receipt` also names the passkey, the site and the approval,
//! wherever it was decided.
//!
//! A page read without the browser (src/reader.rs) is one too, with no ticket.
//! `read` names the agent, the site and what read it.
//!
//! `caller` holds the tag its caller sent, if any (SEAM C6), to match an
//! operation with the caller's own records. Nothing is decided by it.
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
/// Finished operations kept when the log is compacted, page reads counted
/// apart from the rest, and the length that triggers it.
const KEEP: usize = 512;
const LIMIT: usize = 4096;
/// Receipts latch has not acked are kept beyond `KEEP`, up to this many.
const UNACKED: usize = 2048;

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
        place(&mut latest, line);
    }
    latest
}

/// Puts an operation's new line last. An ack is no news of the operation, so
/// it stays where it was and `last` stays the operation done last.
fn place(latest: &mut VecDeque<V>, line: V) {
    let was = latest
        .iter()
        .position(|v| v["operation_id"] == line["operation_id"]);
    match was {
        Some(i) if line["receipt"]["acked"] == true => latest[i] = line,
        Some(i) => {
            latest.remove(i);
            latest.push_back(line);
        }
        None => latest.push_back(line),
    }
}

/// The next receipt's sequence number.
fn next_seq<'a>(lines: impl Iterator<Item = &'a V>) -> u64 {
    let seqs = lines.filter_map(|v| v["receipt"]["seq"].as_u64());
    seqs.max().unwrap_or(0) + 1
}

/// A finished operation's receipt as latch takes it (SEAM Action lifecycle),
/// if it was latch's to hear of.
fn sealed(line: &V, latch: &str) -> Option<V> {
    let r = &line["receipt"];
    if r["latch"] != latch || r["seq"].is_null() {
        return None;
    }
    let mut outcome = json!({"type": line["state"]});
    if line["state"] == "refused" {
        outcome["reason"] = r["reason"].clone();
    }
    let mut receipt = json!({"operation_id":line["operation_id"],"epoch":r["epoch"],
        "seq":r["seq"],"outcome":outcome,"at_ms":line["time"]});
    if r["approval_id"].is_string() {
        receipt["approval_id"] = r["approval_id"].clone();
    }
    if line["caller"].is_object() {
        receipt["caller"] = line["caller"].clone();
    }
    Some(receipt)
}

/// What logs say of the operations latch asks about, each named once.
#[derive(Default)]
pub struct Found {
    pub receipts: Vec<V>,
    pub pending: Vec<V>,
}
impl Found {
    fn look<'a>(&mut self, lines: impl Iterator<Item = &'a V>, ids: &mut Vec<V>, latch: &str) {
        for line in lines {
            let Some(i) = ids.iter().position(|id| *id == line["operation_id"]) else {
                continue;
            };
            if !finished(line["state"].as_str().unwrap_or("")) {
                self.pending.push(ids.swap_remove(i));
            } else if let Some(receipt) = sealed(line, latch) {
                self.receipts.push(receipt);
                ids.swap_remove(i);
            }
        }
    }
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
            let mut line = json!({"operation_id":v["operation_id"],"ticket":v["ticket"],
                "state":outcome,"time":now()});
            if v["caller"].is_object() {
                line["caller"] = v["caller"].clone();
            }
            if v["read"].is_object() {
                line["read"] = v["read"].clone();
            }
            if v["receipt"].is_object() {
                line["receipt"] = v["receipt"].clone();
                line["receipt"]["seq"] = json!(next_seq(latest.iter().chain(carried.iter())));
                if outcome == "refused" {
                    line["receipt"]["reason"] = json!("epoch_changed");
                }
            }
            carried.push(line);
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
            place(&mut self.latest, line.clone());
        }
        self.lines += lines.len();
        if self.lines > LIMIT {
            self.compact()?;
        }
        Ok(())
    }

    /// Records each state in order, for one operation. `add` is what its
    /// receipt to latch needs besides what the log already holds, and who
    /// asked for it, as `caller`.
    pub fn record(
        &mut self,
        operation_id: &str,
        ticket: &V,
        states: &[&str],
        add: &[(&str, V)],
    ) -> Result<()> {
        let mut was = self.latest.iter().rev();
        let was = was.find(|v| v["operation_id"] == operation_id);
        let mut receipt = was.map_or(V::Null, |v| v["receipt"].clone());
        let mut caller = was.map_or(V::Null, |v| v["caller"].clone());
        let mut read = V::Null;
        for (key, value) in add {
            if *key == "caller" {
                caller = value.clone();
            } else if *key == "read" {
                read = value.clone();
            } else {
                receipt[*key] = value.clone();
            }
        }
        let lines: Vec<V> = states
            .iter()
            .map(|state| {
                let mut line = json!({"operation_id":operation_id,"ticket":ticket,
                    "state":state,"time":now()});
                if caller.is_object() {
                    line["caller"] = caller.clone();
                }
                if read.is_object() {
                    line["read"] = read.clone();
                }
                if receipt.is_object() {
                    line["receipt"] = receipt.clone();
                    if finished(state) {
                        line["receipt"]["seq"] = json!(next_seq(self.latest.iter()));
                    }
                }
                line
            })
            .collect();
        self.write(&lines)
    }

    /// The receipts this latch has yet to ack, oldest first.
    pub fn unacked(&self, latch: &str) -> Vec<V> {
        let waiting = self.latest.iter().filter(|v| v["receipt"]["acked"] != true);
        waiting.filter_map(|v| sealed(v, latch)).collect()
    }

    /// latch has this receipt. Whether it was one still being sent.
    pub fn acked(&mut self, operation_id: &V, seq: &V, latch: &str) -> Result<bool> {
        let Some(line) = self.latest.iter().find(|v| {
            v["operation_id"] == *operation_id
                && v["receipt"]["seq"] == *seq
                && v["receipt"]["acked"] != true
                && sealed(v, latch).is_some()
        }) else {
            return Ok(false);
        };
        let mut line = line.clone();
        line["receipt"]["acked"] = json!(true);
        self.write(&[line])?;
        Ok(true)
    }

    /// What this account's logs say of these operations. Those in none can
    /// never be dispatched, which takes every log to know: one that cannot be
    /// read is an error.
    pub fn find(&self, ids: &[V], latch: &str) -> Result<(Found, Vec<V>)> {
        let mut found = Found::default();
        let mut ids = ids.to_vec();
        found.look(self.latest.iter(), &mut ids, latch);
        let own = self.path.parent().context("Log without a directory")?;
        let account = own.parent().context("No account directory")?;
        for entry in fs::read_dir(account)? {
            if ids.is_empty() {
                break;
            }
            let dir = entry?.path();
            if dir != own && dir.is_dir() {
                let lines = fold(read(&dir.join(FILE))?.0);
                found.look(lines.iter(), &mut ids, latch);
            }
        }
        Ok((found, ids))
    }

    /// The latest action's line, if any. A passkey's use has no ticket.
    pub fn last(&self) -> Option<&V> {
        self.latest.iter().rev().find(|v| !v["ticket"].is_null())
    }

    /// Whether this operation may have had an effect.
    #[cfg(not(fuzzing))]
    pub fn dispatched(&self, operation_id: &str) -> bool {
        let mut lines = self.latest.iter();
        lines.any(|v| v["operation_id"] == operation_id && v["state"] == "dispatching")
    }

    /// Keeps the latest line of the newest operations: a new file, synced, then
    /// renamed over the old one.
    fn compact(&mut self) -> Result<()> {
        // Page reads are counted apart, so they never push out anything else.
        let (mut others, mut reads, mut unacked) = (0, 0, 0);
        let latest = std::mem::take(&mut self.latest);
        // Newest first, so of too many receipts the oldest go.
        let mut kept: VecDeque<V> = VecDeque::new();
        for v in latest.into_iter().rev() {
            let count = if v["read"].is_object() {
                &mut reads
            } else {
                &mut others
            };
            *count += 1;
            let old = *count > KEEP;
            // A restart has yet to finish it, and may need a person to look.
            let open = !finished(v["state"].as_str().unwrap_or(""));
            let owed = !v["receipt"]["seq"].is_null() && v["receipt"]["acked"] != true;
            unacked += usize::from(old && owed);
            if !old || open || (owed && unacked <= UNACKED) {
                kept.push_front(v);
            }
        }
        self.latest = kept;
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
    let lines = fold(read(&dir.join(FILE))?.0);
    Ok(match lines.iter().rfind(|v| !v["ticket"].is_null()) {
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
    fn page_reads_never_push_out_actions_or_what_is_unfinished() -> Result<()> {
        let dir = temp();
        let (mut log, _) = open(&dir)?;
        let act = |log: &mut Log, i: usize| {
            let all = ["admitted", "dispatching", "done"];
            log.record(&format!("a{i}"), &json!(format!("t{i}")), &all, &[])
        };
        log.record("passkey", &V::Null, &["admitted", "dispatching"], &[])?;
        for i in 0..300 {
            act(&mut log, i)?;
        }
        let read = [("read", json!({"site":"https://a.test"}))];
        for i in 0..5000 {
            log.record(&format!("r{i}"), &V::Null, &["admitted"], &read)?;
            log.record(&format!("r{i}"), &V::Null, &["done"], &read)?;
        }
        log.compact()?;
        let count = |log: &Log, by: fn(&V) -> bool| log.latest.iter().filter(|v| by(v)).count();
        assert_eq!(count(&log, |v| v["read"].is_object()), KEEP);
        assert_eq!(count(&log, |v| !v["ticket"].is_null()), 300);
        // More than are kept, all after the passkey's use.
        for i in 300..KEEP + 400 {
            act(&mut log, i)?;
        }
        log.compact()?;
        // Cut off by a crash: refused, and by itself no reason for a review.
        log.record("cut", &V::Null, &["admitted"], &read)?;
        drop(log);
        // The passkey's use is what a person has to look at.
        let (log, cut) = open(&dir)?;
        assert!(cut);
        assert_eq!(count(&log, |v| !v["ticket"].is_null()), KEEP);
        assert_eq!(
            log.last().unwrap()["operation_id"],
            format!("a{}", KEEP + 399)
        );
        let state = |id: &str| {
            let mut lines = log.latest.iter();
            lines.find(|v| v["operation_id"] == id).unwrap()["state"].clone()
        };
        assert_eq!(
            (state("passkey"), state("cut")),
            (json!("unknown"), json!("refused"))
        );
        fs::remove_dir_all(dir)?;
        Ok(())
    }

    #[test]
    fn a_page_read_cut_off_needs_no_review() -> Result<()> {
        let dir = temp();
        let read = [("read", json!({"site":"https://a.test"}))];
        open(&dir)?.0.record("r", &V::Null, &["admitted"], &read)?;
        let (log, cut) = open(&dir)?;
        assert!(!cut);
        assert_eq!(log.latest[0]["read"]["site"], "https://a.test");
        fs::remove_dir_all(dir)?;
        Ok(())
    }

    #[test]
    fn a_restart_turns_dispatching_into_unknown_and_earlier_stages_into_refused() -> Result<()> {
        let dir = temp();
        let (mut log, cut) = open(&dir)?;
        assert!(!cut);
        log.record("a", &json!("t1"), &["admitted", "dispatching", "done"], &[])?;
        log.record("b", &json!("t2"), &["admitted"], &[])?;
        log.record("c", &json!("t3"), &["admitted", "dispatching"], &[])?;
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
        log.record("a", &json!("t1"), &["admitted", "dispatching"], &[])?;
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
        log.record("a", &json!("t1"), &["admitted", "dispatching"], &[])?;
        drop(log);
        for torn in [
            &br#"{"operation_id":"a","sta"#[..],
            br#"{"operation_id":"a","state":"done"}"#,
        ] {
            let mut f = fs::OpenOptions::new().append(true).open(dir.join(FILE))?;
            f.write_all(torn)?;
            drop(f);
            let (mut log, _) = open(&dir)?;
            log.record("b", &json!("t2"), &["admitted"], &[])?;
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
        log.record("a", &json!("t1"), &["admitted", "dispatching", "done"], &[])?;
        // Left admitted, then an older version ran and crashed mid-action:
        // its record is newest, after this log's own unfinished operation.
        log.record("b", &json!("t2"), &["admitted"], &[])?;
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
    fn receipts_wait_for_an_ack_through_restarts_and_compaction() -> Result<()> {
        let dir = temp().join("work");
        fs::create_dir(&dir)?;
        let latch = |epoch: u64| [("latch", json!("k")), ("epoch", json!(epoch))];
        let (mut log, _) = open(&dir)?;
        log.record("built-in", &json!("t"), &["admitted", "refused"], &[])?;
        log.record("a", &json!("t1"), &["admitted"], &latch(4))?;
        assert_eq!(log.unacked("k").len(), 0, "not finished");
        let approval = [("approval_id", json!("ap"))];
        log.record("a", &json!("t1"), &["dispatching"], &approval)?;
        log.record("a", &json!("t1"), &["done"], &[])?;
        let a = log.unacked("k").remove(0);
        assert_eq!((&a["epoch"], &a["seq"]), (&json!(4), &json!(1)));
        assert_eq!(a["outcome"], json!({"type":"done"}));
        assert_eq!(a["approval_id"], "ap");
        assert_eq!(log.unacked("other").len(), 0, "another latch's business");
        // Cut off by a crash: one was on its way to the page, one was not.
        let tag = json!({"org.job-harness/acp-session":"acp:session-41"});
        let mut tagged = latch(5).to_vec();
        tagged.push(("caller", tag.clone()));
        log.record("b", &json!("t2"), &["admitted", "dispatching"], &tagged)?;
        log.record("c", &json!("t3"), &["admitted"], &latch(5))?;
        drop(log);
        let (mut log, _) = open(&dir)?;
        let owed = log.unacked("k");
        assert_eq!(owed[0], a, "the same receipt");
        let callers: Vec<_> = owed.iter().map(|r| r.get("caller")).collect();
        assert_eq!(callers, [None, Some(&tag), None], "kept through a crash");
        let said: Vec<_> = owed.iter().map(|r| (&r["seq"], &r["outcome"])).collect();
        assert_eq!(said[1], (&json!(2), &json!({"type":"unknown"})));
        let refused = json!({"type":"refused","reason":"epoch_changed"});
        assert_eq!(said[2], (&json!(3), &refused));
        // An ack is for one receipt, once, and moves nothing.
        assert!(!log.acked(&json!("a"), &json!(2), "k")?);
        assert!(!log.acked(&json!("a"), &json!(1), "other")?);
        assert!(log.acked(&json!("a"), &json!(1), "k")?);
        assert!(!log.acked(&json!("a"), &json!(1), "k")?);
        assert_eq!(receipt(&dir)?["operation_id"], "c");
        for i in 0..LIMIT {
            log.record(
                &format!("op{i}"),
                &json!("t"),
                &["admitted", "refused"],
                &[],
            )?;
        }
        drop(log);
        let (log, _) = open(&dir)?;
        assert_eq!(log.unacked("k"), owed[1..], "compacted");
        assert!(log.latest.len() < LIMIT);

        // What latch asks about: here, in a session beside this one, or gone.
        let beside = dir.with_file_name("beside");
        fs::create_dir(&beside)?;
        let (mut other, _) = open(&beside)?;
        other.record("d", &json!("t"), &["admitted", "dispatching"], &latch(1))?;
        let asked = ["b", "d", "nowhere"].map(|id| json!(id));
        let (found, missing) = log.find(&asked, "k")?;
        assert_eq!(found.receipts, owed[1..2]);
        assert_eq!(
            (found.pending, missing),
            (vec![json!("d")], vec![json!("nowhere")])
        );
        fs::write(beside.join(FILE), "damaged\n")?;
        assert!(log.find(&asked, "k").is_err(), "it may have been in there");
        fs::remove_dir_all(dir.parent().context("parent")?)?;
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
                &[],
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
