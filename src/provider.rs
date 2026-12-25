//! The built-in custody provider (latch docs/SEAM.md C1, C3, C5): what
//! decides, and records a revoke, when there is no latch. It speaks the
//! provider channel's `seam/v1` messages, so the relay host drives it and
//! latch the same way, and the shared suite (`suite/builtin.test.ts`) runs
//! against it. The policy is `src/policy.rs`.
//!
//! A state machine without I/O: the caller carries frames, passes the time
//! and owns the timers (the handshake's, and a heartbeat every 5 seconds).
//! Spend caps exist only with latch, so it does not offer `seam.money` and
//! refuses adapter evidence. It therefore never holds an amount and never
//! asks about a receipt.
use crate::policy::{self, Facts, Level, Reason, Rule};
use ed25519_dalek::{SigningKey, VerifyingKey};
use latch_seam::{
    GENERATION,
    decode::{b64url_decode, b64url_encode, decode_value},
    meaning::{IssuedLease, Ledger, check_receipt, lease_denies, negotiate_for},
    sign::{
        ProviderTranscript, Role, sign_envelope, sign_provider_transcript, verify_provider_auth,
    },
    types::{
        Capability, ChannelBinding, DenyReason, Descriptor, Envelope, ErrorTag, PayloadType,
        Receipt, RevokeTarget,
    },
    validate::Target,
};
use serde_json::{Value as V, json};
use std::collections::{BTreeMap, VecDeque};
use uuid::Uuid;

pub const OFFERED: [&str; 2] = ["seam.core", "seam.provider"];
/// How long a decision or approval may be used, and a gate answered.
const DECISION_MS: u64 = 5 * 60 * 1000;
/// How long a standing grant an approval leaves lasts: a grant's default.
const STANDING_MS: u64 = 90 * 24 * 60 * 60 * 1000;
/// The most entries one `revocations` page carries (C5).
const PAGE: usize = 256;
/// Approvals remembered to check receipts against, newest kept.
const APPROVALS: usize = 4096;

/// A session lease this provider issued.
#[derive(Clone, Debug, Default)]
pub struct Lease {
    pub agent: String,
    pub identities: Vec<String>,
    /// The lease it was delegated from. A revoke of that covers this one.
    pub parent: Option<String>,
    /// The paired device it belongs to, by key ID.
    pub device: Option<String>,
    /// When it ends. The default has already ended.
    pub expires_at_ms: u64,
    /// When what it was issued under ends. Until then it still counts for a
    /// `page` descriptor: the agent's page may be waiting for a person.
    pub parent_expires_at_ms: Option<u64>,
}

/// Lets an agent act at one origin of an Identity without asking.
#[derive(Clone, Debug, PartialEq)]
pub struct Standing {
    pub agent: String,
    pub identity: String,
    pub origin: String,
    /// The class it covers; without one, it grants the site.
    pub class: Option<String>,
    pub expires_at_ms: u64,
    /// Where the approval that left it was given (src/devices.rs), if known.
    pub from: Option<String>,
}

/// What a person set for one Identity.
#[derive(Clone, Debug)]
pub struct Settings {
    pub level: Level,
    /// At `trusted`, when the relaxation a person approved ends.
    pub relaxed_until_ms: u64,
    pub type_passwords: bool,
}
impl Default for Settings {
    fn default() -> Self {
        Self {
            level: Level::Default,
            relaxed_until_ms: 0,
            type_passwords: true,
        }
    }
}

/// A frame for one channel, or its end.
#[derive(Debug, PartialEq)]
pub enum Out {
    Send(u64, V),
    Close(u64),
}

enum Channel {
    /// Waiting for `auth`, with the nonce `hello` carried.
    Greeted([u8; 32]),
    Open {
        id: String,
        heartbeats: u64,
    },
}

/// A question a person has not answered yet.
struct Gate {
    decision_id: String,
    descriptor: V,
    /// Approving it leaves a standing grant.
    standing: bool,
    expires_at_ms: u64,
}

struct Issued {
    lease: Lease,
    /// By name, or through its agent, its device or an Identity it covers.
    revoked: bool,
}

