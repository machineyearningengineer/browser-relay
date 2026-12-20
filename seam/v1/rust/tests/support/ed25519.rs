//! `ed25519.json`: Ed25519 conformance vectors. Each pins one edge where
//! verifiers disagree, so both seam implementations must give `valid`.
//!
//! The invalid vectors other than non-canonical R and S are ones a lax,
//! cofactorless verifier accepts; the builder checks that, so each vector
//! tests the strict rule it names rather than an ordinary forgery.

use curve25519_dalek::constants::{ED25519_BASEPOINT_POINT as B, EIGHT_TORSION};
use curve25519_dalek::edwards::{CompressedEdwardsY, EdwardsPoint};
use curve25519_dalek::scalar::Scalar;
use curve25519_dalek::traits::Identity;
use ed25519_dalek::{Signature, Signer, Verifier, VerifyingKey};
use serde_json::{Value, json};
use sha2::{Digest, Sha256, Sha512};

use super::key;

/// The group order L, little-endian.
const L: [u8; 32] = [
    0xed, 0xd3, 0xf5, 0x5c, 0x1a, 0x63, 0x12, 0x58, 0xd6, 0x9c, 0xf7, 0xa2, 0xde, 0xf9, 0xde, 0x14,
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x10,
];

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn unhex(text: &str) -> Vec<u8> {
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&text[i..i + 2], 16).expect("hex"))
        .collect()
}

fn scalar(label: &str) -> Scalar {
    Scalar::from_bytes_mod_order(
        Sha256::digest(format!("latch-seam/v1 test scalar: {label}")).into(),
    )
}

/// k = SHA-512(R || A || M) mod L.
fn challenge(r: &[u8; 32], a: &[u8; 32], msg: &[u8]) -> Scalar {
    let mut h = Sha512::new();
    h.update(r);
    h.update(a);
    h.update(msg);
    Scalar::from_bytes_mod_order_wide(&h.finalize().into())
}

/// The first message `name-N` whose challenge is a multiple of 8, so `k`
/// times any small-order point is the identity.
fn message_killing_torsion(name: &str, r: &[u8; 32], a: &[u8; 32]) -> Vec<u8> {
    (0u32..)
        .map(|n| format!("{name}-{n}").into_bytes())
        .find(|m| challenge(r, a, m).to_bytes()[0] & 7 == 0)
        .expect("a message")
}

fn sig(r: &[u8; 32], s: &[u8; 32]) -> [u8; 64] {
    let mut out = [0; 64];
    out[..32].copy_from_slice(r);
    out[32..].copy_from_slice(s);
    out
}

/// Whether ed25519-dalek's lax `verify` accepts: the cofactorless equation
/// with no point or encoding checks.
fn lax(key: &[u8; 32], msg: &[u8], sig: &[u8; 64]) -> bool {
    VerifyingKey::from_bytes(key).is_ok_and(|k| k.verify(msg, &Signature::from_bytes(sig)).is_ok())
}

struct Vector {
    name: String,
    description: &'static str,
    key: [u8; 32],
    msg: Vec<u8>,
    sig: [u8; 64],
    valid: bool,
}

impl Vector {
    fn json(&self) -> Value {
        json!({
            "name": self.name,
            "description": self.description,
            "key": hex(&self.key),
            "msg": hex(&self.msg),
            "sig": hex(&self.sig),
            "valid": self.valid,
        })
    }
}

/// A signature by `key` (encoded as `key_bytes`) with nonce point `r_point`
/// encoded as `r_bytes`, over a message that kills any torsion.
fn forge(
    name: &str,
    a: Scalar,
    key_bytes: [u8; 32],
    r: Scalar,
    r_bytes: [u8; 32],
) -> (Vec<u8>, [u8; 64]) {
    let msg = message_killing_torsion(name, &r_bytes, &key_bytes);
    let k = challenge(&r_bytes, &key_bytes, &msg);
    (msg, sig(&r_bytes, &(r + k * a).to_bytes()))
}

fn point_off_curve() -> [u8; 32] {
    (2u8..)
        .map(|y| {
            let mut b = [0; 32];
            b[0] = y;
            b
        })
        .find(|b| CompressedEdwardsY(*b).decompress().is_none())
        .expect("an off-curve y")
}

