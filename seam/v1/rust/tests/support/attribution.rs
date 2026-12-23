//! Descriptors against the provider's lease records (SEAM C1, C3): which
//! ones it denies before any policy, and why.

use std::collections::BTreeMap;

use latch_seam::meaning::{IssuedLease, ReadApproval, lease_denies, read_approved};
use latch_seam::types::{DenyReason, Descriptor};
use latch_seam::validate::Target;
use serde_json::{Value, json};

use super::reject::{with, without};
use super::{Case, Input, NOW_MS, build};

/// Checks a read fixture's stated answer against `read_approved`.
fn check_read(descriptor: &Descriptor, ctx: &Value, now_ms: u64) {
    let a = &ctx["read_approval"];
    let approval = ReadApproval {
        lease_id: a["lease_id"].as_str().expect("lease_id"),
        identity: a["identity"].as_str().expect("identity"),
        op: serde_json::from_value(a["op"].clone()).expect("op"),
        origin: a["origin"].as_str().expect("origin"),
        expires_at_ms: a["expires_at_ms"].as_u64().expect("expires_at_ms"),
    };
    assert_eq!(
        read_approved(descriptor, &approval, now_ms),
        ctx["approved"].as_bool().expect("approved"),
        "read approved"
    );
}

/// Reads at [`build::ORIGIN`], each with an approval of an earlier one there.
pub fn read_cases() -> Vec<Case> {
    let approval = |op: &str| {
        json!({
            "lease_id": "lease-1", "identity": "work", "op": op, "origin": build::ORIGIN,
            "expires_at_ms": NOW_MS + 1,
        })
    };
    let read = |name, description, op: &str, approval: Value, approved: bool| Case {
        name,
        message: Target::Descriptor,
        description,
        input: Input::json(&without(
            with(
                with(build::action(), &["op"], json!(op)),
                &["class"],
                json!("read"),
            ),
            "evidence",
        )),
        context: Some(json!({ "read_approval": approval, "approved": approved })),
        reject: None,
    };
    let mut cases = vec![read(
        "read-approval-scroll",
        "Scrolling has class read but is input, so no approval of a read covers it.",
        "scroll",
        approval("scroll"),
        false,
    )];
    for (name, op) in [
        ("read-approved-text", "read"),
        ("read-approved-snapshot", "snapshot"),
        ("read-approved-screenshot", "screenshot"),
    ] {
        let description = "An approval covers one later read like the one asked about.";
        cases.push(read(name, description, op, approval(op), true));
    }
    for (name, description, key, value) in [
        (
            "read-approval-expired",
            "The approval expires at this instant.",
            "expires_at_ms",
            json!(NOW_MS),
        ),
        (
            "read-approval-other-lease",
            "The approval was given under another lease.",
            "lease_id",
            json!("lease-0"),
        ),
        (
            "read-approval-other-identity",
            "The approval is for another Identity.",
            "identity",
            json!("home"),
        ),
        (
            "read-approval-other-op",
            "The person was asked about a screenshot.",
            "op",
            json!("screenshot"),
        ),
        (
            "read-approval-other-origin",
            "The approval is for another origin.",
            "origin",
            json!("https://api.shop.example"),
        ),
    ] {
        let approval = with(approval("snapshot"), &[key], value);
        cases.push(read(name, description, "snapshot", approval, false));
    }
    cases
}

