//! Rejected fixtures: one per way a message can fail, each with its stage,
//! error tag and the receiver's state afterwards.

use latch_seam::decode::b64url_encode;
use latch_seam::types::{ErrorTag as E, PayloadType, Scope};
use latch_seam::validate::Target::{self, Approval, Descriptor, Envelope, Handshake, Receipt};
use serde_json::{Value, json};

use super::build::{self, Auth};
use super::{CLOSED, Case, Input, MESSAGE_REFUSED, NOW_MS, OPERATION_REFUSED, bytes32};

/// A message checked on its own: a handshake reject closes the connection,
/// a pairing reject aborts the pairing, anything else is refused alone.
pub fn alone(message: Target) -> &'static str {
    match message {
        Handshake | Target::ProviderHandshake => CLOSED,
        Target::Pairing => super::PAIRING_ABORTED,
        _ => MESSAGE_REFUSED,
    }
}

fn text(
    name: &'static str,
    message: Target,
    tag: E,
    description: &'static str,
    input: &str,
) -> Case {
    Case {
        name,
        message,
        description,
        input: Input::Text(input.into()),
        context: None,
        reject: Some((tag, alone(message))),
    }
}

pub fn value(
    name: &'static str,
    message: Target,
    tag: E,
    description: &'static str,
    v: Value,
) -> Case {
    Case {
        name,
        message,
        description,
        input: Input::json(&v),
        context: None,
        reject: Some((tag, alone(message))),
    }
}

pub fn auth(name: &'static str, tag: E, description: &'static str, a: &Auth) -> Case {
    auth_msg(name, tag, description, a, a.message())
}

pub fn auth_msg(name: &'static str, tag: E, description: &'static str, a: &Auth, m: Value) -> Case {
    Case {
        name,
        message: Handshake,
        description,
        input: Input::json(&m),
        context: Some(a.context()),
        reject: Some((tag, CLOSED)),
    }
}

pub fn env(name: &'static str, tag: E, description: &'static str, m: Value, ctx: Value) -> Case {
    Case {
        name,
        message: Envelope,
        description,
        input: Input::json(&m),
        context: Some(ctx),
        reject: Some((tag, OPERATION_REFUSED)),
    }
}

pub fn with(mut v: Value, path: &[&str], x: Value) -> Value {
    let mut at = &mut v;
    for (i, key) in path.iter().enumerate() {
        if i + 1 == path.len() {
            at[*key] = x;
            break;
        }
        at = &mut at[*key];
    }
    v
}

pub fn without(mut v: Value, key: &str) -> Value {
    if let Some(m) = v.as_object_mut() {
        m.remove(key);
    }
    v
}

pub fn cases() -> Vec<Case> {
    let mut out = parse_cases();
    out.extend(schema_cases());
    out.extend(handshake_cases());
    out.extend(envelope_cases());
    out
}

