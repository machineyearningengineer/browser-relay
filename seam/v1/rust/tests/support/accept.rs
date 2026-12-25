//! Accepted fixtures: at least one per message and union variant.

use latch_seam::types::{PayloadType, Scope};
use latch_seam::validate::Target;
use serde_json::json;

use super::build::{self, Auth};
use super::{Case, Input, NOW_MS};

fn ok(
    name: &'static str,
    message: Target,
    description: &'static str,
    value: serde_json::Value,
) -> Case {
    Case {
        name,
        message,
        description,
        input: Input::json(&value),
        context: None,
        reject: None,
    }
}

pub(super) fn websocket(scheme: &str) -> serde_json::Value {
    let mut page = build::page();
    page["op"] = json!("websocket");
    page["method"] = json!("GET");
    page["origin"] = json!(format!("{scheme}://api.shop.example"));
    page["url"] = json!(format!("{scheme}://api.shop.example/live"));
    page
}

/// The action descriptor at another origin.
fn at(origin: &str) -> serde_json::Value {
    let mut action = build::action();
    action["origin"] = json!(origin);
    action["url"] = json!(format!("{origin}/checkout"));
    action
}

/// An action with no target, fields or money.
fn input_op(op: &str, class: &str) -> serde_json::Value {
    json!({
        "type": "action", "operation_id": "op-9", "identity": "work", "lease_id": "lease-1",
        "op": op, "class": class, "origin": build::ORIGIN, "url": "https://shop.example/",
        "epoch": build::EPOCH, "ticket": build::TICKET, "at_ms": NOW_MS,
    })
}

