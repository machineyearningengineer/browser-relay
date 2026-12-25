//! The relay host's side of SEAM's provider channel (latch docs/SEAM.md C3):
//! describes an agent's action, checks the signed decision that comes back,
//! and puts a person's answer to a question to the same checks. The provider
//! here is the built-in one, run in this process; the messages are the ones
//! latch gets, so only the transport differs.
//!
//! Nothing is enforced unless `action-policy.json` in the session directory
//! says so.
use crate::{
    devices::{self, Devices},
    grants,
    handshake::Bound,
    policy::Level,
    provider::{Lease, Out, Provider, Settings, Standing},
    sites::{self, Site},
};
use anyhow::{Context, Result, anyhow};
use ed25519_dalek::{SigningKey, VerifyingKey};
use latch_seam::{
    GENERATION,
    decode::{b64url_decode, b64url_encode, decode_value},
    meaning::{Clock, Held, ReadApproval, check_approval, check_decision, read_approved},
    page::{
        Driver, LastAction, OpenGate, PageAllow, PageApproval, PageHost, PageOutcome, PageSource,
        page_outcome,
    },
    sign::{
        ProviderTranscript, Role, key_id, open_as, sign_provider_transcript,
        verify_provider_welcome,
    },
    types::{
        Approval, Capability, ChannelBinding, Decision, Descriptor, Envelope, PayloadType,
        RevokeTarget,
    },
    validate::Target,
};
use serde_json::{Value as V, json};
use std::{
    collections::{BTreeMap, VecDeque},
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
};

/// Reads waiting for a person at once, and approvals of reads not used yet.
const READS: usize = 16;
/// Questions open at once about what pages do by themselves.
const PAGES: usize = 8;
/// Decisions kept that let what a page asks for next through unasked.
const ALLOWED: usize = 256;

/// What a person set for the session's Identity.
pub const FILE: &str = "action-policy.json";
/// What approvals left standing, for the agents' grants they were given under.
pub const STANDING: &str = "standing.json";
/// The one channel to the built-in provider.
const CHANNEL: u64 = 1;
/// Decision and approval IDs remembered so none is used twice. Each is only
/// good for five minutes, so only the newest matter.
const USED: usize = 1024;
/// How long a decision counts, as the provider signs it.
const ALLOW_MS: u64 = 5 * 60 * 1000;

/// What everything an agent tries meets while its setting is damaged.
pub const DAMAGED: &str = "this session's action policy setting cannot be read, so nothing is allowed. Ask the person at the browser host to run browser-relay policy on, or policy off, for it";

/// The level to enforce, or `None` where the policy only records. The one
/// place the default is set. A setting that cannot be read is never taken for
/// off: it is an error, which allows nothing.
pub fn enforced(dir: &Path) -> Option<Result<Level, &'static str>> {
    let v: V = match fs::read(dir.join(FILE)) {
        Err(e) if e.kind() == ErrorKind::NotFound => return None,
        Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_default(),
        Err(_) => V::Null,
    };
    if v["enforced"] == false {
        return None;
    }
    let level = v["level"].as_str().and_then(Level::parse);
    Some(level.filter(|_| v["enforced"] == true).ok_or(DAMAGED))
}

/// Whether an answer given there may be used: not once its device is removed,
/// nor while nobody can tell.
pub fn answers(dir: &Path, from: Option<&str>) -> bool {
    devices::device(from).is_none() || Devices::read(dir).is_ok_and(|d| d.paired(from))
}
pub use devices::origin;

/// The action the driver is ready to dispatch.
pub struct Operation<'a> {
    pub id: &'a str,
    pub ticket: &'a str,
    pub epoch: u64,
    /// The driver's name for it.
    pub op: &'a str,
    /// What the driver said about it: class, site and whether it goes to a
    /// password field.
    pub said: &'a V,
}

/// A question only a person can answer.
#[derive(Clone, Debug)]
pub struct Question {
    pub request_id: String,
    decision_id: String,
    pub until_ms: u64,
    /// Approving it also covers later ones of its class by this agent there.
    pub stands: bool,
}

/// One site whose content the driver captured, or the name of a tab there.
pub struct Captured<'a> {
    pub site: Option<&'a str>,
    /// Without it the whole read fails, so a person is asked about it.
    pub needed: bool,
}

/// A read a person was asked about: open, or approved and not used up. The
/// approval covers one later read with the same operation, lease and site. For
/// what a page asked for by itself, one later request that matches it.
struct Read {
    question: Question,
    id: String,
    op: String,
    ticket: String,
    epoch: u64,
    said: V,
    agent: String,
    lease_id: String,
    approved: bool,
    /// Where it was approved.
    from: Option<String>,
}

pub enum Ruling {
    Allow,
    Ask(Question),
    /// Not to be done, and what to tell the agent.
    Refuse(&'static str),
}

pub const PERSON: &str = "a person must do this step. Hand off, saying what is needed";
const NOT_ALLOWED: &str = "this browser's policy does not allow it";
const PAGE_ASKED: &str =
    "a person has been asked whether it may. Wait, then repeat the step that led here";
const PAGE_PERSON: &str = "only a person may do that. Hand off, saying what is needed";
const ENDED: &str = "the agent's grant or lease ended";
pub const ASKED: &str =
    "a person has been asked whether you may read this site. Wait, then try again";
const UNKNOWN: &str = "the browser host could not decide whether to allow it";

pub struct Judge {
    provider: Provider,
    key: VerifyingKey,
    dir: PathBuf,
    identity: String,
    /// The grant each agent's standing approvals were given under.
    grants: BTreeMap<String, String>,
    used: VecDeque<String>,
    /// The same for what pages asked for by themselves, as `request`.
    /// Approving one that leaves a standing grant is not kept here.
    reads: Vec<Read>,
    /// Standing approvals of devices while `devices.json` cannot be read.
    unsure: Vec<Standing>,
    /// `sites.json` as last read, and what it says.
    sites: (Vec<u8>, Vec<Site>),
    /// What the provider allowed pages, oldest first, and at which level.
    allowed: (Option<Level>, VecDeque<PageAllow>),
}

fn capabilities(v: &V) -> Result<Vec<Capability>> {
    Ok(serde_json::from_value(v.clone())?)
}

fn sent(out: Vec<Out>) -> Result<V> {
    out.into_iter()
        .find_map(|o| match o {
            Out::Send(CHANNEL, v) => Some(v),
            _ => None,
        })
        .context("The provider did not answer")
}

/// SEAM's name for what the driver does.
fn named(op: &str) -> &'static str {
    match op {
        "key" => "key",
        "text" => "type",
        "fill" | "select" | "password" => "fill",
        "upload" => "upload",
        "goto" | "back" => "navigate",
        "scroll" => "scroll",
        "tab" => "tab",
        "close" => "close",
        "inspect" => "snapshot",
        "screenshot" => "screenshot",
        // Page text in an action's answer.
        "read" => "read",
        // `click` and `point`, and anything new until it has a name.
        _ => "click",
    }
}

/// SEAM's name for what a page does by itself.
fn asks_for(said: &V) -> &'static str {
    if said["navigation"] == true {
        "navigation"
    } else {
        "request"
    }
}

