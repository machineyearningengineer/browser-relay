//! Replays traces of the P4 model (spec/p4/p4.qnt) against `Session`, and property
//! tests for what the model leaves out. Test-only: `cargo test --features p4`.
//! Needs `quint` on PATH; see scripts/formal-tools.sh.
use super::*;
use quint_connect::{Driver, State, Step, runner, switch};
use serde::Deserialize;
use std::collections::BTreeMap;
use tokio::sync::mpsc::Receiver;

/// Login sync's model, against src/logins.rs.
mod p5;

const SPEC: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/spec/p4/p4.qnt");
const OPS: [&str; 6] = [
    "inspect",
    "screenshot",
    "click",
    "tab",
    "point",
    "device_approval",
];
const STALE: &str = "stale";

/// The model's `act` variable: which action ran, with its picks.
#[derive(Debug, Deserialize)]
#[serde(tag = "tag", content = "value")]
enum Act {
    Init,
    Connect {
        who: String,
    },
    Disconnect {
        who: String,
    },
    Revoke {
        who: String,
    },
    Beat {
        who: String,
    },
    AgentRequest {
        who: String,
        op: String,
        current: bool,
        fresh: bool,
        wait: bool,
        purpose: String,
    },
    ViewerRequest {
        who: String,
        op: String,
        current: bool,
    },
    ApproverRequest {
        who: String,
        op: String,
        current: bool,
    },
    DriverReply {
        outcome: String,
    },
    DriverDispatch,
    DriverAsks,
    HumanAnswer {
        who: String,
        yes: bool,
        current: bool,
    },
    Lapse {
        late: bool,
    },
    DriverChanged,
    DriverFrame {
        current: bool,
    },
    Restart,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(tag = "tag", content = "value")]
enum Ctl {
    Agent,
    Human(i64),
    Paused,
}
#[allow(clippy::enum_variant_names)] // Names match spec/p4/p4.qnt.
#[derive(Clone, Copy, Debug, PartialEq, Deserialize)]
#[serde(tag = "tag", content = "value")]
enum Receipt {
    NoReceipt,
    Admitted,
    Pending,
    Completed,
    Refused,
    Unknown,
}
#[allow(clippy::enum_variant_names)] // Names match spec/p4/p4.qnt.
#[derive(Clone, Copy, Debug, PartialEq, Deserialize)]
#[serde(tag = "tag", content = "value")]
enum Fault {
    EApprovalOnly,
    ENotGranted,
    EEpoch,
    ENeedsWaitingHandoff,
    EControllerOnly,
    EUnsupported,
    ENoControl,
    EWaitActive,
    EPausedOrOccupied,
    EBusy,
    EInvalidPurpose,
    EInspectBeforeWait,
    EInspectBeforeActing,
    EHumanHandback,
    EStaleTicket,
    ERefused,
    EUncertain,
    EControllerGone,
    ENoQuestion,
}
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(tag = "tag", content = "value")]
enum Reply {
    Answered,
    Rejected(Fault),
}
#[derive(Clone, Debug, PartialEq, Deserialize)]
struct Out {
    to: i64,
    reply: Reply,
}
#[derive(Clone, Debug, PartialEq, Deserialize)]
struct ActionMsg {
    op: String,
    human: bool,
}
#[derive(Clone, Debug, PartialEq, Deserialize)]
struct StreamMsg {
    on: bool,
    epoch: i64,
}
#[derive(Clone, Debug, PartialEq, Deserialize)]
struct DispatchMsg {
    ok: bool,
}
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(tag = "tag", content = "value")]
enum DriverMsg {
    Action(ActionMsg),
    Stream(StreamMsg),
    Dispatch(DispatchMsg),
    Wait,
    Again,
}
#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(tag = "tag", content = "value")]
enum Asking {
    #[default]
    NotAsked,
    Waiting,
    Approved,
}
#[derive(Clone, Debug, PartialEq, Deserialize)]
struct Pend {
    peer: i64,
    epoch: i64,
    op: String,
    human: bool,
}
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(tag = "tag", content = "value")]
enum Inflight {
    Idle,
    Busy(Pend),
}
#[derive(Clone, Debug, PartialEq, Deserialize)]
struct Key {
    peer: i64,
    op: String,
    epoch: i64,
}
#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
struct Slots {
    a1: i64,
    a2: i64,
    v1: i64,
    p1: i64,
}

