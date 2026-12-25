//! Test keys, the fixture file format and the Rust fixture runner.
//!
//! A fixture is one JSON file:
//! - `message`: the schema definition the input is decoded as;
//! - `description`: what the case shows;
//! - one input: `input` (UTF-8 text), `input_b64` (base64url bytes) or
//!   `input_oversize` (a byte count: a JSON string of exactly that many
//!   bytes);
//! - `context`, when the authentication or meaning stage needs the
//!   receiver's state;
//! - `expect`: `{"accept": true}`, or the `stage`, `error` and `state` a
//!   reject must produce.
//!
//! `../ts/check-fixtures.mjs` runs the same files with the same rules.

#![allow(dead_code)]

pub mod accept;
pub mod attribution;
pub mod build;
pub mod ed25519;
pub mod lease;
pub mod page;
pub mod pairing;
pub mod passkey;
pub mod provider;
pub mod provider_reject;
pub mod recipe;
pub mod recipe_reject;
pub mod reject;
pub mod reject_more;
pub mod revoke;
pub mod suite;
pub mod sync;
pub mod sync_reject;

use std::collections::BTreeMap;

use ed25519_dalek::{SigningKey, VerifyingKey};
use latch_seam::decode::{b64url_decode, b64url_encode, decode_value};
use latch_seam::meaning::{
    Channel, Clock, Held, Intent, Ledger, Query, RevocationLog, check_approval, check_decision,
    check_dispatch_ack, check_heartbeat, check_lease_reply, check_lease_request, check_receipt,
    check_receipt_ack, check_receipt_answer, check_revocations, check_revoke, check_welcome,
    negotiate, negotiate_for,
};
use latch_seam::pairing::{
    Keys, Parties, Point, Secrets, check_confirmation, context as pairing_context, prover_finish,
    share_from_wire, verifier_finish, verifier_share,
};
use latch_seam::sign::{
    AuthContext, ProviderTranscript, key_id, open_as, verify_auth, verify_provider_auth,
    verify_provider_welcome,
};
use latch_seam::types::{
    AdapterEvidence, Approval, Capability, ChannelBinding, Decision, Descriptor, DispatchAck,
    Envelope, ErrorTag, Handshake, Heartbeat, HostToProvider, LeaseReply, LeaseRequest, Pairing,
    PayloadType, ProviderHandshake, ProviderToHost, Receipt, Revoke, SessionLease, SyncFrame,
    SyncReply, SyncToExtension, SyncToHost,
};
use latch_seam::validate::Target;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

/// Every key label fixtures use. Seeds are derived, never stored.
pub const KEY_LABELS: [&str; 8] = [
    "provider",
    "other-provider",
    "session",
    "other-session",
    "host",
    "other-host",
    "device",
    "other-device",
];

/// The receiver's clock in every fixture with a context.
pub const NOW_MS: u64 = 1_800_000_000_000;

/// The test signing key for `label`.
pub fn key(label: &str) -> SigningKey {
    let seed: [u8; 32] = Sha256::digest(format!("latch-seam/v1 test key: {label}")).into();
    SigningKey::from_bytes(&seed)
}

/// Bytes derived from a label, for nonces and binding values.
pub fn bytes32(label: &str) -> [u8; 32] {
    Sha256::digest(format!("latch-seam/v1 test bytes: {label}")).into()
}

/// `keys.json`: public keys and key IDs only.
pub fn keys_json() -> Value {
    let mut keys = serde_json::Map::new();
    for label in KEY_LABELS {
        let public = key(label).verifying_key();
        keys.insert(
            label.to_string(),
            json!({ "public_key": b64url_encode(public.as_bytes()), "kid": key_id(&public) }),
        );
    }
    json!({
        "description": "Public test keys. Each seed is SHA-256 of \"latch-seam/v1 test key: <label>\"; no private key is stored.",
        "keys": keys,
    })
}