pub fn cases() -> Vec<Case> {
    let unix = Auth::new("unix");
    let mut tls = Auth::new("tls-exporter");
    tls.scope = Scope::Observe;
    tls.lease = build::lease(&["observe"], "session");
    let mut snapshot = build::action();
    snapshot["op"] = json!("snapshot");
    snapshot["class"] = json!("read");
    if let Some(m) = snapshot.as_object_mut() {
        m.retain(|k, _| !matches!(k.as_str(), "target" | "field_names" | "evidence"));
    }
    let hour = NOW_MS + 3_600_000;
    let mut parented = Auth::new("unix");
    parented.lease = build::lease_with_parent_expiry(hour + 1);
    let gate = json!({ "type": "gate", "request_id": "req-1", "kind": "ask" });
    let mut long_name = build::action();
    long_name["target"]["name"] = json!("\u{1F600}".repeat(256));
    let mut max_ints = build::receipt(json!({ "type": "unknown" }));
    max_ints["seq"] = json!(9_007_199_254_740_991_u64);
    max_ints["at_ms"] = json!(0);
    let mut big_money = build::action();
    big_money["evidence"]["amount"] = json!("9999999999999999999");
    if let Some(m) = big_money["evidence"].as_object_mut() {
        m.remove("destination");
        m.remove("account");
    }

    vec![
        ok(
            "handshake-hello-unix",
            Target::Handshake,
            "The relay host's first frame on a Unix socket.",
            build::hello("unix"),
        ),
        ok(
            "handshake-hello-tls-exporter",
            Target::Handshake,
            "The first frame on a pinned TLS connection.",
            build::hello("tls-exporter"),
        ),
        Case {
            name: "handshake-auth-unix",
            message: Target::Handshake,
            description: "A lease from a trusted provider and the session key's proof over a Unix-socket transcript.",
            input: Input::json(&unix.message()),
            context: Some(unix.context()),
            reject: None,
        },
        Case {
            name: "handshake-auth-tls-exporter-observe",
            message: Target::Handshake,
            description: "An observe-only lease; the proof binds the TLS exporter value.",
            input: Input::json(&tls.message()),
            context: Some(tls.context()),
            reject: None,
        },
        Case {
            name: "handshake-auth-parent-expiry",
            message: Target::Handshake,
            description: "A signed lease that says its parent outlives it, so a waiting handoff and an observing connection may stay open until then.",
            input: Input::json(&parented.message()),
            context: Some(parented.context()),
            reject: None,
        },
        ok(
            "handshake-welcome",
            Target::Handshake,
            "The relay host binds the connection to agent, lease and epoch.",
            json!({
                "type": "welcome", "connection_id": "conn-3", "agent": "claude-code", "lease_id": "lease-1",
                "scope": "act", "capabilities": ["seam.core"], "epoch": build::EPOCH,
            }),
        ),
        ok(
            "handshake-error-version",
            Target::Handshake,
            "A generation mismatch names the generations the sender supports.",
            json!({
                "type": "error", "tag": "meaning.version_mismatch",
                "message": "Update Browser Relay: it speaks seam/v1 only.", "supported": ["seam/v1"],
            }),
        ),
        ok(
            "session-lease",
            Target::SessionLease,
            "A lease narrowed from a parent lease. It does not say when the parent expires, so nothing outlasts it.",
            build::lease(&["act"], "session"),
        ),
        ok(
            "session-lease-parent-expires-later",
            Target::SessionLease,
            "The parent outlives the lease, here by the smallest step.",
            build::lease_with_parent_expiry(hour + 1),
        ),
        ok(
            "session-lease-parent-expires-with-it",
            Target::SessionLease,
            "A lease may last exactly as long as its parent.",
            build::lease_with_parent_expiry(hour),
        ),
        ok(
            "decision-allow",
            Target::Decision,
            "An allow verdict bound to operation, origin, class, epoch and ticket.",
            build::decision(json!({ "type": "allow" })),
        ),
        ok(
            "decision-gate",
            Target::Decision,
            "A gate the person must answer.",
            build::decision(gate.clone()),
        ),
        ok(
            "decision-deny",
            Target::Decision,
            "A deny with its reason.",
            build::decision(json!({ "type": "deny", "reason": "cap_exceeded" })),
        ),
        ok(
            "decision-hide",
            Target::Decision,
            "Hide the tool and deny its dispatch.",
            build::decision(json!({ "type": "hide" })),
        ),
        ok(
            "approval",
            Target::Approval,
            "A single-use approval with the adapter evidence it was granted for.",
            build::approval(),
        ),
        Case {
            name: "envelope-decision",
            message: Target::Envelope,
            description: "A signed decision for the held operation.",
            input: Input::json(&build::signed(
                "provider",
                PayloadType::Decision,
                &build::decision(gate),
            )),
            context: Some(build::envelope_context(
                "decision",
                build::held(),
                &["dec-0"],
            )),
            reject: None,
        },
        Case {
            name: "envelope-approval",
            message: Target::Envelope,
            description: "A signed approval whose evidence matches what the adapter read before dispatch.",
            input: Input::json(&build::signed(
                "provider",
                PayloadType::Approval,
                &build::approval(),
            )),
            context: Some(build::envelope_context(
                "approval",
                build::held(),
                &["apr-0"],
            )),
            reject: None,
        },
        Case {
            name: "envelope-decision-page",
            message: Target::Envelope,
            description: "A gate for a page-initiated request, bound to the current driver's ticket.",
            input: Input::json(&build::signed(
                "provider",
                PayloadType::Decision,
                &build::page_decision(),
            )),
            context: Some(build::envelope_context("decision", build::page_held(), &[])),
            reject: None,
        },
        Case {
            name: "envelope-approval-page",
            message: Target::Envelope,
            description: "The person's approval of a page-initiated request; no adapter evidence.",
            input: Input::json(&build::signed(
                "provider",
                PayloadType::Approval,
                &build::page_approval(),
            )),
            context: Some(build::envelope_context("approval", build::page_held(), &[])),
            reject: None,
        },
        Case {
            name: "envelope-decision-page-after-disconnect",
            message: Target::Envelope,
            description: "The agent only disconnected since, so a decision for the page-initiated request still counts.",
            input: Input::json(&build::signed(
                "provider",
                PayloadType::Decision,
                &build::page_decision(),
            )),
            context: Some(build::envelope_context(
                "decision",
                build::page_held_later(build::EPOCH),
                &[],
            )),
            reject: None,
        },
        Case {
            name: "envelope-approval-page-after-disconnect",
            message: Target::Envelope,
            description: "The agent only disconnected since, so an approval for the page-initiated request still counts.",
            input: Input::json(&build::signed(
                "provider",
                PayloadType::Approval,
                &build::page_approval(),
            )),
            context: Some(build::envelope_context(
                "approval",
                build::page_held_later(build::EPOCH),
                &[],
            )),
            reject: None,
        },
        ok(
            "descriptor-action",
            Target::Descriptor,
            "An action with target, field names (never values) and money evidence.",
            build::action(),
        ),
        ok(
            "descriptor-action-money-above-2-53",
            Target::Descriptor,
            "Money above 2^53 travels as a decimal string.",
            big_money,
        ),
        ok(
            "descriptor-action-name-non-bmp-at-limit",
            Target::Descriptor,
            "256 characters outside the BMP: limits count code points, not UTF-16 units or bytes.",
            long_name,
        ),
        ok(
            "descriptor-observe",
            Target::Descriptor,
            "A status read, attributed to the connection.",
            json!({
                "type": "observe", "identity": "work", "lease_id": "lease-1", "op": "status", "connection_id": "conn-3", "at_ms": NOW_MS,
            }),
        ),
        ok(
            "descriptor-action-snapshot",
            Target::Descriptor,
            "A read that returns page content is an action of class read, decided before the content is returned.",
            snapshot,
        ),
        ok(
            "descriptor-action-scroll",
            Target::Descriptor,
            "Scrolling: input of class read, not a read.",
            input_op("scroll", "read"),
        ),
        ok(
            "descriptor-action-tab",
            Target::Descriptor,
            "Switching to a tab.",
            input_op("tab", "read"),
        ),
        ok(
            "descriptor-action-close",
            Target::Descriptor,
            "Closing a tab.",
            input_op("close", "input"),
        ),
        ok(
            "descriptor-page",
            Target::Descriptor,
            "A page-initiated request, carrying the ticket the relay host last issued or is now running.",
            build::page(),
        ),
        ok(
            "descriptor-page-websocket",
            Target::Descriptor,
            "A WebSocket the page opens, reported by its handshake URL: wss as https.",
            websocket("https"),
        ),
        ok(
            "descriptor-page-websocket-reported",
            Target::Descriptor,
            "A WebSocket the relay host did not stop before it could connect.",
            {
                let mut socket = websocket("https");
                socket["reported_only"] = json!(true);
                socket
            },
        ),
        ok(
            "descriptor-page-websocket-insecure",
            Target::Descriptor,
            "An insecure WebSocket: ws as http.",
            websocket("http"),
        ),
        ok(
            "descriptor-action-ipv6-origin",
            Target::Descriptor,
            "An IPv6 origin in its compressed form, with a port.",
            at("https://[2001:db8::1]:8443"),
        ),
        ok(
            "descriptor-action-ipv4-origin",
            Target::Descriptor,
            "An IPv4 origin as four decimal octets, with a port.",
            at("http://127.0.0.1:8080"),
        ),
        ok(
            "descriptor-human",
            Target::Descriptor,
            "The person takes over.",
            json!({
                "type": "human", "identity": "work", "op": "takeover", "origin": build::ORIGIN,
                "url": "about:blank", "epoch": build::EPOCH, "at_ms": NOW_MS,
            }),
        ),
        ok(
            "receipt-done",
            Target::Receipt,
            "The action completed.",
            build::receipt(json!({ "type": "done" })),
        ),
        ok(
            "receipt-refused",
            Target::Receipt,
            "The action was refused before dispatch.",
            build::receipt(json!({ "type": "refused", "reason": "epoch_changed" })),
        ),
        ok(
            "receipt-unknown-max-integer",
            Target::Receipt,
            "An unknown outcome; 2^53 - 1 is the largest integer.",
            max_ints,
        ),
    ]
}