impl Judge {
    /// Starts the built-in provider for the session in `dir` and opens its
    /// channel, each side proving its key as over a socket.
    pub fn open(dir: &Path) -> Result<Self> {
        let identity = grants::identity(dir)?;
        let signer = grants::provider_key(dir)?;
        let key = signer.verifying_key();
        let mut seed = [0u8; 32];
        getrandom::fill(&mut seed).map_err(|e| anyhow!("No randomness: {e}"))?;
        let host = SigningKey::from_bytes(&seed);
        let mut provider = Provider::new(signer, host.verifying_key());
        let hello = sent(
            provider
                .open(CHANNEL)
                .map_err(|e| anyhow!("No randomness: {e}"))?,
        )?;
        greet(&mut provider, &hello, &key, &host)?;
        let mut judge = Self {
            provider,
            key,
            dir: dir.into(),
            identity,
            grants: BTreeMap::new(),
            used: VecDeque::new(),
            reads: vec![],
            unsure: vec![],
            sites: Default::default(),
            allowed: Default::default(),
        };
        judge.restore()?;
        Ok(judge)
    }

    /// Loads what approvals left standing. A damaged file stops the judge
    /// from opening, so nothing is allowed by a guess.
    fn restore(&mut self) -> Result<()> {
        let v: V = match fs::read(self.dir.join(STANDING)) {
            Ok(bytes) => serde_json::from_slice(&bytes).context("standing.json is damaged")?,
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e.into()),
        };
        for s in v["standing"]
            .as_array()
            .context("standing.json is damaged")?
        {
            let text = |k: &str| s[k].as_str().map(String::from);
            let (Some(agent), Some(grant), Some(origin), Some(class), Some(expires_at_ms)) = (
                text("agent"),
                text("grant_id"),
                text("origin"),
                text("class"),
                s["expires_at_ms"].as_u64(),
            ) else {
                return Err(anyhow!("standing.json is damaged"));
            };
            self.grants.insert(agent.clone(), grant);
            self.provider.stand(Standing {
                agent,
                identity: self.identity.clone(),
                origin,
                class: Some(class),
                expires_at_ms,
                from: text("from"),
            });
        }
        Ok(())
    }

    fn save(&self) -> Result<()> {
        let standing: Vec<V> = self
            .provider
            .standing()
            .iter()
            .chain(&self.unsure)
            // A site a person allowed is kept in a file of its own.
            .filter(|s| s.class.is_some())
            .filter_map(|s| {
                let mut kept = json!({
                    "agent": s.agent, "grant_id": self.grants.get(&s.agent)?,
                    "origin": s.origin, "class": s.class, "expires_at_ms": s.expires_at_ms,
                });
                if let Some(from) = &s.from {
                    kept["from"] = json!(from);
                }
                Some(kept)
            })
            .collect();
        let bytes = serde_json::to_vec(&json!({"standing": standing}))?;
        grants::durable_write(&self.dir, STANDING, &bytes)
    }

    /// Reads the sites a person allowed, if that changed. What pages were let
    /// do before then no longer counts.
    fn sites(&mut self) -> Result<()> {
        let bytes = sites::read(&self.dir)?;
        if bytes != self.sites.0 {
            self.sites = (vec![], vec![]);
            self.allowed.1.clear();
            // A question may have its answer in what changed.
            self.reads.retain(|r| r.approved);
            let sites = sites::parse(&bytes)?;
            self.sites = (bytes, sites);
        }
        Ok(())
    }

    /// Drops what devices removed since had approved: a yes not used yet, and
    /// what stood where that was ended too. While nobody can tell, no device's
    /// approval counts, and none is lost.
    fn devices(&mut self) {
        let device = |from: &Option<String>| devices::device(from.as_deref()).is_some();
        let unsure = !self.unsure.is_empty();
        for s in self.unsure.drain(..) {
            self.provider.stand(s);
        }
        let standing = self.provider.standing();
        if !standing.iter().any(|s| device(&s.from)) && !self.reads.iter().any(|r| device(&r.from))
        {
            return;
        }
        let known = Devices::read(&self.dir);
        let taken = match &known {
            Ok(known) => {
                self.reads.retain(|r| known.paired(r.from.as_deref()));
                self.provider.take(|s| !known.keeps(s.from.as_deref()))
            }
            Err(_) => {
                self.reads.retain(|r| !device(&r.from));
                self.provider.take(|s| device(&s.from))
            }
        };
        if taken.is_empty() {
            return;
        }
        // What it let pages do no longer counts either.
        self.allowed.1.clear();
        if let Err(e) = known {
            if !unsure {
                eprintln!("Browser Relay: no paired device's approval counts: {e:#}");
            }
            self.unsure = taken;
        } else if let Err(e) = self.save() {
            // They are ended again after a restart.
            eprintln!("Browser Relay: could not save {STANDING}: {e}");
        }
    }

    /// What people changed outside the service since the last decision.
    fn changed(&mut self) -> Result<()> {
        self.sites()?;
        self.devices();
        Ok(())
    }

    /// Tells the provider about the lease the agent acts under. An agent
    /// granted again since starts with nothing standing.
    fn knows(&mut self, bound: &Bound, now: u64) -> Result<()> {
        let grant = bound.grant_id();
        if self.grants.get(&bound.agent).is_some_and(|g| g != grant) {
            let target: RevokeTarget =
                serde_json::from_value(json!({"type":"agent","agent":bound.agent}))?;
            self.provider
                .revoke(&target, now)
                .map_err(|e| anyhow!("{e:?}"))?;
            self.unsure.retain(|s| s.agent != bound.agent);
        }
        self.grants.insert(bound.agent.clone(), grant.into());
        self.changed()?;
        let mine = self.sites.1.iter();
        let mine = mine.filter(|s| s.agent == bound.agent && s.grant_id == grant);
        self.provider
            .sites(&bound.agent, &self.identity, mine.map(|s| s.origin.clone()));
        self.provider.issued(
            bound.lease_id(),
            Lease {
                agent: bound.agent.clone(),
                identities: vec![self.identity.clone()],
                expires_at_ms: bound.expires_at_ms(),
                parent_expires_at_ms: bound.parent_expires_at_ms(),
                ..Lease::default()
            },
        );
        Ok(())
    }

    /// Whether the agent may do this now. The caller has checked its grant,
    /// lease, control and epoch.
    pub fn ask(&mut self, o: &Operation<'_>, bound: &Bound, level: Level, now: u64) -> Ruling {
        self.decide(o, bound, level, now).unwrap_or_else(|e| {
            eprintln!("Browser Relay: could not decide an action: {e:#}");
            Ruling::Refuse(UNKNOWN)
        })
    }

    fn decide(
        &mut self,
        o: &Operation<'_>,
        bound: &Bound,
        level: Level,
        now: u64,
    ) -> Result<Ruling> {
        let class = o.said["class"].as_str().unwrap_or("unknown");
        let Some(origin) = o.said["site"].as_str() else {
            // A blank tab holds no site's content. Anything but looking around
            // in it has no site a person could be asked about.
            return Ok(if class == "read" {
                Ruling::Allow
            } else {
                Ruling::Refuse(PERSON)
            });
        };
        if !origin.starts_with("http") {
            // Not a web page, such as a file: neither read nor acted on.
            return Ok(Ruling::Refuse(PERSON));
        }
        let mut descriptor = self.describe(o, bound, class, origin, now);
        if o.said["password"] == true || o.op == "password" {
            descriptor["password_field"] = json!(true);
        }
        self.knows(bound, now)?;
        self.provider.set(
            &self.identity,
            Settings {
                level,
                ..Settings::default()
            },
        );
        let frame = json!({"type": "describe", "descriptor": descriptor});
        let reply = sent(
            self.provider
                .line(CHANNEL, frame.to_string().as_bytes(), now),
        )?;
        let envelope: Envelope = serde_json::from_value(reply["decision"].clone())
            .map_err(|_| anyhow!("no decision, but {}", reply["tag"]))?;
        let decision: Decision = open_as(
            &envelope,
            &[self.key],
            PayloadType::Decision,
            Target::Decision,
        )
        .map_err(|e| anyhow!("{e:?}"))?;
        let used: Vec<&str> = self.used.iter().map(String::as_str).collect();
        let held = Held {
            operation_id: o.id,
            origin,
            class: serde_json::from_value(json!(class))?,
            epoch: o.epoch,
            driver_since: None,
            ticket: Some(o.ticket),
            request_id: None,
            decision_id: None,
            evidence: None,
        };
        let clock = Clock {
            now_ms: now,
            consumed: &used,
        };
        check_decision(&decision, &held, &clock).map_err(|e| anyhow!("{e:?}"))?;
        let decision_id = decision.decision_id.to_string();
        self.spend(decision_id.clone());
        let verdict = serde_json::to_value(&decision.verdict)?;
        Ok(match (verdict["type"].as_str(), verdict["kind"].as_str()) {
            (Some("allow"), _) => Ruling::Allow,
            (Some("gate"), Some("ask")) => Ruling::Ask(Question {
                request_id: verdict["request_id"].as_str().context("No request")?.into(),
                decision_id,
                until_ms: *decision.expires_at_ms,
                stands: level != Level::Strict,
            }),
            (Some("gate"), _) => Ruling::Refuse(PERSON),
            _ => Ruling::Refuse(NOT_ALLOWED),
        })
    }

    fn describe(&self, o: &Operation<'_>, bound: &Bound, class: &str, origin: &str, now: u64) -> V {
        let mut d = json!({
            "type": "action", "operation_id": o.id, "identity": self.identity,
            "lease_id": bound.lease_id(), "op": named(o.op), "class": class,
            "origin": origin, "url": format!("{origin}/"), "epoch": o.epoch,
            "ticket": o.ticket, "at_ms": now,
        });
        if o.op == "request" {
            d["type"] = json!("page");
            d["op"] = json!(asks_for(o.said));
            d["method"] = o.said["method"].clone();
            if o.said["from"].is_string() {
                d["initiator"] = o.said["from"].clone();
            }
        }
        d
    }

    /// Whether a page may send a request it makes by itself, and if not, what
    /// to tell the agent. `page_outcome` decides, from what is known here. True
    /// if it is part of the agent's last action, as a redirect of it then is.
    pub fn page(
        &mut self,
        said: &V,
        (ticket, epoch): (&str, u64),
        (bound, level): (&Bound, Level),
        (handoff, last): (bool, Option<&LastAction>),
        now: u64,
    ) -> Result<bool, &'static str> {
        let id = uuid::Uuid::new_v4().to_string();
        let o = Operation {
            id: &id,
            ticket,
            epoch,
            op: "request",
            said,
        };
        let text = |k: &str| said[k].as_str().map(String::from);
        let (Some(class), Some(site)) = (text("class"), text("site")) else {
            return Err(PAGE_PERSON);
        };
        let descriptor = self.describe(&o, bound, &class, &site, now);
        let Ok(descriptor) = serde_json::from_value::<Descriptor>(descriptor) else {
            return Err(PAGE_PERSON);
        };
        let Descriptor::Page {
            op,
            class,
            initiator,
            ..
        } = &descriptor
        else {
            return Err(PAGE_PERSON);
        };
        if let Err(e) = self.changed() {
            eprintln!("Browser Relay: {e:#}");
            return Err(UNKNOWN);
        }
        if self.allowed.0 != Some(level) {
            self.allowed = (Some(level), VecDeque::new());
        }
        self.allowed.1.retain(|a| now < a.expires_at_ms);
        self.reads.retain(|r| now < r.question.until_ms);
        let source = PageSource {
            tab: text("tab"),
            // The driver asks about no other.
            touched: true,
            redirect_covered_by: text("redirect_of"),
        };
        let mut host = PageHost {
            driver: Driver::Agent {
                agent: bound.agent.clone(),
                lease_id: bound.lease_id().into(),
                // The caller holds revokes back until this has been answered.
                revoked: false,
                expires_at_ms: bound.expires_at_ms(),
                parent_expires_at_ms: bound.parent_expires_at_ms(),
                handoff_unresolved: handoff,
            },
            // It runs in this process.
            provider_current: true,
            last_action: last.cloned(),
            allows: vec![],
            open_gates: vec![],
            approvals: vec![],
        };
        // With nothing else to go by, only an action lets it through.
        if page_outcome(&descriptor, &source, &host, now) == Some(PageOutcome::LetThrough) {
            return Ok(true);
        }
        let here = |r: &&Read| r.op == "request" && r.said["site"] == *site;
        host.allows = self
            .allowed
            .1
            .iter()
            .filter(|a| a.origin == site)
            .cloned()
            .collect();
        host.open_gates = self
            .reads
            .iter()
            .filter(|r| here(r) && !r.approved)
            .filter_map(|r| {
                Some(OpenGate {
                    agent: r.agent.clone(),
                    identity: self.identity.clone(),
                    origin: site.clone(),
                    class: serde_json::from_value(r.said["class"].clone()).ok()?,
                })
            })
            .collect();
        let approvals: Vec<(String, PageApproval)> = self
            .reads
            .iter()
            .filter(|r| here(r) && r.approved)
            .filter_map(|r| Some((r.id.clone(), self.approval(r)?)))
            .collect();
        host.approvals = approvals.iter().map(|(_, a)| a.clone()).collect();
        match page_outcome(&descriptor, &source, &host, now) {
            Some(PageOutcome::LetThrough) => return Ok(false),
            Some(PageOutcome::UseApproval) => {
                // The one it matches, found by asking about each alone.
                let used = approvals.into_iter().find(|(_, a)| {
                    host.approvals = vec![a.clone()];
                    page_outcome(&descriptor, &source, &host, now) == Some(PageOutcome::UseApproval)
                });
                let (used, _) = used.ok_or(PAGE_PERSON)?;
                self.reads.retain(|r| r.id != used);
                return Ok(false);
            }
            Some(PageOutcome::Ask) => {}
            Some(PageOutcome::Refuse) if host.open_gates.iter().any(|g| g.class == *class) => {
                return Err(PAGE_ASKED);
            }
            _ => return Err(ENDED),
        }
        match self.ask(&o, bound, level, now) {
            Ruling::Allow => {
                if self.allowed.1.len() == ALLOWED {
                    self.allowed.1.pop_front();
                }
                self.allowed.1.push_back(PageAllow {
                    lease_id: bound.lease_id().into(),
                    identity: self.identity.clone(),
                    op: *op,
                    class: *class,
                    origin: site.clone(),
                    initiator: initiator.as_ref().map(|i| i.to_string()),
                    expires_at_ms: now + ALLOW_MS,
                });
                Ok(false)
            }
            Ruling::Ask(question)
                if self
                    .reads
                    .iter()
                    .filter(|r| r.op == "request" && !r.approved)
                    .count()
                    < PAGES =>
            {
                self.reads.push(Read {
                    question,
                    id: id.clone(),
                    op: "request".into(),
                    ticket: ticket.into(),
                    epoch,
                    said: said.clone(),
                    agent: bound.agent.clone(),
                    lease_id: bound.lease_id().into(),
                    approved: false,
                    from: None,
                });
                Err(PAGE_ASKED)
            }
            _ => Err(PAGE_PERSON),
        }
    }

    /// A person's yes to what a page asked for, as the contract matches it.
    fn approval(&self, r: &Read) -> Option<PageApproval> {
        let of = |k: &str| r.said[k].clone();
        let site = of("site").as_str()?.to_string();
        Some(PageApproval {
            lease_id: r.lease_id.clone(),
            identity: self.identity.clone(),
            op: serde_json::from_value(json!(asks_for(&r.said))).ok()?,
            class: serde_json::from_value(of("class")).ok()?,
            url: format!("{site}/"),
            origin: site,
            method: serde_json::from_value(of("method")).ok()?,
            expires_at_ms: r.question.until_ms,
        })
    }

    /// How many questions about reads and pages are open.
    pub fn waiting(&self) -> usize {
        self.reads.iter().filter(|r| !r.approved).count()
    }

    /// Which of the sites the driver captured may be returned, in order, or
    /// why none of it may. Each site is decided on its own (SEAM C3, Reads).
    pub fn read(
        &mut self,
        op: &str,
        ticket: &str,
        epoch: u64,
        captured: &[Captured<'_>],
        (bound, level): (&Bound, Level),
        now: u64,
    ) -> Result<Vec<bool>, &'static str> {
        self.reads.retain(|r| now < r.question.until_ms);
        if let Err(e) = self.changed() {
            eprintln!("Browser Relay: {e:#}");
            return Err(UNKNOWN);
        }
        let mut seen: BTreeMap<&str, bool> = BTreeMap::new();
        let mut spent = vec![];
        let mut refused = None;
        // The needed ones first: whether to ask about a site depends on it.
        let mut order: Vec<&Captured<'_>> = captured.iter().collect();
        order.sort_by_key(|c| !c.needed);
        for c in order {
            let Some(site) = c.site.filter(|s| !seen.contains_key(s)) else {
                continue;
            };
            let id = uuid::Uuid::new_v4().to_string();
            let said = json!({"class":"read","site":site});
            let o = Operation {
                id: &id,
                ticket,
                epoch,
                op,
                said: &said,
            };
            let mine =
                |r: &Read| r.lease_id == bound.lease_id() && r.op == op && r.said["site"] == site;
            let descriptor =
                serde_json::from_value::<Descriptor>(self.describe(&o, bound, "read", site, now));
            let pass = descriptor
                .ok()
                .and_then(|d| self.reads.iter().position(|r| self.passes(r, &d, now)));
            if let Some(pass) = pass {
                spent.push(self.reads[pass].id.clone());
                seen.insert(site, true);
                continue;
            }
            if self.reads.iter().any(|r| !r.approved && mine(r)) {
                // One question at a time.
                seen.insert(site, false);
                if c.needed {
                    refused = Some(ASKED);
                }
                continue;
            }
            let ruling = self.ask(&o, bound, level, now);
            seen.insert(site, matches!(ruling, Ruling::Allow));
            match ruling {
                Ruling::Allow => {}
                Ruling::Ask(question) if c.needed => {
                    refused = Some(ASKED);
                    if self.reads.len() < READS {
                        self.reads.push(Read {
                            question,
                            id: id.clone(),
                            op: op.into(),
                            ticket: ticket.into(),
                            epoch,
                            said: said.clone(),
                            agent: bound.agent.clone(),
                            lease_id: bound.lease_id().into(),
                            approved: false,
                            from: None,
                        });
                    }
                }
                Ruling::Ask(_) => {}
                Ruling::Refuse(why) if c.needed => refused = refused.or(Some(why)),
                Ruling::Refuse(_) => {}
            }
        }
        if let Some(why) = refused {
            // Nothing is returned, so no approval is used up.
            return Err(why);
        }
        self.reads.retain(|r| !spent.contains(&r.id));
        Ok(captured
            .iter()
            .map(|c| c.site.is_none_or(|s| seen.get(s) == Some(&true)))
            .collect())
    }

    fn passes(&self, r: &Read, d: &Descriptor, now: u64) -> bool {
        let Ok(op) = serde_json::from_value(json!(named(&r.op))) else {
            return false;
        };
        let approval = ReadApproval {
            lease_id: &r.lease_id,
            identity: &self.identity,
            op,
            origin: r.said["site"].as_str().unwrap_or_default(),
            expires_at_ms: r.question.until_ms,
        };
        r.approved && read_approved(d, &approval, now)
    }

    /// The first of these a person has yet to answer, as a viewer shows it.
    pub fn reading(&self, now: u64) -> Option<V> {
        let r = self
            .reads
            .iter()
            .filter(|r| !r.approved && now < r.question.until_ms)
            // The agent's own comes before a page's.
            .min_by_key(|r| r.op == "request")?;
        Some(
            json!({"step":r.question.request_id,"until":r.question.until_ms,
            "agent":r.agent,"op":r.op,"class":r.said["class"],"site":r.said["site"],
            "stands":r.question.stands}),
        )
    }

    /// A person answers a question about a read; `None` if there is none such.
    pub fn answer_read(
        &mut self,
        step: &str,
        yes: bool,
        from: Option<&str>,
        now: u64,
    ) -> Option<bool> {
        let at = self
            .reads
            .iter()
            .position(|r| !r.approved && r.question.request_id == step)?;
        let mut r = self.reads.remove(at);
        let o = Operation {
            id: &r.id,
            ticket: &r.ticket,
            epoch: r.epoch,
            op: &r.op,
            said: &r.said,
        };
        r.approved = self.answer(&o, &r.question, yes, from, now);
        r.from = from.map(String::from);
        let approved = r.approved;
        // One that left a standing grant covers what the page asks for next.
        let stands = r.op == "request"
            && self.provider.standing().iter().any(|s| {
                s.agent == r.agent
                    && s.identity == self.identity
                    && s.origin == r.said["site"]
                    && s.class.as_deref() == r.said["class"].as_str()
                    && now < s.expires_at_ms
            });
        if approved && !stands {
            self.reads.push(r);
        }
        Some(approved)
    }

    /// Someone else took control: nothing asked about before still counts.
    pub fn forget_reads(&mut self) {
        self.reads.clear();
        self.allowed.1.clear();
    }

    fn spend(&mut self, id: String) {
        if self.used.len() == USED {
            self.used.pop_front();
        }
        self.used.push_back(id);
    }

    /// Puts a person's answer to the provider. True if the operation may go
    /// ahead: the approval is signed, in time and for exactly this question.
    pub fn answer(
        &mut self,
        o: &Operation<'_>,
        q: &Question,
        yes: bool,
        from: Option<&str>,
        now: u64,
    ) -> bool {
        match self.approved(o, q, yes, from, now) {
            Ok(approved) => approved,
            Err(e) => {
                eprintln!("Browser Relay: a person's answer could not be used: {e}");
                false
            }
        }
    }

    fn approved(
        &mut self,
        o: &Operation<'_>,
        q: &Question,
        yes: bool,
        from: Option<&str>,
        now: u64,
    ) -> Result<bool> {
        let frame = sent(
            self.provider
                .answer(&q.request_id, yes, from, now)
                .map_err(|e| anyhow!("{e:?}"))?,
        )?;
        let envelope: Envelope = serde_json::from_value(frame["approval"].clone())?;
        let approval: Approval = open_as(
            &envelope,
            &[self.key],
            PayloadType::Approval,
            Target::Approval,
        )
        .map_err(|e| anyhow!("{e:?}"))?;
        let used: Vec<&str> = self.used.iter().map(String::as_str).collect();
        let held = Held {
            operation_id: o.id,
            origin: o.said["site"].as_str().unwrap_or_default(),
            class: serde_json::from_value(o.said["class"].clone())?,
            epoch: o.epoch,
            driver_since: None,
            ticket: Some(o.ticket),
            request_id: Some(&q.request_id),
            decision_id: Some(&q.decision_id),
            evidence: None,
        };
        let clock = Clock {
            now_ms: now,
            consumed: &used,
        };
        check_approval(&approval, &held, &clock).map_err(|e| anyhow!("{e:?}"))?;
        self.spend(approval.approval_id.to_string());
        if yes && q.stands {
            // It answers a page that waits for the same.
            let same =
                |r: &Read| r.said["class"] == o.said["class"] && r.said["site"] == o.said["site"];
            self.reads.retain(|r| r.op != "request" || !same(r));
        }
        // A standing approval that cannot be saved lasts until a restart.
        if yes
            && q.stands
            && let Err(e) = self.save()
        {
            eprintln!("Browser Relay: could not save {STANDING}: {e}");
        }
        Ok(serde_json::to_value(approval.outcome)? == "approved")
    }
}

