//! Fixtures for the lease channel (SEAM C1): Relay's adapter asks latch for
//! a session lease, on fd 3 when latch fronts it or on the latch daemon's
//! socket in the direct topology.

use latch_seam::decode::b64url_encode;
use latch_seam::meaning::{LeaseChannel, LeaseGrant, LeaseState, lease_refusal};
use latch_seam::types::{ErrorTag as E, LeaseRefusal, LeaseRequest as Request, PayloadType, Scope};
use latch_seam::validate::Target::{LeaseReply, LeaseRequest};
use serde_json::{Value, json};

use super::build::{self, tool};
use super::{CLOSED, Case, Input, NOW_MS, key};

const REQUEST_ID: &str = "lr-1";

/// What latch speaks: its generation and capabilities.
fn latch_context() -> Value {
    json!({ "latch": { "generation": "seam/v1", "capabilities": ["seam.core", "seam.lease"] } })
}

/// The grant latch holds for claude-code: Identity `work`, both scopes.
fn grant(over: impl FnOnce(&mut Value)) -> Value {
    with(
        json!({
            "agent": "claude-code",
            "identities": ["work"],
            "scopes": ["act", "observe"],
            "direct": true,
            "revoked": false,
            "expired": false,
        }),
        over,
    )
}

/// latch_context plus the state latch decides a request in, and the
/// refusal it must give (none: it issues the lease).
fn decided(channel: &str, grant: Option<Value>, unavailable: bool, refusal: Option<&str>) -> Value {
    let mut ctx = latch_context();
    let mut st = json!({ "channel": channel, "unavailable": unavailable });
    if channel == "fronted" {
        st["channel_agent"] = json!("claude-code");
    }
    if let Some(g) = grant {
        st["grant"] = g;
    }
    ctx["lease_state"] = st;
    if let Some(r) = refusal {
        ctx["refusal"] = json!(r);
    }
    ctx
}

/// The adapter's open request and the capabilities it offered.
fn open_context() -> Value {
    json!({ "request_id": REQUEST_ID, "offered": ["seam.core", "seam.lease"] })
}

/// Checks a fixture's stated refusal against `lease_refusal`.
pub fn check_refusal(request: &Request, st: &Value, want: Option<&Value>) {
    let strs = |v: &Value| -> Vec<String> {
        v.as_array()
            .expect("array")
            .iter()
            .map(|x| x.as_str().expect("string").to_string())
            .collect()
    };
    let g = st.get("grant");
    let identities = g.map(|g| strs(&g["identities"])).unwrap_or_default();
    let identity_refs: Vec<&str> = identities.iter().map(String::as_str).collect();
    let scopes: Vec<Scope> = g
        .map(|g| serde_json::from_value(g["scopes"].clone()).expect("scopes"))
        .unwrap_or_default();
    let flag = |g: &Value, k: &str| g[k].as_bool().expect("flag");
    let grant = g.map(|g| LeaseGrant {
        agent: g["agent"].as_str().expect("agent"),
        identities: &identity_refs,
        scopes: &scopes,
        direct: flag(g, "direct"),
        revoked: flag(g, "revoked"),
        expired: flag(g, "expired"),
    });
    let channel = match st["channel"].as_str().expect("channel") {
        "fronted" => LeaseChannel::Fronted {
            agent: st["channel_agent"].as_str().expect("channel_agent"),
        },
        _ => LeaseChannel::Direct,
    };
    let state = LeaseState {
        channel,
        grant,
        unavailable: st["unavailable"].as_bool().expect("unavailable"),
    };
    let want: Option<LeaseRefusal> =
        want.map(|w| serde_json::from_value(w.clone()).expect("refusal"));
    assert_eq!(lease_refusal(request, &state), want, "lease refusal");
}

/// A fronted adapter's request: the channel is bound to one agent session,
/// so it names none.
fn fronted() -> Value {
    json!({
        "type": "lease_request",
        "generation": "seam/v1",
        "tool": tool(),
        "capabilities": ["seam.core", "seam.lease"],
        "request_id": REQUEST_ID,
        "session_key": b64url_encode(key("session").verifying_key().as_bytes()),
        "scopes": ["act"],
    })
}

/// A direct adapter's request, naming the agent from its launch config.
fn direct() -> Value {
    with(fronted(), |v| {
        v["agent"] = json!("claude-code");
        v["identities"] = json!(["work"]);
        v["scopes"] = json!(["act", "observe"]);
    })
}

fn granted() -> Value {
    json!({
        "type": "lease",
        "request_id": REQUEST_ID,
        "capabilities": ["seam.core", "seam.lease"],
        "lease_id": "lease-1",
        "expires_at_ms": NOW_MS + 3_600_000,
        "lease": build::signed("provider", PayloadType::SessionLease, &build::lease(&["act"], "session")),
    })
}

