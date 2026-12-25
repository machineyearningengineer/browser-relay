//! Fixtures for the agent-passkey request and approval (seam.passkey), and
//! their runner.

use ed25519_dalek::VerifyingKey;
use latch_seam::decode::b64url_encode;
use latch_seam::meaning::Clock;
use latch_seam::passkey::{HeldCeremony, check_passkey_approval};
use latch_seam::sign::open_as;
use latch_seam::types::{Envelope, ErrorTag as E, PasskeyApproval, PasskeyCeremony, PayloadType};
use latch_seam::validate::Target::{self, HostToProvider, ProviderToHost};
use serde_json::{Value, json};

use super::build::{EPOCH, envelope};
use super::{Case, Input, MESSAGE_REFUSED, NOW_MS, OPERATION_REFUSED, bytes32, from};

fn ceremony() -> Value {
    json!({
        "operation_id": "op-pk-1",
        "identity": "work",
        "lease_id": "lease-1",
        "epoch": EPOCH,
        "browser_run": "run-3",
        "browser_request": 12,
        "challenge": b64url_encode(&bytes32("passkey challenge")),
        "rp_id": "shop.example",
        "origin": "https://login.shop.example",
        "account": "agent@shop.example",
        "credential": "pk-1",
        "verification_required": true,
    })
}

fn approval() -> Value {
    json!({
        "type": "passkey_approval",
        "approval_id": "apr-pk-1",
        "agent": "claude-code",
        "ceremony": ceremony(),
        "outcome": "approved",
        "user_verified": true,
        "issued_at_ms": NOW_MS - 1_000,
        "expires_at_ms": NOW_MS + 60_000,
    })
}

/// What the relay host holds: this ceremony is open in the browser, and an
/// earlier approval is used.
fn context() -> Value {
    json!({
        "keys": ["provider"],
        "now_ms": NOW_MS,
        "consumed": ["apr-pk-0"],
        "held": { "agent": "claude-code", "ceremony": ceremony() },
    })
}

fn with(mut value: Value, change: impl FnOnce(&mut Value)) -> Value {
    change(&mut value);
    value
}

fn frame(signer: &str, payload_type: PayloadType, payload: &Value) -> Value {
    let signed = envelope(signer, payload_type, payload.to_string().as_bytes());
    json!({ "type": "passkey_approval", "approval": signed })
}

fn case(
    name: &'static str,
    message: Target,
    description: &'static str,
    input: Value,
    context: Option<Value>,
    reject: Option<E>,
) -> Case {
    let state = if context.is_some() {
        OPERATION_REFUSED
    } else {
        MESSAGE_REFUSED
    };
    Case {
        name,
        message,
        description,
        input: Input::json(&input),
        context,
        reject: reject.map(|tag| (tag, state)),
    }
}

/// An approval frame, properly signed, that the host opens in `context`.
fn answer(
    name: &'static str,
    description: &'static str,
    payload: Value,
    context: Value,
    reject: Option<E>,
) -> Case {
    let input = frame("provider", PayloadType::PasskeyApproval, &payload);
    case(
        name,
        ProviderToHost,
        description,
        input,
        Some(context),
        reject,
    )
}

/// The approval's ceremony differs from the one the host holds in `field`.
fn other(name: &'static str, description: &'static str, field: &str, value: Value) -> Case {
    let held = with(context(), |c| c["held"]["ceremony"][field] = value);
    answer(
        name,
        description,
        approval(),
        held,
        Some(E::MeaningWrongOperation),
    )
}

fn request(ceremony: Value) -> Value {
    json!({ "type": "passkey_request", "ceremony": ceremony })
}

/// A request whose ceremony the schema stage must accept or refuse.
fn asked(
    name: &'static str,
    description: &'static str,
    change: impl FnOnce(&mut Value),
    reject: Option<E>,
) -> Case {
    let input = request(with(ceremony(), change));
    case(name, HostToProvider, description, input, None, reject)
}

pub fn cases() -> Vec<Case> {
    let mut cases = accept();
    cases.extend(bindings());
    cases.extend(rejects());
    cases
}