pub struct Provider {
    key: SigningKey,
    host: VerifyingKey,
    channels: BTreeMap<u64, Channel>,
    leases: BTreeMap<String, Issued>,
    settings: BTreeMap<String, Settings>,
    standing: Vec<Standing>,
    /// Open gates by request ID.
    gates: BTreeMap<String, Gate>,
    /// The approval and operation IDs of the newest approvals.
    approvals: VecDeque<(String, String)>,
    /// Every revoke, signed, in sequence order from 1.
    log: Vec<Envelope>,
    /// `OFFERED`, unless a test has it play a newer latch.
    pub offers: Vec<&'static str>,
}

fn id(prefix: &str) -> String {
    format!("{prefix}-{}", Uuid::new_v4().simple())
}

fn text<'a>(v: &'a V, key: &str) -> &'a str {
    v[key].as_str().unwrap_or_default()
}

fn offered(names: &[&str]) -> Result<Vec<Capability>, ErrorTag> {
    serde_json::from_value(json!(names)).map_err(|_| ErrorTag::SchemaInvalid)
}

fn failure(tag: ErrorTag, operation: Option<&str>) -> V {
    let mut frame = json!({"type": "error", "tag": tag});
    if let Some(operation) = operation {
        frame["operation_id"] = operation.into();
    }
    frame
}

impl Provider {
    /// `host` is the relay host's key, pinned as pairing would.
    pub fn new(key: SigningKey, host: VerifyingKey) -> Self {
        Self {
            key,
            host,
            channels: BTreeMap::new(),
            leases: BTreeMap::new(),
            settings: BTreeMap::new(),
            standing: vec![],
            gates: BTreeMap::new(),
            approvals: VecDeque::new(),
            log: vec![],
            offers: OFFERED.to_vec(),
        }
    }

    /// Records a lease it issued. Whoever issues leases refuses one for a
    /// revoked agent, so a lease recorded after a revoke is a new grant's.
    pub fn issued(&mut self, lease_id: &str, lease: Lease) {
        self.leases.insert(
            lease_id.into(),
            Issued {
                lease,
                revoked: false,
            },
        );
    }

    pub fn set(&mut self, identity: &str, settings: Settings) {
        self.settings.insert(identity.into(), settings);
    }

    pub fn stand(&mut self, grant: Standing) {
        self.standing.push(grant);
    }

    /// Replaces the sites a person granted this agent there: those are the
    /// standing grants with no class.
    pub fn sites(&mut self, agent: &str, identity: &str, origins: impl Iterator<Item = String>) {
        self.standing
            .retain(|s| s.class.is_some() || s.agent != agent || s.identity != identity);
        self.standing.extend(origins.map(|origin| Standing {
            agent: agent.into(),
            identity: identity.into(),
            origin,
            class: None,
            // It ends with the agent's grant, which the host checks.
            expires_at_ms: u64::MAX,
            from: None,
        }));
    }

    /// Takes out the standing grants `of` picks.
    pub fn take(&mut self, of: impl Fn(&Standing) -> bool) -> Vec<Standing> {
        let (taken, left) = self.standing.drain(..).partition(of);
        self.standing = left;
        taken
    }

    /// What stands now, for whoever keeps it across restarts.
    pub fn standing(&self) -> &[Standing] {
        &self.standing
    }

    /// A relay host connected: greets it.
    pub fn open(&mut self, channel: u64) -> Result<Vec<Out>, getrandom::Error> {
        let mut nonce = [0u8; 32];
        getrandom::fill(&mut nonce)?;
        self.channels.insert(channel, Channel::Greeted(nonce));
        let hello = json!({
            "type": "hello",
            "generation": GENERATION,
            "tool": {"name": "browser-relay", "version": env!("CARGO_PKG_VERSION")},
            "capabilities": self.offers,
            "nonce": b64url_encode(&nonce),
            "binding": "unix",
        });
        Ok(vec![Out::Send(channel, hello)])
    }

    pub fn closed(&mut self, channel: u64) {
        self.channels.remove(&channel);
    }

