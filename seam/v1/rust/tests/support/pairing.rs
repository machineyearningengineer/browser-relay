//! SPAKE2+ pairing fixtures and `pairing.json`, one full deterministic run
//! with every intermediate value, so another implementation can find the
//! first step where it differs.
//!
//! In these fixtures the provider shows the code (verifier) and the relay
//! host types it in (prover). Scalars `x` and `y` are SHA-256 of
//! "latch-seam/v1 test scalar: <label>", read big-endian and reduced mod the
//! group order.

use std::collections::BTreeMap;
use std::sync::{Mutex, OnceLock};

use latch_seam::decode::b64url_encode;
use latch_seam::pairing::{
    Keys, Parties, SCRYPT_LOG_N, Secrets, context, derive, prover_finish, prover_share,
    registration, verifier_finish, verifier_share,
};
use latch_seam::types::{Capability, ErrorTag as E};
use latch_seam::validate::Target::Pairing;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::ed25519::hex;
use super::provider::provider_tool;
use super::reject::{flip_first, value, with};
use super::{Case, Input, PAIRING_ABORTED, build, key};

pub const CODE: &str = "482913";
pub const PAIRING_ID: &str = "pair-1";
pub const VERIFIER: &str = "provider";
pub const PROVER: &str = "host";
pub const CAPABILITIES: [&str; 2] = ["seam.pairing", "seam.provider"];

/// The test scalar for `label`.
pub fn scalar(label: &str) -> [u8; 32] {
    Sha256::digest(format!("latch-seam/v1 test scalar: {label}")).into()
}

/// `derive` is deliberately slow; each code is stretched once per run.
pub fn secrets(code: &str) -> Secrets {
    static CACHE: OnceLock<Mutex<BTreeMap<String, Secrets>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(BTreeMap::new()));
    let mut map = cache.lock().expect("cache");
    map.entry(code.to_string())
        .or_insert_with(|| derive(code, PAIRING_ID).expect("derive"))
        .clone()
}

fn caps(list: &[&str]) -> Vec<Capability> {
    serde_json::from_value(json!(list)).expect("capabilities")
}

fn public(label: &str) -> [u8; 32] {
    key(label).verifying_key().to_bytes()
}

pub fn hello() -> Value {
    json!({
        "type": "pair_hello",
        "generation": "seam/v1",
        "tool": provider_tool(),
        "capabilities": CAPABILITIES,
        "pairing_id": PAIRING_ID,
    })
}

/// One pairing run. Each reject changes one input.
pub struct Run {
    /// The code the prover typed.
    pub prover_code: &'static str,
    /// The code the verifier showed.
    pub verifier_code: &'static str,
    pub prover: &'static str,
    pub verifier: &'static str,
    pub x: &'static str,
    pub y: &'static str,
}

pub struct Transcript {
    pub share: Value,
    pub reply: Value,
    pub confirm: Value,
    pub share_p: [u8; 65],
    pub share_v: [u8; 65],
    pub context: Vec<u8>,
    pub prover_keys: Keys,
    pub verifier_keys: Keys,
}

impl Run {
    pub fn new() -> Run {
        Run {
            prover_code: CODE,
            verifier_code: CODE,
            prover: PROVER,
            verifier: VERIFIER,
            x: "x",
            y: "y",
        }
    }

    pub fn transcript(&self) -> Transcript {
        let ps = secrets(self.prover_code);
        let vs = secrets(self.verifier_code);
        let share_p = prover_share(&scalar(self.x), &ps.w0);
        let share_v = verifier_share(&scalar(self.y), &vs.w0);
        let ctx = context(
            "seam/v1",
            PAIRING_ID,
            &caps(&CAPABILITIES),
            &caps(&CAPABILITIES),
        );
        let prover_key = public(self.prover);
        let verifier_key = public(self.verifier);
        let parties = Parties {
            context: &ctx,
            prover_key: &prover_key,
            verifier_key: &verifier_key,
            share_p: &share_p,
            share_v: &share_v,
        };
        let prover_keys = prover_finish(&scalar(self.x), &ps, &parties).expect("prover");
        let verifier_keys =
            verifier_finish(&scalar(self.y), &vs.w0, &registration(&vs.w1), &parties)
                .expect("verifier");
        let share = json!({
            "type": "pair_share",
            "generation": "seam/v1",
            "tool": build::tool(),
            "capabilities": CAPABILITIES,
            "pairing_id": PAIRING_ID,
            "key": b64url_encode(&prover_key),
            "share": b64url_encode(&share_p),
        });
        let reply = json!({
            "type": "pair_reply",
            "pairing_id": PAIRING_ID,
            "key": b64url_encode(&verifier_key),
            "share": b64url_encode(&share_v),
            "confirm": b64url_encode(&verifier_keys.confirm_v),
        });
        let confirm = json!({
            "type": "pair_confirm",
            "pairing_id": PAIRING_ID,
            "confirm": b64url_encode(&prover_keys.confirm_p),
        });
        Transcript {
            share,
            reply,
            confirm,
            share_p,
            share_v,
            context: ctx,
            prover_keys,
            verifier_keys,
        }
    }

