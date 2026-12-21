//! SPAKE2+ pairing (RFC 9383, ciphersuite P256-SHA256-HKDF-SHA256-HMAC-SHA256).
//!
//! The side that shows the 6-digit code is the verifier; the side the person
//! types it into is the prover. Both run the same steps here:
//! 1. [`derive`] stretches the code into `w0` and `w1` with scrypt, salted
//!    with the pairing ID, so the verifier never stores the code itself.
//! 2. Each side picks a fresh random scalar (the caller supplies it, so this
//!    crate needs no random source) and sends its share: the prover's
//!    `shareP` from [`prover_share`], the verifier's `shareV` from
//!    [`verifier_share`].
//! 3. [`prover_finish`] and [`verifier_finish`] compute the transcript and
//!    keys. Each side sends its confirmation and checks the other's with
//!    [`check_confirmation`].
//!
//! Each side's raw Ed25519 public key is its SPAKE2+ identity, so a
//! confirmation that verifies also proves the key the other side will pin.
//! `K_shared` is computed for completeness; `seam/v1` does not use it.

use hkdf::Hkdf;
use hmac::{Hmac, Mac as _};
use p256::elliptic_curve::Group as _;
use p256::elliptic_curve::ops::Reduce as _;
use p256::elliptic_curve::sec1::{FromSec1Point as _, ToSec1Point as _};
use p256::{AffinePoint, ProjectivePoint, Scalar, U256};
use sha2::{Digest as _, Sha256};

use crate::decode::b64url_decode;
use crate::sign::{capability_list, push_field};
use crate::types::{Capability, ErrorTag};

/// The context every pairing transcript starts with, and the scrypt salt's
/// prefix.
pub const PAIRING_CONTEXT: &[u8] = b"latch-seam/v1/pairing\0";

/// RFC 9383's `M` for P-256, compressed.
pub const M: [u8; 33] = hex33("02886e2f97ace46e55ba9dd7242579f2993b64e16ef3dcab95afd497333d8fa12f");

/// RFC 9383's `N` for P-256, compressed.
pub const N: [u8; 33] = hex33("03d8bbd6c639c62937b04d997f38c3770719c629d7014d49a24b4f98baa1292b49");

/// scrypt cost: N = 2^15, r = 8, p = 1 (about 32 MiB).
pub const SCRYPT_LOG_N: u8 = 15;

/// An uncompressed SEC1 P-256 point, as `P256Point` carries it.
pub type Point = [u8; 65];

/// The SPAKE2+ secrets derived from the code, as 32-byte big-endian scalars.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Secrets {
    /// `w0`, which both sides hold.
    pub w0: [u8; 32],
    /// `w1`, which only the prover holds; the verifier keeps `L = w1·P`.
    pub w1: [u8; 32],
}

/// Stretches the pairing code into `w0` and `w1` (RFC 9383 section 3.2).
///
/// The password is `len(code) || code || len(idProver) || len(idVerifier)`
/// with 8-byte little-endian lengths: neither identity is known when the
/// code is shown, so both are empty. The salt is [`PAIRING_CONTEXT`]
/// followed by the pairing ID. scrypt yields 80 bytes; each 40-byte half,
/// read big-endian, is reduced mod the group order.
///
/// # Errors
///
/// [`DeriveError`] if scrypt refuses its parameters. They are fixed here,
/// so this means a broken build, and no secret is returned.
pub fn derive(code: &str, pairing_id: &str) -> Result<Secrets, DeriveError> {
    let mut password = Vec::with_capacity(code.len() + 24);
    password.extend_from_slice(&u64_le(code.len()));
    password.extend_from_slice(code.as_bytes());
    password.extend_from_slice(&u64_le(0));
    password.extend_from_slice(&u64_le(0));
    let mut salt = PAIRING_CONTEXT.to_vec();
    salt.extend_from_slice(pairing_id.as_bytes());
    let mut out = [0u8; 80];
    // `Params` carries a key length only for password-hash strings, where it
    // is capped at 64; `scrypt` itself fills any output length.
    let params = scrypt::Params::new(SCRYPT_LOG_N, 8, 1, scrypt::Params::RECOMMENDED_LEN)
        .map_err(|_| DeriveError)?;
    scrypt::scrypt(&password, &salt, &params, &mut out).map_err(|_| DeriveError)?;
    Ok(Secrets {
        w0: scalar_bytes(&reduce_wide(&out[..40])),
        w1: scalar_bytes(&reduce_wide(&out[40..])),
    })
}