    /// One line the relay host sent.
    pub fn line(&mut self, channel: u64, bytes: &[u8], now: u64) -> Vec<Out> {
        match self.channels.get(&channel) {
            None => vec![],
            Some(Channel::Greeted(nonce)) => {
                let nonce = *nonce;
                match self.auth(&nonce, bytes) {
                    Ok((id, welcome)) => {
                        let open = Channel::Open { id, heartbeats: 0 };
                        self.channels.insert(channel, open);
                        vec![Out::Send(channel, welcome)]
                    }
                    // A handshake error closes the channel.
                    Err(tag) => {
                        self.channels.remove(&channel);
                        vec![Out::Send(channel, failure(tag, None)), Out::Close(channel)]
                    }
                }
            }
            Some(Channel::Open { .. }) => {
                let reply = match decode_value(Target::HostToProvider, bytes) {
                    Ok(message) => self.message(&message, now).unwrap_or_else(|tag| {
                        let operation = [
                            &message["operation_id"],
                            &message["descriptor"]["operation_id"],
                            &message["receipt"]["operation_id"],
                            &message["ceremony"]["operation_id"],
                        ]
                        .into_iter()
                        .find_map(V::as_str);
                        Some(failure(tag, operation))
                    }),
                    Err(tag) => Some(failure(tag, None)),
                };
                reply.map(|r| Out::Send(channel, r)).into_iter().collect()
            }
        }
    }

    /// Checks the relay host's `auth`; returns the channel ID and `welcome`.
    fn auth(&self, nonce: &[u8; 32], bytes: &[u8]) -> Result<(String, V), ErrorTag> {
        let auth = decode_value(Target::ProviderHandshake, bytes)?;
        if auth["type"] != "auth" {
            return Err(ErrorTag::SchemaInvalid);
        }
        let ours = offered(&self.offers)?;
        let theirs: Vec<Capability> = serde_json::from_value(auth["capabilities"].clone())
            .map_err(|_| ErrorTag::SchemaInvalid)?;
        let host_nonce = b64url_decode(text(&auth, "nonce"))?;
        let transcript = ProviderTranscript {
            generation: text(&auth, "generation"),
            provider_nonce: nonce,
            host_nonce: &host_nonce,
            binding: ChannelBinding::Unix,
            binding_value: &[],
            hello_capabilities: &ours,
            auth_capabilities: &theirs,
            host_kid: text(&auth, "host_kid"),
        };
        verify_provider_auth(&[self.host], &transcript, text(&auth, "proof"))?;
        negotiate_for(
            "seam.provider",
            GENERATION,
            &ours,
            transcript.generation,
            &theirs,
        )?;
        let channel_id = id("ch");
        let seq = self.log.len() as u64;
        let proof = sign_provider_transcript(
            &self.key,
            &transcript,
            Role::Provider,
            Some((&channel_id, seq)),
        );
        let welcome = json!({
            "type": "welcome", "channel_id": channel_id, "revocation_seq": seq, "proof": proof,
        });
        Ok((channel_id, welcome))
    }

    /// The reply to one frame, if it has one.
    fn message(&mut self, m: &V, now: u64) -> Result<Option<V>, ErrorTag> {
        let evidence = m["type"] == "dispatch_intent"
            || !m["descriptor"]["evidence"].is_null()
            || !m["receipt"]["evidence"].is_null();
        if evidence {
            // Needs seam.money, which it did not offer.
            return Err(ErrorTag::MeaningNoCommonCapability);
        }
        Ok(match text(m, "type") {
            "describe" => match text(&m["descriptor"], "type") {
                // A socket no decision could stop. The relay host counts it
                // (src/record.rs).
                "page" if m["descriptor"]["reported_only"] == true => None,
                "action" | "page" => Some(self.decide(&m["descriptor"], now)?),
                // An `observe` or `human` descriptor gets no decision.
                _ => None,
            },
            "receipt" => {
                let receipt: Receipt = serde_json::from_value(m["receipt"].clone())
                    .map_err(|_| ErrorTag::SchemaInvalid)?;
                let approvals: Vec<(&str, &str)> = self
                    .approvals
                    .iter()
                    .map(|(a, o)| (a.as_str(), o.as_str()))
                    .collect();
                check_receipt(
                    &receipt,
                    &Ledger {
                        approvals: &approvals,
                    },
                )?;
                // The relay host's own log (src/oplog.rs) is the record.
                Some(json!({
                    "type": "receipt_ack",
                    "operation_id": m["receipt"]["operation_id"],
                    "seq": m["receipt"]["seq"],
                }))
            }
            "revocation_sync" => {
                let after = usize::try_from(m["after_seq"].as_u64().unwrap_or(0))
                    .unwrap_or(usize::MAX)
                    .min(self.log.len());
                let page: Vec<&Envelope> = self.log[after..].iter().take(PAGE).collect();
                Some(json!({
                    "type": "revocations", "revokes": page, "latest_seq": self.log.len(),
                }))
            }
            // It never sends a `receipt_query`, so no answer is expected.
            "receipt_answer" => return Err(ErrorTag::MeaningUnknownOperation),
            // Needs seam.sync.
            "member_request" => return Err(ErrorTag::MeaningNoCommonCapability),
            _ => None,
        })
    }

