//! Reject fixtures for the login sync channel (SEAM C2, P5); the accept
//! cases and the runners are in sync.rs. Every value is synthetic.

use latch_seam::decode::b64url_encode;
use latch_seam::types::{ErrorTag as E, PayloadType};
use latch_seam::validate::Target::{HostToProvider, ProviderToHost, SyncToExtension, SyncToHost};
use serde_json::{Value, json};

use super::build::signed;
use super::reject::flip_first;
use super::sync::*;
use super::{Case, bytes32, key};

pub fn reject_cases() -> Vec<Case> {
    let ctx = || Some(frame_context(host(), Some("import")));
    let mut flipped = signed("device", PayloadType::Sync, &jar());
    flipped["sig"] = json!(flip_first(flipped["sig"].as_str().unwrap_or_default()));
    let frame_of = |payload: Value| to_host("device", PayloadType::Sync, &payload);
    let reply_of = |payload: Value| to_extension("host", &payload);
    vec![
        no(
            "sync-frame-unknown-key",
            SyncToHost,
            E::AuthUnknownKey,
            "A frame signed by a device key not paired with this host.",
            to_host("other-device", PayloadType::Sync, &jar()),
            ctx(),
        ),
        no(
            "sync-frame-bad-signature",
            SyncToHost,
            E::AuthBadSignature,
            "One bit of the frame's signature flipped.",
            json!({ "type": "frame", "frame": flipped }),
            ctx(),
        ),
        no(
            "sync-frame-wrong-payload-type",
            SyncToHost,
            E::AuthWrongPayloadType,
            "A frame signed as a sync reply.",
            to_host("device", PayloadType::SyncReply, &jar()),
            ctx(),
        ),
        no(
            "sync-frame-seq-zero",
            SyncToHost,
            E::SchemaInvalid,
            "Sequence numbers start at 1.",
            frame_of(with(jar(), |v| v["seq"] = json!(0))),
            ctx(),
        ),
        no(
            "sync-jar-unsealed",
            SyncToHost,
            E::SchemaInvalid,
            "A jar must be sealed.",
            frame_of(with(jar(), |v| {
                v.as_object_mut().map(|o| o.remove("sealed"));
            })),
            ctx(),
        ),
        no(
            "sync-jar-values-in-clear",
            SyncToHost,
            E::SchemaInvalid,
            "A jar carries its values only sealed; any other field is refused.",
            frame_of(with(jar(), |v| {
                v["cookies"] = json!([{ "name": "sid", "value": "synthetic" }])
            })),
            ctx(),
        ),
        no(
            "sync-jar-short-ciphertext",
            SyncToHost,
            E::SchemaInvalid,
            "A ciphertext shorter than its 16-byte tag.",
            frame_of(with(jar(), |v| {
                v["sealed"]["ct"] = json!(b64url_encode(&[7u8; 8]))
            })),
            ctx(),
        ),
        no(
            "sync-frame-unknown-type",
            SyncToHost,
            E::SchemaInvalid,
            "No frame type exports a jar out of the host.",
            frame_of(with(frame("select"), |v| v["type"] = json!("export"))),
            ctx(),
        ),
        no(
            "sync-frame-bad-site",
            SyncToHost,
            E::SchemaInvalid,
            "Site IDs are lower case, as the recipe names them.",
            frame_of(with(frame("select"), |v| v["site"] = json!("Example.com"))),
            ctx(),
        ),
        no(
            "sync-frame-missing",
            SyncToHost,
            E::SchemaInvalid,
            "A frame message without its envelope.",
            json!({ "type": "frame" }),
            None,
        ),
        no(
            "sync-reply-locked-on",
            SyncToExtension,
            E::SchemaInvalid,
            "A state with the switch locked but sync on, which no host holds.",
            reply_of(with(outcome_reply(), |v| {
                v["state"]["locked"] = json!(true)
            })),
            Some(open_context()),
        ),
        no(
            "sync-reply-duplicate-site",
            SyncToExtension,
            E::SchemaInvalid,
            "A state listing one site twice, under two epochs.",
            reply_of(with(outcome_reply(), |v| {
                v["state"]["sites"] = json!([
                    { "site": SITE, "epoch": 3, "selected": true, "recipe_version": 2 },
                    { "site": SITE, "epoch": 4, "selected": false, "recipe_version": 2 },
                ])
            })),
            Some(open_context()),
        ),
        no(
            "sync-reply-unknown-seq",
            SyncToExtension,
            E::MeaningUnknownOperation,
            "A decision on frame 6, which the extension never sent.",
            reply_of(with(outcome_reply(), |v| v["seq"] = json!(6))),
            Some(open_context()),
        ),
        no(
            "sync-reply-other-key",
            SyncToExtension,
            E::MeaningUnknownOperation,
            "A decision meant for another device key.",
            reply_of(with(outcome_reply(), |v| {
                v["key_id"] = json!(kid("other-device"))
            })),
            Some(open_context()),
        ),
        no(
            "sync-reply-unknown-nonce",
            SyncToExtension,
            E::MeaningUnknownOperation,
            "A state answer to a read the extension did not make.",
            reply_of(with(state_reply(), |v| {
                v["nonce"] = json!(b64url_encode(&bytes32("other read")))
            })),
            Some(open_context()),
        ),
        no(
            "sync-reply-stale-state",
            SyncToExtension,
            E::MeaningStaleSequence,
            "A state older than the one the extension last applied.",
            reply_of(with(outcome_reply(), |v| {
                v["state"]["state_seq"] = json!(5)
            })),
            Some(open_context()),
        ),
        no(
            "sync-reply-not-host",
            SyncToExtension,
            E::AuthUnknownKey,
            "A reply signed by a device key, not the host's.",
            to_extension("device", &outcome_reply()),
            Some(open_context()),
        ),
        no(
            "sync-reply-wrong-payload-type",
            SyncToExtension,
            E::AuthWrongPayloadType,
            "A host reply signed as a sync frame.",
            json!({ "type": "reply", "reply": signed("host", PayloadType::Sync, &outcome_reply()) }),
            Some(open_context()),
        ),
        no(
            "sync-member-not-requested",
            ProviderToHost,
            E::MeaningUnknownOperation,
            "A grant for a key the host never asked about.",
            json!({ "type": "member", "member": signed("provider", PayloadType::Member, &with(member(), |v| v["key_id"] = json!(kid("other-device")))) }),
            Some(member_context()),
        ),
        no(
            "sync-member-unknown-key",
            ProviderToHost,
            E::AuthUnknownKey,
            "A grant signed by a key that is not the provider's.",
            json!({ "type": "member", "member": signed("other-provider", PayloadType::Member, &member()) }),
            Some(member_context()),
        ),
        no(
            "sync-member-request-no-label",
            HostToProvider,
            E::SchemaInvalid,
            "A member request must say what the person called the device.",
            json!({
                "type": "member_request",
                "request_id": "mr-1",
                "key": b64url_encode(key("device").verifying_key().as_bytes()),
                "label": "",
            }),
            None,
        ),
    ]
}
