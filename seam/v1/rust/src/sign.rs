//! Domain-separated Ed25519 signing for envelopes and the handshake proof.
//!
//! Every signature covers a fixed context string first, so a signature made
//! for one purpose (a latch lease, an envelope, a handshake) never verifies
//! as another:
//! - envelope: `latch-seam/v1/envelope\0`, the payload type in ASCII, `\0`,
//!   then the exact payload bytes;
//! - handshake proof: `latch-seam/v1/handshake\0`, then each transcript field
//!   as a 4-byte big-endian length and its bytes, in [`Transcript`] order;
//! - provider-channel proofs: `latch-seam/v1/provider\0`, then the fields of
//!   [`ProviderTranscript::bytes`] the same way.
//!
//! A key ID is the unpadded base64url of SHA-256 over the raw 32-byte public
//! key.
//!
//! Verification is strict and spelled out, so every runtime accepts exactly
//! the same signatures: the public key and the signature's `R` must be
//! canonical encodings of points that are not of small order, `S` must be
//! below the group order, and the equation is the cofactorless one.

use curve25519_dalek::edwards::CompressedEdwardsY;
use curve25519_dalek::scalar::Scalar;
use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use sha2::{Digest, Sha256};

use crate::decode::{b64url_decode, b64url_encode, decode_bytes};
use crate::types::{
    Capability, ChannelBinding, Envelope, ErrorTag, PayloadType, Scope, SessionLease,
};
use crate::validate::Target;

/// The context every envelope signature starts with.
pub const ENVELOPE_CONTEXT: &[u8] = b"latch-seam/v1/envelope\0";

/// The context every handshake proof starts with.
pub const HANDSHAKE_CONTEXT: &[u8] = b"latch-seam/v1/handshake\0";

/// The context every provider-channel proof starts with.
pub const PROVIDER_CONTEXT: &[u8] = b"latch-seam/v1/provider\0";

/// The key ID of a raw Ed25519 public key.
pub fn key_id(public_key: &VerifyingKey) -> String {
    b64url_encode(&Sha256::digest(public_key.as_bytes()))
}

/// The bytes an envelope signature covers.
pub fn envelope_signing_input(payload_type: PayloadType, payload: &[u8]) -> Vec<u8> {
    let kind = payload_type.to_string();
    let mut out = Vec::with_capacity(ENVELOPE_CONTEXT.len() + kind.len() + 1 + payload.len());
    out.extend_from_slice(ENVELOPE_CONTEXT);
    out.extend_from_slice(kind.as_bytes());
    out.push(0);
    out.extend_from_slice(payload);
    out
}

/// Signs `payload` as an envelope of `payload_type`.
pub fn sign_envelope(
    key: &SigningKey,
    payload_type: PayloadType,
    payload: &[u8],
) -> Result<Envelope, ErrorTag> {
    let sig = key.sign(&envelope_signing_input(payload_type, payload));
    let value = serde_json::json!({
        "payload_type": payload_type,
        "kid": key_id(&key.verifying_key()),
        "payload": b64url_encode(payload),
        "sig": b64url_encode(&sig.to_bytes()),
    });
    serde_json::from_value(value).map_err(|_| ErrorTag::SchemaInvalid)
}

/// Verifies an envelope against the trusted `keys` and returns its payload
/// bytes. Checks, in order: the key ID is known (`auth.unknown_key`), the
/// signature verifies over the payload type it claims (`auth.bad_signature`),
/// and that type is the one expected here (`auth.wrong_payload_type`).
pub fn open_envelope(
    envelope: &Envelope,
    keys: &[VerifyingKey],
    want: PayloadType,
) -> Result<Vec<u8>, ErrorTag> {
    let key = keys
        .iter()
        .find(|k| key_id(k) == *envelope.kid)
        .ok_or(ErrorTag::AuthUnknownKey)?;
    let payload = b64url_decode(&envelope.payload)?;
    let sig = signature(&envelope.sig)?;
    verify(
        key,
        &envelope_signing_input(envelope.payload_type, &payload),
        &sig,
    )?;
    if envelope.payload_type != want {
        return Err(ErrorTag::AuthWrongPayloadType);
    }
    Ok(payload)
}

