//! Provider-channel reject cases for messages after welcome, and the agent
//! handshake's two-fault precedence cases.

use latch_seam::types::{ErrorTag as E, PayloadType, Scope};
use latch_seam::validate::Target::{
    DispatchAck, Handshake, Heartbeat, HostToProvider, ProviderToHost, Receipt, Revoke,
};
use serde_json::{Value, json};

use super::build::{self, Auth, EPOCH, OPERATION};
use super::provider::{
    REVOCATION_SEQ, ack_message, channel_context, dispatch_ack, heartbeat, heartbeat_message,
    hello, intent_context, kept, lease_revoke, ledger_context, no, pending_context, query_context,
    revocation_context, revoke, revoke_message, signed, sync_context,
};
use super::reject::{auth, flip_first, value, with, without};
use super::{
    CLOSED, Case, Input, MESSAGE_REFUSED, NOW_MS, OPERATION_REFUSED, REVOCATION_SYNC, bytes32,
};

/// The relay host's state after refusing a provider message: a sequence gap
/// means it has missed revocation entries and must sync first.
fn host_state(tag: E) -> &'static str {
    if tag == E::MeaningSequenceGap {
        REVOCATION_SYNC
    } else {
        MESSAGE_REFUSED
    }
}

pub fn message_rejects() -> Vec<Case> {
    let ack = |a: &Value| ack_message(signed("provider", PayloadType::DispatchAck, a));
    let ack_no = |name, tag, description, a: Value| {
        no(
            name,
            ProviderToHost,
            tag,
            description,
            a,
            intent_context(),
            OPERATION_REFUSED,
        )
    };
    let hb = |hb: &Value| heartbeat_message(signed("provider", PayloadType::Heartbeat, hb));
    let hb_no = |name, tag, description, m: Value| {
        no(
            name,
            ProviderToHost,
            tag,
            description,
            m,
            channel_context(7, REVOCATION_SEQ, REVOCATION_SEQ),
            host_state(tag),
        )
    };
    let rv = |r: &Value| revoke_message(signed("provider", PayloadType::Revoke, r));
    let rv_no = |name, tag, description, m: Value| {
        no(
            name,
            ProviderToHost,
            tag,
            description,
            m,
            revocation_context(REVOCATION_SEQ, REVOCATION_SEQ),
            host_state(tag),
        )
    };
    let revocations = |entries: Vec<Value>, latest: u64| {
        json!({
            "type": "revocations",
            "revokes": entries.iter().map(|r| signed("provider", PayloadType::Revoke, r)).collect::<Vec<_>>(),
            "latest_seq": latest,
        })
    };
    let answer = |query_id: &str, receipts: Vec<Value>, missing: &[&str]| json!({ "type": "receipt_answer", "query_id": query_id, "receipts": receipts, "pending": [], "missing": missing });
    let mut other_approval = build::receipt(json!({ "type": "done" }));
    other_approval["approval_id"] = json!("apr-2");
    let mut described = build::action();
    let mut flipped_hb = signed(
        "provider",
        PayloadType::Heartbeat,
        &heartbeat(8, REVOCATION_SEQ),
    );
    flipped_hb["sig"] = json!(flip_first(flipped_hb["sig"].as_str().unwrap_or_default()));
    let mut flipped_rv = signed("provider", PayloadType::Revoke, &lease_revoke(3));
    flipped_rv["sig"] = json!(flip_first(flipped_rv["sig"].as_str().unwrap_or_default()));
    described["url"] = json!("https://evil.example/checkout");
    let mut flipped_approval = signed("provider", PayloadType::Approval, &build::approval());
    flipped_approval["sig"] = json!(flip_first(
        flipped_approval["sig"].as_str().unwrap_or_default()
    ));
    let mut unattributed = build::action();
    if let Some(d) = unattributed.as_object_mut() {
        d.remove("lease_id");
    }
    let receipt_with = |approval: &str| {
        let mut r = build::receipt(json!({ "type": "done" }));
        r["approval_id"] = json!(approval);
        json!({ "type": "receipt", "receipt": r })
    };
    let ids: Vec<String> = (0..257).map(|i| format!("op-{i}")).collect();
    vec![
        value(
            "provider-describe-url-other-origin",
            HostToProvider,
            E::SchemaInvalid,
            "A forwarded descriptor gets the same origin checks as one on its own.",
            json!({ "type": "describe", "descriptor": described }),
        ),
        value(
            "provider-describe-caller-unknown-key",
            HostToProvider,
            E::SchemaInvalid,
            "Only allowlisted caller metadata keys are forwarded; the relay host drops the rest before sending.",
            json!({ "type": "describe", "descriptor": with(build::action(), &["caller"], json!({ "org.job-harness/job-id": "job-3" })) }),
        ),
        value(
            "provider-describe-caller-tag-invalid",
            HostToProvider,
            E::SchemaInvalid,
            "A caller tag is a short token, never free text.",
            json!({ "type": "describe", "descriptor": with(build::action(), &["caller"], json!({ "org.job-harness/acp-session": "see https://x.example/a b" })) }),
        ),
        value(
            "provider-message-hello",
            ProviderToHost,
            E::SchemaInvalid,
            "A handshake frame after welcome is refused.",
            hello("unix"),
        ),
        value(
            "provider-receipt-query-too-many",
            ProviderToHost,
            E::SchemaInvalid,
            "257 operation IDs is over the 256 limit.",
            json!({ "type": "receipt_query", "query_id": "q-1", "operation_ids": ids }),
        ),
        ack_no(
            "provider-dispatch-ack-unknown-key",
            E::AuthUnknownKey,
            "An ack signed by a provider the relay host never paired with.",
            ack_message(signed(
                "other-provider",
                PayloadType::DispatchAck,
                &dispatch_ack(),
            )),
        ),
        ack_no(
            "provider-dispatch-ack-wrong-payload-type",
            E::AuthWrongPayloadType,
            "A valid heartbeat envelope offered as an ack.",
            ack_message(signed(
                "provider",
                PayloadType::Heartbeat,
                &heartbeat(8, REVOCATION_SEQ),
            )),
        ),
        ack_no(
            "provider-dispatch-ack-refused-without-reason",
            E::SchemaInvalid,
            "A refusal always names its reason; the payload is checked against its schema after the signature.",
            ack(&with(
                dispatch_ack(),
                &["outcome"],
                json!({ "type": "refused" }),
            )),
        ),
        ack_no(
            "provider-dispatch-ack-expired",
            E::MeaningExpired,
            "The ack expired before it arrived.",
            ack(&with(dispatch_ack(), &["expires_at_ms"], json!(NOW_MS))),
        ),
        ack_no(
            "provider-dispatch-ack-other-operation",
            E::MeaningWrongOperation,
            "An ack for another operation.",
            ack(&with(dispatch_ack(), &["operation_id"], json!("op-8"))),
        ),
        ack_no(
            "provider-dispatch-ack-other-evidence",
            E::MeaningWrongOperation,
            "An ack that holds a different amount than the intent carried.",
            ack(&with(
                dispatch_ack(),
                &["evidence"],
                build::evidence("5999"),
            )),
        ),
        ack_no(
            "provider-dispatch-ack-stale-epoch",
            E::MeaningStaleEpoch,
            "An ack for an earlier epoch.",
            ack(&with(dispatch_ack(), &["epoch"], json!(EPOCH - 1))),
        ),
        hb_no(
            "provider-heartbeat-bad-signature",
            E::AuthBadSignature,
            "One bit of the heartbeat signature flipped.",
            heartbeat_message(flipped_hb),
        ),
        hb_no(
            "provider-heartbeat-other-channel",
            E::MeaningWrongChannel,
            "A heartbeat from an earlier connection does not keep this one alive.",
            hb(&with(
                heartbeat(8, REVOCATION_SEQ),
                &["channel_id"],
                json!("chan-0"),
            )),
        ),
        hb_no(
            "provider-heartbeat-replayed",
            E::MeaningStaleSequence,
            "A heartbeat whose sequence number is not above the last.",
            hb(&heartbeat(7, REVOCATION_SEQ)),
        ),
        no(
            "provider-heartbeat-revocation-ahead",
            ProviderToHost,
            E::MeaningSequenceGap,
            "The provider's log is ahead of what the relay host applied; the heartbeat does not count until the gap is synced, and head rises to 4.",
            hb(&heartbeat(8, REVOCATION_SEQ + 1)),
            kept(
                channel_context(7, REVOCATION_SEQ, REVOCATION_SEQ),
                (REVOCATION_SEQ, REVOCATION_SEQ),
                Some((REVOCATION_SEQ, REVOCATION_SEQ + 1)),
            ),
            REVOCATION_SYNC,
        ),
        no(
            "provider-heartbeat-revocation-behind-head",
            ProviderToHost,
            E::MeaningStaleSequence,
            "The relay host is syncing toward entry 4 and a heartbeat names 3: the log never shrinks.",
            hb(&heartbeat(8, REVOCATION_SEQ)),
            channel_context(7, REVOCATION_SEQ - 1, REVOCATION_SEQ + 1),
            MESSAGE_REFUSED,
        ),
        hb_no(
            "provider-heartbeat-revocation-behind",
            E::MeaningStaleSequence,
            "The provider's log is behind what the relay host applied, as after a provider restored from backup.",
            hb(&heartbeat(8, REVOCATION_SEQ - 1)),
        ),
        rv_no(
            "provider-revoke-replayed",
            E::MeaningStaleSequence,
            "A revoke already applied.",
            rv(&lease_revoke(REVOCATION_SEQ)),
        ),
        no(
            "provider-revoke-gap",
            ProviderToHost,
            E::MeaningSequenceGap,
            "A revoke that skips an entry; head rises to 5.",
            rv(&lease_revoke(REVOCATION_SEQ + 2)),
            sync_context(
                (REVOCATION_SEQ, REVOCATION_SEQ),
                (REVOCATION_SEQ, REVOCATION_SEQ + 2),
            ),
            REVOCATION_SYNC,
        ),
        no(
            "provider-revocations-gap",
            ProviderToHost,
            E::MeaningSequenceGap,
            "The sync answer skips an entry.",
            revocations(vec![lease_revoke(2), lease_revoke(4)], 4),
            revocation_context(1, 1),
            REVOCATION_SYNC,
        ),
        no(
            "provider-revocations-seq-zero",
            ProviderToHost,
            E::MeaningStaleSequence,
            "An entry numbered 0 on an empty log: the log starts at 1, so it is never an already-applied entry to skip.",
            revocations(vec![lease_revoke(0), lease_revoke(1)], 1),
            revocation_context(0, 0),
            MESSAGE_REFUSED,
        ),
        no(
            "provider-revocations-overlap-gap",
            ProviderToHost,
            E::MeaningSequenceGap,
            "A page that repeats entry 1 and then skips to 3: entries in a page have no gaps, even across the skipped ones.",
            revocations(vec![lease_revoke(1), lease_revoke(3)], 3),
            revocation_context(2, 2),
            REVOCATION_SYNC,
        ),
        no(
            "provider-revocations-latest-ahead",
            ProviderToHost,
            E::MeaningSequenceGap,
            "An empty sync answer that claims entries the relay host has not applied.",
            revocations(vec![], 3),
            revocation_context(1, 1),
            REVOCATION_SYNC,
        ),
        no(
            "provider-revocations-latest-behind-head",
            ProviderToHost,
            E::MeaningStaleSequence,
            "A heartbeat named entry 4, and the sync answer now ends the log at 3.",
            revocations(vec![lease_revoke(2), lease_revoke(3)], 3),
            revocation_context(1, 4),
            MESSAGE_REFUSED,
        ),
        no(
            "provider-revocations-bad-signature",
            ProviderToHost,
            E::AuthBadSignature,
            "One entry's signature does not verify; none of the answer is applied.",
            json!({
                "type": "revocations",
                "revokes": [signed("provider", PayloadType::Revoke, &lease_revoke(2)), flipped_rv],
                "latest_seq": 3,
            }),
            revocation_context(1, 3),
            MESSAGE_REFUSED,
        ),
        no(
            "provider-receipt-approval-other-operation",
            HostToProvider,
            E::MeaningApprovalConsumed,
            "A receipt that spends an approval issued for another operation.",
            receipt_with("apr-2"),
            ledger_context(),
            MESSAGE_REFUSED,
        ),
        no(
            "provider-receipt-approval-unknown",
            HostToProvider,
            E::MeaningApprovalConsumed,
            "A receipt naming an approval the provider never issued.",
            receipt_with("apr-9"),
            ledger_context(),
            MESSAGE_REFUSED,
        ),
        no(
            "precedence-bad-signature-before-payload-type",
            ProviderToHost,
            E::AuthBadSignature,
            "Two faults: an approval sent as a decision, with a signature that does not verify. The signature is checked first.",
            json!({ "type": "decision", "decision": flipped_approval }),
            build::envelope_context("decision", build::held(), &[]),
            OPERATION_REFUSED,
        ),
        value(
            "provider-describe-without-lease",
            HostToProvider,
            E::SchemaInvalid,
            "An action descriptor must name the session lease of the agent that issued it.",
            json!({ "type": "describe", "descriptor": unattributed }),
        ),
        no(
            "provider-receipt-answer-unknown-query",
            HostToProvider,
            E::MeaningUnknownOperation,
            "An answer to a query the provider did not send.",
            answer(
                "q-2",
                vec![build::receipt(json!({ "type": "done" }))],
                &["op-9"],
            ),
            query_context(),
            MESSAGE_REFUSED,
        ),
        no(
            "provider-receipt-answer-uncovered",
            HostToProvider,
            E::MeaningWrongOperation,
            "An answer that leaves an operation the provider asked about unreported.",
            answer("q-1", vec![build::receipt(json!({ "type": "done" }))], &[]),
            query_context(),
            MESSAGE_REFUSED,
        ),
        no(
            "provider-receipt-answer-extra",
            HostToProvider,
            E::MeaningWrongOperation,
            "An answer naming an operation the provider did not ask about.",
            answer(
                "q-1",
                vec![build::receipt(json!({ "type": "done" }))],
                &["op-9", "op-10"],
            ),
            query_context(),
            MESSAGE_REFUSED,
        ),
        no(
            "provider-receipt-answer-duplicate",
            HostToProvider,
            E::MeaningWrongOperation,
            "An answer that reports an operation both as a receipt and as missing.",
            answer(
                "q-1",
                vec![build::receipt(json!({ "type": "done" }))],
                &["op-9", OPERATION],
            ),
            query_context(),
            MESSAGE_REFUSED,
        ),
        no(
            "provider-receipt-answer-pending-and-missing",
            HostToProvider,
            E::MeaningWrongOperation,
            "An answer that reports an operation both as pending and as missing.",
            json!({ "type": "receipt_answer", "query_id": "q-1", "receipts": [build::receipt(json!({ "type": "done" }))], "pending": ["op-9"], "missing": ["op-9"] }),
            query_context(),
            MESSAGE_REFUSED,
        ),
        no(
            "provider-receipt-answer-approval-other-operation",
            HostToProvider,
            E::MeaningApprovalConsumed,
            "A receipt inside an answer that spends an approval issued for another operation.",
            answer("q-1", vec![other_approval], &["op-9"]),
            query_context(),
            MESSAGE_REFUSED,
        ),
        no(
            "provider-receipt-ack-unknown-operation",
            ProviderToHost,
            E::MeaningUnknownOperation,
            "An ack for an operation with no receipt outstanding.",
            json!({ "type": "receipt_ack", "operation_id": "op-9", "seq": 12 }),
            pending_context(),
            MESSAGE_REFUSED,
        ),
        no(
            "provider-receipt-ack-other-seq",
            ProviderToHost,
            E::MeaningUnknownOperation,
            "An ack for another receipt of the same operation.",
            json!({ "type": "receipt_ack", "operation_id": OPERATION, "seq": 11 }),
            pending_context(),
            MESSAGE_REFUSED,
        ),
        value(
            "dispatch-ack-unknown-outcome",
            DispatchAck,
            E::SchemaInvalid,
            "The outcome set is closed.",
            with(dispatch_ack(), &["outcome"], json!({ "type": "partial" })),
        ),
        value(
            "revoke-unknown-target",
            Revoke,
            E::SchemaInvalid,
            "The revoke target set is closed.",
            revoke(4, json!({ "type": "origin", "origin": build::ORIGIN })),
        ),
        value(
            "heartbeat-without-channel",
            Heartbeat,
            E::SchemaInvalid,
            "A heartbeat always names its channel.",
            without(heartbeat(8, REVOCATION_SEQ), "channel_id"),
        ),
        value(
            "receipt-caller-unknown-key",
            Receipt,
            E::SchemaInvalid,
            "Caller metadata is allowlisted.",
            with(
                build::receipt(json!({ "type": "done" })),
                &["caller"],
                json!({ "_meta": "x" }),
            ),
        ),
    ]
}

