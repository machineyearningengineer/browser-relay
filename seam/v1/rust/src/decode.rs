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
/// The schema stage is the validator, then the rules a JSON Schema cannot
/// state: every origin is canonical (in a descriptor, a decision, an
/// approval, a site recipe and a jar), a recipe or jar is well formed
/// ([`crate::recipe`]; a jar's plaintext is at most
/// [`JAR_PLAINTEXT_LIMIT`](crate::recipe::JAR_PLAINTEXT_LIMIT) bytes), a
/// descriptor's `url` is at its
/// `origin`, including a descriptor a provider-channel `describe` carries,
/// only a WebSocket is `reported_only`, a session lease's parent outlives it,
/// a passkey ceremony's origin is at
/// or below its RP ID, and a sync reply's state is one a
/// host can hold.
pub fn decode_value(target: Target, bytes: &[u8]) -> Result<Value, ErrorTag> {
    if matches!(target, Target::JarContents) && bytes.len() > crate::recipe::JAR_PLAINTEXT_LIMIT {
        return Err(ErrorTag::ParseTooLarge);
    }
    let value = crate::json::parse(bytes)?;
    if !target.is_valid(&value) {
        return Err(ErrorTag::SchemaInvalid);
    }
    let checked = match target {
        Target::Decision | Target::Approval | Target::Descriptor => Some(&value),
        Target::HostToProvider if value["type"] == "describe" => Some(&value["descriptor"]),
        _ => None,
    };
    if let Some(object) = checked {
        let origins_canonical = ["origin", "initiator"]
            .iter()
            .filter_map(|field| object[field].as_str())
            .all(canonical_origin);
        let reported = &object["reported_only"];
        let reported_well =
            reported.is_null() || (*reported == true && object["op"] == "websocket");
        if !origins_canonical || !url_at_origin(object) || !reported_well {
            return Err(ErrorTag::SchemaInvalid);
        }
    }
    let ceremony = match target {
        Target::PasskeyApproval => Some(&value["ceremony"]),
        Target::HostToProvider if value["type"] == "passkey_request" => Some(&value["ceremony"]),
        _ => None,
    };
    if ceremony.is_some_and(|c| !crate::passkey::origin_in_rp(c)) {
        return Err(ErrorTag::SchemaInvalid);
    }
    if matches!(target, Target::SessionLease) && !parent_outlives(&value) {
        return Err(ErrorTag::SchemaInvalid);
    }
    if matches!(target, Target::SyncReply) && !sync_state_consistent(&value["state"]) {
        return Err(ErrorTag::SchemaInvalid);
    }
    if matches!(target, Target::SiteRecipe | Target::JarContents)
        && !(recipe_origins_canonical(&value) && crate::recipe::well_formed(target, &value))
    {
        return Err(ErrorTag::SchemaInvalid);
    }
    Ok(value)
}

/// A session lease that gives its parent's expiry names that parent and does
/// not outlive it.
fn parent_outlives(lease: &Value) -> bool {
    lease["parent_expires_at_ms"].as_u64().is_none_or(|parent| {
        lease["parent_lease_id"].is_string()
            && lease["expires_at_ms"]
                .as_u64()
                .is_some_and(|own| own <= parent)
    })
}

/// A sync state a relay host can hold: a locked switch is off, and each
/// site appears once.
fn sync_state_consistent(state: &Value) -> bool {
    if state["locked"] == true && state["sync"] != "off" {
        return false;
    }
    let mut seen = std::collections::HashSet::new();
    state["sites"]
        .as_array()
        .is_none_or(|sites| sites.iter().all(|s| seen.insert(s["site"].as_str())))
}