/// Opens an envelope and decodes its payload as `target`. A payload that a
/// trusted key signed but that fails to parse or validate keeps its parse or
/// schema tag.
pub fn open_as<T: serde::de::DeserializeOwned>(
    envelope: &Envelope,
    keys: &[VerifyingKey],
    want: PayloadType,
    target: Target,
) -> Result<T, ErrorTag> {
    let payload = open_envelope(envelope, keys, want)?;
    decode_bytes(target, &payload)
}

/// What the handshake proof signs. Both sides build it from their own view
/// of the connection, so a proof replayed on another connection, nonce,
/// lease or binding fails.
#[derive(Clone, Debug)]
pub struct Transcript<'a> {
    /// The generation the client claims in `auth`.
    pub generation: &'a str,
    /// The relay host's nonce from `hello`, decoded.
    pub nonce: &'a [u8],
    /// SHA-256 of the session lease envelope's decoded payload bytes.
    pub lease_sha256: [u8; 32],
    /// The binding the relay host announced in `hello`.
    pub binding: ChannelBinding,
    /// The binding's value: empty for `unix`; for `tls-exporter`, the RFC 9266
    /// exporter: label `EXPORTER-Channel-Binding`, empty context, 32 bytes.
    /// `verify_auth` refuses any other length.
    pub binding_value: &'a [u8],
    /// The scope the client asks for in `auth`.
    pub scope: Scope,
    /// The capabilities the relay host offered in `hello`.
    pub hello_capabilities: &'a [Capability],
    /// The capabilities the client offers in `auth`.
    pub auth_capabilities: &'a [Capability],
}

impl Transcript<'_> {
    /// The exact bytes the session key signs.
    pub fn bytes(&self) -> Vec<u8> {
        let binding = self.binding.to_string();
        let scope = self.scope.to_string();
        let hello = capability_list(self.hello_capabilities);
        let auth = capability_list(self.auth_capabilities);
        let fields: [&[u8]; 8] = [
            self.generation.as_bytes(),
            self.nonce,
            &self.lease_sha256,
            binding.as_bytes(),
            self.binding_value,
            scope.as_bytes(),
            &hello,
            &auth,
        ];
        let mut out = HANDSHAKE_CONTEXT.to_vec();
        for field in fields {
            push_field(&mut out, field);
        }
        out
    }
}

/// A 4-byte big-endian length, then the bytes. Every field is bounded by the
/// schema far below 4 GiB.
pub(crate) fn push_field(out: &mut Vec<u8>, field: &[u8]) {
    let len = u32::try_from(field.len()).unwrap_or(u32::MAX);
    out.extend_from_slice(&len.to_be_bytes());
    out.extend_from_slice(field);
}

/// A capability list as one transcript field: each capability as its own
/// length-prefixed field, in the order sent.
pub(crate) fn capability_list(capabilities: &[Capability]) -> Vec<u8> {
    let mut out = Vec::new();
    for capability in capabilities {
        push_field(&mut out, capability.as_bytes());
    }
    out
}

/// Signs a handshake transcript with the session key.
pub fn sign_transcript(session_key: &SigningKey, transcript: &Transcript<'_>) -> String {
    b64url_encode(&session_key.sign(&transcript.bytes()).to_bytes())
}

/// What the relay host knows when an `auth` frame arrives.
#[derive(Clone, Debug)]
pub struct AuthContext<'a> {
    /// Provider keys trusted to sign session leases.
    pub provider_keys: &'a [VerifyingKey],
    /// The nonce sent in `hello`, decoded.
    pub nonce: &'a [u8],
    /// The binding announced in `hello`.
    pub binding: ChannelBinding,
    /// The binding's value on this connection.
    pub binding_value: &'a [u8],
    /// The capabilities offered in `hello`.
    pub hello_capabilities: &'a [Capability],
    /// The relay host's clock, in Unix milliseconds.
    pub now_ms: u64,
}

