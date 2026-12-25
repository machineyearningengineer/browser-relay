//! Replays traces of the login sync model (spec/p5/p5.qnt, latch's P5) against
//! the host's half of it: `Logins`, which src/sync.rs saves and acts on. The
//! other half, what an extension does, is replayed in replay.test.ts.
//!
//! The site, the clock, the wire and latch's log are not under test here, so
//! the trace itself says what they did (spec/p5/README.md).
use crate::logins::{Before, Copy, From, Logins, Now, Todo};
use anyhow::{Context, Result, ensure};
use latch_seam::types::{SyncFrame, SyncOutcome};
use serde::Deserialize;
use serde_json::json;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::Path,
    process::Command,
};

const SPEC: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/spec/p5/p5.qnt");
const SITE: &str = "shop.test";
/// The model waits 3 of its steps for a queued jar, and SEAM 24 hours.
const STEP_MS: i64 = 8 * 60 * 60 * 1000;
const LIVE: i64 = 9;

#[derive(Clone, Debug, Deserialize)]
struct Msg {
    kind: String,
    d: i64,
    #[serde(rename = "gen")]
    generation: i64,
    seq: i64,
    epoch: i64,
    hk: i64,
    recipe: bool,
    t: i64,
    tok: i64,
    replace: bool,
    lo: i64,
}
#[derive(Clone, Debug, Deserialize)]
struct PMsg {
    kind: String,
    n: i64,
    k: i64,
}
#[derive(Clone, Debug, Deserialize)]
struct Act {
    kind: String,
    d: i64,
    arg: String,
    m: Msg,
    p: PMsg,
}
#[derive(Clone, Copy, Debug, PartialEq, Deserialize)]
struct Slot {
    tok: i64,
    src: i64,
    #[serde(rename = "gen")]
    generation: i64,
    lo: i64,
}
const EMPTY: Slot = Slot {
    tok: 0,
    src: 0,
    generation: 0,
    lo: 0,
};
#[derive(Clone, Debug, Deserialize)]
struct Device {
    #[serde(rename = "gen")]
    generation: i64,
}
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Host {
    up: bool,
    sync_on: bool,
    hk: i64,
    epoch: i64,
    selected: bool,
    jar: Slot,
    brw: Slot,
    checking: bool,
    prev_jar: Slot,
    prev_brw: Slot,
    paired: BTreeSet<i64>,
    grants: BTreeSet<i64>,
    revoked: BTreeSet<i64>,
    last_seq: BTreeMap<i64, i64>,
    logouts: BTreeMap<i64, i64>,
    known: i64,
    head: i64,
    last_hb: i64,
}
#[derive(Clone, Debug, Deserialize)]
struct Provider {
    log: BTreeMap<i64, i64>,
    granted: BTreeSet<i64>,
}
#[derive(Clone, Debug, Deserialize)]
struct Model {
    dev: BTreeMap<i64, Device>,
    host: Host,
    provider: Provider,
    valid: BTreeSet<i64>,
    now: i64,
}

/// What both sides can show of the host.
#[derive(Debug, PartialEq)]
struct Seen {
    on: bool,
    epoch: i64,
    selected: bool,
    checking: bool,
    jar: Slot,
    browser: Slot,
    previous: (Slot, Slot),
    members: BTreeSet<i64>,
    removed: BTreeSet<i64>,
    /// Each paired key, its last number and its logout count.
    keys: Vec<(i64, i64, i64)>,
}

impl Model {
    /// A browser that holds a session the site has ended is signed out.
    fn alive(&self, s: Slot) -> Slot {
        if self.valid.contains(&s.tok) {
            s
        } else {
            EMPTY
        }
    }
    /// The host could admit an agent now (C5): latch.rs decides this.
    fn current(&self) -> bool {
        let h = &self.host;
        h.up && h.known == h.head && self.now - h.last_hb <= 2
    }
    fn seen(&self) -> Seen {
        let h = &self.host;
        Seen {
            on: h.sync_on,
            epoch: h.epoch,
            selected: h.selected,
            checking: h.checking,
            jar: h.jar,
            browser: self.alive(h.brw),
            previous: (h.prev_jar, self.alive(h.prev_brw)),
            members: (&(&h.paired & &h.grants) - &h.revoked).clone(),
            removed: h.revoked.clone(),
            keys: h
                .paired
                .iter()
                .map(|k| (*k, h.last_seq[k], h.logouts[k]))
                .collect(),
        }
    }
}

const fn kid(d: i64, generation: i64) -> i64 {
    d * 10 + generation
}

/// The host: its real state, and a browser and sealed files that are numbers.
#[derive(Default)]
struct World {
    logins: Logins,
    browser: i64,
    files: BTreeMap<String, i64>,
    made: u64,
}