/// The part of the model state that Rust can show. Model counters and ghosts are ignored.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
struct P4State {
    slots: Slots,
    control: Ctl,
    epoch: i64,
    driver: i64,
    parked: i64,
    observed: bool,
    pending: Inflight,
    keys: Vec<Key>,
    last_ticket: i64,
    last_state: Receipt,
    last_next: i64,
    marker: bool,
    disk_ticket: i64,
    disk_state: Receipt,
    purpose: String,
    preview: bool,
    frame: bool,
    /// Absent from traces saved before the policy asked.
    #[serde(default)]
    asked: Asking,
    replies: Vec<Out>,
    to_driver: Vec<DriverMsg>,
}

impl State<P4> for P4State {
    fn from_driver(driver: &P4) -> quint_connect::Result<Self> {
        driver.snap.clone().context("No step replayed yet")
    }
    fn from_spec(value: itf::Value) -> quint_connect::Result<Self> {
        let mut state = Self::deserialize(value).context("Model state does not decode")?;
        // Each peer has its own channel, so only the order per recipient is observable.
        state.replies.sort_by_key(|o| o.to);
        Ok(state)
    }
}

fn role(who: &str) -> Role {
    match who {
        "a1" | "a2" => Role::Agent,
        "v1" => Role::Viewer,
        _ => Role::Approver,
    }
}

fn error_kind(text: &str) -> Result<Fault> {
    use Fault::*;
    let table = [
        ("Approval endpoint only", EApprovalOnly),
        ("Not granted now", ENotGranted),
        ("Control changed", EEpoch),
        ("A waiting handoff is required", ENeedsWaitingHandoff),
        ("Only the controlling viewer", EControllerOnly),
        ("Unsupported driver operation", EUnsupported),
        ("Viewer has no control", ENoControl),
        ("Wait for the active command", EWaitActive),
        ("Agent access paused or occupied", EPausedOrOccupied),
        ("Busy.", EBusy),
        ("Invalid handoff purpose", EInvalidPurpose),
        ("Inspect before waiting", EInspectBeforeWait),
        ("Inspect before acting", EInspectBeforeActing),
        ("Only a human may hand back", EHumanHandback),
        ("Stale ticket", EStaleTicket),
        ("Refused before acting", ERefused),
        ("Outcome uncertain", EUncertain),
        ("Controller disconnected", EControllerGone),
        ("This question is no longer open", ENoQuestion),
    ];
    table
        .into_iter()
        .find(|(prefix, _)| text.starts_with(prefix))
        .map(|(_, kind)| kind)
        .with_context(|| format!("Unmodelled error reply: {text}"))
}

fn receipt(v: &V) -> Result<Receipt> {
    Ok(match v["state"].as_str() {
        None => Receipt::NoReceipt,
        Some("admitted") => Receipt::Admitted,
        Some("pending") => Receipt::Pending,
        Some("completed") => Receipt::Completed,
        Some("refused") => Receipt::Refused,
        Some("unknown") => Receipt::Unknown,
        Some(other) => bail!("Unmodelled receipt {other}"),
    })
}

/// Numbers UUIDs in order of first appearance, as the model counts them.
#[derive(Default)]
struct Numbering(HashMap<String, i64>);
impl Numbering {
    fn number(&mut self, v: &V) -> i64 {
        match v.as_str() {
            None => 0,
            Some(s) => {
                let next = self.0.len() as i64 + 1;
                *self.0.entry(s.to_owned()).or_insert(next)
            }
        }
    }
    fn known(&self, v: &V) -> i64 {
        v.as_str()
            .and_then(|s| self.0.get(s).copied())
            .unwrap_or(-1)
    }
}

#[derive(Default)]
struct P4 {
    dir: Option<PathBuf>,
    session: Option<Session>,
    pipe: Option<Receiver<V>>,
    /// The operation ID on the last action the driver received, as cdp.ts
    /// reads it, so replay checks the ID the core sends, not its memory.
    delivered: V,
    question: String,
    peers: BTreeMap<Id, Receiver<Message>>,
    slots: HashMap<String, Id>,
    conns: Id,
    epochs: Numbering,
    tickets: Numbering,
    requests: u64,
    snap: Option<P4State>,
}

impl Drop for P4 {
    fn drop(&mut self) {
        if let Some(account) = self.dir.take().as_deref().and_then(Path::parent) {
            let _ = fs::remove_dir_all(account);
        }
    }
}