/// The receiver's state after a reject, as each builder states it.
pub const CLOSED: &str = "connection_closed_no_operation";
/// A message refused alone; the connection stays open.
pub const MESSAGE_REFUSED: &str = "message_refused";
/// The held operation the message was for is refused.
pub const OPERATION_REFUSED: &str = "operation_refused";
/// The pairing attempt is over and its code burned.
pub const PAIRING_ABORTED: &str = "pairing_aborted";
/// The relay host refuses the message and admits no operation the provider
/// decides until it has fetched the missing revocation entries.
pub const REVOCATION_SYNC: &str = "revocation_sync_required";

/// A fixture file under construction. A reject names its error and the
/// state the receiver is left in.
pub struct Case {
    pub name: &'static str,
    pub message: Target,
    pub description: &'static str,
    pub input: Input,
    pub context: Option<Value>,
    pub reject: Option<(ErrorTag, &'static str)>,
}

/// A fixture's input bytes.
pub enum Input {
    Text(String),
    Bytes(Vec<u8>),
    Oversize(usize),
}

impl Input {
    pub fn json(value: &Value) -> Input {
        Input::Text(value.to_string())
    }
}

/// The runner's own reading of the state a reject leaves, from the receiver's
/// situation rather than the builder's label: a handshake or lease-channel reject closes the
/// connection; a pairing reject aborts the pairing; a reject for an
/// operation the receiver holds, or one waiting on a dispatch ack, refuses
/// that operation; a provider message showing the host has missed revocation
/// entries makes it sync before admitting more; anything else refuses the
/// message alone.
pub fn disposition(fixture: &Value, tag: ErrorTag) -> &'static str {
    let context = &fixture["context"];
    if [
        "Handshake",
        "ProviderHandshake",
        "LeaseRequest",
        "LeaseReply",
    ]
    .iter()
    .any(|m| fixture["message"] == *m)
    {
        CLOSED
    } else if fixture["message"] == "Pairing" {
        PAIRING_ABORTED
    } else if fixture["message"] == "ProviderToHost" && tag == ErrorTag::MeaningSequenceGap {
        REVOCATION_SYNC
    } else if context.get("held").is_some() || context.get("intent").is_some() {
        OPERATION_REFUSED
    } else {
        MESSAGE_REFUSED
    }
}

impl Case {
    pub fn file_name(&self) -> String {
        let dir = if self.reject.is_some() {
            "reject"
        } else {
            "accept"
        };
        format!("{dir}/{}.json", self.name)
    }

    pub fn to_json(&self) -> Value {
        let mut out = serde_json::Map::new();
        out.insert("message".into(), json!(self.message.name()));
        out.insert("description".into(), json!(self.description));
        match &self.input {
            Input::Text(text) => out.insert("input".into(), json!(text)),
            Input::Bytes(bytes) => out.insert("input_b64".into(), json!(b64url_encode(bytes))),
            Input::Oversize(len) => out.insert("input_oversize".into(), json!(len)),
        };
        if let Some(context) = &self.context {
            out.insert("context".into(), context.clone());
        }
        let expect = match self.reject {
            None => json!({ "accept": true }),
            Some((tag, state)) => json!({
                "stage": latch_seam::decode::Stage::of(tag).name(),
                "error": tag.to_string(),
                "state": state,
            }),
        };
        out.insert("expect".into(), expect);
        Value::Object(out)
    }
}

/// Builds the input bytes a fixture describes.
pub fn input_bytes(fixture: &Value) -> Vec<u8> {
    if let Some(text) = fixture["input"].as_str() {
        return text.as_bytes().to_vec();
    }
    if let Some(b64) = fixture["input_b64"].as_str() {
        return b64url_decode(b64).expect("input_b64");
    }
    let len = fixture["input_oversize"].as_u64().expect("an input") as usize;
    let mut bytes = vec![b'a'; len];
    bytes[0] = b'"';
    bytes[len - 1] = b'"';
    bytes
}

/// The message a fixture names.
pub fn target(fixture: &Value) -> Target {
    Target::from_name(fixture["message"].as_str().expect("message")).expect("target")
}

