//! Builders for valid messages and signed inputs, so each case states only
//! what it changes.

use ed25519_dalek::Signer;
use latch_seam::decode::b64url_encode;
use latch_seam::sign::{Transcript, sign_envelope, sign_transcript};
use latch_seam::types::{Capability, ChannelBinding, PayloadType, Scope};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::{NOW_MS, bytes32, key};

pub const ORIGIN: &str = "https://shop.example";
pub const OPERATION: &str = "op-7";
pub const EPOCH: u64 = 4;
pub const TICKET: &str = "t-4-19";
/// The capabilities every `hello` offers.
pub const HELLO_CAPABILITIES: [&str; 2] = ["seam.core", "seam.money"];

pub fn tool() -> Value {
    json!({ "name": "browser-relay", "version": "0.4.0" })
}

pub fn hello(binding: &str) -> Value {
    json!({
        "type": "hello",
        "generation": "seam/v1",
        "tool": tool(),
        "capabilities": HELLO_CAPABILITIES,
        "nonce": b64url_encode(&bytes32("nonce")),
        "binding": binding,
    })
}

/// The `hello` half of an `auth` fixture's context.
pub fn hello_context(binding: &str) -> Value {
    let value = if binding == "unix" {
        vec![]
    } else {
        bytes32("exporter").to_vec()
    };
    let mut h = hello(binding);
    h["binding_value"] = json!(b64url_encode(&value));
    h
}

pub fn lease(scopes: &[&str], session: &str) -> Value {
    json!({
        "type": "session_lease",
        "lease_id": "lease-1",
        "parent_lease_id": "lease-0",
        "agent": "claude-code",
        "identities": ["work"],
        "scopes": scopes,
        "session_key": b64url_encode(key(session).verifying_key().as_bytes()),
        "issued_at_ms": NOW_MS - 60_000,
        "expires_at_ms": NOW_MS + 3_600_000,
    })
}

/// [`lease`], which expires an hour from now, with its parent's expiry.
pub fn lease_with_parent_expiry(parent_expires_at_ms: u64) -> Value {
    let mut lease = lease(&["act"], "session");
    lease["parent_expires_at_ms"] = json!(parent_expires_at_ms);
    lease
}

/// An envelope signed by `signer` over `payload` as `payload_type`.
pub fn envelope(signer: &str, payload_type: PayloadType, payload: &[u8]) -> Value {
    let env = sign_envelope(&key(signer), payload_type, payload).expect("sign");
    serde_json::to_value(env).expect("envelope")
}

/// Everything an `auth` frame is built from; each reject changes one part.
pub struct Auth {
    pub lease: Value,
    pub lease_signer: &'static str,
    pub lease_type: PayloadType,
    pub session: &'static str,
    pub binding: &'static str,
    pub proof_nonce: [u8; 32],
    pub proof_binding_value: Vec<u8>,
    pub generation: &'static str,
    pub capabilities: Vec<&'static str>,
    pub scope: Scope,
    pub context_now_ms: u64,
}

impl Auth {
    pub fn new(binding: &'static str) -> Auth {
        let proof_binding_value = if binding == "unix" {
            vec![]
        } else {
            bytes32("exporter").to_vec()
        };
        Auth {
            lease: lease(&["act", "observe"], "session"),
            lease_signer: "provider",
            lease_type: PayloadType::SessionLease,
            session: "session",
            binding,
            proof_nonce: bytes32("nonce"),
            proof_binding_value,
            generation: "seam/v1",
            capabilities: vec!["seam.core"],
            scope: Scope::Act,
            context_now_ms: NOW_MS,
        }
    }

    pub fn payload(&self) -> Vec<u8> {
        self.lease.to_string().into_bytes()
    }

    pub fn proof(&self) -> String {
        let binding: ChannelBinding = serde_json::from_value(json!(self.binding)).expect("binding");
        let hello_capabilities: Vec<Capability> =
            serde_json::from_value(json!(HELLO_CAPABILITIES)).expect("capabilities");
        let auth_capabilities: Vec<Capability> =
            serde_json::from_value(json!(self.capabilities)).expect("capabilities");
        let transcript = Transcript {
            generation: self.generation,
            nonce: &self.proof_nonce,
            lease_sha256: Sha256::digest(self.payload()).into(),
            binding,
            binding_value: &self.proof_binding_value,
            scope: self.scope,
            hello_capabilities: &hello_capabilities,
            auth_capabilities: &auth_capabilities,
        };
        sign_transcript(&key(self.session), &transcript)
    }

    pub fn message_with(&self, lease: Value, proof: String) -> Value {
        json!({
            "type": "auth",
            "generation": self.generation,
            "tool": { "name": "claude-code-latch", "version": "0.2.0" },
            "capabilities": self.capabilities,
            "scope": self.scope,
            "lease": lease,
            "proof": proof,
        })
    }

    pub fn message(&self) -> Value {
        let lease = envelope(self.lease_signer, self.lease_type, &self.payload());
        self.message_with(lease, self.proof())
    }

    pub fn context(&self) -> Value {
        json!({
            "now_ms": self.context_now_ms,
            "keys": ["provider"],
            "hello": hello_context(self.binding),
        })
    }
}