/// The relay host's half of the provider handshake.
fn greet(provider: &mut Provider, hello: &V, key: &VerifyingKey, host: &SigningKey) -> Result<()> {
    let mut nonce = [0u8; 32];
    getrandom::fill(&mut nonce).map_err(|e| anyhow!("No randomness: {e}"))?;
    let theirs =
        b64url_decode(hello["nonce"].as_str().unwrap_or_default()).map_err(|e| anyhow!("{e:?}"))?;
    let offered = capabilities(&hello["capabilities"])?;
    let kid = key_id(&host.verifying_key());
    let transcript = ProviderTranscript {
        generation: GENERATION,
        provider_nonce: &theirs,
        host_nonce: &nonce,
        binding: ChannelBinding::Unix,
        binding_value: &[],
        hello_capabilities: &offered,
        auth_capabilities: &offered,
        host_kid: &kid,
    };
    let auth = json!({
        "type": "auth", "generation": GENERATION,
        "tool": {"name": "browser-relay", "version": env!("CARGO_PKG_VERSION")},
        "capabilities": hello["capabilities"], "host_kid": kid,
        "nonce": b64url_encode(&nonce),
        "proof": sign_provider_transcript(host, &transcript, Role::Host, None),
    });
    let welcome = sent(provider.line(CHANNEL, auth.to_string().as_bytes(), grants::now_ms()))?;
    let welcome = decode_value(Target::ProviderHandshake, welcome.to_string().as_bytes())
        .map_err(|e| anyhow!("{e:?}"))?;
    let (Some(id), Some(seq), Some(proof)) = (
        welcome["channel_id"].as_str(),
        welcome["revocation_seq"].as_u64(),
        welcome["proof"].as_str(),
    ) else {
        return Err(anyhow!("the provider refused: {}", welcome["tag"]));
    };
    verify_provider_welcome(key, &transcript, id, seq, proof).map_err(|e| anyhow!("{e:?}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::handshake;

    const SITE: &str = "https://shop.example";

    struct Bench {
        account: PathBuf,
        dir: PathBuf,
        said: V,
        n: usize,
    }
    impl Drop for Bench {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.account);
        }
    }
    impl Bench {
        fn new() -> (Self, Bound) {
            let account = std::env::temp_dir().join(format!("host-{}", uuid::Uuid::new_v4()));
            let dir = account.join("work");
            fs::create_dir_all(&dir).unwrap();
            let bound = handshake::granted(&account, "a").unwrap();
            let said = json!({"class":"submit","site":SITE});
            (
                Self {
                    account,
                    dir,
                    said,
                    n: 0,
                },
                bound,
            )
        }
        fn op<'a>(id: &'a str, said: &'a V) -> Operation<'a> {
            Operation {
                id,
                ticket: "t-1",
                epoch: 3,
                op: "click",
                said,
            }
        }
        /// One new action: "allow", "ask" or the refusal.
        fn ask(&mut self, j: &mut Judge, b: &Bound, said: V, level: Level) -> (String, Ruling) {
            self.n += 1;
            self.said = said;
            let id = format!("op-{}", self.n);
            let ruling = j.ask(&Self::op(&id, &self.said), b, level, grants::now_ms());
            (id, ruling)
        }
    }
    fn word(r: &Ruling) -> &str {
        match r {
            Ruling::Allow => "allow",
            Ruling::Ask(_) => "ask",
            Ruling::Refuse(why) => why,
        }
    }

    #[test]
    fn an_approval_stands_for_that_grant_site_and_class_only() {
        let (mut b, bound) = Bench::new();
        let mut j = Judge::open(&b.dir).unwrap();
        let submit = json!({"class":"submit","site":SITE});
        let (id, asked) = b.ask(&mut j, &bound, submit.clone(), Level::Default);
        let Ruling::Ask(q) = asked else {
            panic!("{}", word(&asked))
        };
        let now = grants::now_ms();
        // Not another operation, and only once.
        let op = Bench::op(&id, &submit);
        assert!(j.answer(&op, &q, true, None, now));
        assert!(!j.answer(&op, &q, true, None, now), "answered once");
        // It outlives the service.
        for _ in 0..2 {
            let mut say = |said: V| {
                let (_, r) = b.ask(&mut j, &bound, said, Level::Default);
                word(&r).to_owned()
            };
            assert_eq!(say(submit.clone()), "allow");
            assert_eq!(say(json!({"class":"input","site":SITE})), "ask");
            assert_eq!(
                say(json!({"class":"submit","site":"https://other.example"})),
                "ask"
            );
            assert_eq!(say(json!({"class":"pay","site":SITE})), PERSON);
            j = Judge::open(&b.dir).unwrap();
        }
        // Granted again: nothing stands.
        let request = json!({"op":"revoke","agent":"a"});
        grants::handle(&b.account, &request, now).unwrap();
        let again = handshake::granted(&b.account, "a").unwrap();
        let (_, r) = b.ask(&mut j, &again, submit, Level::Default);
        assert_eq!(word(&r), "ask");
    }

    #[test]
    fn a_no_a_wrong_operation_and_a_late_answer_let_nothing_through() {
        let (mut b, bound) = Bench::new();
        let mut j = Judge::open(&b.dir).unwrap();
        let submit = json!({"class":"submit","site":SITE});
        for case in ["no", "operation", "ticket", "epoch", "late"] {
            let (id, asked) = b.ask(&mut j, &bound, submit.clone(), Level::Strict);
            let Ruling::Ask(q) = asked else {
                panic!("{}", word(&asked))
            };
            let mut op = Bench::op(&id, &submit);
            let mut now = grants::now_ms();
            match case {
                "operation" => op.id = "op-other",
                "ticket" => op.ticket = "t-2",
                "epoch" => op.epoch = 4,
                "late" => now = q.until_ms,
                _ => {}
            }
            assert!(!j.answer(&op, &q, case != "no", None, now), "{case}");
        }
        assert!(!b.dir.join(STANDING).exists());
    }

    /// What `devices.json` says: who is paired, and who is gone but keeps
    /// what they approved.
    fn paired(dir: &Path, devices: &[&str], removed: &[&str]) {
        let ids = |ids: &[&str]| -> V { ids.iter().map(|id| json!({"id":id})).collect() };
        let file = json!({"devices":ids(devices),"invites":[],"removed":ids(removed)});
        fs::write(dir.join("devices.json"), file.to_string()).unwrap();
    }
    const PHONE: &str = "0a1b2c3d";
    const TABLET: &str = "4e5f6a7b";

    /// Leaves a standing approval for each place, one site each.
    fn approved(b: &mut Bench, j: &mut Judge, bound: &Bound, froms: &[Option<&str>]) {
        for (i, from) in froms.iter().enumerate() {
            let said = json!({"class":"submit","site":format!("https://s{i}.example")});
            let (id, asked) = b.ask(j, bound, said.clone(), Level::Default);
            let Ruling::Ask(q) = asked else {
                panic!("{}", word(&asked))
            };
            assert!(j.answer(&Bench::op(&id, &said), &q, true, *from, grants::now_ms()));
        }
    }
    /// What each of those sites gets now.
    fn stands(b: &mut Bench, j: &mut Judge, bound: &Bound, n: usize) -> Vec<bool> {
        (0..n)
            .map(|i| {
                let said = json!({"class":"submit","site":format!("https://s{i}.example")});
                let (_, r) = b.ask(j, bound, said, Level::Default);
                word(&r) == "allow"
            })
            .collect()
    }

    #[test]
    fn a_removed_devices_approvals_stand_until_they_are_ended() {
        // From a phone, a tablet, a viewer that is no device, and before
        // Relay recorded where.
        let froms = [Some(PHONE), Some(TABLET), Some(devices::VIEWER), None];
        for restart in [false, true] {
            let (mut b, bound) = Bench::new();
            paired(&b.dir, &[PHONE, TABLET], &[]);
            let mut j = Judge::open(&b.dir).unwrap();
            approved(&mut b, &mut j, &bound, &froms);
            assert_eq!(stands(&mut b, &mut j, &bound, 4), [true; 4]);
            let listed = |b: &Bench| -> Vec<V> {
                let request = json!({"op":"approvals","session":"work"});
                let got = grants::handle(&b.account, &request, grants::now_ms()).unwrap();
                let got = got["approvals"].as_array().unwrap();
                got.iter().map(|a| a["from"].clone()).collect()
            };
            assert_eq!(
                listed(&b),
                [json!(PHONE), json!(TABLET), json!("viewer"), V::Null]
            );
            // Removed only: they stand, and are listed.
            paired(&b.dir, &[TABLET], &[PHONE]);
            assert_eq!(stands(&mut b, &mut j, &bound, 4), [true; 4]);
            assert_eq!(listed(&b).len(), 4);
            // Ended too, while the service runs or while it is stopped.
            if restart {
                drop(j);
                paired(&b.dir, &[TABLET], &[]);
                j = Judge::open(&b.dir).unwrap();
            } else {
                paired(&b.dir, &[TABLET], &[]);
            }
            assert_eq!(listed(&b), [json!(TABLET), json!("viewer"), V::Null]);
            assert_eq!(stands(&mut b, &mut j, &bound, 4), [false, true, true, true]);
            // It is gone from the file, so naming the ID again brings nothing back.
            paired(&b.dir, &[PHONE, TABLET], &[]);
            j = Judge::open(&b.dir).unwrap();
            assert_eq!(stands(&mut b, &mut j, &bound, 4), [false, true, true, true]);
        }
    }

    #[test]
    fn a_lost_device_file_ends_approvals_and_a_damaged_one_only_holds_them() {
        let (mut b, bound) = Bench::new();
        let froms = [Some(PHONE), None];
        paired(&b.dir, &[PHONE], &[]);
        let mut j = Judge::open(&b.dir).unwrap();
        approved(&mut b, &mut j, &bound, &froms);
        // Damaged: the device's does not count, also after a restart, and
        // what is saved meanwhile still holds it.
        fs::write(b.dir.join("devices.json"), "{").unwrap();
        assert_eq!(stands(&mut b, &mut j, &bound, 2), [false, true]);
        j.save().unwrap();
        j = Judge::open(&b.dir).unwrap();
        assert_eq!(stands(&mut b, &mut j, &bound, 2), [false, true]);
        j.save().unwrap();
        paired(&b.dir, &[PHONE], &[]);
        assert_eq!(stands(&mut b, &mut j, &bound, 2), [true, true], "repaired");
        // Removed as the error says to, and another device paired since.
        fs::remove_file(b.dir.join("devices.json")).unwrap();
        paired(&b.dir, &[TABLET], &[]);
        assert_eq!(stands(&mut b, &mut j, &bound, 2), [false, true]);
    }

    #[test]
    fn an_unused_yes_ends_with_its_device() {
        let (b, bound) = Bench::new();
        let mut j = Judge::open(&b.dir).unwrap();
        let now = grants::now_ms();
        let read = |j: &mut Judge| {
            let page = [Captured {
                site: Some(SITE),
                needed: true,
            }];
            j.read("inspect", "t-1", 3, &page, (&bound, Level::Strict), now)
        };
        for (from, removed, used) in [
            (PHONE, false, true),
            (PHONE, true, false),
            (TABLET, true, true),
        ] {
            paired(&b.dir, &[PHONE, TABLET], &[]);
            assert_eq!(read(&mut j), Err(ASKED));
            let step = j.reading(now).unwrap()["step"].as_str().unwrap().to_owned();
            assert_eq!(j.answer_read(&step, true, Some(from), now), Some(true));
            if removed {
                // Its approvals for later are kept; this one was for once.
                paired(&b.dir, &[TABLET], &[PHONE]);
            }
            assert_eq!(read(&mut j).is_ok(), used, "{from} {removed}");
            j.forget_reads();
        }
    }

    #[test]
    fn what_cannot_be_decided_is_refused() {
        let (mut b, bound) = Bench::new();
        let mut j = Judge::open(&b.dir).unwrap();
        let mut say = |said: V| {
            let (_, r) = b.ask(&mut j, &bound, said, Level::Default);
            word(&r).to_owned()
        };
        assert_eq!(say(json!({"class":"unknown","site":SITE})), PERSON);
        assert_eq!(say(json!({"site":SITE})), PERSON);
        assert_eq!(say(json!({"class":"submit"})), PERSON);
        assert_eq!(say(json!({"class":"submit","site":"null"})), PERSON);
        assert_eq!(say(json!({"class":"read"})), "allow");
        assert_eq!(say(json!({"class":"read","site":"file:"})), PERSON);
        assert_eq!(say(json!({"class":"nonsense","site":SITE})), UNKNOWN);
        assert_eq!(
            say(json!({"class":"submit","site":"https://shop.example/x"})),
            UNKNOWN
        );
        fs::write(b.dir.join(STANDING), "{}").unwrap();
        assert!(Judge::open(&b.dir).is_err());
    }

    #[test]
    fn a_read_approval_covers_one_read_of_that_site() {
        let (b, bound) = Bench::new();
        let mut j = Judge::open(&b.dir).unwrap();
        let now = grants::now_ms();
        let other = "https://ads.example";
        let read = |j: &mut Judge, op: &str, sites: &[(Option<&str>, bool)], level| {
            let captured: Vec<Captured<'_>> = sites
                .iter()
                .map(|&(site, needed)| Captured { site, needed })
                .collect();
            j.read(op, "t-1", 3, &captured, (&bound, level), now)
        };
        let page = [(Some(SITE), true), (Some(other), false), (None, false)];
        assert_eq!(
            read(&mut j, "inspect", &page, Level::Default),
            Ok(vec![true; 3])
        );
        // Nothing is granted: the page is asked about, its frame is not.
        assert_eq!(read(&mut j, "inspect", &page, Level::Strict), Err(ASKED));
        assert_eq!(read(&mut j, "inspect", &page, Level::Strict), Err(ASKED));
        let asked = j.reading(now).unwrap();
        assert_eq!(
            (&asked["site"], &asked["agent"]),
            (&json!(SITE), &json!("a"))
        );
        let step = asked["step"].as_str().unwrap().to_owned();
        assert_eq!(j.answer_read("rq-other", true, None, now), None);
        assert_eq!(j.answer_read(&step, true, None, now), Some(true));
        assert!(j.reading(now).is_none(), "asked once");
        // Another operation, or a read that fails anyway, does not use it up.
        assert_eq!(
            read(&mut j, "screenshot", &page[..1], Level::Strict),
            Err(ASKED)
        );
        let both = [(Some(SITE), true), (Some(other), true)];
        assert_eq!(read(&mut j, "inspect", &both, Level::Strict), Err(ASKED));
        assert_eq!(
            read(&mut j, "inspect", &page, Level::Strict),
            Ok(vec![true, false, true])
        );
        assert_eq!(read(&mut j, "inspect", &page, Level::Strict), Err(ASKED));
        // A no, and a change of control, leave nothing.
        let step = j.reading(now).unwrap()["step"].as_str().unwrap().to_owned();
        assert_eq!(j.answer_read(&step, false, None, now), Some(false));
        j.forget_reads();
        assert!(j.reading(now).is_none());
    }

    #[test]
    fn a_page_asks_once_and_a_yes_stands_for_the_next() {
        let (b, bound) = Bench::new();
        let mut j = Judge::open(&b.dir).unwrap();
        let now = grants::now_ms();
        let page = |j: &mut Judge, class: &str, site: &str| {
            let said = json!({"class":class,"site":site,"method":"GET","from":SITE,
                "navigation":class == "navigate"});
            let level = Level::Default;
            j.page(&said, ("t-1", 3), (&bound, level), (false, None), now)
        };
        let new = "https://new.example";
        assert_eq!(page(&mut j, "read", new), Ok(false));
        assert_eq!(page(&mut j, "unknown", SITE), Err(PAGE_PERSON));
        for _ in 0..3 {
            assert_eq!(page(&mut j, "navigate", new), Err(PAGE_ASKED));
        }
        assert_eq!(j.waiting(), 1, "one question, however often it tries");
        let asked = j.reading(now).unwrap();
        assert_eq!(
            [&asked["op"], &asked["class"], &asked["site"]],
            ["request", "navigate", new]
        );
        let step = asked["step"].as_str().unwrap();
        assert_eq!(j.answer_read(step, true, None, now), Some(true));
        // It left a standing grant, so nothing is kept to use up.
        assert!(j.reads.is_empty());
        for _ in 0..3 {
            assert_eq!(page(&mut j, "navigate", new), Ok(false));
        }
        assert_eq!(j.waiting(), 0);
        // A page cannot fill the person's list, or outlast a change of control.
        for i in 0..20 {
            let site = format!("https://s{i}.example");
            assert!(page(&mut j, "navigate", &site).is_err());
        }
        assert_eq!(j.waiting(), PAGES);
        j.forget_reads();
        assert_eq!(j.waiting(), 0);
        assert_eq!(page(&mut j, "nonsense", SITE), Err(PAGE_PERSON));
    }

    #[test]
    fn a_yes_that_leaves_nothing_standing_covers_one_matching_request() {
        let (b, bound) = Bench::new();
        let mut j = Judge::open(&b.dir).unwrap();
        let now = grants::now_ms();
        let page = |j: &mut Judge, method: &str| {
            let said = json!({"class":"read","site":SITE,"method":method,"navigation":false});
            let level = Level::Strict;
            j.page(&said, ("t-1", 3), (&bound, level), (false, None), now)
        };
        let ask = |j: &mut Judge, yes| {
            assert_eq!(page(j, "GET"), Err(PAGE_ASKED));
            assert_eq!(page(j, "GET"), Err(PAGE_ASKED));
            assert_eq!(j.waiting(), 1);
            let step = j.reading(now).unwrap()["step"].as_str().unwrap().to_owned();
            assert_eq!(j.answer_read(&step, yes, None, now), Some(yes));
            assert_eq!(j.waiting(), 0);
        };
        ask(&mut j, true);
        // Another method is another question, and leaves the approval alone.
        assert_eq!(page(&mut j, "HEAD"), Err(PAGE_ASKED));
        let step = j.reading(now).unwrap()["step"].as_str().unwrap().to_owned();
        assert_eq!(j.answer_read(&step, false, None, now), Some(false));
        assert_eq!(page(&mut j, "GET"), Ok(false));
        // Used up; a no gives nothing; nor does one from before a change.
        ask(&mut j, false);
        ask(&mut j, true);
        j.forget_reads();
        assert_eq!(page(&mut j, "GET"), Err(PAGE_ASKED));
    }

    #[test]
    fn an_action_covers_its_tab_and_site_and_an_allow_only_its_like() {
        let (b, bound) = Bench::new();
        let mut j = Judge::open(&b.dir).unwrap();
        let now = grants::now_ms();
        let last = |class: &str, ago: u64| LastAction {
            tab: "t1".into(),
            class: serde_json::from_value(json!(class)).unwrap(),
            origin: SITE.into(),
            dispatched_at_ms: now - ago,
        };
        let post =
            json!({"class":"unknown","site":SITE,"method":"POST","navigation":false,"tab":"t1"});
        let page = |j: &mut Judge, said: &V, last: Option<LastAction>| {
            let who = (&bound, Level::Default);
            j.page(said, ("t-1", 3), who, (false, last.as_ref()), now)
        };
        let with = |key: &str, value: V| {
            let mut said = post.clone();
            said[key] = value;
            said
        };
        assert_eq!(page(&mut j, &post, Some(last("submit", 9_999))), Ok(true));
        assert_eq!(
            page(&mut j, &post, Some(last("submit", 10_000))),
            Err(PAGE_PERSON)
        );
        assert_eq!(page(&mut j, &post, Some(last("read", 0))), Err(PAGE_PERSON));
        for other in [
            with("tab", json!("t2")),
            with("tab", V::Null),
            with("site", json!("https://b.example")),
        ] {
            assert_eq!(
                page(&mut j, &other, Some(last("submit", 0))),
                Err(PAGE_PERSON)
            );
        }
        // A redirect of what an action covered, after the window too, and only
        // on that site.
        assert_eq!(
            page(&mut j, &with("redirect_of", json!(SITE)), None),
            Ok(true)
        );
        assert_eq!(
            page(
                &mut j,
                &with("redirect_of", json!("https://b.example")),
                None
            ),
            Err(PAGE_PERSON)
        );
        // An `allow` is kept for the same initiator and operation only.
        let read = |from: &str| json!({"class":"read","site":SITE,"method":"GET","navigation":false,"from":from});
        for (from, kept) in [
            ("https://a.example", 1),
            ("https://a.example", 1),
            ("https://c.example", 2),
        ] {
            assert_eq!(page(&mut j, &read(from), None), Ok(false));
            assert_eq!(j.allowed.1.len(), kept);
        }
    }

    #[test]
    fn at_strict_an_agent_uses_only_the_sites_a_person_allowed() {
        let (b, bound) = Bench::new();
        let mut j = Judge::open(&b.dir).unwrap();
        let (account, now) = (b.dir.parent().unwrap(), grants::now_ms());
        let store = |op: &str, agent: &str, site: &str| {
            let session = b.dir.file_name().unwrap().to_str().unwrap();
            let request = json!({"op":op,"agent":agent,"session":session,"site":site});
            grants::handle(account, &request, now).map(|v| v["changed"].clone())
        };
        let mut n = 0;
        let mut ask = |j: &mut Judge, class: &str| {
            let said = json!({"class":class,"site":SITE});
            n += 1;
            word(&j.ask(
                &Bench::op(&format!("s-{n}"), &said),
                &bound,
                Level::Strict,
                now,
            ))
            .to_owned()
        };
        let captured = [Captured {
            site: Some(SITE),
            needed: true,
        }];
        let read = |j: &mut Judge| {
            let who = (&bound, Level::Strict);
            j.read("inspect", "t-1", 3, &captured, who, now)
        };
        let page = |j: &mut Judge| {
            let said = json!({"class":"read","site":SITE,"method":"GET","navigation":false});
            j.page(
                &said,
                ("t-1", 3),
                (&bound, Level::Strict),
                (false, None),
                now,
            )
        };
        assert_eq!(ask(&mut j, "navigate"), "ask");
        assert_eq!(read(&mut j), Err(ASKED));
        assert_eq!(page(&mut j), Err(PAGE_ASKED));

        assert_eq!(store("allow_site", &bound.agent, SITE).unwrap(), true);
        assert_eq!(store("allow_site", &bound.agent, SITE).unwrap(), false);
        // At once, though questions about it were open.
        for class in ["navigate", "input"] {
            assert_eq!(ask(&mut j, class), "allow", "{class}");
        }
        assert_eq!(read(&mut j), Ok(vec![true]));
        assert_eq!(page(&mut j), Ok(false));
        assert_eq!(j.waiting(), 0);
        // Submitting still asks every time, and what is unclear is a person's.
        assert_eq!(ask(&mut j, "submit"), "ask");
        assert_eq!(ask(&mut j, "unknown"), PERSON);
        // Saving an approval keeps no site in the file it writes.
        j.save().unwrap();
        let mut again = Judge::open(&b.dir).unwrap();
        assert_eq!(ask(&mut again, "navigate"), "allow");

        // Taken back, at once too, for what pages were already let do.
        assert_eq!(store("disallow_site", &bound.agent, SITE).unwrap(), true);
        assert_eq!(page(&mut j), Err(PAGE_ASKED));
        assert_eq!(ask(&mut j, "navigate"), "ask");
        assert_eq!(read(&mut j), Err(ASKED));

        // Only for an agent with a grant here, and only for a site.
        assert!(store("allow_site", "stranger", SITE).is_err());
        for bad in ["shop.example", "https://a.example/path", "file:///etc", ""] {
            assert!(store("allow_site", &bound.agent, bad).is_err(), "{bad}");
        }
        // Damaged, nothing is decided from it, or written over.
        fs::write(b.dir.join(sites::FILE), "{").unwrap();
        assert_eq!(ask(&mut j, "navigate"), UNKNOWN);
        assert_eq!(read(&mut j), Err(UNKNOWN));
        assert_eq!(page(&mut j), Err(UNKNOWN));
        assert!(store("allow_site", &bound.agent, SITE).is_err());
        // One allowed under an earlier grant does not count.
        let old = json!([{"agent":bound.agent,"grant_id":"grant-old","origin":SITE}]);
        fs::write(b.dir.join(sites::FILE), old.to_string()).unwrap();
        assert_eq!(ask(&mut j, "navigate"), "ask");
    }

    #[test]
    fn only_a_plain_no_switches_enforcement_off() {
        let (b, _) = Bench::new();
        assert_eq!(enforced(&b.dir), None);
        for (text, level) in [
            (r#"{"enforced":false}"#, None),
            (
                r#"{"enforced":true,"level":"default"}"#,
                Some(Ok(Level::Default)),
            ),
            (r#"{"enforced":true}"#, Some(Err(DAMAGED))),
            (r#"{"enforced":true,"level":"lax"}"#, Some(Err(DAMAGED))),
            (r#"{"enforced":"no","level":"default"}"#, Some(Err(DAMAGED))),
            ("", Some(Err(DAMAGED))),
            ("{", Some(Err(DAMAGED))),
        ] {
            fs::write(b.dir.join(FILE), text).unwrap();
            assert_eq!(enforced(&b.dir), level, "{text}");
        }
        // Nor does one that cannot be opened.
        fs::remove_file(b.dir.join(FILE)).unwrap();
        fs::create_dir(b.dir.join(FILE)).unwrap();
        assert_eq!(enforced(&b.dir), Some(Err(DAMAGED)));
    }
}