/// Runs every stage the fixture's message and context call for.
pub fn run(fixture: &Value, keys: &BTreeMap<String, VerifyingKey>) -> Result<(), ErrorTag> {
    let target = target(fixture);
    let value = decode_value(target, &input_bytes(fixture))?;
    round_trip(target, &value);
    let Some(ctx) = fixture.get("context") else {
        return Ok(());
    };
    let trusted: Vec<VerifyingKey> = ctx
        .get("keys")
        .and_then(Value::as_array)
        .map(|labels| {
            labels
                .iter()
                .map(|label| keys[label.as_str().expect("key label")])
                .collect()
        })
        .unwrap_or_default();
    let now_ms = ctx.get("now_ms").and_then(Value::as_u64).unwrap_or(NOW_MS);
    match target {
        Target::Handshake => {
            let Ok(Handshake::Auth {
                capabilities,
                generation,
                lease,
                proof,
                scope,
                ..
            }) = serde_json::from_value::<Handshake>(value)
            else {
                return Ok(());
            };
            let hello = &ctx["hello"];
            let host: Vec<Capability> = from(&hello["capabilities"]);
            let nonce = b64(&hello["nonce"]);
            let binding_value = b64(&hello["binding_value"]);
            let binding: ChannelBinding = from(&hello["binding"]);
            let auth = AuthContext {
                provider_keys: &trusted,
                nonce: &nonce,
                binding,
                binding_value: &binding_value,
                hello_capabilities: &host,
                now_ms,
            };
            verify_auth(&auth, &generation, &capabilities.0, &lease, &proof, scope)?;
            let host_generation = hello["generation"].as_str().expect("generation");
            negotiate(host_generation, &host, &generation, &capabilities.0)?;
        }
        Target::ProviderHandshake => run_provider_handshake(from(&value), ctx, &trusted)?,
        Target::Envelope => {
            let envelope: Envelope = from(&value);
            let want: PayloadType = from(&ctx["payload_type"]);
            run_envelope(&envelope, want, ctx, &trusted, now_ms)?;
        }
        Target::ProviderToHost => run_provider_to_host(from(&value), ctx, &trusted, now_ms)?,
        Target::HostToProvider => run_host_to_provider(from(&value), ctx)?,
        Target::Pairing => run_pairing(&value, ctx, keys)?,
        Target::LeaseRequest => {
            let request: LeaseRequest = from(&value);
            let latch = &ctx["latch"];
            let capabilities: Vec<Capability> = from(&latch["capabilities"]);
            let generation = latch["generation"].as_str().expect("generation");
            check_lease_request(&request, generation, &capabilities)?;
            if let Some(st) = ctx.get("lease_state") {
                lease::check_refusal(&request, st, ctx.get("refusal"));
            }
        }
        Target::Descriptor if ctx.get("page_host").is_some() => {
            page::check(&from(&value), ctx, now_ms);
        }
        Target::Descriptor => attribution::check(&from(&value), ctx, now_ms),
        Target::SyncToHost => {
            if let SyncToHost::Frame { frame } = from(&value) {
                sync::run_frame(&frame, ctx, &trusted, now_ms)?;
            }
        }
        Target::SiteRecipe => latch_seam::meaning::check_recipe(&from(&value))?,
        Target::JarContents => {
            latch_seam::meaning::check_jar_contents(&from(&value), &from(&ctx["recipe"]))?
        }
        Target::SyncToExtension => {
            if let SyncToExtension::Reply { reply } = from(&value) {
                sync::run_reply(&reply, ctx, &trusted)?;
            }
        }
        Target::Revoke => revoke::check(&value, ctx),
        Target::LeaseReply => {
            let reply: LeaseReply = from(&value);
            let offered: Vec<Capability> = from(&ctx["offered"]);
            check_lease_reply(
                &reply,
                ctx["request_id"].as_str().expect("request_id"),
                &offered,
            )?;
        }
        _ => {}
    }
    Ok(())
}

fn b64(value: &Value) -> Vec<u8> {
    b64url_decode(value.as_str().expect("base64url")).expect("base64url")
}

fn bytes<const N: usize>(value: &Value) -> [u8; N] {
    b64(value).try_into().expect("length")
}