impl World {
    fn new() -> Self {
        let mut w = Self::default();
        w.logins.pair("11", "11", "", None, 0);
        w.logins.grant("11");
        w.logins.sites.entry(SITE.into()).or_default().selected = true;
        w
    }
    fn file(&mut self, tok: i64) -> String {
        self.made += 1;
        let name = self.made.to_string();
        self.files.insert(name.clone(), tok);
        name
    }
    fn site(&self) -> crate::logins::Site {
        self.logins.sites.get(SITE).cloned().unwrap_or_default()
    }

    fn frame(m: &Msg) -> Result<SyncFrame> {
        let key = |hk: i64| latch_seam::decode::b64url_encode(&[hk as u8; 32]);
        let mut f = json!({"type": m.kind, "seq": m.seq, "logouts": m.lo, "site": SITE});
        if m.kind != "logout" {
            f["epoch"] = json!(m.epoch);
        }
        if m.kind == "jar" {
            f["recipe_version"] = json!(if m.recipe { 1 } else { 2 });
            f["sealing_key"] = json!(key(m.hk));
            f["exported_at_ms"] = json!(m.t * STEP_MS);
            f["replace"] = json!(m.replace);
            f["sealed"] = json!({"enc": key(1), "ct": "A".repeat(43)});
        }
        Ok(serde_json::from_value(f)?)
    }

