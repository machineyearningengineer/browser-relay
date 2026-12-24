//! Requests a page makes by itself against the relay host's state (SEAM C3):
//! which go through, which are asked about and which fail.

use latch_seam::page::{ACTION_WINDOW_MS, PageHost, PageOutcome, PageSource, page_outcome};
use latch_seam::types::Descriptor;
use latch_seam::validate::Target;
use serde_json::{Value, json};

use super::accept::websocket;
use super::reject::with;
use super::{Case, Input, NOW_MS, build};

const API: &str = "https://api.shop.example";

/// Checks a descriptor fixture's stated outcome against `page_outcome`.
pub fn check(descriptor: &Descriptor, ctx: &Value, now_ms: u64) {
    let host: PageHost = serde_json::from_value(ctx["page_host"].clone()).expect("page_host");
    let source: PageSource =
        serde_json::from_value(ctx["page_source"].clone()).expect("page_source");
    let want: PageOutcome = serde_json::from_value(ctx["outcome"].clone()).expect("outcome");
    assert_eq!(
        page_outcome(descriptor, &source, &host, now_ms),
        Some(want),
        "page outcome"
    );
}

/// An agent with a usable lease drove last; nothing else is going on.
fn host() -> Value {
    json!({
        "driver": {
            "type": "agent", "agent": "claude-code", "lease_id": "lease-1", "revoked": false,
            "expires_at_ms": NOW_MS + 60_000, "parent_expires_at_ms": NOW_MS + 600_000,
            "handoff_unresolved": false,
        },
        "provider_current": true,
        "allows": [],
        "open_gates": [],
        "approvals": [],
    })
}

fn acted(ago: u64) -> Value {
    json!({ "tab": "tab-1", "class": "submit", "origin": API, "dispatched_at_ms": NOW_MS - ago })
}

fn gate() -> Value {
    json!({ "agent": "claude-code", "identity": "work", "origin": API, "class": "submit" })
}

fn allow() -> Value {
    json!({
        "lease_id": "lease-1", "identity": "work", "op": "request", "class": "submit",
        "origin": API, "initiator": build::ORIGIN, "expires_at_ms": NOW_MS + 1,
    })
}

fn approval() -> Value {
    json!({
        "lease_id": "lease-1", "identity": "work", "op": "request", "class": "submit",
        "origin": API, "url": "https://api.shop.example/v1/cart", "method": "POST",
        "expires_at_ms": NOW_MS + 1,
    })
}

fn case(
    name: &'static str,
    description: &'static str,
    host: Value,
    source: Value,
    outcome: &str,
) -> Case {
    Case {
        name,
        message: Target::Descriptor,
        description,
        input: Input::json(&build::page()),
        context: Some(json!({ "page_host": host, "page_source": source, "outcome": outcome })),
        reject: None,
    }
}