fn parse_cases() -> Vec<Case> {
    let hello = build::hello("unix").to_string();
    let receipt = build::receipt(json!({ "type": "done" })).to_string();
    let seq = |n: &str| receipt.replace("\"seq\":12", &format!("\"seq\":{n}"));
    let mut bom = vec![0xEF, 0xBB, 0xBF];
    bom.extend_from_slice(hello.as_bytes());
    let mut bad_utf8 = hello.clone().into_bytes();
    bad_utf8.splice(10..10, [0xC3, 0x28]);
    let deep = format!("{}{}", "[".repeat(33), "]".repeat(33));
    vec![
        text(
            "parse-truncated",
            Handshake,
            E::ParseMalformed,
            "Input ends inside an object.",
            &hello[..hello.len() - 1],
        ),
        text(
            "parse-trailing-data",
            Handshake,
            E::ParseMalformed,
            "Two values in one frame.",
            &format!("{hello} {{}}"),
        ),
        Case {
            name: "parse-byte-order-mark",
            message: Handshake,
            description: "A UTF-8 byte order mark before the value.",
            input: Input::Bytes(bom),
            context: None,
            reject: Some((E::ParseMalformed, CLOSED)),
        },
        Case {
            name: "parse-invalid-utf8",
            message: Handshake,
            description: "Bytes that are not UTF-8.",
            input: Input::Bytes(bad_utf8),
            context: None,
            reject: Some((E::ParseMalformed, CLOSED)),
        },
        text(
            "parse-lone-surrogate",
            Descriptor,
            E::ParseMalformed,
            "A \\u escape for half a surrogate pair, which some parsers keep and others replace.",
            &build::action()
                .to_string()
                .replace("Place order", "Place \\ud800order"),
        ),
        text(
            "parse-control-character",
            Descriptor,
            E::ParseMalformed,
            "An unescaped tab inside a string.",
            &build::action()
                .to_string()
                .replace("Place order", "Place\torder"),
        ),
        text(
            "parse-duplicate-key",
            Handshake,
            E::ParseDuplicateKey,
            "The binding appears twice; parsers disagree on which one wins.",
            &hello.replace(
                "\"binding\":\"unix\"",
                "\"binding\":\"unix\",\"binding\":\"tls-exporter\"",
            ),
        ),
        text(
            "parse-number-fraction",
            Receipt,
            E::ParseBadNumber,
            "12.0 is not an integer on the wire.",
            &seq("12.0"),
        ),
        text(
            "parse-number-exponent",
            Receipt,
            E::ParseBadNumber,
            "Exponents are refused.",
            &seq("1e2"),
        ),
        text(
            "parse-number-negative-zero",
            Receipt,
            E::ParseBadNumber,
            "-0 is refused.",
            &seq("-0"),
        ),
        text(
            "parse-number-above-2-53",
            Receipt,
            E::ParseBadNumber,
            "2^53 loses precision in JavaScript.",
            &seq("9007199254740992"),
        ),
        text(
            "parse-number-leading-zero",
            Receipt,
            E::ParseMalformed,
            "Leading zeros are not JSON.",
            &seq("012"),
        ),
        text(
            "parse-too-deep",
            Descriptor,
            E::ParseTooDeep,
            "33 levels of nesting.",
            &deep,
        ),
        Case {
            name: "parse-too-large",
            message: Handshake,
            description: "One byte over 1 MiB.",
            input: Input::Oversize(1024 * 1024 + 1),
            context: None,
            reject: Some((E::ParseTooLarge, CLOSED)),
        },
    ]
}

