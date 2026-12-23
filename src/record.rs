//! What the built-in policy (`src/policy.rs`) would have decided for each
//! agent action, and each request a page makes by itself, counted and never enforced. `browser-relay policy` reports
//! it, so a person can see what enforcement would stop before switching it on.
//!
//! The actor only offers a record to a bounded queue. A thread of its own
//! judges, counts and writes, so a slow or failing disk never delays, changes
//! or refuses an action. A record that finds the queue full is counted as
//! dropped, and a recorder that did not close is counted too, so a gap never
//! reads as "nothing would have stopped".
//!
//! `policy-seen.json` in the session directory holds counts by day, agent,
//! class, reason and verdict, for 30 days. No URL, site, selector, name or
//! page text is written: sites are only told apart in memory.
use crate::policy::{self, Facts, Level, Rule};
use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::Value as V;
use std::{
    collections::{BTreeMap, HashSet},
    fs,
    io::{ErrorKind, Write},
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
        mpsc::{Receiver, RecvTimeoutError, SyncSender, sync_channel},
    },
    thread::JoinHandle,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

pub const FILE: &str = "policy-seen.json";
const DAY_MS: u64 = 24 * 60 * 60 * 1000;
const DAYS: u64 = 30;
/// Agents counted in one day; names come from grants, so few are expected.
const AGENTS: usize = 64;
/// Kinds of record kept per agent and day.
const KINDS: usize = 256;
/// Questions told apart in memory, per service start.
const QUESTIONS: usize = 10_000;
const QUEUE: usize = 256;
/// The classes `default` asks about; approving one leaves a standing grant.
const CLASSES: [&str; 4] = ["navigate", "input", "submit", "login"];
/// How long counts wait before they are written, and so what a crash loses.
const WRITE: Duration = Duration::from_secs(5);

/// Who a page's request is counted under when no agent holds the page. The
/// parentheses keep it apart from any agent's name.
const NOBODY: &str = "(nobody)";

/// One action about to be dispatched, or requests of one kind that a page
/// made by itself, as the driver classified them.
pub struct Action {
    pub agent: String,
    pub class: String,
    pub why: String,
    pub password: bool,
    pub site: String,
    pub page: bool,
    pub count: u64,
}
impl Action {
    pub fn new(agent: &str, said: &V) -> Self {
        // The words the driver may use are fixed; anything else is not kept.
        let word = |k: &str| {
            let s = said[k].as_str().unwrap_or("");
            let ok = s.len() <= 32 && s.bytes().all(|b| b.is_ascii_lowercase() || b == b'_');
            if ok { s.to_owned() } else { "other".into() }
        };
        Self {
            agent: agent.into(),
            class: word("class"),
            why: word("why"),
            password: said["password"] == true,
            site: said["site"].as_str().unwrap_or("").into(),
            page: false,
            count: 1,
        }
    }
    /// `agent` is the one holding the page, if any does.
    pub fn page(agent: Option<&str>, said: &V) -> Self {
        Self {
            page: true,
            count: said["count"].as_u64().unwrap_or(1),
            ..Self::new(agent.unwrap_or(NOBODY), said)
        }
    }
}

#[derive(Serialize, Deserialize, Default, Debug, PartialEq)]
struct Agent {
    /// `class`, `class reason` or `class password`, after `page ` for what a
    /// page did by itself, then verdict, then count.
    kinds: BTreeMap<String, BTreeMap<String, u64>>,
    /// Sites with a question. A restart counts a site again.
    #[serde(default)]
    sites: u64,
}

#[derive(Serialize, Deserialize, Default, Debug, PartialEq)]
struct Day {
    agents: BTreeMap<String, Agent>,
    /// Actions and page requests that happened but were not recorded.
    #[serde(default)]
    dropped: u64,
    /// Times the service stopped without closing the record, each losing up
    /// to the last few seconds.
    #[serde(default)]
    cut: u64,
}

