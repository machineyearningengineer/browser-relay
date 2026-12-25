//! Which leases a revoke cuts: fixtures and their runner.

use latch_seam::revoke::revoke_cuts;
use latch_seam::validate::Target;
use serde_json::{Value, json};

use super::build::lease;
use super::provider::revoke;
use super::{Case, Input, from};

/// The log position the lease was issued at.
const ISSUED_AT: u64 = 6;

/// Checks a revoke fixture's stated answer against `revoke_cuts`.
pub fn check(message: &Value, ctx: &Value) {
    let cuts = revoke_cuts(&from(message), &from(&ctx["lease"]));
    assert_eq!(Some(cuts), ctx["cuts"].as_bool(), "revoke cuts");
}

fn case(
    name: &'static str,
    description: &'static str,
    seq: u64,
    target: Value,
    issued_at: Option<u64>,
    cuts: bool,
) -> Case {
    let mut lease = lease(&["act"], "session");
    lease["identities"] = json!(["home", "work"]);
    if let Some(seq) = issued_at {
        lease["revocation_seq"] = json!(seq);
    }
    Case {
        name,
        message: Target::Revoke,
        description,
        input: Input::json(&revoke(seq, target)),
        context: Some(json!({ "lease": lease, "cuts": cuts })),
        reject: None,
    }
}

pub fn cases() -> Vec<Case> {
    let agent = |name: &str| json!({ "type": "agent", "agent": name });
    let identity = |name: &str| json!({ "type": "identity", "identity": name });
    let lease = |id: &str| json!({ "type": "lease", "lease_id": id });
    let device = json!({ "type": "device", "kid": super::sync::kid("other-host") });
    let (at, next) = (Some(ISSUED_AT), ISSUED_AT + 1);
    vec![
        case(
            "revoke-agent-cuts",
            "The agent is revoked after its lease was issued.",
            next,
            agent("claude-code"),
            at,
            true,
        ),
        case(
            "revoke-agent-granted-again",
            "The lease was issued after that revoke, from a new grant.",
            ISSUED_AT,
            agent("claude-code"),
            at,
            false,
        ),
        case(
            "revoke-agent-other",
            "Another agent is revoked.",
            next,
            agent("codex"),
            at,
            false,
        ),
        case(
            "revoke-agent-no-position",
            "A lease that does not say when it was issued is cut.",
            1,
            agent("claude-code"),
            None,
            true,
        ),
        case(
            "revoke-identity-cuts",
            "One of the lease's Identities is revoked.",
            next,
            identity("work"),
            at,
            true,
        ),
        case(
            "revoke-identity-granted-again",
            "The lease was issued after that revoke.",
            ISSUED_AT,
            identity("work"),
            at,
            false,
        ),
        case(
            "revoke-identity-other",
            "An Identity the lease does not cover is revoked.",
            next,
            identity("bank"),
            at,
            false,
        ),
        case(
            "revoke-identity-no-position",
            "A lease that does not say when it was issued is cut.",
            1,
            identity("work"),
            None,
            true,
        ),
        case(
            "revoke-lease-cuts",
            "The lease itself is revoked.",
            next,
            lease("lease-1"),
            at,
            true,
        ),
        case(
            "revoke-lease-parent",
            "The lease's parent is revoked, whatever the order.",
            1,
            lease("lease-0"),
            at,
            true,
        ),
        case(
            "revoke-lease-other",
            "Another lease is revoked.",
            next,
            lease("lease-2"),
            at,
            false,
        ),
        case(
            "revoke-device",
            "A relay host is revoked: its connections end, and no lease is named.",
            next,
            device,
            at,
            false,
        ),
    ]
}