fn schema_cases() -> Vec<Case> {
    let hello = build::hello("unix");
    let action = build::action();
    let decision = build::decision(json!({ "type": "allow" }));
    let receipt = build::receipt(json!({ "type": "done" }));
    let mut padded = b64url_encode(&bytes32("nonce"));
    padded.push('=');
    let mut noncanonical = b64url_encode(&bytes32("nonce"));
    noncanonical.pop();
    noncanonical.push('B');
    let many: Vec<String> = (0..65).map(|i| format!("field-{i}")).collect();
    vec![
        value(
            "schema-unknown-field",
            Handshake,
            E::SchemaInvalid,
            "Objects are closed.",
            with(hello.clone(), &["extra"], json!(1)),
        ),
        value(
            "schema-missing-field",
            Handshake,
            E::SchemaInvalid,
            "The nonce is required.",
            without(hello.clone(), "nonce"),
        ),
        value(
            "schema-null-optional",
            Target::Decision,
            E::SchemaInvalid,
            "Optional means absent; null is never valid.",
            with(decision.clone(), &["ticket"], Value::Null),
        ),
        value(
            "schema-unknown-type",
            Handshake,
            E::SchemaInvalid,
            "An unknown handshake variant before negotiation closes the connection.",
            json!({ "type": "ping" }),
        ),
        value(
            "schema-unknown-error-tag",
            Handshake,
            E::SchemaInvalid,
            "The error tag set is closed.",
            json!({ "type": "error", "tag": "auth.revoked" }),
        ),
        value(
            "schema-secret-field-value",
            Descriptor,
            E::SchemaInvalid,
            "A descriptor may name fields, never carry their values.",
            with(action.clone(), &["value"], json!("hunter2")),
        ),
        value(
            "schema-secret-field-password",
            Descriptor,
            E::SchemaInvalid,
            "No field can carry a password.",
            with(action.clone(), &["target", "password"], json!("hunter2")),
        ),
        value(
            "schema-string-too-long-non-bmp",
            Descriptor,
            E::SchemaInvalid,
            "257 characters outside the BMP is over the 256 limit.",
            with(
                action.clone(),
                &["target", "name"],
                json!("\u{1F600}".repeat(257)),
            ),
        ),
        value(
            "schema-array-too-long",
            Descriptor,
            E::SchemaInvalid,
            "65 field names is over the 64 limit.",
            with(action.clone(), &["field_names"], json!(many)),
        ),
        value(
            "schema-duplicate-items",
            Handshake,
            E::SchemaInvalid,
            "Capabilities are a set.",
            with(
                hello.clone(),
                &["capabilities"],
                json!(["seam.core", "seam.core"]),
            ),
        ),
        value(
            "schema-negative-integer",
            Receipt,
            E::SchemaInvalid,
            "Integers are unsigned.",
            with(receipt.clone(), &["epoch"], json!(-1)),
        ),
        value(
            "schema-integer-as-string",
            Receipt,
            E::SchemaInvalid,
            "An epoch is a number, not a string.",
            with(receipt.clone(), &["epoch"], json!("4")),
        ),
        value(
            "schema-money-as-number",
            Descriptor,
            E::SchemaInvalid,
            "Money is a decimal string.",
            with(action.clone(), &["evidence", "amount"], json!(4999)),
        ),
        value(
            "schema-money-leading-zero",
            Descriptor,
            E::SchemaInvalid,
            "Money has one spelling.",
            with(action.clone(), &["evidence", "amount"], json!("04999")),
        ),
        value(
            "schema-money-too-long",
            Descriptor,
            E::SchemaInvalid,
            "Twenty digits is over the limit.",
            with(
                action.clone(),
                &["evidence", "amount"],
                json!("10000000000000000000"),
            ),
        ),
        value(
            "schema-base64-padding",
            Handshake,
            E::SchemaInvalid,
            "base64url is unpadded.",
            with(hello.clone(), &["nonce"], json!(padded)),
        ),
        value(
            "schema-base64-noncanonical",
            Handshake,
            E::SchemaInvalid,
            "Unused trailing bits must be zero, so each value has one spelling.",
            with(hello.clone(), &["nonce"], json!(noncanonical)),
        ),
        value(
            "schema-origin-with-path",
            Descriptor,
            E::SchemaInvalid,
            "An origin has no path.",
            with(action.clone(), &["origin"], json!("https://shop.example/")),
        ),
        value(
            "schema-variant-field-mix",
            Descriptor,
            E::SchemaInvalid,
            "An observe descriptor carries no ticket.",
            json!({
                "type": "observe", "identity": "work", "lease_id": "lease-1", "op": "status", "connection_id": "conn-3", "ticket": build::TICKET, "at_ms": NOW_MS,
            }),
        ),
        value(
            "schema-refused-without-reason",
            Receipt,
            E::SchemaInvalid,
            "A refusal names its reason.",
            with(receipt.clone(), &["outcome"], json!({ "type": "refused" })),
        ),
        value(
            "schema-allow-with-extra",
            Target::Decision,
            E::SchemaInvalid,
            "Unit variants are closed too.",
            with(
                decision,
                &["verdict"],
                json!({ "type": "allow", "kind": "ask" }),
            ),
        ),
        value(
            "schema-approval-without-ticket",
            Approval,
            E::SchemaInvalid,
            "An approval always binds the ticket.",
            without(build::approval(), "ticket"),
        ),
    ]
}