fn with(mut v: Value, f: impl FnOnce(&mut Value)) -> Value {
    f(&mut v);
    v
}

fn ok(
    name: &'static str,
    message: latch_seam::validate::Target,
    description: &'static str,
    v: Value,
    context: Value,
) -> Case {
    Case {
        name,
        message,
        description,
        input: Input::json(&v),
        context: Some(context),
        reject: None,
    }
}

fn no(
    name: &'static str,
    message: latch_seam::validate::Target,
    tag: E,
    description: &'static str,
    v: Value,
    context: Value,
) -> Case {
    Case {
        name,
        message,
        description,
        input: Input::json(&v),
        context: Some(context),
        reject: Some((tag, CLOSED)),
    }
}

pub fn accept_cases() -> Vec<Case> {
    vec![
        ok(
            "lease-request-fronted",
            LeaseRequest,
            "A fronted adapter asks on fd 3 for an act lease for its own session key; it names no agent. Latch issues it.",
            fronted(),
            decided("fronted", Some(grant(|_| {})), false, None),
        ),
        ok(
            "lease-request-direct",
            LeaseRequest,
            "A direct adapter asks the latch daemon, naming the agent from its launch config, one Identity and both scopes. Latch issues it.",
            direct(),
            decided("direct", Some(grant(|_| {})), false, None),
        ),
        ok(
            "lease-refused-unavailable-first",
            LeaseRequest,
            "Latch is locked: unavailable comes before every other refusal, here a wrong agent and a revoked grant.",
            with(fronted(), |v| v["agent"] = json!("codex")),
            decided(
                "fronted",
                Some(grant(|g| g["revoked"] = json!(true))),
                true,
                Some("unavailable"),
            ),
        ),
        ok(
            "lease-refused-wrong-agent-before-revoked",
            LeaseRequest,
            "A fronted request naming another agent than the channel's: wrong_agent, before the grant's revocation.",
            with(fronted(), |v| v["agent"] = json!("codex")),
            decided(
                "fronted",
                Some(grant(|g| g["revoked"] = json!(true))),
                false,
                Some("wrong_agent"),
            ),
        ),
        ok(
            "lease-request-fronted-own-agent",
            LeaseRequest,
            "A fronted request may name the channel's own agent.",
            with(fronted(), |v| v["agent"] = json!("claude-code")),
            decided(
                "fronted",
                Some(grant(|g| g["direct"] = json!(false))),
                false,
                None,
            ),
        ),
        ok(
            "lease-refused-fronted-no-grant",
            LeaseRequest,
            "latch holds no grant for the channel's agent: not_granted, never a lease.",
            fronted(),
            decided("fronted", None, false, Some("not_granted")),
        ),
        ok(
            "lease-refused-fronted-other-agents-grant",
            LeaseRequest,
            "The only grant is another agent's: not_granted.",
            fronted(),
            decided(
                "fronted",
                Some(grant(|g| g["agent"] = json!("codex"))),
                false,
                Some("not_granted"),
            ),
        ),
        ok(
            "lease-refused-fronted-revoked",
            LeaseRequest,
            "The channel's agent session is revoked: revoked, before an Identity outside the grant.",
            with(fronted(), |v| v["identities"] = json!(["personal"])),
            decided(
                "fronted",
                Some(grant(|g| g["revoked"] = json!(true))),
                false,
                Some("revoked"),
            ),
        ),
        ok(
            "lease-refused-fronted-identity",
            LeaseRequest,
            "An Identity the grant does not cover.",
            with(fronted(), |v| v["identities"] = json!(["work", "personal"])),
            decided("fronted", Some(grant(|_| {})), false, Some("not_granted")),
        ),
        ok(
            "lease-refused-fronted-scope",
            LeaseRequest,
            "A scope the grant does not cover.",
            with(fronted(), |v| v["scopes"] = json!(["act", "observe"])),
            decided(
                "fronted",
                Some(grant(|g| g["scopes"] = json!(["act"]))),
                false,
                Some("not_granted"),
            ),
        ),
        ok(
            "lease-refused-fronted-expired",
            LeaseRequest,
            "The grant has expired.",
            fronted(),
            decided(
                "fronted",
                Some(grant(|g| g["expired"] = json!(true))),
                false,
                Some("not_granted"),
            ),
        ),
        ok(
            "lease-refused-direct-unknown-agent",
            LeaseRequest,
            "Direct: latch has no grant for the named agent. not_granted, not unknown: the caller learns nothing about which agents exist.",
            direct(),
            decided("direct", None, false, Some("not_granted")),
        ),
        ok(
            "lease-refused-direct-no-agent",
            LeaseRequest,
            "Direct: a request without an agent.",
            fronted(),
            decided("direct", Some(grant(|_| {})), false, Some("not_granted")),
        ),
        ok(
            "lease-refused-direct-fronted-only",
            LeaseRequest,
            "Direct: the grant is for fronted use only, so the daemon never issues it on its socket.",
            direct(),
            decided(
                "direct",
                Some(grant(|g| g["direct"] = json!(false))),
                false,
                Some("not_granted"),
            ),
        ),
        ok(
            "lease-refused-direct-revoked",
            LeaseRequest,
            "Direct: a revoked grant is not_granted, never revoked.",
            direct(),
            decided(
                "direct",
                Some(grant(|g| g["revoked"] = json!(true))),
                false,
                Some("not_granted"),
            ),
        ),
        ok(
            "lease-reply-lease",
            LeaseReply,
            "The lease, a session_lease envelope signed by the provider for the request's session key.",
            granted(),
            open_context(),
        ),
        ok(
            "lease-reply-refused",
            LeaseReply,
            "Latch refuses: the request asks for an Identity the agent's grant does not cover.",
            json!({ "type": "refused", "request_id": REQUEST_ID, "reason": "not_granted" }),
            open_context(),
        ),
        ok(
            "lease-reply-error",
            LeaseReply,
            "Latch could not negotiate the request; the channel closes.",
            json!({ "type": "error", "tag": "meaning.version_mismatch", "supported": ["seam/v1"] }),
            open_context(),
        ),
    ]
}

