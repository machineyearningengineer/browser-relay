//! Feeds socket and driver lines to `Session` and checks what must hold after each one.
//! Shared by the cargo-fuzz target (fuzz/) and the property tests (src/p4.rs); never
//! compiled into the service.
//!
//! A script is lines. Each starts with a command byte and a slot byte:
//! `a`, `v`, `p` join an agent, viewer or approver; `g` disconnects the slot; `r` sends the
//! rest of the line as one WebSocket text message; `d` sends it as one driver line; `x`
//! restarts the service. In a payload `"$E"` becomes the current epoch, `"$T"` the
//! current ticket and `"$O"` the operation on the last action the driver received, so short inputs reach deep states.
use super::*;
use std::collections::HashSet;
use tokio::sync::mpsc::{Receiver, error::TryRecvError};

const OPS: [&str; 7] = [
    "inspect",
    "screenshot",
    "click",
    "type",
    "tab",
    "point",
    "device_approval",
];

pub struct Harness {
    dir: PathBuf,
    session: Session,
    pipe: Receiver<V>,
    slots: HashMap<u8, Id>,
    /// What the peers that read are sent. Those in odd slots have stopped reading.
    screens: HashMap<Id, Receiver<Message>>,
    /// Whether a viewer that reads was ever hidden.
    pub hid: bool,
    next: Id,
    /// Actions sent to the driver and not yet answered.
    inflight: usize,
    /// The operation ID on the last action the driver received.
    delivered: V,
    tickets: HashSet<String>,
}

impl Default for Harness {
    fn default() -> Self {
        let dir = std::env::temp_dir().join(format!("p4-fuzz-{}", fresh()));
        fs::create_dir(&dir).expect("temp dir");
        let (session, pipe) = Self::open(&dir);
        Self {
            dir,
            session,
            pipe,
            slots: HashMap::new(),
            screens: HashMap::new(),
            hid: false,
            next: 0,
            inflight: 0,
            delivered: V::Null,
            tickets: HashSet::new(),
        }
    }
}

impl Harness {
    fn open(dir: &Path) -> (Session, Receiver<V>) {
        let (tx, rx) = mpsc::channel(1024);
        let ops = OPS.iter().map(|s| s.to_string()).collect();
        let mut session = Session::new(dir.into(), tx, ops).expect("session");
        // As cdp.ts: the driver asks before an agent action's first input.
        session.dispatch = true;
        // And before it returns what it read.
        session.guards = true;
        (session, rx)
    }
    fn fill(&self, payload: &[u8]) -> Vec<u8> {
        let text = String::from_utf8_lossy(payload)
            .replace("\"$E\"", &json!(self.session.epoch).to_string())
            .replace("\"$T\"", &self.session.last["next"].to_string())
            .replace("\"$O\"", &self.delivered.to_string());
        text.into_bytes()
    }
    fn gone(&mut self, slot: u8) {
        if let Some(id) = self.slots.remove(&slot) {
            self.screens.remove(&id);
            self.session
                .event(Event::Gone(id))
                .expect("a disconnect never stops the service");
        }
    }

    /// Runs one line. Returns false when the service would exit, which only the driver may cause.
    pub fn line(&mut self, line: &[u8]) -> bool {
        let (&[cmd, slot], payload) = line.split_at(line.len().min(2)) else {
            return true;
        };
        let slot = slot % 4;
        let observed = self.session.observed;
        let ok = match cmd {
            b'a' | b'v' | b'p' => {
                self.gone(slot);
                self.next += 1;
                let role = match cmd {
                    b'a' => Role::Agent,
                    b'v' => Role::Viewer,
                    _ => Role::Approver,
                };
                // The policy judges only a named agent.
                #[cfg(fuzzing)]
                let bound = (role == Role::Agent).then(|| Bound {
                    agent: String::new(),
                    act: true,
                });
                #[cfg(not(fuzzing))]
                let bound = None;
                let (tx, rx) = mpsc::channel(32);
                if slot % 2 == 0 {
                    self.screens.insert(self.next, rx);
                }
                let peer = Peer {
                    role,
                    tx,
                    sent: 0,
                    waiting: false,
                    watch: false,
                    hidden: false,
                    bound,
                    from: None,
                };
                self.slots.insert(slot, self.next);
                self.session
                    .event(Event::Join(self.next, peer))
                    .expect("a join never stops the service");
                true
            }
            b'g' => {
                self.gone(slot);
                true
            }
            b'r' => {
                let Some(&id) = self.slots.get(&slot) else {
                    return true;
                };
                // connection() closes the socket on a message that is not JSON.
                match serde_json::from_slice(&self.fill(payload)) {
                    Ok(v) => self
                        .session
                        .event(Event::Request(id, v))
                        .expect("peer input never stops the service"),
                    Err(_) => self.gone(slot),
                }
                true
            }
            b'd' => {
                // The driver is trusted: a line it would never send may stop the service.
                let Ok(v) = serde_json::from_slice::<V>(&self.fill(payload)) else {
                    return false;
                };
                // The lines the driver sends unasked, beside an action's answer.
                let answers = !v["frame"].is_string()
                    && !v["request"].is_string()
                    && v["changed"] != true
                    && ["dispatch", "policy", "requests", "read"]
                        .iter()
                        .all(|k| v.get(k).is_none());
                if answers && self.session.pending.is_none() {
                    // The driver answers only an action it was sent.
                    return true;
                }
                let ok = self.session.driver_event(v).is_ok();
                if ok && answers {
                    self.inflight -= 1;
                }
                ok
            }
            b'x' => {
                self.slots.clear();
                self.screens.clear();
                (self.session, self.pipe) = Self::open(&self.dir);
                self.inflight = 0;
                true
            }
            _ => true,
        };
        self.check(observed);
        ok
    }

