//! Fixtures for the login sync channel (SEAM C2, P5): a paired browser
//! extension's signed sync frames to its relay host, the host's signed
//! replies, and the provider's member grants. Every value is synthetic: the
//! sealed jar is random bytes, not a real HPKE ciphertext.

use ed25519_dalek::VerifyingKey;
use latch_seam::decode::b64url_encode;
use latch_seam::meaning::{
    OpenSync, SYNC_QUEUE_LIMIT_MS, SyncHost, check_member, check_sync_reply, decide_sync,
};
use latch_seam::sign::{key_id, open_as};
use latch_seam::types::{
    Envelope, ErrorTag as E, Member, PayloadType, SyncFrame, SyncOutcome, SyncReply,
};
use latch_seam::validate::Target::{
    self, HostToProvider, ProviderToHost, SyncToExtension, SyncToHost,
};
use serde_json::{Value, json};

use super::build::signed;
use super::{Case, Input, MESSAGE_REFUSED, NOW_MS, bytes32, from, key};

pub(super) const SITE: &str = "example.com";

pub(super) fn kid(label: &str) -> String {
    key_id(&key(label).verifying_key())
}

pub(super) fn x25519(label: &str) -> String {
    b64url_encode(&bytes32(label))
}

/// The host's current sealing key: synthetic bytes, not a real X25519 key.
pub(super) fn sealing_key() -> String {
    x25519("host sealing key")
}

pub(super) fn with(mut v: Value, f: impl FnOnce(&mut Value)) -> Value {
    f(&mut v);
    v
}

/// A jar for the site, sealed to the current key under the current epoch
/// and recipe, exported a minute ago: the host imports it.
pub(super) fn jar() -> Value {
    let mut ct = bytes32("sealed jar").to_vec();
    ct.extend_from_slice(&bytes32("sealed jar tag")[..16]);
    json!({
        "type": "jar",
        "seq": 5,
        "logouts": 1,
        "site": SITE,
        "epoch": 3,
        "recipe_version": 2,
        "sealing_key": sealing_key(),
        "exported_at_ms": NOW_MS - 60_000,
        "replace": false,
        "sealed": { "enc": x25519("hpke enc"), "ct": b64url_encode(&ct) },
    })
}

pub(super) fn frame(kind: &str) -> Value {
    let mut v = json!({ "type": kind, "seq": 5, "logouts": 1, "site": SITE });
    if kind != "logout" {
        v["epoch"] = json!(3);
    }
    v
}

/// What the host knows: the key is a member it last heard seq 4 from; sync
/// is on and the host current; recipe versions 1 and 2; the site at epoch
/// 3, selected, with no valid session in the host's browser.
pub(super) fn host() -> Value {
    json!({
        "member": true,
        "last_seq": 4,
        "logouts": 1,
        "sync_on": true,
        "current": true,
        "checking": false,
        "sealing_key": sealing_key(),
        "recipe_versions": [1, 2],
        "epoch": 3,
        "selected": true,
        "valid_session": false,
    })
}

pub(super) fn to_host(signer: &str, payload_type: PayloadType, payload: &Value) -> Value {
    json!({ "type": "frame", "frame": signed(signer, payload_type, payload) })
}

pub(super) fn frame_context(host: Value, outcome: Option<&str>) -> Value {
    json!({ "keys": ["device"], "sync_host": host, "outcome": outcome })
}

/// A frame from the device key the host decides, and the outcome it must
/// reach.
pub(super) fn decided(
    name: &'static str,
    description: &'static str,
    payload: Value,
    host: Value,
    outcome: Option<&str>,
) -> Case {
    Case {
        name,
        message: SyncToHost,
        description,
        input: Input::json(&to_host("device", PayloadType::Sync, &payload)),
        context: Some(frame_context(host, outcome)),
        reject: None,
    }
}

pub(super) fn plain(
    name: &'static str,
    message: Target,
    description: &'static str,
    v: Value,
) -> Case {
    Case {
        name,
        message,
        description,
        input: Input::json(&v),
        context: None,
        reject: None,
    }
}