pub fn reject_cases() -> Vec<Case> {
    vec![
        no(
            "lease-request-carries-grant",
            LeaseRequest,
            E::SchemaInvalid,
            "A request has no field for a grant or token: an unknown field is a schema failure.",
            with(fronted(), |v| v["grant"] = json!("secret-grant")),
            latch_context(),
        ),
        no(
            "lease-request-bad-session-key",
            LeaseRequest,
            E::SchemaInvalid,
            "The session key is not a canonical 32-byte base64url key.",
            with(fronted(), |v| v["session_key"] = json!("AAAA")),
            latch_context(),
        ),
        no(
            "lease-request-no-scope",
            LeaseRequest,
            E::SchemaInvalid,
            "A request must ask for at least one scope.",
            with(fronted(), |v| v["scopes"] = json!([])),
            latch_context(),
        ),
        no(
            "lease-request-version-mismatch",
            LeaseRequest,
            E::MeaningVersionMismatch,
            "The adapter speaks seam/v2; there is no fallback.",
            with(fronted(), |v| v["generation"] = json!("seam/v2")),
            latch_context(),
        ),
        no(
            "lease-request-without-lease-capability",
            LeaseRequest,
            E::MeaningNoCommonCapability,
            "The adapter does not offer seam.lease, so the lease channel cannot be used.",
            with(fronted(), |v| v["capabilities"] = json!(["seam.core"])),
            latch_context(),
        ),
        no(
            "lease-reply-unknown-request",
            LeaseReply,
            E::MeaningUnknownOperation,
            "A lease for a request the adapter does not have open.",
            with(granted(), |v| v["request_id"] = json!("lr-9")),
            open_context(),
        ),
        no(
            "lease-reply-refused-unknown-request",
            LeaseReply,
            E::MeaningUnknownOperation,
            "A refusal for a request the adapter does not have open.",
            json!({ "type": "refused", "request_id": "lr-9", "reason": "not_granted" }),
            open_context(),
        ),
        no(
            "lease-reply-without-lease-capability",
            LeaseReply,
            E::MeaningNoCommonCapability,
            "A lease whose negotiated capabilities leave out seam.lease.",
            with(granted(), |v| v["capabilities"] = json!(["seam.core"])),
            open_context(),
        ),
        no(
            "lease-reply-unoffered-capability",
            LeaseReply,
            E::MeaningNoCommonCapability,
            "A lease naming a capability the request did not offer.",
            with(granted(), |v| {
                v["capabilities"] = json!(["seam.core", "seam.lease", "seam.money"])
            }),
            open_context(),
        ),
        no(
            "lease-reply-without-expiry",
            LeaseReply,
            E::SchemaInvalid,
            "A lease reply must copy the lease's expiry, so the adapter can schedule renewal.",
            with(granted(), |v| {
                v.as_object_mut().expect("object").remove("expires_at_ms");
            }),
            open_context(),
        ),
        no(
            "lease-reply-unknown-reason",
            LeaseReply,
            E::SchemaInvalid,
            "The refusal reasons are a closed set.",
            json!({ "type": "refused", "request_id": REQUEST_ID, "reason": "busy" }),
            open_context(),
        ),
    ]
}