pub fn cases() -> Vec<Case> {
    let tab = json!({ "tab": "tab-1", "touched": true });
    let on = |key: &str, value: Value| with(host(), &[key], value);
    let driver = |key: &str, value: Value| with(host(), &["driver", key], value);
    let expired = driver("expires_at_ms", json!(NOW_MS));
    let handoff = with(
        expired.clone(),
        &["driver", "handoff_unresolved"],
        json!(true),
    );
    let approved = |key: &str, value: Value| {
        with(
            host(),
            &["approvals"],
            json!([with(approval(), &[key], value)]),
        )
    };
    let gated = |key: &str, value: Value| on("open_gates", json!([with(gate(), &[key], value)]));
    let mut revoked = handoff.clone();
    revoked["driver"]["revoked"] = json!(true);
    let mut revoked_in_window = driver("revoked", json!(true));
    revoked_in_window["last_action"] = acted(0);
    let mut approved_while_asked = on("open_gates", json!([gate()]));
    approved_while_asked["approvals"] = json!([approval()]);
    let mut silent = on("last_action", acted(0));
    silent["provider_current"] = json!(false);
    let redirect =
        |origin: &str| json!({ "tab": "tab-1", "touched": true, "redirect_covered_by": origin });

    let mut cases = Vec::new();
    cases.extend([
        case(
            "page-untouched-tab",
            "No agent ever drove in this tab, so its requests are not asked about.",
            on("driver", json!({ "type": "unknown" })),
            json!({ "tab": "tab-9", "touched": false }),
            "let_through",
        ),
        case(
            "page-person-drove-last",
            "A person drove last: their requests go through, even while the provider is silent.",
            with(
                on("driver", json!({ "type": "person" })),
                &["provider_current"],
                json!(false),
            ),
            tab.clone(),
            "let_through",
        ),
        case(
            "page-nobody-drove",
            "By the host's saved record nobody has driven this profile.",
            on("driver", json!({ "type": "nobody" })),
            tab.clone(),
            "let_through",
        ),
        case(
            "page-driver-unknown",
            "The host cannot tell who drove last.",
            on("driver", json!({ "type": "unknown" })),
            tab.clone(),
            "refuse",
        ),
        case(
            "page-agent-drove-last",
            "An agent with a usable lease drove last, connected or not.",
            host(),
            tab.clone(),
            "ask",
        ),
        case(
            "page-lease-expired",
            "The lease expires at this instant and no handoff is unresolved.",
            expired,
            tab.clone(),
            "refuse",
        ),
        case(
            "page-lease-expired-handoff",
            "The lease expired, but the agent's handoff is unresolved and the parent is live.",
            handoff.clone(),
            tab.clone(),
            "ask",
        ),
        case(
            "page-parent-expired-handoff",
            "The parent expires at this instant, so an unresolved handoff no longer helps.",
            with(handoff, &["driver", "parent_expires_at_ms"], json!(NOW_MS)),
            tab.clone(),
            "refuse",
        ),
        case(
            "page-lease-revoked-handoff",
            "A revoke wins over an unresolved handoff.",
            revoked,
            tab.clone(),
            "refuse",
        ),
        case(
            "page-provider-silent",
            "The provider channel is silent or unsynced: not even an action's own request goes through.",
            silent,
            tab.clone(),
            "refuse",
        ),
        case(
            "page-action-window",
            "The action this tab last ran was allowed on this origin a moment ago.",
            on("last_action", acted(ACTION_WINDOW_MS - 1)),
            tab.clone(),
            "let_through",
        ),
        case(
            "page-action-window-over",
            "Ten seconds after dispatch the action covers nothing.",
            on("last_action", acted(ACTION_WINDOW_MS)),
            tab.clone(),
            "ask",
        ),
        case(
            "page-action-window-other-origin",
            "The action was allowed on another origin.",
            with(
                on("last_action", acted(0)),
                &["last_action", "origin"],
                json!(build::ORIGIN),
            ),
            tab.clone(),
            "ask",
        ),
        case(
            "page-action-window-scroll",
            "The last action was a scroll, which the policy allows unasked: a planted request is asked about.",
            with(
                on("last_action", acted(0)),
                &["last_action", "class"],
                json!("read"),
            ),
            tab.clone(),
            "ask",
        ),
        case(
            "page-action-window-other-tab",
            "The action ran in another tab.",
            on("last_action", acted(0)),
            json!({ "tab": "tab-2", "touched": true }),
            "ask",
        ),
        case(
            "page-action-window-worker",
            "A worker the host cannot give a tab is never covered by an action.",
            on("last_action", acted(0)),
            json!({ "touched": true }),
            "ask",
        ),
        case(
            "page-action-window-revoked",
            "A revoke ends the action's window.",
            revoked_in_window,
            tab.clone(),
            "refuse",
        ),
        case(
            "page-redirect-same-origin",
            "A redirect belongs to the request the action covered, even once the window is over.",
            host(),
            redirect(API),
            "let_through",
        ),
        case(
            "page-redirect-other-origin",
            "A redirect to another origin gets its own decision.",
            host(),
            redirect(build::ORIGIN),
            "ask",
        ),
        case(
            "page-gate-open",
            "A person is already being asked about this agent, Identity, origin and class.",
            on("open_gates", json!([gate()])),
            tab.clone(),
            "refuse",
        ),
        case(
            "page-approval",
            "The person approved this request, so the next one that matches uses the approval up.",
            on("approvals", json!([approval()])),
            tab.clone(),
            "use_approval",
        ),
        case(
            "page-approval-while-gate-open",
            "An approval still counts while the person is asked about another URL.",
            approved_while_asked,
            tab.clone(),
            "use_approval",
        ),
    ]);
    for (name, description, key, value) in [
        (
            "page-gate-other-agent",
            "The open gate is another agent's.",
            "agent",
            "codex",
        ),
        (
            "page-gate-other-identity",
            "The open gate is for another Identity.",
            "identity",
            "home",
        ),
        (
            "page-gate-other-origin",
            "The open gate is for another origin.",
            "origin",
            build::ORIGIN,
        ),
        (
            "page-gate-other-class",
            "The open gate is for another class.",
            "class",
            "navigate",
        ),
    ] {
        cases.push(case(
            name,
            description,
            gated(key, json!(value)),
            tab.clone(),
            "ask",
        ));
    }
    for (name, description, key, value) in [
        (
            "page-approval-expired",
            "The approval expires at this instant.",
            "expires_at_ms",
            json!(NOW_MS),
        ),
        (
            "page-approval-other-lease",
            "The approval was given under another lease.",
            "lease_id",
            json!("lease-0"),
        ),
        (
            "page-approval-other-identity",
            "The approval is for another Identity.",
            "identity",
            json!("home"),
        ),
        (
            "page-approval-other-op",
            "The approval is for a WebSocket.",
            "op",
            json!("websocket"),
        ),
        (
            "page-approval-other-class",
            "The approval is for another class.",
            "class",
            json!("navigate"),
        ),
        (
            "page-approval-other-origin",
            "The approval is for another origin.",
            "origin",
            json!(build::ORIGIN),
        ),
        (
            "page-approval-other-url",
            "The approval is for another reported URL.",
            "url",
            json!("https://api.shop.example/"),
        ),
        (
            "page-approval-other-method",
            "The approval is for another method.",
            "method",
            json!("PUT"),
        ),
    ] {
        cases.push(case(
            name,
            description,
            approved(key, value),
            tab.clone(),
            "ask",
        ));
    }
    for (name, description, key, value, outcome) in [
        (
            "page-allow-reused",
            "The provider allowed the same kind of request a moment ago.",
            "op",
            json!("request"),
            "let_through",
        ),
        (
            "page-allow-expired",
            "That decision expires at this instant.",
            "expires_at_ms",
            json!(NOW_MS),
            "ask",
        ),
        (
            "page-allow-other-lease",
            "That decision was under another lease.",
            "lease_id",
            json!("lease-0"),
            "ask",
        ),
        (
            "page-allow-other-identity",
            "That decision was for another Identity.",
            "identity",
            json!("home"),
            "ask",
        ),
        (
            "page-allow-other-op",
            "That decision was for a navigation.",
            "op",
            json!("navigation"),
            "ask",
        ),
        (
            "page-allow-other-class",
            "That decision was for another class.",
            "class",
            json!("navigate"),
            "ask",
        ),
        (
            "page-allow-other-origin",
            "That decision was for another origin.",
            "origin",
            json!(build::ORIGIN),
            "ask",
        ),
        (
            "page-allow-other-initiator",
            "Another site's page asked then.",
            "initiator",
            json!(API),
            "ask",
        ),
    ] {
        let host = on("allows", json!([with(allow(), &[key], value)]));
        cases.push(case(name, description, host, tab.clone(), outcome));
    }
    cases.extend(sockets());
    cases
}