fn handshake_cases() -> Vec<Case> {
    let base = Auth::new("unix");
    let mut other_provider = Auth::new("unix");
    other_provider.lease_signer = "other-provider";
    let mut wrong_type = Auth::new("unix");
    wrong_type.lease_type = PayloadType::Decision;
    let mut early = Auth::new("unix");
    early.context_now_ms = NOW_MS - 120_000;
    let mut late = Auth::new("unix");
    late.context_now_ms = NOW_MS + 3_600_000;
    let mut nonce = Auth::new("unix");
    nonce.proof_nonce = bytes32("another nonce");
    let mut binding = Auth::new("tls-exporter");
    binding.proof_binding_value = bytes32("another exporter").to_vec();
    let mut session = Auth::new("unix");
    session.session = "other-session";
    let mut scope = Auth::new("unix");
    scope.lease = build::lease(&["observe"], "session");
    scope.scope = Scope::Act;
    let mut skew = Auth::new("unix");
    skew.generation = "seam/v2";
    let mut caps = Auth::new("unix");
    caps.capabilities = vec!["seam.sync"];

    let lease_env = |b: &Auth| build::envelope(b.lease_signer, b.lease_type, &b.payload());
    let mut flipped = lease_env(&base);
    flipped["sig"] = json!(flip_first(flipped["sig"].as_str().unwrap_or_default()));
    let mut tampered = lease_env(&base);
    let mut other_payload = base.lease.clone();
    other_payload["identities"] = json!(["work", "personal"]);
    tampered["payload"] = json!(b64url_encode(other_payload.to_string().as_bytes()));
    let mut widened = Auth::new("unix");
    widened.lease = other_payload;
    let mut relabelled = build::envelope("provider", PayloadType::Decision, &base.payload());
    relabelled["payload_type"] = json!("session_lease");
    let bare = build::envelope_without_context("provider", "session_lease", &base.payload());
    vec![
        auth(
            "auth-lease-unknown-key",
            E::AuthUnknownKey,
            "The lease is signed by a provider the relay host does not trust.",
            &other_provider,
        ),
        auth_msg(
            "auth-lease-bad-signature",
            E::AuthBadSignature,
            "One bit of the lease signature flipped.",
            &base,
            base.message_with(flipped, base.proof()),
        ),
        auth_msg(
            "auth-lease-payload-changed",
            E::AuthBadSignature,
            "The lease payload widened after the provider signed it; the session key's proof covers the widened lease, so only the provider signature fails.",
            &base,
            base.message_with(tampered, widened.proof()),
        ),
        auth_msg(
            "auth-proof-other-lease",
            E::AuthBadSignature,
            "The provider's lease is intact, but the proof was made over another lease.",
            &base,
            base.message_with(lease_env(&base), widened.proof()),
        ),
        auth_msg(
            "auth-lease-payload-type-relabelled",
            E::AuthBadSignature,
            "A decision signature relabelled as a session lease: the type is part of the signed bytes.",
            &base,
            base.message_with(relabelled, base.proof()),
        ),
        auth_msg(
            "auth-lease-signed-without-context",
            E::AuthBadSignature,
            "A signature over the bare payload, as another protocol would make it, does not verify as an envelope.",
            &base,
            base.message_with(bare, base.proof()),
        ),
        auth(
            "auth-lease-wrong-payload-type",
            E::AuthWrongPayloadType,
            "A valid decision envelope offered as a lease.",
            &wrong_type,
        ),
        auth(
            "auth-lease-not-yet-valid",
            E::AuthNotYetValid,
            "The relay host's clock is before the lease's start.",
            &early,
        ),
        auth(
            "auth-lease-expired",
            E::AuthExpired,
            "The lease expired.",
            &late,
        ),
        auth(
            "auth-proof-other-nonce",
            E::AuthBadSignature,
            "A proof made for another connection's nonce.",
            &nonce,
        ),
        auth(
            "auth-proof-other-binding",
            E::AuthBadSignature,
            "A proof bound to another TLS connection.",
            &binding,
        ),
        auth(
            "auth-proof-other-session-key",
            E::AuthBadSignature,
            "A proof by a key the lease does not name.",
            &session,
        ),
        auth(
            "auth-scope-not-granted",
            E::AuthScope,
            "The client asks to act on an observe-only lease.",
            &scope,
        ),
        auth(
            "meaning-version-skew",
            E::MeaningVersionMismatch,
            "A client speaking seam/v2 fails closed; there is no fallback.",
            &skew,
        ),
        auth(
            "meaning-no-common-capability",
            E::MeaningNoCommonCapability,
            "No capability in common.",
            &caps,
        ),
    ]
}

