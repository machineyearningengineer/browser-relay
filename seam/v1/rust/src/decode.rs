//! The decoding stages and their error tags.
//!
//! Every message goes through parse ([`crate::json`]), schema
//! ([`crate::validate`]), authentication ([`crate::sign`]) and meaning
//! ([`crate::meaning`]), in that order. A tag's prefix names the stage that
//! produced it.

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::de::DeserializeOwned;
use serde_json::Value;

use crate::types::ErrorTag;
use crate::validate::Target;

/// A decoding stage.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Stage {
    /// Bytes to a JSON value.
    Parse,
    /// The JSON value against the schema.
    Schema,
    /// Signatures, keys, validity windows and scopes.
    Auth,
    /// Checks against the receiver's state.
    Meaning,
}

impl Stage {
    /// The stage that produces `tag`.
    pub fn of(tag: ErrorTag) -> Stage {
        let name = tag.to_string();
        match name.split('.').next() {
            Some("parse") => Stage::Parse,
            Some("schema") => Stage::Schema,
            Some("auth") => Stage::Auth,
            _ => Stage::Meaning,
        }
    }

    /// The stage's name as fixtures spell it.
    pub fn name(self) -> &'static str {
        match self {
            Stage::Parse => "parse",
            Stage::Schema => "schema",
            Stage::Auth => "auth",
            Stage::Meaning => "meaning",
        }
    }
}

/// Runs the parse and schema stages and returns the checked JSON value.
/// The schema stage is the validator, then the one cross-field rule a JSON
/// Schema cannot state: a descriptor's `url` is at its `origin`.
pub fn decode_value(target: Target, bytes: &[u8]) -> Result<Value, ErrorTag> {
    let value = crate::json::parse(bytes)?;
    if !target.is_valid(&value) {
        return Err(ErrorTag::SchemaInvalid);
    }
    if target == Target::Descriptor && !url_at_origin(&value) {
        return Err(ErrorTag::SchemaInvalid);
    }
    Ok(value)
}

/// Whether a schema-valid descriptor's `url`, unless absent or
/// `about:blank`, has exactly the descriptor's `origin` as its scheme and
/// authority. Both omit default ports, so `:443` on one side only fails.
fn url_at_origin(descriptor: &Value) -> bool {
    let (Some(url), Some(origin)) = (descriptor["url"].as_str(), descriptor["origin"].as_str())
    else {
        return true;
    };
    if url == "about:blank" {
        return true;
    }
    let authority_start = url.find("://").map_or(0, |i| i + 3);
    let end = url[authority_start..]
        .find('/')
        .map_or(url.len(), |i| authority_start + i);
    url[..end] == *origin
}

/// Runs the parse and schema stages and returns the typed message.
pub fn decode_bytes<T: DeserializeOwned>(target: Target, bytes: &[u8]) -> Result<T, ErrorTag> {
    let value = decode_value(target, bytes)?;
    serde_json::from_value(value).map_err(|_| ErrorTag::SchemaInvalid)
}

/// Encodes bytes as unpadded base64url.
pub fn b64url_encode(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

/// Decodes unpadded, canonical base64url. Anything else, including padding
/// and non-zero trailing bits, is `schema.invalid`; the schema patterns
/// already refuse it, so this only guards callers that skip the schema.
pub fn b64url_decode(text: &str) -> Result<Vec<u8>, ErrorTag> {
    let bytes = URL_SAFE_NO_PAD
        .decode(text)
        .map_err(|_| ErrorTag::SchemaInvalid)?;
    if b64url_encode(&bytes) != text {
        return Err(ErrorTag::SchemaInvalid);
    }
    Ok(bytes)
}