/// The authentication stage for an `auth` frame: the lease envelope, its
/// validity window, the session key's proof over this connection's
/// transcript, and the requested scope. Returns the lease. `generation`,
/// `capabilities` and `scope` are the ones the `auth` frame carries.
pub fn verify_auth(
    ctx: &AuthContext<'_>,
    generation: &str,
    capabilities: &[Capability],
    lease: &Envelope,
    proof: &str,
    scope: Scope,
) -> Result<SessionLease, ErrorTag> {
    let payload = open_envelope(lease, ctx.provider_keys, PayloadType::SessionLease)?;
    let decoded: SessionLease = decode_bytes(Target::SessionLease, &payload)?;
    if ctx.now_ms < *decoded.issued_at_ms {
        return Err(ErrorTag::AuthNotYetValid);
    }
    if ctx.now_ms >= *decoded.expires_at_ms {
        return Err(ErrorTag::AuthExpired);
    }
    check_binding_length(ctx.binding, ctx.binding_value)?;
    let session_key = public_key(&decoded.session_key)?;
    let transcript = Transcript {
        generation,
        nonce: ctx.nonce,
        lease_sha256: Sha256::digest(&payload).into(),
        binding: ctx.binding,
        binding_value: ctx.binding_value,
        scope,
        hello_capabilities: ctx.hello_capabilities,
        auth_capabilities: capabilities,
    };
    verify(&session_key, &transcript.bytes(), &signature(proof)?)?;
    if !decoded.scopes.0.contains(&scope) {
        return Err(ErrorTag::AuthScope);
    }
    Ok(decoded)
}

/// Which side of the provider channel a proof speaks for.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Role {
    /// The relay host, in `auth`.
    Host,
    /// The custody provider, in `welcome`.
    Provider,
}

/// What both provider-channel proofs sign. The relay host connects; the
/// provider sends `hello` with its nonce, the relay host answers `auth`
/// with its own nonce and its proof, and the provider answers `welcome`
/// with its proof, which also binds the channel ID and the latest entry
/// in its revocation log. Each side checks the other against the key it
/// pinned at pairing, so both are authenticated and both nonces are fresh.
#[derive(Clone, Debug)]
pub struct ProviderTranscript<'a> {
    /// The generation the relay host claims in `auth`.
    pub generation: &'a str,
    /// The provider's nonce from `hello`, decoded.
    pub provider_nonce: &'a [u8],
    /// The relay host's nonce from `auth`, decoded.
    pub host_nonce: &'a [u8],
    /// The binding the provider announced in `hello`.
    pub binding: ChannelBinding,
    /// The binding's value, as for [`Transcript::binding_value`].
    pub binding_value: &'a [u8],
    /// The capabilities the provider offered in `hello`.
    pub hello_capabilities: &'a [Capability],
    /// The capabilities the relay host offers in `auth`.
    pub auth_capabilities: &'a [Capability],
    /// The relay host's key ID from `auth`.
    pub host_kid: &'a str,
}

impl ProviderTranscript<'_> {
    /// The exact bytes a provider-channel proof signs: the role (`host` or
    /// `provider`), generation, provider nonce, host nonce, binding name,
    /// binding value, both capability lists, the host key ID, then the
    /// `welcome` fields (channel ID and revocation sequence number in
    /// decimal), both empty in the host's proof.
    pub fn bytes(&self, role: Role, welcome: Option<(&str, u64)>) -> Vec<u8> {
        let role_name: &[u8] = match role {
            Role::Host => b"host",
            Role::Provider => b"provider",
        };
        let binding = self.binding.to_string();
        let hello = capability_list(self.hello_capabilities);
        let auth = capability_list(self.auth_capabilities);
        let (channel_id, revocation_seq) = match welcome {
            Some((id, seq)) => (id.as_bytes().to_vec(), seq.to_string().into_bytes()),
            None => (Vec::new(), Vec::new()),
        };
        let fields: [&[u8]; 11] = [
            role_name,
            self.generation.as_bytes(),
            self.provider_nonce,
            self.host_nonce,
            binding.as_bytes(),
            self.binding_value,
            &hello,
            &auth,
            self.host_kid.as_bytes(),
            &channel_id,
            &revocation_seq,
        ];
        let mut out = PROVIDER_CONTEXT.to_vec();
        for field in fields {
            push_field(&mut out, field);
        }
        out
    }
}