fn envelope_cases() -> Vec<Case> {
    let gate = json!({ "type": "gate", "request_id": "req-1", "kind": "ask" });
    let decision = build::decision(gate);
    let approval = build::approval();
    let held = build::held();
    let dctx = || build::envelope_context("decision", build::held(), &[]);
    let actx = || build::envelope_context("approval", build::held(), &[]);
    let sd = |d: &Value| build::signed("provider", PayloadType::Decision, d);
    let sa = |a: &Value| build::signed("provider", PayloadType::Approval, a);
    let mut flipped = sd(&decision);
    flipped["sig"] = json!(flip_first(flipped["sig"].as_str().unwrap_or_default()));
    let dup = decision
        .to_string()
        .replace("\"epoch\":4", "\"epoch\":4,\"epoch\":5");
    let extra = with(decision.clone(), &["note"], json!("x"));
    vec![
        env(
            "envelope-unknown-key",
            E::AuthUnknownKey,
            "A decision from an untrusted key.",
            build::signed("other-provider", PayloadType::Decision, &decision),
            dctx(),
        ),
        env(
            "envelope-bad-signature",
            E::AuthBadSignature,
            "One bit of the signature flipped.",
            flipped,
            dctx(),
        ),
        env(
            "envelope-wrong-payload-type",
            E::AuthWrongPayloadType,
            "An approval where a decision is expected.",
            sa(&approval),
            dctx(),
        ),
        env(
            "envelope-payload-duplicate-key",
            E::ParseDuplicateKey,
            "A signed payload is still parsed strictly.",
            build::envelope("provider", PayloadType::Decision, dup.as_bytes()),
            dctx(),
        ),
        env(
            "envelope-payload-unknown-field",
            E::SchemaInvalid,
            "A signed payload is still schema-checked.",
            sd(&extra),
            dctx(),
        ),
        env(
            "envelope-decision-expired",
            E::MeaningExpired,
            "The decision expired before the relay host used it.",
            sd(&with(decision.clone(), &["expires_at_ms"], json!(NOW_MS))),
            dctx(),
        ),
        env(
            "envelope-decision-wrong-operation",
            E::MeaningWrongOperation,
            "A decision for another operation.",
            sd(&with(decision.clone(), &["operation_id"], json!("op-8"))),
            dctx(),
        ),
        env(
            "envelope-decision-wrong-origin",
            E::MeaningWrongOperation,
            "A decision for another origin.",
            sd(&with(
                decision.clone(),
                &["origin"],
                json!("https://evil.example"),
            )),
            dctx(),
        ),
        env(
            "envelope-decision-wrong-class",
            E::MeaningWrongOperation,
            "A decision for a lower consequence class.",
            sd(&with(decision.clone(), &["class"], json!("read"))),
            dctx(),
        ),
        env(
            "envelope-decision-stale-epoch",
            E::MeaningStaleEpoch,
            "The epoch changed since the decision.",
            sd(&decision),
            build::envelope_context("decision", with(held.clone(), &["epoch"], json!(5)), &[]),
        ),
        env(
            "envelope-decision-stale-ticket",
            E::MeaningStaleTicket,
            "The driver's ticket moved on.",
            sd(&with(decision.clone(), &["ticket"], json!("t-4-18"))),
            dctx(),
        ),
        env(
            "envelope-decision-replay",
            E::MeaningReplay,
            "A decision used once already.",
            sd(&decision),
            build::envelope_context("decision", held.clone(), &["dec-1"]),
        ),
        env(
            "envelope-approval-evidence-changed",
            E::MeaningWrongOperation,
            "The amount changed after approval.",
            sa(&approval),
            build::envelope_context(
                "approval",
                with(held.clone(), &["evidence", "amount"], json!("5999")),
                &[],
            ),
        ),
        env(
            "envelope-approval-wrong-request",
            E::MeaningWrongOperation,
            "An approval for another gate.",
            sa(&with(approval.clone(), &["request_id"], json!("req-2"))),
            actx(),
        ),
        env(
            "envelope-approval-stale-ticket",
            E::MeaningStaleTicket,
            "The ticket changed since approval.",
            sa(&with(approval.clone(), &["ticket"], json!("t-4-18"))),
            actx(),
        ),
        env(
            "envelope-approval-replay",
            E::MeaningReplay,
            "An approval is single-use.",
            sa(&approval),
            build::envelope_context("approval", held, &["apr-1"]),
        ),
    ]
}

/// Flips the lowest bit of the first character's 6-bit value.
pub fn flip_first(b64: &str) -> String {
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut bytes = b64.as_bytes().to_vec();
    if let Some(i) = ALPHABET.iter().position(|c| Some(c) == bytes.first()) {
        bytes[0] = ALPHABET[i ^ 1];
    }
    String::from_utf8(bytes).unwrap_or_default()
}
