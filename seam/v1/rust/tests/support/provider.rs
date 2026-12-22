//! Provider-channel fixtures: the handshake, every provider message, the
//! signed payloads it carries, caller metadata, and the agent handshake's
//! two-fault precedence cases.

use latch_seam::decode::b64url_encode;
use latch_seam::sign::{ProviderTranscript, Role, key_id, sign_provider_transcript};
use latch_seam::types::{Capability, ChannelBinding, ErrorTag as E, PayloadType};
use latch_seam::validate::Target::{
    self, DispatchAck, Heartbeat, HostToProvider, ProviderHandshake, ProviderToHost, Receipt,
    Revoke,
};
use serde_json::{Value, json};

use super::build::{self, Auth, EPOCH, OPERATION};
use super::reject::{flip_first, value, with};
use super::{CLOSED, Case, Input, NOW_MS, bytes32, key};

/// What the provider offers in `hello`.
pub const PROVIDER_CAPABILITIES: [&str; 3] = ["seam.provider", "seam.money", "seam.caller_meta"];
/// The channel ID the provider assigns in `welcome`.
pub const CHANNEL: &str = "chan-1";
/// The latest entry in the provider's revocation log at `welcome`.
pub const REVOCATION_SEQ: u64 = 3;

pub fn provider_tool() -> Value {
    json!({ "name": "latch", "version": "0.2.0" })
}

fn exporter(binding: &str) -> Vec<u8> {
    if binding == "unix" {
        vec![]
    } else {
        bytes32("provider exporter").to_vec()
    }
}

fn caps(list: &[&str]) -> Vec<Capability> {
    serde_json::from_value(json!(list)).expect("capabilities")
}

pub fn hello(binding: &str) -> Value {
    json!({
        "type": "hello",
        "generation": "seam/v1",
        "tool": provider_tool(),
        "capabilities": PROVIDER_CAPABILITIES,
        "nonce": b64url_encode(&bytes32("provider nonce")),
        "binding": binding,
    })
}

/// The provider's `hello`, with the binding value its side of the
/// connection reads.
pub fn hello_context(binding: &str) -> Value {
    let mut h = hello(binding);
    h["binding_value"] = json!(b64url_encode(&exporter(binding)));
    h
}

/// Everything the relay host's `auth` and the provider's `welcome` are built
/// from; each reject changes one part.
pub struct Channel {
    pub binding: &'static str,
    pub host: &'static str,
    pub host_kid_of: &'static str,
    pub generation: &'static str,
    pub capabilities: Vec<&'static str>,
    pub proof_provider_nonce: [u8; 32],
    pub proof_binding_value: Vec<u8>,
    pub host_role: Role,
    pub provider: &'static str,
    pub proof_channel_id: &'static str,
    pub proof_revocation_seq: u64,
}

impl Channel {
    pub fn new(binding: &'static str) -> Channel {
        Channel {
            binding,
            host: "host",
            host_kid_of: "host",
            generation: "seam/v1",
            capabilities: vec!["seam.provider", "seam.money"],
            proof_provider_nonce: bytes32("provider nonce"),
            proof_binding_value: exporter(binding),
            host_role: Role::Host,
            provider: "provider",
            proof_channel_id: CHANNEL,
            proof_revocation_seq: REVOCATION_SEQ,
        }
    }

    fn host_kid(&self) -> String {
        key_id(&key(self.host_kid_of).verifying_key())
    }

    fn signed(&self, signer: &str, role: Role, welcome: Option<(&str, u64)>) -> String {
        let binding: ChannelBinding = serde_json::from_value(json!(self.binding)).expect("binding");
        let hello_capabilities = caps(&PROVIDER_CAPABILITIES);
        let auth_capabilities = caps(&self.capabilities);
        let host_nonce = bytes32("host nonce");
        let kid = self.host_kid();
        let transcript = ProviderTranscript {
            generation: self.generation,
            provider_nonce: &self.proof_provider_nonce,
            host_nonce: &host_nonce,
            binding,
            binding_value: &self.proof_binding_value,
            hello_capabilities: &hello_capabilities,
            auth_capabilities: &auth_capabilities,
            host_kid: &kid,
        };
        sign_provider_transcript(&key(signer), &transcript, role, welcome)
    }

    pub fn auth(&self) -> Value {
        json!({
            "type": "auth",
            "generation": self.generation,
            "tool": build::tool(),
            "capabilities": self.capabilities,
            "host_kid": self.host_kid(),
            "nonce": b64url_encode(&bytes32("host nonce")),
            "proof": self.signed(self.host, self.host_role, None),
        })
    }