/// A lease envelope signed over the bare payload, with no context string,
/// as a signature made for another purpose would be.
pub fn envelope_without_context(signer: &str, payload_type: &str, payload: &[u8]) -> Value {
    let k = key(signer);
    let sig = k.sign(payload).to_bytes();
    json!({
        "payload_type": payload_type,
        "kid": latch_seam::sign::key_id(&k.verifying_key()),
        "payload": b64url_encode(payload),
        "sig": b64url_encode(&sig),
    })
}

pub fn evidence(amount: &str) -> Value {
    json!({
        "adapter": "stripe-checkout",
        "amount": amount,
        "currency": "USD",
        "destination": "Example Shop LLC",
        "account": "card ending 4242",
    })
}

pub fn decision(verdict: Value) -> Value {
    json!({
        "type": "decision",
        "decision_id": "dec-1",
        "operation_id": OPERATION,
        "origin": ORIGIN,
        "class": "pay",
        "epoch": EPOCH,
        "ticket": TICKET,
        "verdict": verdict,
        "issued_at_ms": NOW_MS - 1_000,
        "expires_at_ms": NOW_MS + 30_000,
    })
}

pub fn approval() -> Value {
    json!({
        "type": "approval",
        "approval_id": "apr-1",
        "request_id": "req-1",
        "decision_id": "dec-1",
        "operation_id": OPERATION,
        "origin": ORIGIN,
        "epoch": EPOCH,
        "ticket": TICKET,
        "outcome": "approved",
        "evidence": evidence("4999"),
        "issued_at_ms": NOW_MS - 1_000,
        "expires_at_ms": NOW_MS + 30_000,
    })
}

/// The operation the relay host holds in envelope fixtures.
pub fn held() -> Value {
    json!({
        "operation_id": OPERATION,
        "origin": ORIGIN,
        "class": "pay",
        "epoch": EPOCH,
        "ticket": TICKET,
        "request_id": "req-1",
        "decision_id": "dec-1",
        "evidence": evidence("4999"),
    })
}

pub fn envelope_context(payload_type: &str, held: Value, consumed: &[&str]) -> Value {
    json!({
        "now_ms": NOW_MS,
        "keys": ["provider"],
        "payload_type": payload_type,
        "held": held,
        "consumed": consumed,
    })
}

pub fn signed(signer: &str, payload_type: PayloadType, payload: &Value) -> Value {
    envelope(signer, payload_type, payload.to_string().as_bytes())
}

pub fn action() -> Value {
    json!({
        "type": "action",
        "operation_id": OPERATION,
        "identity": "work",
        "lease_id": "lease-1",
        "op": "click",
        "class": "pay",
        "origin": ORIGIN,
        "url": "https://shop.example/checkout/pay",
        "target": { "role": "button", "name": "Place order" },
        "field_names": ["card-number", "email"],
        "epoch": EPOCH,
        "ticket": TICKET,
        "evidence": evidence("4999"),
        "at_ms": NOW_MS,
    })
}

pub fn receipt(outcome: Value) -> Value {
    json!({
        "operation_id": OPERATION,
        "epoch": EPOCH,
        "seq": 12,
        "outcome": outcome,
        "approval_id": "apr-1",
        "at_ms": NOW_MS + 2_000,
    })
}

/// The page-initiated operation the relay host holds: attributed to the agent
/// that drove last, with the ticket its descriptor carried.
pub fn page_held() -> Value {
    json!({
        "operation_id": "op-8",
        "origin": "https://api.shop.example",
        "class": "submit",
        "epoch": EPOCH,
        "driver_since": EPOCH,
        "ticket": TICKET,
        "request_id": "req-2",
        "decision_id": "dec-2",
    })
}

/// [`page_held`] one epoch later. The driver has been the same since `since`.
pub fn page_held_later(since: u64) -> Value {
    let mut held = page_held();
    held["epoch"] = json!(EPOCH + 1);
    held["driver_since"] = json!(since);
    held
}

/// A gate decision for the page-initiated operation.
pub fn page_decision() -> Value {
    let mut d = decision(json!({ "type": "gate", "request_id": "req-2", "kind": "ask" }));
    d["decision_id"] = json!("dec-2");
    d["operation_id"] = json!("op-8");
    d["origin"] = json!("https://api.shop.example");
    d["class"] = json!("submit");
    d
}

/// The person's approval of the page-initiated operation; no adapter read it.
pub fn page_approval() -> Value {
    let mut a = approval();
    a["approval_id"] = json!("apr-2");
    a["request_id"] = json!("req-2");
    a["decision_id"] = json!("dec-2");
    a["operation_id"] = json!("op-8");
    a["origin"] = json!("https://api.shop.example");
    if let Some(m) = a.as_object_mut() {
        m.remove("evidence");
    }
    a
}

/// A page-initiated request descriptor.
pub fn page() -> Value {
    json!({
        "type": "page", "operation_id": "op-8", "identity": "work", "lease_id": "lease-1", "op": "request", "class": "submit",
        "origin": "https://api.shop.example", "url": "https://api.shop.example/v1/cart",
        "method": "POST", "initiator": ORIGIN, "epoch": EPOCH, "ticket": TICKET, "at_ms": NOW_MS,
    })
}
