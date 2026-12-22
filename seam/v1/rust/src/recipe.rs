//! Site recipes and the jar contents they allow (SEAM C2).
//!
//! [`well_formed`] holds the schema-stage rules a JSON Schema cannot state
//! for a `SiteRecipe` or a `JarContents`; [`check_recipe`] and
//! [`check_jar_contents`] are the meaning-stage checks. The TypeScript
//! mirrors are in `../ts/decode.mjs`.

use std::collections::HashSet;

use serde_json::Value;

use crate::types::{CookiePartition, ErrorTag, JarContents, SiteRecipe};
use crate::validate::Target;

/// The largest `JarContents` plaintext, in bytes: what fits in the 512 KiB
/// ciphertext limit after ChaCha20-Poly1305's 16-byte tag.
pub const JAR_PLAINTEXT_LIMIT: usize = 512 * 1024 - 16;

/// The largest cookie name and value together, in bytes, as browsers cap a
/// cookie.
pub const COOKIE_SIZE_LIMIT: usize = 4096;

/// The schema-stage rules for a site recipe or jar that the schema cannot
/// state: each storage item at most once (cookies by name, domain,
/// host-only flag, path and partition; the rest by origin and name); an
/// IndexedDB key that is canonical JSON of a string, integer or array of
/// those; an IndexedDB value that is JSON under the parse stage's rules; no
/// `.` or `..` in an OPFS path, a cookie path or the signed-out path (an
/// OPFS name is literal and holds no `\`; a cookie or signed-out path holds
/// neither `%` nor `\`, so these are the only spellings of a dot segment);
/// a cookie prefix's rules (`__Secure-` is secure; `__Host-` is secure,
/// host-only and at `/`; `__Http-` and `__Host-Http-` are also HttpOnly);
/// no dot segment in
/// a cookie path; and in a jar, at least one item, a partitioned or
/// `SameSite=None` cookie is secure and a cookie's name and value fit in
/// 4096 bytes.
pub(crate) fn well_formed(target: Target, value: &Value) -> bool {
    let jar = matches!(target, Target::JarContents);
    let items = |field: &str| value[field].as_array().map_or(&[][..], Vec::as_slice);
    let cookies = items("cookies");
    let idb = items("indexed_db");
    let opfs = items("opfs");
    let empty = cookies.is_empty()
        && items("local_storage").is_empty()
        && idb.is_empty()
        && opfs.is_empty();
    !(jar && empty)
        && unique(
            cookies,
            &["name", "domain", "host_only", "path", "partition_key"],
        )
        && unique(items("local_storage"), &["origin", "key"])
        && unique(idb, &["origin", "database", "store", "key"])
        && unique(opfs, &["origin", "path"])
        && cookies.iter().all(|c| cookie_ok(c, jar))
        && idb.iter().all(|i| {
            i["key"].as_str().is_some_and(idb_key_canonical)
                && (!jar
                    || i["value"]
                        .as_str()
                        .is_some_and(|v| crate::json::parse(v.as_bytes()).is_ok()))
        })
        && opfs
            .iter()
            .all(|f| f["path"].as_str().is_some_and(no_dot_segments))
        && value["logged_in"]["signed_out_path"]
            .as_str()
            .is_none_or(no_dot_segments)
}

/// No two items share the identity the fields give.
fn unique(items: &[Value], fields: &[&str]) -> bool {
    let mut seen = HashSet::new();
    items.iter().all(|item| {
        let id: Vec<String> = fields.iter().map(|f| identity(&item[*f])).collect();
        seen.insert(id)
    })
}

/// A field's value as part of an identity; a partition by its two fields,
/// whatever their order in the input.
fn identity(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Object(o) => format!(
            "{}\u{0}{}",
            o.get("top_level_site")
                .map_or(String::new(), Value::to_string),
            o.get("has_cross_site_ancestor")
                .map_or(String::new(), Value::to_string)
        ),
        other => other.to_string(),
    }
}

