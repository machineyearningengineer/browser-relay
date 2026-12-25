//! More rejected fixtures: sanitized URLs, page-initiated operations,
//! capability binding and session leases.

use latch_seam::types::{ErrorTag as E, PayloadType};
use latch_seam::validate::Target::{Approval, Decision, Descriptor, Handshake, SessionLease};
use serde_json::json;

use latch_seam::decode::b64url_encode;

use super::build::{self, Auth};
use super::reject::{auth, auth_msg, env, value, with, without};
use super::{CLOSED, Case, Input, NOW_MS, bytes32};

pub fn cases() -> Vec<Case> {
    let action = build::action();
    let page = build::page();
    let url = |u: &str| with(action.clone(), &["url"], json!(u));
    let at = |origin: &str| {
        let moved = with(action.clone(), &["origin"], json!(origin));
        with(moved, &["url"], json!(format!("{origin}/checkout")))
    };

    let base = Auth::new("unix");
    let mut stripped = base.context();
    stripped["hello"]["capabilities"] = json!(["seam.core"]);
    let mut malformed = Auth::new("unix");
    malformed.lease = with(base.lease.clone(), &["identities"], json!([]));
    let mut outlives = Auth::new("unix");
    outlives.lease = build::lease_with_parent_expiry(NOW_MS + 3_600_000 - 1);
    let driver_changed = build::page_held_later(build::EPOCH + 1);
    let sd = |d: &serde_json::Value| build::signed("provider", PayloadType::Decision, d);
    let sa = |a: &serde_json::Value| build::signed("provider", PayloadType::Approval, a);
    let mut unix_valued = Auth::new("unix");
    unix_valued.proof_binding_value = bytes32("exporter").to_vec();
    let mut unix_valued_ctx = unix_valued.context();
    unix_valued_ctx["hello"]["binding_value"] = json!(b64url_encode(&bytes32("exporter")));
    let mut tls_empty = Auth::new("tls-exporter");
    tls_empty.proof_binding_value = vec![];
    let mut tls_empty_ctx = tls_empty.context();
    tls_empty_ctx["hello"]["binding_value"] = json!("");
    let handshake = |name, description, a: &Auth, ctx| Case {
        name,
        message: Handshake,
        description,
        input: Input::json(&a.message()),
        context: Some(ctx),
        reject: Some((E::AuthBadSignature, CLOSED)),
    };

    vec![
        value(
            "descriptor-url-userinfo",
            Descriptor,
            E::SchemaInvalid,
            "A URL with userinfo: credentials never reach policy.",
            url("https://user:secret@shop.example/checkout"),
        ),
        value(
            "descriptor-url-query",
            Descriptor,
            E::SchemaInvalid,
            "A URL with a query: the relay strips it before reporting.",
            url("https://shop.example/callback?access_token=TEST"),
        ),
        value(
            "descriptor-url-fragment",
            Descriptor,
            E::SchemaInvalid,
            "A URL with a fragment: the relay strips it before reporting.",
            url("https://shop.example/callback#access_token=TEST"),
        ),
        value(
            "descriptor-url-path-parameter",
            Descriptor,
            E::SchemaInvalid,
            "A URL with a path parameter, where session IDs travel.",
            url("https://shop.example/checkout;jsessionid=TEST"),
        ),
        value(
            "descriptor-action-url-other-origin",
            Descriptor,
            E::SchemaInvalid,
            "An action whose URL is not at its origin: policy would judge the wrong site.",
            url("https://elsewhere.example/checkout"),
        ),
        value(
            "descriptor-url-origin-prefix",
            Descriptor,
            E::SchemaInvalid,
            "A host that merely starts with the origin's host is another origin.",
            url("https://shop.example.evil/checkout"),
        ),
        value(
            "descriptor-url-default-port",
            Descriptor,
            E::SchemaInvalid,
            "Default ports are omitted on both sides, so one spelling of the same origin fails closed.",
            url("https://shop.example:443/checkout"),
        ),
        value(
            "descriptor-page-url-other-origin",
            Descriptor,
            E::SchemaInvalid,
            "A page request whose destination is not its origin, as after a redirect the producer missed.",
            with(
                page.clone(),
                &["url"],
                json!("https://elsewhere.example/submit"),
            ),
        ),
        value(
            "descriptor-page-websocket-wss",
            Descriptor,
            E::SchemaInvalid,
            "A WebSocket is reported by its handshake URL: https, not wss.",
            with(
                with(page.clone(), &["op"], json!("websocket")),
                &["url"],
                json!("wss://api.shop.example/live"),
            ),
        ),
        value(
            "descriptor-origin-default-port",
            Descriptor,
            E::SchemaInvalid,
            "A default port spelled on both sides: browsers omit it, so a decision for the canonical origin would never match.",
            at("https://shop.example:443"),
        ),
        value(
            "descriptor-origin-port-out-of-range",
            Descriptor,
            E::SchemaInvalid,
            "Ports stop at 65535.",
            at("https://shop.example:65536"),
        ),
        value(
            "descriptor-origin-port-leading-zero",
            Descriptor,
            E::SchemaInvalid,
            "A port has no leading zeros.",
            at("https://shop.example:08443"),
        ),
        value(
            "descriptor-origin-ipv6-malformed",
            Descriptor,
            E::SchemaInvalid,
            "Not an IPv6 address.",
            at("https://[:::]"),
        ),
        value(
            "descriptor-origin-ipv6-uncompressed",
            Descriptor,
            E::SchemaInvalid,
            "An IPv6 address has one spelling: compressed, without leading zeros.",
            at("https://[0:0:0:0:0:0:0:1]"),
        ),
        value(
            "descriptor-origin-ipv4-shorthand",
            Descriptor,
            E::SchemaInvalid,
            "A host ending in a number is IPv4 to a browser and is written as four decimal octets.",
            at("https://127.1"),
        ),
        value(
            "descriptor-page-initiator-default-port",
            Descriptor,
            E::SchemaInvalid,
            "The initiator is an origin too, and canonical.",
            with(
                page.clone(),
                &["initiator"],
                json!("https://shop.example:443"),
            ),
        ),
        value(
            "descriptor-page-websocket-blank",
            Descriptor,
            E::SchemaInvalid,
            "A WebSocket always has a handshake URL, never about:blank.",
            with(
                with(page.clone(), &["op"], json!("websocket")),
                &["url"],
                json!("about:blank"),
            ),
        ),
        value(
            "descriptor-page-request-reported",
            Descriptor,
            E::SchemaInvalid,
            "A request can always be stopped, so only a WebSocket is reported_only.",
            with(page.clone(), &["reported_only"], json!(true)),
        ),
        value(
            "descriptor-page-websocket-reported-false",
            Descriptor,
            E::SchemaInvalid,
            "reported_only is absent or true.",
            with(
                with(page.clone(), &["op"], json!("websocket")),
                &["reported_only"],
                json!(false),
            ),
        ),
        value(
            "decision-origin-default-port",
            Decision,
            E::SchemaInvalid,
            "A decision's origin is canonical, as the descriptor's is.",
            with(
                build::decision(json!({ "type": "allow" })),
                &["origin"],
                json!("https://shop.example:443"),
            ),
        ),
        value(
            "approval-origin-default-port",
            Approval,
            E::SchemaInvalid,
            "An approval's origin is canonical, as the descriptor's is.",
            with(
                build::approval(),
                &["origin"],
                json!("https://shop.example:443"),
            ),
        ),
        value(
            "descriptor-url-uppercase-host",
            Descriptor,
            E::SchemaInvalid,
            "Hosts are reported in lowercase, so one host has one spelling.",
            url("https://Shop.example/checkout"),
        ),
        value(
            "descriptor-page-without-ticket",
            Descriptor,
            E::SchemaInvalid,
            "A page-initiated request carries the current driver's ticket.",
            without(page, "ticket"),
        ),
        value(
            "descriptor-observe-snapshot",
            Descriptor,
            E::SchemaInvalid,
            "Page content is never an observe descriptor, which gets no decision.",
            json!({
                "type": "observe", "identity": "work", "lease_id": "lease-1", "op": "snapshot", "connection_id": "conn-3", "at_ms": NOW_MS,
            }),
        ),
        auth_msg(
            "auth-capabilities-changed",
            E::AuthBadSignature,
            "The auth frame's capabilities changed after the session key signed them.",
            &base,
            with(base.message(), &["capabilities"], json!(["seam.money"])),
        ),
        Case {
            name: "auth-hello-capabilities-stripped",
            message: Handshake,
            description: "The relay host offered fewer capabilities than the client saw in hello: the proof covers the hello the client answered.",
            input: Input::json(&base.message()),
            context: Some(stripped),
            reject: Some((E::AuthBadSignature, CLOSED)),
        },
        handshake(
            "auth-binding-unix-with-value",
            "A Unix-socket binding carries no value, even when the proof signs one.",
            &unix_valued,
            unix_valued_ctx,
        ),
        handshake(
            "auth-binding-tls-exporter-empty",
            "A TLS exporter binding is 32 bytes; an empty one would bind nothing.",
            &tls_empty,
            tls_empty_ctx,
        ),
        auth(
            "auth-lease-schema-invalid",
            E::SchemaInvalid,
            "A correctly signed lease that names no identity still fails the schema.",
            &malformed,
        ),
        auth(
            "auth-lease-outlives-parent",
            E::SchemaInvalid,
            "A correctly signed lease that expires after its parent.",
            &outlives,
        ),
        value(
            "session-lease-outlives-parent",
            SessionLease,
            E::SchemaInvalid,
            "A lease never outlives its parent, here by the smallest step.",
            build::lease_with_parent_expiry(NOW_MS + 3_600_000 - 1),
        ),
        value(
            "session-lease-parent-expiry-without-parent",
            SessionLease,
            E::SchemaInvalid,
            "A parent's expiry means nothing without the parent it belongs to.",
            without(
                build::lease_with_parent_expiry(NOW_MS + 3_600_000),
                "parent_lease_id",
            ),
        ),
        value(
            "session-lease-no-identities",
            SessionLease,
            E::SchemaInvalid,
            "A lease covers at least one identity.",
            with(
                build::lease(&["act"], "session"),
                &["identities"],
                json!([]),
            ),
        ),
        value(
            "session-lease-duplicate-scopes",
            SessionLease,
            E::SchemaInvalid,
            "Scopes are a set.",
            build::lease(&["act", "act"], "session"),
        ),
        value(
            "session-lease-unknown-scope",
            SessionLease,
            E::SchemaInvalid,
            "The scope set is closed.",
            build::lease(&["admin"], "session"),
        ),
        value(
            "session-lease-bad-key",
            SessionLease,
            E::SchemaInvalid,
            "A session key is 32 bytes.",
            with(
                build::lease(&["act"], "session"),
                &["session_key"],
                json!("AAAA"),
            ),
        ),
        env(
            "envelope-decision-page-driver-changed",
            E::MeaningStaleEpoch,
            "A gate for a page-initiated request is void once another agent or a person takes control, or the lease is revoked.",
            sd(&build::page_decision()),
            build::envelope_context("decision", driver_changed.clone(), &[]),
        ),
        env(
            "envelope-approval-page-driver-changed",
            E::MeaningStaleEpoch,
            "An approval for a page-initiated request is void once another agent or a person takes control, or the lease is revoked.",
            sa(&build::page_approval()),
            build::envelope_context("approval", driver_changed, &[]),
        ),
        env(
            "envelope-decision-page-future-epoch",
            E::MeaningStaleEpoch,
            "A decision for a page-initiated request in an epoch that has not begun.",
            sd(&with(
                build::page_decision(),
                &["epoch"],
                json!(build::EPOCH + 1),
            )),
            build::envelope_context("decision", build::page_held(), &[]),
        ),
        env(
            "envelope-decision-page-stale-ticket",
            E::MeaningStaleTicket,
            "A decision for a page-initiated request with another ticket than its descriptor's.",
            sd(&with(build::page_decision(), &["ticket"], json!("t-4-20"))),
            build::envelope_context("decision", build::page_held(), &[]),
        ),
    ]
}