impl P4 {
    fn account(&self) -> Result<&Path> {
        self.dir
            .as_deref()
            .and_then(Path::parent)
            .context("No directory")
    }
    fn session(&mut self) -> Result<&mut Session> {
        self.session.as_mut().context("No session")
    }
    fn open(&mut self) -> Result<()> {
        let (tx, rx) = mpsc::channel(1024);
        let dir = self.dir.clone().context("No directory")?;
        let mut session = Session::new(dir, tx, OPS.iter().map(|s| s.to_string()).collect())?;
        // The adapter's driver asks before an action's first input, as cdp.ts does.
        session.dispatch = true;
        self.session = Some(session);
        self.pipe = Some(rx);
        self.peers.clear();
        self.slots.clear();
        Ok(())
    }
    fn init(&mut self) -> Result<()> {
        if let Some(account) = self.dir.take().as_deref().and_then(Path::parent) {
            fs::remove_dir_all(account)?;
        }
        // The session's directory in its own account, which holds the grants.
        let dir = std::env::temp_dir()
            .join(format!("p4-{}", fresh()))
            .join("work");
        fs::create_dir_all(&dir)?;
        self.dir = Some(dir);
        self.conns = 0;
        self.epochs = Numbering::default();
        self.tickets = Numbering::default();
        self.open()
    }
    fn connect(&mut self, who: &str) -> Result<()> {
        self.conns += 1;
        let id = self.conns;
        // An agent joins with a lease under a current grant, as after `welcome`.
        let bound = match role(who) {
            Role::Agent => Some(crate::handshake::granted(self.account()?, who)?),
            _ => None,
        };
        let (tx, rx) = mpsc::channel(4096);
        self.peers.insert(id, rx);
        self.slots.insert(who.into(), id);
        let peer = Peer {
            role: role(who),
            tx,
            sent: 0,
            waiting: false,
            watch: false,
            hidden: false,
            bound,
            from: None,
        };
        self.session()?.event(Event::Join(id, peer))
    }
    /// The person revokes the agent's grant while it stays connected.
    fn revoke(&mut self, who: &str) -> Result<()> {
        let request = json!({"op":"revoke","agent":who});
        crate::grants::handle(self.account()?, &request, crate::grants::now_ms())?;
        Ok(())
    }
    /// Its connection's heartbeat finds the grant ended (`connection`).
    fn beat(&mut self, who: &str) -> Result<()> {
        let id = *self.slots.get(who).context("Not connected")?;
        self.session()?.event(Event::Ended(id))
    }
    fn disconnect(&mut self, who: &str) -> Result<()> {
        let id = self.slots.remove(who).context("Not connected")?;
        self.peers.remove(&id);
        self.session()?.event(Event::Gone(id))
    }
    fn epoch(&mut self, current: bool) -> Result<V> {
        Ok(if current {
            json!(self.session()?.epoch)
        } else {
            json!(STALE)
        })
    }
    fn send(&mut self, who: &str, mut request: V) -> Result<()> {
        let id = *self.slots.get(who).context("Not connected")?;
        self.requests += 1;
        request["id"] = json!(self.requests);
        self.session()?.event(Event::Request(id, request))
    }
    fn agent(
        &mut self,
        who: &str,
        op: &str,
        current: bool,
        fresh: bool,
        wait: bool,
        purpose: &str,
    ) -> Result<()> {
        let mut a = json!({"op":op,"epoch":self.epoch(current)?});
        // An agent learns `next` from the last status it read. A stale agent resubmits the
        // last ticket it spent, which survives restarts, or a made-up one if none was spent.
        let last = &self.session()?.last;
        a["ticket"] = if fresh {
            last["next"].clone()
        } else if last["ticket"].is_string() {
            last["ticket"].clone()
        } else {
            json!(STALE)
        };
        if wait {
            a["wait"] = json!(true);
        }
        if !purpose.is_empty() {
            a["purpose"] = json!(purpose);
        }
        self.send(who, a)
    }
    fn human(&mut self, who: &str, op: &str, current: bool) -> Result<()> {
        let a = json!({"op":op,"epoch":self.epoch(current)?});
        self.send(who, a)
    }
    fn reply(&mut self, outcome: &str) -> Result<()> {
        let v = match outcome {
            "ok" => json!({"result":{}}),
            "error" => json!({"error":"Driver failed"}),
            // As cdp.ts reports a check that failed before any input.
            "refused" => json!({"error":true,"refused":"Target moved"}),
            other => bail!("Unknown outcome {other}"),
        };
        // Whether a read may be returned is decided outside the model.
        let dir = self.dir.as_deref().context("No directory")?;
        fs::write(dir.join(crate::host::FILE), r#"{"enforced":false}"#)?;
        self.session()?.driver_event(v)
    }
    /// The driver asks to dispatch the action in flight, by its operation ID:
    /// with the policy enforced, one of a class a person is always asked about.
    fn dispatch(&mut self, ask: bool) -> Result<()> {
        let op = self.delivered.clone();
        let dir = self.dir.as_deref().context("No directory")?;
        let policy = json!({"enforced":ask,"level":"strict"});
        fs::write(dir.join(crate::host::FILE), policy.to_string())?;
        let mut line = json!({"dispatch":op});
        if ask {
            line["policy"] = json!({"class":"submit","site":"https://shop.example"});
        }
        self.session()?.driver_event(line)
    }
    fn answer(&mut self, who: &str, yes: bool, current: bool) -> Result<()> {
        // A person who answers late still names the last question they saw.
        if let Some(asked) = &self.session()?.asked {
            self.question = asked.question.request_id.clone();
        }
        let a = json!({"op":"answer","epoch":self.epoch(current)?,"step":self.question,
            "approve":yes});
        self.send(who, a)
    }
    fn lapse(&mut self, late: bool) -> Result<()> {
        let session = self.session()?;
        if let Some(asked) = session.asked.as_mut().filter(|_| late) {
            asked.question.until_ms = 0;
        }
        session.lapse()
    }
    fn frame(&mut self, current: bool) -> Result<()> {
        let epoch = self.epoch(current)?;
        self.session()?
            .driver_event(json!({"frame":"AA==","epoch":epoch,"tabs":[]}))
    }
    fn restart(&mut self) -> Result<()> {
        self.session = None;
        self.open()
    }
    fn apply(&mut self, step: &Step) -> Result<()> {
        // `switch!` reads the picks; `run` does the work, so committed traces share it.
        switch!(step {
            Init => self.run(Act::Init)?,
            Connect(who: String) => self.run(Act::Connect { who })?,
            Disconnect(who: String) => self.run(Act::Disconnect { who })?,
            Revoke(who: String) => self.run(Act::Revoke { who })?,
            Beat(who: String) => self.run(Act::Beat { who })?,
            AgentRequest(who: String, op: String, current: bool, fresh: bool, wait: bool, purpose: String) =>
                self.run(Act::AgentRequest { who, op, current, fresh, wait, purpose })?,
            ViewerRequest(who: String, op: String, current: bool) =>
                self.run(Act::ViewerRequest { who, op, current })?,
            ApproverRequest(who: String, op: String, current: bool) =>
                self.run(Act::ApproverRequest { who, op, current })?,
            DriverReply(outcome: String) => self.run(Act::DriverReply { outcome })?,
            DriverDispatch => self.run(Act::DriverDispatch)?,
            DriverAsks => self.run(Act::DriverAsks)?,
            HumanAnswer(who: String, yes: bool, current: bool) =>
                self.run(Act::HumanAnswer { who, yes, current })?,
            Lapse(late: bool) => self.run(Act::Lapse { late })?,
            DriverChanged => self.run(Act::DriverChanged)?,
            DriverFrame(current: bool) => self.run(Act::DriverFrame { current })?,
            Restart => self.run(Act::Restart)?,
        })
    }
    fn run(&mut self, act: Act) -> Result<()> {
        match act {
            Act::Init => self.init(),
            Act::Connect { who } => self.connect(&who),
            Act::Disconnect { who } => self.disconnect(&who),
            Act::Revoke { who } => self.revoke(&who),
            Act::Beat { who } => self.beat(&who),
            Act::AgentRequest {
                who,
                op,
                current,
                fresh,
                wait,
                purpose,
            } => self.agent(&who, &op, current, fresh, wait, &purpose),
            Act::ViewerRequest { who, op, current } | Act::ApproverRequest { who, op, current } => {
                self.human(&who, &op, current)
            }
            Act::DriverReply { outcome } => self.reply(&outcome),
            Act::DriverDispatch => self.dispatch(false),
            Act::DriverAsks => self.dispatch(true),
            Act::HumanAnswer { who, yes, current } => self.answer(&who, yes, current),
            Act::Lapse { late } => self.lapse(late),
            Act::DriverChanged => self.session()?.driver_event(json!({"changed":true})),
            Act::DriverFrame { current } => self.frame(current),
            Act::Restart => self.restart(),
        }
    }
    /// Drains every channel and reads the session in the model's terms.
    fn snapshot(&mut self) -> Result<P4State> {
        let mut to_driver = Vec::new();
        let pipe = self.pipe.as_mut().context("No pipe")?;
        while let Ok(v) = pipe.try_recv() {
            to_driver.push(if let Some(ok) = v["ok"].as_bool() {
                DriverMsg::Dispatch(DispatchMsg { ok })
            } else if v["wait"] == true {
                DriverMsg::Wait
            } else if v["again"] == true {
                DriverMsg::Again
            } else if let Some(on) = v["stream"].as_bool() {
                DriverMsg::Stream(StreamMsg {
                    on,
                    epoch: self.epochs.number(&v["epoch"]),
                })
            } else {
                self.delivered = v["operation"].clone();
                DriverMsg::Action(ActionMsg {
                    op: v["action"]["op"].as_str().context("No op")?.into(),
                    human: v["human"].as_bool().context("No human flag")?,
                })
            });
        }
        let mut replies = Vec::new();
        for (&id, rx) in &mut self.peers {
            while let Ok(msg) = rx.try_recv() {
                let Message::Text(text) = msg else { continue };
                let v: V = serde_json::from_str(&text)?;
                if v.get("id").is_none() {
                    continue;
                }
                let reply = if v.get("result").is_some() {
                    Reply::Answered
                } else {
                    Reply::Rejected(error_kind(v["error"].as_str().context("No error text")?)?)
                };
                replies.push(Out {
                    to: id as i64,
                    reply,
                });
            }
        }
        let dir = self.dir.clone().context("No directory")?;
        let disk = crate::oplog::receipt(&dir)?;
        let s = self.session.as_ref().context("No session")?;
        let id = |c: Option<Id>| c.map_or(0, |c| c as i64);
        let slot = |who: &str| self.slots.get(who).map_or(0, |&c| c as i64);
        let slots = Slots {
            a1: slot("a1"),
            a2: slot("a2"),
            v1: slot("v1"),
            p1: slot("p1"),
        };
        let connected = |c: i64| {
            if s.peers.contains_key(&(c as Id)) {
                c
            } else {
                0
            }
        };
        Ok(P4State {
            slots: Slots {
                a1: connected(slots.a1),
                a2: connected(slots.a2),
                v1: connected(slots.v1),
                p1: connected(slots.p1),
            },
            control: match s.control {
                Control::Agent => Ctl::Agent,
                Control::Human(c) => Ctl::Human(c as i64),
                Control::Paused => Ctl::Paused,
            },
            epoch: self.epochs.number(&json!(s.epoch)),
            driver: id(s.driver),
            parked: id(s.parked.as_ref().map(|(c, _)| *c)),
            observed: s.observed,
            pending: match &s.pending {
                None => Inflight::Idle,
                Some(p) => Inflight::Busy(Pend {
                    peer: p.peer as i64,
                    epoch: self.epochs.number(&json!(p.epoch)),
                    op: p.op.clone(),
                    human: p.human,
                }),
            },
            keys: s
                .keys
                .iter()
                .map(|(c, a)| Key {
                    peer: *c as i64,
                    op: a["op"].as_str().unwrap_or("").into(),
                    epoch: self.epochs.known(&a["epoch"]),
                })
                .collect(),
            last_ticket: self.tickets.number(&s.last["ticket"]),
            last_state: receipt(&s.last)?,
            last_next: self.tickets.number(&s.last["next"]),
            marker: dir.join("paused").exists(),
            disk_ticket: self.tickets.number(&disk["ticket"]),
            disk_state: receipt(&disk)?,
            purpose: s.purpose.clone().unwrap_or_default(),
            preview: s.preview,
            frame: s.frame.is_some(),
            asked: match &s.asked {
                None => Asking::NotAsked,
                Some(a) if a.approved => Asking::Approved,
                Some(_) => Asking::Waiting,
            },
            replies,
            to_driver,
        })
    }
}

impl Driver for P4 {
    type State = P4State;

