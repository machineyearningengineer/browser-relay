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
pub mod build;
pub mod ed25519;
pub mod reject;
pub mod reject_more;

use std::collections::BTreeMap;

use ed25519_dalek::{SigningKey, VerifyingKey};
use latch_seam::decode::{b64url_decode, b64url_encode, decode_value};
use latch_seam::meaning::{Clock, Held, check_approval, check_decision, negotiate};
use latch_seam::sign::{AuthContext, key_id, open_as, verify_auth};
use latch_seam::types::{
    AdapterEvidence, Approval, Capability, ChannelBinding, Decision, Descriptor, Envelope,
    ErrorTag, Handshake, PayloadType, Receipt, SessionLease,
};
use latch_seam::validate::Target;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

/// Every key label fixtures use. Seeds are derived, never stored.
pub const KEY_LABELS: [&str; 4] = ["provider", "other-provider", "session", "other-session"];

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
/// situation rather than the builder's label: a handshake reject closes the
/// connection; a reject for an operation the receiver holds refuses that
/// operation; anything else refuses the message alone.
pub fn disposition(fixture: &Value) -> &'static str {
    if fixture["message"] == "Handshake" {
        CLOSED
    } else if fixture["context"].get("held").is_some() {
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
    let trusted: Vec<VerifyingKey> = ctx["keys"]
        .as_array()
        .expect("context.keys")
        .iter()
        .map(|label| keys[label.as_str().expect("key label")])
        .collect();
    let now_ms = ctx["now_ms"].as_u64().expect("context.now_ms");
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
            let nonce = b64url_decode(hello["nonce"].as_str().expect("nonce")).expect("nonce");
            let binding_value = b64url_decode(hello["binding_value"].as_str().expect("binding"))
                .expect("binding_value");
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
        Target::Envelope => {
            let envelope: Envelope = from(&value);
            let want: PayloadType = from(&ctx["payload_type"]);
            let held_json = &ctx["held"];
            let evidence: Option<AdapterEvidence> = held_json.get("evidence").map(from);
            let held = Held {
                operation_id: held_json["operation_id"].as_str().expect("operation_id"),
                origin: held_json["origin"].as_str().expect("origin"),
                class: from(&held_json["class"]),
                epoch: held_json["epoch"].as_u64().expect("epoch"),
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
            match want {
                PayloadType::Decision => {
                    let d: Decision = open_as(&envelope, &trusted, want, Target::Decision)?;
                    check_decision(&d, &held, &clock)?;
                }
                PayloadType::Approval => {
                    let a: Approval = open_as(&envelope, &trusted, want, Target::Approval)?;
                    check_approval(&a, &held, &clock)?;
                }
                PayloadType::SessionLease => {
                    open_as::<SessionLease>(&envelope, &trusted, want, Target::SessionLease)?;
                }
            }
        }
        _ => {}
    }
    Ok(())
}

fn from<T: serde::de::DeserializeOwned>(value: &Value) -> T {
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
    }
}