    /// The verifier's state: its key, its scalar, and `w0` and `L` from the
    /// code it showed. It never holds `w1`.
    fn verifier_state(&self) -> Value {
        let vs = secrets(self.verifier_code);
        json!({
            "key": self.verifier,
            "y": b64url_encode(&scalar(self.y)),
            "w0": b64url_encode(&vs.w0),
            "registration": b64url_encode(&registration(&vs.w1)),
        })
    }

    /// The verifier's view when `pair_share` arrives.
    pub fn share_context(&self) -> Value {
        json!({ "role": "verifier", "hello": hello(), "verifier": self.verifier_state() })
    }

    /// The prover's view when `pair_reply` arrives: what it sent and its
    /// secrets from the code it typed.
    pub fn reply_context(&self) -> Value {
        let ps = secrets(self.prover_code);
        json!({
            "role": "prover",
            "hello": hello(),
            "sent": self.transcript().share,
            "prover": {
                "x": b64url_encode(&scalar(self.x)),
                "w0": b64url_encode(&ps.w0),
                "w1": b64url_encode(&ps.w1),
            },
        })
    }

    /// The verifier's view when `pair_confirm` arrives.
    pub fn confirm_context(&self) -> Value {
        let t = self.transcript();
        json!({
            "role": "verifier",
            "hello": hello(),
            "received": t.share,
            "verifier": self.verifier_state(),
        })
    }
}

/// `pairing.json`.
pub fn vector() -> Value {
    let run = Run::new();
    let t = run.transcript();
    let s = secrets(CODE);
    let k = &t.prover_keys;
    json!({
        "description": "One SPAKE2+ pairing run (RFC 9383, P256-SHA256-HKDF-SHA256-HMAC-SHA256) with every intermediate value in hex. Keys are the labels in keys.json; x and y are SHA-256 of \"latch-seam/v1 test scalar: <label>\". scrypt: N = 2^log_n, r = 8, p = 1.",
        "code": CODE,
        "pairing_id": PAIRING_ID,
        "scrypt_log_n": SCRYPT_LOG_N,
        "prover_key": PROVER,
        "verifier_key": VERIFIER,
        "x": hex(&scalar("x")),
        "y": hex(&scalar("y")),
        "w0": hex(&s.w0),
        "w1": hex(&s.w1),
        "registration": hex(&registration(&s.w1)),
        "share_p": hex(&t.share_p),
        "share_v": hex(&t.share_v),
        "context": hex(&t.context),
        "transcript": hex(&k.transcript),
        "k_main": hex(&k.k_main),
        "k_confirm_p": hex(&k.k_confirm_p),
        "k_confirm_v": hex(&k.k_confirm_v),
        "k_shared": hex(&k.k_shared),
        "confirm_p": hex(&k.confirm_p),
        "confirm_v": hex(&k.confirm_v),
        "messages": [hello(), t.share, t.reply, t.confirm],
    })
}

fn ok(name: &'static str, description: &'static str, v: Value, context: Option<Value>) -> Case {
    Case {
        name,
        message: Pairing,
        description,
        input: Input::json(&v),
        context,
        reject: None,
    }
}

fn no(name: &'static str, tag: E, description: &'static str, v: Value, context: Value) -> Case {
    Case {
        name,
        message: Pairing,
        description,
        input: Input::json(&v),
        context: Some(context),
        reject: Some((tag, PAIRING_ABORTED)),
    }
}

pub fn accept_cases() -> Vec<Case> {
    let run = Run::new();
    let t = run.transcript();
    assert_eq!(t.prover_keys, t.verifier_keys, "both sides agree");
    vec![
        ok(
            "pair-hello",
            "The verifier's first frame on a pairing connection.",
            hello(),
            None,
        ),
        ok(
            "pair-share",
            "The prover's share, checked by the verifier.",
            t.share.clone(),
            Some(run.share_context()),
        ),
        ok(
            "pair-reply",
            "The verifier's share and confirmation, checked by the prover.",
            t.reply.clone(),
            Some(run.reply_context()),
        ),
        ok(
            "pair-confirm",
            "The prover's confirmation; the verifier pins the prover's key.",
            t.confirm.clone(),
            Some(run.confirm_context()),
        ),
        ok(
            "pairing-error",
            "Either side aborts; the code is burned.",
            json!({ "type": "error", "tag": "auth.bad_confirmation" }),
            None,
        ),
    ]
}

