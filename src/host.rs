//! The relay host's side of SEAM's provider channel (latch docs/SEAM.md C3):
//! describes an agent's action, checks the signed decision that comes back,
//! and puts a person's answer to a question to the same checks. The provider
//! here is the built-in one, run in this process; the messages are the ones
//! latch gets, so only the transport differs.
//!
//! Nothing is enforced unless `action-policy.json` in the session directory
//! says so.
use crate::{
    grants,
    handshake::Bound,
    policy::Level,
    provider::{Lease, Out, Provider, Settings, Standing},
};
use anyhow::{Context, Result, anyhow};
use ed25519_dalek::{SigningKey, VerifyingKey};
use latch_seam::{
    GENERATION,
    decode::{b64url_decode, b64url_encode, decode_value},
    meaning::{Clock, Held, check_approval, check_decision},
    sign::{
        ProviderTranscript, Role, key_id, open_as, sign_provider_transcript,
        verify_provider_welcome,
    },
    types::{Approval, Capability, ChannelBinding, Decision, Envelope, PayloadType, RevokeTarget},
    validate::Target,
};
use serde_json::{Value as V, json};
use std::{
    collections::{BTreeMap, VecDeque},
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
};

/// What a person set for the session's Identity.
pub const FILE: &str = "action-policy.json";
/// What approvals left standing, for the agents' grants they were given under.
pub const STANDING: &str = "standing.json";
/// The one channel to the built-in provider.
const CHANNEL: u64 = 1;
/// Decision and approval IDs remembered so none is used twice. Each is only
/// good for five minutes, so only the newest matter.
const USED: usize = 1024;

/// The level to enforce, or `None` where the policy only records. The one
/// place the default is set. A file that cannot be read enforces the
/// strictest level: damage must never switch enforcement off.
pub fn enforced(dir: &Path) -> Option<Level> {
    let v: V = match fs::read(dir.join(FILE)) {
        Err(e) if e.kind() == ErrorKind::NotFound => return None,
        Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_default(),
        Err(_) => V::Null,
    };
    if v["enforced"] == false {
        return None;
    }
    Some(
        v["level"]
            .as_str()
            .and_then(Level::parse)
            .unwrap_or(Level::Strict),
    )
}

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

pub enum Ruling {
    Allow,
    Ask(Question),
    /// Not to be done, and what to tell the agent.
    Refuse(&'static str),
}

pub const PERSON: &str = "a person must do this step. Hand off, saying what is needed";
const NOT_ALLOWED: &str = "this browser's policy does not allow it";
const UNKNOWN: &str = "the browser host could not decide whether to allow it";

pub struct Judge {
    provider: Provider,
    key: VerifyingKey,
    dir: PathBuf,
    identity: String,
    /// The grant each agent's standing approvals were given under.
    grants: BTreeMap<String, String>,
    used: VecDeque<String>,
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
        // `click` and `point`, and anything new until it has a name.
        _ => "click",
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
            });
        }
        Ok(())
    }

    fn save(&self) -> Result<()> {
        let standing: Vec<V> = self
            .provider
            .standing()
            .iter()
            .filter_map(|s| {
                Some(json!({
                    "agent": s.agent, "grant_id": self.grants.get(&s.agent)?,
                    "origin": s.origin, "class": s.class, "expires_at_ms": s.expires_at_ms,
                }))
            })
            .collect();
        let bytes = serde_json::to_vec(&json!({"standing": standing}))?;
        grants::durable_write(&self.dir, STANDING, &bytes)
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
        }
        self.grants.insert(bound.agent.clone(), grant.into());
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
            eprintln!("Browser Relay: could not decide an action: {e}");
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
        let Some(origin) = o.said["site"].as_str().filter(|s| s.starts_with("http")) else {
            // A blank tab holds no site's content. Anything but looking around
            // in it has no site a person could be asked about.
            return Ok(if class == "read" {
                Ruling::Allow
            } else {
                Ruling::Refuse(PERSON)
            });
        };
        self.knows(bound, now)?;
        self.provider.set(
            &self.identity,
            Settings {
                level,
                ..Settings::default()
            },
        );
        let mut descriptor = json!({
            "type": "action", "operation_id": o.id, "identity": self.identity,
            "lease_id": bound.lease_id(), "op": named(o.op), "class": class,
            "origin": origin, "url": format!("{origin}/"), "epoch": o.epoch,
            "ticket": o.ticket, "at_ms": now,
        });
        if o.said["password"] == true || o.op == "password" {
            descriptor["password_field"] = json!(true);
        }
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

    fn spend(&mut self, id: String) {
        if self.used.len() == USED {
            self.used.pop_front();
        }
        self.used.push_back(id);
    }

    /// Puts a person's answer to the provider. True if the operation may go
    /// ahead: the approval is signed, in time and for exactly this question.
    pub fn answer(&mut self, o: &Operation<'_>, q: &Question, yes: bool, now: u64) -> bool {
        match self.approved(o, q, yes, now) {
            Ok(approved) => approved,
            Err(e) => {
                eprintln!("Browser Relay: a person's answer could not be used: {e}");
                false
            }
        }
    }

    fn approved(&mut self, o: &Operation<'_>, q: &Question, yes: bool, now: u64) -> Result<bool> {
        let before = self.provider.standing().len();
        let frame = sent(
            self.provider
                .answer(&q.request_id, yes, now)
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
        // A standing approval that cannot be saved lasts until a restart.
        if self.provider.standing().len() != before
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
        assert!(j.answer(&op, &q, true, now));
        assert!(!j.answer(&op, &q, true, now), "answered once");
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
            assert!(!j.answer(&op, &q, case != "no", now), "{case}");
        }
        assert!(!b.dir.join(STANDING).exists());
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
        assert_eq!(say(json!({"class":"nonsense","site":SITE})), UNKNOWN);
        assert_eq!(
            say(json!({"class":"submit","site":"https://shop.example/x"})),
            UNKNOWN
        );
        fs::write(b.dir.join(STANDING), "{}").unwrap();
        assert!(Judge::open(&b.dir).is_err());
    }

    #[test]
    fn only_a_plain_no_switches_enforcement_off() {
        let (b, _) = Bench::new();
        assert_eq!(enforced(&b.dir), None);
        for (text, level) in [
            (r#"{"enforced":false}"#, None),
            (
                r#"{"enforced":true,"level":"default"}"#,
                Some(Level::Default),
            ),
            (r#"{"enforced":true}"#, Some(Level::Strict)),
            (r#"{"enforced":true,"level":"lax"}"#, Some(Level::Strict)),
            ("{", Some(Level::Strict)),
        ] {
            fs::write(b.dir.join(FILE), text).unwrap();
            assert_eq!(enforced(&b.dir), level, "{text}");
        }
    }
}