/// The agent handshake with two faults at once. Stages run in order (parse,
/// schema, authentication, meaning), and within authentication the lease's
/// signature, type and validity come before the session key's proof, then
/// scope; negotiation runs last. The first failing check is the answer.
pub fn precedence_rejects() -> Vec<Case> {
    let mut late_and_nonce = Auth::new("unix");
    late_and_nonce.context_now_ms = NOW_MS + 3_600_000;
    late_and_nonce.proof_nonce = bytes32("another nonce");
    let mut unknown_and_type = Auth::new("unix");
    unknown_and_type.lease_signer = "other-provider";
    unknown_and_type.lease_type = PayloadType::Decision;
    let mut nonce_and_scope = Auth::new("unix");
    nonce_and_scope.proof_nonce = bytes32("another nonce");
    nonce_and_scope.lease = build::lease(&["observe"], "session");
    nonce_and_scope.scope = Scope::Act;
    let mut nonce_and_skew = Auth::new("unix");
    nonce_and_skew.proof_nonce = bytes32("another nonce");
    nonce_and_skew.generation = "seam/v2";
    let mut skew_and_caps = Auth::new("unix");
    skew_and_caps.generation = "seam/v2";
    skew_and_caps.capabilities = vec!["seam.sync"];
    let mut scope_and_skew = Auth::new("unix");
    scope_and_skew.lease = build::lease(&["observe"], "session");
    scope_and_skew.scope = Scope::Act;
    scope_and_skew.generation = "seam/v2";
    let mut late = Auth::new("unix");
    late.context_now_ms = NOW_MS + 3_600_000;
    vec![
        auth(
            "precedence-expired-before-proof",
            E::AuthExpired,
            "Two faults: an expired lease and a proof for another nonce. The lease is checked first.",
            &late_and_nonce,
        ),
        auth(
            "precedence-unknown-key-before-payload-type",
            E::AuthUnknownKey,
            "Two faults: an untrusted signer and the wrong payload type. The key is looked up first.",
            &unknown_and_type,
        ),
        auth(
            "precedence-proof-before-scope",
            E::AuthBadSignature,
            "Two faults: a proof for another nonce and a scope the lease does not grant. The proof is checked first.",
            &nonce_and_scope,
        ),
        auth(
            "precedence-auth-before-version",
            E::AuthBadSignature,
            "Two faults: a bad proof and seam/v2. Authentication runs before negotiation.",
            &nonce_and_skew,
        ),
        auth(
            "precedence-scope-before-version",
            E::AuthScope,
            "Two faults: a scope the lease does not grant and seam/v2. Scope is part of authentication.",
            &scope_and_skew,
        ),
        auth(
            "precedence-version-before-capability",
            E::MeaningVersionMismatch,
            "Two faults: seam/v2 and no capability in common. The generation is compared first.",
            &skew_and_caps,
        ),
        Case {
            name: "precedence-schema-before-auth",
            message: Handshake,
            description: "Two faults: an unknown field and an expired lease. Schema runs before authentication.",
            input: Input::json(&with(late.message(), &["extra"], json!(1))),
            context: Some(late.context()),
            reject: Some((E::SchemaInvalid, CLOSED)),
        },
    ]
}