fn accept() -> Vec<Case> {
    vec![
        asked(
            "passkey-request",
            "A page asks to sign in with an agent passkey.",
            |_| {},
            None,
        ),
        asked(
            "passkey-request-localhost",
            "A site on this machine may use http.",
            |c| {
                c["rp_id"] = json!("localhost");
                c["origin"] = json!("http://localhost:8443");
            },
            None,
        ),
        answer(
            "passkey-approval",
            "The person approves the ceremony the browser holds open: the host may sign once.",
            approval(),
            context(),
            None,
        ),
        answer(
            "passkey-approval-last-tick",
            "One millisecond before it expires.",
            approval(),
            with(context(), |c| c["now_ms"] = json!(NOW_MS + 59_999)),
            None,
        ),
        answer(
            "passkey-approval-not-verified",
            "Approved without a check of who the person is, and the site does not require one: the assertion must not say user verified.",
            with(approval(), |a| {
                a["user_verified"] = json!(false);
                a["ceremony"]["verification_required"] = json!(false);
            }),
            with(context(), |c| {
                c["held"]["ceremony"]["verification_required"] = json!(false);
            }),
            None,
        ),
        answer(
            "passkey-approval-denied",
            "The person said no: the host refuses the page's request.",
            with(approval(), |a| {
                a["outcome"] = json!("denied");
                a["user_verified"] = json!(false);
            }),
            context(),
            None,
        ),
    ]
}

/// One reject for each thing an approval binds.
fn bindings() -> Vec<Case> {
    vec![
        other(
            "passkey-approval-other-challenge",
            "The open request has another challenge.",
            "challenge",
            json!(b64url_encode(&bytes32("another passkey challenge"))),
        ),
        other(
            "passkey-approval-other-request",
            "Another request with the same challenge.",
            "browser_request",
            json!(13),
        ),
        other(
            "passkey-approval-other-run",
            "The browser restarted and reused the request ID.",
            "browser_run",
            json!("run-4"),
        ),
        other(
            "passkey-approval-other-rp",
            "The open request is for another RP ID.",
            "rp_id",
            json!("login.shop.example"),
        ),
        other(
            "passkey-approval-other-origin",
            "The open request comes from another origin under the same RP ID.",
            "origin",
            json!("https://blog.shop.example"),
        ),
        other(
            "passkey-approval-other-account",
            "The open request is for another account at the site.",
            "account",
            json!("owner@shop.example"),
        ),
        other(
            "passkey-approval-other-credential",
            "The host would sign with another passkey.",
            "credential",
            json!("pk-2"),
        ),
        other(
            "passkey-approval-other-identity",
            "The open request is in another Identity's browser.",
            "identity",
            json!("personal"),
        ),
        other(
            "passkey-approval-other-lease",
            "The same agent drives under another lease.",
            "lease_id",
            json!("lease-2"),
        ),
        other(
            "passkey-approval-other-operation",
            "The approval is for another operation.",
            "operation_id",
            json!("op-pk-2"),
        ),
        answer(
            "passkey-approval-other-agent",
            "The lease belongs to another agent.",
            approval(),
            with(context(), |c| c["held"]["agent"] = json!("codex")),
            Some(E::MeaningWrongOperation),
        ),
        other(
            "passkey-approval-other-verification",
            "The person was shown a request that requires verification; the open one does not.",
            "verification_required",
            json!(false),
        ),
        answer(
            "passkey-approval-verification-missing",
            "The site requires verification and the person's check gave none: refused before the approval is used.",
            with(approval(), |a| a["user_verified"] = json!(false)),
            context(),
            Some(E::MeaningWrongOperation),
        ),
        answer(
            "passkey-approval-stale-epoch",
            "A person took over, or the lease was revoked, after the approval.",
            approval(),
            with(context(), |c| {
                c["held"]["ceremony"]["epoch"] = json!(EPOCH + 1);
            }),
            Some(E::MeaningStaleEpoch),
        ),
    ]
}