#[derive(Serialize, Deserialize, Default, Debug, PartialEq)]
struct Seen {
    since_ms: u64,
    /// Whether a service has it open. Still set at a start, the last one
    /// did not close it.
    #[serde(default)]
    open: bool,
    /// By day since the epoch.
    days: BTreeMap<u64, Day>,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

pub struct Recorder {
    tx: Option<SyncSender<Action>>,
    dropped: Arc<AtomicU64>,
    thread: Option<JoinHandle<()>>,
}

impl Recorder {
    pub fn start(dir: &Path) -> Self {
        let (tx, rx) = sync_channel(QUEUE);
        let dropped = Arc::new(AtomicU64::new(0));
        let (path, lost) = (dir.to_owned(), dropped.clone());
        // Without a thread, every record is dropped and none is reported:
        // the file then stays as it was, with no day for this run.
        let thread = std::thread::Builder::new()
            .name("policy-record".into())
            .spawn(move || Book::open(path).run(&rx, &lost))
            .ok();
        Self {
            tx: Some(tx),
            dropped,
            thread,
        }
    }

    /// Actions went ahead, or pages made requests, that the driver did not
    /// classify.
    pub fn miss(&self, count: u64) {
        self.dropped.fetch_add(count, Ordering::Relaxed);
    }

    /// Offers a record. Never waits.
    pub fn see(&self, action: Action) {
        let count = action.count;
        let sent = self.tx.as_ref().is_some_and(|t| t.try_send(action).is_ok());
        if !sent {
            self.miss(count);
        }
    }
}

impl Drop for Recorder {
    /// Closes the record, waiting at most a second for the last write.
    fn drop(&mut self) {
        self.tx = None;
        let until = Instant::now() + Duration::from_secs(1);
        if let Some(thread) = self.thread.take() {
            while !thread.is_finished() && Instant::now() < until {
                std::thread::sleep(Duration::from_millis(2));
            }
        }
    }
}

/// The thread's side: the counts, and what it needs to judge.
struct Book {
    dir: PathBuf,
    seen: Seen,
    asked: HashSet<(String, String, String)>,
    /// A file that cannot be read is left alone and nothing is written.
    broken: bool,
}

impl Book {
    fn open(dir: PathBuf) -> Self {
        let (seen, broken) = match fs::read(dir.join(FILE)) {
            Ok(bytes) => match serde_json::from_slice(&bytes) {
                Ok(seen) => (seen, false),
                Err(_) => (Seen::default(), true),
            },
            Err(e) => (Seen::default(), e.kind() != ErrorKind::NotFound),
        };
        if broken {
            eprintln!("Browser Relay: {FILE} cannot be read; not recording policy decisions");
        }
        let mut book = Self {
            dir,
            seen,
            asked: HashSet::new(),
            broken,
        };
        let now = now_ms();
        if book.seen.since_ms == 0 {
            book.seen.since_ms = now;
        }
        if book.seen.open {
            book.day(now).cut += 1;
        }
        book.seen.open = true;
        book
    }

    fn run(mut self, rx: &Receiver<Action>, lost: &AtomicU64) {
        let mut told = !self.write();
        let mut due: Option<Instant> = None;
        loop {
            let wait = due.map_or(WRITE, |d| d.saturating_duration_since(Instant::now()));
            let ended = match rx.recv_timeout(wait) {
                Ok(action) => {
                    self.count(&action, now_ms());
                    due.get_or_insert_with(|| Instant::now() + WRITE);
                    false
                }
                Err(RecvTimeoutError::Timeout) => false,
                Err(RecvTimeoutError::Disconnected) => true,
            };
            let dropped = lost.swap(0, Ordering::Relaxed);
            if dropped > 0 {
                self.day(now_ms()).dropped += dropped;
                due.get_or_insert_with(|| Instant::now() + WRITE);
            }
            if ended {
                self.seen.open = false;
                self.write();
                return;
            }
            if due.is_some_and(|d| d <= Instant::now()) {
                // Kept in memory and tried again if it fails; said once.
                due = if self.write() {
                    None
                } else {
                    if !told {
                        eprintln!("Browser Relay: could not write {FILE}; will keep trying");
                    }
                    told = true;
                    Some(Instant::now() + WRITE)
                };
            }
        }
    }

    /// Today's counts, dropping days past the limit.
    fn day(&mut self, now: u64) -> &mut Day {
        let today = now / DAY_MS;
        self.seen.days.retain(|&d, _| d + DAYS > today);
        self.seen.days.entry(today).or_default()
    }