pub fn reject_cases() -> Vec<Case> {
    let run = Run::new();
    let t = run.transcript();
    let s = secrets(CODE);
    // x = 0 makes the share exactly w0*M, so X - w0*M is the identity.
    let zero = [0u8; 32];
    let cancels = b64url_encode(&prover_share(&zero, &s.w0));
    let mut off_curve = t.share_p;
    off_curve[64] ^= 1;
    let mut wrong_code = Run::new();
    wrong_code.verifier_code = "482914";
    let wrong = wrong_code.transcript();
    let mut other_prover = Run::new();
    other_prover.prover = "other-host";
    let swapped = other_prover.transcript();
    let mut other_verifier_reply = t.reply.clone();
    other_verifier_reply["key"] = json!(b64url_encode(&public("other-provider")));
    let mut compressed = t.share_p[..33].to_vec();
    compressed[0] = 2 + (t.share_p[64] & 1);
    let mut flipped = t.confirm.clone();
    flipped["confirm"] = json!(flip_first(flipped["confirm"].as_str().unwrap_or_default()));
    vec![
        no(
            "pairing-share-off-curve",
            E::AuthBadShare,
            "A share that is not a point on P-256.",
            with(
                t.share.clone(),
                &["share"],
                json!(b64url_encode(&off_curve)),
            ),
            run.share_context(),
        ),
        no(
            "pairing-share-cancels-w0",
            E::AuthBadShare,
            "A share equal to w0*M, which would make the verifier's Z the identity.",
            with(t.share.clone(), &["share"], json!(cancels)),
            run.share_context(),
        ),
        no(
            "pairing-share-version-skew",
            E::MeaningVersionMismatch,
            "A prover speaking seam/v2.",
            with(t.share.clone(), &["generation"], json!("seam/v2")),
            run.share_context(),
        ),
        no(
            "pairing-share-without-pairing-capability",
            E::MeaningNoCommonCapability,
            "Capabilities in common, but not seam.pairing.",
            with(t.share.clone(), &["capabilities"], json!(["seam.provider"])),
            run.share_context(),
        ),
        no(
            "pairing-share-other-pairing",
            E::MeaningWrongOperation,
            "A share for another pairing attempt.",
            with(t.share.clone(), &["pairing_id"], json!("pair-0")),
            run.share_context(),
        ),
        no(
            "pairing-reply-off-curve",
            E::AuthBadShare,
            "The verifier's share is not a point on P-256.",
            with(
                t.reply.clone(),
                &["share"],
                json!(b64url_encode(&off_curve)),
            ),
            run.reply_context(),
        ),
        no(
            "pairing-reply-wrong-code",
            E::AuthBadConfirmation,
            "The verifier showed another code than the one typed; nothing about the code leaks but one guess.",
            wrong.reply,
            wrong_code.reply_context(),
        ),
        no(
            "pairing-reply-other-verifier-key",
            E::AuthBadConfirmation,
            "A man in the middle swaps the verifier's Ed25519 key; the confirmation binds the real one.",
            other_verifier_reply,
            run.reply_context(),
        ),
        no(
            "pairing-reply-other-pairing",
            E::MeaningWrongOperation,
            "A reply for another pairing attempt.",
            with(t.reply.clone(), &["pairing_id"], json!("pair-0")),
            run.reply_context(),
        ),
        no(
            "pairing-confirm-wrong-code",
            E::AuthBadConfirmation,
            "The prover typed another code than the one shown.",
            wrong.confirm,
            wrong_code.confirm_context(),
        ),
        no(
            "pairing-confirm-other-prover-key",
            E::AuthBadConfirmation,
            "The confirmation was made for another prover key than the share carried.",
            swapped.confirm,
            run.confirm_context(),
        ),
        no(
            "pairing-confirm-bad-mac",
            E::AuthBadConfirmation,
            "One bit of the confirmation flipped.",
            flipped,
            run.confirm_context(),
        ),
        no(
            "pairing-confirm-other-pairing",
            E::MeaningWrongOperation,
            "A confirmation for another pairing attempt.",
            with(t.confirm.clone(), &["pairing_id"], json!("pair-0")),
            run.confirm_context(),
        ),
        value(
            "pairing-share-compressed",
            Pairing,
            E::SchemaInvalid,
            "Shares are uncompressed points.",
            with(
                t.share.clone(),
                &["share"],
                json!(b64url_encode(&compressed)),
            ),
        ),
        value(
            "pairing-provider-message",
            Pairing,
            E::SchemaInvalid,
            "Only pairing messages are accepted on a pairing connection.",
            json!({ "type": "describe", "descriptor": build::action() }),
        ),
    ]
}
