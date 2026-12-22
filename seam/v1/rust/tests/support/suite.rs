//! The shared acceptance suite's data in `seam/v1/suite/`: every value it
//! names is one the schema accepts, and the policy matrix keeps its own
//! rules (precedence, and no standing grant for pay, send, delete or
//! unknown).

use std::collections::BTreeSet;
use std::fs;
use std::path::Path;

use latch_seam::decode::decode_value;
use latch_seam::types::Capability;
use latch_seam::validate::Target;
use serde_json::{Value, json};

use super::build;

const LEVELS: [&str; 3] = ["strict", "default", "trusted"];

fn load(dir: &Path, name: &str) -> Value {
    let text = fs::read_to_string(dir.join(name)).expect("suite file");
    serde_json::from_str(&text).expect("suite json")
}

fn schema_enum(schema: &Value, def: &str) -> Vec<String> {
    schema["$defs"][def]["enum"]
        .as_array()
        .expect("enum")
        .iter()
        .map(|v| v.as_str().expect("enum value").to_owned())
        .collect()
}

/// The verdict as a decision carries it: a gate needs a request ID.
fn verdict_on_wire(expect: &Value) -> Value {
    let mut verdict = expect.clone();
    if verdict["type"] == "gate" {
        verdict["request_id"] = json!("req-1");
    }
    verdict
}

fn rank(order: &[String], verdict: &str) -> usize {
    order
        .iter()
        .position(|v| v == verdict)
        .expect("verdict in precedence")
}

fn verdict_name(expect: &Value) -> &str {
    match expect["type"].as_str().expect("verdict type") {
        "gate" => expect["kind"].as_str().expect("gate kind"),
        other => other,
    }
}

pub fn check(dir: &Path, schema: &Value) {
    policy_matrix(&load(dir, "policy-matrix.json"), schema);
    redaction(&load(dir, "redaction.json"));
}

fn policy_matrix(matrix: &Value, schema: &Value) {
    assert_eq!(schema_enum(schema, "PolicyLevel"), LEVELS, "PolicyLevel");
    let classes = schema_enum(schema, "ConsequenceClass");
    let order: Vec<String> = serde_json::from_value(matrix["precedence"].clone()).expect("order");
    assert_eq!(order, ["deny", "human_step", "ask", "allow"]);
    let never: BTreeSet<String> =
        serde_json::from_value(matrix["never_standing"].clone()).expect("never_standing");
    let known: BTreeSet<&String> = matrix["given"].as_object().expect("given").keys().collect();
    let facts: BTreeSet<String> =
        serde_json::from_value(matrix["descriptor"].clone()).expect("descriptor");
    for fact in &facts {
        assert!(
            known.contains(fact),
            "descriptor fact {fact} is undocumented"
        );
    }
    for p in matrix["precedence_cases"]
        .as_array()
        .expect("precedence_cases")
    {
        let strongest = p["rules"]
            .as_array()
            .expect("rules")
            .iter()
            .map(|r| r.as_str().expect("rule"))
            .min_by_key(|r| rank(&order, r))
            .expect("one rule");
        assert_eq!(p["expect"], strongest, "precedence {p}");
    }
    let mut cells = BTreeSet::new();
    let mut names = BTreeSet::new();
    for case in matrix["cases"].as_array().expect("cases") {
        let name = case["name"].as_str().expect("name");
        assert!(names.insert(name), "{name}: duplicate name");
        let level = case["level"].as_str().expect("level");
        let class = case["class"].as_str().expect("class");
        assert!(LEVELS.contains(&level), "{name}: level {level}");
        assert!(classes.iter().any(|c| c == class), "{name}: class {class}");
        cells.insert((level, class));
        let given = case["given"].as_object().expect("given");
        for key in given.keys() {
            assert!(known.contains(key), "{name}: given {key} is undocumented");
        }
        // Adapter evidence travels only under seam.money (Capability), so a
        // case whose descriptor carries it holds only for a provider
        // offering it; suites read `requires` instead of inferring it.
        if let Some(adapter) = given.get("adapter") {
            assert!(adapter.is_boolean(), "{name}: adapter must be a boolean");
        }
        if given.get("adapter") == Some(&json!(true)) {
            assert_eq!(
                case["requires"], "seam.money",
                "{name}: adapter evidence needs requires seam.money"
            );
        }
        if let Some(requires) = case.get("requires") {
            // Capability is an open pattern; seam/v1's names are listed in
            // its description.
            let requires = requires.as_str().expect("requires");
            assert!(
                Capability::try_from(requires).is_ok(),
                "{name}: requires {requires:?} is not a capability name"
            );
            let defined = schema["$defs"]["Capability"]["description"]
                .as_str()
                .expect("Capability description");
            assert!(
                defined.contains(&format!(" {requires} (")),
                "{name}: requires {requires}, which seam/v1 does not define"
            );
        }
        let descriptor = matrix_descriptor(class, given, &facts);
        assert!(
            Target::Descriptor.is_valid(&descriptor),
            "{name}: descriptor"
        );
        let mut decision = build::decision(verdict_on_wire(&case["expect"]));
        decision["class"] = json!(class);
        assert!(Target::Decision.is_valid(&decision), "{name}: verdict");
        let relaxed = level == "trusted" && given.get("relaxed") == Some(&json!(true));
        if never.contains(class) && !relaxed {
            assert_ne!(case["expect"]["type"], "allow", "{name}: {class} allowed");
            assert_ne!(
                case["approval_grants_standing"], true,
                "{name}: standing {class}"
            );
        }
        if case["expect"]["type"] == "gate" {
            assert!(
                case.get("approval_grants_standing").is_some()
                    || verdict_name(&case["expect"]) == "human_step",
                "{name}: say whether approval leaves a standing grant"
            );
        }
    }
    for level in LEVELS {
        for class in &classes {
            assert!(
                cells.contains(&(level, class.as_str())),
                "no case for {level} {class}"
            );
        }
    }
}