    fn sign(&self, kind: PayloadType, payload: &V) -> Result<Envelope, ErrorTag> {
        sign_envelope(&self.key, kind, payload.to_string().as_bytes())
    }

    /// Whether a revoke covers this lease or one it was delegated from. A
    /// lease it has no record of counts as revoked.
    fn dead(&self, lease_id: &str) -> bool {
        let mut at = Some(lease_id);
        // A chain longer than the records is a loop.
        for _ in 0..=self.leases.len() {
            let Some(lease_id) = at else { return false };
            match self.leases.get(lease_id) {
                Some(l) if !l.revoked => at = l.lease.parent.as_deref(),
                _ => return true,
            }
        }
        true
    }

    /// The signed decision for an `action` or `page` descriptor.
    fn decide(&mut self, d: &V, now: u64) -> Result<V, ErrorTag> {
        self.gates.retain(|_, g| {
            // Asked again, the operation has a new question.
            now < g.expires_at_ms && g.descriptor["operation_id"] != d["operation_id"]
        });
        let expires = now + DECISION_MS;
        let decision_id = id("dc");
        let (verdict, standing) = self.verdict(d, now);
        let request = verdict["request_id"].as_str().map(String::from);
        let mut decision = json!({
            "type": "decision", "decision_id": decision_id, "verdict": verdict,
            "issued_at_ms": now, "expires_at_ms": expires,
        });
        for k in ["operation_id", "origin", "class", "epoch", "ticket"] {
            decision[k] = d[k].clone();
        }
        let signed = self.sign(PayloadType::Decision, &decision)?;
        if let Some(request) = request {
            self.gates.insert(
                request,
                Gate {
                    decision_id,
                    descriptor: d.clone(),
                    standing,
                    expires_at_ms: expires,
                },
            );
        }
        Ok(json!({"type": "decision", "decision": signed}))
    }

    /// The verdict, and whether approving its gate leaves a standing grant.
    fn verdict(&self, d: &V, now: u64) -> (V, bool) {
        let deny = |reason: &str| (json!({"type": "deny", "reason": reason}), false);
        let identity = text(d, "identity");
        // A page descriptor may lack a lease. That does not prove a person is
        // driving: a timer or worker an agent left in the page can fire after
        // its lease ended. Only the relay host knows who drives, and it does
        // not ask while a person does, so here no lease is a dead one.
        let lease_id = text(d, "lease_id");
        let Ok(descriptor) = serde_json::from_value::<Descriptor>(d.clone()) else {
            return deny("policy");
        };
        let record = self.leases.get(lease_id).map(|l| &l.lease);
        let identities: Vec<&str> = record
            .iter()
            .flat_map(|l| l.identities.iter().map(String::as_str))
            .collect();
        let issued = record.map(|l| IssuedLease {
            identities: &identities,
            revoked: self.dead(lease_id),
            expires_at_ms: l.expires_at_ms,
            parent_expires_at_ms: l.parent_expires_at_ms,
        });
        let lease = match (lease_denies(&descriptor, issued.as_ref(), now), record) {
            (None, Some(lease)) => lease,
            (Some(DenyReason::NotGranted), _) => return deny("not_granted"),
            _ => return deny("revoked"),
        };
        let class = text(d, "class");
        let granted = |class: Option<&str>| {
            self.standing.iter().any(|g| {
                now < g.expires_at_ms
                    && g.agent == lease.agent
                    && g.identity == identity
                    && g.origin == text(d, "origin")
                    && g.class.as_deref() == class
            })
        };
        let settings = self.settings.get(identity).cloned().unwrap_or_default();
        let facts = Facts {
            site_granted: granted(None),
            standing_grant: granted(Some(class)),
            password_field: d["password_field"] == true,
            type_switch: settings.type_passwords,
            restore: d["login"] == "restore",
            relaxed: now < settings.relaxed_until_ms,
            ..Facts::default()
        };
        let v = policy::decide(settings.level, class, &facts);
        let gate = |kind: &str| json!({"type": "gate", "request_id": id("rq"), "kind": kind});
        match v.rule {
            Rule::Allow => (json!({"type": "allow"}), false),
            Rule::Ask => (gate("ask"), v.standing),
            Rule::HumanStep => (gate("human_step"), false),
            Rule::Deny => deny(match v.reason {
                Some(Reason::CapExceeded) => "cap_exceeded",
                _ => "policy",
            }),
        }
    }