/// scrypt refused its fixed parameters; see [`derive`].
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct DeriveError;

impl std::fmt::Display for DeriveError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("scrypt refused the pairing parameters")
    }
}

impl std::error::Error for DeriveError {}

fn u64_le(n: usize) -> [u8; 8] {
    u64::try_from(n).unwrap_or(u64::MAX).to_le_bytes()
}

/// The verifier's registration record `L = w1·P`.
pub fn registration(w1: &[u8; 32]) -> Point {
    encode(&(ProjectivePoint::GENERATOR * scalar(w1)))
}

/// The pairing context: [`PAIRING_CONTEXT`], then the generation, the
/// pairing ID, and the capability lists from `pair_hello` and `pair_share`,
/// each as a 4-byte big-endian length and its bytes.
pub fn context(
    generation: &str,
    pairing_id: &str,
    hello_capabilities: &[Capability],
    share_capabilities: &[Capability],
) -> Vec<u8> {
    let mut out = PAIRING_CONTEXT.to_vec();
    push_field(&mut out, generation.as_bytes());
    push_field(&mut out, pairing_id.as_bytes());
    push_field(&mut out, &capability_list(hello_capabilities));
    push_field(&mut out, &capability_list(share_capabilities));
    out
}

/// The prover's share `X = x·P + w0·M`.
pub fn prover_share(x: &[u8; 32], w0: &[u8; 32]) -> Point {
    encode(&(ProjectivePoint::GENERATOR * scalar(x) + constant(&M) * scalar(w0)))
}

/// The verifier's share `Y = y·P + w0·N`.
pub fn verifier_share(y: &[u8; 32], w0: &[u8; 32]) -> Point {
    encode(&(ProjectivePoint::GENERATOR * scalar(y) + constant(&N) * scalar(w0)))
}

/// Decodes a `P256Point` and checks it is on the curve and not the identity
/// (`auth.bad_share`). P-256 has cofactor 1, so no other check is needed.
pub fn share_from_wire(text: &str) -> Result<Point, ErrorTag> {
    let bytes = b64url_decode(text).map_err(|_| ErrorTag::AuthBadShare)?;
    let point: Point = bytes.try_into().map_err(|_| ErrorTag::AuthBadShare)?;
    decode(&point)?;
    Ok(point)
}

/// Who the two sides are, and what they said, for the transcript.
#[derive(Clone, Debug)]
pub struct Parties<'a> {
    /// The context from [`context`].
    pub context: &'a [u8],
    /// `idProver`: the prover's raw 32-byte Ed25519 public key.
    pub prover_key: &'a [u8],
    /// `idVerifier`: the verifier's raw 32-byte Ed25519 public key.
    pub verifier_key: &'a [u8],
    /// `shareP`.
    pub share_p: &'a Point,
    /// `shareV`.
    pub share_v: &'a Point,
}

/// The transcript and keys both sides arrive at, and both confirmations.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Keys {
    /// `TT`.
    pub transcript: Vec<u8>,
    /// `K_main = SHA-256(TT)`.
    pub k_main: [u8; 32],
    /// `K_confirmP`.
    pub k_confirm_p: [u8; 32],
    /// `K_confirmV`.
    pub k_confirm_v: [u8; 32],
    /// `K_shared` (unused in `seam/v1`).
    pub k_shared: [u8; 32],
    /// `confirmP = HMAC(K_confirmP, shareV)`, which the prover sends.
    pub confirm_p: [u8; 32],
    /// `confirmV = HMAC(K_confirmV, shareP)`, which the verifier sends.
    pub confirm_v: [u8; 32],
}

