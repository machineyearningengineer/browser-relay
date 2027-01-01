//! One actor owns each browser. Never await a network peer inside the actor.
use anyhow::{Context, Result, bail};
use base64::{Engine, engine::general_purpose::STANDARD};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value as V, json};
use std::{
    collections::{HashMap, VecDeque},
    fs,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::{UnixListener, UnixStream},
    process::Command,
    sync::mpsc::{self, Sender},
    time::timeout,
};
use tokio_tungstenite::{
    accept_hdr_async_with_config,
    tungstenite::{
        Message,
        handshake::server::{Request, Response},
        protocol::WebSocketConfig,
    },
};
use uuid::Uuid;
// Used by the built-in provider and the recorder.
#[cfg_attr(not(test), allow(dead_code))]
mod policy;
// The built-in provider, and the relay host's side of the channel to it. A
// session with nobody to revoke by hand and no page requests yet leaves some
// of the provider to its tests and the shared suite.
#[cfg(not(fuzzing))]
mod devices;
#[cfg(not(fuzzing))]
mod host;
#[cfg(not(fuzzing))]
#[allow(dead_code)]
mod provider;
/// For the fuzzed actor, which has no keys: the class alone decides, and an
/// action the driver said nothing about goes ahead as if not enforced.
#[cfg(fuzzing)]
mod host {
    use super::{Bound, V};
    use std::path::Path;
    pub struct Operation<'a> {
        pub id: &'a str,
        pub ticket: &'a str,
        pub epoch: u64,
        pub op: &'a str,
        pub said: &'a V,
    }
    #[derive(Clone)]
    pub struct Question {
        pub request_id: String,
        pub until_ms: u64,
        pub stands: bool,
        pub latch: bool,
    }
    impl Question {
        pub fn undecided(_: u64) -> Self {
            unreachable!("the fuzzed actor has no latch")
        }
        pub fn shown(&self, agent: Option<&str>, op: &str, class: &V, site: &V) -> V {
            super::json!({"step":self.request_id,"until":self.until_ms,"agent":agent,
                "op":op,"class":class,"site":site,"stands":self.stands})
        }
    }
    pub const LATER: &str = "";
    pub const SILENT: &str = "";
    pub const UNANSWERED: &str = "";
    pub const ENDED: &str = "";
    pub const SAID_NO: &str = "";
    pub enum Ruling {
        Allow,
        Ask(Question),
        Refuse(&'static str),
        // The fuzzed actor has no latch.
        #[allow(dead_code)]
        Later,
    }
    pub struct Captured<'a> {
        pub site: Option<&'a str>,
        pub needed: bool,
    }
    #[derive(Clone, Copy)]
    pub struct Level;
    pub struct Judge;
    pub fn answers(_: &Path, _: Option<&str>) -> bool {
        true
    }
    pub fn origin(_: &str) -> Option<String> {
        None
    }
    pub fn enforced(_: &Path) -> Option<Result<Level, &'static str>> {
        Some(Ok(Level))
    }
    impl Judge {
        pub fn open(_: &Path) -> anyhow::Result<Self> {
            Ok(Self)
        }
        pub fn ask(&mut self, o: &Operation<'_>, _: &Bound, _: Level, _: u64) -> Ruling {
            let _ = (o.ticket, o.epoch, o.op);
            match o.said["class"].as_str() {
                None | Some("read") => Ruling::Allow,
                Some("submit") => Ruling::Ask(Question {
                    request_id: format!("rq-{}", o.id),
                    until_ms: u64::MAX,
                    stands: false,
                    latch: false,
                }),
                _ => Ruling::Refuse("no"),
            }
        }
        pub fn answer(
            &mut self,
            _: &Operation<'_>,
            _: &Question,
            yes: bool,
            _: Option<&str>,
            _: u64,
        ) -> bool {
            yes
        }
        pub fn read(
            &mut self,
            _: &str,
            _: &str,
            _: u64,
            captured: &[Captured<'_>],
            _: (&Bound, Level),
            _: u64,
        ) -> Result<Vec<bool>, &'static str> {
            Ok(captured
                .iter()
                .map(|c| c.needed || c.site.is_some())
                .collect())
        }
        pub fn reading(&self, _: u64) -> Option<V> {
            None
        }
        pub fn answer_read(&mut self, _: &str, _: bool, _: Option<&str>, _: u64) -> Option<bool> {
            None
        }
        pub fn forget_reads(&mut self) {}
    }
}
// Counts what the policy would decide. Nothing is enforced yet.
#[cfg(not(fuzzing))]
mod drove;
#[cfg(not(fuzzing))]
mod reader;
#[cfg(not(fuzzing))]
mod record;
// Built-in grants and the lease channel (SEAM C0, C1). Not part of the fuzzed actor.
#[cfg(not(fuzzing))]
mod grants;
#[cfg(not(fuzzing))]
mod sites;
// SEAM's agent handshake on agent.sock. The fuzz build drives the actor
// alone, so there every agent connection is bound as before grants.
#[cfg(not(fuzzing))]
mod handshake;
// The channel to latch, where a person had latch decide instead of the
// built-in provider. The fuzzed actor never has one.
#[cfg(not(fuzzing))]
mod latch;
#[cfg(fuzzing)]
mod latch {
    use std::{path::Path, sync::Arc};
    pub enum Wire {}
    pub struct Latch;
    impl Latch {
        pub fn open(_: &Path) -> anyhow::Result<Option<Arc<Self>>> {
            Ok(None)
        }
    }
    pub async fn connect(_: Arc<Latch>, _: super::Sender<Wire>) {}
}
// Logins that people's devices sync to this host (SEAM C2). The fuzzed actor
// has none.
#[cfg(not(fuzzing))]
mod logins;
#[cfg(not(fuzzing))]
mod sync;
#[cfg(fuzzing)]
mod sync {
    pub enum Order {}
}
#[cfg(not(fuzzing))]
mod vault;
// The password store helper. Not part of the fuzzed actor (fuzz/ builds this
// file without the store's dependencies).
mod oplog;
// The Identity's own passkeys, which an agent signs in with.
#[cfg(not(fuzzing))]
mod passkey;
#[cfg(not(fuzzing))]
mod secret;
type Id = u64;
#[derive(Clone, Copy, PartialEq)]
enum Role {
    Agent,
    Viewer,
    Approver,
}
struct Peer {
    role: Role,
    tx: Sender<Message>,
    sent: u64,
    waiting: bool,
    watch: bool,
    // Its page is in the background, so nobody sees what it is sent.
    hidden: bool,
    // The lease and grant an agent proved; none outside an account directory.
    bound: Option<Bound>,
    // The paired device a viewer connection is for, or that it is for none;
    // nothing if it did not say.
    from: Option<String>,
}
enum Event {
    Join(Id, Peer),
    Request(Id, V),
    /// Its lease or grant no longer holds, as its heartbeat found.
    Ended(Id),
    Gone(Id),
    /// The store of secrets answered about a passkey.
    #[cfg(not(fuzzing))]
    Passkey(passkey::Kept),
    /// The page reader is done (src/reader.rs).
    #[cfg(not(fuzzing))]
    Read(reader::Done),
}
/// The grants lock, held shared while a revoke must wait; none without grants.
type Hold = Option<fs::File>;
/// Whether `tag` is what SEAM calls a `CallerTag`. The fuzzed actor builds
/// without the contract's own check, which a test holds this to.
fn is_caller_tag(tag: &str) -> bool {
    tag.len() <= 128
        && tag.starts_with(|c: char| c.is_ascii_alphanumeric())
        && tag
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}
/// What an agent hears when its grant or lease ended on an open connection.
const NOT_GRANTED: &str = "Not granted now: this agent's grant or lease ended. Connect again; if that is refused, run browser-relay grants on the browser host.";
/// The agent a client says it speaks for, from `BROWSER_RELAY_AGENT`: a
/// label, only recorded. The lease names the agent (src/handshake.rs).
const AGENT_HEADER: &str = "x-browser-relay-agent";
/// Which paired device a viewer connection is for, as view.ts checked it.
const DEVICE_HEADER: &str = "x-browser-relay-device";
async fn connection(
    stream: UnixStream,
    id: Id,
    role: Role,
    events: Sender<Event>,
    dir: PathBuf,
    epochs: Arc<AtomicU64>,
    latch: Option<Arc<latch::Latch>>,
) -> Result<()> {
    let cfg = WebSocketConfig::default()
        .max_message_size(Some(131072))
        .max_frame_size(Some(131072));
    let mut agent = None;
    let mut from = None;
    // Grants live in the account directory: a session outside one, such as
    // a test's or an embedder's, has none to check and no handshake.
    let enforced =
        role == Role::Agent && dir.parent().is_some_and(|a| a.ends_with(".browser-relay"));
    let named = |request: &Request, mut response: Response| {
        let header = |name| request.headers().get(name).and_then(|v| v.to_str().ok());
        agent = header(AGENT_HEADER).map(String::from);
        from = match role {
            Role::Agent => None,
            Role::Viewer => header(DEVICE_HEADER).and_then(host::origin),
            // It never serves a paired device.
            Role::Approver => host::origin("viewer"),
        };
        // A client that knows the handshake waits for hello.
        if enforced {
            response
                .headers_mut()
                .insert(SEAM_HEADER, SEAM_GENERATION.parse().expect("header"));
            #[cfg(not(fuzzing))]
            if latch.is_some() {
                let latch = "latch".parse().expect("header");
                response.headers_mut().insert(handshake::PROVIDER, latch);
                if let Some(identity) = grants::identity(&dir).ok().and_then(|i| i.parse().ok()) {
                    response.headers_mut().insert(handshake::IDENTITY, identity);
                }
            }
        }
        Ok(response)
    };
    let mut socket = timeout(
        Duration::from_secs(5),
        accept_hdr_async_with_config(stream, named, Some(cfg)),
    )
    .await??;
    // Recorded at connect, before the handshake, so `grants` lists an agent
    // it turns away; then hourly while connected, so a watcher that stays
    // connected for weeks still counts as seen. Written before the
    // connection joins: an upgrade that follows never misses it.
    let mut recorded = std::time::Instant::now();
    if role == Role::Agent {
        record_agent(dir.clone(), agent.clone(), false).await;
    }
    // An agent proves a lease before anything else (src/handshake.rs); the
    // lease, not the header, names it from here on.
    let bound = if enforced {
        let epoch = epochs.load(Ordering::SeqCst);
        match handshake(&mut socket, &dir, latch, id, epoch).await? {
            Some(bound) => {
                agent = Some(bound.agent.clone());
                Some(bound)
            }
            None => return Ok(()),
        }
    } else {
        None
    };
    // Whether this connection sent anything but `status` (which also
    // subscribes to events): such an agent needs `act`, not only `observe`.
    let mut acted = false;
    let (tx, mut rx) = mpsc::channel(32);
    events
        .send(Event::Join(
            id,
            Peer {
                role,
                tx,
                sent: 0,
                waiting: false,
                watch: false,
                hidden: false,
                bound: bound.clone(),
                from,
            },
        ))
        .await?;
    // The handshake has just checked the lease, so the first beat is one
    // period away.
    let period = Duration::from_secs(6);
    let mut heartbeat = tokio::time::interval_at(tokio::time::Instant::now() + period, period);
    let mut alive = true;
    loop {
        tokio::select! {
            _=heartbeat.tick()=>{
                if !alive {break}
                // A revoked, replaced or expired grant, or an expired lease,
                // ends the connection (SEAM C5) once the actor, which knows
                // what it still waits for, agrees; then `rx` closes.
                if let Some(b) = &bound && !holds(b, &dir).await {
                    events.send(Event::Ended(id)).await?;
                }
                if role == Role::Agent && recorded.elapsed() >= Duration::from_secs(3600) {
                    recorded = std::time::Instant::now();
                    record_agent(dir.clone(), agent.clone(), acted).await;
                }
                alive=false;
                timeout(Duration::from_secs(5),socket.send(Message::Ping(Default::default()))).await??;
            },
            msg=socket.next()=>match msg{
                Some(Ok(Message::Text(s)))=>{
                    let request: V = serde_json::from_str(&s)?;
                    // Recorded before the operation reaches the browser, so it
                    // can never run unrecorded; a failed write is tried again
                    // with the next such frame. An observing agent that asks
                    // to act is recorded too, so `grants` says it needs act.
                    if role == Role::Agent && !acted && request["op"] != "status" {
                        acted = record_agent(dir.clone(), agent.clone(), true).await;
                    }
                    // An observing agent has status and its events only.
                    if let Some(b) = bound.as_ref().filter(|b| !b.act) && request["op"] != "status" {
                        let refused = json!({"id": request["id"], "error": format!(
                            "{} may only observe here: its grant has no act. On the browser host, run browser-relay grants",
                            b.agent)});
                        timeout(Duration::from_secs(5), socket.send(text(refused))).await??;
                        continue
                    }
                    events.send(Event::Request(id,request)).await?
                },
                Some(Ok(Message::Pong(_)))=>alive=true,
                Some(Ok(Message::Ping(_)))=>continue,
                _=>break,
            },
            out=rx.recv()=>match out{
                Some(msg)=>timeout(Duration::from_secs(5),socket.send(msg)).await??,
                None=>break
            }
        }
    }
    Ok(())
}
fn bind(dir: &Path, name: &str) -> Result<UnixListener> {
    let path = dir.join(name);
    if path.exists() {
        fs::remove_file(&path)?
    }
    let listener = UnixListener::bind(&path)?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    Ok(listener)
}
#[derive(Clone, Copy, PartialEq, Debug)]
enum Control {
    Agent,
    Human(Id),
    Paused,
}
/// What the receipts to latch need beyond the operation log.
#[cfg(not(fuzzing))]
#[derive(Default)]
struct Owed {
    /// The approval the action in flight uses, and why it is refused.
    approval: Option<String>,
    why: Option<&'static str>,
    /// When each was last sent on this channel.
    sent: HashMap<String, u64>,
}
/// How long latch has to ack a receipt before it is sent again, and how many
/// go at a time.
#[cfg(not(fuzzing))]
const RESEND_MS: u64 = 30_000;
#[cfg(not(fuzzing))]
const RECEIPTS: usize = 16;

/// A login on its way in or out of the browser, while agents wait.
#[cfg(not(fuzzing))]
struct Moving {
    /// Who hears that the browser is at rest, until then.
    ready: Option<tokio::sync::oneshot::Sender<bool>>,
    must: bool,
    until: std::time::Instant,
    /// People who asked for control meanwhile, each once. The first still here
    /// gets it right after, and the others hear that they did not.
    asked: Vec<(Id, V)>,
}