/// A signed envelope checked against the receiver's state for its type.
fn run_envelope(
    envelope: &Envelope,
    want: PayloadType,
    ctx: &Value,
    trusted: &[VerifyingKey],
    now_ms: u64,
) -> Result<(), ErrorTag> {
    match want {
        PayloadType::Decision | PayloadType::Approval => {
            let held_json = &ctx["held"];
            let evidence: Option<AdapterEvidence> = held_json.get("evidence").map(from);
            let held = Held {
                operation_id: held_json["operation_id"].as_str().expect("operation_id"),
                origin: held_json["origin"].as_str().expect("origin"),
                class: from(&held_json["class"]),
                epoch: held_json["epoch"].as_u64().expect("epoch"),
                driver_since: held_json.get("driver_since").and_then(Value::as_u64),
                ticket: held_json.get("ticket").and_then(Value::as_str),
                request_id: held_json.get("request_id").and_then(Value::as_str),
                decision_id: held_json.get("decision_id").and_then(Value::as_str),
                evidence: evidence.as_ref(),
            };
            let consumed: Vec<&str> = ctx["consumed"]
                .as_array()
                .expect("consumed")
                .iter()
                .filter_map(Value::as_str)
                .collect();
            let clock = Clock {
                now_ms,
                consumed: &consumed,
            };
            if want == PayloadType::Decision {
                let d: Decision = open_as(envelope, trusted, want, Target::Decision)?;
                check_decision(&d, &held, &clock)
            } else {
                let a: Approval = open_as(envelope, trusted, want, Target::Approval)?;
                check_approval(&a, &held, &clock)
            }
        }
        PayloadType::SessionLease => {
            open_as::<SessionLease>(envelope, trusted, want, Target::SessionLease).map(|_| ())
        }
        PayloadType::Sync => {
            open_as::<SyncFrame>(envelope, trusted, want, Target::SyncFrame).map(|_| ())
        }
        PayloadType::SyncReply => {
            open_as::<SyncReply>(envelope, trusted, want, Target::SyncReply).map(|_| ())
        }
        PayloadType::Member => {
            open_as::<latch_seam::types::Member>(envelope, trusted, want, Target::Member)
                .map(|_| ())
        }
        PayloadType::PasskeyApproval => passkey::run_approval(envelope, ctx, trusted, now_ms),
        PayloadType::DispatchAck => {
            let ack: DispatchAck = open_as(envelope, trusted, want, Target::DispatchAck)?;
            let intent_json = &ctx["intent"];
            let evidence: AdapterEvidence = from(&intent_json["evidence"]);
            let intent = Intent {
                operation_id: intent_json["operation_id"].as_str().expect("operation_id"),
                epoch: intent_json["epoch"].as_u64().expect("epoch"),
                evidence: &evidence,
            };
            check_dispatch_ack(&ack, &intent, now_ms)
        }
        PayloadType::Heartbeat => {
            let hb: Heartbeat = open_as(envelope, trusted, want, Target::Heartbeat)?;
            let ch = &ctx["channel"];
            let channel = Channel {
                channel_id: ch["channel_id"].as_str().expect("channel_id"),
                heartbeat_seq: ch["heartbeat_seq"].as_u64().expect("heartbeat_seq"),
                log: revocation_log(&ctx["revocation"]),
            };
            let result = check_heartbeat(&hb, &channel);
            gap_position(&result, channel.log, *hb.revocation_seq, ctx);
            result
        }
        PayloadType::Revoke => {
            let r: Revoke = open_as(envelope, trusted, want, Target::Revoke)?;
            let log = revocation_log(&ctx["revocation"]);
            let result = check_revoke(&r, log.applied);
            gap_position(&result, log, *r.seq, ctx);
            result
        }
    }
}

