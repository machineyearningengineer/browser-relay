//! Runs the built-in provider for the shared suite (`suite/builtin.ts`), on
//! stdin and stdout. Test only: an example, so no release contains it.
//!
//! Each input line is one command with a number `n`; the frames it caused
//! come out first, then `{"done": n}`.
#[allow(dead_code)]
#[path = "../src/policy.rs"]
mod policy;
#[allow(dead_code)]
#[path = "../src/provider.rs"]
mod provider;
use anyhow::{Context, Result, anyhow};
use ed25519_dalek::SigningKey;
use latch_seam::{decode::b64url_encode, sign::public_key};
use policy::Level;
use provider::{Lease, Out, Provider, Settings, Standing};
use serde_json::{Value as V, json};
use std::{
    io::{BufRead, Write},
    time::{SystemTime, UNIX_EPOCH},
};

fn text(v: &V, key: &str) -> Result<String> {
    Ok(v[key].as_str().context(key.to_owned())?.into())
}

fn names(v: &V) -> Vec<String> {
    let list = v.as_array().into_iter().flatten();
    list.filter_map(V::as_str).map(String::from).collect()
}

/// Maps the suite's `World` (`suite/world.ts`) onto the provider's records.
fn world(p: &mut Provider, w: &V) -> Result<()> {
    let list = |k: &str| w[k].as_array().cloned().unwrap_or_default();
    for l in list("leases") {
        let lease = Lease {
            agent: text(&l, "agent")?,
            identities: names(&l["identities"]),
            parent: l["parent_lease_id"].as_str().map(String::from),
            device: l["device"].as_str().map(String::from),
            // The suite's leases do not end.
            expires_at_ms: u64::MAX,
            parent_expires_at_ms: None,
        };
        p.issued(&text(&l, "lease_id")?, lease);
    }
    // A parent the world does not list is a grant: it covers its leases and is
    // revoked by name, but nothing is decided under it.
    for l in list("leases") {
        let Some(parent) = l["parent_lease_id"].as_str() else {
            continue;
        };
        if !list("leases").iter().any(|l| l["lease_id"] == parent) {
            let grant = Lease {
                agent: text(&l, "agent")?,
                expires_at_ms: u64::MAX,
                ..Lease::default()
            };
            p.issued(parent, grant);
        }
    }
    let relaxed = names(&w["relaxed"]);
    let mut identities = relaxed.clone();
    for k in ["levels", "typePasswords"] {
        identities.extend(
            w[k].as_object()
                .into_iter()
                .flatten()
                .map(|(k, _)| k.clone()),
        );
    }
    for i in identities {
        let level = w["levels"][&i].as_str().unwrap_or("default");
        let settings = Settings {
            level: Level::parse(level).context("level")?,
            relaxed_until_ms: if relaxed.contains(&i) { u64::MAX } else { 0 },
            type_passwords: w["typePasswords"][&i].as_bool().unwrap_or(true),
        };
        p.set(&i, settings);
    }
    for g in [list("siteGrants"), list("standingGrants")].concat() {
        p.stand(Standing {
            agent: text(&g, "agent")?,
            identity: text(&g, "identity")?,
            origin: text(&g, "origin")?,
            class: g["class"].as_str().map(String::from),
            expires_at_ms: u64::MAX,
            from: None,
        });
    }
    Ok(())
}

fn main() -> Result<()> {
    let mut seed = [0u8; 32];
    getrandom::fill(&mut seed)?;
    let key = SigningKey::from_bytes(&seed);
    let mut out = std::io::stdout().lock();
    let public = b64url_encode(key.verifying_key().as_bytes());
    writeln!(out, "{}", json!({"key": public}))?;
    let mut provider = None;
    for line in std::io::stdin().lock().lines() {
        let c: V = serde_json::from_str(&line?)?;
        let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis() as u64;
        let channel = c["channel"].as_u64().unwrap_or(0);
        let tag = |e| anyhow!("{e}");
        if c["type"] == "start" {
            let host = public_key(&text(&c, "host")?).map_err(tag)?;
            let mut p = Provider::new(key.clone(), host);
            world(&mut p, &c["world"])?;
            provider = Some(p);
        }
        let p = provider.as_mut().context("start comes first")?;
        let sent = match text(&c, "type")?.as_str() {
            "start" => vec![],
            "open" => p.open(channel)?,
            "line" => p.line(channel, text(&c, "line")?.as_bytes(), now),
            "closed" => {
                p.closed(channel);
                vec![]
            }
            "answer" => p
                .answer(&text(&c, "request")?, c["yes"] == true, None, now)
                .map_err(tag)?,
            "revoke" => {
                let target = serde_json::from_value(c["target"].clone())?;
                p.revoke(&target, now).map_err(tag)?
            }
            "heartbeat" => p.heartbeat(now).map_err(tag)?,
            other => return Err(anyhow!("unknown command {other}")),
        };
        for o in sent {
            let line = match o {
                Out::Send(channel, frame) => json!({"channel": channel, "frame": frame}),
                Out::Close(channel) => json!({"channel": channel, "close": true}),
            };
            writeln!(out, "{line}")?;
        }
        writeln!(out, "{}", json!({"done": c["n"]}))?;
        out.flush()?;
    }
    Ok(())
}
