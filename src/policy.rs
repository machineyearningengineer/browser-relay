//! Built-in mode's consequence policy (latch docs/SEAM.md C3, D7): the same
//! defaults latch applies, so behaviour does not change when latch is added.
//! The base rule per class and level is data, `policy.json`; precedence and
//! the classes no standing grant covers come from the vendored matrix,
//! `seam/v1/suite/policy-matrix.json`, whose every case the tests run.
use serde_json::Value as V;
use std::sync::LazyLock;

const DEFAULTS: &str = include_str!("policy.json");
const MATRIX: &str = include_str!("../seam/v1/suite/policy-matrix.json");

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Level {
    Strict,
    Default,
    Trusted,
}

impl Level {
    pub fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "strict" => Self::Strict,
            "default" => Self::Default,
            "trusted" => Self::Trusted,
            _ => return None,
        })
    }
}

/// What the host knows about one operation (the matrix's `given`).
#[derive(Clone, Debug)]
pub struct Facts {
    /// A standing grant covers the agent, Identity and origin.
    pub site_granted: bool,
    /// A standing grant also covers this class.
    pub standing_grant: bool,
    /// A site adapter reads the amount, currency, destination and account.
    pub adapter: bool,
    /// The input goes to a password field.
    pub password_field: bool,
    /// The Identity's type-passwords switch; on unless a person turns it off.
    pub type_switch: bool,
    /// A login restores a known session rather than entering credentials.
    pub restore: bool,
    /// At `trusted`, the person's relaxation names this operation.
    pub relaxed: bool,
    /// The adapter's amount exceeds the remaining spend cap.
    pub over_cap: bool,
    /// The relaxation lifts spend caps too.
    pub caps_lifted: bool,
    /// The adapter reports a currency other than the cap's.
    pub cap_currency_differs: bool,
}