fn run_provider_handshake(
    message: ProviderHandshake,
    ctx: &Value,
    trusted: &[VerifyingKey],
) -> Result<(), ErrorTag> {
    let hello = &ctx["hello"];
    let hello_capabilities: Vec<Capability> = from(&hello["capabilities"]);
    let provider_nonce = b64(&hello["nonce"]);
    let binding_value = b64(&hello["binding_value"]);
    let binding: ChannelBinding = from(&hello["binding"]);
    match message {
        ProviderHandshake::Auth {
            generation,
            capabilities,
            host_kid,
            nonce,
            proof,
            ..
        } => {
            let host_nonce = b64url_decode(&nonce)?;
            let transcript = ProviderTranscript {
                generation: &generation,
                provider_nonce: &provider_nonce,
                host_nonce: &host_nonce,
                binding,
                binding_value: &binding_value,
                hello_capabilities: &hello_capabilities,
                auth_capabilities: &capabilities.0,
                host_kid: &host_kid,
            };
            verify_provider_auth(trusted, &transcript, &proof)?;
            let hello_generation = hello["generation"].as_str().expect("generation");
            negotiate_for(
                "seam.provider",
                hello_generation,
                &hello_capabilities,
                &generation,
                &capabilities.0,
            )?;
        }
        ProviderHandshake::Welcome {
            channel_id,
            revocation_seq,
            proof,
        } => {
            let auth = &ctx["auth"];
            let auth_capabilities: Vec<Capability> = from(&auth["capabilities"]);
            let host_nonce = b64(&auth["nonce"]);
            let transcript = ProviderTranscript {
                generation: auth["generation"].as_str().expect("generation"),
                provider_nonce: &provider_nonce,
                host_nonce: &host_nonce,
                binding,
                binding_value: &binding_value,
                hello_capabilities: &hello_capabilities,
                auth_capabilities: &auth_capabilities,
                host_kid: auth["host_kid"].as_str().expect("host_kid"),
            };
            let provider = trusted.first().expect("provider key");
            verify_provider_welcome(provider, &transcript, &channel_id, *revocation_seq, &proof)?;
            let kept = ctx
                .get("revocation")
                .map(revocation_log)
                .unwrap_or_default();
            let log = check_welcome(*revocation_seq, kept)?;
            if let Some(after) = ctx.get("after") {
                assert_eq!(log, revocation_log(after), "the position after welcome");
            }
        }
        _ => {}
    }
    Ok(())
}

/// A provider-to-host frame checked against the host's state.
fn run_provider_to_host(
    message: ProviderToHost,
    ctx: &Value,
    trusted: &[VerifyingKey],
    now_ms: u64,
) -> Result<(), ErrorTag> {
    let envelope = |env: &Envelope, want| run_envelope(env, want, ctx, trusted, now_ms);
    match message {
        ProviderToHost::Decision { decision } => envelope(&decision, PayloadType::Decision),
        ProviderToHost::Approval { approval } => envelope(&approval, PayloadType::Approval),
        ProviderToHost::DispatchAck { ack } => envelope(&ack, PayloadType::DispatchAck),
        ProviderToHost::Heartbeat { heartbeat } => envelope(&heartbeat, PayloadType::Heartbeat),
        ProviderToHost::Revoke { revoke } => envelope(&revoke, PayloadType::Revoke),
        ProviderToHost::Revocations {
            revokes,
            latest_seq,
        } => {
            let opened = revokes
                .0
                .iter()
                .map(|env| open_as::<Revoke>(env, trusted, PayloadType::Revoke, Target::Revoke))
                .collect::<Result<Vec<_>, _>>()?;
            let log = check_revocations(&opened, *latest_seq, revocation_log(&ctx["revocation"]))?;
            let after = revocation_log(&ctx["after"]);
            assert_eq!(log, after, "the position after this page");
            Ok(())
        }
        ProviderToHost::ReceiptAck { operation_id, seq } => {
            let pending: Vec<(&str, u64)> = ctx["pending"]
                .as_array()
                .expect("pending")
                .iter()
                .map(|pair| {
                    (
                        pair[0].as_str().expect("operation_id"),
                        pair[1].as_u64().expect("seq"),
                    )
                })
                .collect();
            check_receipt_ack(&operation_id, *seq, &pending)
        }
        ProviderToHost::PasskeyApproval { approval } => {
            envelope(&approval, PayloadType::PasskeyApproval)
        }
        ProviderToHost::Member { member } => sync::run_member(&member, ctx, trusted),
        _ => Ok(()),
    }
}

