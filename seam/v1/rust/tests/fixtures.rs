//! The committed fixtures are exactly what the builders produce, and every
//! one decodes as it says. `SEAM_WRITE_FIXTURES=1 cargo test -p latch-seam
//! --test fixtures` rewrites them.

#![allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]

mod support;

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use ed25519_dalek::VerifyingKey;
use latch_seam::decode::{Stage, b64url_decode};
use serde_json::Value;

fn root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../fixtures")
}

fn pretty(value: &Value) -> String {
    let mut text = serde_json::to_string_pretty(value).expect("json");
    text.push('\n');
    text
}

/// Every file the builders produce, by path under `fixtures/`.
fn generated() -> BTreeMap<String, String> {
    let mut files = BTreeMap::new();
    files.insert("keys.json".to_string(), pretty(&support::keys_json()));
    files.insert(
        "ed25519.json".to_string(),
        pretty(&support::ed25519::vectors()),
    );
    let cases = support::accept::cases()
        .into_iter()
        .chain(support::reject::cases())
        .chain(support::reject_more::cases());
    for case in cases {
        let previous = files.insert(case.file_name(), pretty(&case.to_json()));
        assert!(previous.is_none(), "duplicate fixture {}", case.name);
    }
    files
}

fn committed() -> BTreeMap<String, String> {
    let mut files = BTreeMap::new();
    for dir in ["", "accept", "reject"] {
        let Ok(entries) = fs::read_dir(root().join(dir)) else {
            continue;
        };
        for entry in entries {
            let path = entry.expect("entry").path();
            if path.extension().is_some_and(|e| e == "json") {
                let name = path
                    .file_name()
                    .expect("name")
                    .to_string_lossy()
                    .into_owned();
                let rel = if dir.is_empty() {
                    name
                } else {
                    format!("{dir}/{name}")
                };
                files.insert(rel, fs::read_to_string(&path).expect("read"));
            }
        }
    }
    files
}

/// Runs as one test so rewriting never races reading.
#[test]
fn fixtures() {
    committed_fixtures_match_the_builders();
    every_fixture_decodes_as_it_says();
    ed25519_vectors_verify_as_they_say();
}

fn ed25519_vectors_verify_as_they_say() {
    let text = fs::read_to_string(root().join("ed25519.json")).expect("ed25519.json");
    let file: Value = serde_json::from_str(&text).expect("vectors");
    let vectors = file["vectors"].as_array().expect("vectors");
    assert!(!vectors.is_empty(), "no vectors");
    let mut failures = Vec::new();
    for v in vectors {
        let hex = |k: &str| support::ed25519::unhex(v[k].as_str().expect(k));
        let key: [u8; 32] = hex("key").try_into().expect("32-byte key");
        let sig: [u8; 64] = hex("sig").try_into().expect("64-byte signature");
        let got = latch_seam::sign::verify_raw(&key, &hex("msg"), &sig).is_ok();
        if Some(got) != v["valid"].as_bool() {
            failures.push(format!("{}: verified {got}", v["name"]));
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

fn committed_fixtures_match_the_builders() {
    let want = generated();
    if std::env::var_os("SEAM_WRITE_FIXTURES").is_some() {
        for dir in ["accept", "reject"] {
            let _ = fs::remove_dir_all(root().join(dir));
            fs::create_dir_all(root().join(dir)).expect("mkdir");
        }
        for (rel, text) in &want {
            fs::write(root().join(rel), text).expect("write");
        }
    }
    let have = committed();
    let stale: Vec<_> = have.keys().filter(|k| !want.contains_key(*k)).collect();
    let missing: Vec<_> = want.keys().filter(|k| !have.contains_key(*k)).collect();
    let changed: Vec<_> = want
        .iter()
        .filter(|(k, v)| have.get(*k).is_some_and(|h| h != *v))
        .map(|(k, _)| k)
        .collect();
    assert!(
        stale.is_empty() && missing.is_empty() && changed.is_empty(),
        "fixtures differ from the builders (rerun with SEAM_WRITE_FIXTURES=1): stale {stale:?}, missing {missing:?}, changed {changed:?}"
    );
}

fn every_fixture_decodes_as_it_says() {
    let keys_json: Value =
        serde_json::from_str(&fs::read_to_string(root().join("keys.json")).expect("keys.json"))
            .expect("keys");
    let keys: BTreeMap<String, VerifyingKey> = keys_json["keys"]
        .as_object()
        .expect("keys")
        .iter()
        .map(|(label, k)| {
            let bytes: [u8; 32] = b64url_decode(k["public_key"].as_str().expect("public_key"))
                .expect("b64")
                .try_into()
                .expect("32 bytes");
            (
                label.clone(),
                VerifyingKey::from_bytes(&bytes).expect("key"),
            )
        })
        .collect();
    let mut failures = Vec::new();
    let mut count = 0;
    for (rel, text) in committed() {
        if !rel.contains('/') {
            continue;
        }
        count += 1;
        let fixture: Value = serde_json::from_str(&text).expect("fixture");
        let expect = &fixture["expect"];
        let got = support::run(&fixture, &keys);
        let ok = match (&got, expect["accept"].as_bool()) {
            (Ok(()), Some(true)) => true,
            (Err(tag), None) => {
                expect["error"] == tag.to_string()
                    && expect["stage"] == Stage::of(*tag).name()
                    && expect["state"] == support::disposition(&fixture)
            }
            _ => false,
        };
        if !ok {
            failures.push(format!("{rel}: got {got:?}, expected {expect}"));
        }
    }
    assert!(count > 0, "no fixtures found");
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}