    /// The provider's view when `auth` arrives: the host keys it paired with.
    pub fn auth_context(&self) -> Value {
        json!({ "keys": ["host"], "hello": hello_context(self.binding) })
    }

    pub fn welcome(&self) -> Value {
        let proof = self.signed(
            self.provider,
            Role::Provider,
            Some((self.proof_channel_id, self.proof_revocation_seq)),
        );
        json!({
            "type": "welcome",
            "channel_id": CHANNEL,
            "revocation_seq": REVOCATION_SEQ,
            "proof": proof,
        })
    }

    /// The relay host's view when `welcome` arrives: the provider key it
    /// paired with, the `hello` it read and the `auth` it sent.
    pub fn welcome_context(&self) -> Value {
        let a = self.auth();
        json!({
            "keys": ["provider"],
            "hello": hello_context(self.binding),
            "auth": {
                "generation": a["generation"],
                "capabilities": a["capabilities"],
                "nonce": a["nonce"],
                "host_kid": a["host_kid"],
            },
        })
    }
}

pub fn dispatch_ack() -> Value {
    json!({
        "type": "dispatch_ack",
        "operation_id": OPERATION,
        "epoch": EPOCH,
        "evidence": build::evidence("4999"),
        "outcome": { "type": "reserved", "hold_id": "hold-1" },
        "issued_at_ms": NOW_MS - 1_000,
        "expires_at_ms": NOW_MS + 30_000,
    })
}

pub fn revoke(seq: u64, target: Value) -> Value {
    json!({ "type": "revoke", "seq": seq, "target": target, "issued_at_ms": NOW_MS - 500 })
}

pub fn lease_revoke(seq: u64) -> Value {
    revoke(seq, json!({ "type": "lease", "lease_id": "lease-1" }))
}

pub fn heartbeat(seq: u64, revocation_seq: u64) -> Value {
    json!({
        "type": "heartbeat",
        "channel_id": CHANNEL,
        "seq": seq,
        "revocation_seq": revocation_seq,
        "issued_at_ms": NOW_MS - 200,
    })
}

pub fn signed(signer: &str, payload_type: PayloadType, payload: &Value) -> Value {
    build::signed(signer, payload_type, payload)
}

pub fn ack_message(ack: Value) -> Value {
    json!({ "type": "dispatch_ack", "ack": ack })
}

pub fn revoke_message(env: Value) -> Value {
    json!({ "type": "revoke", "revoke": env })
}

pub fn heartbeat_message(env: Value) -> Value {
    json!({ "type": "heartbeat", "heartbeat": env })
}

pub fn dispatch_intent() -> Value {
    json!({
        "type": "dispatch_intent",
        "operation_id": OPERATION,
        "epoch": EPOCH,
        "ticket": build::TICKET,
        "approval_id": "apr-1",
        "evidence": build::evidence("4999"),
        "at_ms": NOW_MS,
    })
}

/// The intent the relay host is waiting on when a `dispatch_ack` arrives.
pub fn intent_context() -> Value {
    json!({
        "now_ms": NOW_MS,
        "keys": ["provider"],
        "intent": { "operation_id": OPERATION, "epoch": EPOCH, "evidence": build::evidence("4999") },
    })
}

/// The relay host's channel: the last heartbeat it accepted and its
/// position in the revocation log, `applied` and `head`.
pub fn channel_context(heartbeat_seq: u64, applied: u64, head: u64) -> Value {
    json!({
        "keys": ["provider"],
        "channel": { "channel_id": CHANNEL, "heartbeat_seq": heartbeat_seq },
        "revocation": { "applied": applied, "head": head },
    })
}

/// A context with the revocation log position the relay host kept, and
/// the one it must reach (`after`).
pub fn kept(mut ctx: Value, before: (u64, u64), after: Option<(u64, u64)>) -> Value {
    ctx["revocation"] = json!({ "applied": before.0, "head": before.1 });
    if let Some((applied, head)) = after {
        ctx["after"] = json!({ "applied": applied, "head": head });
    }
    ctx
}

/// The relay host's position in the revocation log.
pub fn revocation_context(applied: u64, head: u64) -> Value {
    json!({ "keys": ["provider"], "revocation": { "applied": applied, "head": head } })
}