/// After a sequence gap the relay host raises `head` to the position the
/// message named; a fixture that pins it says so in `after`.
fn gap_position(result: &Result<(), ErrorTag>, log: RevocationLog, seq: u64, ctx: &Value) {
    if *result == Err(ErrorTag::MeaningSequenceGap)
        && let Some(after) = ctx.get("after")
    {
        assert_eq!(
            log.named(seq),
            revocation_log(after),
            "the position after a gap"
        );
    }
}

/// The relay host's revocation log position in a fixture context:
/// `{applied, head}`.
fn revocation_log(v: &Value) -> RevocationLog {
    RevocationLog {
        applied: v["applied"].as_u64().expect("applied"),
        head: v["head"].as_u64().expect("head"),
    }
}

fn str_pairs(v: &Value) -> Vec<(&str, &str)> {
    v.as_array()
        .expect("pairs")
        .iter()
        .map(|pair| (pair[0].as_str().expect("id"), pair[1].as_str().expect("id")))
        .collect()
}

/// A host-to-provider frame checked against the provider's state.
fn run_host_to_provider(message: HostToProvider, ctx: &Value) -> Result<(), ErrorTag> {
    match message {
        HostToProvider::Receipt { receipt } => {
            let approvals = str_pairs(&ctx["approvals"]);
            check_receipt(
                &receipt,
                &Ledger {
                    approvals: &approvals,
                },
            )
        }
        HostToProvider::ReceiptAnswer {
            query_id,
            receipts,
            pending,
            missing,
        } => {
            let approvals = str_pairs(&ctx["approvals"]);
            let q = &ctx["query"];
            let asked: Vec<&str> = q["operation_ids"]
                .as_array()
                .expect("operation_ids")
                .iter()
                .map(|v| v.as_str().expect("operation_id"))
                .collect();
            let pending: Vec<&str> = pending.0.iter().map(|id| id.as_str()).collect();
            let missing: Vec<&str> = missing.0.iter().map(|id| id.as_str()).collect();
            check_receipt_answer(
                &query_id,
                &receipts.0,
                &pending,
                &missing,
                &Query {
                    query_id: q["query_id"].as_str().expect("query_id"),
                    operation_ids: &asked,
                },
                &Ledger {
                    approvals: &approvals,
                },
            )
        }
        _ => Ok(()),
    }
}