pub(super) fn no(
    name: &'static str,
    message: Target,
    tag: E,
    description: &'static str,
    v: Value,
    context: Option<Value>,
) -> Case {
    Case {
        name,
        message,
        description,
        input: Input::json(&v),
        context,
        reject: Some((tag, MESSAGE_REFUSED)),
    }
}

/// The host's state as the device key reads it.
pub(super) fn state(state_seq: u64) -> Value {
    json!({
        "state_seq": state_seq,
        "sync": "on",
        "locked": false,
        "sealing_key": sealing_key(),
        "membership": "member",
        "last_seq": 5,
        "logouts": 1,
        "sites": [{ "site": SITE, "epoch": 3, "selected": true, "recipe_version": 2 }],
    })
}

pub(super) fn outcome_reply() -> Value {
    json!({ "type": "outcome", "key_id": kid("device"), "seq": 5, "outcome": "import", "state": state(7) })
}

pub(super) fn state_reply() -> Value {
    json!({ "type": "state", "key_id": kid("device"), "nonce": b64url_encode(&bytes32("state read")), "state": state(7) })
}

pub(super) fn to_extension(signer: &str, payload: &Value) -> Value {
    json!({ "type": "reply", "reply": signed(signer, PayloadType::SyncReply, payload) })
}

/// The extension has frame 5 and one state read open, and last applied
/// state 6.
pub(super) fn open_context() -> Value {
    json!({
        "keys": ["host"],
        "open": {
            "key_id": kid("device"),
            "seqs": [5],
            "nonces": [b64url_encode(&bytes32("state read"))],
            "state_seq": 6,
        },
    })
}

pub(super) fn member() -> Value {
    json!({ "type": "member", "key_id": kid("device"), "granted_at_ms": NOW_MS - 1_000 })
}

pub(super) fn member_context() -> Value {
    json!({ "keys": ["provider"], "requested": [kid("device")] })
}