/// New WebSockets the host can stop, and ones it could not.
fn sockets() -> Vec<Case> {
    let tab = json!({ "tab": "tab-1", "touched": true });
    let socket = |name, description, reported: bool, host, source, outcome| {
        let mut descriptor = websocket("https");
        if reported {
            descriptor["reported_only"] = json!(true);
        }
        Case {
            input: Input::json(&descriptor),
            ..case(name, description, host, source, outcome)
        }
    };
    let class = &websocket("https")["class"];
    let asked = with(
        host(),
        &["open_gates"],
        json!([with(gate(), &["class"], class.clone())]),
    );
    let revoked = with(host(), &["driver", "revoked"], json!(true));
    let person = with(host(), &["driver"], json!({ "type": "person" }));
    vec![
        socket(
            "page-websocket-new",
            "The host stopped a new WebSocket, so it is judged like any other request.",
            false,
            host(),
            tab.clone(),
            "ask",
        ),
        socket(
            "page-websocket-new-gate-open",
            "The page tries the WebSocket again while a person decides.",
            false,
            asked.clone(),
            tab.clone(),
            "refuse",
        ),
        socket(
            "page-websocket-reported",
            "The host could not stop it: reported, even with that gate open.",
            true,
            asked,
            tab.clone(),
            "report",
        ),
        socket(
            "page-websocket-reported-revoked",
            "The lease is revoked, but the socket was not stopped, so it is not called refused.",
            true,
            revoked,
            tab.clone(),
            "report",
        ),
        socket(
            "page-websocket-reported-person",
            "A person drove last: their WebSockets are not reported.",
            true,
            person,
            tab,
            "let_through",
        ),
        socket(
            "page-websocket-reported-untouched",
            "No agent ever drove in this tab.",
            true,
            host(),
            json!({ "tab": "tab-9", "touched": false }),
            "let_through",
        ),
    ]
}