    /// A frame, decided as `Sync::decide` does. Returns the model's word for it.
    fn receive(&mut self, m: &Msg, at: &Model) -> Result<&'static str> {
        let key = kid(m.d, m.generation).to_string();
        let frame = Self::frame(m)?;
        let sealing = latch_seam::decode::b64url_encode(&[at.host.hk as u8; 32]);
        let judge = |w: &Self, valid: bool| {
            let now = Now {
                on: true,
                current: at.current(),
                sealing_key: &sealing,
                versions: &[1],
                valid,
                ms: (at.now * STEP_MS) as u64,
            };
            w.logins.judge(&key, &frame, &now)
        };
        let Some(mut outcome) = judge(self, false) else {
            return Ok("unknown_key");
        };
        let valid = at.valid.contains(&self.browser);
        if outcome == SyncOutcome::Import {
            outcome = judge(self, valid).context("No outcome")?;
        }
        self.logins.take(&key, &frame, outcome);
        if outcome == SyncOutcome::Import {
            let before = Before {
                from: self.site().browser.filter(|_| valid),
                file: valid.then(|| self.file(self.browser)),
                version: 1,
            };
            let jar = Copy {
                from: From {
                    key,
                    logouts: m.lo as u64,
                },
                file: self.file(m.tok),
                version: 1,
            };
            self.logins.begin(SITE, jar, before);
            self.browser = m.tok;
        }
        Ok(match outcome {
            SyncOutcome::NotMember => "unknown_key",
            SyncOutcome::Logout => "logout",
            SyncOutcome::Replay => "replay",
            SyncOutcome::SyncOff => "sync_off",
            SyncOutcome::Unavailable => "unavailable",
            SyncOutcome::Busy => "busy",
            SyncOutcome::StaleHostKey => "stale_host_key",
            SyncOutcome::UnknownRecipe => "unknown_recipe",
            SyncOutcome::StaleEpoch => "stale_epoch",
            SyncOutcome::Select => "select",
            SyncOutcome::Delete => "delete",
            SyncOutcome::NotSelected => "not_selected",
            SyncOutcome::Expired => "expired",
            SyncOutcome::Kept => "kept",
            SyncOutcome::Import => "import",
        })
    }

    /// The browser does what the state owes, as `Sync::settle` makes it.
    fn settle(&mut self, valid: &BTreeSet<i64>) -> Result<()> {
        for (site, todo) in self.logins.todo() {
            if let Todo::Restore(before) = &todo {
                let file = before.file.as_ref().context("Nothing to put back")?;
                let tok = *self.files.get(file).context("Its file is gone")?;
                if valid.contains(&tok) {
                    self.browser = tok;
                    self.logins.done(&site, &todo);
                    continue;
                }
                self.logins.abandon(&site, &todo);
            }
            self.browser = 0;
            self.logins.done(&site, &Todo::Clear);
        }
        // Every sealed file nothing names is deleted.
        let needed = self.logins.files();
        self.files.retain(|name, _| needed.contains(name));
        ensure!(needed.len() == self.files.len(), "A file it names is gone");
        Ok(())
    }

    /// Does what one step of the model did to the host. `was` is the model
    /// before it and `is` after.
    fn step(&mut self, act: &Act, was: &Model, is: &Model) -> Result<()> {
        match act.kind.as_str() {
            "pair" => {
                let last = was.dev[&act.d].generation;
                let after = (last > 0).then(|| kid(act.d, last).to_string());
                let key = kid(act.d, last + 1).to_string();
                self.logins.pair(&key, &key, "", after.as_deref(), 0);
            }
            "receive" | "receiveNoReply" => {
                let said = self.receive(&act.m, was)?;
                ensure!(said == act.arg, "the host said {said}");
            }
            "check" => {
                let kept = self.logins.end(SITE, was.valid.contains(&self.browser));
                ensure!(kept == (act.arg == "commit"), "the host kept it: {kept}");
            }
            "restore" => {
                let jar = self.site().jar.context("No stored login")?;
                self.logins.lost(SITE);
                self.browser = self.files[&jar.file];
                let signed_out = Before {
                    from: None,
                    file: None,
                    version: 1,
                };
                self.logins.begin(SITE, jar, signed_out);
                ensure!(self.logins.end(SITE, is.valid.contains(&self.browser)));
            }
            "loseSession" | "hostSignOut" => self.browser = 0,
            "liveSignIn" => {
                // `Sync::person_in` looks when a person takes the browser.
                self.logins.lost(SITE);
                self.browser = is.host.brw.tok;
            }
            "hostRotate" => self.browser = is.host.brw.tok,
            "deleteSite" => self.logins.delete(SITE),
            "setSync" => self.logins.switch(act.arg == "on"),
            "lock" => self.logins.switch(false),
            "hostProvider" => match act.p.kind.as_str() {
                "grant" => self.logins.grant(&act.p.k.to_string()),
                "revoke" if act.p.n == was.host.known + 1 => {
                    self.logins.remove(&[act.p.k.to_string()].into(), 1);
                }
                _ => {}
            },
            "pull" => {
                let log = was.provider.log.range(was.host.known + 1..);
                let gone = log.map(|(_, k)| k.to_string()).collect();
                self.logins.remove(&gone, 1);
                for k in &was.provider.granted {
                    self.logins.grant(&k.to_string());
                }
            }
            "hostRestart" => {
                self.logins = serde_json::from_value(serde_json::to_value(&self.logins)?)?;
                // The model's browser keeps what it was told, as one does that
                // had the time to write it.
                self.logins.written(|_| true);
                self.logins.reopen();
            }
            // The site, a device, the wire, latch and the clock.
            "login" | "deviceRotate" | "deviceLogout" | "exportJar" | "selectSite"
            | "deleteFrom" | "send" | "dropOld" | "contact" | "rotateHostKey" | "grant"
            | "removeDevice" | "heartbeat" | "lostKeyJar" | "lostKeyLogout" | "tick"
            | "goOnline" | "goOffline" | "connect" | "disconnect" | "drop" | "dropProvider"
            | "replay" => {}
            other => anyhow::bail!("Unmodelled step {other}"),
        }
        self.settle(&is.valid)
    }

    fn seen(&self, model: &Model) -> Result<Seen> {
        let site = self.site();
        let slot = |tok: i64, from: Option<&From>| -> Result<Slot> {
            if tok == 0 {
                return Ok(EMPTY);
            }
            let Some(f) = from else {
                return Ok(Slot {
                    tok,
                    src: LIVE,
                    ..EMPTY
                });
            };
            let key: i64 = f.key.parse()?;
            Ok(Slot {
                tok,
                src: key / 10,
                generation: key % 10,
                lo: f.logouts as i64,
            })
        };
        let stored = |c: Option<&Copy>| match c {
            Some(c) => slot(self.files[&c.file], Some(&c.from)),
            None => Ok(EMPTY),
        };
        let checking = site.checking.as_ref();
        // One taken back while it is checked leaves the browser at the check,
        // before any agent may use it.
        let browser = if checking.is_some() && site.browser.is_none() {
            EMPTY
        } else {
            slot(self.browser, site.browser.as_ref())?
        };
        let before = match checking.map(|c| &c.browser) {
            Some(b) => match &b.file {
                Some(file) => slot(self.files[file], b.from.as_ref())?,
                None => EMPTY,
            },
            None => EMPTY,
        };
        let id = |k: &String| k.parse::<i64>();
        let keys = &self.logins.keys;
        Ok(Seen {
            on: self.logins.on,
            epoch: site.epoch as i64,
            selected: site.selected,
            checking: checking.is_some(),
            jar: stored(site.jar.as_ref())?,
            browser: model.alive(browser),
            previous: (
                stored(checking.and_then(|c| c.jar.as_ref()))?,
                model.alive(before),
            ),
            members: keys
                .keys()
                .filter(|k| self.logins.member(k))
                .map(id)
                .collect::<Result<_, _>>()?,
            removed: keys
                .iter()
                .filter(|(_, k)| k.removed.is_some())
                .map(|(k, _)| id(k))
                .collect::<Result<_, _>>()?,
            keys: keys
                .iter()
                .map(|(k, v)| Ok((id(k)?, v.last_seq as i64, v.logouts as i64)))
                .collect::<Result<_>>()?,
        })
    }
}