/// A `revocations` answer's context: the position before, and the one the
/// relay host must reach by applying the page (`after`).
pub fn sync_context(before: (u64, u64), after: (u64, u64)) -> Value {
    let mut ctx = revocation_context(before.0, before.1);
    ctx["after"] = json!({ "applied": after.0, "head": after.1 });
    ctx
}

pub fn ledger_context() -> Value {
    json!({ "approvals": [["apr-1", OPERATION], ["apr-2", "op-8"]] })
}

/// The provider asked about OPERATION and op-9 with query q-1.
pub fn query_context() -> Value {
    let mut ctx = ledger_context();
    ctx["query"] = json!({ "query_id": "q-1", "operation_ids": [OPERATION, "op-9"] });
    ctx
}

pub fn pending_context() -> Value {
    json!({ "pending": [[OPERATION, 12]] })
}

fn caller() -> Value {
    json!({ "org.job-harness/acp-session": "acp:session-41" })
}

fn ok(
    name: &'static str,
    message: Target,
    description: &'static str,
    v: Value,
    context: Option<Value>,
) -> Case {
    Case {
        name,
        message,
        description,
        input: Input::json(&v),
        context,
        reject: None,
    }
}

pub fn no(
    name: &'static str,
    message: Target,
    tag: E,
    description: &'static str,
    v: Value,
    context: Value,
    state: &'static str,
) -> Case {
    Case {
        name,
        message,
        description,
        input: Input::json(&v),
        context: Some(context),
        reject: Some((tag, state)),
    }
}