/// The prover's side: `Z = x·(Y - w0·N)`, `V = w1·(Y - w0·N)`.
pub fn prover_finish(
    x: &[u8; 32],
    secrets: &Secrets,
    parties: &Parties<'_>,
) -> Result<Keys, ErrorTag> {
    let y = decode(parties.share_v)?;
    let base = y - constant(&N) * scalar(&secrets.w0);
    let z = base * scalar(x);
    let v = base * scalar(&secrets.w1);
    keys(parties, &secrets.w0, &z, &v)
}

/// The verifier's side: `Z = y·(X - w0·M)`, `V = y·L`.
pub fn verifier_finish(
    y: &[u8; 32],
    w0: &[u8; 32],
    registration: &Point,
    parties: &Parties<'_>,
) -> Result<Keys, ErrorTag> {
    let x = decode(parties.share_p)?;
    let l = decode(registration)?;
    let z = (x - constant(&M) * scalar(w0)) * scalar(y);
    let v = l * scalar(y);
    keys(parties, w0, &z, &v)
}

/// Checks a received confirmation against the expected key and share, in
/// constant time (`auth.bad_confirmation`).
pub fn check_confirmation(key: &[u8; 32], share: &Point, received: &str) -> Result<(), ErrorTag> {
    let mac = b64url_decode(received).map_err(|_| ErrorTag::AuthBadConfirmation)?;
    let mut hmac = new_hmac(key)?;
    hmac.update(share);
    hmac.verify_slice(&mac)
        .map_err(|_| ErrorTag::AuthBadConfirmation)
}

fn keys(
    parties: &Parties<'_>,
    w0: &[u8; 32],
    z: &ProjectivePoint,
    v: &ProjectivePoint,
) -> Result<Keys, ErrorTag> {
    if bool::from(z.is_identity()) || bool::from(v.is_identity()) {
        return Err(ErrorTag::AuthBadShare);
    }
    let m = encode(&constant(&M));
    let n = encode(&constant(&N));
    let z = encode(z);
    let v = encode(v);
    let fields: [&[u8]; 10] = [
        parties.context,
        parties.prover_key,
        parties.verifier_key,
        &m,
        &n,
        parties.share_p,
        parties.share_v,
        &z,
        &v,
        w0,
    ];
    let mut transcript = Vec::new();
    for field in fields {
        transcript.extend_from_slice(&u64_le(field.len()));
        transcript.extend_from_slice(field);
    }
    let k_main: [u8; 32] = Sha256::digest(&transcript).into();
    let hkdf = Hkdf::<Sha256>::new(None, &k_main);
    let mut confirm = [0u8; 64];
    let mut k_shared = [0u8; 32];
    // Lengths of 64 and 32 are far below HKDF-SHA256's limit; fail closed
    // all the same rather than continue with zero keys.
    hkdf.expand(b"ConfirmationKeys", &mut confirm)
        .map_err(|_| ErrorTag::AuthBadConfirmation)?;
    hkdf.expand(b"SharedKey", &mut k_shared)
        .map_err(|_| ErrorTag::AuthBadConfirmation)?;
    let mut k_confirm_p = [0u8; 32];
    let mut k_confirm_v = [0u8; 32];
    k_confirm_p.copy_from_slice(&confirm[..32]);
    k_confirm_v.copy_from_slice(&confirm[32..]);
    Ok(Keys {
        confirm_p: mac(&k_confirm_p, parties.share_v)?,
        confirm_v: mac(&k_confirm_v, parties.share_p)?,
        transcript,
        k_main,
        k_confirm_p,
        k_confirm_v,
        k_shared,
    })
}