    fn config() -> quint_connect::Config {
        quint_connect::Config {
            state: &["s"],
            nondet: &["act"],
        }
    }

    fn step(&mut self, step: &Step) -> quint_connect::Result {
        self.apply(step)?;
        self.snap = Some(self.snapshot()?);
        Ok(())
    }
}

fn seed() -> String {
    std::env::var("P4_SEED").unwrap_or_else(|_| "0x5eed".into())
}
fn setting(name: &str, default: usize) -> usize {
    std::env::var(name)
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(default)
}

#[test]
fn model_traces_replay_against_the_actor() -> Result<()> {
    runner::run_test(
        P4::default(),
        runner::Config {
            test_name: "p4 random traces".into(),
            gen_config: runner::RunConfig {
                spec: SPEC.into(),
                main: None,
                init: None,
                step: None,
                max_samples: Some(setting("P4_TRACES", 100)),
                max_steps: Some(setting("P4_STEPS", 20)),
                seed: seed(),
            },
        },
    )
}

#[test]
fn model_scenarios_replay_against_the_actor() -> Result<()> {
    for test in [
        "takeoverTest",
        "handbackInspectOnlyTest",
        "staleTicketTest",
        "crashUnknownReceiptTest",
        "approverFlowTest",
        "departedViewerReceiptTest",
        "successfulMutationTest",
        "queuedInputDrainTest",
        "crashBeforeDispatchTest",
        "takeoverBeforeDispatchTest",
        "admittedWindowTest",
        "cutWindowTest",
        "tabChangeBeforeDispatchTest",
        "refusedAfterDispatchTest",
        "okWithoutDispatchTest",
        "revokeRefusesNextActionTest",
        "revokeBeforeDispatchTest",
        "revokeAfterDispatchTest",
        "revokeWhileWaitingTest",
        "approvedActionTest",
        "unapprovedActionTest",
        "approvalVoidTest",
        "askerLeavesTest",
    ] {
        runner::run_test(
            P4::default(),
            runner::Config {
                test_name: test.into(),
                gen_config: runner::TestConfig {
                    spec: SPEC.into(),
                    main: None,
                    test: test.into(),
                    max_samples: Some(1),
                    seed: seed(),
                },
            },
        )?;
    }
    Ok(())
}

/// Replays a committed trace without quint, so a regression stays pinned even if the
/// model's scenarios change. A trace that stops matching means the actor changed.
#[test]
fn committed_traces_replay_against_the_actor() -> Result<()> {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("spec/p4/traces");
    let (mut count, mut pinned) = (0, false);
    for entry in fs::read_dir(dir)? {
        let path = entry?.path();
        if !path.to_string_lossy().ends_with(".itf.json") {
            continue;
        }
        let trace: itf::Trace<itf::Value> = serde_json::from_str(&fs::read_to_string(&path)?)?;
        // An empty or one-state trace would replay nothing.
        anyhow::ensure!(
            trace.states.len() > 1,
            "{}: a trace needs Init and at least one action",
            path.display()
        );
        let mut p4 = P4::default();
        let mut actual = None;
        // What each step did, so the pinned regression can require its whole scenario.
        let mut steps = Vec::new();
        for (n, state) in trace.states.into_iter().enumerate() {
            let itf::Value::Record(mut rec) = state.value else {
                anyhow::bail!("{}: state {n} is not a record", path.display());
            };
            let field = |rec: &mut itf::value::Record, name: &str| {
                rec.remove(name)
                    .with_context(|| format!("{}: state {n} has no {name}", path.display()))
            };
            let act = Act::deserialize(field(&mut rec, "act")?)?;
            anyhow::ensure!(
                (n == 0) == matches!(act, Act::Init),
                "{}: state {n} must {}be Init",
                path.display(),
                if n == 0 { "" } else { "not " }
            );
            let expected = P4State::from_spec(field(&mut rec, "s")?)?;
            steps.push(match &act {
                Act::AgentRequest { op, .. } => format!("agent {op}"),
                Act::ViewerRequest { op, .. } => format!("viewer {op}"),
                Act::Disconnect { who } => format!("gone {who}"),
                Act::DriverReply { outcome } => format!("reply {outcome}"),
                Act::DriverDispatch => "dispatch".into(),
                Act::Restart => "restart".into(),
                _ => String::new(),
            });
            p4.run(act)?;
            let snap = p4.snapshot()?;
            anyhow::ensure!(
                snap == expected,
                "{}: state {n} differs\nmodel: {expected:#?}\nactor: {snap:#?}",
                path.display()
            );
            actual = Some(snap);
        }
        // The pinned regression (issue #46): a person's point whose sender left before
        // the reply must leave the crashed agent click's receipt as the restart left it,
        // unknown.
        if path.ends_with("departedViewerReceiptTest.itf.json") {
            let end = actual.context("Nothing replayed")?;
            // A truncated trace would end without ever replaying the late reply.
            let click = steps.iter().position(|s| s == "agent click");
            let restart = steps.iter().position(|s| s == "restart");
            anyhow::ensure!(
                click < restart
                    && click.is_some()
                    && steps.ends_with(&[
                        "viewer point".into(),
                        "gone v1".into(),
                        "reply ok".into()
                    ]),
                "{}: must run an agent click, a restart, then a viewer's point, its disconnect and the reply",
                path.display()
            );
            anyhow::ensure!(
                (end.last_state, end.last_ticket) == (Receipt::Unknown, 1),
                "{}: ends with {:?} for ticket {}",
                path.display(),
                end.last_state,
                end.last_ticket
            );
            pinned = true;
        }
        count += 1;
    }
    anyhow::ensure!(
        count > 0 && pinned,
        "The departedViewerReceiptTest trace is missing"
    );
    Ok(())
}

// Property tests for what the model abstracts: JSON shapes, caps and backpressure.
mod props {
    use super::*;
    use crate::fuzz::Harness;
    use proptest::prelude::*;