fn rejects() -> Vec<Case> {
    let used = || {
        with(context(), |c| {
            c["consumed"] = json!(["apr-pk-0", "apr-pk-1"])
        })
    };
    let signed_as = |name, description, signer, payload_type, tag| {
        let input = frame(signer, payload_type, &approval());
        case(
            name,
            ProviderToHost,
            description,
            input,
            Some(context()),
            Some(tag),
        )
    };
    let malformed = |name, description, payload: Value| {
        answer(
            name,
            description,
            payload,
            context(),
            Some(E::SchemaInvalid),
        )
    };
    vec![
        answer(
            "passkey-approval-replay",
            "The approval was marked used, whether or not the signature went out.",
            approval(),
            used(),
            Some(E::MeaningReplay),
        ),
        answer(
            "passkey-approval-expired",
            "At the instant it expires.",
            approval(),
            with(context(), |c| c["now_ms"] = json!(NOW_MS + 60_000)),
            Some(E::MeaningExpired),
        ),
        answer(
            "precedence-passkey-expired-before-operation",
            "Expired and for another request: expiry answers first.",
            approval(),
            with(context(), |c| {
                c["now_ms"] = json!(NOW_MS + 60_000);
                c["held"]["ceremony"]["browser_request"] = json!(13);
            }),
            Some(E::MeaningExpired),
        ),
        answer(
            "precedence-passkey-operation-before-epoch",
            "Another request in another epoch: the operation answers first.",
            approval(),
            with(context(), |c| {
                c["held"]["ceremony"]["browser_request"] = json!(13);
                c["held"]["ceremony"]["epoch"] = json!(EPOCH + 1);
            }),
            Some(E::MeaningWrongOperation),
        ),
        answer(
            "precedence-passkey-epoch-before-replay",
            "Used, and from an earlier epoch: the epoch answers first.",
            approval(),
            with(used(), |c| {
                c["held"]["ceremony"]["epoch"] = json!(EPOCH + 1);
            }),
            Some(E::MeaningStaleEpoch),
        ),
        signed_as(
            "passkey-approval-unknown-key",
            "Signed by a key that is not the provider's.",
            "other-provider",
            PayloadType::PasskeyApproval,
            E::AuthUnknownKey,
        ),
        signed_as(
            "passkey-approval-wrong-payload-type",
            "Signed as an ordinary approval.",
            "provider",
            PayloadType::Approval,
            E::AuthWrongPayloadType,
        ),
        malformed(
            "passkey-approval-no-verification",
            "It must say whether the person was verified.",
            with(approval(), |a| {
                a.as_object_mut().expect("object").remove("user_verified");
            }),
        ),
        malformed(
            "passkey-approval-origin-outside-rp",
            "The approved origin cannot use the RP ID.",
            with(approval(), |a| {
                a["ceremony"]["origin"] = json!("https://evil.example");
            }),
        ),
        asked(
            "passkey-request-origin-outside-rp",
            "Ending in the same letters is not being below the RP ID.",
            |c| c["origin"] = json!("https://notshop.example"),
            Some(E::SchemaInvalid),
        ),
        asked(
            "passkey-request-origin-above-rp",
            "A parent domain cannot use a subdomain's RP ID.",
            |c| {
                c["rp_id"] = json!("login.shop.example");
                c["origin"] = json!("https://shop.example");
            },
            Some(E::SchemaInvalid),
        ),
        asked(
            "passkey-request-insecure-origin",
            "WebAuthn needs https away from this machine.",
            |c| c["origin"] = json!("http://login.shop.example"),
            Some(E::SchemaInvalid),
        ),
        asked(
            "passkey-request-origin-default-port",
            "The origin is not in its one spelling.",
            |c| c["origin"] = json!("https://login.shop.example:443"),
            Some(E::SchemaInvalid),
        ),
        asked(
            "passkey-request-short-challenge",
            "A challenge under 16 bytes.",
            |c| c["challenge"] = json!(b64url_encode(&[7; 15])),
            Some(E::SchemaInvalid),
        ),
        asked(
            "passkey-request-private-key",
            "No field can carry the key.",
            |c| c["private_key"] = json!("synthetic"),
            Some(E::SchemaInvalid),
        ),
    ]
}

/// An approval opened with the provider key and checked against the ceremony
/// the host holds.
pub fn run_approval(
    envelope: &Envelope,
    ctx: &Value,
    trusted: &[VerifyingKey],
    now_ms: u64,
) -> Result<(), E> {
    let approval: PasskeyApproval = open_as(
        envelope,
        trusted,
        PayloadType::PasskeyApproval,
        Target::PasskeyApproval,
    )?;
    let ceremony: PasskeyCeremony = from(&ctx["held"]["ceremony"]);
    let held = HeldCeremony {
        agent: ctx["held"]["agent"].as_str().expect("agent"),
        ceremony: &ceremony,
    };
    let consumed: Vec<String> = from(&ctx["consumed"]);
    let consumed: Vec<&str> = consumed.iter().map(String::as_str).collect();
    let clock = Clock {
        now_ms,
        consumed: &consumed,
    };
    check_passkey_approval(&approval, &held, &clock)
}
