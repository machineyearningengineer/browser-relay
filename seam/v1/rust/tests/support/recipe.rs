//! Fixtures for site recipes and the jar a recipe allows (SEAM C2). Every
//! site, name and value is synthetic.

use latch_seam::types::ErrorTag as E;
use latch_seam::validate::Target::{self, JarContents, SiteRecipe};
use serde_json::{Value, json};

use super::{Case, Input, MESSAGE_REFUSED};

/// The partitioned cookie's partition: under the site itself, set in a
/// frame with no cross-site ancestor.
pub(super) fn partition() -> Value {
    json!({ "top_level_site": "https://example.com", "has_cross_site_ancestor": false })
}

pub(super) fn with(mut v: Value, f: impl FnOnce(&mut Value)) -> Value {
    f(&mut v);
    v
}

/// A recipe naming one storage item of each kind: a host-only session
/// cookie, a domain cookie for the parent domain, a partitioned (CHIPS)
/// cookie, a localStorage key, an IndexedDB record and an OPFS file.
pub fn recipe() -> Value {
    json!({
        "type": "site_recipe",
        "site": "example.com",
        "version": 2,
        "origins": ["https://example.com", "https://app.example.com"],
        "cookies": [
            { "name": "sid", "domain": "app.example.com", "host_only": true, "path": "/" },
            { "name": "__Secure-auth", "domain": "example.com", "host_only": false, "path": "/" },
            { "name": "__Host-embed", "domain": "app.example.com", "host_only": true, "path": "/",
              "partition_key": partition() },
        ],
        "local_storage": [{ "origin": "https://app.example.com", "key": "auth.token" }],
        "indexed_db": [{ "origin": "https://app.example.com", "database": "session", "store": "keys",
            "key": "\"current\"" }],
        "opfs": [{ "origin": "https://app.example.com", "path": "/auth/state.bin" }],
        "logged_in": { "type": "fetch", "url": "https://app.example.com/api/me", "status": [200],
            "signed_out_path": "/login" },
    })
}

/// A jar holding every item the recipe names, with synthetic values.
pub(super) fn jar() -> Value {
    json!({
        "type": "jar_contents",
        "site": "example.com",
        "recipe_version": 2,
        "cookies": [
            { "name": "sid", "domain": "app.example.com", "host_only": true, "path": "/",
              "value": "synthetic-session", "secure": true, "http_only": true, "same_site": "lax" },
            { "name": "__Secure-auth", "domain": "example.com", "host_only": false, "path": "/",
              "value": "synthetic-auth", "expires_at_ms": 1_800_086_400_000u64, "secure": true,
              "http_only": true, "same_site": "strict" },
            { "name": "__Host-embed", "domain": "app.example.com", "host_only": true, "path": "/",
              "partition_key": partition(), "value": "synthetic-embed", "secure": true,
              "http_only": false, "same_site": "none" },
        ],
        "local_storage": [{ "origin": "https://app.example.com", "key": "auth.token", "value": "synthetic-token" }],
        "indexed_db": [{ "origin": "https://app.example.com", "database": "session", "store": "keys",
            "key": "\"current\"", "value": "{\"kid\":\"synthetic\"}" }],
        "opfs": [{ "origin": "https://app.example.com", "path": "/auth/state.bin", "content": "c3ludGhldGlj" }],
    })
}

pub(super) fn recipe_context() -> Value {
    json!({ "recipe_check": true })
}

pub(super) fn jar_context() -> Value {
    json!({ "recipe": recipe() })
}

pub(super) fn ok(
    name: &'static str,
    message: Target,
    description: &'static str,
    v: Value,
    context: Value,
) -> Case {
    Case {
        name,
        message,
        description,
        input: Input::json(&v),
        context: Some(context),
        reject: None,
    }
}

pub(super) fn no(
    name: &'static str,
    message: Target,
    tag: E,
    description: &'static str,
    v: Value,
    context: Value,
) -> Case {
    Case {
        name,
        message,
        description,
        input: Input::json(&v),
        context: Some(context),
        reject: Some((tag, MESSAGE_REFUSED)),
    }
}

pub fn accept_cases() -> Vec<Case> {
    vec![
        ok(
            "recipe-full",
            SiteRecipe,
            "A recipe naming a host-only cookie, a parent-domain cookie, a partitioned cookie, a localStorage key, an IndexedDB record, an OPFS file and a logged-in check.",
            recipe(),
            recipe_context(),
        ),
        ok(
            "recipe-cookies-only",
            SiteRecipe,
            "A recipe whose login is one cookie, with no other storage and no signed-out path.",
            with(recipe(), |v| {
                v["origins"] = json!(["https://example.com"]);
                v["cookies"] = json!([{ "name": "sid", "domain": "example.com", "host_only": true, "path": "/" }]);
                v["local_storage"] = json!([]);
                v["indexed_db"] = json!([]);
                v["opfs"] = json!([]);
                v["logged_in"] =
                    json!({ "type": "fetch", "url": "https://example.com/", "status": [200, 204] });
            }),
            recipe_context(),
        ),
        ok(
            "jar-contents-full",
            JarContents,
            "A jar holding every item its recipe names.",
            jar(),
            jar_context(),
        ),
        ok(
            "jar-contents-subset",
            JarContents,
            "A jar may hold fewer items than its recipe names.",
            with(jar(), |v| {
                v["cookies"] = json!([v["cookies"][0].clone()]);
                v["indexed_db"] = json!([]);
                v["opfs"] = json!([]);
            }),
            jar_context(),
        ),
        ok(
            "jar-cookie-at-limit",
            JarContents,
            "A cookie whose name and value are exactly 4096 bytes, set without a SameSite attribute.",
            with(jar(), |v| {
                v["cookies"][0]["value"] = json!("x".repeat(4093));
                v["cookies"][0]["same_site"] = json!("unspecified");
            }),
            jar_context(),
        ),
    ]
}