/// Signs a provider-channel proof: the relay host's in `auth` (`welcome` is
/// `None`), or the provider's in `welcome`.
pub fn sign_provider_transcript(
    key: &SigningKey,
    transcript: &ProviderTranscript<'_>,
    role: Role,
    welcome: Option<(&str, u64)>,
) -> String {
    b64url_encode(&key.sign(&transcript.bytes(role, welcome)).to_bytes())
}

/// The provider's side of the provider handshake: checks the relay host's
/// `auth`. Order: the host key ID is one paired here (`auth.unknown_key`),
/// the binding value has its binding's length, and the proof verifies
/// (`auth.bad_signature`). Returns the host's key.
pub fn verify_provider_auth(
    host_keys: &[VerifyingKey],
    transcript: &ProviderTranscript<'_>,
    proof: &str,
) -> Result<VerifyingKey, ErrorTag> {
    let key = *host_keys
        .iter()
        .find(|k| key_id(k) == transcript.host_kid)
        .ok_or(ErrorTag::AuthUnknownKey)?;
    check_binding_length(transcript.binding, transcript.binding_value)?;
    verify(
        &key,
        &transcript.bytes(Role::Host, None),
        &signature(proof)?,
    )?;
    Ok(key)
}

/// The relay host's side: checks the provider's `welcome` against the
/// provider key pinned at pairing (`auth.bad_signature`).
pub fn verify_provider_welcome(
    provider_key: &VerifyingKey,
    transcript: &ProviderTranscript<'_>,
    channel_id: &str,
    revocation_seq: u64,
    proof: &str,
) -> Result<(), ErrorTag> {
    check_binding_length(transcript.binding, transcript.binding_value)?;
    let bytes = transcript.bytes(Role::Provider, Some((channel_id, revocation_seq)));
    verify(provider_key, &bytes, &signature(proof)?)
}

/// A binding value of the wrong length never verifies.
fn check_binding_length(binding: ChannelBinding, value: &[u8]) -> Result<(), ErrorTag> {
    let want = match binding {
        ChannelBinding::Unix => 0,
        ChannelBinding::TlsExporter => 32,
    };
    if value.len() != want {
        return Err(ErrorTag::AuthBadSignature);
    }
    Ok(())
}

/// Decodes a base64url Ed25519 public key. A schema-valid key that is not
/// the canonical encoding of a point outside the small-order subgroup fails
/// authentication.
pub fn public_key(text: &str) -> Result<VerifyingKey, ErrorTag> {
    let bytes: [u8; 32] = b64url_decode(text)?
        .try_into()
        .map_err(|_| ErrorTag::SchemaInvalid)?;
    if !strict_point(&bytes) {
        return Err(ErrorTag::AuthBadSignature);
    }
    VerifyingKey::from_bytes(&bytes).map_err(|_| ErrorTag::AuthBadSignature)
}

/// Strict Ed25519 verification, as the module documentation describes.
pub fn verify(key: &VerifyingKey, message: &[u8], sig: &Signature) -> Result<(), ErrorTag> {
    let s_canonical: bool = Scalar::from_canonical_bytes(*sig.s_bytes())
        .is_some()
        .into();
    if !strict_point(key.as_bytes()) || !strict_point(sig.r_bytes()) || !s_canonical {
        return Err(ErrorTag::AuthBadSignature);
    }
    key.verify_strict(message, sig)
        .map_err(|_| ErrorTag::AuthBadSignature)
}

/// Verifies raw bytes: a 32-byte public key and a 64-byte signature.
pub fn verify_raw(key: &[u8; 32], message: &[u8], sig: &[u8; 64]) -> Result<(), ErrorTag> {
    let key = VerifyingKey::from_bytes(key).map_err(|_| ErrorTag::AuthBadSignature)?;
    verify(&key, message, &Signature::from_bytes(sig))
}

/// The canonical encoding of a curve point that is not of small order.
fn strict_point(bytes: &[u8; 32]) -> bool {
    let compressed = CompressedEdwardsY(*bytes);
    compressed
        .decompress()
        .is_some_and(|point| point.compress() == compressed && !point.is_small_order())
}

fn signature(text: &str) -> Result<Signature, ErrorTag> {
    let bytes: [u8; 64] = b64url_decode(text)?
        .try_into()
        .map_err(|_| ErrorTag::SchemaInvalid)?;
    Ok(Signature::from_bytes(&bytes))
}