/// The action descriptor a matrix case describes: its descriptor facts
/// become fields, and evidence is present only when an adapter read it.
fn matrix_descriptor(
    class: &str,
    given: &serde_json::Map<String, Value>,
    facts: &BTreeSet<String>,
) -> Value {
    let mut descriptor = build::action();
    descriptor["class"] = json!(class);
    let d = descriptor.as_object_mut().expect("descriptor");
    if given.get("adapter") != Some(&json!(true)) {
        d.remove("evidence");
    }
    for (key, value) in given {
        if facts.contains(key) && key != "adapter" {
            d.insert(key.clone(), value.clone());
        }
    }
    descriptor
}

/// A path a recipe allows: the same number of segments, `*` matching one.
fn allowed(path: &str, recipes: &[Value]) -> bool {
    path == "/"
        || recipes.iter().any(|r| {
            let r = r.as_str().expect("recipe path");
            let (a, b): (Vec<_>, Vec<_>) = (r.split('/').collect(), path.split('/').collect());
            a.len() == b.len() && a.iter().zip(&b).all(|(x, y)| *x == "*" || x == y)
        })
}

fn redaction(file: &Value) {
    let required = ["token-path", "url-in-accessible-name", "url-in-field-label"];
    let cases = file["cases"].as_array().expect("cases");
    for name in required {
        assert!(
            cases.iter().any(|c| c["name"] == name),
            "redaction case {name}"
        );
    }
    for case in cases {
        let name = case["name"].as_str().expect("name");
        let expect = &case["expect"];
        let mut descriptor = build::action();
        descriptor["url"] = expect["url"].clone();
        descriptor["target"]["name"] = expect["name"].clone();
        descriptor["field_names"] = expect["field_names"].clone();
        let origin = case["raw"]["url"].as_str().expect("raw url");
        let origin = &origin[..origin[8..]
            .find(['/', '?', '#'])
            .map_or(origin.len(), |i| i + 8)];
        let origin = origin
            .rsplit_once('@')
            .map_or(origin.to_owned(), |(_, host)| format!("https://{host}"));
        descriptor["origin"] = json!(origin);
        let bytes = serde_json::to_vec(&descriptor).expect("encode");
        assert!(
            decode_value(Target::Descriptor, &bytes).is_ok(),
            "{name}: descriptor"
        );
        let url = expect["url"].as_str().expect("url");
        let path = &url[origin.len()..];
        assert!(
            allowed(path, case["recipe_paths"].as_array().expect("recipes")),
            "{name}: path {path}"
        );
        assert!(
            !expect.to_string().contains("TOKEN"),
            "{name}: a token survives"
        );
    }
}