/// An action held before its first input while a person is asked about it.
struct Asked {
    question: host::Question,
    /// What the driver said the action is. It must say the same again.
    said: V,
    approved: bool,
    // Where it was approved.
    from: Option<String>,
}
impl Asked {
    /// One latch has yet to decide, which nobody can be shown.
    fn undecided(&self) -> bool {
        self.question.latch && self.question.request_id.is_empty()
    }
}
struct Pending {
    peer: Id,
    // Who sent it, fixed when admitted: the sender may be gone by the reply.
    human: bool,
    request: V,
    epoch: String,
    op: String,
    // The policy let the agent have what the driver captured.
    read: bool,
}
struct Session {
    dir: PathBuf,
    control: Control,
    epoch: String,
    driver: Option<Id>,
    parked: Option<(Id, V)>,
    observed: bool,
    peers: HashMap<Id, Peer>,
    pending: Option<Pending>,
    keys: VecDeque<(Id, V)>,
    frame: Option<(V, Message)>,
    number: u64,
    pipe: Sender<V>,
    // The latest operation's receipt, as status reports it.
    last: V,
    log: oplog::Log,
    // The driver asks before an agent action's first input (`dispatch`), so
    // `dispatching` is recorded at that moment, not when the action is sent.
    dispatch: bool,
    // It holds what pages ask for by themselves until this answers.
    guards: bool,
    // A person can use the browser's own window.
    visible: bool,
    /// The driver cannot show a person the page.
    blind: bool,
    // What it was last told: whether to, and whether an agent drove last.
    #[cfg(not(fuzzing))]
    guarded: Option<(bool, bool)>,
    // The last action of the agent that drove last, which covers what its tab
    // then asks of that site.
    #[cfg(not(fuzzing))]
    acted: Option<latch_seam::page::LastAction>,
    // The setting could not be read when last looked at.
    #[cfg(not(fuzzing))]
    damaged: bool,
    ops: Vec<String>,
    engine: String,
    supported_keys: Option<Vec<String>>,
    slot: Option<usize>,
    purpose: Option<String>,
    // The tag events carry from a handoff through its handback.
    acp_session: Option<String>,
    // The tag of the agent's newest call, as SEAM's `CallerMeta`.
    caller: Option<V>,
    history: VecDeque<V>,
    // Viewers keep the picture through an agent's handoff, never after a human's.
    preview: bool,
    // How many times the epoch rotated: SEAM's `welcome` carries the epoch
    // as a number, and the epoch itself is a UUID. Only read outside.
    epochs: Arc<AtomicU64>,
    // Counts what the policy would decide; set by `serve`.
    #[cfg(not(fuzzing))]
    record: Option<record::Recorder>,
    // Who drove last, connected or not: whose the page's requests are.
    // Saved, so a restart keeps it. Only the recorder uses it.
    #[cfg(not(fuzzing))]
    drove: drove::Drove,
    // Whether the driver has classified the action now in flight.
    classed: bool,
    // Opened at the first action an enforced policy judges.
    judge: Option<host::Judge>,
    // The question the action in flight waits on.
    asked: Option<Asked>,
    // Content the driver captured, and requests of a page's, that wait for
    // latch to decide.
    reading: Option<V>,
    #[cfg(not(fuzzing))]
    paging: Vec<V>,
    // latch, where a person had it decide, the channel to it while there is
    // one, and what was last said about why nothing is allowed.
    latch: Option<Arc<latch::Latch>>,
    #[cfg(not(fuzzing))]
    wire: Option<Sender<V>>,
    #[cfg(not(fuzzing))]
    told: Option<&'static str>,
    #[cfg(not(fuzzing))]
    owed: Owed,
    // Login sync, in an account directory, what it asked of the driver, and
    // whether it has the browser now.
    #[cfg(not(fuzzing))]
    sync: Option<Arc<sync::Sync>>,
    #[cfg(not(fuzzing))]
    asks: HashMap<u64, tokio::sync::oneshot::Sender<V>>,
    #[cfg(not(fuzzing))]
    moving: Option<Moving>,
    #[cfg(not(fuzzing))]
    passkeys: passkey::Desk,
    #[cfg(not(fuzzing))]
    reader: Option<reader::Reader>,
    // When an agent or a person last did something here.
    touched: Option<std::time::Instant>,
    // What this install was at start, and its `current` link, when a
    // supervisor would start the build the link names now.
    install: Option<(Option<PathBuf>, PathBuf)>,
}
/// Whether an action may be dispatched.
enum Judged {
    Yes,
    Wait,
    No(Option<&'static str>),
}
/// Tells the driver not to act, with a reason for the agent if there is one.
fn refusal(op: &V, why: Option<&str>) -> V {
    let mut v = json!({"dispatch":op,"ok":false});
    if let Some(why) = why {
        v["why"] = json!(why);
    }
    v
}
fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}
fn fresh() -> String {
    Uuid::new_v4().to_string()
}
fn text(msg: V) -> Message {
    Message::Text(msg.to_string().into())
}
impl Session {
    fn new(dir: PathBuf, pipe: Sender<V>, ops: Vec<String>) -> Result<Self> {
        // An action cut off in `dispatching` is now `unknown`, and the agent
        // stays out until a person has looked: the marker keeps that across
        // another restart.
        let marker = dir.join("paused");
        let (log, _) = oplog::Log::open(&dir, || {
            // Durable before the outcome is written, so a crash in between
            // still finds the operation cut off, or the marker.
            fs::File::create(&marker)?.sync_all()?;
            fs::File::open(&dir)?.sync_all()?;
            Ok(())
        })?;
        let last = log.last().map_or(V::Null, |v| {
            json!({"ticket":v["ticket"],"state":oplog::legacy(v["state"].as_str().unwrap_or("")),
                "operation_id":v["operation_id"]})
        });
        let control = if dir.join("paused").exists() {
            Control::Paused
        } else {
            Control::Agent
        };
        Ok(Self {
            #[cfg(not(fuzzing))]
            passkeys: passkey::Desk::new(&dir),
            #[cfg(not(fuzzing))]
            reader: None,
            dir,
            control,
            epoch: fresh(),
            driver: None,
            parked: None,
            observed: false,
            peers: HashMap::new(),
            pending: None,
            keys: VecDeque::new(),
            frame: None,
            number: 0,
            pipe,
            last,
            log,
            dispatch: false,
            guards: false,
            visible: false,
            blind: false,
            #[cfg(not(fuzzing))]
            guarded: None,
            #[cfg(not(fuzzing))]
            acted: None,
            #[cfg(not(fuzzing))]
            damaged: false,
            ops,
            engine: "custom".into(),
            supported_keys: None,
            slot: None,
            purpose: None,
            acp_session: None,
            caller: None,
            history: VecDeque::from([json!({"eventId":fresh()})]),
            preview: false,
            epochs: Arc::default(),
            #[cfg(not(fuzzing))]
            record: None,
            #[cfg(not(fuzzing))]
            drove: Default::default(),
            classed: false,
            judge: None,
            asked: None,
            reading: None,
            #[cfg(not(fuzzing))]
            paging: vec![],
            latch: None,
            #[cfg(not(fuzzing))]
            wire: None,
            #[cfg(not(fuzzing))]
            told: None,
            #[cfg(not(fuzzing))]
            owed: Owed::default(),
            #[cfg(not(fuzzing))]
            sync: None,
            #[cfg(not(fuzzing))]
            asks: HashMap::new(),
            #[cfg(not(fuzzing))]
            moving: None,
            touched: None,
            install: None,
        })
    }
    /// Nothing a person or agent holds would be lost by a restart: agent control with no
    /// action in flight, no question open, nobody connected but watchers, who reconnect,
    /// and nothing done for `quiet`. An agent's adapter watches while it works, so between two of its
    /// calls only the time since the last tells it from one that is done.
    fn idle(&self, quiet: Duration) -> bool {
        #[cfg(not(fuzzing))]
        if self.passkeys.busy() {
            return false;
        }
        self.touched.is_none_or(|t| t.elapsed() >= quiet)
            && self.control == Control::Agent
            && self.pending.is_none()
            && self.parked.is_none()
            && self.peers.values().all(|p| p.watch)
            && self.question().is_null()
            && !self.is_moving()
    }
    #[cfg(not(fuzzing))]
    fn is_moving(&self) -> bool {
        self.moving.is_some() || self.sync.as_ref().is_some_and(|s| !s.idle())
    }
    #[cfg(fuzzing)]
    fn is_moving(&self) -> bool {
        false
    }
    /// What login sync asks (src/sync.rs).
    #[cfg(not(fuzzing))]
    fn order(&mut self, order: sync::Order) -> Result<()> {
        match order {
            sync::Order::Hold { must, ready } => {
                self.moving = Some(Moving {
                    ready: Some(ready),
                    must,
                    until: std::time::Instant::now() + sync::PATIENCE,
                    asked: vec![],
                });
                // What must go does not wait for a question to be answered, and an
                // agent hears nothing of what it was still doing under it.
                if must && self.pending.as_ref().is_some_and(|p| !p.human) {
                    self.rotate()?;
                }
                self.rest()?;
            }
            sync::Order::Ask { ask, told } => {
                self.asks.insert(ask["id"].as_u64().unwrap_or(0), told);
                self.pipe.try_send(json!({"login":ask}))?;
            }
            sync::Order::Free => {
                // It was good when they asked. The move changed it since, and the
                // first to get control changes it again.
                let epoch = json!(self.epoch);
                for (id, mut a) in self.moving.take().map(|m| m.asked).unwrap_or_default() {
                    a["epoch"] = epoch.clone();
                    self.request(id, a)?;
                }
                self.notify();
            }
            sync::Order::Latch(frame) => {
                if self.wire.is_some() {
                    self.wire_out(frame);
                }
            }
        }
        Ok(())
    }
    /// Gives login sync the browser once nothing is happening in it. A login
    /// does not come in under a person's hands; one that must go does not wait.
    #[cfg(not(fuzzing))]
    fn rest(&mut self) -> Result<()> {
        let person = matches!(self.control, Control::Human(_));
        let busy = self.pending.is_some();
        let Some(m) = self.moving.as_mut().filter(|m| m.ready.is_some()) else {
            return Ok(());
        };
        let late = std::time::Instant::now() >= m.until;
        let go = if m.must {
            !busy || late
        } else {
            !busy && !person
        };
        if !go && (m.must || !(late || person)) {
            return Ok(());
        }
        let ready = m.ready.take();
        if go && !person {
            // What the agent saw was read under the login before.
            self.rotate()?;
        }
        if let Some(ready) = ready {
            let _ = ready.send(go);
        }
        Ok(())
    }
    /// A newer install waits for this service to be idle. Only a change after
    /// start counts, so a service run from an older package never loops.
    fn superseded(&self) -> bool {
        self.install.as_ref().is_some_and(|(started, current)| {
            fs::canonicalize(current).is_ok_and(|now| Some(&now) != started.as_ref())
        })
    }
    fn mode(&self) -> &'static str {
        match self.control {
            Control::Agent => "agent",
            Control::Human(_) => "human",
            Control::Paused => "paused",
        }
    }
    fn status(&self) -> V {
        // The session name is the browser identity a remote agent sees through duplex.
        // Bump protocol only for a change older peers cannot read.
        let identity = self.dir.file_name().and_then(|n| n.to_str()).unwrap_or("");
        let mut status = json!({"protocol":1,"identity":identity,"engine":self.engine,"slot":self.slot,"epoch":self.epoch,"mode":self.mode(),"purpose":self.purpose,"busy":self.pending.is_some(),"last":self.reported(),"operations":self.ops,"policy":self.policy()});
        if self.latch.is_some() {
            status["provider"] = json!("latch");
        }
        #[cfg(not(fuzzing))]
        if let Some(sync) = &self.sync {
            status["sync"] = json!(sync.switch());
        }
        #[cfg(not(fuzzing))]
        if let Some(told) = self.passkeys.told() {
            status["passkey"] = told;
        }
        #[cfg(not(fuzzing))]
        if let Some(reader) = self.reading_pages() {
            status["reader"] = json!(reader);
        }
        if self.blind {
            status["no_view"] = json!(true);
        }
        status
    }
    /// The level the policy is enforced at, `None` where it only records, or
    /// why nothing is allowed.
    fn enforced(&self) -> Option<Result<Level, &'static str>> {
        let set = host::enforced(&self.dir)?;
        Some(match self.blocked() {
            Some(why) => Err(why),
            None => set,
        })
    }
    /// Why nothing an agent does may be admitted now, whatever it is: latch
    /// decides here and cannot, or who decides changed since the start.
    fn blocked(&self) -> Option<&'static str> {
        #[cfg(not(fuzzing))]
        return match &self.latch {
            Some(latch) => latch.blocked(handshake::uptime_ms()),
            None => latch::setting(&self.dir).map(|_| latch::CHANGED),
        }
        .or_else(|| self.sync.as_ref().and_then(|s| s.blocked()));
        #[cfg(fuzzing)]
        None
    }
    /// What the connection to latch brought.
    #[cfg(not(fuzzing))]
    fn wired(&mut self, wire: latch::Wire) -> Result<()> {
        let Some(latch) = self.latch.clone() else {
            return Ok(());
        };
        match wire {
            latch::Wire::Up(tx) => {
                self.wire = Some(tx);
                self.owed.sent.clear();
                latch.up(handshake::uptime_ms());
            }
            latch::Wire::Down => {
                self.unwire();
            }
            // One read before the channel was ended here.
            latch::Wire::Line(_) if self.wire.is_none() => {}
            latch::Wire::Line(line) => {
                let was = latch.proven();
                let out = latch.line(&line, now_ms(), handshake::uptime_ms());
                // First, so nothing goes on with what a removed device sent.
                if let Some(sync) = &self.sync {
                    sync.removed(&out.removed)?;
                    if let Some(kid) = &out.granted {
                        sync.granted(kid);
                    }
                }
                for frame in out.send {
                    self.wire_out(frame);
                }
                if out.close {
                    self.unwire();
                }
                if !was && latch.proven() {
                    self.ask_latch()?;
                }
                if out.revoked {
                    self.cut()?;
                }
                if let Some(said) = out.said {
                    self.heard(said)?;
                }
                if let Some(a) = self.early_passkey() {
                    self.heard(latch::Said::Passkey(Box::new(a)))?;
                }
            }
        }
        self.reachable()
    }
    /// Ends every connection a revoke covers, at once (SEAM C5).
    #[cfg(not(fuzzing))]
    fn cut(&mut self) -> Result<()> {
        if let Some(judge) = &mut self.judge {
            judge.forget_steps(now_ms());
        }
        let covered: Vec<Id> = self
            .peers
            .iter()
            .filter(|(_, p)| p.bound.as_ref().is_some_and(Bound::revoked))
            .map(|(&id, _)| id)
            .collect();
        for id in covered {
            eprintln!("Browser Relay: latch revoked an agent's lease; closing its connection");
            self.event(Event::Gone(id))?;
        }
        Ok(())
    }
    /// Says once, in the service's log, why latch lets nothing through, and
    /// ends a handshake it does not finish. What waited for latch then is
    /// refused: an answer may have been lost, and nothing is asked again.
    #[cfg(not(fuzzing))]
    fn reachable(&mut self) -> Result<()> {
        let Some(latch) = self.latch.clone() else {
            return Ok(());
        };
        let uptime = handshake::uptime_ms();
        if self.wire.is_some() && latch.stalled(uptime) {
            self.unwire();
        }
        let now = latch.blocked(uptime);
        if now != self.told {
            eprintln!("Browser Relay: {}", now.unwrap_or("latch is connected"));
            self.told = now;
            self.guard()?;
        }
        if now.is_some() {
            if let Some(judge) = &mut self.judge {
                judge.forget_reads();
            }
            if self.asked.is_some() {
                self.unask(now)?;
                self.notify();
            }
        }
        self.resume()
    }
    /// Whether the browser action policy (SEAM C3) is enforced or only counted.
    fn policy(&self) -> &'static str {
        if cfg!(not(fuzzing)) && host::enforced(&self.dir).is_some() {
            "enforced"
        } else {
            "recording"
        }
    }
    /// Why the policy cannot be enforced here: a person can use the browser's
    /// own window, unseen, so their requests would be judged as an agent's; or
    /// the driver does not ask about all it would have to.
    fn unsuited(&self) -> Option<&'static str> {
        if self.visible {
            Some("window")
        } else if !self.guards || !self.dispatch {
            Some("driver")
        } else {
            None
        }
    }
    /// The question that waits for a person, as a viewer or an approval
    /// client shows it. Agents never see it.
    fn question(&self) -> V {
        // First, since a page waits for it.
        #[cfg(not(fuzzing))]
        if let Some(passkey) = self.passkeys.question() {
            return passkey;
        }
        let open = |a: &&Asked| !a.approved && !a.undecided();
        let (Some(asked), Some(p)) = (self.asked.as_ref().filter(open), &self.pending) else {
            // A read does not wait, so its question can outlast it.
            let reading = self.judge.as_ref().and_then(|j| j.reading(now_ms()));
            return reading.unwrap_or(V::Null);
        };
        let agent = self.peers.get(&p.peer).and_then(|p| p.bound.as_ref());
        let agent = agent.map(|b| b.agent.as_str());
        let (class, site) = (&asked.said["class"], &asked.said["site"]);
        asked.question.shown(agent, &p.op, class, site)
    }
    /// The receipt as clients read it: an action not yet dispatched is pending.
    fn reported(&self) -> V {
        let mut last = self.last.clone();
        if last["state"] == "admitted" {
            last["state"] = json!("pending");
        }
        last
    }
    fn send(&mut self, id: Id, msg: Message) {
        if let Some(peer) = self.peers.get_mut(&id)
            && peer.tx.try_send(msg).is_err()
        {
            // Backpressure must never queue an unlimited history for a slow viewer.
            peer.tx = mpsc::channel(1).0;
        }
    }
    fn notify(&mut self) {
        let s = self.status();
        let asks = self.question();
        for (&id, p) in &mut self.peers {
            if p.role == Role::Viewer {
                let mut v = s.clone();
                v["mine"] = json!(self.control == Control::Human(id));
                v["asks"] = asks.clone();
                if !self.blind {
                    // It may say when its page is hidden, and is told when that is known.
                    v["looking"] = json!(true);
                }
                // Only agent actions are a takeover barrier. Human keystrokes serialize.
                // One that waits for a person has not begun.
                v["busy"] = json!(
                    asks.is_null()
                        && self
                            .pending
                            .as_ref()
                            .is_some_and(|a| self.control != Control::Human(a.peer))
                );
                if p.tx.try_send(text(v)).is_err() {
                    p.tx = mpsc::channel(1).0;
                }
            }
        }
    }
    /// Whether anybody who may see the page is looking.
    fn seen(&self) -> bool {
        let sees = |p: &Peer| p.role == Role::Viewer && !p.hidden;
        match self.control {
            Control::Paused => self.preview && self.peers.values().any(sees),
            Control::Agent => self.peers.values().any(sees),
            Control::Human(id) => self.peers.get(&id).is_some_and(sees),
        }
    }
    fn stream(&mut self) -> Result<()> {
        self.frame = None;
        let on = self.seen();
        self.pipe
            .try_send(json!({"stream":on,"epoch":self.epoch}))?;
        Ok(())
    }
    fn rotate(&mut self) -> Result<()> {
        self.epoch = fresh();
        self.epochs.fetch_add(1, Ordering::SeqCst);
        self.observed = false;
        self.keys.clear();
        self.unask(None)?;
        #[cfg(not(fuzzing))]
        self.moved_passkey()?;
        self.notify();
        self.stream()
    }
    /// Notes why the action in flight is refused, for its receipt to latch.
    #[cfg_attr(fuzzing, allow(unused_variables))]
    fn refusing(&mut self, why: Option<&'static str>) {
        #[cfg(not(fuzzing))]
        if self.latch.is_some() && self.owed.why.is_none() {
            let pending = self.pending.as_ref();
            let peer = pending.map(|p| p.peer);
            self.owed.why = Some(if self.control != Control::Agent {
                "takeover"
            } else if pending.is_none_or(|p| p.epoch != self.epoch) {
                "epoch_changed"
            } else if self.blocked().is_some() {
                "provider_unreachable"
            } else if peer.is_none_or(|p| self.granted(p).is_none()) {
                "revoked"
            } else {
                host::reason(why)
            });
        }
    }
    /// What the operation's receipt to latch needs, as it enters `state`.
    #[cfg(not(fuzzing))]
    fn receipt(&mut self, new: bool, state: &str) -> Vec<(&'static str, V)> {
        let Some(latch) = &self.latch else {
            return vec![];
        };
        let mut add = vec![];
        if new {
            self.owed.approval = None;
            self.owed.why = None;
            add.push(("latch", json!(latch.kid())));
            add.push(("epoch", json!(self.epochs.load(Ordering::SeqCst))));
        }
        if let Some(id) = self.owed.approval.take() {
            add.push(("approval_id", json!(id)));
        }
        if state == "refused" {
            add.push(("reason", json!(self.owed.why)));
        }
        add
    }
    #[cfg(fuzzing)]
    fn receipt(&mut self, _: bool, _: &str) -> Vec<(&'static str, V)> {
        vec![]
    }
    /// Sends latch the receipts it has not acked: each once on a channel, and
    /// again if no ack comes. A receipt never runs its action again.
    #[cfg(not(fuzzing))]
    fn receipts(&mut self) {
        let Some(latch) = self.latch.clone().filter(|l| l.proven()) else {
            return;
        };
        let now = handshake::uptime_ms();
        let unacked = self.log.unacked(&latch.kid());
        self.owed
            .sent
            .retain(|id, _| unacked.iter().any(|r| r["operation_id"] == id.as_str()));
        let due: Vec<V> = unacked
            .into_iter()
            .filter(|r| {
                let id = r["operation_id"].as_str().unwrap_or("");
                let at = self.owed.sent.get(id);
                at.is_none_or(|at| now.saturating_sub(*at) >= RESEND_MS)
            })
            .take(RECEIPTS)
            .collect();
        for receipt in due {
            let id = receipt["operation_id"].as_str().unwrap_or("").to_owned();
            self.owed.sent.insert(id, now);
            self.wire_out(json!({"type":"receipt","receipt":receipt}));
        }
    }
    /// Ends the question the action in flight waits on, refusing the action.
    fn unask(&mut self, why: Option<&'static str>) -> Result<()> {
        if self.asked.take().is_some() {
            self.refusing(why);
            let op = &self.last["operation_id"];
            self.pipe.try_send(refusal(op, why))?;
        }
        Ok(())
    }
    /// Checks a waiting question every second: its time runs out, or its
    /// agent's grant ends.
    fn lapse(&mut self) -> Result<()> {
        #[cfg(not(fuzzing))]
        self.lapse_passkey()?;
        let Some(asked) = &self.asked else {
            return Ok(());
        };
        let granted = self
            .pending
            .as_ref()
            .is_some_and(|p| self.granted(p.peer).is_some());
        if granted && now_ms() < asked.question.until_ms {
            return Ok(());
        }
        self.unask(Some(if granted && asked.undecided() {
            host::SILENT
        } else if granted {
            host::UNANSWERED
        } else {
            host::ENDED
        }))?;
        self.notify();
        Ok(())
    }
    /// What waits for a person under this handle, `null` if nothing does.
    #[cfg(not(fuzzing))]
    fn step(&self, id: &str) -> V {
        // Only latch hands these out, so without it nothing has one.
        if self.latch.is_none() {
            return V::Null;
        }
        let now = now_ms();
        let asked = self.question();
        let mut step = if !id.is_empty() && asked["step"] == id {
            asked
        } else {
            let judge = self.judge.as_ref();
            judge.and_then(|j| j.step(id, now)).unwrap_or_default()
        };
        if step.is_object() {
            step["identity"] = json!(self.dir.file_name().map(|n| n.to_string_lossy()));
        }
        step
    }
    /// A person answers the question an action waits on. An approval lets the
    /// driver look again and ask once more; it dispatches nothing itself.
    fn answer(&mut self, id: Id, a: &V) -> Result<()> {
        let key = &a["id"];
        let from = self.peers.get(&id).and_then(|p| p.from.clone());
        if !host::answers(&self.dir, from.as_deref()) {
            self.reject(id, key, "This device is no longer paired");
            return Ok(());
        }
        #[cfg(not(fuzzing))]
        if let Some(yes) = a["approve"].as_bool()
            && let Some(done) = self.answer_passkey(id, &a["step"], yes)
        {
            let approved = done?;
            if yes && !approved {
                self.reject(id, key, "Not approved: the question ran out or changed");
            } else {
                self.reply(id, key, json!({"approved":approved}));
            }
            return Ok(());
        }
        let (Some(asked), Some(pending), Some(yes)) = (
            self.asked.as_mut().filter(|q| {
                !q.approved && !q.question.latch && a["step"] == *q.question.request_id
            }),
            &self.pending,
            a["approve"].as_bool(),
        ) else {
            let read = match (&mut self.judge, a["step"].as_str(), a["approve"].as_bool()) {
                (Some(j), Some(step), Some(yes)) => {
                    j.answer_read(step, yes, from.as_deref(), now_ms())
                }
                _ => None,
            };
            match read {
                Some(approved) => {
                    self.reply(id, key, json!({"approved":approved}));
                    self.notify();
                }
                None if self.question()["latch"] == true => {
                    self.reject(id, key, "latch asks this question. Answer it there")
                }
                None => self.reject(id, key, "This question is no longer open"),
            }
            return Ok(());
        };
        let operation = host::Operation {
            id: self.last["operation_id"].as_str().unwrap_or(""),
            ticket: self.last["ticket"].as_str().unwrap_or(""),
            epoch: self.epochs.load(Ordering::SeqCst),
            op: &pending.op,
            said: &asked.said,
        };
        let approved = self
            .judge
            .as_mut()
            .is_some_and(|j| j.answer(&operation, &asked.question, yes, from.as_deref(), now_ms()));
        if approved {
            asked.approved = true;
            asked.from = from;
            self.pipe
                .try_send(json!({"dispatch":self.last["operation_id"],"again":true}))?;
        } else {
            self.unask(Some(if yes {
                "a person's approval could not be used"
            } else {
                host::SAID_NO
            }))?;
        }
        if yes && !approved {
            self.reject(id, key, "Not approved: the question ran out or changed");
        } else {
            self.reply(id, key, json!({"approved":approved}));
        }
        self.notify();
        Ok(())
    }
    /// Whether the enforced policy lets the action in flight go ahead. The
    /// caller has checked that its agent is granted and in control.
    fn judge(&mut self, said: &V) -> Result<Judged> {
        let asked = self.asked.take();
        if let Some(why) = self.blocked() {
            return Ok(Judged::No(Some(why)));
        }
        let level = match self.enforced() {
            None => return Ok(Judged::Yes),
            Some(Err(why)) => return Ok(Judged::No(Some(why))),
            Some(Ok(level)) => level,
        };
        if let Some(asked) = asked {
            if asked.approved && !host::answers(&self.dir, asked.from.as_deref()) {
                return Ok(Judged::No(Some("the device that approved it was removed")));
            }
            // The approval is for what was described then, and is used up here.
            return Ok(
                if asked.approved && asked.said == *said && now_ms() < asked.question.until_ms {
                    Judged::Yes
                } else {
                    Judged::No(Some("the page changed while a person was asked"))
                },
            );
        }
        if self.opened().is_none() {
            return Ok(Judged::No(Some("the action policy cannot start")));
        }
        let Some(pending) = &self.pending else {
            return Ok(Judged::No(None));
        };
        let Some(bound) = self.peers.get(&pending.peer).and_then(|p| p.bound.clone()) else {
            return Ok(Judged::No(Some(
                "this session has no named agents to judge",
            )));
        };
        let operation = host::Operation {
            id: self.last["operation_id"].as_str().unwrap_or(""),
            ticket: self.last["ticket"].as_str().unwrap_or(""),
            epoch: self.epochs.load(Ordering::SeqCst),
            op: &pending.op,
            said,
        };
        let ruling = self
            .judge
            .as_mut()
            .map(|j| j.ask(&operation, &bound, level, now_ms()));
        Ok(match ruling {
            Some(host::Ruling::Allow) => Judged::Yes,
            Some(host::Ruling::Ask(question)) => {
                self.asked = Some(Asked {
                    question,
                    said: said.clone(),
                    approved: false,
                    from: None,
                });
                Judged::Wait
            }
            Some(host::Ruling::Refuse(why)) => Judged::No(Some(why)),
            Some(host::Ruling::Later) => {
                self.asked = Some(Asked {
                    question: host::Question::undecided(now_ms()),
                    said: said.clone(),
                    approved: false,
                    from: None,
                });
                Judged::Wait
            }
            None => Judged::No(None),
        })
    }
    /// The provider that judges, started when first needed.
    fn opened(&mut self) -> Option<&mut host::Judge> {
        if self.judge.is_none() {
            #[cfg(not(fuzzing))]
            let opened = match &self.latch {
                Some(latch) => host::Judge::latch(&self.dir, latch.key()),
                None => host::Judge::open(&self.dir),
            };
            #[cfg(fuzzing)]
            let opened = host::Judge::open(&self.dir);
            self.judge = opened
                .inspect_err(|e| eprintln!("Browser Relay: the action policy cannot start: {e:#}"))
                .ok();
        }
        #[cfg(not(fuzzing))]
        if let Some(judge) = &mut self.judge {
            judge.caller = self.caller.clone();
        }
        self.judge.as_mut()
    }
    /// A ticket that authorizes nothing: the one last issued or now running.
    fn ticket(&self) -> String {
        ["next", "ticket"]
            .iter()
            .find_map(|k| self.last[k].as_str().map(String::from))
            .unwrap_or_else(fresh)
    }
    /// Which of the sites whose content the driver captured the agent may
    /// have: one answer for each, or why none.
    fn readable(&mut self, sites: &V) -> Result<Vec<bool>, &'static str> {
        let sites = sites.as_array().ok_or("nothing says what was read")?;
        let Some(level) = self.enforced() else {
            return Ok(vec![true; sites.len()]);
        };
        let level = level?;
        let Some((bound, op)) = self
            .pending
            .as_ref()
            .filter(|p| !p.human && p.epoch == self.epoch && self.control == Control::Agent)
            .and_then(|p| Some((self.peers.get(&p.peer)?.bound.clone()?, p.op.clone())))
        else {
            return Err("control changed");
        };
        let _hold = self
            .pending
            .as_ref()
            .and_then(|p| self.granted(p.peer))
            .ok_or("the agent's grant or lease ended")?;
        let ticket = self.ticket();
        let captured: Vec<host::Captured<'_>> = sites
            .iter()
            .map(|s| host::Captured {
                site: s["site"].as_str(),
                needed: s["needed"] == true,
            })
            .collect();
        let op = if matches!(op.as_str(), "inspect" | "screenshot") {
            &op
        } else {
            "read"
        };
        let epoch = self.epochs.load(Ordering::SeqCst);
        let judge = self.opened().ok_or("the action policy cannot start")?;
        judge.read(op, &ticket, epoch, &captured, (&bound, level), now_ms())
    }
    fn change(&mut self, control: Control, reason: &str) -> Result<()> {
        let marker = self.dir.join("paused");
        if control == Control::Agent {
            if self.last["state"] == "pending" {
                self.record("unknown")?;
            }
            if marker.exists() {
                fs::remove_file(marker)?
            }
        } else {
            fs::write(marker, [])?
        }
        if reason != "handoff" {
            self.purpose = None;
        }
        self.control = control;
        self.preview = reason == "handoff";
        #[cfg(not(fuzzing))]
        if matches!(control, Control::Human(_)) {
            self.acted = None;
            self.drove(drove::Drove::Person);
        } else if let drove::Drove::Agent { bound, .. } = &self.drove {
            let bound = bound.clone();
            self.drove(drove::Drove::Agent {
                bound,
                handoff: reason == "handoff",
            });
        }
        self.driver = None;
        if let Some(judge) = &mut self.judge {
            judge.forget_reads();
            #[cfg(not(fuzzing))]
            if control == Control::Agent {
                judge.handed_back();
            }
        }
        self.rotate()?;
        // Retain 64 transitions plus the preceding cursor. No page data or authority.
        let mut event = json!({"eventId":fresh(),"time":SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis(),
           "data":{"mode":self.mode(),"reason":reason}});
        if let Some(purpose) = &self.purpose {
            event["data"]["purpose"] = json!(purpose);
        }
        if let Some(tag) = &self.acp_session {
            event["data"]["acpSession"] = json!(tag);
            if control == Control::Agent {
                self.acp_session = None;
            }
        }
        if self.history.len() == 65 {
            self.history.pop_front();
        }
        let message = text(json!({"transition":event}));
        self.history.push_back(event);
        for peer in self.peers.values_mut().filter(|p| p.watch) {
            if peer.tx.try_send(message.clone()).is_err() {
                peer.tx = mpsc::channel(1).0;
            }
        }
        Ok(())
    }
    fn deliver(&mut self, id: Id) {
        let Some(p) = self.peers.get_mut(&id) else {
            return;
        };
        if p.role != Role::Viewer
            || p.hidden
            || p.waiting
            || p.sent == self.number
            || matches!(self.control,Control::Human(who) if who!=id)
        {
            return;
        }
        if let Some((meta, frame)) = &self.frame
            && p.tx.capacity() >= 2
        {
            p.sent = self.number;
            p.waiting = true;
            let _ = p.tx.try_send(text(meta.clone()));
            let _ = p.tx.try_send(frame.clone());
        }
    }
    fn reply(&mut self, id: Id, key: &V, result: V) {
        self.send(id, text(json!({"id":key,"result":result})))
    }
    fn reject(&mut self, id: Id, key: &V, error: &str) {
        self.send(id, text(json!({"id":key,"error":error})))
    }
    /// Records the agent's operation in the log before the change takes
    /// effect. `admitted` starts an operation; `pending` is `dispatching`, on
    /// disk before any input reaches the page, and starts one too for a
    /// driver that does not ask first.
    fn record(&mut self, state: &str) -> Result<()> {
        // No page contents, selectors, text, credentials or screenshots on disk.
        let ticket = self.last["ticket"].clone();
        let admitted = self.last["state"] == "admitted";
        let new = state == "admitted" || (state == "pending" && !admitted);
        let operation = match self.last["operation_id"].as_str() {
            Some(id) if !new => id.to_owned(),
            _ => fresh(),
        };
        let states: &[&str] = match state {
            "pending" if new => &["admitted", "dispatching"],
            "pending" => &["dispatching"],
            "completed" => &["done"],
            other => &[other],
        };
        let mut add = self.receipt(new, states[states.len() - 1]);
        if new && let Some(caller) = &self.caller {
            add.push(("caller", caller.clone()));
        }
        self.log.record(&operation, &ticket, states, &add)?;
        self.last = json!({"ticket":ticket,"state":state,"operation_id":operation});
        Ok(())
    }
    /// Whether this connection's agent is still granted, read from the
    /// grants now: at admission and again before dispatching (SEAM C5).
    /// The caller keeps the hold until it has recorded what it started, so
    /// a revoke that reported success orders after it, never before.
    fn granted(&self, id: Id) -> Option<Hold> {
        match &self.peers.get(&id)?.bound {
            Some(b) => b.hold(&self.dir),
            None => Some(None),
        }
    }
    /// Whether a connection whose lease or grant ended stays open a while:
    /// its action or read in flight finishes and is reported. If only the
    /// lease ran out, a handoff still waiting for a person does too, and an
    /// observing agent keeps its events: it could only ever ask for status.
    fn keeps(&self, id: Id) -> bool {
        if self
            .pending
            .as_ref()
            .is_some_and(|p| p.peer == id && !p.human)
        {
            return true;
        }
        let waits = self.parked.as_ref().is_some_and(|(peer, _)| *peer == id);
        self.peers.get(&id).is_some_and(|p| {
            p.bound
                .as_ref()
                .is_some_and(|b| (waits || !b.act) && b.grant_live(&self.dir))
        })
    }
    fn request(&mut self, id: Id, mut a: V) -> Result<()> {
        // Correlation only. Never use the tag for control or send it to the
        // driver or a page. One SEAM does not allow is dropped.
        let tag = a.as_object_mut().and_then(|a| a.remove("acpSession"));
        let tag = tag
            .as_ref()
            .and_then(V::as_str)
            .filter(|t| is_caller_tag(t));
        let Some(p) = self.peers.get_mut(&id) else {
            return Ok(());
        };
        let human = p.role != Role::Agent;
        let approver = p.role == Role::Approver;
        let op = a["op"].as_str().unwrap_or("");
        let key = &a["id"];
        if approver && !matches!(op, "status" | "device_approval" | "release" | "answer") {
            self.reject(id, key, "Approval endpoint only");
            return Ok(());
        }
        if op == "ack" && human {
            p.waiting = false;
            self.deliver(id);
            return Ok(());
        }
        if op == "looking" && human {
            // Not while its answers go unread or the driver is behind. A viewer
            // that is cut off connects again.
            if p.tx.is_closed() || self.pipe.capacity() < 32 {
                p.tx = mpsc::channel(1).0;
                return Ok(());
            }
            // A page shown again always gets a picture, the one on hand included.
            // The answer goes first: what was sent before it may be old.
            let hidden = a["on"] == false;
            let before = self.seen();
            if let Some(p) = self.peers.get_mut(&id) {
                p.hidden = hidden;
                p.sent = 0;
            }
            if self.seen() != before {
                self.stream()?;
            }
            self.reply(id, key, json!({"looking":!hidden}));
            self.deliver(id);
            return Ok(());
        }
        if op == "status" {
            let subscribe = !human && a["watch"] == true;
            if subscribe {
                p.watch = true;
            }
            // A person who just switched the policy sees it in effect.
            #[cfg(not(fuzzing))]
            if human {
                self.guard()?;
            }
            let mut status = self.status();
            if human {
                status["asks"] = self.question();
                if self.superseded() {
                    status["new_build"] = json!(true);
                }
                if let Some(why) = self.unsuited() {
                    status["cannot_enforce"] = json!(why);
                }
                #[cfg(not(fuzzing))]
                if self.damaged {
                    status["policy_damaged"] = json!(true);
                }
                if let Some(why) = self.blocked() {
                    status["blocked"] = json!(why);
                }
            }
            if subscribe {
                status["history"] = json!(self.history);
                if let Some(keys) = &self.supported_keys {
                    status["keys"] = json!(keys);
                }
            }
            self.reply(id, key, status);
            return Ok(());
        }
        // It touches no tab, so it takes neither the driver slot nor a ticket.
        #[cfg(not(fuzzing))]
        if op == "read" && self.reader.is_some() {
            return self.read_page(id, &a);
        }
        // Which step a link from latch's inbox means. Only told, never done.
        #[cfg(not(fuzzing))]
        if op == "step" && human && !approver {
            let step = self.step(a["step"].as_str().unwrap_or(""));
            self.reply(id, key, json!({"step":step}));
            return Ok(());
        }
        // Held to the end, so what this admits is recorded and sent first.
        let _hold = if human {
            None
        } else if let Some(hold) = self.granted(id) {
            hold
        } else {
            self.reject(id, key, NOT_GRANTED);
            return Ok(());
        };
        if !human && let Some(why) = self.blocked() {
            self.reject(id, key, &format!("Refused before acting: {why}."));
            return Ok(());
        }
        if a["epoch"] != self.epoch {
            self.reject(id, key, "Control changed. Inspect again.");
            return Ok(());
        }
        #[cfg(not(fuzzing))]
        if let Some(moving) = &mut self.moving {
            if !human {
                self.reject(id, key, "Refused before acting: a person's login is being moved into or out of this browser. Inspect again in a few seconds.");
                return Ok(());
            }
            // Putting back what was there would undo what a person does now.
            // Before the move has begun they go first, and it does not begin.
            if matches!(op, "take" | "device_approval")
                && moving.ready.is_none()
                && !moving.must
                && !matches!(self.control, Control::Human(_))
            {
                match moving.asked.iter_mut().find(|(other, _)| *other == id) {
                    Some(asked) => asked.1 = a,
                    None => moving.asked.push((id, a)),
                }
                return Ok(());
            }
        }
        // Answering takes no control: the agent keeps it.
        if human && op == "answer" {
            return self.answer(id, &a);
        }
        // An approval endpoint has no screen or input access. Only an
        // already parked session can delegate a single invitation.
        if approver && op == "device_approval" && self.control != Control::Human(id) {
            if self.control != Control::Paused
                || self.pending.is_some()
                || self.parked.is_none()
                || !self.ops.iter().any(|x| x == op)
            {
                self.reject(id, key, "A waiting handoff is required");
                return Ok(());
            }
            self.change(Control::Human(id), "approval")?;
        }
        if human && op == "take" && !matches!(self.control, Control::Human(_)) {
            self.change(Control::Human(id), "takeover")?;
            #[cfg(not(fuzzing))]
            {
                self.rest()?;
                if let Some(sync) = self.sync.clone() {
                    tokio::spawn(async move { sync.person_in().await });
                }
            }
            return Ok(());
        }
        if matches!(op, "device_approval" | "check_resume")
            && (!human || self.control != Control::Human(id))
        {
            self.reject(
                id,
                key,
                "Only the controlling viewer may request this operation",
            );
            return Ok(());
        }
        if !matches!(op, "handoff" | "release") && !self.ops.iter().any(|x| x == op) {
            self.reject(id, key, "Unsupported driver operation");
            return Ok(());
        }
        if human {
            if self.control != Control::Human(id) {
                self.reject(id, key, "Viewer has no control");
                return Ok(());
            }
            if let Some(inflight) = &self.pending {
                if inflight.peer == id && self.keys.len() < 128 {
                    self.keys.push_back((id, a))
                } else {
                    self.reject(id, key, "Wait for the active command to finish")
                }
                return Ok(());
            }
            if op == "release" {
                self.change(Control::Agent, "handback")?;
                if approver {
                    self.reply(id, key, self.status());
                }
                if let Some((owner, request)) = self.parked.take() {
                    self.drive(owner);
                    self.reply(owner, &request, self.status());
                }
                return Ok(());
            }
        } else {
            if self.control != Control::Agent || self.driver.is_some_and(|d| d != id) {
                self.reject(
                    id,
                    key,
                    "Agent access paused or occupied. Check status until mode is agent.",
                );
                return Ok(());
            }
            if self.pending.is_some() {
                self.reject(id, key, "Busy. Inspect before continuing.");
                return Ok(());
            }
            if op == "handoff" {
                let purpose = match a.get("purpose") {
                    None => None,
                    Some(value)
                        if matches!(
                            value.as_str(),
                            Some("authentication" | "verification" | "question")
                        ) =>
                    {
                        value.as_str().map(str::to_owned)
                    }
                    _ => {
                        self.reject(id, key, "Invalid handoff purpose");
                        return Ok(());
                    }
                };
                if a["wait"] == true {
                    if self.driver != Some(id) || !self.observed {
                        self.reject(id, key, "Inspect before waiting for handback");
                        return Ok(());
                    }
                    self.parked = Some((id, key.clone()));
                }
                self.acp_session = tag.map(String::from);
                self.purpose = purpose;
                #[cfg(not(fuzzing))]
                let signs_in = purpose_is_login(&self.purpose);
                self.change(Control::Paused, "handoff")?;
                // A login a device synced may spare the person this one.
                #[cfg(not(fuzzing))]
                if signs_in && let Some(sync) = self.sync.clone() {
                    tokio::spawn(async move { sync.restore().await });
                }
                if self.parked.is_none() {
                    self.reply(id, key, self.status());
                }
                return Ok(());
            }
            if op != "inspect" && !self.observed {
                self.reject(id, key, "Inspect before acting");
                return Ok(());
            }
            if op == "release" {
                self.reject(id, key, "Only a human may hand back");
                return Ok(());
            }
            let reads = matches!(op, "inspect" | "screenshot");
            if !(self.guards && (reads || self.dispatch)) && self.enforced().is_some() {
                // It would act without asking, or let a page do it.
                self.reject(
                    id,
                    key,
                    "This browser driver cannot be held to the action policy, which is on",
                );
                return Ok(());
            }
            self.caller = tag.map(|t| json!({"org.job-harness/acp-session":t}));
            self.drive(id);
            #[cfg(not(fuzzing))]
            self.guard()?;
            if !reads {
                // A one-use ticket makes a stale command unrepeatable even if its reply was lost.
                if a["ticket"] != self.last["next"] || !a["ticket"].is_string() {
                    self.reject(
                        id,
                        key,
                        "Stale ticket. Inspect, then pass last.next as the ticket.",
                    );
                    return Ok(());
                }
                self.last = json!({"ticket":a["ticket"]});
                self.record(if self.dispatch { "admitted" } else { "pending" })?;
            }
        }
        self.classed = false;
        let judged = !human && self.enforced().is_some();
        self.pending = Some(Pending {
            peer: id,
            human,
            request: key.clone(),
            epoch: self.epoch.clone(),
            op: op.into(),
            read: false,
        });
        if !human {
            self.notify()
        }
        let mut message = json!({"action":a,"human":human});
        if !human && self.last["state"] == "admitted" {
            message["operation"] = self.last["operation_id"].clone();
        }
        // The driver says what an action is as it asks to dispatch it, and
        // whose content it read before it returns any.
        if judged {
            message["judged"] = json!(true);
        }
        self.pipe.try_send(message)?;
        Ok(())
    }
    fn driver_event(&mut self, v: V) -> Result<()> {
        #[cfg(not(fuzzing))]
        if v["login"].is_object() {
            let told = v["login"]["id"]
                .as_u64()
                .and_then(|id| self.asks.remove(&id));
            if let Some(told) = told {
                let _ = told.send(v["login"].clone());
            }
            return Ok(());
        }
        self.driven(v)?;
        #[cfg(not(fuzzing))]
        self.rest()?;
        // What latch has to decide goes to it at once.
        #[cfg(not(fuzzing))]
        self.describe();
        Ok(())
    }
    fn driven(&mut self, v: V) -> Result<()> {
        #[cfg(not(fuzzing))]
        if let Some(said) = v.get("passkey") {
            return self.passkey(said);
        }
        if let Some(data) = v["frame"].as_str() {
            // One on its way as filming stopped must not pass for a new one later.
            if v["epoch"] != self.epoch || !self.seen() {
                return Ok(());
            }
            self.number += 1;
            self.frame = Some((
                json!({"tabs":v["tabs"],"epoch":self.epoch}),
                Message::Binary(STANDARD.decode(data)?.into()),
            ));
            for id in self.peers.keys().copied().collect::<Vec<_>>() {
                self.deliver(id)
            }
        } else if v["changed"] == true {
            self.rotate()?
        } else if let Some(op) = v.get("dispatch") {
            // Any `dispatch` line is a request, never an action's reply.
            // Moving to `dispatching` needs the freshness admission had: the
            // agent still granted and in control under the action's epoch
            // (SEAM, P6).
            let hold = self
                .pending
                .as_ref()
                .filter(|p| !p.human && p.epoch == self.epoch)
                .and_then(|p| self.granted(p.peer));
            let ok = hold.is_some()
                && self.control == Control::Agent
                && self.last["state"] == "admitted"
                && op.is_string()
                && self.last["operation_id"] == *op;
            let judged = if ok {
                self.judge(&v["policy"])?
            } else {
                self.asked = None;
                Judged::No(None)
            };
            match judged {
                Judged::Yes => {
                    self.record("pending")?;
                    #[cfg(not(fuzzing))]
                    {
                        self.acted = acted(&v);
                    }
                    self.pipe.try_send(json!({"dispatch":op,"ok":true}))?;
                }
                Judged::Wait => {
                    let operation = op.as_str().unwrap_or("");
                    let undecided = self.asked.as_ref().is_some_and(Asked::undecided);
                    let state = if undecided { "described" } else { "awaiting" };
                    self.log
                        .record(operation, &self.last["ticket"], &[state], &[])?;
                    self.pipe.try_send(json!({"dispatch":op,"wait":true}))?;
                    self.notify();
                }
                Judged::No(why) => {
                    self.refusing(why);
                    self.pipe.try_send(refusal(op, why))?;
                }
            }
        } else if let Some(sites) = v.get("read") {
            self.reading = Some(sites.clone());
            self.read()?;
        } else if v["request"].is_string() {
            #[cfg(not(fuzzing))]
            self.paged(v)?;
        } else if let Some(said) = v.get("policy") {
            self.see(said);
        } else if let Some(requests) = v.get("requests") {
            self.saw(requests, v["missed"].as_u64().unwrap_or(0));
        } else {
            // If nothing refused it here, the driver did.
            self.refusing(None);
            let pending = self.pending.take().context("Unexpected driver event")?;
            self.asked = None;
            self.reading = None;
            let id = pending.peer;
            let human = pending.human;
            let mut failed = v.get("error").is_some();
            // Content the driver returned without asking whether it may.
            let unasked = !human
                && !failed
                && !pending.read
                && matches!(pending.op.as_str(), "inspect" | "screenshot")
                && cfg!(not(fuzzing))
                && self.enforced().is_some();
            failed |= unasked;
            // The driver refuses only before any input reaches the page.
            let mut refused = v["refused"]
                .as_str()
                .filter(|_| self.epoch == pending.epoch);
            let state = self.last["state"].as_str().unwrap_or("");
            if matches!(state, "admitted" | "pending")
                && !human
                && !matches!(pending.op.as_str(), "inspect" | "screenshot")
            {
                // Refused only before `dispatching`; after it, only done or
                // unknown (SEAM Action lifecycle). A driver that finishes
                // without asking to dispatch broke protocol: unknown.
                let outcome = match (state, failed, refused) {
                    ("admitted", true, _) => "refused",
                    ("admitted", false, _) => "unknown",
                    (_, false, None) => "completed",
                    _ => "unknown",
                };
                self.record(outcome)?;
                // It was dispatched, and the record does not say what it was.
                #[cfg(not(fuzzing))]
                if outcome != "refused"
                    && !self.classed
                    && let Some(record) = &self.record
                {
                    record.miss(1);
                }
                // The caller hears what the log says: a refusal only if
                // nothing was dispatched, and never success for `unknown`.
                if outcome != "refused" {
                    refused = None;
                }
                failed |= outcome == "unknown";
            }
            if let Some(reason) = refused {
                // A refused screenshot leaves the last snapshot's refs good.
                self.observed &= pending.op == "screenshot";
                let next = match pending.op.as_str() {
                    "inspect" | "screenshot" => "Nothing was read.",
                    _ => "Nothing reached the page. Inspect, then choose another action.",
                };
                let reason = format!("Refused before acting: {reason}. {next}");
                self.reject(id, &pending.request, &reason)
            } else if unasked && self.epoch == pending.epoch {
                self.observed = false;
                self.reject(
                    id,
                    &pending.request,
                    "Refused: this browser driver cannot be held to the action policy, which is on",
                )
            } else if failed || self.epoch != pending.epoch {
                self.observed = false;
                // A driver may say why it stopped after dispatching, such as
                // an element found covered once scrolled to.
                let why = v["reason"]
                    .as_str()
                    .or(v["refused"].as_str())
                    .map(|r| format!(" ({r})"))
                    .unwrap_or_default();
                let reason = format!(
                    "Outcome uncertain or page changed{why}. Inspect before continuing. Never retry a submission."
                );
                self.reject(id, &pending.request, &reason)
            } else {
                if !human {
                    if pending.op == "inspect" {
                        self.observed = true;
                    }
                    self.last["next"] = json!(fresh());
                }
                // An explicit tab switch or close completes under the old epoch. Invalidate
                // the old frame, queued inputs and tab indexes before reporting.
                if matches!(pending.op.as_str(), "tab" | "close") {
                    self.rotate()?;
                }
                let mut result = self.status();
                if let Some(obj) = v["result"].as_object() {
                    for (k, item) in obj {
                        result[k] = item.clone()
                    }
                }
                self.reply(id, &pending.request, result);
            }
            if !human || self.control != Control::Human(id) {
                self.notify()
            }
            if let Some((who, a)) = self.keys.pop_front() {
                self.request(who, a)?
            }
        }
        Ok(())
    }
    /// Answers what the driver captured, unless latch has yet to decide.
    fn read(&mut self) -> Result<()> {
        let Some(sites) = self.reading.take() else {
            return Ok(());
        };
        let answer = self.readable(&sites);
        if answer == Err(host::LATER) {
            self.reading = Some(sites);
            return Ok(());
        }
        if let Some(p) = self.pending.as_mut() {
            p.read = answer.is_ok();
        }
        self.pipe.try_send(match answer {
            Ok(may) => json!({"read":may}),
            Err(why) => json!({"read":null,"why":why}),
        })?;
        self.notify();
        Ok(())
    }
    /// The same for a request a page made by itself.
    #[cfg(not(fuzzing))]
    fn paged(&mut self, said: V) -> Result<()> {
        let mut answer = json!({"request":said["request"],"ok":true});
        match self.page(&said) {
            Err(host::LATER) => {
                self.paging.push(said);
                return Ok(());
            }
            Ok(covered) => answer["covered"] = json!(covered),
            Err(why) => {
                answer["ok"] = json!(false);
                answer["why"] = json!(why);
            }
        }
        self.pipe.try_send(answer)?;
        Ok(())
    }
    /// Goes on with whatever waited for latch and need not any more: it was
    /// decided, took too long, or what it was for has changed. Then sends
    /// latch what is new.
    #[cfg(not(fuzzing))]
    fn resume(&mut self) -> Result<()> {
        if self.latch.is_none() {
            return Ok(());
        }
        if let Some(judge) = &mut self.judge {
            judge.overdue(now_ms());
        }
        let undecided = self.asked.as_ref().is_some_and(Asked::undecided);
        let id = self.last["operation_id"].as_str().unwrap_or("");
        let ruled = self.judge.as_mut().filter(|_| undecided);
        if let Some((ruling, until)) = ruled.and_then(|j| j.ruled(id)) {
            self.ruled(ruling, until)?;
        }
        self.read()?;
        for said in std::mem::take(&mut self.paging) {
            self.paged(said)?;
        }
        if let Some(judge) = &mut self.judge {
            judge.spent(self.reading.is_some());
        }
        self.describe();
        Ok(())
    }
    /// Sends latch what there is to decide.
    #[cfg(not(fuzzing))]
    fn describe(&mut self) {
        let out = self.judge.as_mut().map(host::Judge::outgoing);
        for frame in out.into_iter().flatten() {
            self.wire_out(frame);
        }
        self.receipts();
    }
    /// One latch does not take is a channel to end: it stopped reading. The
    /// caller's tag goes only to a latch that agreed to it on this channel.
    #[cfg(not(fuzzing))]
    fn wire_out(&mut self, mut frame: V) {
        if !self.latch.as_ref().is_some_and(|l| l.takes_caller()) {
            for key in ["descriptor", "receipt", "receipts"] {
                let parts = match frame.get_mut(key) {
                    Some(V::Array(parts)) => parts.as_mut_slice(),
                    Some(part) => std::slice::from_mut(part),
                    None => continue,
                };
                for part in parts.iter_mut().filter_map(V::as_object_mut) {
                    part.remove("caller");
                }
            }
        }
        if self
            .wire
            .as_ref()
            .is_none_or(|w| w.try_send(frame).is_err())
        {
            self.unwire();
        }
    }
    #[cfg(not(fuzzing))]
    fn unwire(&mut self) {
        self.wire = None;
        if let Some(latch) = &self.latch {
            latch.down();
        }
    }
    /// latch's decision on the action in flight. As with a person's yes, the
    /// driver looks again and asks once more; this dispatches nothing.
    #[cfg(not(fuzzing))]
    fn ruled(&mut self, ruling: host::Ruling, until: u64) -> Result<()> {
        let op = self.last["operation_id"].clone();
        match (ruling, &mut self.asked) {
            (host::Ruling::Allow, Some(asked)) => {
                asked.approved = true;
                asked.question.until_ms = until;
                self.pipe.try_send(json!({"dispatch":op,"again":true}))?;
            }
            (host::Ruling::Ask(question), Some(asked)) => {
                asked.question = question;
                let states = ["decided", "awaiting"];
                let op = op.as_str().unwrap_or("");
                self.log.record(op, &self.last["ticket"], &states, &[])?;
                self.notify();
            }
            (host::Ruling::Refuse(why), _) => self.unask(Some(why))?,
            _ => {}
        }
        Ok(())
    }
    /// What latch said about something asked of it.
    #[cfg(not(fuzzing))]
    fn heard(&mut self, said: latch::Said) -> Result<()> {
        let now = now_ms();
        match said {
            latch::Said::Decision(d) => {
                let heard = match &mut self.judge {
                    Some(judge) => judge.heard(&d, now),
                    None => Err(latch_seam::types::ErrorTag::MeaningUnknownOperation),
                };
                if let Err(tag) = heard {
                    let mut error = latch::failure(tag);
                    error["operation_id"] = json!(d.operation_id);
                    self.wire_out(error);
                }
            }
            latch::Said::Acked(operation, seq) => {
                let Some(kid) = self.latch.as_ref().map(|l| l.kid()) else {
                    return Ok(());
                };
                if !self.log.acked(&operation, &seq, &kid)? {
                    let tag = latch_seam::types::ErrorTag::MeaningUnknownOperation;
                    self.wire_out(latch::failure(tag));
                }
            }
            latch::Said::Query(query, operations) => {
                let Some(kid) = self.latch.as_ref().map(|l| l.kid()) else {
                    return Ok(());
                };
                match self.log.find(&operations, &kid) {
                    Ok((found, missing)) => self.wire_out(json!({"type":"receipt_answer",
                        "query_id":query,"receipts":found.receipts,"pending":found.pending,
                        "missing":missing})),
                    // latch asks again. To call one missing would be a guess.
                    Err(e) => eprintln!(
                        "Browser Relay: cannot tell latch what became of its operations: {e:#}"
                    ),
                }
            }
            latch::Said::Passkey(a) => {
                if let Some(tag) = self.approve_passkey(&a)? {
                    let mut error = latch::failure(tag);
                    error["operation_id"] = json!(a.ceremony.operation_id);
                    self.wire_out(error);
                }
            }
            latch::Said::Failed(operation) => {
                self.failed_passkey(&operation)?;
                if let Some(judge) = &mut self.judge {
                    judge.failed(&operation);
                }
            }
            latch::Said::Approval(a) => {
                let (Some(judge), Some(asked), Some(pending)) =
                    (&mut self.judge, &mut self.asked, &self.pending)
                else {
                    let told = self.judge.as_mut().is_some_and(|j| j.told(&a, now));
                    if told {
                        self.notify();
                    }
                    return Ok(());
                };
                if asked.approved || asked.question.request_id != *a.request_id {
                    if judge.told(&a, now) {
                        self.notify();
                    }
                    return Ok(());
                }
                let operation = host::Operation {
                    id: self.last["operation_id"].as_str().unwrap_or(""),
                    ticket: self.last["ticket"].as_str().unwrap_or(""),
                    epoch: self.epochs.load(Ordering::SeqCst),
                    op: &pending.op,
                    said: &asked.said,
                };
                if judge.latch_approved(&a, &operation, &asked.question, now) {
                    asked.approved = true;
                    self.owed.approval = Some(a.approval_id.to_string());
                    self.pipe
                        .try_send(json!({"dispatch":self.last["operation_id"],"again":true}))?;
                } else {
                    self.unask(Some(host::SAID_NO))?;
                }
                self.notify();
            }
        }
        Ok(())
    }
    /// Counts how the driver classified the agent action it is dispatching.
    /// Never fails and never waits: it only records.
    fn see(&mut self, said: &V) {
        #[cfg(not(fuzzing))]
        if let Some(record) = &self.record
            && let Some(p) = self.pending.as_ref().filter(|p| !p.human)
            && said["operation"].is_string()
            && said["operation"] == self.last["operation_id"]
            && let Some(bound) = self.peers.get(&p.peer).and_then(|p| p.bound.as_ref())
        {
            record.see(record::Action::new(&bound.agent, said));
            self.classed = true;
        }
        #[cfg(fuzzing)]
        let _ = said;
    }
    /// Counts the requests a page made by itself, by who drove it last. After
    /// a person, or when nobody has, none: they would be let through without asking.
    /// Never fails and never waits: the recorder checks the agent's lease.
    fn saw(&self, requests: &V, missed: u64) {
        #[cfg(not(fuzzing))]
        if let Some(record) = &self.record
            && !matches!(self.drove, drove::Drove::Person | drove::Drove::Nobody)
        {
            for said in requests.as_array().into_iter().flatten() {
                record.see(record::Action::page(self.drove.clone(), said));
            }
            if missed > 0 {
                record.miss(missed);
            }
        }
        #[cfg(fuzzing)]
        let _ = (requests, missed);
    }
    /// Makes this agent the one that drives, and so drove last.
    fn drive(&mut self, id: Id) {
        self.driver = Some(id);
        #[cfg(not(fuzzing))]
        if let Some(bound) = self.peers.get(&id).and_then(|p| p.bound.clone()) {
            // What another agent's page asked for is void now.
            if !matches!(&self.drove, drove::Drove::Agent { bound: was, .. } if was.lease_id() == bound.lease_id())
            {
                self.acted = None;
                if let Some(judge) = &mut self.judge {
                    judge.forget_reads();
                }
            }
            self.drove(drove::Drove::Agent {
                bound,
                handoff: false,
            });
        }
    }
    /// Changes who drove last, on disk before anything they do is sent.
    #[cfg(not(fuzzing))]
    fn drove(&mut self, now: drove::Drove) {
        if self.drove != now {
            drove::save(&self.dir, &now);
            self.drove = now;
            // The next look, at most a second away, tries again.
            let _ = self.guard();
        }
    }
    /// Tells the driver whether to hold what pages ask for by themselves,
    /// and whether to ask about it: not after a person, or before anyone.
    #[cfg(not(fuzzing))]
    fn guard(&mut self) -> Result<()> {
        let set = self.enforced();
        let damaged = matches!(set, Some(Err(host::DAMAGED)));
        if damaged && !self.damaged {
            eprintln!("Browser Relay: {}", host::DAMAGED);
        }
        self.damaged = damaged;
        let judge = !matches!(self.drove, drove::Drove::Person | drove::Drove::Nobody);
        // Whether that agent's lease still covers what its pages do.
        let live =
            matches!(set, Some(Ok(_))) && judge && self.drove.asks(&self.dir, now_ms()).is_some();
        let now = set.map(|_| (judge, live));
        if self.guards && now != self.guarded {
            self.pipe
                .try_send(json!({"guard":{"on":now.is_some(),"judge":judge,"live":live}}))?;
            self.guarded = now;
        }
        if now.is_none()
            && let Some(judge) = &mut self.judge
            && judge.waiting() > 0
        {
            // Nothing waits for these answers any more.
            judge.forget_reads();
            self.notify();
        }
        Ok(())
    }
    /// Whether a request a page made by itself may go ahead (SEAM C3). A
    /// person takes minutes to answer and the browser gives seconds, so one
    /// that needs a person fails now, and approving it helps the next.
    #[cfg(not(fuzzing))]
    fn page(&mut self, said: &V) -> Result<bool, &'static str> {
        let Some(level) = self.enforced() else {
            return Ok(false);
        };
        if matches!(self.drove, drove::Drove::Person | drove::Drove::Nobody) {
            return Ok(false);
        }
        let level = level?;
        let now = now_ms();
        // A revoke waits until this has been answered.
        let (bound, _hold) = self
            .drove
            .asks(&self.dir, now)
            .ok_or("the agent's grant or lease ended")?;
        let handoff = matches!(self.drove, drove::Drove::Agent { handoff: true, .. });
        let last = self.acted.clone();
        let ticket = self.ticket();
        let epoch = self.epochs.load(Ordering::SeqCst);
        let judge = self.opened().ok_or("the action policy cannot start")?;
        let before = judge.waiting();
        let ruling = judge.page(
            said,
            (&ticket, epoch),
            (&bound, level),
            (handoff, last.as_ref()),
            now,
        );
        if judge.waiting() != before {
            self.notify();
        }
        ruling
    }
    fn event(&mut self, e: Event) -> Result<()> {
        match e {
            Event::Join(id, p) => {
                let viewer = p.role == Role::Viewer;
                self.peers.insert(id, p);
                if viewer {
                    self.notify();
                    if self.frame.is_some() {
                        self.deliver(id)
                    } else {
                        self.stream()?
                    }
                }
            }
            Event::Ended(id) => {
                if self.peers.contains_key(&id) && !self.keeps(id) {
                    eprintln!(
                        "Browser Relay: an agent's lease or grant ended; closing its connection"
                    );
                    // Dropping the peer closes its socket, after any reply.
                    self.event(Event::Gone(id))?
                }
            }
            Event::Gone(id) => {
                let human = self
                    .peers
                    .remove(&id)
                    .is_some_and(|p| p.role == Role::Viewer);
                if human {
                    self.touched = Some(std::time::Instant::now());
                }
                if self.parked.as_ref().is_some_and(|(peer, _)| *peer == id) {
                    self.parked = None;
                    if let Control::Human(owner) = self.control
                        && self
                            .peers
                            .get(&owner)
                            .is_some_and(|p| p.role == Role::Approver)
                    {
                        self.change(Control::Paused, "disconnect")?;
                    }
                }
                if self.control == Control::Human(id) {
                    if let Some((owner, request)) = self.parked.take() {
                        self.reject(owner, &request, "Controller disconnected. Review the page.");
                    }
                    self.change(Control::Paused, "disconnect")?
                } else if self.driver == Some(id) {
                    self.driver = None;
                    self.rotate()?
                } else if human
                    && !self
                        .peers
                        .values()
                        .any(|p| p.role == Role::Viewer && !p.hidden)
                {
                    self.stream()?
                }
            }
            Event::Request(id, a) => {
                if !matches!(
                    a["op"].as_str(),
                    Some("status" | "ack" | "step" | "looking")
                ) {
                    self.touched = Some(std::time::Instant::now());
                }
                self.request(id, a)?
            }
            #[cfg(not(fuzzing))]
            Event::Passkey(kept) => {
                self.passkey_kept(kept)?;
                self.receipts();
            }
            #[cfg(not(fuzzing))]
            Event::Read(done) => self.page_read(done)?,
        }
        Ok(())
    }
}
#[cfg(not(fuzzing))]
fn purpose_is_login(purpose: &Option<String>) -> bool {
    purpose.as_deref() == Some("authentication")
}
/// The action a `dispatch` line describes, or none if it says too little.
#[cfg(not(fuzzing))]
fn acted(v: &V) -> Option<latch_seam::page::LastAction> {
    Some(latch_seam::page::LastAction {
        tab: v["tab"].as_str()?.into(),
        class: serde_json::from_value(v["policy"]["class"].clone()).ok()?,
        origin: v["policy"]["site"].as_str()?.into(),
        dispatched_at_ms: now_ms(),
    })
}
// Reserve before spawning a browser. The kernel releases the slot on exit,
// including crashes. Keep locks in the account directory, outside profiles.
fn reserve(base: &Path) -> Result<(usize, fs::File)> {
    let max: usize = match fs::read_to_string(base.join("max-sessions")) {
        Ok(n) => n.trim().parse().context("Invalid max-sessions")?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => 4,
        Err(e) => return Err(e.into()),
    };
    if !(1..=256).contains(&max) {
        bail!("Expected max-sessions between 1 and 256")
    }
    for index in 1..=max {
        let file = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(base.join(format!(".slot-{index}")))?;
        match file.try_lock() {
            Ok(()) => return Ok((index, file)),
            Err(fs::TryLockError::WouldBlock) => continue,
            Err(e) => return Err(e.into()),
        }
    }
    bail!("Session limit reached ({max}). Stop an unused session or adjust max-sessions.")
}