/// The pairing check order on each side: the share is a point on P-256 and
/// neither Z nor V is the identity (`auth.bad_share`); the confirmation
/// verifies (`auth.bad_confirmation`); then negotiation; then the pairing ID.
fn run_pairing(
    message: &Value,
    ctx: &Value,
    keys: &BTreeMap<String, VerifyingKey>,
) -> Result<(), ErrorTag> {
    let hello = &ctx["hello"];
    let hello_capabilities: Vec<Capability> = from(&hello["capabilities"]);
    let hello_generation = hello["generation"].as_str().expect("generation");
    let pairing_id = hello["pairing_id"].as_str().expect("pairing_id");
    let text = |v: &Value| v.as_str().expect("string").to_string();
    // The verifier's keys for a share it received.
    let verifier_keys = |share: &Value| -> Result<(Keys, Point), ErrorTag> {
        let state = &ctx["verifier"];
        let share_p = share_from_wire(&text(&share["share"]))?;
        let w0: [u8; 32] = bytes(&state["w0"]);
        let y: [u8; 32] = bytes(&state["y"]);
        let share_v = verifier_share(&y, &w0);
        let share_capabilities: Vec<Capability> = from(&share["capabilities"]);
        let context = pairing_context(
            hello_generation,
            pairing_id,
            &hello_capabilities,
            &share_capabilities,
        );
        let prover_key = b64(&share["key"]);
        let verifier_key = keys[state["key"].as_str().expect("verifier key")].to_bytes();
        let parties = Parties {
            context: &context,
            prover_key: &prover_key,
            verifier_key: &verifier_key,
            share_p: &share_p,
            share_v: &share_v,
        };
        let found = verifier_finish(&y, &w0, &bytes(&state["registration"]), &parties)?;
        Ok((found, share_v))
    };
    let same_pairing = |v: &Value| {
        if v["pairing_id"] == pairing_id {
            Ok(())
        } else {
            Err(ErrorTag::MeaningWrongOperation)
        }
    };
    match message["type"].as_str() {
        Some("pair_share") => {
            verifier_keys(message)?;
            let share_capabilities: Vec<Capability> = from(&message["capabilities"]);
            negotiate_for(
                "seam.pairing",
                hello_generation,
                &hello_capabilities,
                &text(&message["generation"]),
                &share_capabilities,
            )?;
            same_pairing(message)
        }
        Some("pair_reply") => {
            let sent = &ctx["sent"];
            let state = &ctx["prover"];
            let share_v = share_from_wire(&text(&message["share"]))?;
            let share_p = share_from_wire(&text(&sent["share"]))?;
            let sent_capabilities: Vec<Capability> = from(&sent["capabilities"]);
            let context = pairing_context(
                hello_generation,
                pairing_id,
                &hello_capabilities,
                &sent_capabilities,
            );
            let prover_key = b64(&sent["key"]);
            let verifier_key = b64(&message["key"]);
            let parties = Parties {
                context: &context,
                prover_key: &prover_key,
                verifier_key: &verifier_key,
                share_p: &share_p,
                share_v: &share_v,
            };
            let secrets = Secrets {
                w0: bytes(&state["w0"]),
                w1: bytes(&state["w1"]),
            };
            let found = prover_finish(&bytes(&state["x"]), &secrets, &parties)?;
            check_confirmation(&found.k_confirm_v, &share_p, &text(&message["confirm"]))?;
            same_pairing(message)
        }
        Some("pair_confirm") => {
            let (found, share_v) = verifier_keys(&ctx["received"])?;
            check_confirmation(&found.k_confirm_p, &share_v, &text(&message["confirm"]))?;
            same_pairing(message)
        }
        _ => Ok(()),
    }
}

pub fn from<T: serde::de::DeserializeOwned>(value: &Value) -> T {
    serde_json::from_value(value.clone()).expect("context field")
}

/// A schema-valid message must decode into the generated type and encode
/// back to the same JSON.
fn round_trip(target: Target, value: &Value) {
    fn check<T: serde::de::DeserializeOwned + serde::Serialize>(value: &Value) {
        let typed: T = serde_json::from_value(value.clone()).expect("typed decode");
        assert_eq!(&serde_json::to_value(typed).expect("encode"), value);
    }
    match target {
        Target::Handshake => check::<Handshake>(value),
        Target::Envelope => check::<Envelope>(value),
        Target::SessionLease => check::<SessionLease>(value),
        Target::Decision => check::<Decision>(value),
        Target::Approval => check::<Approval>(value),
        Target::Descriptor => check::<Descriptor>(value),
        Target::Receipt => check::<Receipt>(value),
        Target::ProviderHandshake => check::<ProviderHandshake>(value),
        Target::HostToProvider => check::<HostToProvider>(value),
        Target::ProviderToHost => check::<ProviderToHost>(value),
        Target::DispatchAck => check::<DispatchAck>(value),
        Target::Revoke => check::<Revoke>(value),
        Target::Heartbeat => check::<Heartbeat>(value),
        Target::Pairing => check::<Pairing>(value),
        Target::LeaseRequest => check::<LeaseRequest>(value),
        Target::LeaseReply => check::<LeaseReply>(value),
        Target::SyncToHost => check::<SyncToHost>(value),
        Target::SyncToExtension => check::<SyncToExtension>(value),
        Target::SyncFrame => check::<SyncFrame>(value),
        Target::SyncReply => check::<SyncReply>(value),
        Target::Member => check::<latch_seam::types::Member>(value),
        Target::PasskeyApproval => check::<latch_seam::types::PasskeyApproval>(value),
        Target::SiteRecipe => check::<latch_seam::types::SiteRecipe>(value),
        Target::JarContents => check::<latch_seam::types::JarContents>(value),
    }
}