    /// A session in a fresh directory, with one peer whose replies we keep.
    struct Bench {
        dir: PathBuf,
        s: Session,
        pipe: Receiver<V>,
        rx: Receiver<Message>,
    }
    impl Bench {
        fn new(role: Role, capacity: usize) -> Self {
            let dir = std::env::temp_dir().join(format!("p4-prop-{}", fresh()));
            fs::create_dir(&dir).unwrap();
            let (tx, pipe) = mpsc::channel(1024);
            let mut s = Session::new(dir.clone(), tx, OPS.map(String::from).to_vec()).unwrap();
            let (tx, rx) = mpsc::channel(capacity);
            let peer = Peer {
                role,
                tx,
                sent: 0,
                waiting: false,
                watch: false,
                hidden: false,
                bound: None,
                from: None,
            };
            s.event(Event::Join(1, peer)).unwrap();
            Self { dir, s, pipe, rx }
        }
        fn send(&mut self, mut a: V) {
            a["epoch"] = json!(self.s.epoch);
            self.s.event(Event::Request(1, a)).unwrap();
        }
        fn answer(&mut self) {
            self.s.driver_event(json!({"result": {}})).unwrap();
        }
        fn errors(&mut self) -> Vec<String> {
            let mut out = Vec::new();
            while let Ok(Message::Text(t)) = self.rx.try_recv() {
                let v: V = serde_json::from_str(&t).unwrap();
                if let Some(e) = v["error"].as_str() {
                    out.push(e.to_owned());
                }
            }
            out
        }
        fn actions(&mut self) -> usize {
            std::iter::from_fn(|| self.pipe.try_recv().ok())
                .filter(|v| v.get("action").is_some())
                .count()
        }
        /// An agent that has inspected and holds a fresh ticket.
        fn inspected() -> Self {
            let mut b = Self::new(Role::Agent, 4096);
            b.send(json!({"id": 1, "op": "inspect"}));
            b.answer();
            b.actions();
            b.errors();
            b
        }
    }
    impl Drop for Bench {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    fn json() -> impl Strategy<Value = V> {
        let leaf = prop_oneof![
            Just(V::Null),
            any::<bool>().prop_map(V::from),
            any::<i64>().prop_map(V::from),
            any::<f64>().prop_map(|f| json!(f)),
            ".{0,12}".prop_map(V::from),
        ];
        leaf.prop_recursive(3, 24, 4, |inner| {
            prop_oneof![
                prop::collection::vec(inner.clone(), 0..4).prop_map(V::from),
                prop::collection::btree_map("[a-z]{1,8}", inner, 0..4)
                    .prop_map(|m| V::Object(m.into_iter().collect())),
            ]
        })
    }