    fn count(&mut self, a: &Action, now: u64) {
        let (verdict, new) = self.verdict(a);
        // Of several alike, only the first is a question if it can stand.
        let first = if verdict == "ask" && self.stands(a) {
            1
        } else {
            a.count
        };
        let mut kind = if a.page { "page " } else { "" }.to_owned() + &a.class;
        if a.password {
            kind += " password";
        } else if !a.why.is_empty() {
            kind = format!("{kind} {}", a.why);
        }
        let day = self.day(now);
        if day.agents.len() >= AGENTS && !day.agents.contains_key(&a.agent) {
            day.dropped += a.count;
            return;
        }
        let agent = day.agents.entry(a.agent.clone()).or_default();
        if agent.kinds.len() >= KINDS && !agent.kinds.contains_key(&kind) {
            day.dropped += a.count;
            return;
        }
        let verdicts = agent.kinds.entry(kind).or_default();
        *verdicts.entry(verdict.into()).or_default() += first;
        if a.count > first {
            *verdicts.entry("covered".into()).or_default() += a.count - first;
        }
        agent.sites += u64::from(new);
    }

    /// What `default` would decide with nothing granted, and whether it is
    /// this agent's first question at the site. `covered` is a question that
    /// approving the earlier ones would have answered.
    fn verdict(&mut self, a: &Action) -> (&'static str, bool) {
        // With no lease every page request is refused.
        if a.agent == NOBODY {
            return ("deny", false);
        }
        let v = Self::decide(a, false, false);
        match v.rule {
            Rule::Allow => ("allow", false),
            Rule::HumanStep => ("human_step", false),
            Rule::Deny => ("deny", false),
            Rule::Ask => {
                if self.stands(a) {
                    return ("covered", false);
                }
                if self.asked.len() >= QUESTIONS {
                    return ("ask", false);
                }
                if v.standing {
                    self.asked.insert(Self::key(a, &a.class));
                }
                // The empty class marks a site with a question.
                ("ask", self.asked.insert(Self::key(a, "")))
            }
        }
    }

    /// Whether approving the questions so far would let it through.
    fn stands(&self, a: &Action) -> bool {
        let class = self.asked.contains(&Self::key(a, &a.class));
        let site = CLASSES
            .iter()
            .any(|c| self.asked.contains(&Self::key(a, c)));
        Self::decide(a, site, class).rule == Rule::Allow
    }

    fn key(a: &Action, class: &str) -> (String, String, String) {
        (a.agent.clone(), a.site.clone(), class.to_owned())
    }

    fn decide(a: &Action, site_granted: bool, standing_grant: bool) -> policy::Verdict {
        let facts = Facts {
            password_field: a.password,
            site_granted,
            standing_grant,
            ..Facts::default()
        };
        policy::decide(Level::Default, &a.class, &facts)
    }

    fn write(&self) -> bool {
        !self.broken && self.save().is_ok()
    }

    fn save(&self) -> Result<()> {
        let tmp = self.dir.join(format!(".{FILE}.tmp"));
        let mut file = fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)?;
        file.write_all(&serde_json::to_vec(&self.seen)?)?;
        fs::rename(&tmp, self.dir.join(FILE))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("rec-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        dir
    }
    fn action(said: V) -> Action {
        Action::new("a", &said)
    }
    fn load(dir: &Path) -> Seen {
        serde_json::from_slice(&fs::read(dir.join(FILE)).unwrap()).unwrap()
    }
    fn today(seen: &Seen) -> &Day {
        seen.days.values().next_back().unwrap()
    }