/// Every origin in a site recipe or jar (`origins`, and each `origin` and
/// partition `top_level_site` at any depth) is canonical.
fn recipe_origins_canonical(value: &Value) -> bool {
    match value {
        Value::Object(map) => map.iter().all(|(key, v)| match (key.as_str(), v) {
            ("origin" | "top_level_site", Value::String(s)) => canonical_origin(s),
            ("origins", Value::Array(items)) => items
                .iter()
                .all(|o| o.as_str().is_some_and(canonical_origin)),
            _ => recipe_origins_canonical(v),
        }),
        Value::Array(items) => items.iter().all(recipe_origins_canonical),
        _ => true,
    }
}

/// Whether a schema-valid origin is exactly how the WHATWG URL standard
/// serializes it, so two spellings of one origin cannot both pass: no
/// default port, a port from 1 to 65535 without leading zeros, a host that
/// ends in a number only as a dotted-decimal IPv4 address, and an IPv6
/// address in its compressed form. Domain labels are not checked further:
/// `xn--` labels are compared as written, without punycode validation.
pub fn canonical_origin(origin: &str) -> bool {
    let Some((scheme, authority)) = origin.split_once("://") else {
        return false;
    };
    let (host, port) = match authority.rfind(':') {
        Some(i) if !authority[i..].contains(']') => (&authority[..i], Some(&authority[i + 1..])),
        _ => (authority, None),
    };
    if let Some(port) = port {
        let default = if scheme == "https" { "443" } else { "80" };
        if port.starts_with('0') || port == default || port.parse::<u16>().is_err() {
            return false;
        }
    }
    match host.strip_prefix('[').and_then(|h| h.strip_suffix(']')) {
        Some(address) => address
            .parse::<std::net::Ipv6Addr>()
            .is_ok_and(|parsed| ipv6_text(parsed) == address),
        None => canonical_domain(host),
    }
}

/// A host whose last label is a number is an IPv4 address to a browser, so
/// it must be four decimal octets without leading zeros.
fn canonical_domain(host: &str) -> bool {
    let last = host.rsplit('.').next().unwrap_or(host);
    let digits = |text: &str, hex: bool| {
        text.bytes().all(|b| {
            if hex {
                b.is_ascii_hexdigit()
            } else {
                b.is_ascii_digit()
            }
        })
    };
    let number = !last.is_empty()
        && (digits(last, false) || last.strip_prefix("0x").is_some_and(|h| digits(h, true)));
    if !number {
        return true;
    }
    let octets: Vec<&str> = host.split('.').collect();
    octets.len() == 4
        && octets.iter().all(|octet| {
            !octet.is_empty()
                && digits(octet, false)
                && (*octet == "0" || !octet.starts_with('0'))
                && octet.parse::<u8>().is_ok()
        })
}

/// The WHATWG serialization of an IPv6 address: lowercase hex pieces
/// without leading zeros, the first longest run of two or more zero pieces
/// as `::`.
fn ipv6_text(address: std::net::Ipv6Addr) -> String {
    let pieces = address.segments();
    let (mut compress, mut longest, mut i) = (None, 1, 0);
    while i < 8 {
        let run = pieces[i..].iter().take_while(|&&piece| piece == 0).count();
        if run > longest {
            (compress, longest) = (Some(i), run);
        }
        i += run.max(1);
    }
    let mut text = String::new();
    let mut i = 0;
    while i < 8 {
        if compress == Some(i) {
            text.push_str(if i == 0 { "::" } else { ":" });
            i += longest;
            continue;
        }
        text.push_str(&format!("{:x}", pieces[i]));
        if i < 7 {
            text.push(':');
        }
        i += 1;
    }
    text
}

/// Whether a schema-valid descriptor's `url`, unless absent or
/// `about:blank`, has exactly the descriptor's `origin` as its scheme and
/// authority. Both omit default ports, so `:443` on one side only fails. A
/// WebSocket always has a handshake URL, never `about:blank`.
fn url_at_origin(descriptor: &Value) -> bool {
    let (Some(url), Some(origin)) = (descriptor["url"].as_str(), descriptor["origin"].as_str())
    else {
        return true;
    };
    if url == "about:blank" {
        return descriptor["op"] != "websocket";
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