pub fn accept_cases() -> Vec<Case> {
    let h = host;
    let set = |f: fn(&mut Value)| with(host(), f);
    vec![
        decided(
            "sync-jar-import",
            "A jar sealed to the current key, under the current epoch and a known recipe, for a selected site with no valid session: the host imports it.",
            jar(),
            h(),
            Some("import"),
        ),
        decided(
            "sync-jar-kept",
            "The host's browser holds a valid session and the person did not ask to replace it: it stays.",
            jar(),
            set(|v| v["valid_session"] = json!(true)),
            Some("kept"),
        ),
        decided(
            "sync-jar-replace",
            "The person asked to replace the host's valid session: the host imports the jar.",
            with(jar(), |v| v["replace"] = json!(true)),
            set(|v| v["valid_session"] = json!(true)),
            Some("import"),
        ),
        decided(
            "sync-jar-expired",
            "A jar exported one millisecond more than 24 hours ago is too old to import.",
            with(jar(), |v| {
                v["exported_at_ms"] = json!(NOW_MS - SYNC_QUEUE_LIMIT_MS - 1)
            }),
            h(),
            Some("expired"),
        ),
        decided(
            "sync-jar-queue-limit",
            "A jar exported exactly 24 hours ago is still imported.",
            with(jar(), |v| {
                v["exported_at_ms"] = json!(NOW_MS - SYNC_QUEUE_LIMIT_MS)
            }),
            h(),
            Some("import"),
        ),
        decided(
            "sync-jar-not-selected",
            "No member has selected the site under its epoch: the jar is not imported.",
            jar(),
            set(|v| v["selected"] = json!(false)),
            Some("not_selected"),
        ),
        decided(
            "sync-jar-stale-epoch",
            "The site was deleted from sync after the extension read epoch 3: a jar under the old epoch is refused.",
            jar(),
            set(|v| v["epoch"] = json!(4)),
            Some("stale_epoch"),
        ),
        decided(
            "sync-jar-unknown-recipe",
            "The jar follows recipe version 2, which the host does not have.",
            jar(),
            set(|v| v["recipe_versions"] = json!([1])),
            Some("unknown_recipe"),
        ),
        decided(
            "sync-jar-stale-host-key",
            "The host rotated its sealing key after the extension sealed the jar.",
            jar(),
            set(|v| v["sealing_key"] = json!(x25519("next host sealing key"))),
            Some("stale_host_key"),
        ),
        decided(
            "sync-jar-busy",
            "An import of the site is being checked: the jar waits.",
            jar(),
            set(|v| v["checking"] = json!(true)),
            Some("busy"),
        ),
        decided(
            "sync-jar-unavailable",
            "The host could not admit an agent operation now, so it imports nothing.",
            jar(),
            set(|v| v["current"] = json!(false)),
            Some("unavailable"),
        ),
        decided(
            "sync-jar-sync-off",
            "The sync switch is off: the host refuses the jar.",
            jar(),
            set(|v| v["sync_on"] = json!(false)),
            Some("sync_off"),
        ),
        decided(
            "sync-jar-replay",
            "Sequence number 5 again after the host saw 5: a replay.",
            jar(),
            set(|v| v["last_seq"] = json!(5)),
            Some("replay"),
        ),
        decided(
            "sync-jar-replay-before-off",
            "A replayed jar is a replay whatever the switch says.",
            jar(),
            set(|v| {
                v["last_seq"] = json!(9);
                v["sync_on"] = json!(false);
            }),
            Some("replay"),
        ),
        decided(
            "sync-jar-below-logout",
            "A jar carrying logout count 1 after the key sent logout 2 was made before that logout: a replay, whatever its sequence number.",
            jar(),
            set(|v| v["logouts"] = json!(2)),
            Some("replay"),
        ),
        decided(
            "sync-jar-not-member",
            "The key is paired but its membership is not granted, or its removal is applied.",
            jar(),
            set(|v| v["member"] = json!(false)),
            Some("not_member"),
        ),
        // Each outcome wins over the next one in SyncOutcome's order when
        // both apply.
        decided(
            "sync-order-not-member-replay",
            "A removed key's replayed jar: not a member comes first.",
            jar(),
            set(|v| {
                v["member"] = json!(false);
                v["last_seq"] = json!(5);
            }),
            Some("not_member"),
        ),
        decided(
            "sync-order-below-logout-off",
            "A fresh sequence number, but a logout count below the key's last logout, with sync off: a replay.",
            jar(),
            set(|v| {
                v["logouts"] = json!(2);
                v["sync_on"] = json!(false);
            }),
            Some("replay"),
        ),
        decided(
            "sync-order-off-unavailable",
            "Sync off and the host not current: sync off comes first.",
            jar(),
            set(|v| {
                v["sync_on"] = json!(false);
                v["current"] = json!(false);
            }),
            Some("sync_off"),
        ),
        decided(
            "sync-order-unavailable-busy",
            "Not current and an import being checked: unavailable comes first.",
            jar(),
            set(|v| {
                v["current"] = json!(false);
                v["checking"] = json!(true);
            }),
            Some("unavailable"),
        ),
        decided(
            "sync-order-busy-stale-key",
            "An import being checked and a retired sealing key: busy comes first.",
            jar(),
            set(|v| {
                v["checking"] = json!(true);
                v["sealing_key"] = json!(x25519("next host sealing key"));
            }),
            Some("busy"),
        ),
        decided(
            "sync-order-stale-key-recipe",
            "A retired sealing key and a recipe version the host lacks: stale host key comes first.",
            jar(),
            set(|v| {
                v["sealing_key"] = json!(x25519("next host sealing key"));
                v["recipe_versions"] = json!([1]);
            }),
            Some("stale_host_key"),
        ),
        decided(
            "sync-order-recipe-epoch",
            "A recipe version the host lacks under an ended epoch: unknown recipe comes first.",
            jar(),
            set(|v| {
                v["recipe_versions"] = json!([1]);
                v["epoch"] = json!(4);
            }),
            Some("unknown_recipe"),
        ),
        decided(
            "sync-order-epoch-not-selected",
            "An ended epoch and the site not selected: stale epoch comes first.",
            jar(),
            set(|v| {
                v["epoch"] = json!(4);
                v["selected"] = json!(false);
            }),
            Some("stale_epoch"),
        ),
        decided(
            "sync-order-not-selected-expired",
            "The site not selected and the jar too old: not selected comes first.",
            with(jar(), |v| {
                v["exported_at_ms"] = json!(NOW_MS - SYNC_QUEUE_LIMIT_MS - 1)
            }),
            set(|v| v["selected"] = json!(false)),
            Some("not_selected"),
        ),
        decided(
            "sync-order-expired-kept",
            "A jar too old, with a valid session in the host's browser: expired comes first.",
            with(jar(), |v| {
                v["exported_at_ms"] = json!(NOW_MS - SYNC_QUEUE_LIMIT_MS - 1)
            }),
            set(|v| v["valid_session"] = json!(true)),
            Some("expired"),
        ),
        decided(
            "sync-logout",
            "A sign-out on the device: the host deletes what came from this device with a lower logout count.",
            frame("logout"),
            h(),
            Some("logout"),
        ),
        decided(
            "sync-logout-any-state",
            "A logout needs only a paired key: it applies with sync off, the key removed and its sequence number old.",
            frame("logout"),
            set(|v| {
                v["member"] = json!(false);
                v["sync_on"] = json!(false);
                v["last_seq"] = json!(9);
                v["current"] = json!(false);
            }),
            Some("logout"),
        ),
        decided(
            "sync-select",
            "The person selected the site for sync under the current epoch.",
            frame("select"),
            h(),
            Some("select"),
        ),
        decided(
            "sync-select-while-checking",
            "A select is decided while an import of the site is being checked.",
            frame("select"),
            set(|v| v["checking"] = json!(true)),
            Some("select"),
        ),
        decided(
            "sync-select-sync-off",
            "With sync off the host refuses a select, so nothing selected while off loads later.",
            frame("select"),
            set(|v| v["sync_on"] = json!(false)),
            Some("sync_off"),
        ),
        decided(
            "sync-select-no-recipe",
            "The host has no recipe for the site.",
            frame("select"),
            set(|v| v["recipe_versions"] = json!([])),
            Some("unknown_recipe"),
        ),
        decided(
            "sync-delete",
            "The person deleted the site from sync under the current epoch.",
            frame("delete"),
            h(),
            Some("delete"),
        ),
        decided(
            "sync-delete-any-seq-off",
            "A delete applies by its epoch, whatever its sequence number and the switch.",
            frame("delete"),
            set(|v| {
                v["last_seq"] = json!(9);
                v["sync_on"] = json!(false);
            }),
            Some("delete"),
        ),
        decided(
            "sync-delete-no-recipe",
            "A delete applies after the host lost the site's recipe: the tombstone does not need one.",
            frame("delete"),
            set(|v| v["recipe_versions"] = json!([])),
            Some("delete"),
        ),
        decided(
            "sync-delete-stale-epoch",
            "A delete under an epoch already ended changes nothing.",
            frame("delete"),
            set(|v| v["epoch"] = json!(4)),
            Some("stale_epoch"),
        ),
        decided(
            "sync-delete-busy",
            "A delete while an import of the site is being checked waits; the extension resends it.",
            frame("delete"),
            set(|v| v["checking"] = json!(true)),
            Some("busy"),
        ),
        decided(
            "sync-state-read",
            "A state read decides nothing.",
            json!({ "type": "state", "nonce": b64url_encode(&bytes32("state read")) }),
            h(),
            None,
        ),
        plain(
            "sync-host-error",
            SyncToHost,
            "The extension refused a reply from the host.",
            json!({ "type": "error", "tag": "auth.bad_signature" }),
        ),
        Case {
            name: "sync-reply-outcome",
            message: SyncToExtension,
            description: "The host's signed decision on frame 5, with its newer state.",
            input: Input::json(&to_extension("host", &outcome_reply())),
            context: Some(open_context()),
            reject: None,
        },
        Case {
            name: "sync-reply-state",
            message: SyncToExtension,
            description: "The host's signed answer to an open state read.",
            input: Input::json(&to_extension("host", &state_reply())),
            context: Some(open_context()),
            reject: None,
        },
        plain(
            "sync-extension-error",
            SyncToExtension,
            "The host refused a frame before deciding it.",
            json!({ "type": "error", "tag": "auth.unknown_key" }),
        ),
        Case {
            name: "sync-member",
            message: ProviderToHost,
            description: "The provider grants membership to a device key the host asked about.",
            input: Input::json(
                &json!({ "type": "member", "member": signed("provider", PayloadType::Member, &member()) }),
            ),
            context: Some(member_context()),
            reject: None,
        },
        plain(
            "sync-member-request",
            HostToProvider,
            "The host asks the provider to grant a newly paired device key.",
            json!({
                "type": "member_request",
                "request_id": "mr-1",
                "key": b64url_encode(key("device").verifying_key().as_bytes()),
                "label": "Work laptop",
            }),
        ),
    ]
}