/// The `current` link of an install whose versions/<name>/bin holds this program.
fn current_link(exe: &Path) -> Option<PathBuf> {
    let versions = exe.parent()?.parent()?.parent()?;
    let current = versions.parent()?.join("current");
    (versions.file_name()? == "versions").then_some(current)
}

/// How long nothing must happen before an idle service makes way for a newer
/// install: ten minutes, or BROWSER_RELAY_IDLE_SECONDS if that is a whole
/// number above zero.
fn quiet(set: Option<&str>) -> Duration {
    let set = set.and_then(|n| n.parse().ok()).filter(|n| *n > 0);
    Duration::from_secs(set.unwrap_or(600))
}

/// Exit status asking the supervisor to start the build `current` now names.
const SWITCH_EXIT: i32 = 75;

fn main() -> Result<()> {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    // The driver's password store helper (src/secret.rs). It runs before the
    // runtime starts: the Secret Service client blocks on its own executor.
    #[cfg(not(fuzzing))]
    if args.len() == 2 && args[0] == "--password-store" {
        return secret::main(Path::new(&args[1]));
    }
    // `browser-relay backend`: 0 if this session's service holds its lock, 3 if not.
    if args.len() == 2 && args[0] == "--running" {
        let held = match fs::File::open(Path::new(&args[1]).join("service.lock")) {
            Ok(file) => match file.try_lock() {
                Ok(()) => false,
                Err(fs::TryLockError::WouldBlock) => true,
                Err(e) => return Err(e.into()),
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
            Err(e) => return Err(e.into()),
        };
        std::process::exit(if held { 0 } else { 3 });
    }
    // `browser-relay grant` (src/grants.rs).
    #[cfg(not(fuzzing))]
    if args.len() == 2 && args[0] == "--grants" {
        return grants::main(Path::new(&args[1]));
    }
    // `browser-relay latch` (src/latch.rs).
    #[cfg(not(fuzzing))]
    if args.len() == 2 && args[0] == "--latch" {
        return latch::main(Path::new(&args[1]));
    }
    // `browser-relay sync` (src/sync.rs).
    #[cfg(not(fuzzing))]
    if args.len() == 2 && args[0] == "--sync" {
        return sync::main(Path::new(&args[1]));
    }
    // `browser-relay passkey` (src/passkey.rs).
    #[cfg(not(fuzzing))]
    if args.len() == 2 && args[0] == "--passkeys" {
        return passkey::main(Path::new(&args[1]));
    }
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(serve(args))
}

#[cfg(not(fuzzing))]
const WINDOW: &str = "This session's action policy is on, and a visible browser window cannot be held to it: a person can use the window directly, and Relay would take what they do for an agent's. Start it without a visible window, or run browser-relay policy off first";

async fn serve(args: Vec<std::ffi::OsString>) -> Result<()> {
    let dir = PathBuf::from(&args[0]);
    let lock = fs::File::create(dir.join("service.lock"))?;
    lock.try_lock().context("Session already running")?;
    let lease = dir
        .parent()
        .filter(|base| base.ends_with(".browser-relay"))
        .map(reserve)
        .transpose()?;
    // A setting that cannot be read stops the start: nothing could be done
    // in the session, and a person reads why here.
    let latch = latch::Latch::open(&dir)?;
    if latch.is_some() && lease.is_none() {
        bail!("Only a session in the account directory can take its decisions from latch")
    }
    #[cfg(not(fuzzing))]
    let used = drove::used(&dir);
    #[cfg(not(fuzzing))]
    let guarded = host::enforced(&dir).map(|_| (true, false));
    #[cfg(fuzzing)]
    let guarded = None::<(bool, bool)>;
    #[cfg(not(fuzzing))]
    let passkeys = passkey::on(&dir);
    #[cfg(fuzzing)]
    let passkeys = false;
    let mut child = Command::new(&args[1])
        .args([&args[0], &args[2], &args[3]])
        // The browser's WebAuthn requests come here instead (src/passkey.rs).
        .env(
            "BROWSER_RELAY_AGENT_PASSKEYS",
            if passkeys { "1" } else { "0" },
        )
        // So nothing a page asks for as the browser starts goes unseen.
        .env("BROWSER_RELAY_GUARD", guarded.map_or("0", |_| "1"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()?;
    let mut input = child.stdin.take().unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    // Watch stdin on a plain thread. Tokio's stdin reader blocks runtime shutdown
    // until the parent closes stdin, so a service whose driver died would hang
    // with dead sockets instead of exiting for its supervisor to restart.
    let (closed, mut end) = tokio::sync::oneshot::channel::<()>();
    std::thread::spawn(move || {
        let _ = std::io::Read::read(&mut std::io::stdin(), &mut [0]);
        let _ = closed.send(());
    });
    let ready = tokio::select! {
        line = timeout(Duration::from_secs(90), lines.next_line()) => line??.context("Browser exited")?,
        // Stopped while it starts. The driver may be making a browser elsewhere,
        // which only it can stop, so it is waited for.
        _ = &mut end => {
            drop(input);
            timeout(Duration::from_secs(80), child.wait()).await??;
            return Ok(());
        }
    };
    let hello = serde_json::from_str::<V>(&ready)?;
    let ops: Vec<String> = serde_json::from_value(hello["operations"].clone())?;
    if hello["protocol"] != 1 || !ops.iter().any(|x| x == "inspect") {
        bail!("Unsupported driver protocol")
    }
    #[cfg(not(fuzzing))]
    if guarded.is_some() && hello["visible"] == true {
        bail!("{WINDOW}")
    }
    // The service lock covers every driver, including drivers without a profile lock.
    let agent = bind(&dir, "agent.sock")?;
    let viewer = bind(&dir, "viewer.sock")?;
    let approval = bind(&dir, "approval.sock")?;
    let leases = lease_listener(&dir)?;
    let session_dir = dir.clone();
    let (tx, mut rx) = mpsc::channel::<V>(64);
    let writer = tokio::spawn(async move {
        while let Some(v) = rx.recv().await {
            input.write_all(format!("{v}\n").as_bytes()).await?;
        }
        Ok::<(), std::io::Error>(())
    });
    let mut state = Session::new(dir, tx, ops)?;
    state.supported_keys = serde_json::from_value(hello["keys"].clone())?;
    state.dispatch = hello["dispatch"] == true;
    state.visible = hello["visible"] == true;
    state.blind = hello["viewer"] == false;
    state.engine = hello["engine"].as_str().unwrap_or("custom").into();
    state.slot = lease.as_ref().map(|(slot, _)| *slot);
    #[cfg(not(fuzzing))]
    {
        state.latch = latch.clone();
        state.drove = drove::load(&session_dir, used, latch.as_ref());
        state.guards = hello["guard"] == true;
        state.guarded = guarded;
        state.guard()?;
    }
    // Only sessions in an account directory have named agents to count.
    #[cfg(not(fuzzing))]
    if lease.is_some() {
        state.record = Some(record::Recorder::start(
            &session_dir,
            hello["visible"] == true,
        ));
    }
    let (orders, mut ordered) = mpsc::unbounded_channel::<sync::Order>();
    #[cfg(not(fuzzing))]
    if lease.is_some() {
        let able = hello["logins"] == true;
        let sync = sync::Sync::open(&session_dir, latch.clone(), able, orders)?;
        sync.listen(
            bind(&session_dir, sync::DEVICES)?,
            bind(&session_dir, sync::PERSON)?,
        );
        tokio::spawn(sync.clone().run());
        state.sync = Some(sync);
    } else {
        drop(orders);
    }
    #[cfg(fuzzing)]
    drop(orders);
    let (wires, mut wired) = mpsc::channel(64);
    if let Some(latch) = &latch {
        tokio::spawn(latch::connect(latch.clone(), wires));
    } else {
        // Nothing will come: the closed channel ends its branch below.
        drop(wires);
    }
    let (events, mut queue) = mpsc::channel(128);
    #[cfg(not(fuzzing))]
    {
        state.passkeys.events = Some(events.clone());
        if let Some(script) = std::env::var_os("BROWSER_RELAY_READER") {
            state.ops.push("read".into());
            state.reader = Some(reader::Reader::new(script.into(), events.clone()));
        }
        if passkeys && hello["passkeys"] != true {
            state.passkeys.unsupported();
        }
    }
    let mut next = 0;
    // Under a supervisor, an idle service starts a newer install in its place.
    state.install = std::env::var_os("BROWSER_RELAY_SWITCH")
        .and_then(|_| std::env::current_exe().ok()?.canonicalize().ok())
        .and_then(|exe| current_link(&exe))
        .map(|current| (fs::canonicalize(&current).ok(), current));
    let quiet = quiet(std::env::var("BROWSER_RELAY_IDLE_SECONDS").ok().as_deref());
    let mut tick =
        tokio::time::interval(quiet.clamp(Duration::from_secs(1), Duration::from_secs(60)));
    let mut lapse = tokio::time::interval(Duration::from_secs(1));
    let mut switching = false;
    println!("Ready");
    loop {
        let (stream, role) = tokio::select! {
            _=&mut end=>break,
            _=tick.tick(), if state.install.is_some() => {
                if state.idle(quiet) && state.superseded() {
                    eprintln!("Browser Relay: a new build is installed; stopping for it");
                    switching = true;
                    break;
                }
                continue
            },
            _=lapse.tick() => {
                #[cfg(not(fuzzing))]
                {
                    state.reachable()?;
                    state.guard()?;
                    state.rest()?;
                    if let Some(sync) = &state.sync {
                        sync.locks()?;
                    }
                }
                state.lapse()?;
                continue
            },
            _=tokio::signal::ctrl_c()=>break,
            Some(_wire)=wired.recv()=>{
                #[cfg(not(fuzzing))]
                state.wired(_wire)?;
                continue
            },
            Some(_order)=ordered.recv()=>{
                #[cfg(not(fuzzing))]
                state.order(_order)?;
                continue
            },
            event=queue.recv()=>{state.event(event.unwrap())?;continue},
            result=lines.next_line()=>{let line=result?.context("Browser driver exited")?;state.driver_event(serde_json::from_str(&line)?)?;continue},
            s=agent.accept()=>(s?.0,Role::Agent),
            s=viewer.accept()=>(s?.0,Role::Viewer),
            s=approval.accept()=>(s?.0,Role::Approver),
            s=async { leases.as_ref().unwrap().accept().await }, if leases.is_some() => {
                lease_channel(s?.0, session_dir.clone());
                continue
            },
        };
        next += 1;
        let id = next;
        let events = events.clone();
        let session_dir = session_dir.clone();
        let epochs = state.epochs.clone();
        let latch = latch.clone();
        tokio::spawn(async move {
            let _ = connection(stream, id, role, events.clone(), session_dir, epochs, latch).await;
            let _ = events.send(Event::Gone(id)).await;
        });
    }
    // A driver blocked on a full pipe neither reads nor ends, so keep emptying it.
    let mut output = lines.into_inner();
    tokio::spawn(async move { tokio::io::copy(&mut output, &mut tokio::io::sink()).await });
    #[cfg(not(fuzzing))]
    let sync = state.sync.take();
    drop(state);
    // The driver ends once the browser has let go of the profile, and kills one
    // that hangs after 15 seconds (pipe.ts).
    // It fails if the browser was killed or did not end well.
    let _ended = timeout(Duration::from_secs(18), async {
        writer.await??;
        anyhow::Ok(child.wait().await?)
    })
    .await??;
    #[cfg(not(fuzzing))]
    if _ended.success()
        && let Some(sync) = sync
    {
        sync.closed()?;
    }
    if switching {
        drop(lock);
        drop(lease);
        std::process::exit(SWITCH_EXIT);
    }
    Ok(())
}

/// Records which agent connected, and whether it acted (src/grants.rs),
/// returning whether the record was written. Waits at most 5 seconds.
#[cfg(not(fuzzing))]
async fn record_agent(dir: PathBuf, agent: Option<String>, acted: bool) -> bool {
    let write = tokio::task::spawn_blocking(move || {
        // Only sessions in an account directory; a session elsewhere has no
        // account to record in.
        let account = dir.parent().filter(|a| a.ends_with(".browser-relay"));
        let (Some(account), Some(session)) = (account, dir.file_name()) else {
            return true;
        };
        let session = session.to_string_lossy();
        match grants::saw(account, &session, agent.as_deref(), acted, grants::now_ms()) {
            Ok(()) => true,
            Err(e) => {
                eprintln!("Browser Relay: could not record a connecting agent: {e}");
                false
            }
        }
    });
    matches!(timeout(Duration::from_secs(5), write).await, Ok(Ok(true)))
}
#[cfg(fuzzing)]
async fn record_agent(_: PathBuf, _: Option<String>, _: bool) -> bool {
    true
}

#[cfg(not(fuzzing))]
const SEAM_HEADER: &str = handshake::HEADER;
#[cfg(not(fuzzing))]
const SEAM_GENERATION: &str = latch_seam::GENERATION;
#[cfg(not(fuzzing))]
type Bound = handshake::Bound;
#[cfg(fuzzing)]
use host::Level;
#[cfg(not(fuzzing))]
use policy::Level;
type Socket = tokio_tungstenite::WebSocketStream<UnixStream>;
/// Sends a last answer, then closes.
#[cfg(not(fuzzing))]
async fn close(socket: &mut Socket, reply: V) {
    let _ = timeout(Duration::from_secs(5), socket.send(text(reply))).await;
    let _ = timeout(Duration::from_secs(5), socket.close(None)).await;
}
/// Runs the agent handshake (src/handshake.rs): `None` when the connection
/// ends instead, after any answer it needs. An adapter from before grants
/// sends a request first; it hears what to update.
#[cfg(not(fuzzing))]
async fn handshake(
    socket: &mut Socket,
    dir: &Path,
    latch: Option<Arc<latch::Latch>>,
    id: Id,
    epoch: u64,
) -> Result<Option<Bound>> {
    let hello = handshake::Hello::new()?;
    timeout(Duration::from_secs(5), socket.send(text(hello.frame()))).await??;
    let frame = loop {
        match timeout(Duration::from_secs(10), socket.next()).await {
            Ok(Some(Ok(Message::Text(s)))) => break s,
            Ok(Some(Ok(Message::Ping(_) | Message::Pong(_)))) => continue,
            _ => return Ok(None),
        }
    };
    if let Ok(old) = serde_json::from_str::<V>(&frame)
        && old.get("op").is_some()
        && old.get("type").is_none()
    {
        close(
            socket,
            json!({"id": old["id"], "error": handshake::OLD_CLIENT}),
        )
        .await;
        return Ok(None);
    }
    let dir = dir.to_owned();
    let checked = tokio::task::spawn_blocking(move || {
        handshake::auth(
            &dir,
            latch.as_ref(),
            &hello,
            frame.as_bytes(),
            grants::now_ms(),
        )
    })
    .await?;
    match checked {
        Ok((bound, mut welcome)) => {
            welcome["connection_id"] = json!(format!("conn-{id}"));
            welcome["epoch"] = json!(epoch);
            timeout(Duration::from_secs(5), socket.send(text(welcome))).await??;
            Ok(Some(bound))
        }
        Err(Some(error)) => {
            close(socket, error).await;
            Ok(None)
        }
        Err(None) => Ok(None),
    }
}
#[cfg(not(fuzzing))]
async fn holds(bound: &Bound, dir: &Path) -> bool {
    // The grant store is a small file, read off the runtime.
    let (bound, dir) = (bound.clone(), dir.to_owned());
    tokio::task::spawn_blocking(move || bound.holds(&dir))
        .await
        .unwrap_or(false)
}
#[cfg(fuzzing)]
const SEAM_HEADER: &str = "x-browser-relay-seam";
#[cfg(fuzzing)]
const SEAM_GENERATION: &str = "seam/v1";
#[cfg(fuzzing)]
#[derive(Clone)]
struct Bound {
    agent: String,
    act: bool,
}
#[cfg(fuzzing)]
impl Bound {
    fn hold(&self, _: &Path) -> Option<Hold> {
        Some(None)
    }
    fn grant_live(&self, _: &Path) -> bool {
        true
    }
}
#[cfg(fuzzing)]
async fn handshake(
    _: &mut Socket,
    _: &Path,
    _: Option<Arc<latch::Latch>>,
    _: Id,
    _: u64,
) -> Result<Option<Bound>> {
    Ok(Some(Bound {
        agent: String::new(),
        act: true,
    }))
}
#[cfg(fuzzing)]
async fn holds(_: &Bound, _: &Path) -> bool {
    true
}

/// The built-in lease channel (src/grants.rs). Not in the fuzz build, which
/// drives the actor alone.
#[cfg(not(fuzzing))]
fn lease_listener(dir: &Path) -> Result<Option<UnixListener>> {
    bind(dir, "lease.sock").map(Some)
}
#[cfg(fuzzing)]
fn lease_listener(_: &Path) -> Result<Option<UnixListener>> {
    Ok(None)
}
/// One `lease_request` and one reply, then the connection closes. Only this
/// OS user may ask (SEAM C1, Direct): the session directory's owner.
#[cfg(not(fuzzing))]
fn lease_channel(stream: UnixStream, dir: PathBuf) {
    use std::os::unix::fs::MetadataExt;
    use tokio::io::AsyncReadExt;
    tokio::spawn(async move {
        let owner = fs::metadata(&dir)?.uid();
        if stream.peer_cred()?.uid() != owner {
            return Ok(());
        }
        let (read, mut write) = stream.into_split();
        let mut line = Vec::new();
        let limit = latch_seam::MAX_MESSAGE_BYTES as u64 + 1;
        timeout(
            Duration::from_secs(5),
            BufReader::new(read.take(limit)).read_until(b'\n', &mut line),
        )
        .await??;
        // A frame ends with LF. Anything else (too long, or cut off) gets no
        // answer; dropping the stream closes the channel.
        if line.pop() != Some(b'\n') {
            return Ok(());
        }
        let reply = tokio::task::spawn_blocking(move || grants::lease(&dir, &line)).await?;
        timeout(
            Duration::from_secs(5),
            write.write_all(format!("{reply}\n").as_bytes()),
        )
        .await??;
        write.shutdown().await?;
        Ok::<(), anyhow::Error>(())
    });
}
#[cfg(fuzzing)]
fn lease_channel(_: UnixStream, _: PathBuf) {}

// Model replay and property tests for spec/p4. Compiled only for `cargo test --features p4`.
#[cfg(all(test, feature = "p4"))]
mod p4;
// The fuzz harness, for fuzz/ and the p4 tests. Never part of the service.
#[cfg(any(fuzzing, all(test, feature = "p4")))]
pub mod fuzz;
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn slots_do_not_evict_live_sessions() -> Result<()> {
        let dir = std::env::temp_dir().join(fresh());
        fs::create_dir(&dir)?;
        fs::write(dir.join("max-sessions"), "2")?;
        let first = reserve(&dir)?;
        let second = reserve(&dir)?;
        assert_ne!(first.0, second.0);
        assert!(reserve(&dir).is_err());
        let slot = first.0;
        // Unlock before closing: a process another test forks in the meantime
        // shares the open file until it execs, and closing alone would leave
        // the lock held through it (#57).
        first.1.unlock()?;
        drop(first);
        assert_eq!(reserve(&dir)?.0, slot);
        fs::write(dir.join("max-sessions"), "0")?;
        assert!(reserve(&dir).is_err());
        fs::remove_dir_all(dir)?;
        Ok(())
    }
    #[test]
    fn idle_only_when_nothing_would_be_lost() -> Result<()> {
        let dir = std::env::temp_dir().join(fresh());
        fs::create_dir(&dir)?;
        let (tx, _rx) = mpsc::channel(16);
        let mut s = Session::new(dir.clone(), tx, vec![])?;
        let (send, _receive) = mpsc::channel(16);
        let peer = |role, watch| Peer {
            role,
            tx: send.clone(),
            sent: 0,
            waiting: false,
            watch,
            hidden: false,
            bound: None,
            from: None,
        };
        let quiet = Duration::from_secs(600);
        assert!(s.idle(quiet));
        s.event(Event::Join(1, peer(Role::Viewer, true)))?;
        assert!(s.idle(quiet), "a watcher reconnects");
        s.event(Event::Join(2, peer(Role::Agent, false)))?;
        assert!(!s.idle(quiet), "an agent is connected");
        s.event(Event::Gone(2))?;
        assert!(s.idle(quiet));
        // An adapter that only watches may be between two calls of its agent.
        s.event(Event::Join(3, peer(Role::Agent, true)))?;
        s.event(Event::Request(3, json!({"op":"status","id":1})))?;
        assert!(s.idle(quiet), "asking for status is no work");
        s.event(Event::Request(
            3,
            json!({"op":"inspect","epoch":"old","id":2}),
        ))?;
        assert!(!s.idle(quiet), "an agent is working");
        assert!(s.idle(Duration::ZERO), "and later is done");
        s.touched = None;
        // A person who has just left may come back to what they were doing.
        s.event(Event::Join(4, peer(Role::Viewer, false)))?;
        assert!(!s.idle(quiet), "a person is watching");
        s.event(Event::Gone(4))?;
        assert!(!s.idle(quiet), "a person was just here");
        s.touched = None;
        assert!(s.idle(quiet));
        s.parked = Some((2, json!(1)));
        assert!(!s.idle(quiet), "an action is parked");
        s.parked = None;
        s.change(Control::Paused, "handoff")?;
        assert!(!s.idle(quiet), "a person holds the page");
        fs::remove_dir_all(dir)?;
        assert_eq!(super::quiet(Some("20")), Duration::from_secs(20));
        for unset in [None, Some(""), Some("0"), Some("-1"), Some("soon")] {
            assert_eq!(super::quiet(unset), quiet, "{unset:?}");
        }
        Ok(())
    }

    #[test]
    #[cfg(not(fuzzing))]
    fn an_open_question_about_a_page_is_not_idle() -> Result<()> {
        let (account, mut s, _driver, _replies) = admitted()?;
        s.driver_event(json!({"error":true}))?;
        s.event(Event::Gone(1))?;
        assert!(s.idle(Duration::ZERO));
        fs::write(
            s.dir.join("action-policy.json"),
            r#"{"enforced":true,"level":"default"}"#,
        )?;
        let site = "https://shop.example";
        let said =
            json!({"class":"submit","site":site,"method":"POST","from":site,"navigation":false});
        assert!(s.page(&said).is_err());
        assert!(s.pending.is_none() && !s.question().is_null());
        assert!(!s.idle(Duration::ZERO), "a restart would drop it");
        fs::remove_dir_all(account)?;
        Ok(())
    }

    #[test]
    fn a_person_is_told_that_a_newer_install_waits() -> Result<()> {
        let dir = std::env::temp_dir().join(fresh());
        for build in ["a", "b"] {
            fs::create_dir_all(dir.join(build))?;
        }
        let current = dir.join("current");
        let link = |build: &str| {
            let _ = fs::remove_file(&current);
            std::os::unix::fs::symlink(dir.join(build), &current)
        };
        link("a")?;
        let (tx, _rx) = mpsc::channel(16);
        let mut s = Session::new(dir.clone(), tx, vec![])?;
        assert!(!s.superseded(), "not run by a supervisor");
        s.install = Some((fs::canonicalize(&current).ok(), current.clone()));
        assert!(!s.superseded());
        link("b")?;
        assert!(s.superseded());
        fs::remove_dir_all(dir)?;
        Ok(())
    }

    /// An agent with an action at the driver, waiting to dispatch, in a
    /// session of its own account.
    #[cfg(not(fuzzing))]
    pub fn admitted() -> Result<(PathBuf, Session, mpsc::Receiver<V>, mpsc::Receiver<Message>)> {
        let account = std::env::temp_dir().join(fresh());
        let dir = account.join("work");
        fs::create_dir_all(&dir)?;
        let (tx, driver) = mpsc::channel(64);
        let mut s = Session::new(dir, tx, vec!["inspect".into(), "click".into()])?;
        s.dispatch = true;
        let (tx, replies) = mpsc::channel(64);
        s.event(Event::Join(
            1,
            Peer {
                role: Role::Agent,
                tx,
                sent: 0,
                waiting: false,
                watch: false,
                hidden: false,
                bound: Some(handshake::granted(&account, "a")?),
                from: None,
            },
        ))?;
        let epoch = s.epoch.clone();
        s.request(1, json!({"op":"inspect","epoch":epoch,"id":1}))?;
        s.driver_event(json!({"result":{}}))?;
        let ticket = s.last["next"].clone();
        s.request(
            1,
            json!({"op":"click","epoch":epoch,"ticket":ticket,"id":2}),
        )?;
        assert_eq!(s.last["state"], "admitted");
        Ok((account, s, driver, replies))
    }

    #[test]
    #[cfg(not(fuzzing))]
    fn a_driver_that_does_not_ask_works_only_while_nothing_is_enforced() -> Result<()> {
        let (account, mut s, mut driver, _replies) = admitted()?;
        s.driver_event(json!({"error":true,"refused":"x"}))?;
        let dir = account.join("work");
        // What it holds: its own actions, what pages do by themselves.
        for (dispatch, guards, enforced, reads, acts) in [
            (true, true, true, true, true),
            (false, true, true, true, false),
            (true, false, true, false, false),
            (false, false, false, true, true),
        ] {
            (s.dispatch, s.guards) = (dispatch, guards);
            let policy = json!({"enforced":enforced,"level":"default"});
            fs::write(dir.join(host::FILE), policy.to_string())?;
            let mut sent = |s: &mut Session, a: V| -> Result<bool> {
                while driver.try_recv().is_ok() {}
                s.request(1, a)?;
                Ok(std::iter::from_fn(|| driver.try_recv().ok()).any(|m| m["action"].is_object()))
            };
            let epoch = s.epoch.clone();
            let read = sent(&mut s, json!({"op":"inspect","epoch":epoch,"id":3}))?;
            assert_eq!(read, reads);
            if read {
                s.driver_event(json!({"read":[]}))?;
                s.driver_event(json!({"result":{}}))?;
            }
            let ticket = s.last["next"].clone();
            let click = json!({"op":"click","epoch":epoch,"ticket":ticket,"id":4});
            let acted = sent(&mut s, click)?;
            assert_eq!(acted, acts);
            if acted {
                s.driver_event(json!({"error":true,"refused":"x"}))?;
            }
        }
        fs::remove_dir_all(account)?;
        Ok(())
    }

    /// An action's yes, from a device removed before the driver asks again.
    #[test]
    #[cfg(not(fuzzing))]
    fn a_yes_counts_only_while_its_device_is_paired() -> Result<()> {
        let phone = "0a1b2c3d";
        for (from, removed_first, removed_then, acts) in [
            (Some(phone), false, false, true),
            (Some(phone), false, true, false),
            (Some(phone), true, true, false),
            (Some("viewer"), true, true, true),
            (None, true, true, true),
        ] {
            let (account, mut s, mut driver, _replies) = admitted()?;
            let dir = account.join("work");
            s.guards = true;
            fs::write(
                dir.join(host::FILE),
                r#"{"enforced":true,"level":"default"}"#,
            )?;
            let paired = |removed: bool| {
                let (on, off) = if removed {
                    (json!([]), json!([{"id":phone}]))
                } else {
                    (json!([{"id":phone}]), json!([]))
                };
                let file = json!({"devices":on,"removed":off});
                fs::write(dir.join("devices.json"), file.to_string())
            };
            paired(removed_first)?;
            let (tx, _person) = mpsc::channel(64);
            s.event(Event::Join(
                2,
                Peer {
                    role: Role::Viewer,
                    tx,
                    sent: 0,
                    waiting: false,
                    watch: false,
                    hidden: false,
                    bound: None,
                    from: from.map(String::from),
                },
            ))?;
            let said = json!({"class":"submit","site":"https://s.example"});
            let ask = json!({"dispatch":s.last["operation_id"],"policy":said});
            s.driver_event(ask.clone())?;
            let step = s.question()["step"].clone();
            assert!(step.is_string());
            let epoch = s.epoch.clone();
            s.request(
                2,
                json!({"op":"answer","epoch":epoch,"id":9,"step":step,"approve":true}),
            )?;
            if removed_first && from == Some(phone) {
                // The question is still open to whoever is paired.
                assert_eq!(s.question()["step"], step);
            } else {
                paired(removed_then)?;
                while driver.try_recv().is_ok() {}
                s.driver_event(ask)?;
                let sent = std::iter::from_fn(|| driver.try_recv().ok());
                let ok = sent.into_iter().any(|m| m["ok"] == true);
                assert_eq!(ok, acts, "{from:?} {removed_then}");
            }
            fs::remove_dir_all(account)?;
        }
        Ok(())
    }

    /// `admitted`, in a session whose decisions a person gave to latch
    /// before it started.
    #[cfg(not(fuzzing))]
    fn with_latch() -> Result<(PathBuf, Session, mpsc::Receiver<V>, mpsc::Receiver<Message>)> {
        let (account, mut s, driver, replies) = admitted()?;
        s.driver_event(json!({"error":true,"refused":"x"}))?;
        let set = json!({"provider":"latch","socket":"/nowhere",
            "key":latch_seam::decode::b64url_encode(
                ed25519_dalek::SigningKey::from_bytes(&[1; 32]).verifying_key().as_bytes())});
        fs::write(s.dir.join(latch::FILE), set.to_string())?;
        s.latch = latch::Latch::open(&s.dir)?;
        Ok((account, s, driver, replies))
    }

    #[test]
    #[cfg(not(fuzzing))]
    fn with_latch_away_an_agent_gets_status_and_nothing_else() -> Result<()> {
        let (account, mut s, mut driver, mut replies) = with_latch()?;
        s.guards = true;
        // Agents get nothing either way; what a page does by itself is held
        // only while the action policy is on.
        for policy in [None, Some(r#"{"enforced":true,"level":"default"}"#)] {
            if let Some(policy) = policy {
                fs::write(s.dir.join(host::FILE), policy)?;
            }
            while driver.try_recv().is_ok() {}
            while replies.try_recv().is_ok() {}
            let epoch = s.epoch.clone();
            for op in ["inspect", "click", "handoff"] {
                let ticket = s.last["next"].clone();
                s.request(1, json!({"op":op,"epoch":epoch,"ticket":ticket,"id":op}))?;
                let said: V = serde_json::from_str(&replies.try_recv()?.into_text()?)?;
                let error = said["error"].as_str().context("refused")?;
                assert!(error.contains("latch, which cannot be reached"), "{error}");
            }
            assert!(driver.try_recv().is_err(), "nothing reached the browser");
            // One admitted just before the channel went is not dispatched.
            assert!(matches!(s.judge(&json!({}))?, Judged::No(Some(_))));
            s.driver_event(
                json!({"request":"1","class":"read","site":"https://s.example",
                "method":"GET","navigation":false,"covered":true}),
            )?;
            assert_eq!(driver.try_recv()?["ok"], policy.is_none());
            s.guard()?;
            if policy.is_some() {
                assert_eq!(driver.try_recv()?["guard"]["live"], false);
            }
            s.request(1, json!({"op":"status","id":1}))?;
            let said: V = serde_json::from_str(&replies.try_recv()?.into_text()?)?;
            assert_eq!(said["result"]["provider"], "latch");
            assert_eq!(said["result"].get("blocked"), None, "for a person only");
        }
        // Switched off under it, it still does not fall back.
        fs::remove_file(s.dir.join(latch::FILE))?;
        assert_eq!(s.blocked(), Some(latch::CHANGED));
        // Nor does one that started without latch take it up half-way.
        s.latch = None;
        assert_eq!(s.blocked(), None);
        fs::write(s.dir.join(latch::FILE), "")?;
        assert_eq!(s.blocked(), Some(latch::CHANGED));
        fs::remove_dir_all(account)?;
        Ok(())
    }

    /// latch, played by the built-in provider on the session's own channel.
    #[cfg(not(fuzzing))]
    pub struct Far {
        provider: provider::Provider,
        channel: u64,
        pub rx: mpsc::Receiver<V>,
        /// What the session sent, by type, and what latch holds back.
        pub heard: Vec<V>,
        held: Option<Vec<provider::Out>>,
        /// It loses receipts and passkey requests on their way.
        pub deaf: bool,
    }
    #[cfg(not(fuzzing))]
    impl Far {
        fn new(s: &Session) -> Self {
            let host = s.latch.as_ref().expect("set to latch").host();
            let key = ed25519_dalek::SigningKey::from_bytes(&[1; 32]);
            let mut provider = provider::Provider::new(key, host);
            provider.set("work", provider::Settings::default());
            let bound = s.peers[&1].bound.as_ref().expect("an agent");
            provider.issued(
                bound.lease_id(),
                provider::Lease {
                    agent: bound.agent.clone(),
                    identities: vec!["work".into()],
                    expires_at_ms: bound.expires_at_ms(),
                    parent_expires_at_ms: bound.parent_expires_at_ms(),
                    ..Default::default()
                },
            );
            Self {
                provider,
                channel: 0,
                rx: mpsc::channel(1).1,
                heard: vec![],
                held: None,
                deaf: false,
            }
        }
        pub fn connect(&mut self, s: &mut Session) -> Result<()> {
            self.greet(s)?;
            self.beat(s)
        }
        /// The handshake alone: until a heartbeat, latch does not count as back.
        pub fn greet(&mut self, s: &mut Session) -> Result<()> {
            let (tx, rx) = mpsc::channel(64);
            self.rx = rx;
            self.channel += 1;
            s.wired(latch::Wire::Up(tx))?;
            let hello = self.provider.open(self.channel).expect("randomness");
            self.pump(s, hello)
        }
        pub fn beat(&mut self, s: &mut Session) -> Result<()> {
            let beat = self.provider.heartbeat(now_ms()).expect("signed");
            self.pump(s, beat)?;
            assert_eq!(s.blocked(), None);
            Ok(())
        }
        fn pump(&mut self, s: &mut Session, mut frames: Vec<provider::Out>) -> Result<()> {
            loop {
                for f in frames.drain(..) {
                    if let provider::Out::Send(channel, v) = f
                        && channel == self.channel
                    {
                        s.wired(latch::Wire::Line(v.to_string().into_bytes()))?;
                    }
                }
                while let Ok(v) = self.rx.try_recv() {
                    if self.deaf && (v["type"] == "receipt" || v["type"] == "passkey_request") {
                        continue;
                    }
                    let line = v.to_string();
                    let out = self.provider.line(self.channel, line.as_bytes(), now_ms());
                    let decides = v["type"] == "describe";
                    self.heard.push(v);
                    match &mut self.held {
                        Some(held) if decides => held.extend(out),
                        _ => frames.extend(out),
                    }
                }
                if frames.is_empty() {
                    return Ok(());
                }
            }
        }
        fn settle(&mut self, s: &mut Session) -> Result<()> {
            self.pump(s, vec![])
        }
        fn answer(&mut self, s: &mut Session, step: &V, yes: bool) -> Result<()> {
            let step = step.as_str().context("no question")?;
            let out = self
                .provider
                .answer(step, yes, None, now_ms())
                .expect("open");
            self.pump(s, out)
        }
        fn described(&self) -> usize {
            self.heard
                .iter()
                .filter(|v| v["type"] == "describe")
                .count()
        }
    }
    /// An enforced session with latch connected, and the last line of each
    /// kind the driver got.
    #[cfg(not(fuzzing))]
    pub fn latched() -> Result<(PathBuf, Session, mpsc::Receiver<V>, Far)> {
        let (account, mut s, mut driver, _) = with_latch()?;
        s.guards = true;
        let on = r#"{"enforced":true,"level":"default"}"#;
        fs::write(s.dir.join(host::FILE), on)?;
        // The lease is latch's, as after its handshake.
        let bound = s.peers[&1].bound.as_ref().context("an agent")?;
        let mut saved = bound.saved();
        let latch = s.latch.clone().context("latch")?;
        saved["provider"] = json!(latch.kid());
        let bound = Bound::restore(&saved, Some(&latch));
        s.peers.get_mut(&1).context("an agent")?.bound = bound;
        let mut far = Far::new(&s);
        far.connect(&mut s)?;
        while driver.try_recv().is_ok() {}
        Ok((account, s, driver, far))
    }
    #[cfg(not(fuzzing))]
    pub fn last(driver: &mut mpsc::Receiver<V>, kind: &str) -> V {
        std::iter::from_fn(|| driver.try_recv().ok())
            .filter(|v| v.get(kind).is_some())
            .last()
            .unwrap_or_default()
    }
    /// Admits a click and has the driver ask to dispatch it.
    #[cfg(not(fuzzing))]
    fn click(s: &mut Session, driver: &mut mpsc::Receiver<V>, class: &str) -> Result<V> {
        let epoch = s.epoch.clone();
        s.request(1, json!({"op":"inspect","epoch":epoch,"id":"i"}))?;
        s.driver_event(json!({"read":[]}))?;
        s.driver_event(json!({"result":{}}))?;
        let ticket = s.last["next"].clone();
        s.request(
            1,
            json!({"op":"click","epoch":epoch,"ticket":ticket,"id":"c"}),
        )?;
        assert_eq!(s.last["state"], "admitted");
        let ask = json!({"dispatch":s.last["operation_id"],"tab":"t",
            "policy":{"class":class,"site":"https://shop.example"}});
        s.driver_event(ask.clone())?;
        assert_eq!(last(driver, "dispatch")["wait"], true);
        Ok(ask)
    }

    #[test]
    #[cfg(not(fuzzing))]
    fn latch_decides_an_action_and_the_driver_asks_once_more() -> Result<()> {
        let (account, mut s, mut driver, mut far) = latched()?;
        // Allowed: only the driver's second look dispatches it.
        let ask = click(&mut s, &mut driver, "read")?;
        assert_eq!(s.question(), V::Null, "nobody is asked");
        far.settle(&mut s)?;
        assert_eq!(last(&mut driver, "dispatch")["again"], true);
        assert_eq!(s.last["state"], "admitted");
        s.driver_event(ask)?;
        assert_eq!(last(&mut driver, "dispatch")["ok"], true);
        assert_eq!(s.last["state"], "pending");
        s.driver_event(json!({"result":{}}))?;
        assert_eq!(s.last["state"], "completed");
        // A human step, and what is unclear, is refused with what to do.
        click(&mut s, &mut driver, "pay")?;
        far.settle(&mut s)?;
        let said = last(&mut driver, "dispatch");
        assert_eq!(
            (&said["ok"], &said["why"]),
            (&json!(false), &json!(host::PERSON))
        );
        s.driver_event(json!({"error":true,"refused":"x"}))?;
        // A gate waits for the answer given in latch, and only there.
        for (yes, change) in [(true, false), (true, true), (false, false)] {
            let mut ask = click(&mut s, &mut driver, "submit")?;
            far.settle(&mut s)?;
            let q = s.question();
            assert_eq!((&q["latch"], &q["stands"]), (&json!(true), &json!(false)));
            // Nobody can answer it here: not a viewer, nor an approval client.
            for (id, role) in [(2, Role::Viewer), (3, Role::Approver)] {
                let (tx, mut person) = mpsc::channel(64);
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
                s.event(Event::Join(id, peer))?;
                let here =
                    json!({"op":"answer","id":"v","epoch":s.epoch,"step":q["step"],"approve":true});
                s.request(id, here)?;
                let said = std::iter::from_fn(|| person.try_recv().ok())
                    .filter_map(|m| m.into_text().ok())
                    .find(|m| m.contains("error"))
                    .context("refused")?;
                assert!(said.contains("Answer it there"), "{said}");
            }
            assert_eq!(last(&mut driver, "dispatch"), V::Null);
            far.answer(&mut s, &q["step"], yes)?;
            let said = last(&mut driver, "dispatch");
            if !yes {
                assert_eq!(said["ok"], false);
                s.driver_event(json!({"error":true,"refused":"x"}))?;
                continue;
            }
            assert_eq!(said["again"], true);
            if change {
                ask["policy"]["site"] = json!("https://other.example");
            }
            s.driver_event(ask)?;
            assert_eq!(last(&mut driver, "dispatch")["ok"], !change);
            s.driver_event(json!({"result":{}}))?;
            // The yes left a standing grant in latch; have it forgotten.
            let agent = serde_json::from_value(json!({"type":"lease","lease_id":"other"}))?;
            let _ = far.provider.revoke(&agent, now_ms());
            far = Far::new(&s);
            // A provider that starts over has a shorter log, which the session
            // refuses, so it starts over too.
            s.latch = latch::Latch::open(&s.dir)?;
            let latch = s.latch.clone().context("latch")?;
            let saved = s.peers[&1].bound.as_ref().context("an agent")?.saved();
            s.peers.get_mut(&1).context("an agent")?.bound = Bound::restore(&saved, Some(&latch));
            far.connect(&mut s)?;
            while driver.try_recv().is_ok() {}
        }
        fs::remove_dir_all(account)?;
        Ok(())
    }

    #[test]
    #[cfg(not(fuzzing))]
    fn a_step_is_shown_by_its_handle_while_it_waits_and_to_a_person_only() -> Result<()> {
        let (account, mut s, mut driver, mut far) = latched()?;
        let (tx, mut viewer) = mpsc::channel(64);
        let peer = Peer {
            role: Role::Viewer,
            tx,
            sent: 0,
            waiting: false,
            watch: false,
            hidden: false,
            bound: None,
            from: None,
        };
        s.event(Event::Join(2, peer))?;
        // By the last gate latch gave, which it links to.
        let gate = |s: &Session| -> Result<String> {
            let judge = s.judge.as_ref().context("judge")?;
            judge.last_step().context("a step")
        };
        fn said(rx: &mut mpsc::Receiver<Message>) -> V {
            std::iter::from_fn(|| rx.try_recv().ok())
                .filter_map(|m| serde_json::from_str::<V>(&m.into_text().ok()?).ok())
                .find(|m| m["id"] == "s")
                .unwrap_or_default()
        }
        let ask = |step: &str| json!({"op":"step","id":"s","step":step});
        let mut look = |s: &mut Session, step: &str| -> Result<V> {
            while viewer.try_recv().is_ok() {}
            s.event(Event::Request(2, ask(step)))?;
            let said = said(&mut viewer);
            assert_eq!(said.get("error"), None, "answered");
            Ok(said["result"]["step"].clone())
        };
        let refused = json!({"error":true,"refused":"x"});
        click(&mut s, &mut driver, "pay")?;
        far.settle(&mut s)?;
        s.driver_event(refused.clone())?;
        let pay = gate(&s)?;
        s.touched = None;
        let before = (s.epoch.clone(), s.mode(), s.driver, s.drove.clone());
        let step = look(&mut s, &pay)?;
        assert_eq!(
            [&step["identity"], &step["class"], &step["site"]],
            ["work", "pay", "https://shop.example"]
        );
        assert_eq!(step["person"], true);
        // Looking changes nothing, and no other name finds it.
        let after = (s.epoch.clone(), s.mode(), s.driver, s.drove.clone());
        assert_eq!(after, before);
        assert!(s.touched.is_none(), "nor puts off a newer build");
        assert!(
            driver
                .try_recv()
                .is_ok_and(|v| v.get("ok") == Some(&json!(false)))
        );
        for other in ["", "gone"] {
            assert_eq!(look(&mut s, other)?, V::Null);
        }
        // Neither an agent nor an approval client can ask.
        let (tx, mut agent) = mpsc::channel(64);
        s.peers.get_mut(&1).context("an agent")?.tx = tx;
        let (tx, mut approver) = mpsc::channel(64);
        let peer = Peer {
            role: Role::Approver,
            tx,
            sent: 0,
            waiting: false,
            watch: false,
            hidden: false,
            bound: None,
            from: None,
        };
        s.event(Event::Join(3, peer))?;
        for (id, rx) in [(1, &mut agent), (3, &mut approver)] {
            s.event(Event::Request(id, ask(&pay)))?;
            let said = said(rx);
            assert!(
                said["error"].is_string() && said.get("result").is_none(),
                "{said}"
            );
        }
        // Still there when the person has taken over to do it, and gone once
        // they hand back.
        s.change(Control::Human(2), "take")?;
        assert_eq!(look(&mut s, &pay)?["class"], "pay");
        s.change(Control::Agent, "release")?;
        assert_eq!(look(&mut s, &pay)?, V::Null);
        // A question latch asks, until it is over.
        click(&mut s, &mut driver, "submit")?;
        far.settle(&mut s)?;
        let id = s.question()["step"].as_str().context("asked")?.to_owned();
        assert_eq!(look(&mut s, &id)?["identity"], "work");
        far.answer(&mut s, &json!(id), false)?;
        assert_eq!(look(&mut s, &id)?, V::Null);
        s.driver_event(refused.clone())?;
        // One a page came to by itself, until its gate ends.
        s.driver_event(
            json!({"request":"r1","class":"pay","site":"https://bank.example",
            "from":"https://shop.example","method":"POST","navigation":true,"tab":"t"}),
        )?;
        far.settle(&mut s)?;
        let page = gate(&s)?;
        assert_eq!(look(&mut s, &page)?["site"], "https://bank.example");
        let judge = s.judge.as_mut().context("judge")?;
        assert!(judge.step(&page, now_ms()).is_some());
        assert!(judge.step(&page, now_ms() + 24 * 3600 * 1000).is_none());
        // Without latch nothing has a handle.
        let latch = s.latch.take();
        assert_eq!(look(&mut s, &page)?, V::Null);
        s.latch = latch;
        // Revoked, its agent waits for nothing.
        click(&mut s, &mut driver, "pay")?;
        far.settle(&mut s)?;
        s.driver_event(refused)?;
        let pay = gate(&s)?;
        assert_eq!(look(&mut s, &pay)?["class"], "pay");
        let lease = s.peers[&1].bound.as_ref().context("an agent")?.lease_id();
        let lease = serde_json::from_value(json!({"type":"lease","lease_id":lease}))?;
        let out = far.provider.revoke(&lease, now_ms()).expect("signed");
        far.pump(&mut s, out)?;
        assert_eq!(look(&mut s, &pay)?, V::Null);
        let judge = s.judge.as_ref().context("judge")?;
        assert_eq!(judge.last_step(), None, "none kept");
        fs::remove_dir_all(account)?;
        Ok(())
    }

    #[test]
    #[cfg(not(fuzzing))]
    fn latch_gets_one_receipt_for_each_operation() -> Result<()> {
        let (account, mut s, mut driver, mut far) = latched()?;
        let kid = s.latch.as_ref().context("latch")?.kid();
        let receipts = |far: &Far| -> Vec<V> {
            let of = far.heard.iter().filter(|v| v["type"] == "receipt");
            of.map(|v| v["receipt"].clone()).collect()
        };
        let refused = json!({"error":true,"refused":"x"});
        // Allowed and done.
        let ask = click(&mut s, &mut driver, "read")?;
        far.settle(&mut s)?;
        s.driver_event(ask)?;
        let done = s.last["operation_id"].clone();
        s.driver_event(json!({"result":{}}))?;
        // Refused by latch's rules.
        click(&mut s, &mut driver, "pay")?;
        far.settle(&mut s)?;
        s.driver_event(refused.clone())?;
        // Refused by the driver, which found the page changed.
        click(&mut s, &mut driver, "read")?;
        far.settle(&mut s)?;
        s.driver_event(refused.clone())?;
        // A person said yes, then no.
        let ask = click(&mut s, &mut driver, "submit")?;
        far.settle(&mut s)?;
        let step = s.question()["step"].clone();
        far.answer(&mut s, &step, true)?;
        s.driver_event(ask)?;
        s.driver_event(json!({"result":{}}))?;
        far.settle(&mut s)?;
        let said = receipts(&far);
        let outcomes: Vec<&V> = said.iter().map(|r| &r["outcome"]).collect();
        let no = |reason: &str| json!({"type":"refused","reason":reason});
        let yes = json!({"type":"done"});
        assert_eq!(
            outcomes,
            [&yes, &no("denied"), &no("revalidation_failed"), &yes]
        );
        assert_eq!(said[0]["operation_id"], done);
        assert_eq!(said[0].get("approval_id"), None);
        assert!(said[3]["approval_id"].is_string(), "{said:?}");
        assert!(s.log.unacked(&kid).is_empty(), "all acked");
        assert_eq!(s.log.last().context("last")?["state"], "done");

        // The channel goes, and this receipt with it: sent on the next.
        click(&mut s, &mut driver, "read")?;
        s.wired(latch::Wire::Down)?;
        s.driver_event(refused.clone())?;
        far.deaf = true;
        far.connect(&mut s)?;
        assert_eq!(receipts(&far).len(), 4);
        let owed = s.log.unacked(&kid);
        assert_eq!(owed[0]["outcome"], no("provider_unreachable"));
        far.deaf = false;
        far.connect(&mut s)?;
        assert_eq!(receipts(&far)[4..], owed);
        assert!(s.log.unacked(&kid).is_empty());
        // One lost on a channel that stays: sent again there, in time.
        far.deaf = true;
        click(&mut s, &mut driver, "pay")?;
        far.settle(&mut s)?;
        s.driver_event(refused.clone())?;
        far.settle(&mut s)?;
        far.deaf = false;
        s.resume()?;
        far.settle(&mut s)?;
        assert_eq!(receipts(&far).len(), 5);
        s.owed.sent.values_mut().for_each(|at| *at = 0);
        s.resume()?;
        far.settle(&mut s)?;
        assert_eq!(receipts(&far).len(), 6);

        // A person takes over while latch is asked.
        click(&mut s, &mut driver, "submit")?;
        far.settle(&mut s)?;
        let pending = s.last["operation_id"].clone();
        let ask = json!({"type":"receipt_query","query_id":"q",
            "operation_ids":[done, pending, "gone"]});
        s.wired(latch::Wire::Line(ask.to_string().into_bytes()))?;
        let _ = far.settle(&mut s);
        let answer = far.heard.iter().find(|v| v["type"] == "receipt_answer");
        let answer = answer.context("answered")?;
        assert_eq!(answer["receipts"], json!([said[0]]));
        assert_eq!(answer["pending"], json!([pending]));
        assert_eq!(answer["missing"], json!(["gone"]));
        s.change(Control::Paused, "handoff")?;
        s.driver_event(refused)?;
        far.settle(&mut s)?;
        let last = receipts(&far).pop().context("a receipt")?;
        assert_eq!(last["outcome"], no("takeover"));
        // One it never sent is refused, not taken.
        let ack = json!({"type":"receipt_ack","operation_id":"x","seq":1});
        s.wired(latch::Wire::Line(ack.to_string().into_bytes()))?;
        assert_eq!(far.rx.try_recv()?["tag"], "meaning.unknown_operation");
        fs::remove_dir_all(account)?;
        Ok(())
    }

    #[test]
    #[cfg(not(fuzzing))]
    fn a_caller_tag_is_what_the_contract_says() {
        let long = "a".repeat(128);
        let longer = "a".repeat(129);
        for (tag, ok) in [
            ("acp:session-41", true),
            ("97520772-0cc8-48c0-bb00-80326321bc45", true),
            ("7._:-", true),
            (long.as_str(), true),
            (longer.as_str(), false),
            ("", false),
            ("-a", false),
            ("a b", false),
            ("a\n", false),
            ("é", false),
            ("https://x.example/", false),
        ] {
            let frame = json!({"type":"receipt","receipt":{"operation_id":"o","epoch":1,
                "seq":1,"outcome":{"type":"done"},"at_ms":1,
                "caller":{"org.job-harness/acp-session":tag}}});
            let said = latch_seam::decode::decode_value(
                latch_seam::validate::Target::HostToProvider,
                frame.to_string().as_bytes(),
            );
            assert_eq!((is_caller_tag(tag), said.is_ok()), (ok, ok), "{tag:?}");
        }
    }

    #[test]
    #[cfg(not(fuzzing))]
    fn latch_is_told_the_callers_tag_only_once_it_agreed_to_it() -> Result<()> {
        let (account, mut s, mut driver, mut far) = latched()?;
        let meta = json!({"org.job-harness/acp-session":"acp:session-41"});
        let refused = json!({"error":true,"refused":"x"});
        let mut tagged = |s: &mut Session, far: &mut Far, tag: V| -> Result<(V, V)> {
            let mut call = |s: &mut Session, mut a: V| -> Result<()> {
                a["epoch"] = json!(s.epoch);
                a["acpSession"] = tag.clone();
                s.request(1, a)?;
                let sent = last(&mut driver, "action");
                assert!(sent["action"]["op"].is_string());
                assert_eq!(sent["action"].get("acpSession"), None, "{sent}");
                Ok(())
            };
            // A read is described too.
            call(s, json!({"op":"inspect","id":"i"}))?;
            s.driver_event(json!({"read":[{"site":"https://shop.example","needed":true}]}))?;
            far.settle(s)?;
            s.driver_event(json!({"result":{}}))?;
            let ticket = s.last["next"].clone();
            call(s, json!({"op":"click","ticket":ticket,"id":"c"}))?;
            s.driver_event(json!({"dispatch":s.last["operation_id"],"tab":"t",
                "policy":{"class":"read","site":"https://shop.example"}}))?;
            far.settle(s)?;
            // What the page then asks for by itself is not the caller's call.
            s.driver_event(json!({"request":"1","class":"submit",
                "site":"https://shop.example","method":"POST","navigation":false}))?;
            far.settle(s)?;
            s.driver_event(refused.clone())?;
            far.settle(s)?;
            Ok((
                s.last["operation_id"].clone(),
                s.log.last().context("logged")?["caller"].clone(),
            ))
        };
        // The callers of the frames of one kind sent since.
        let callers = |far: &mut Far, kind: &str, part: &str| -> Vec<Option<V>> {
            let of = far.heard.iter().filter(|v| v["type"] == kind);
            of.map(|v| v[part].get("caller").cloned()).collect()
        };

        // Not agreed: only this host's own log has it.
        let (first, logged) = tagged(&mut s, &mut far, json!("acp:session-41"))?;
        assert_eq!(logged, meta);
        assert_eq!(
            callers(&mut far, "describe", "descriptor"),
            [None, None, None]
        );
        assert_eq!(callers(&mut far, "receipt", "receipt"), [None]);
        let auth = far.heard.iter().find(|v| v["type"] == "auth");
        assert_eq!(
            auth.context("auth")?["capabilities"],
            json!(["seam.core", "seam.provider", "seam.passkey"])
        );

        // Agreed: on what the caller asked for and its receipt.
        far.provider.offers.push("seam.caller_meta");
        far.heard.clear();
        far.connect(&mut s)?;
        let (_, logged) = tagged(&mut s, &mut far, json!("acp:session-41"))?;
        assert_eq!(logged, meta);
        let mut said = callers(&mut far, "describe", "descriptor");
        let page = far.heard.iter().filter(|v| v["type"] == "describe");
        let page = page.map(|v| v["descriptor"]["type"] == "page");
        said.retain(|c| c.is_some());
        assert_eq!(page.filter(|p| *p).count(), 1, "described and valid");
        assert_eq!(said, [Some(meta.clone()), Some(meta.clone())]);
        assert_eq!(
            callers(&mut far, "receipt", "receipt"),
            [Some(meta.clone())]
        );

        // Malformed or none: the call goes on without it.
        for tag in [
            json!("a b"),
            json!(""),
            json!(7),
            json!("a".repeat(129)),
            V::Null,
        ] {
            far.heard.clear();
            let (_, logged) = tagged(&mut s, &mut far, tag)?;
            assert_eq!(logged, V::Null);
            assert!(
                callers(&mut far, "describe", "descriptor")
                    .iter()
                    .all(Option::is_none)
            );
            assert_eq!(callers(&mut far, "receipt", "receipt"), [None]);
        }

        // What is said later goes by the channel it is said on.
        far.deaf = true;
        let (owed, _) = tagged(&mut s, &mut far, json!("acp:session-41"))?;
        far.deaf = false;
        for agreed in [true, false] {
            far.heard.clear();
            if !agreed {
                far.provider.offers.pop();
            }
            far.connect(&mut s)?;
            let ask = json!({"type":"receipt_query","query_id":"q",
                "operation_ids":[first, owed]});
            s.wired(latch::Wire::Line(ask.to_string().into_bytes()))?;
            let _ = far.settle(&mut s);
            let answer = far.heard.iter().find(|v| v["type"] == "receipt_answer");
            let receipts = answer.context("answered")?["receipts"].clone();
            let receipts = receipts.as_array().context("receipts")?;
            assert_eq!(receipts.len(), 2);
            for r in receipts {
                assert_eq!(r.get("caller"), agreed.then_some(&meta));
            }
            if agreed {
                assert_eq!(
                    callers(&mut far, "receipt", "receipt"),
                    [Some(meta.clone())]
                );
            }
        }
        fs::remove_dir_all(account)?;
        Ok(())
    }

    #[test]
    #[cfg(not(fuzzing))]
    fn no_answer_or_no_channel_refuses_and_nothing_is_sent_again() -> Result<()> {
        let (account, mut s, mut driver, mut far) = latched()?;
        far.held = Some(vec![]);
        // latch takes too long: refused, and its answer then changes nothing.
        let ask = click(&mut s, &mut driver, "read")?;
        far.settle(&mut s)?;
        s.judge.as_mut().context("judge")?.overdue(now_ms() + 5_000);
        s.resume()?;
        let said = last(&mut driver, "dispatch");
        assert_eq!(said["why"], "latch did not answer in time");
        let late = far.held.replace(vec![]).unwrap_or_default();
        far.pump(&mut s, late)?;
        assert_eq!(last(&mut driver, "dispatch"), V::Null);
        s.driver_event(json!({"error":true,"refused":"x"}))?;
        // The channel goes while it decides, a read waits and a page asks.
        click(&mut s, &mut driver, "read")?;
        s.driver_event(
            json!({"request":"r1","class":"read","site":"https://cdn.example",
            "method":"GET","navigation":false}),
        )?;
        far.settle(&mut s)?;
        assert_eq!(last(&mut driver, "request"), V::Null);
        let described = far.described();
        s.wired(latch::Wire::Down)?;
        let said: Vec<V> = std::iter::from_fn(|| driver.try_recv().ok()).collect();
        let refused = |kind: &str| {
            said.iter().any(|v| {
                v.get(kind).is_some()
                    && v["ok"] == false
                    && v["why"]
                        .as_str()
                        .is_some_and(|w| w.contains("cannot be reached"))
            })
        };
        assert!(refused("dispatch") && refused("request"), "{said:?}");
        assert!(said.iter().any(|v| v["guard"]["live"] == false), "{said:?}");
        // Back again: nothing is described or dispatched a second time, and
        // what latch decided before is not taken.
        far.held = None;
        far.connect(&mut s)?;
        assert_eq!(far.described(), described);
        assert_eq!(last(&mut driver, "dispatch"), V::Null);
        s.driver_event(ask)?;
        assert_eq!(
            last(&mut driver, "dispatch")["ok"],
            false,
            "another operation"
        );
        fs::remove_dir_all(account)?;
        Ok(())
    }

    #[test]
    #[cfg(not(fuzzing))]
    fn latch_decides_reads_and_what_pages_ask_for() -> Result<()> {
        let (account, mut s, mut driver, mut far) = latched()?;
        s.driver_event(json!({"error":true,"refused":"x"})).ok();
        let read = |s: &mut Session| -> Result<()> {
            let epoch = s.epoch.clone();
            s.request(1, json!({"op":"inspect","epoch":epoch,"id":"i"}))?;
            s.driver_event(json!({"read":[{"site":"https://a.example","needed":true},
                {"site":"https://b.example","needed":false},{"needed":false}]}))
        };
        read(&mut s)?;
        assert_eq!(last(&mut driver, "read"), V::Null, "not before latch says");
        far.settle(&mut s)?;
        let said = last(&mut driver, "read");
        assert_eq!(said["read"], json!([true, true, true]), "{said}");
        assert_eq!(far.described(), 2, "each site once");
        s.driver_event(json!({"result":{}}))?;
        // At `strict` it is asked about, and a yes in latch covers one read.
        let strict = provider::Settings {
            level: policy::Level::Strict,
            ..Default::default()
        };
        far.provider.set("work", strict);
        read(&mut s)?;
        far.settle(&mut s)?;
        assert_eq!(last(&mut driver, "read")["why"], host::ASKED);
        s.driver_event(json!({"error":true,"refused":"x"}))?;
        let q = s.question();
        assert_eq!(
            (&q["latch"], &q["site"]),
            (&json!(true), &json!("https://a.example"))
        );
        far.answer(&mut s, &q["step"], true)?;
        assert_eq!(s.question(), V::Null);
        read(&mut s)?;
        far.settle(&mut s)?;
        assert_eq!(
            last(&mut driver, "read")["read"],
            json!([true, false, true])
        );
        s.driver_event(json!({"result":{}}))?;
        // A page's requests: the same one is asked about once, and each gets
        // its own answer.
        far.provider.set("work", provider::Settings::default());
        let before = far.described();
        for id in ["r1", "r2"] {
            s.driver_event(
                json!({"request":id,"class":"read","site":"https://cdn.example",
                "method":"GET","navigation":false}),
            )?;
        }
        assert_eq!(last(&mut driver, "request"), V::Null);
        far.settle(&mut s)?;
        let said: Vec<V> = std::iter::from_fn(|| driver.try_recv().ok())
            .filter(|v| v["request"].is_string())
            .collect();
        assert_eq!(said.len(), 2, "{said:?}");
        assert!(said.iter().all(|v| v["ok"] == true), "{said:?}");
        assert_eq!(far.described(), before + 1);
        fs::remove_dir_all(account)?;
        Ok(())
    }

    #[test]
    #[cfg(not(fuzzing))]
    fn a_page_sends_only_what_who_drove_last_may() -> Result<()> {
        let (account, mut s, mut driver, _replies) = admitted()?;
        s.driver_event(json!({"error":true,"refused":"x"}))?;
        let dir = account.join("work");
        let mut may = |s: &mut Session, class: &str, acted: bool| -> Result<bool> {
            s.acted = acted.then(|| latch_seam::page::LastAction {
                tab: "t".into(),
                class: latch_seam::types::ConsequenceClass::Submit,
                origin: "https://s.example".into(),
                dispatched_at_ms: now_ms(),
            });
            while driver.try_recv().is_ok() {}
            s.driver_event(
                json!({"request":"1","class":class,"site":"https://s.example",
                "method":"GET","navigation":false,"tab":"t"}),
            )?;
            Ok(driver.try_recv()?["ok"] == true)
        };
        assert!(may(&mut s, "unknown", false)?, "nothing is enforced");
        s.guards = true;
        fs::write(
            dir.join(host::FILE),
            r#"{"enforced":true,"level":"default"}"#,
        )?;
        assert!(may(&mut s, "read", false)?);
        assert!(!may(&mut s, "unknown", false)?);
        assert!(may(&mut s, "unknown", true)?, "part of its action");
        // Gone, the agent still answers for what it left.
        let drove::Drove::Agent { bound, .. } = s.drove.clone() else {
            panic!("an agent drove");
        };
        s.event(Event::Gone(1))?;
        assert!(may(&mut s, "unknown", true)?);
        assert!(may(&mut s, "read", false)?);
        assert!(!may(&mut s, "unknown", false)?);
        // Its lease over, nothing goes, unless its handoff waits for a person.
        let by = |handoff| drove::Drove::Agent {
            bound: bound.clone().lapsed(),
            handoff,
        };
        s.drove(by(false));
        assert!(!may(&mut s, "read", false)?);
        assert!(!may(&mut s, "read", true)?);
        s.drove(by(true));
        assert!(may(&mut s, "read", false)?);
        assert!(!may(&mut s, "unknown", false)?);
        // A person drove last, or nobody: theirs. No record: refused.
        for (drove, ok) in [
            (drove::Drove::Person, true),
            (drove::Drove::Unknown, false),
            (drove::Drove::Nobody, true),
        ] {
            s.drove(drove);
            assert_eq!(may(&mut s, "unknown", false)?, ok);
        }
        // Revoked, even a handoff ends.
        s.drove(by(true));
        grants::handle(
            &account,
            &json!({"op":"revoke","agent":"a"}),
            grants::now_ms(),
        )?;
        assert!(!may(&mut s, "read", false)?);
        fs::remove_dir_all(account)?;
        Ok(())
    }

    #[test]
    #[cfg(not(fuzzing))]
    fn a_page_belongs_to_who_drove_it_last() -> Result<()> {
        let (account, mut s, _driver, _replies) = admitted()?;
        fn drove(s: &Session) -> &'static str {
            match &s.drove {
                drove::Drove::Unknown | drove::Drove::Nobody => "nobody",
                drove::Drove::Agent { handoff: false, .. } => "agent",
                drove::Drove::Agent { handoff: true, .. } => "handoff",
                drove::Drove::Person => "person",
            }
        }
        fn ask(s: &mut Session, id: Id, op: &str) -> Result<()> {
            let epoch = s.epoch.clone();
            s.request(id, json!({"op":op,"epoch":epoch,"id":9}))
        }
        s.driver_event(json!({"error":true}))?;
        assert_eq!(drove(&s), "agent");
        ask(&mut s, 1, "handoff")?;
        assert_eq!(drove(&s), "handoff");
        let (tx, _viewer) = mpsc::channel(64);
        s.event(Event::Join(
            2,
            Peer {
                role: Role::Viewer,
                tx,
                sent: 0,
                waiting: false,
                watch: false,
                hidden: false,
                bound: None,
                from: None,
            },
        ))?;
        assert_eq!(drove(&s), "handoff", "watching is not driving");
        ask(&mut s, 2, "take")?;
        assert_eq!(drove(&s), "person");
        ask(&mut s, 2, "release")?;
        assert_eq!(drove(&s), "person", "until an agent takes control");
        ask(&mut s, 1, "inspect")?;
        s.driver_event(json!({"result":{}}))?;
        assert_eq!(drove(&s), "agent");
        s.event(Event::Gone(1))?;
        assert_eq!(drove(&s), "agent", "connected or not");
        ask(&mut s, 2, "take")?;
        s.event(Event::Gone(2))?;
        assert_eq!(drove(&s), "person", "their viewer gone too");
        assert_eq!(drove::load(&s.dir, true, None), s.drove, "saved");
        fs::remove_dir_all(account)?;
        Ok(())
    }

    #[test]
    #[cfg(not(fuzzing))]
    fn a_revoke_that_reported_success_comes_before_no_dispatch() -> Result<()> {
        let revoke = |account: &Path| {
            grants::handle(
                account,
                &json!({"op":"revoke","agent":"a"}),
                grants::now_ms(),
            )
        };
        // A revoke under way: the dispatch waits for it, then is refused.
        let (account, mut s, _driver, _replies) = admitted()?;
        let lock = fs::File::options()
            .write(true)
            .create(true)
            .truncate(false)
            .open(account.join("grants.lock"))?;
        lock.lock()?;
        let writer = std::thread::spawn({
            let account = account.clone();
            move || {
                std::thread::sleep(Duration::from_millis(100));
                let mut g = grants::load(&account).unwrap();
                g.grants[0].revoked_at_ms = Some(1);
                fs::write(account.join("grants.json"), serde_json::to_vec(&g).unwrap()).unwrap();
                drop(lock);
            }
        });
        let op = s.last["operation_id"].clone();
        s.driver_event(json!({"dispatch":op}))?;
        writer.join().unwrap();
        assert_eq!(s.last["state"], "admitted");
        fs::remove_dir_all(account)?;
        // Raced: what the log holds once the revoke reports is final.
        let mut started = 0;
        for i in 0..60u64 {
            let (account, mut s, _driver, _replies) = admitted()?;
            let op = s.last["operation_id"].clone();
            let revoked = std::thread::spawn({
                let account = account.clone();
                move || {
                    std::thread::sleep(Duration::from_micros(i * 50));
                    revoke(&account).unwrap();
                    oplog::receipt(&account.join("work")).unwrap()
                }
            });
            std::thread::sleep(Duration::from_millis(1));
            s.driver_event(json!({"dispatch":op}))?;
            let reported = revoked.join().unwrap();
            assert_eq!(reported["state"], s.last["state"], "trial {i}");
            started += u32::from(s.last["state"] == "pending");
            fs::remove_dir_all(account)?;
        }
        eprintln!("{started} of 60 dispatched before the revoke");
        Ok(())
    }

    #[test]
    #[cfg(not(fuzzing))]
    fn a_lapsed_lease_closes_only_a_connection_nothing_waits_on() -> Result<()> {
        let (account, mut s, _driver, mut replies) = admitted()?;
        let lapse = |s: &mut Session| {
            let p = s.peers.get_mut(&1).unwrap();
            p.bound = p.bound.take().map(handshake::Bound::lapsed);
        };
        let op = s.last["operation_id"].clone();
        s.driver_event(json!({"dispatch":op}))?;
        lapse(&mut s);
        // In flight: it finishes and is reported, then the connection ends.
        s.event(Event::Ended(1))?;
        s.driver_event(json!({"result":{}}))?;
        s.event(Event::Ended(1))?;
        assert!(s.peers.is_empty() && s.driver.is_none());
        let mut last = V::Null;
        while let Ok(m) = replies.try_recv() {
            let v: V = serde_json::from_str(&m.into_text()?)?;
            if v["id"] == 2 {
                last = v;
            }
        }
        assert!(last["result"].is_object(), "{last}");
        // The peer's sender is gone, so its socket closes.
        assert_eq!(
            replies.try_recv().unwrap_err(),
            mpsc::error::TryRecvError::Disconnected
        );
        fs::remove_dir_all(account)?;

        // Waiting for a person, it stays while the grant does, and hears
        // the handback; an observing agent keeps its events the same way.
        for observing in [false, true] {
            let (account, mut s, _driver, _replies) = admitted()?;
            s.pending = None;
            lapse(&mut s);
            if observing {
                let p = s.peers.get_mut(&1).unwrap();
                p.bound = p.bound.take().map(handshake::Bound::observing);
            } else {
                s.parked = Some((1, json!(3)));
            }
            s.event(Event::Ended(1))?;
            assert!(s.peers.contains_key(&1));
            grants::handle(
                &account,
                &json!({"op":"revoke","agent":"a"}),
                grants::now_ms(),
            )?;
            s.event(Event::Ended(1))?;
            assert!(s.peers.is_empty() && s.parked.is_none());
            fs::remove_dir_all(account)?;
        }
        Ok(())
    }

    #[test]
    fn switches_only_inside_an_install() {
        let exe = Path::new("/h/browser-relay/versions/0.1.0-abc/bin/browser-relay-core");
        assert_eq!(
            current_link(exe),
            Some(PathBuf::from("/h/browser-relay/current"))
        );
        assert_eq!(
            current_link(Path::new("/src/target/release/browser-relay-core")),
            None
        );
    }

    #[test]
    fn approval_requires_waiter_and_cannot_resume_after_agent_loss() -> Result<()> {
        let dir = std::env::temp_dir().join(fresh());
        fs::create_dir(&dir)?;
        let (tx, _rx) = mpsc::channel(16);
        let mut s = Session::new(dir.clone(), tx, vec!["device_approval".into()])?;
        let (send, _receive) = mpsc::channel(16);
        for (id, role) in [(1, Role::Agent), (2, Role::Approver)] {
            s.event(Event::Join(
                id,
                Peer {
                    role,
                    tx: send.clone(),
                    sent: 0,
                    waiting: false,
                    watch: false,
                    hidden: false,
                    bound: None,
                    from: None,
                },
            ))?;
        }
        s.change(Control::Paused, "handoff")?;
        s.request(2, json!({"op":"device_approval","epoch":s.epoch}))?;
        assert_eq!(s.control, Control::Paused);
        s.parked = Some((1, json!(1)));
        s.request(2, json!({"op":"device_approval","epoch":s.epoch}))?;
        assert_eq!(s.control, Control::Human(2));
        let stale = s.epoch.clone();
        s.event(Event::Gone(1))?;
        s.request(2, json!({"op":"release","epoch":stale}))?;
        assert_eq!(s.control, Control::Paused);
        fs::remove_dir_all(dir)?;
        Ok(())
    }

    #[test]
    fn takeover_drops_inflight_reads_and_stale_user_events() -> Result<()> {
        let dir = std::env::temp_dir().join(fresh());
        fs::create_dir(&dir)?;
        let (tx, _driver) = mpsc::channel(16);
        let mut s = Session::new(dir.clone(), tx, vec!["inspect".into(), "point".into()])?;
        let (agent, mut replies) = mpsc::channel(8);
        let (human, _screen) = mpsc::channel(16);
        for (id, tx) in [(1, agent), (2, human)] {
            s.event(Event::Join(
                id,
                Peer {
                    role: if id == 2 { Role::Viewer } else { Role::Agent },
                    tx,
                    sent: 0,
                    waiting: false,
                    watch: false,
                    hidden: false,
                    bound: None,
                    from: None,
                },
            ))?;
        }
        let epoch = s.epoch.clone();
        s.request(1, json!({"op":"inspect","epoch":epoch,"id":1}))?;
        s.request(2, json!({"op":"take","epoch":epoch}))?;
        let mine = s.epoch.clone();
        s.request(2, json!({"op":"point","epoch":mine}))?;
        assert!(s.keys.is_empty());
        s.driver_event(json!({"result":{"tree":"private"}}))?;
        let msg = replies.try_recv()?.into_text()?;
        assert!(msg.contains("error") && !msg.contains("private"));
        s.event(Event::Gone(2))?;
        assert_eq!(s.control, Control::Paused);
        assert!(dir.join("paused").exists());
        fs::remove_dir_all(dir)?;
        Ok(())
    }
    #[cfg(not(fuzzing))]
    #[test]
    fn a_person_goes_before_a_login_that_has_not_begun_and_after_one_that_has() -> Result<()> {
        for must in [false, true] {
            for begun in [false, true] {
                let dir = std::env::temp_dir().join(fresh());
                fs::create_dir(&dir)?;
                let (tx, _driver) = mpsc::channel(16);
                let mut s = Session::new(dir.clone(), tx, vec!["inspect".into()])?;
                let (agent, mut replies) = mpsc::channel(16);
                let (human, _screen) = mpsc::channel(16);
                for (id, role, tx) in [(1, Role::Agent, agent), (2, Role::Viewer, human)] {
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
                    s.event(Event::Join(id, peer))?;
                }
                // An agent's read is under way.
                let epoch = s.epoch.clone();
                s.request(1, json!({"op":"inspect","epoch":epoch,"id":1}))?;
                let (ready, mut rest) = tokio::sync::oneshot::channel();
                s.order(sync::Order::Hold { must, ready })?;
                if begun {
                    s.driver_event(json!({"result":{"tree":"page"}}))?;
                    assert!(rest.try_recv()?);
                    while replies.try_recv().is_ok() {}
                    let epoch = s.epoch.clone();
                    s.request(1, json!({"op":"inspect","epoch":epoch,"id":2}))?;
                    let msg = replies.try_recv()?.into_text()?;
                    assert!(msg.contains("Refused before acting"), "{msg}");
                }
                let epoch = s.epoch.clone();
                s.request(2, json!({"op":"take","epoch":epoch}))?;
                // Only what must go shares the browser with a person.
                assert_eq!(s.control == Control::Human(2), must || !begun);
                if !begun {
                    s.driver_event(json!({"result":{"tree":"page"}}))?;
                    assert_eq!(rest.try_recv()?, must);
                }
                s.order(sync::Order::Free)?;
                assert_eq!(s.control, Control::Human(2));
                assert!(s.moving.is_none());
                fs::remove_dir_all(dir)?;
            }
        }
        Ok(())
    }
    #[cfg(not(fuzzing))]
    #[test]
    fn of_two_people_who_ask_while_a_login_moves_one_gets_control_and_both_hear() -> Result<()> {
        for left in [false, true] {
            let dir = std::env::temp_dir().join(fresh());
            fs::create_dir(&dir)?;
            let (tx, _driver) = mpsc::channel(16);
            let mut s = Session::new(dir.clone(), tx, vec!["inspect".into()])?;
            let mut screens = vec![];
            for id in [2, 3] {
                let (tx, screen) = mpsc::channel(16);
                screens.push(screen);
                let peer = Peer {
                    role: Role::Viewer,
                    tx,
                    sent: 0,
                    waiting: false,
                    watch: false,
                    hidden: false,
                    bound: None,
                    from: None,
                };
                s.event(Event::Join(id, peer))?;
            }
            let (ready, mut rest) = tokio::sync::oneshot::channel();
            s.order(sync::Order::Hold { must: false, ready })?;
            assert!(rest.try_recv()?);
            // The first presses twice, and keeps its place.
            for (id, key) in [(2, 1), (3, 1), (2, 2)] {
                let epoch = s.epoch.clone();
                s.request(id, json!({"op":"take","epoch":epoch,"id":key}))?;
            }
            assert_eq!(s.control, Control::Agent);
            if left {
                s.event(Event::Gone(2))?;
            }
            s.order(sync::Order::Free)?;
            assert_eq!(s.control, Control::Human(if left { 3 } else { 2 }));
            let mut told = false;
            while let Ok(m) = screens[1].try_recv() {
                told |= m.into_text()?.contains("Control changed");
            }
            assert_eq!(told, !left, "only one who did not get it hears so");
            fs::remove_dir_all(dir)?;
        }
        Ok(())
    }
    #[test]
    fn a_departed_viewers_input_never_completes_the_agents_receipt() -> Result<()> {
        // Issue #46: after a crash the agent's ticket is pending. A viewer's point
        // whose sender leaves before the reply is still the viewer's, not the agent's.
        let dir = std::env::temp_dir().join(fresh());
        fs::create_dir(&dir)?;
        let (tx, _driver) = mpsc::channel(8);
        let mut s = Session::new(dir.clone(), tx.clone(), vec![])?;
        s.last = json!({"ticket":"unique"});
        s.record("pending")?;
        let mut s = Session::new(dir.clone(), tx, vec!["point".into()])?;
        assert_eq!(s.control, Control::Paused);
        let (send, _screen) = mpsc::channel(16);
        s.event(Event::Join(
            2,
            Peer {
                role: Role::Viewer,
                tx: send,
                sent: 0,
                waiting: false,
                watch: false,
                hidden: false,
                bound: None,
                from: None,
            },
        ))?;
        let epoch = s.epoch.clone();
        s.request(2, json!({"op":"take","epoch":epoch}))?;
        assert_eq!(s.control, Control::Human(2));
        let mine = s.epoch.clone();
        s.request(2, json!({"op":"point","epoch":mine}))?;
        assert!(s.pending.as_ref().is_some_and(|p| p.human));
        s.event(Event::Gone(2))?;
        s.driver_event(json!({"result":{}}))?;
        // The restart already made it unknown; the viewer's reply leaves it so.
        let held = json!({"ticket":"unique","state":"unknown"});
        assert_eq!(
            (&s.last["ticket"], &s.last["state"]),
            (&held["ticket"], &held["state"])
        );
        let disk = oplog::receipt(&dir)?;
        assert_eq!(
            (&disk["ticket"], &disk["state"]),
            (&held["ticket"], &held["state"])
        );
        assert_eq!(disk["operation_id"], s.last["operation_id"]);
        assert!(!s.observed);
        fs::remove_dir_all(dir)?;
        Ok(())
    }
    #[test]
    fn filming_stops_while_every_viewer_is_hidden() -> Result<()> {
        let dir = std::env::temp_dir().join(fresh());
        fs::create_dir(&dir)?;
        let (tx, mut driver) = mpsc::channel(64);
        let mut s = Session::new(dir.clone(), tx, vec![])?;
        let join = |s: &mut Session, id| -> Result<_> {
            let (tx, rx) = mpsc::channel(64);
            let peer = Peer {
                role: Role::Viewer,
                tx,
                sent: 0,
                waiting: false,
                watch: false,
                hidden: false,
                bound: None,
                from: None,
            };
            s.event(Event::Join(id, peer))?;
            Ok(rx)
        };
        // Whether the driver was last told to film, if it was told anything.
        let mut film = || {
            let mut last = None;
            while let Ok(v) = driver.try_recv() {
                last = v["stream"].as_bool().or(last)
            }
            last
        };
        // The answers and pictures a viewer got, in order.
        let got = |rx: &mut mpsc::Receiver<Message>| {
            let mut out = vec![];
            while let Ok(m) = rx.try_recv() {
                match m {
                    Message::Binary(b) => out.push(String::from_utf8(b.to_vec()).unwrap()),
                    Message::Text(t) => {
                        let v: V = serde_json::from_str(&t).unwrap();
                        if let Some(on) = v["result"]["looking"].as_bool() {
                            out.push(format!("{} {on}", v["id"]))
                        }
                    }
                    _ => {}
                }
            }
            out
        };
        let look = |s: &mut Session, id, n: u8, on: bool| {
            s.event(Event::Request(id, json!({"op":"looking","id":n,"on":on})))
        };
        let ack = |s: &mut Session, id| s.event(Event::Request(id, json!({"op":"ack"})));
        let picture = |s: &mut Session, name: &str| {
            let epoch = s.epoch.clone();
            s.driver_event(json!({"frame":STANDARD.encode(name),"tabs":[],"epoch":epoch}))
        };
        let mut a = join(&mut s, 1)?;
        let first = |rx: &mut mpsc::Receiver<Message>| match rx.try_recv() {
            Ok(Message::Text(t)) => serde_json::from_str::<V>(&t).unwrap(),
            other => panic!("{other:?}"),
        };
        assert_eq!(first(&mut a)["looking"], true);
        assert_eq!(film(), Some(true));
        picture(&mut s, "one")?;
        assert_eq!(got(&mut a), ["one"]);

        // Hidden with a picture on its way. One the driver had already sent is dropped.
        look(&mut s, 1, 1, false)?;
        assert_eq!(film(), Some(false));
        picture(&mut s, "late")?;
        ack(&mut s, 1)?;
        assert_eq!(got(&mut a), ["1 false"]);

        // Another viewer starts it again, with nothing old, and the hidden one gets none.
        let mut b = join(&mut s, 2)?;
        assert_eq!(film(), Some(true));
        assert_eq!(got(&mut b), [] as [&str; 0]);
        picture(&mut s, "two")?;
        assert_eq!(got(&mut b), ["two"]);
        assert_eq!(got(&mut a), [] as [&str; 0]);

        // Shown again on a still page: the answer, then the picture on hand.
        look(&mut s, 1, 2, true)?;
        assert_eq!(got(&mut a), ["2 true", "two"]);
        assert_eq!(film(), None, "it never stopped for the other viewer");
        // Shown again before it confirmed the last one: that comes first.
        look(&mut s, 1, 3, false)?;
        look(&mut s, 1, 4, true)?;
        assert_eq!(got(&mut a), ["3 false", "4 true"]);
        ack(&mut s, 1)?;
        assert_eq!(got(&mut a), ["two"]);
        ack(&mut s, 1)?;

        // The only one looking leaves.
        look(&mut s, 1, 5, false)?;
        assert_eq!(film(), None);
        s.event(Event::Gone(2))?;
        assert_eq!(film(), Some(false));
        look(&mut s, 1, 6, true)?;
        assert_eq!(film(), Some(true));

        // Only the person in control is filmed for. Hidden, they keep control.
        let _c = join(&mut s, 3)?;
        let epoch = s.epoch.clone();
        s.event(Event::Request(1, json!({"id":9,"op":"take","epoch":epoch})))?;
        assert_eq!(film(), Some(true));
        look(&mut s, 1, 7, false)?;
        assert_eq!(film(), Some(false));
        assert_eq!(s.control, Control::Human(1));
        look(&mut s, 1, 8, true)?;
        assert_eq!(film(), Some(true));
        // A connection starts out shown, whatever the last one said.
        look(&mut s, 1, 9, false)?;
        s.event(Event::Gone(1))?;
        s.event(Event::Gone(3))?;
        let _a = join(&mut s, 4)?;
        let epoch = s.epoch.clone();
        s.event(Event::Request(4, json!({"id":9,"op":"take","epoch":epoch})))?;
        assert_eq!(film(), Some(true));
        // A browser that cannot show its pages never sends the picture to wait for.
        s.blind = true;
        assert!(first(&mut join(&mut s, 5)?).get("looking").is_none());
        fs::remove_dir_all(dir)?;
        Ok(())
    }
    #[test]
    fn a_viewer_that_floods_the_host_is_cut_off_alone() -> Result<()> {
        let dir = std::env::temp_dir().join(fresh());
        fs::create_dir(&dir)?;
        // As full as the real ones get, and nobody reads them meanwhile.
        let (tx, mut driver) = mpsc::channel(64);
        let mut s = Session::new(dir.clone(), tx, vec![])?;
        let (tx, mut rx) = mpsc::channel(32);
        let peer = Peer {
            role: Role::Viewer,
            tx,
            sent: 0,
            waiting: false,
            watch: false,
            hidden: false,
            bound: None,
            from: None,
        };
        s.event(Event::Join(1, peer))?;
        for n in 0..128 {
            s.event(Event::Request(
                1,
                json!({"op":"looking","id":n,"on":n % 2 == 1}),
            ))?;
        }
        while rx.try_recv().is_ok() {}
        assert!(rx.is_closed(), "it is cut off");
        s.event(Event::Gone(1))?;
        let mut film = None;
        while let Ok(v) = driver.try_recv() {
            film = v["stream"].as_bool().or(film)
        }
        assert_eq!(film, Some(false));
        fs::remove_dir_all(dir)?;
        Ok(())
    }
    #[test]
    fn the_host_carries_on_while_the_driver_is_behind() -> Result<()> {
        let dir = std::env::temp_dir().join(fresh());
        fs::create_dir(&dir)?;
        let (tx, mut driver) = mpsc::channel(64);
        let mut s = Session::new(dir.clone(), tx, vec![])?;
        let mut screens = vec![];
        for id in 1..=3 {
            let (tx, rx) = mpsc::channel(32);
            screens.push(rx);
            let peer = Peer {
                role: Role::Viewer,
                tx,
                sent: 0,
                waiting: false,
                watch: false,
                hidden: false,
                bound: None,
                from: None,
            };
            s.event(Event::Join(id, peer))?;
        }
        for rx in &mut screens {
            while rx.try_recv().is_ok() {}
        }
        while driver.try_recv().is_ok() {}
        let look = |s: &mut Session, id, on: bool| {
            s.event(Event::Request(id, json!({"op":"looking","id":1,"on":on})))
        };
        for id in 1..=3 {
            look(&mut s, id, false)?;
        }
        // Nothing is read, by the viewers or the driver.
        for id in 1..=3 {
            for n in 0..40 {
                look(&mut s, id, n % 2 == 0)?;
            }
        }
        fs::remove_dir_all(dir)?;
        Ok(())
    }
    #[test]
    fn dispatching_is_recorded_when_the_driver_asks_and_only_while_fresh() -> Result<()> {
        let dir = std::env::temp_dir().join(fresh());
        fs::create_dir(&dir)?;
        let (tx, mut driver) = mpsc::channel(64);
        let mut s = Session::new(dir.clone(), tx, vec!["inspect".into(), "click".into()])?;
        s.dispatch = true;
        let (send, mut screen) = mpsc::channel(64);
        // What the agent was told about its click (request 2).
        let mut told = || {
            let mut last = V::Null;
            while let Ok(m) = screen.try_recv() {
                if let Message::Text(t) = m {
                    let v: V = serde_json::from_str(&t).unwrap();
                    if v["id"] == 2 {
                        last = v
                    }
                }
            }
            last
        };
        let peer = |role| Peer {
            role,
            tx: send.clone(),
            sent: 0,
            waiting: false,
            watch: false,
            hidden: false,
            bound: None,
            from: None,
        };
        s.event(Event::Join(1, peer(Role::Agent)))?;
        s.event(Event::Join(2, peer(Role::Viewer)))?;
        let states = |dir: &Path| -> Result<Vec<String>> {
            Ok(fs::read_to_string(dir.join(oplog::FILE))?
                .lines()
                .map(|l| {
                    serde_json::from_str::<V>(l).unwrap()["state"]
                        .as_str()
                        .unwrap()
                        .to_owned()
                })
                .collect())
        };
        let inspect = |s: &mut Session| -> Result<()> {
            let epoch = s.epoch.clone();
            s.request(1, json!({"id":1,"op":"inspect","epoch":epoch}))?;
            s.driver_event(json!({"result":{}}))
        };
        let click = |s: &mut Session| -> Result<V> {
            let (epoch, ticket) = (s.epoch.clone(), s.last["next"].clone());
            s.request(
                1,
                json!({"id":2,"op":"click","epoch":epoch,"ticket":ticket}),
            )?;
            Ok(s.last["operation_id"].clone())
        };
        let drain = |driver: &mut tokio::sync::mpsc::Receiver<V>| {
            let mut out = vec![];
            while let Ok(v) = driver.try_recv() {
                out.push(v)
            }
            out
        };
        // Asked while fresh: dispatching, then done.
        inspect(&mut s)?;
        let op = click(&mut s)?;
        assert!(drain(&mut driver).iter().any(|v| v["operation"] == op));
        assert_eq!(
            s.status()["last"]["state"],
            "pending",
            "clients still see pending"
        );
        s.driver_event(json!({"dispatch":op}))?;
        assert!(drain(&mut driver).contains(&json!({"dispatch":op,"ok":true})));
        s.driver_event(json!({"result":{}}))?;
        assert_eq!(states(&dir)?, ["admitted", "dispatching", "done"]);
        assert!(told().get("result").is_some());
        // A takeover first: dispatching is refused, and so is the action.
        let op = click(&mut s)?;
        let epoch = s.epoch.clone();
        s.request(2, json!({"id":3,"op":"take","epoch":epoch}))?;
        s.driver_event(json!({"dispatch":op}))?;
        assert!(drain(&mut driver).contains(&json!({"dispatch":op,"ok":false})));
        s.driver_event(json!({"error":true,"refused":"Control changed"}))?;
        assert_eq!(states(&dir)?[3..], ["admitted", "refused"]);
        // Under a new epoch the agent hears the page may have changed.
        assert!(told()["error"].as_str().unwrap().contains("page changed"));
        let epoch = s.epoch.clone();
        s.request(2, json!({"id":4,"op":"release","epoch":epoch}))?;
        // A refusal after dispatching is not a refusal: unknown.
        inspect(&mut s)?;
        let op = click(&mut s)?;
        s.driver_event(json!({"dispatch":op}))?;
        s.driver_event(json!({"error":true,"refused":"Late"}))?;
        assert_eq!(states(&dir)?[5..], ["admitted", "dispatching", "unknown"]);
        // The agent hears what the log says: uncertain, not refused, and why.
        let error = told()["error"].as_str().unwrap().to_owned();
        assert!(error.starts_with("Outcome uncertain or page changed (Late)"));
        // Finishing without asking broke protocol: unknown.
        inspect(&mut s)?;
        click(&mut s)?;
        s.driver_event(json!({"result":{}}))?;
        assert_eq!(states(&dir)?[8..], ["admitted", "unknown"]);
        assert!(
            told()["error"]
                .as_str()
                .unwrap()
                .starts_with("Outcome uncertain")
        );
        fs::remove_dir_all(dir)?;
        Ok(())
    }
    #[test]
    fn crash_during_action_requires_review_and_preserves_ticket() -> Result<()> {
        let dir = std::env::temp_dir().join(fresh());
        fs::create_dir(&dir)?;
        let (tx, _rx) = mpsc::channel(8);
        let mut s = Session::new(dir.clone(), tx.clone(), vec![])?;
        s.last = json!({"ticket":"unique","text":"sensitive"});
        s.record("pending")?;
        let restarted = Session::new(dir.clone(), tx.clone(), vec![])?;
        // On restart the cut-off action is unknown at once, and the agent stays
        // out until a person reviews, even across another restart.
        assert_eq!(restarted.control, Control::Paused);
        assert_eq!(restarted.last["state"], "unknown");
        drop(restarted);
        let mut restarted = Session::new(dir.clone(), tx, vec![])?;
        assert_eq!(restarted.control, Control::Paused);
        restarted.change(Control::Human(2), "takeover")?;
        restarted.change(Control::Agent, "handback")?;
        assert_eq!(restarted.control, Control::Agent);
        let disk = oplog::receipt(&dir)?;
        assert_eq!(
            (&disk["ticket"], &disk["state"]),
            (&json!("unique"), &json!("unknown"))
        );
        let log = fs::read_to_string(dir.join(oplog::FILE))?;
        assert!(!log.contains("sensitive"));
        assert_eq!(
            log.lines().count(),
            3,
            "admitted, dispatching, unknown: {log}"
        );
        fs::remove_dir_all(dir)?;
        Ok(())
    }
}