impl Default for Facts {
    /// Nothing granted or relaxed, and the type-passwords switch on.
    fn default() -> Self {
        Self {
            site_granted: false,
            standing_grant: false,
            adapter: false,
            password_field: false,
            type_switch: true,
            restore: false,
            relaxed: false,
            over_cap: false,
            caps_lifted: false,
            cap_currency_differs: false,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Rule {
    // In increasing precedence, as the matrix orders them.
    Allow,
    Ask,
    HumanStep,
    Deny,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reason {
    Policy,
    CapExceeded,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Verdict {
    pub rule: Rule,
    pub reason: Option<Reason>,
    /// Approving this gate leaves a standing grant for the agent, Identity,
    /// origin and class.
    pub standing: bool,
}

struct Policy {
    classes: V,
    never_standing: Vec<String>,
    precedence: Vec<Rule>,
}

fn rule(name: &str) -> Option<Rule> {
    Some(match name {
        "allow" => Rule::Allow,
        "ask" => Rule::Ask,
        "human_step" => Rule::HumanStep,
        "deny" => Rule::Deny,
        _ => return None,
    })
}

// Both files are compiled in and checked by the tests, so a bad edit fails
// the build's tests rather than a running host.
#[allow(clippy::expect_used, clippy::panic)]
static POLICY: LazyLock<Policy> = LazyLock::new(|| {
    let defaults: V = serde_json::from_str(DEFAULTS).expect("policy.json");
    let matrix: V = serde_json::from_str(MATRIX).expect("policy-matrix.json");
    let strings = |v: &V| -> Vec<String> {
        v.as_array()
            .expect("a list")
            .iter()
            .map(|s| s.as_str().expect("a string").to_owned())
            .collect()
    };
    // The matrix lists precedence strongest first.
    let mut precedence: Vec<Rule> = strings(&matrix["precedence"])
        .iter()
        .map(|r| rule(r).expect("a known rule"))
        .collect();
    precedence.reverse();
    // Incomplete data must never fail open: every rule ranked once, and every
    // class the fixed rules or the matrix name has defaults.
    let mut ranked = precedence.clone();
    ranked.sort();
    ranked.dedup();
    assert!(
        ranked.len() == 4 && precedence.len() == 4,
        "precedence must rank each rule once"
    );
    let cases = matrix["cases"].as_array().expect("cases");
    let named = cases.iter().map(|c| c["class"].as_str().expect("a class"));
    for class in named.chain(["input", "pay", "send", "delete", "unknown"]) {
        assert!(
            defaults["classes"].get(class).is_some(),
            "no defaults for {class}"
        );
    }
    Policy {
        classes: defaults["classes"].clone(),
        never_standing: strings(&matrix["never_standing"]),
        precedence,
    }
});

impl Policy {
    fn rank(&self, r: Rule) -> usize {
        self.precedence
            .iter()
            .position(|&p| p == r)
            // Every rule is ranked (checked on load); none outranks deny.
            .unwrap_or(0)
    }
    /// The base rule from `policy.json`, with whether approving it stands.
    fn base(&self, class: &str, level: Level, f: &Facts) -> (Rule, bool) {
        let at = if level == Level::Strict {
            "strict"
        } else {
            "default"
        };
        let mut r = &self.classes[class][at];
        while let Some(fact) = r["if"].as_str() {
            let holds = match fact {
                "site_granted" => f.site_granted,
                "adapter" => f.adapter,
                "restore" => f.restore,
                _ => false,
            };
            r = &r[if holds { "then" } else { "else" }];
        }
        match r.as_str() {
            // A class no standing grant covers asks every time.
            Some("once") if self.never_standing.iter().any(|c| c == class) => (Rule::Ask, false),
            Some("once") if f.standing_grant => (Rule::Allow, false),
            Some("once") => (Rule::Ask, true),
            // Anything the data does not name is a human step.
            Some(name) => (rule(name).unwrap_or(Rule::HumanStep), false),
            None => (Rule::HumanStep, false),
        }
    }
}

/// The verdict for one operation of `class` at `level`. A class the policy
/// does not know is `unknown`: a human step unless a relaxation names it.
pub fn decide(level: Level, class: &str, f: &Facts) -> Verdict {
    let p = &*POLICY;
    let class = if p.classes.get(class).is_some() {
        class
    } else {
        "unknown"
    };
    let relaxed = level == Level::Trusted && f.relaxed;
    let mut rules: Vec<(Rule, Option<Reason>, bool)> = vec![];
    if class == "input" && f.password_field && !f.type_switch {
        rules.push((Rule::Deny, Some(Reason::Policy), false));
    }
    if matches!(class, "pay" | "send" | "delete") && f.adapter && !(relaxed && f.caps_lifted) {
        if f.cap_currency_differs {
            rules.push((Rule::HumanStep, None, false));
        } else if f.over_cap {
            rules.push((Rule::Deny, Some(Reason::CapExceeded), false));
        }
    }
    if relaxed {
        rules.push((Rule::Allow, None, false));
    } else {
        let (r, standing) = p.base(class, level, f);
        rules.push((r, None, standing));
    }
    let (rule, reason, standing) = rules
        .into_iter()
        .max_by_key(|&(r, _, _)| p.rank(r))
        .unwrap_or((Rule::HumanStep, None, false));
    Verdict {
        rule,
        reason,
        standing: rule == Rule::Ask && standing,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn verdict(v: &Verdict) -> V {
        match v.rule {
            Rule::Allow => json!({"type":"allow"}),
            Rule::Ask => json!({"type":"gate","kind":"ask"}),
            Rule::HumanStep => json!({"type":"gate","kind":"human_step"}),
            Rule::Deny => json!({"type":"deny","reason":match v.reason {
                Some(Reason::CapExceeded) => "cap_exceeded",
                _ => "policy",
            }}),
        }
    }

    #[test]
    fn every_matrix_case_gets_its_verdict() {
        let matrix: V = serde_json::from_str(MATRIX).unwrap();
        let cases = matrix["cases"].as_array().unwrap();
        assert!(cases.len() >= 60, "the matrix shrank");
        for c in cases {
            let g = &c["given"];
            let b = |k: &str| g[k].as_bool().unwrap_or(false);
            let f = Facts {
                site_granted: b("site_granted"),
                standing_grant: b("standing_grant"),
                adapter: b("adapter"),
                password_field: b("password_field"),
                // The switch is on unless a case turns it off.
                type_switch: g["type_switch"].as_bool().unwrap_or(true),
                restore: g["login"] == "restore",
                relaxed: b("relaxed"),
                over_cap: b("over_cap"),
                caps_lifted: b("caps_lifted"),
                cap_currency_differs: b("cap_currency_differs"),
            };
            let level = Level::parse(c["level"].as_str().unwrap()).unwrap();
            let v = decide(level, c["class"].as_str().unwrap(), &f);
            assert_eq!(verdict(&v), c["expect"], "{}", c["name"]);
            if let Some(standing) = c["approval_grants_standing"].as_bool() {
                assert_eq!(v.standing, standing, "{}: standing", c["name"]);
            }
        }
    }

    #[test]
    fn once_never_stands_for_a_never_standing_class() {
        let p = &*POLICY;
        let f = Facts {
            standing_grant: true,
            ..Facts::default()
        };
        for class in &p.never_standing {
            // Even if the data said `once`, no grant covers it.
            let mut classes = p.classes.clone();
            classes[class.as_str()]["default"] = V::from("once");
            let edited = Policy {
                classes,
                never_standing: p.never_standing.clone(),
                precedence: p.precedence.clone(),
            };
            let at = edited.base(class, Level::Default, &f);
            assert_eq!(at, (Rule::Ask, false), "{class}");
        }
    }

    #[test]
    fn precedence_follows_the_matrix() {
        let matrix: V = serde_json::from_str(MATRIX).unwrap();
        for c in matrix["precedence_cases"].as_array().unwrap() {
            let top = c["rules"]
                .as_array()
                .unwrap()
                .iter()
                .map(|r| rule(r.as_str().unwrap()).unwrap())
                .max_by_key(|&r| POLICY.rank(r))
                .unwrap();
            assert_eq!(Some(top), rule(c["expect"].as_str().unwrap()), "{c}");
        }
    }

    #[test]
    fn the_data_names_every_class_and_rule() {
        let defaults: V = serde_json::from_str(DEFAULTS).unwrap();
        let classes = defaults["classes"].as_object().unwrap();
        for c in POLICY.never_standing.iter() {
            assert!(classes.contains_key(c), "{c} has no defaults");
        }
        fn known(r: &V) -> bool {
            match r {
                V::String(s) => s == "once" || rule(s).is_some(),
                V::Object(_) => {
                    ["site_granted", "adapter", "restore"].contains(&r["if"].as_str().unwrap_or(""))
                        && known(&r["then"])
                        && known(&r["else"])
                }
                _ => false,
            }
        }
        for (class, levels) in classes {
            for at in ["strict", "default"] {
                assert!(known(&levels[at]), "{class} at {at}");
            }
        }
        // By default the type-passwords switch is on.
        let password = Facts {
            site_granted: true,
            password_field: true,
            ..Facts::default()
        };
        assert_eq!(decide(Level::Default, "input", &password).rule, Rule::Allow);
        // A class nobody classified is a human step, even with a grant.
        let granted = Facts {
            site_granted: true,
            standing_grant: true,
            ..Facts::default()
        };
        assert_eq!(
            decide(Level::Default, "teleport", &granted).rule,
            Rule::HumanStep
        );
    }
}