pub fn accept_cases() -> Vec<Case> {
    let unix = Channel::new("unix");
    let tls = Channel::new("tls-exporter");
    let mut described = build::action();
    described["caller"] = caller();
    let mut second_agent = build::action();
    second_agent["operation_id"] = json!("op-10");
    second_agent["lease_id"] = json!("lease-2");
    let mut receipt = build::receipt(json!({ "type": "done" }));
    receipt["caller"] = caller();
    let refused = with(
        dispatch_ack(),
        &["outcome"],
        json!({ "type": "refused", "reason": "cap_exceeded" }),
    );
    let decision = build::decision(json!({ "type": "gate", "request_id": "req-1", "kind": "ask" }));
    vec![
        ok(
            "provider-hello",
            ProviderHandshake,
            "The provider's first frame.",
            hello("unix"),
            None,
        ),
        ok(
            "provider-auth-unix",
            ProviderHandshake,
            "The relay host's auth over a Unix socket, checked by the provider against the host key it paired with.",
            unix.auth(),
            Some(unix.auth_context()),
        ),
        ok(
            "provider-auth-tls-exporter",
            ProviderHandshake,
            "The relay host's auth bound to the TLS exporter.",
            tls.auth(),
            Some(tls.auth_context()),
        ),
        ok(
            "provider-welcome",
            ProviderHandshake,
            "The provider's welcome, checked by the relay host against the provider key it paired with.",
            unix.welcome(),
            Some(unix.welcome_context()),
        ),
        ok(
            "provider-welcome-reconnect",
            ProviderHandshake,
            "A welcome on reconnect at the position the relay host kept: still synced.",
            unix.welcome(),
            Some(kept(unix.welcome_context(), (3, 3), Some((3, 3)))),
        ),
        ok(
            "provider-welcome-log-moved-on",
            ProviderHandshake,
            "The provider revoked while the channel was down: the welcome raises head, and the relay host syncs before admitting.",
            unix.welcome(),
            Some(kept(unix.welcome_context(), (2, 2), Some((2, 3)))),
        ),
        ok(
            "provider-handshake-error",
            ProviderHandshake,
            "A handshake error naming the generations the sender supports.",
            json!({ "type": "error", "tag": "meaning.version_mismatch", "supported": ["seam/v1"] }),
            None,
        ),
        ok(
            "provider-describe-caller",
            HostToProvider,
            "A descriptor forwarded to the provider with the caller's ACP session.",
            json!({ "type": "describe", "descriptor": described }),
            None,
        ),
        ok(
            "provider-describe-second-agent",
            HostToProvider,
            "A second agent on the same Identity and origin, told apart from the first by its session lease.",
            json!({ "type": "describe", "descriptor": second_agent }),
            None,
        ),
        ok(
            "provider-dispatch-intent",
            HostToProvider,
            "An operation with spend waits for the provider's ack.",
            dispatch_intent(),
            None,
        ),
        ok(
            "provider-receipt",
            HostToProvider,
            "A receipt naming the approval issued for its operation.",
            json!({ "type": "receipt", "receipt": receipt.clone() }),
            Some(ledger_context()),
        ),
        ok(
            "provider-receipt-answer",
            HostToProvider,
            "The answer to a receipt query: one receipt, one operation the relay host never saw.",
            json!({ "type": "receipt_answer", "query_id": "q-1", "receipts": [build::receipt(json!({ "type": "done" }))], "pending": [], "missing": ["op-9"] }),
            Some(query_context()),
        ),
        ok(
            "provider-receipt-answer-pending",
            HostToProvider,
            "One receipt, and one operation the relay host has in its log unfinished: the provider keeps that hold and asks again later.",
            json!({ "type": "receipt_answer", "query_id": "q-1", "receipts": [build::receipt(json!({ "type": "done" }))], "pending": ["op-9"], "missing": [] }),
            Some(query_context()),
        ),
        ok(
            "provider-revocation-sync",
            HostToProvider,
            "The relay host asks for every revoke after the last it applied.",
            json!({ "type": "revocation_sync", "after_seq": REVOCATION_SEQ }),
            None,
        ),
        ok(
            "provider-decision",
            ProviderToHost,
            "A decision on the provider channel, checked against the held operation.",
            json!({ "type": "decision", "decision": signed("provider", PayloadType::Decision, &decision) }),
            Some(build::envelope_context("decision", build::held(), &[])),
        ),
        ok(
            "provider-approval",
            ProviderToHost,
            "An approval on the provider channel, checked against the held operation.",
            json!({ "type": "approval", "approval": signed("provider", PayloadType::Approval, &build::approval()) }),
            Some(build::envelope_context("approval", build::held(), &[])),
        ),
        ok(
            "provider-dispatch-ack-reserved",
            ProviderToHost,
            "The provider holds the amount; the relay host may dispatch.",
            ack_message(signed(
                "provider",
                PayloadType::DispatchAck,
                &dispatch_ack(),
            )),
            Some(intent_context()),
        ),
        ok(
            "provider-dispatch-ack-refused",
            ProviderToHost,
            "The provider refuses the hold; the relay host refuses the operation.",
            ack_message(signed("provider", PayloadType::DispatchAck, &refused)),
            Some(intent_context()),
        ),
        ok(
            "provider-revoke-lease",
            ProviderToHost,
            "The next revoke in the log cuts a lease.",
            revoke_message(signed(
                "provider",
                PayloadType::Revoke,
                &lease_revoke(REVOCATION_SEQ + 1),
            )),
            Some(revocation_context(REVOCATION_SEQ, REVOCATION_SEQ)),
        ),
        ok(
            "provider-revoke-agent",
            ProviderToHost,
            "A revoke that cuts one agent.",
            revoke_message(signed(
                "provider",
                PayloadType::Revoke,
                &revoke(
                    REVOCATION_SEQ + 1,
                    json!({ "type": "agent", "agent": "claude-code" }),
                ),
            )),
            Some(revocation_context(REVOCATION_SEQ, REVOCATION_SEQ)),
        ),
        ok(
            "provider-revoke-identity",
            ProviderToHost,
            "A revoke that cuts every agent on an Identity.",
            revoke_message(signed(
                "provider",
                PayloadType::Revoke,
                &revoke(
                    REVOCATION_SEQ + 1,
                    json!({ "type": "identity", "identity": "work" }),
                ),
            )),
            Some(revocation_context(REVOCATION_SEQ, REVOCATION_SEQ)),
        ),
        ok(
            "provider-revoke-device",
            ProviderToHost,
            "A revoke that cuts a paired device by key ID.",
            revoke_message(signed(
                "provider",
                PayloadType::Revoke,
                &revoke(
                    REVOCATION_SEQ + 1,
                    json!({ "type": "device", "kid": key_id(&key("other-host").verifying_key()) }),
                ),
            )),
            Some(revocation_context(REVOCATION_SEQ, REVOCATION_SEQ)),
        ),
        ok(
            "provider-revocations",
            ProviderToHost,
            "The answer to revocation_sync: two entries in order, ending at the log's latest. The relay host is synced.",
            json!({
                "type": "revocations",
                "revokes": [
                    signed("provider", PayloadType::Revoke, &lease_revoke(2)),
                    signed("provider", PayloadType::Revoke, &revoke(3, json!({ "type": "agent", "agent": "claude-code" }))),
                ],
                "latest_seq": 3,
            }),
            Some(sync_context((1, 3), (3, 3))),
        ),
        ok(
            "provider-revocations-page",
            ProviderToHost,
            "One page of a longer answer: the entry applies and the relay host learns the log goes to 3, so it is not synced and asks again after 2.",
            json!({
                "type": "revocations",
                "revokes": [signed("provider", PayloadType::Revoke, &lease_revoke(2))],
                "latest_seq": 3,
            }),
            Some(sync_context((1, 1), (2, 3))),
        ),
        ok(
            "provider-revocations-overlap",
            ProviderToHost,
            "A page answering an older request repeats entry 2, which the relay host applied from a live revoke: it is skipped, and the page's latest_seq still raises head to 3, so the relay host asks again after 2.",
            json!({
                "type": "revocations",
                "revokes": [signed("provider", PayloadType::Revoke, &lease_revoke(2))],
                "latest_seq": 3,
            }),
            Some(sync_context((2, 2), (2, 3))),
        ),
        ok(
            "provider-revocations-overlap-new",
            ProviderToHost,
            "A page that repeats entry 2 and continues with 3: only 3 applies.",
            json!({
                "type": "revocations",
                "revokes": [
                    signed("provider", PayloadType::Revoke, &lease_revoke(2)),
                    signed("provider", PayloadType::Revoke, &revoke(3, json!({ "type": "agent", "agent": "claude-code" }))),
                ],
                "latest_seq": 3,
            }),
            Some(sync_context((2, 2), (3, 3))),
        ),
        ok(
            "provider-revocations-empty",
            ProviderToHost,
            "Nothing after the relay host's position: an empty answer at the log's latest.",
            json!({ "type": "revocations", "revokes": [], "latest_seq": REVOCATION_SEQ }),
            Some(sync_context(
                (REVOCATION_SEQ, REVOCATION_SEQ),
                (REVOCATION_SEQ, REVOCATION_SEQ),
            )),
        ),
        ok(
            "provider-heartbeat",
            ProviderToHost,
            "A heartbeat on the current channel, after the last one, with the revocation log fully applied.",
            heartbeat_message(signed(
                "provider",
                PayloadType::Heartbeat,
                &heartbeat(8, REVOCATION_SEQ),
            )),
            Some(channel_context(7, REVOCATION_SEQ, REVOCATION_SEQ)),
        ),
        ok(
            "provider-receipt-ack",
            ProviderToHost,
            "The provider acks a receipt the relay host is still resending.",
            json!({ "type": "receipt_ack", "operation_id": OPERATION, "seq": 12 }),
            Some(pending_context()),
        ),
        ok(
            "provider-receipt-query",
            ProviderToHost,
            "After a restart the provider asks for receipts it may have missed.",
            json!({ "type": "receipt_query", "query_id": "q-1", "operation_ids": [OPERATION, "op-9"] }),
            None,
        ),
        ok(
            "provider-message-error",
            ProviderToHost,
            "A refused message, naming the operation it was about.",
            json!({ "type": "error", "tag": "meaning.stale_epoch", "operation_id": OPERATION }),
            None,
        ),
        ok(
            "dispatch-ack",
            DispatchAck,
            "A dispatch_ack payload on its own.",
            dispatch_ack(),
            None,
        ),
        ok(
            "revoke",
            Revoke,
            "A revoke payload on its own.",
            lease_revoke(4),
            None,
        ),
        ok(
            "heartbeat",
            Heartbeat,
            "A heartbeat payload on its own.",
            heartbeat(8, REVOCATION_SEQ),
            None,
        ),
        ok(
            "receipt-caller",
            Receipt,
            "A receipt that records the caller's ACP session.",
            receipt,
            None,
        ),
    ]
}