    /// A person answered a gate. Nothing is sent, and nothing granted, for a
    /// gate that expired or that a revoke covered. While no relay host is
    /// connected the gate stays open, so the person can answer again.
    /// What it leaves standing keeps where it was answered.
    pub fn answer(
        &mut self,
        request: &str,
        yes: bool,
        from: Option<&str>,
        now: u64,
    ) -> Result<Vec<Out>, ErrorTag> {
        if !self.connected() {
            return Ok(vec![]);
        }
        let Some(gate) = self.gates.remove(request) else {
            return Ok(vec![]);
        };
        if now >= gate.expires_at_ms {
            return Ok(vec![]);
        }
        let d = &gate.descriptor;
        let approval_id = id("ap");
        let mut approval = json!({
            "type": "approval", "approval_id": approval_id, "request_id": request,
            "decision_id": gate.decision_id,
            "outcome": if yes { "approved" } else { "denied" },
            "issued_at_ms": now, "expires_at_ms": now + DECISION_MS,
        });
        for k in ["operation_id", "origin", "epoch", "ticket"] {
            approval[k] = d[k].clone();
        }
        let signed = self.sign(PayloadType::Approval, &approval)?;
        if yes {
            if self.approvals.len() == APPROVALS {
                self.approvals.pop_front();
            }
            self.approvals
                .push_back((approval_id, text(d, "operation_id").into()));
            if let (true, Some(issued)) = (gate.standing, self.leases.get(text(d, "lease_id"))) {
                self.standing.retain(|g| now < g.expires_at_ms);
                self.standing.push(Standing {
                    agent: issued.lease.agent.clone(),
                    identity: text(d, "identity").into(),
                    origin: text(d, "origin").into(),
                    class: Some(text(d, "class").into()),
                    expires_at_ms: now + STANDING_MS,
                    from: from.map(String::from),
                });
            }
        }
        Ok(self.broadcast(&json!({"type": "approval", "approval": signed})))
    }

    /// Logs a revoke, then drops every gate it covers and pushes it. An
    /// Identity's cuts each lease that covers it, on all its Identities. A
    /// revoked agent or Identity also loses its standing grants, so granting
    /// it again starts with none.
    pub fn revoke(&mut self, target: &RevokeTarget, now: u64) -> Result<Vec<Out>, ErrorTag> {
        let entry = self.sign(
            PayloadType::Revoke,
            &json!({
                "type": "revoke", "seq": self.log.len() + 1, "target": target,
                "issued_at_ms": now,
            }),
        )?;
        self.log.push(entry.clone());
        match target {
            RevokeTarget::Lease { lease_id } => {
                if let Some(l) = self.leases.get_mut(lease_id.as_str()) {
                    l.revoked = true;
                }
            }
            RevokeTarget::Agent { agent } => {
                let agent = agent.as_str();
                for l in self.leases.values_mut() {
                    l.revoked |= l.lease.agent == agent;
                }
                self.standing.retain(|g| g.agent != agent);
            }
            RevokeTarget::Identity { identity } => {
                let identity = identity.as_str();
                for l in self.leases.values_mut() {
                    l.revoked |= l.lease.identities.iter().any(|i| i == identity);
                }
                self.standing.retain(|g| g.identity != identity);
            }
            RevokeTarget::Device { kid } => {
                for l in self.leases.values_mut() {
                    l.revoked |= l.lease.device.as_deref() == Some(kid.as_str());
                }
            }
        }
        let mut gates = std::mem::take(&mut self.gates);
        gates.retain(|_, g| !self.dead(text(&g.descriptor, "lease_id")));
        self.gates = gates;
        Ok(self.broadcast(&json!({"type": "revoke", "revoke": entry})))
    }

