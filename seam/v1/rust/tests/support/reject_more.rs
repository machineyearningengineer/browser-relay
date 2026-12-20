//! More rejected fixtures: sanitized URLs, page-initiated operations,
//! capability binding and session leases.

use latch_seam::types::{ErrorTag as E, PayloadType};
use latch_seam::validate::Target::{Descriptor, Handshake, SessionLease};
use serde_json::json;

use latch_seam::decode::b64url_encode;

use super::build::{self, Auth};
use super::reject::{auth, auth_msg, env, value, with, without};
use super::{CLOSED, Case, Input, bytes32};

pub fn cases() -> Vec<Case> {
    let action = build::action();
    let page = build::page();
    let url = |u: &str| with(action.clone(), &["url"], json!(u));

    let base = Auth::new("unix");
    let mut stripped = base.context();
    stripped["hello"]["capabilities"] = json!(["seam.core"]);
    let mut malformed = Auth::new("unix");
    malformed.lease = with(base.lease.clone(), &["identities"], json!([]));
    let driver_changed = with(build::page_held(), &["ticket"], json!("t-4-20"));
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
            E::MeaningStaleTicket,
            "A gate for a page-initiated request is void once the driver changes.",
            sd(&build::page_decision()),
            build::envelope_context("decision", driver_changed.clone(), &[]),
        ),
        env(
            "envelope-approval-page-driver-changed",
            E::MeaningStaleTicket,
            "An approval for a page-initiated request is void once the driver changes.",
            sa(&build::page_approval()),
            build::envelope_context("approval", driver_changed, &[]),
        ),
    ]
}