/// A cookie's prefix rules (names compared without case, as Chromium
/// does): `__Secure-` is secure; `__Host-` is secure, host-only and at `/`;
/// `__Http-` is secure and HttpOnly; `__Host-Http-` is all of those. Its
/// path never has a `.` or `..` segment, so the browser stores it as
/// written. In a jar, a partitioned or `SameSite=None` cookie is secure and
/// name and value fit in 4096 bytes.
fn cookie_ok(c: &Value, jar: bool) -> bool {
    let name = c["name"].as_str().unwrap_or_default().to_ascii_lowercase();
    let host_prefix = name.starts_with("__host-");
    let http_prefix = name.starts_with("__http-") || name.starts_with("__host-http-");
    let prefixed = host_prefix || http_prefix || name.starts_with("__secure-");
    if host_prefix && (c["host_only"] != true || c["path"] != "/") {
        return false;
    }
    if !c["path"].as_str().is_some_and(no_dot_segments) {
        return false;
    }
    if !jar {
        return true;
    }
    if http_prefix && c["http_only"] != true {
        return false;
    }
    let secure = c["secure"] == true;
    let needs_secure = prefixed || c.get("partition_key").is_some() || c["same_site"] == "none";
    let size = c["name"].as_str().map_or(0, str::len) + c["value"].as_str().map_or(0, str::len);
    (secure || !needs_secure) && size <= COOKIE_SIZE_LIMIT
}

/// An IndexedDB key written as canonical JSON: a string, an integer or an
/// array of those, with no whitespace and no escape it does not need.
fn idb_key_canonical(text: &str) -> bool {
    fn key(v: &Value) -> bool {
        match v {
            Value::String(_) | Value::Number(_) => true,
            Value::Array(items) => items.iter().all(key),
            _ => false,
        }
    }
    crate::json::parse(text.as_bytes())
        .is_ok_and(|v| key(&v) && serde_json::to_string(&v).is_ok_and(|s| s == text))
}

/// A path with no `.` or `..` segment.
fn no_dot_segments(path: &str) -> bool {
    path.split('/')
        .skip(1)
        .all(|segment| segment != "." && segment != "..")
}

/// The host of a canonical origin: no scheme, no port.
fn origin_host(origin: &str) -> &str {
    let authority = origin.split_once("://").map_or(origin, |(_, a)| a);
    match authority.rfind(':') {
        Some(i) if !authority[i..].contains(']') => &authority[..i],
        _ => authority,
    }
}

/// A domain at or below the recipe's site.
fn within(domain: &str, site: &str) -> bool {
    domain == site
        || domain
            .strip_suffix(site)
            .is_some_and(|rest| rest.ends_with('.'))
}

/// A dotted-decimal IPv4 address (an IPv6 one is bracketed and fails the
/// domain pattern).
fn is_ipv4(host: &str) -> bool {
    host.bytes().all(|b| b.is_ascii_digit() || b == b'.')
}

/// A site recipe's own rules (SEAM C2), after the schema stage. The recipe's
/// `site` is its registrable domain (checked in review, since the public
/// suffix list is not part of the contract); every origin is https and at
/// or below the site; every storage item is at one of them; a host-only
/// cookie's domain is the host of one, and any other cookie's domain is
/// that host or a parent domain of it, at or below the site, and never an
/// IP address; a partitioned cookie is partitioned under the site itself;
/// the logged-in check's URL is at one of the origins. Anything else is
/// `meaning.not_in_recipe`.
pub fn check_recipe(recipe: &SiteRecipe) -> Result<(), ErrorTag> {
    let site = recipe.site.as_str();
    let origins: Vec<&str> = recipe.origins.0.iter().map(|o| o.as_str()).collect();
    let listed = |o: &str| origins.contains(&o);
    let origins_ok = origins
        .iter()
        .all(|o| o.starts_with("https://") && within(origin_host(o), site));
    let site_key = format!("https://{site}");
    let cookies = recipe.cookies.0.iter().all(|c| {
        let domain = c.domain.as_str();
        let partition = c
            .partition_key
            .as_ref()
            .is_none_or(|p| p.top_level_site.as_str() == site_key);
        let scoped = c.host_only.0 || (!is_ipv4(domain) && within(domain, site));
        partition
            && scoped
            && origins.iter().any(|o| {
                let host = origin_host(o);
                host == domain || (!c.host_only.0 && within(host, domain))
            })
    });
    let storage = recipe
        .local_storage
        .0
        .iter()
        .all(|k| listed(k.origin.as_str()))
        && recipe
            .indexed_db
            .0
            .iter()
            .all(|k| listed(k.origin.as_str()))
        && recipe.opfs.0.iter().all(|f| listed(f.origin.as_str()));
    let url = recipe.logged_in.url.as_str();
    let check_at = origins.iter().any(|o| {
        url.strip_prefix(o)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
    });
    if origins_ok && cookies && storage && check_at {
        Ok(())
    } else {
        Err(ErrorTag::MeaningNotInRecipe)
    }
}