    #[test]
    fn counts_what_default_would_decide_and_keeps_no_page_data() {
        let dir = dir();
        let r = Recorder::start(&dir);
        let site = "https://secret-site.example";
        for said in [
            json!({"class":"read","site":site}),
            json!({"class":"input","site":site}),
            json!({"class":"input","site":site}),
            json!({"class":"input","password":true,"site":"https://b.example"}),
            json!({"class":"submit","site":site}),
            json!({"class":"unknown","why":"generic_submit","site":site}),
            json!({"class":"unknown","why":"Pay Bob $5","site":site}),
        ] {
            r.see(action(said));
        }
        drop(r);
        let seen = load(&dir);
        assert!(!seen.open);
        let day = today(&seen);
        assert_eq!((day.dropped, day.cut), (0, 0));
        let got = serde_json::to_value(&day.agents["a"]).unwrap();
        assert_eq!(
            got,
            json!({"sites": 2, "kinds": {
                "read": {"allow": 1},
                "input": {"ask": 1, "covered": 1},
                "input password": {"ask": 1},
                "submit": {"ask": 1},
                "unknown generic_submit": {"human_step": 1},
                "unknown other": {"human_step": 1},
            }})
        );
        let raw = fs::read_to_string(dir.join(FILE)).unwrap();
        assert!(!raw.contains("example") && !raw.contains("Bob"), "{raw}");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn page_requests_are_kept_apart_and_judged_by_who_holds_the_page() {
        let dir = dir();
        let r = Recorder::start(&dir);
        let of = |class: &str, count: u64| json!({"class":class,"site":"https://s","count":count});
        r.see(Action::page(Some("a"), &of("read", 40)));
        // Three alike: approving the first would have covered the others.
        r.see(Action::page(Some("a"), &of("navigate", 3)));
        // Which leaves a grant for the site, so input there is covered too.
        r.see(action(json!({"class":"input","site":"https://s"})));
        // But a submit asks for itself.
        r.see(action(json!({"class":"submit","site":"https://s"})));
        // A human step covers nothing.
        r.see(Action::page(
            Some("a"),
            &json!({"class":"unknown","why":"page_write","site":"https://t","count":2}),
        ));
        r.see(Action::page(None, &of("read", 5)));
        drop(r);
        let seen = load(&dir);
        assert_eq!(
            serde_json::to_value(&today(&seen).agents).unwrap(),
            json!({
                "a": {"sites": 1, "kinds": {
                    "page read": {"allow": 40},
                    "page navigate": {"ask": 1, "covered": 2},
                    "input": {"covered": 1},
                    "submit": {"ask": 1},
                    "page unknown page_write": {"human_step": 2},
                }},
                "(nobody)": {"sites": 0, "kinds": {"page read": {"deny": 5}}},
            })
        );
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_full_queue_is_counted_and_never_waits() {
        let dir = dir();
        // Nobody reads: the queue fills.
        let (tx, rx) = sync_channel(2);
        let dropped = Arc::new(AtomicU64::new(0));
        let r = Recorder {
            tx: Some(tx),
            dropped: dropped.clone(),
            thread: None,
        };
        let start = Instant::now();
        for _ in 0..1000 {
            r.see(action(json!({"class":"read"})));
        }
        assert!(start.elapsed() < Duration::from_secs(1));
        drop(r);
        Book::open(dir.clone()).run(&rx, &dropped);
        let seen = load(&dir);
        assert_eq!(today(&seen).dropped, 998);
        assert_eq!(today(&seen).agents["a"].kinds["read"]["allow"], 2);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_run_that_did_not_close_shows_and_old_days_go() {
        let dir = dir();
        let mut book = Book::open(dir.clone());
        let now = now_ms();
        book.count(&action(json!({"class":"read"})), now - DAYS * DAY_MS);
        book.count(&action(json!({"class":"read"})), now - DAY_MS);
        assert!(book.write());
        // As after a crash: the file still says open.
        drop(Recorder::start(&dir));
        let seen = load(&dir);
        assert_eq!(seen.days.len(), 2, "{seen:?}");
        assert_eq!(today(&seen).cut, 1);
        drop(Recorder::start(&dir));
        assert_eq!(today(&load(&dir)).cut, 1, "the last run closed");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn classes_lists_every_one_whose_approval_stands() {
        let of = |class: &str| action(json!({"class":class}));
        let all = [
            "read", "navigate", "input", "submit", "login", "pay", "send", "delete", "unknown",
        ];
        for class in all {
            let stands = Book::decide(&of(class), false, false).standing;
            assert_eq!(stands, CLASSES.contains(&class), "{class}");
        }
    }

    #[test]
    fn a_damaged_or_unwritable_record_stops_nothing() {
        let dir = dir();
        fs::write(dir.join(FILE), "{").unwrap();
        let r = Recorder::start(&dir);
        r.see(action(json!({"class":"read"})));
        drop(r);
        assert_eq!(fs::read_to_string(dir.join(FILE)).unwrap(), "{");
        fs::remove_dir_all(&dir).unwrap();
        // The directory is gone: every write fails.
        let r = Recorder::start(&dir);
        r.see(action(json!({"class":"read"})));
        drop(r);
    }
}