/// Replays one trace. Returns the steps it had, by name and outcome.
fn replay(path: &Path) -> Result<Vec<String>> {
    let mut trace: itf::Trace<itf::Value> = serde_json::from_str(&fs::read_to_string(path)?)?;
    // A scenario that ends with a step that must fail leaves an empty state.
    let blank = |v: &itf::Value| matches!(v, itf::Value::Record(r) if !r.contains_key("s"));
    if trace.states.last().is_some_and(|s| blank(&s.value)) {
        trace.states.pop();
    }
    let mut world = World::new();
    let mut was: Option<Model> = None;
    let mut steps = Vec::new();
    for (n, state) in trace.states.into_iter().enumerate() {
        let itf::Value::Record(mut rec) = state.value else {
            anyhow::bail!("State {n} is not a record");
        };
        let act = Act::deserialize(rec.remove("act").context("No act")?)?;
        let is = Model::deserialize(rec.remove("s").context("No s")?)?;
        let here = || format!("{}: step {n}, {} {}", path.display(), act.kind, act.arg);
        if let Some(was) = &was {
            world.step(&act, was, &is).with_context(here)?;
        }
        let (model, host) = (is.seen(), world.seen(&is).with_context(here)?);
        ensure!(
            model == host,
            "{}\nmodel {model:?}\nhost  {host:?}\n{act:?}",
            here()
        );
        steps.push(format!("{} {}", act.kind, act.arg));
        was = Some(is);
    }
    Ok(steps)
}

/// Every trace Quint writes for `args`, replayed.
fn replay_all(name: &str, args: &[&str]) -> Result<(usize, BTreeSet<String>)> {
    let dir = std::env::temp_dir().join(format!("p5-{name}-{}", uuid::Uuid::new_v4().simple()));
    fs::create_dir(&dir)?;
    let out = dir.join(if args[0] == "test" {
        "{test}_{seq}.itf.json"
    } else {
        "{seq}.itf.json"
    });
    let ran = Command::new("quint")
        .args(args)
        .arg(SPEC)
        .arg(format!("--out-itf={}", out.display()))
        .output()
        .context("Quint did not start. See scripts/formal-tools.sh")?;
    ensure!(
        ran.status.success(),
        "quint {args:?}: {}{}",
        String::from_utf8_lossy(&ran.stdout),
        String::from_utf8_lossy(&ran.stderr)
    );
    let (mut count, mut steps) = (0, BTreeSet::new());
    for entry in fs::read_dir(&dir)? {
        steps.extend(replay(&entry?.path())?);
        count += 1;
    }
    fs::remove_dir_all(&dir)?;
    Ok((count, steps))
}

#[test]
fn login_sync_scenarios_replay_against_the_host() -> Result<()> {
    let (count, steps) = replay_all("tests", &["test", "--max-samples=1"])?;
    ensure!(count > 70, "Only {count} scenarios left a trace");
    // Every way the host can answer a frame, and end an import, was seen.
    for outcome in [
        "unknown_key",
        "logout",
        "replay",
        "sync_off",
        "unavailable",
        "busy",
        "stale_host_key",
        "unknown_recipe",
        "stale_epoch",
        "select",
        "delete",
        "not_selected",
        "expired",
        "kept",
        "import",
    ] {
        ensure!(
            steps.contains(&format!("receive {outcome}")),
            "No {outcome}"
        );
    }
    for step in [
        "check commit",
        "check rollback",
        "restore ",
        "pull ",
        "hostRestart ",
        "lock ",
    ] {
        ensure!(steps.contains(step), "No {step}");
    }
    Ok(())
}

#[test]
fn login_sync_random_traces_replay_against_the_host() -> Result<()> {
    let seed = std::env::var("P5_SEED").unwrap_or_else(|_| "0x5eed".into());
    let traces = std::env::var("P5_TRACES").unwrap_or_else(|_| "300".into());
    let (count, _) = replay_all(
        "run",
        &[
            "run",
            "--max-steps=40",
            &format!("--max-samples={traces}"),
            &format!("--n-traces={traces}"),
            &format!("--seed={seed}"),
        ],
    )?;
    ensure!(count > 100, "Only {count} traces were written");
    Ok(())
}