fn same_partition(a: Option<&CookiePartition>, b: Option<&CookiePartition>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(a), Some(b)) => {
            a.top_level_site.as_str() == b.top_level_site.as_str()
                && a.has_cross_site_ancestor.0 == b.has_cross_site_ancestor.0
        }
        _ => false,
    }
}

/// The relay host's check of an opened jar against the recipe it holds for
/// the jar's site (SEAM C2): the same site and recipe version, and every
/// item one the recipe names: a cookie by name, domain, host-only flag, path
/// and partition; a localStorage key, an IndexedDB record or an OPFS file by
/// origin and name. Anything else is `meaning.not_in_recipe`, and the host
/// imports nothing from the jar.
pub fn check_jar_contents(jar: &JarContents, recipe: &SiteRecipe) -> Result<(), ErrorTag> {
    let cookies = jar.cookies.0.iter().all(|c| {
        recipe.cookies.0.iter().any(|s| {
            s.name == c.name
                && s.domain == c.domain
                && s.host_only == c.host_only
                && s.path == c.path
                && same_partition(s.partition_key.as_ref(), c.partition_key.as_ref())
        })
    });
    let local = jar.local_storage.0.iter().all(|i| {
        recipe
            .local_storage
            .0
            .iter()
            .any(|k| k.origin == i.origin && k.key == i.key)
    });
    let idb = jar.indexed_db.0.iter().all(|i| {
        recipe.indexed_db.0.iter().any(|k| {
            k.origin == i.origin && k.database == i.database && k.store == i.store && k.key == i.key
        })
    });
    let opfs = jar.opfs.0.iter().all(|i| {
        recipe
            .opfs
            .0
            .iter()
            .any(|f| f.origin == i.origin && f.path == i.path)
    });
    if jar.site == recipe.site
        && jar.recipe_version == recipe.version
        && cookies
        && local
        && idb
        && opfs
    {
        Ok(())
    } else {
        Err(ErrorTag::MeaningNotInRecipe)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn idb_keys() {
        for ok in [r#""current""#, "7", "-3", r#"["a",1,["b"]]"#, "[]"] {
            assert!(idb_key_canonical(ok), "{ok}");
        }
        for bad in [
            "unquoted",
            "{}",
            "null",
            "true",
            "1.5",
            "1e2",
            " 7",
            r#"["a", 1]"#,
            r#""\/""#,
        ] {
            assert!(!idb_key_canonical(bad), "{bad}");
        }
    }

    #[test]
    fn jar_plaintext_limit() {
        let over = vec![b' '; JAR_PLAINTEXT_LIMIT + 1];
        assert_eq!(
            crate::decode::decode_value(Target::JarContents, &over),
            Err(ErrorTag::ParseTooLarge)
        );
        let at = vec![b' '; JAR_PLAINTEXT_LIMIT];
        assert_ne!(
            crate::decode::decode_value(Target::JarContents, &at),
            Err(ErrorTag::ParseTooLarge)
        );
    }

    #[test]
    fn dot_segments() {
        assert!(no_dot_segments("/login"));
        assert!(no_dot_segments("/a/.well-known"));
        assert!(!no_dot_segments("/./login"));
        assert!(!no_dot_segments("/a/../b"));
        assert!(!no_dot_segments("/."));
    }
}