/// Checks a descriptor fixture's stated denial against `lease_denies`.
pub fn check(descriptor: &Descriptor, ctx: &Value, now_ms: u64) {
    if ctx.get("read_approval").is_some() {
        return check_read(descriptor, ctx, now_ms);
    }
    let leases: BTreeMap<String, Value> =
        serde_json::from_value(ctx["issued_leases"].clone()).expect("issued_leases");
    let named = match descriptor {
        Descriptor::Action { lease_id, .. } | Descriptor::Observe { lease_id, .. } => {
            Some(lease_id.as_str())
        }
        Descriptor::Page { lease_id, .. } => lease_id.as_ref().map(|l| l.as_str()),
        Descriptor::Human { .. } => None,
    };
    let record = named.and_then(|id| leases.get(id));
    let identities: Vec<&str> = record
        .and_then(|l| l["identities"].as_array())
        .map(|ids| ids.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let lease = record.map(|l| IssuedLease {
        identities: &identities,
        revoked: l["revoked"].as_bool().expect("revoked"),
        expires_at_ms: l["expires_at_ms"].as_u64().expect("expires_at_ms"),
        parent_expires_at_ms: l["parent_expires_at_ms"].as_u64(),
    });
    let want: Option<DenyReason> = ctx
        .get("deny")
        .map(|d| serde_json::from_value(d.clone()).expect("deny"));
    assert_eq!(
        lease_denies(descriptor, lease.as_ref(), now_ms),
        want,
        "lease denies"
    );
}

/// A lease that ran out `ago` ms ago, and its parent's expiry if it says one.
fn lease(ago: u64, parent: Option<u64>) -> Value {
    let mut l = json!({ "identities": ["work"], "revoked": false, "expires_at_ms": NOW_MS - ago });
    if let Some(parent) = parent {
        l["parent_expires_at_ms"] = json!(parent);
    }
    l
}

fn case(
    name: &'static str,
    description: &'static str,
    descriptor: &Value,
    issued: Value,
    deny: Option<&str>,
) -> Case {
    let mut context = json!({ "issued_leases": issued });
    if let Some(reason) = deny {
        context["deny"] = json!(reason);
    }
    Case {
        name,
        message: Target::Descriptor,
        description,
        input: Input::json(descriptor),
        context: Some(context),
        reject: None,
    }
}

pub fn cases() -> Vec<Case> {
    let (action, page) = (build::action(), build::page());
    let one = |l: Value| json!({ "lease-1": l });
    let live =
        one(json!({ "identities": ["work"], "revoked": false, "expires_at_ms": NOW_MS + 1 }));
    let waiting = one(lease(1, Some(NOW_MS + 1)));
    let mut revoked = lease(1, Some(NOW_MS + 1));
    revoked["revoked"] = json!(true);
    let mut other = action.clone();
    other["identity"] = json!("personal");
    vec![
        case(
            "attribution-action-live-lease",
            "A live lease that covers the Identity: policy decides.",
            &action,
            live.clone(),
            None,
        ),
        case(
            "attribution-page-without-lease",
            "A page-initiated request that names no lease is denied: that does not prove a person drives.",
            &without(page.clone(), "lease_id"),
            live.clone(),
            Some("revoked"),
        ),
        case(
            "attribution-action-unknown-lease",
            "A lease the provider has no record of counts as revoked.",
            &action,
            json!({}),
            Some("revoked"),
        ),
        case(
            "attribution-action-other-identity",
            "The lease does not cover this Identity.",
            &other,
            live,
            Some("not_granted"),
        ),
        case(
            "attribution-page-lease-expired-parent-live",
            "The lease ran out but its parent is live: a sign-in page may go on while the agent's handoff is unresolved.",
            &page,
            waiting.clone(),
            None,
        ),
        case(
            "attribution-action-lease-expired-parent-live",
            "The same lease never lets the agent act.",
            &action,
            waiting,
            Some("not_granted"),
        ),
        case(
            "attribution-page-parent-expired",
            "The parent expires at this instant, so nothing outlasts it.",
            &page,
            one(lease(1, Some(NOW_MS))),
            Some("not_granted"),
        ),
        case(
            "attribution-page-lease-expired-parent-unknown",
            "An expired lease that does not say when its parent expires is only expired.",
            &page,
            one(lease(0, None)),
            Some("not_granted"),
        ),
        case(
            "attribution-page-revoked-parent-live",
            "A revoke wins over the parent's expiry.",
            &page,
            one(revoked),
            Some("revoked"),
        ),
    ]
}