/// HMAC-SHA256 accepts every key length, so this never fails in practice.
fn new_hmac(key: &[u8; 32]) -> Result<Hmac<Sha256>, ErrorTag> {
    Hmac::<Sha256>::new_from_slice(key).map_err(|_| ErrorTag::AuthBadConfirmation)
}

fn mac(key: &[u8; 32], message: &[u8]) -> Result<[u8; 32], ErrorTag> {
    let mut hmac = new_hmac(key)?;
    hmac.update(message);
    Ok(hmac.finalize().into_bytes().into())
}

/// Reduces a big-endian integer of at most 64 bytes mod the group order.
fn reduce_wide(bytes: &[u8]) -> Scalar {
    let split = bytes.len().saturating_sub(32);
    let (hi, lo) = bytes.split_at(split);
    let mut hi_padded = [0u8; 32];
    hi_padded[32 - hi.len()..].copy_from_slice(hi);
    let mut lo_padded = [0u8; 32];
    lo_padded[32 - lo.len()..].copy_from_slice(lo);
    // 2^256 mod n, as (2^256 - 1 mod n) + 1.
    let two_256 = Scalar::reduce(&U256::MAX) + Scalar::ONE;
    Scalar::reduce(&U256::from_be_slice(&hi_padded)) * two_256
        + Scalar::reduce(&U256::from_be_slice(&lo_padded))
}

/// A 32-byte big-endian value, reduced mod the group order.
fn scalar(bytes: &[u8; 32]) -> Scalar {
    Scalar::reduce(&U256::from_be_slice(bytes))
}

fn scalar_bytes(s: &Scalar) -> [u8; 32] {
    let mut out = [0u8; 32];
    out.copy_from_slice(&s.to_bytes());
    out
}

fn encode(point: &ProjectivePoint) -> Point {
    let mut out = [0u8; 65];
    let sec1 = point.to_affine().to_sec1_point(false);
    let bytes = sec1.as_bytes();
    if bytes.len() == out.len() {
        out.copy_from_slice(bytes);
    }
    out
}

fn decode(point: &Point) -> Result<ProjectivePoint, ErrorTag> {
    let affine = AffinePoint::from_sec1_bytes(point).map_err(|_| ErrorTag::AuthBadShare)?;
    let projective = ProjectivePoint::from(affine);
    if bool::from(projective.is_identity()) {
        return Err(ErrorTag::AuthBadShare);
    }
    Ok(projective)
}

/// `M` and `N` are fixed valid points; the test
/// `m_and_n_are_the_rfc_points` pins that they decode.
fn constant(compressed: &[u8; 33]) -> ProjectivePoint {
    AffinePoint::from_sec1_bytes(compressed)
        .map(ProjectivePoint::from)
        .unwrap_or(ProjectivePoint::IDENTITY)
}

const fn hex33(text: &str) -> [u8; 33] {
    let bytes = text.as_bytes();
    let mut out = [0u8; 33];
    let mut i = 0;
    while i < 33 {
        out[i] = (nibble(bytes[2 * i]) << 4) | nibble(bytes[2 * i + 1]);
        i += 1;
    }
    out
}

const fn nibble(c: u8) -> u8 {
    match c {
        b'0'..=b'9' => c - b'0',
        b'a'..=b'f' => c - b'a' + 10,
        _ => 0,
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]

    use super::*;

    #[test]
    fn m_and_n_are_the_rfc_points() {
        for c in [M, N] {
            let point = constant(&c);
            assert!(!bool::from(point.is_identity()));
            assert_eq!(point.to_affine().to_sec1_point(true).as_bytes(), c);
        }
    }

    #[test]
    fn derive_stretches_the_code() {
        let a = derive("482913", "pair-1").unwrap();
        assert_ne!(a.w0, [0u8; 32]);
        assert_ne!(a.w1, [0u8; 32]);
        assert_ne!(a, derive("482914", "pair-1").unwrap());
        assert_ne!(a, derive("482913", "pair-2").unwrap());
    }
}