    /// A heartbeat for every open channel; due every 5 seconds.
    pub fn heartbeat(&mut self, now: u64) -> Result<Vec<Out>, ErrorTag> {
        let latest = self.log.len();
        let mut due = vec![];
        for (&channel, state) in &mut self.channels {
            if let Channel::Open { id, heartbeats } = state {
                *heartbeats += 1;
                due.push((
                    channel,
                    json!({
                        "type": "heartbeat", "channel_id": id, "seq": heartbeats,
                        "revocation_seq": latest, "issued_at_ms": now,
                    }),
                ));
            }
        }
        due.into_iter()
            .map(|(channel, payload)| {
                let signed = self.sign(PayloadType::Heartbeat, &payload)?;
                let frame = json!({"type": "heartbeat", "heartbeat": signed});
                Ok(Out::Send(channel, frame))
            })
            .collect()
    }

    fn connected(&self) -> bool {
        self.channels
            .values()
            .any(|c| matches!(c, Channel::Open { .. }))
    }

    fn broadcast(&self, frame: &V) -> Vec<Out> {
        self.channels
            .iter()
            .filter(|(_, c)| matches!(c, Channel::Open { .. }))
            .map(|(&channel, _)| Out::Send(channel, frame.clone()))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use latch_seam::sign::{key_id, open_envelope};

    const NOW: u64 = 1_800_000_000_000;

    fn target(v: V) -> RevokeTarget {
        serde_json::from_value(v).unwrap()
    }

    fn lease(agent: &str) -> Lease {
        Lease {
            agent: agent.into(),
            identities: vec!["work".into()],
            expires_at_ms: u64::MAX,
            ..Lease::default()
        }
    }

    /// A provider with agent `a` on lease `l`, and an open channel 1.
    fn provider() -> Provider {
        let host = SigningKey::from_bytes(&[2; 32]);
        let mut p = Provider::new(SigningKey::from_bytes(&[1; 32]), host.verifying_key());
        p.issued("l", lease("a"));
        connect(&mut p, 1, &host);
        p
    }

    fn connect(p: &mut Provider, channel: u64, host: &SigningKey) {
        let out = p.open(channel).unwrap();
        let [Out::Send(_, hello)] = &out[..] else {
            panic!("{out:?}")
        };
        let ours = offered(&OFFERED).unwrap();
        let nonce = b64url_decode(text(hello, "nonce")).unwrap();
        let kid = key_id(&host.verifying_key());
        let proof = sign_provider_transcript(
            host,
            &ProviderTranscript {
                generation: GENERATION,
                provider_nonce: &nonce,
                host_nonce: &[3; 32],
                binding: ChannelBinding::Unix,
                binding_value: &[],
                hello_capabilities: &ours,
                auth_capabilities: &ours,
                host_kid: &kid,
            },
            Role::Host,
            None,
        );
        let auth = json!({
            "type": "auth", "generation": GENERATION,
            "tool": {"name": "browser-relay", "version": "0.0.0"},
            "capabilities": OFFERED, "host_kid": kid,
            "nonce": b64url_encode(&[3; 32]), "proof": proof,
        });
        assert_eq!(send(p, channel, &auth, NOW)["type"], "welcome");
    }

    fn send(p: &mut Provider, channel: u64, frame: &V, now: u64) -> V {
        let mut out = p.line(channel, frame.to_string().as_bytes(), now);
        match out.pop() {
            Some(Out::Send(to, reply)) if out.is_empty() && to == channel => reply,
            other => panic!("{other:?}"),
        }
    }

    fn action(op: &str, class: &str) -> V {
        json!({
            "type": "action", "operation_id": op, "identity": "work", "lease_id": "l",
            "op": "click", "class": class, "origin": "https://shop.example",
            "url": "https://shop.example/", "epoch": 4, "ticket": "t-1", "at_ms": NOW,
        })
    }

    fn page(op: &str, class: &str) -> V {
        let mut d = action(op, class);
        d["type"] = "page".into();
        d["op"] = "request".into();
        d["method"] = "POST".into();
        d["initiator"] = "https://news.example".into();
        d
    }

    fn payload(p: &Provider, envelope: &V, kind: PayloadType) -> V {
        let envelope: Envelope = serde_json::from_value(envelope.clone()).unwrap();
        let bytes = open_envelope(&envelope, &[p.key.verifying_key()], kind).unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    fn verdict(p: &mut Provider, d: &V, now: u64) -> V {
        let reply = send(p, 1, &json!({"type": "describe", "descriptor": d}), now);
        payload(p, &reply["decision"], PayloadType::Decision)["verdict"].clone()
    }

    fn request(v: &V) -> String {
        assert_eq!((&v["type"], &v["kind"]), (&json!("gate"), &json!("ask")));
        text(v, "request_id").into()
    }

    const ALLOW: &str = r#"{"type":"allow"}"#;

    #[test]
    fn a_page_request_is_decided_as_its_driver_would_be() {
        let mut p = provider();
        let gate = verdict(&mut p, &page("op-1", "submit"), NOW);
        let out = p.answer(&request(&gate), true, None, NOW).unwrap();
        assert_eq!(out.len(), 1);
        // The approval stands for the agent, whoever starts the next one.
        assert_eq!(
            verdict(&mut p, &page("op-2", "submit"), NOW).to_string(),
            ALLOW
        );
        assert_eq!(
            verdict(&mut p, &action("op-3", "submit"), NOW).to_string(),
            ALLOW
        );
        let v = verdict(&mut p, &page("op-4", "unknown"), NOW);
        assert_eq!(v["kind"], "human_step");
        p.revoke(&target(json!({"type": "lease", "lease_id": "l"})), NOW)
            .unwrap();
        let v = verdict(&mut p, &page("op-5", "read"), NOW);
        assert_eq!(v, json!({"type": "deny", "reason": "revoked"}));
    }

    #[test]
    fn a_socket_that_was_only_reported_gets_no_decision() {
        let mut p = provider();
        let mut d = page("op-1", "read");
        d["op"] = "websocket".into();
        d["method"] = "GET".into();
        assert_eq!(verdict(&mut p, &d, NOW).to_string(), ALLOW);
        d["reported_only"] = true.into();
        let describe = json!({"type": "describe", "descriptor": d}).to_string();
        assert_eq!(p.line(1, describe.as_bytes(), NOW), vec![]);
    }

    #[test]
    fn a_page_request_with_no_lease_is_denied() {
        let mut p = provider();
        // Whatever the Identity allows: agent `a` may do all of this.
        let settings = Settings {
            level: Level::Trusted,
            relaxed_until_ms: u64::MAX,
            ..Settings::default()
        };
        p.set("work", settings);
        for class in ["read", "navigate", "submit", "unknown"] {
            let mut d = page("op-1", class);
            assert_eq!(verdict(&mut p, &d, NOW).to_string(), ALLOW, "{class}");
            d.as_object_mut().unwrap().remove("lease_id");
            let v = verdict(&mut p, &d, NOW);
            assert_eq!(v, json!({"type": "deny", "reason": "revoked"}), "{class}");
        }
    }

    #[test]
    fn an_expired_lease_counts_only_for_its_pages_until_its_parent_ends() {
        let mut p = provider();
        let (end, parent) = (NOW + 10, NOW + 20);
        let timed = |parent_expires_at_ms| Lease {
            expires_at_ms: end,
            parent_expires_at_ms,
            ..lease("a")
        };
        p.issued("l", timed(Some(parent)));
        let ended = json!({"type": "deny", "reason": "not_granted"});
        let (act, load) = (action("op-1", "read"), page("op-2", "read"));
        assert_eq!(verdict(&mut p, &act, end - 1).to_string(), ALLOW);
        assert_eq!(verdict(&mut p, &act, end), ended);
        assert_eq!(verdict(&mut p, &load, end).to_string(), ALLOW);
        assert_eq!(verdict(&mut p, &load, parent), ended);
        p.issued("l", timed(None));
        assert_eq!(verdict(&mut p, &load, end), ended);
        // A revoke covers the page too, whatever time is left.
        p.issued("l", timed(Some(parent)));
        p.revoke(&target(json!({"type": "lease", "lease_id": "l"})), NOW)
            .unwrap();
        assert_eq!(verdict(&mut p, &load, end)["reason"], "revoked");
    }

    #[test]
    fn a_late_answer_changes_nothing() {
        let mut p = provider();
        let gate = request(&verdict(&mut p, &action("op-1", "submit"), NOW));
        let late = NOW + DECISION_MS;
        assert_eq!(p.answer(&gate, true, None, late).unwrap(), vec![]);
        request(&verdict(&mut p, &action("op-2", "submit"), late));
        // Describing the operation again replaces its question.
        let old = request(&verdict(&mut p, &action("op-3", "submit"), late));
        let new = request(&verdict(&mut p, &action("op-3", "submit"), late));
        assert_eq!(p.answer(&old, true, None, late).unwrap(), vec![]);
        assert_eq!(p.answer(&new, true, None, late).unwrap().len(), 1);
        assert_eq!(
            p.answer(&new, true, None, late).unwrap(),
            vec![],
            "answered once"
        );
    }

    #[test]
    fn an_answer_waits_for_the_relay_host() {
        let mut p = provider();
        let gate = request(&verdict(&mut p, &action("op-1", "submit"), NOW));
        p.closed(1);
        assert_eq!(p.answer(&gate, true, None, NOW).unwrap(), vec![]);
        connect(&mut p, 2, &SigningKey::from_bytes(&[2; 32]));
        let out = p.answer(&gate, true, None, NOW).unwrap();
        assert!(matches!(&out[..], [Out::Send(2, _)]), "{out:?}");
    }

    #[test]
    fn grants_and_relaxations_end() {
        let mut p = provider();
        let gate = request(&verdict(&mut p, &action("op-1", "submit"), NOW));
        p.answer(&gate, true, None, NOW).unwrap();
        let end = NOW + STANDING_MS;
        assert_eq!(
            verdict(&mut p, &action("op-2", "submit"), end - 1).to_string(),
            ALLOW
        );
        request(&verdict(&mut p, &action("op-3", "submit"), end));
        p.set(
            "work",
            Settings {
                level: Level::Trusted,
                relaxed_until_ms: end + 10,
                ..Settings::default()
            },
        );
        assert_eq!(
            verdict(&mut p, &action("op-4", "unknown"), end + 9).to_string(),
            ALLOW
        );
        let v = verdict(&mut p, &action("op-5", "unknown"), end + 10);
        assert_eq!(v["kind"], "human_step");
    }

    #[test]
    fn granting_again_after_a_revoke_starts_afresh() {
        for revoked in [
            json!({"type": "agent", "agent": "a"}),
            json!({"type": "identity", "identity": "work"}),
        ] {
            let mut p = provider();
            let gate = request(&verdict(&mut p, &action("op-1", "submit"), NOW));
            p.answer(&gate, true, None, NOW).unwrap();
            p.revoke(&target(revoked.clone()), NOW).unwrap();
            let mut again = action("op-2", "submit");
            assert_eq!(verdict(&mut p, &again, NOW)["reason"], "revoked");
            p.issued("l2", lease("a"));
            again["lease_id"] = "l2".into();
            request(&verdict(&mut p, &again, NOW));
            // The old lease, and one delegated from it, stay dead.
            let child = Lease {
                parent: Some("l".into()),
                ..lease("a")
            };
            p.issued("l3", child);
            for dead in ["l", "l3", "never-issued"] {
                again["lease_id"] = dead.into();
                let v = verdict(&mut p, &again, NOW);
                assert_eq!(v["reason"], "revoked", "{dead} after {revoked}");
            }
        }
    }

    #[test]
    fn refuses_what_it_did_not_offer() {
        let mut p = provider();
        let evidence = json!({"adapter": "stripe-checkout", "amount": "1", "currency": "USD"});
        let mut pay = action("op-1", "pay");
        pay["evidence"] = evidence.clone();
        let receipt = json!({
            "operation_id": "op-1", "epoch": 4, "seq": 1, "outcome": {"type": "done"},
            "evidence": evidence, "at_ms": NOW,
        });
        for frame in [
            json!({"type": "describe", "descriptor": pay}),
            json!({"type": "receipt", "receipt": receipt}),
            json!({
                "type": "dispatch_intent", "operation_id": "op-1", "epoch": 4,
                "ticket": "t-1", "evidence": evidence, "at_ms": NOW,
            }),
        ] {
            let reply = send(&mut p, 1, &frame, NOW);
            assert_eq!(reply["tag"], "meaning.no_common_capability", "{frame}");
            assert_eq!(reply["operation_id"], "op-1", "{frame}");
        }
        let answer = json!({
            "type": "receipt_answer", "query_id": "q", "receipts": [], "pending": [],
            "missing": [],
        });
        let reply = send(&mut p, 1, &answer, NOW);
        assert_eq!(reply["tag"], "meaning.unknown_operation");
        // A position past the log's end gets an empty page, not a failure.
        let sync = json!({"type": "revocation_sync", "after_seq": 9});
        let reply = send(&mut p, 1, &sync, NOW);
        assert_eq!(
            (&reply["revokes"], &reply["latest_seq"]),
            (&json!([]), &json!(0))
        );
    }
}