pub fn vectors() -> Value {
    let mut out = Vec::new();
    let a = scalar("a");
    let r = scalar("r");
    let a_point: EdwardsPoint = B * a;
    let a_bytes = a_point.compress().to_bytes();
    let r_bytes = (B * r).compress().to_bytes();

    let msg = b"latch-seam/v1 conformance".to_vec();
    let provider = key("provider");
    out.push(Vector {
        name: "valid".into(),
        description: "An ordinary RFC 8032 signature.",
        key: provider.verifying_key().to_bytes(),
        sig: provider.sign(&msg).to_bytes(),
        msg,
        valid: true,
    });

    let mixed = (a_point + EIGHT_TORSION[1]).compress().to_bytes();
    let (msg, s) = forge("mixed-order-key", a, mixed, r, r_bytes);
    out.push(Vector {
        name: "mixed-order-key".into(),
        description: "A key with a small-order component is not itself of small order; the cofactorless equation holds.",
        key: mixed,
        msg,
        sig: s,
        valid: true,
    });

    for (i, t) in EIGHT_TORSION.iter().enumerate() {
        let key_bytes = t.compress().to_bytes();
        let (msg, s) = forge(
            &format!("small-order-key-{i}"),
            Scalar::ZERO,
            key_bytes,
            r,
            r_bytes,
        );
        out.push(Vector {
            name: format!("small-order-key-{i}"),
            description: "A key of small order: one signature verifies for many messages.",
            key: key_bytes,
            msg,
            sig: s,
            valid: false,
        });
    }

    let identity = EdwardsPoint::identity().compress().to_bytes();
    let (msg, s) = forge("small-order-r", a, a_bytes, Scalar::ZERO, identity);
    out.push(Vector {
        name: "small-order-r".into(),
        description: "R is the identity, so S = k*a reveals the secret scalar to anyone holding two such signatures.",
        key: a_bytes,
        msg,
        sig: s,
        valid: false,
    });

    // y = p + 1: a second encoding of the identity, missing from any table
    // of the eight canonical small-order encodings.
    let mut noncanonical = [0xff; 32];
    noncanonical[0] = 0xee;
    noncanonical[31] = 0x7f;
    let (msg, s) = forge("non-canonical-key", Scalar::ZERO, noncanonical, r, r_bytes);
    out.push(Vector {
        name: "non-canonical-key".into(),
        description: "The identity encoded with y = p + 1.",
        key: noncanonical,
        msg,
        sig: s,
        valid: false,
    });

    let mut sign_bit = identity;
    sign_bit[31] |= 0x80;
    let (msg, s) = forge(
        "non-canonical-key-sign-bit",
        Scalar::ZERO,
        sign_bit,
        r,
        r_bytes,
    );
    out.push(Vector {
        name: "non-canonical-key-sign-bit".into(),
        description: "The identity encoded with the sign bit set although x is 0.",
        key: sign_bit,
        msg,
        sig: s,
        valid: false,
    });

    let (msg, s) = forge("non-canonical-r", a, a_bytes, Scalar::ZERO, noncanonical);
    out.push(Vector {
        name: "non-canonical-r".into(),
        description: "R is the identity encoded with y = p + 1.",
        key: a_bytes,
        msg,
        sig: s,
        valid: false,
    });

    let msg = b"latch-seam/v1 conformance: s + l".to_vec();
    let k = challenge(&r_bytes, &a_bytes, &msg);
    let s_scalar = (r + k * a).to_bytes();
    let mut s_plus_l = [0u8; 32];
    let mut carry = 0u16;
    for i in 0..32 {
        let sum = u16::from(s_scalar[i]) + u16::from(L[i]) + carry;
        s_plus_l[i] = (sum & 0xff) as u8;
        carry = sum >> 8;
    }
    assert_eq!(carry, 0);
    out.push(Vector {
        name: "s-not-reduced".into(),
        description: "S + L in place of S: a second encoding of a valid signature.",
        key: a_bytes,
        sig: sig(&r_bytes, &s_plus_l),
        msg,
        valid: false,
    });

    // R carries a torsion component: only a cofactored verifier accepts.
    let r_mixed = (B * r + EIGHT_TORSION[1]).compress().to_bytes();
    let msg = b"latch-seam/v1 conformance: cofactored".to_vec();
    let k = challenge(&r_mixed, &a_bytes, &msg);
    out.push(Vector {
        name: "cofactored-only".into(),
        description: "Valid only under the cofactored equation 8SB = 8R + 8kA; seam verification is cofactorless.",
        key: a_bytes,
        sig: sig(&r_mixed, &(r + k * a).to_bytes()),
        msg,
        valid: false,
    });

    let off = point_off_curve();
    let msg = b"latch-seam/v1 conformance: off curve".to_vec();
    out.push(Vector {
        name: "key-off-curve".into(),
        description: "A key whose y has no x on the curve.",
        key: off,
        sig: sig(&r_bytes, &r.to_bytes()),
        msg,
        valid: false,
    });

    for v in &out {
        let lax_accepts = lax(&v.key, &v.msg, &v.sig);
        let expect_lax =
            v.valid || v.name.starts_with("small-order") || v.name.starts_with("non-canonical-key");
        assert_eq!(lax_accepts, expect_lax, "lax verify on {}", v.name);
    }

    json!({
        "description": "Ed25519 conformance vectors as hex: key, msg, sig. Seam verification accepts exactly the valid ones: canonical key and R outside the small-order subgroup, S below L, cofactorless equation.",
        "vectors": out.iter().map(Vector::json).collect::<Vec<_>>(),
    })
}