/// A sync frame opened with the paired device keys and decided against the
/// host state the fixture gives; the outcome must be the one it names.
pub fn run_frame(
    envelope: &Envelope,
    ctx: &Value,
    trusted: &[VerifyingKey],
    now_ms: u64,
) -> Result<(), E> {
    let frame: SyncFrame = open_as(envelope, trusted, PayloadType::Sync, Target::SyncFrame)?;
    let h = &ctx["sync_host"];
    let flag = |k: &str| h[k].as_bool().expect("flag");
    let versions: Vec<u64> = from(&h["recipe_versions"]);
    let host = SyncHost {
        member: flag("member"),
        last_seq: h["last_seq"].as_u64().expect("last_seq"),
        logouts: h["logouts"].as_u64().expect("logouts"),
        sync_on: flag("sync_on"),
        current: flag("current"),
        checking: flag("checking"),
        sealing_key: h["sealing_key"].as_str().expect("sealing_key"),
        recipe_versions: &versions,
        epoch: h["epoch"].as_u64().expect("epoch"),
        selected: flag("selected"),
        valid_session: flag("valid_session"),
        now_ms,
    };
    let want: Option<SyncOutcome> = from(&ctx["outcome"]);
    assert_eq!(decide_sync(&frame, &host), want, "sync outcome");
    Ok(())
}