    /// One script line of the fuzz harness, biased toward messages the actor understands.
    fn line() -> impl Strategy<Value = Vec<u8>> {
        // Two slots and mostly current epochs and tickets, so random scripts reach admitted
        // mutations, queued inputs and parked handoffs, not only rejections.
        let ops = prop_oneof![
            4 => Just("inspect"),
            3 => Just("click"),
            2 => Just("take"),
            2 => Just("handoff"),
            2 => Just("release"),
            2 => Just("point"),
            2 => Just("looking"),
            1 => prop::sample::select(vec![
                "screenshot", "tab", "device_approval", "check_resume", "status", "ack", "bogus",
            ]),
        ];
        let current = || prop::bool::weighted(0.9);
        let request = (ops, current(), current(), any::<bool>(), json(), 0..4u8).prop_map(
            |(op, epoch, ticket, wait, junk, purpose)| {
                let mut a = json!({"id": 1, "op": op, "wait": wait, "watch": wait, "on": wait});
                a["epoch"] = if epoch { json!("$E") } else { junk.clone() };
                a["ticket"] = if ticket { json!("$T") } else { junk.clone() };
                match purpose {
                    0 => {}
                    1 => a["purpose"] = json!("authentication"),
                    2 => a["purpose"] = json!("other"),
                    _ => a["purpose"] = junk,
                }
                a.to_string()
            },
        );
        let driver = prop_oneof![
            4 => Just(r#"{"result":{}}"#.to_owned()),
            3 => Just(r#"{"dispatch":"$O"}"#.to_owned()),
            1 => Just(r#"{"error":"Driver failed"}"#.to_owned()),
            1 => Just(r#"{"error":true,"refused":"Target moved"}"#.to_owned()),
            1 => Just(r#"{"changed":true}"#.to_owned()),
            1 => Just(r#"{"policy":{"operation":"$O","class":"input"}}"#.to_owned()),
            1 => Just(r#"{"requests":[{"class":"read","count":2}],"missed":1}"#.to_owned()),
            1 => Just(r#"{"frame":"AA==","epoch":"$E","tabs":[]}"#.to_owned()),
            1 => json().prop_map(|v| v.to_string()),
        ];
        let slot = 0..2u8;
        let role = prop_oneof![2 => Just(b'a'), 2 => Just(b'v'), 1 => Just(b'p')];
        prop_oneof![
            2 => (role, slot.clone()).prop_map(|(c, s)| vec![c, s]),
            1 => slot.clone().prop_map(|s| vec![b'g', s]),
            8 => (slot.clone(), request).prop_map(|(s, r)| [vec![b'r', s], r.into_bytes()].concat()),
            1 => (slot.clone(), json()).prop_map(|(s, v)| [vec![b'r', s], v.to_string().into_bytes()].concat()),
            1 => (slot, ".{0,8}").prop_map(|(s, t)| [vec![b'r', s], t.into_bytes()].concat()),
            6 => driver.prop_map(|d| [b"d0".to_vec(), d.into_bytes()].concat()),
            1 => Just(b"x0".to_vec()),
        ]
    }

    #[test]
    fn scripts_reach_a_hidden_viewer() {
        let mut h = Harness::default();
        h.run(include_bytes!("../fuzz/seeds/actor/hidden"));
        assert!(h.hid);
    }

    proptest! {
        #![proptest_config(ProptestConfig {
            cases: setting("P4_CASES", 1000) as u32,
            failure_persistence: None,
            ..ProptestConfig::default()
        })]

        /// No peer message stops the service, and the P4 safety properties hold after each.
        #[test]
        fn peer_input_keeps_the_actor_safe(script in prop::collection::vec(line(), 1..60)) {
            let mut h = Harness::default();
            for l in &script {
                if !h.line(l) {
                    break;
                }
            }
        }

        /// Only the string the last inspect issued admits a mutation.
        #[test]
        fn only_the_issued_ticket_admits_a_mutation(ticket in json()) {
            let mut b = Bench::inspected();
            prop_assume!(ticket != b.s.last["next"]);
            b.send(json!({"id": 2, "op": "click", "ticket": ticket}));
            prop_assert_eq!(b.actions(), 0);
            prop_assert_eq!(b.errors(), ["Stale ticket. Inspect, then pass last.next as the ticket."]);
        }

        /// A handoff purpose is absent or one of three strings.
        #[test]
        fn handoff_purpose_is_validated(purpose in prop_oneof![
            json(),
            prop::sample::select(vec!["authentication", "verification", "question"]).prop_map(V::from),
        ]) {
            let mut b = Bench::inspected();
            let valid = matches!(purpose.as_str(), Some("authentication" | "verification" | "question"));
            b.send(json!({"id": 2, "op": "handoff", "purpose": purpose}));
            prop_assert_eq!(b.s.control == Control::Paused, valid);
            prop_assert_eq!(b.errors().is_empty(), valid);
        }

        /// A controlling viewer can queue at most 128 inputs behind its action in flight.
        #[test]
        fn queued_inputs_are_capped(n in 0..300usize) {
            let mut b = Bench::new(Role::Viewer, 4096);
            b.send(json!({"id": 0, "op": "take"}));
            b.send(json!({"id": 0, "op": "point"}));
            b.errors();
            for i in 0..n {
                b.send(json!({"id": i, "op": "point"}));
            }
            prop_assert_eq!(b.s.keys.len(), n.min(128));
            prop_assert_eq!(b.errors().len(), n.saturating_sub(128));
        }

        /// Watchers get the last 64 transitions plus the cursor before them.
        #[test]
        fn history_keeps_64_transitions(n in 0..100usize) {
            let mut b = Bench::new(Role::Viewer, 4096);
            for _ in 0..n {
                b.s.change(Control::Paused, "handoff").unwrap();
            }
            prop_assert_eq!(b.s.history.len(), (n + 1).min(65));
        }

        /// A peer that stops reading loses its replies; the service never blocks or stops.
        #[test]
        fn a_slow_peer_is_cut_off(capacity in 1..8usize, n in 0..20usize) {
            let mut b = Bench::new(Role::Agent, capacity);
            for i in 0..n {
                b.send(json!({"id": i, "op": "status"}));
            }
            let mut got = 0;
            while b.rx.try_recv().is_ok() {
                got += 1;
            }
            prop_assert_eq!(got, n.min(capacity));
            prop_assert_eq!(b.rx.is_closed(), n > capacity);
        }
    }
}