    pub fn run(&mut self, script: &[u8]) {
        for line in script.split(|&b| b == b'\n') {
            if !self.line(line) {
                break;
            }
        }
    }

    /// The P4 safety properties that one service can check about itself.
    fn check(&mut self, observed_before: bool) {
        let s = &self.session;
        loop {
            let v = match self.pipe.try_recv() {
                Ok(v) => v,
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => unreachable!("the session owns the pipe"),
            };
            if ["stream", "dispatch", "read", "request"]
                .iter()
                .any(|k| v.get(k).is_some())
            {
                continue;
            }
            self.inflight += 1;
            self.delivered = v["operation"].clone();
            let op = v["action"]["op"].as_str().unwrap_or("");
            if v["human"] == false && !matches!(op, "inspect" | "screenshot") {
                assert!(observed_before, "an agent acted without inspecting: {v}");
                let ticket = v["action"]["ticket"]
                    .as_str()
                    .expect("an agent action carries a ticket");
                assert!(
                    self.tickets.insert(ticket.into()),
                    "ticket {ticket} replayed"
                );
            }
        }
        for (id, rx) in &mut self.screens {
            let hidden = s.peers.get(id).is_some_and(|p| p.hidden);
            self.hid |= hidden;
            while let Ok(m) = rx.try_recv() {
                assert!(
                    !hidden || !matches!(m, Message::Binary(_)),
                    "a hidden viewer was sent a picture"
                );
            }
        }
        assert!(self.inflight <= 1, "{} actions in flight", self.inflight);
        assert_eq!(self.inflight, usize::from(s.pending.is_some()));
        assert!(s.keys.len() <= 128, "{} queued keys", s.keys.len());
        assert!(
            s.history.len() <= 65,
            "{} transitions kept",
            s.history.len()
        );
        assert!(
            s.parked.is_none() || s.control != Control::Agent,
            "parked under agent control"
        );
        assert!(
            !s.dir.join("paused").exists() || s.control != Control::Agent,
            "stale marker"
        );
        assert!(matches!(
            s.purpose.as_deref(),
            None | Some("authentication" | "verification" | "question")
        ));
        // Memory and the operation log agree on the receipt.
        let disk = super::oplog::receipt(&s.dir).expect("operation log readable");
        // `last` may hold only `next` before any receipt is recorded.
        if s.last["state"].is_null() {
            assert!(disk.is_null(), "receipt only on disk");
        } else {
            assert_eq!(
                disk,
                json!({"ticket": s.last["ticket"], "state": s.last["state"],
                    "operation_id": s.last["operation_id"]})
            );
        }
        // An unfinished receipt exists only while its action is with the driver.
        if matches!(s.last["state"].as_str(), Some("admitted" | "pending")) {
            assert!(
                s.pending.is_some(),
                "unfinished receipt with nothing in flight"
            );
        }
    }
}

impl Drop for Harness {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

/// Run once before fuzzing: panics unless the `mutation` seed's action completes. If every
/// agent action were refused, the fuzzer would still pass while testing little.
#[cfg(fuzzing)]
pub fn ready() {
    let mut harness = Harness::default();
    harness.run(include_bytes!("../fuzz/seeds/actor/mutation"));
    assert_eq!(
        harness.session.last["state"], "completed",
        "the mutation seed's action did not complete"
    );
}

/// The cargo-fuzz entry point.
pub fn run(script: &[u8]) {
    Harness::default().run(script)
}