/// A host reply opened with the host key and checked against what the
/// extension has open.
pub fn run_reply(envelope: &Envelope, ctx: &Value, trusted: &[VerifyingKey]) -> Result<(), E> {
    let reply: SyncReply = open_as(envelope, trusted, PayloadType::SyncReply, Target::SyncReply)?;
    let o = &ctx["open"];
    let seqs: Vec<u64> = from(&o["seqs"]);
    let nonces: Vec<String> = from(&o["nonces"]);
    let nonces: Vec<&str> = nonces.iter().map(String::as_str).collect();
    check_sync_reply(
        &reply,
        &OpenSync {
            key_id: o["key_id"].as_str().expect("key_id"),
            seqs: &seqs,
            nonces: &nonces,
            state_seq: o["state_seq"].as_u64().expect("state_seq"),
        },
    )
}

/// A member grant opened with the provider key and checked against the keys
/// the host asked about.
pub fn run_member(envelope: &Envelope, ctx: &Value, trusted: &[VerifyingKey]) -> Result<(), E> {
    let member: Member = open_as(envelope, trusted, PayloadType::Member, Target::Member)?;
    let requested: Vec<String> = from(&ctx["requested"]);
    let requested: Vec<&str> = requested.iter().map(String::as_str).collect();
    check_member(&member, &requested)
}