pub fn reject_cases() -> Vec<Case> {
    let mut out = handshake_rejects();
    out.extend(super::provider_reject::message_rejects());
    out.extend(super::provider_reject::precedence_rejects());
    out
}

fn handshake_rejects() -> Vec<Case> {
    let base = Channel::new("unix");
    let mut other_host = Channel::new("unix");
    other_host.host = "other-host";
    other_host.host_kid_of = "other-host";
    let mut nonce = Channel::new("unix");
    nonce.proof_provider_nonce = bytes32("another provider nonce");
    let mut binding = Channel::new("tls-exporter");
    binding.proof_binding_value = bytes32("another exporter").to_vec();
    let mut role = Channel::new("unix");
    role.host_role = Role::Provider;
    let mut skew = Channel::new("unix");
    skew.generation = "seam/v2";
    let mut no_provider = Channel::new("unix");
    no_provider.capabilities = vec!["seam.money"];
    let mut skew_and_bad = Channel::new("unix");
    skew_and_bad.generation = "seam/v2";
    skew_and_bad.proof_provider_nonce = bytes32("another provider nonce");
    let mut other_provider = Channel::new("unix");
    other_provider.provider = "other-provider";
    let mut other_channel = Channel::new("unix");
    other_channel.proof_channel_id = "chan-0";
    let mut other_seq = Channel::new("unix");
    other_seq.proof_revocation_seq = REVOCATION_SEQ - 1;
    let mut flipped = base.auth();
    flipped["proof"] = json!(flip_first(flipped["proof"].as_str().unwrap_or_default()));
    let mut wrong_kid = base.auth();
    wrong_kid["host_kid"] = json!(key_id(&key("other-host").verifying_key()));
    let host_auth = |name, tag, description, c: &Channel| {
        no(
            name,
            ProviderHandshake,
            tag,
            description,
            c.auth(),
            c.auth_context(),
            CLOSED,
        )
    };
    let welcome = |name, description, c: &Channel| {
        no(
            name,
            ProviderHandshake,
            E::AuthBadSignature,
            description,
            c.welcome(),
            c.welcome_context(),
            CLOSED,
        )
    };
    vec![
        host_auth(
            "provider-auth-unknown-host",
            E::AuthUnknownKey,
            "A relay host the provider never paired with.",
            &other_host,
        ),
        no(
            "provider-auth-key-swapped",
            ProviderHandshake,
            E::AuthBadSignature,
            "The proof is the paired host's, but host_kid names another key the provider also trusts.",
            wrong_kid,
            json!({ "keys": ["host", "other-host"], "hello": hello_context("unix") }),
            CLOSED,
        ),
        no(
            "provider-auth-bad-signature",
            ProviderHandshake,
            E::AuthBadSignature,
            "One bit of the host's proof flipped.",
            flipped,
            base.auth_context(),
            CLOSED,
        ),
        host_auth(
            "provider-auth-other-nonce",
            E::AuthBadSignature,
            "A proof made for another provider nonce.",
            &nonce,
        ),
        host_auth(
            "provider-auth-other-binding",
            E::AuthBadSignature,
            "A proof bound to another TLS connection.",
            &binding,
        ),
        host_auth(
            "provider-auth-role-provider",
            E::AuthBadSignature,
            "The host's key signed the transcript with the provider's role, so a welcome proof cannot be reflected as an auth.",
            &role,
        ),
        host_auth(
            "provider-auth-version-skew",
            E::MeaningVersionMismatch,
            "A relay host speaking seam/v2 fails closed.",
            &skew,
        ),
        host_auth(
            "provider-auth-without-provider-capability",
            E::MeaningNoCommonCapability,
            "Capabilities in common, but not seam.provider.",
            &no_provider,
        ),
        host_auth(
            "precedence-provider-auth-before-version",
            E::AuthBadSignature,
            "Two faults: a bad proof and seam/v2. Authentication runs before version negotiation, so an unauthenticated peer learns nothing about versions.",
            &skew_and_bad,
        ),
        welcome(
            "provider-welcome-other-provider",
            "A welcome signed by a provider the relay host never paired with.",
            &other_provider,
        ),
        welcome(
            "provider-welcome-other-channel",
            "The proof binds another channel ID than the welcome states.",
            &other_channel,
        ),
        no(
            "provider-welcome-behind-head",
            ProviderHandshake,
            E::MeaningStaleSequence,
            "A signed welcome naming entry 3 after an earlier connection named 4: the log never shrinks.",
            base.welcome(),
            kept(base.welcome_context(), (3, 4), None),
            CLOSED,
        ),
        welcome(
            "provider-welcome-other-revocation-seq",
            "The proof binds another revocation log position than the welcome states.",
            &other_seq,
        ),
        value(
            "provider-handshake-agent-auth",
            ProviderHandshake,
            E::SchemaInvalid,
            "An agent's auth frame, with a lease and scope, is not a provider auth.",
            Auth::new("unix").message(),
        ),
        value(
            "provider-handshake-describe-early",
            ProviderHandshake,
            E::SchemaInvalid,
            "A provider message before welcome closes the connection.",
            json!({ "type": "describe", "descriptor": build::action() }),
        ),
    ]
}
