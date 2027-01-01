//! An agent's read of a public page without the browser (reader.ts).
//!
//! Off in each session until a person turns it on (`browser-relay reader`).
//!
//! The service decides who may and writes it down; a helper process does the
//! rest. It needs `act`, as every operation but `status` does (`connection`),
//! and agent control, so a person who takes over stops it too. The browser
//! action policy cannot be applied to it, so where that is on, or latch
//! decides, it is refused.
//!
//! Each read is an operation in the log with no ticket. Its `read` names the
//! agent, the site and what read it, never the full address. It is never
//! `dispatching`: it changes nothing, so one cut off needs no person's review.
use crate::{Control, Event, Id, NOT_GRANTED, Role, Session, fresh};
use anyhow::{Context, Result};
use serde_json::{Value as V, json};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
    sync::mpsc::Sender,
    time::timeout,
};

/// Reads at once in one session.
const MOST: usize = 4;
/// Longer than the helper's own limits together.
const LIMIT: Duration = Duration::from_secs(75);
/// The largest reply: a screenshot of 1 MiB and 16 KiB of the rest.
const REPLY: u64 = 2 * 1024 * 1024;
const OFF: &str = "Reading pages without the browser is off in this session. A person can turn it on, in a terminal on the browser host: browser-relay reader on. open_url works as before.";
const DAMAGED: &str = "The page reader setting is damaged, so reading pages is off. A person can set it again, in a terminal on the browser host: browser-relay reader on. open_url works as before.";
const POLICY: &str = "Refused before reading: the action policy is on in this session, and it cannot be applied to a read without the browser. Use open_url.";

pub struct Reader {
    script: PathBuf,
    events: Sender<Event>,
    active: usize,
}
impl Reader {
    pub fn new(script: PathBuf, events: Sender<Event>) -> Self {
        Self {
            script,
            events,
            active: 0,
        }
    }
}

pub struct Done {
    peer: Id,
    key: V,
    operation: String,
    agent: V,
    site: V,
    reply: V,
}

/// `scheme://host:port` of an address, or none unless it is exactly that: what
/// is not a host and a numeric port can be part of a login.
fn site(url: &str) -> V {
    let Some((scheme, rest)) = url.split_once("://") else {
        return V::Null;
    };
    let scheme = scheme.to_ascii_lowercase();
    let place = rest.split(['/', '\\', '?', '#']).next().unwrap_or("");
    let (host, port) = match place.rfind(':') {
        Some(i) if !place.ends_with(']') => (&place[..i], Some(&place[i + 1..])),
        _ => (place, None),
    };
    let named = !host.is_empty()
        && host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-._".contains(&b));
    let literal = host
        .strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .is_some_and(|h| h.parse::<std::net::Ipv6Addr>().is_ok());
    let numeric =
        port.is_none_or(|p| p.bytes().all(|b| b.is_ascii_digit()) && p.parse::<u16>().is_ok());
    if !matches!(&*scheme, "http" | "https") || !(named || literal) || host.len() > 253 || !numeric
    {
        return V::Null;
    }
    json!(format!("{scheme}://{}", place.to_ascii_lowercase()))
}

/// The one endpoint reader.ts takes (`checkEndpoint`).
fn hosted(endpoint: &str) -> bool {
    endpoint
        .strip_prefix("wss://api.cloudflare.com/client/v4/accounts/")
        .and_then(|rest| rest.strip_suffix("/browser-run/devtools/browser?browser=kitesurf"))
        .is_some_and(|id| {
            id.len() == 32 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        })
}

/// The person's switch (`browser-relay reader`), read each time as reader.ts
/// reads it: `fetch` or `kitesurf`, or why it is off.
fn switch(dir: &Path) -> Result<&'static str, &'static str> {
    let bytes = match fs::read(dir.join("reader.json")) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Err(OFF),
        Err(_) => return Err(DAMAGED),
    };
    let set: V = serde_json::from_slice(&bytes).map_err(|_| DAMAGED)?;
    match (&set["on"], set.get("endpoint")) {
        (V::Bool(false), _) => Err(OFF),
        (V::Bool(true), None) => Ok("fetch"),
        (V::Bool(true), Some(V::String(e))) if hosted(e) => Ok("kitesurf"),
        _ => Err(DAMAGED),
    }
}

async fn run(script: PathBuf, dir: PathBuf, request: V) -> Result<V> {
    // The Node that runs Relay is first in PATH (relay.ts).
    let mut child = Command::new("node")
        .arg(script)
        .arg(dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()?;
    let mut input = child.stdin.take().context("No input")?;
    input.write_all(request.to_string().as_bytes()).await?;
    drop(input);
    let mut bytes = vec![];
    let output = child.stdout.take().context("No output")?;
    output.take(REPLY).read_to_end(&mut bytes).await?;
    Ok(serde_json::from_slice(&bytes)?)
}

impl Session {
    /// Why this connection may not read now, asked before a read and again
    /// before its result is given.
    fn unread(&self, id: Id) -> Option<&'static str> {
        if self.granted(id).is_none() {
            Some(NOT_GRANTED)
        } else if self.latch.is_some() || self.enforced().is_some() {
            Some(POLICY)
        } else if let Some(why) = self.blocked() {
            Some(why)
        } else if self.control != Control::Agent {
            Some("Agent access paused. Check status until mode is agent.")
        } else {
            None
        }
    }
    /// What `status` says of the switch, where the service has a reader.
    pub fn reading_pages(&self) -> Option<&'static str> {
        self.reader
            .as_ref()
            .map(|_| switch(&self.dir).unwrap_or("off"))
    }
    pub fn read_page(&mut self, id: Id, a: &V) -> Result<()> {
        let key = &a["id"];
        let agent = match self.peers.get(&id) {
            Some(p) if p.role == Role::Agent => p.bound.as_ref().map(|b| b.agent.clone()),
            _ => {
                self.reject(id, key, "Only an agent reads pages this way");
                return Ok(());
            }
        };
        if let Some(why) = self.unread(id) {
            self.reject(id, key, why);
            return Ok(());
        }
        // Only here: one that has started ends as usual.
        if let Err(why) = switch(&self.dir) {
            self.reject(id, key, why);
            return Ok(());
        }
        // Held until it is recorded, as for any operation.
        let _hold = self.granted(id);
        let Some(reader) = self.reader.as_mut().filter(|r| r.active < MOST) else {
            self.reject(
                id,
                key,
                "Too many page reads at once. Try again when one is done.",
            );
            return Ok(());
        };
        reader.active += 1;
        let (script, events) = (reader.script.clone(), reader.events.clone());
        let mut request = json!({});
        for name in ["url", "format", "render", "screenshot", "offset"] {
            if !a[name].is_null() {
                request[name] = a[name].clone();
            }
        }
        let mut done = Done {
            peer: id,
            key: key.clone(),
            operation: fresh(),
            agent: json!(agent),
            site: site(a["url"].as_str().unwrap_or("")),
            reply: V::Null,
        };
        let read = json!({"agent":done.agent,"site":done.site});
        self.log
            .record(&done.operation, &V::Null, &["admitted"], &[("read", read)])?;
        let dir = self.dir.clone();
        tokio::spawn(async move {
            done.reply = match timeout(LIMIT, run(script, dir, request)).await {
                Ok(Ok(reply)) => reply,
                _ => json!({"error":"The page could not be read."}),
            };
            let _ = events.send(Event::Read(done)).await;
        });
        Ok(())
    }
    pub fn page_read(&mut self, done: Done) -> Result<()> {
        if let Some(reader) = &mut self.reader {
            reader.active -= 1;
        }
        let page = &done.reply["result"];
        let ok = page.is_object();
        let mut read = json!({"agent":done.agent,"site":done.site});
        if ok {
            read["from"] = site(page["url"].as_str().unwrap_or(""));
            read["engine"] = page["engine"].clone();
            read["outcome"] = page["outcome"].clone();
        }
        let state = if ok { "done" } else { "refused" };
        self.log
            .record(&done.operation, &V::Null, &[state], &[("read", read)])?;
        if let Some(why) = self.unread(done.peer) {
            self.reject(done.peer, &done.key, why);
        } else if ok {
            self.reply(done.peer, &done.key, json!({"page":page}));
        } else {
            let why = done.reply["error"].as_str();
            self.reject(
                done.peer,
                &done.key,
                why.unwrap_or("The page could not be read."),
            );
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_site_is_a_host_and_port_or_nothing() {
        for (url, expected) in [
            ("https://a.test/secret?k=v#f", json!("https://a.test")),
            ("HTTP://A.test:81", json!("http://a.test:81")),
            (
                "https://[2606:4700::1]:8443/x",
                json!("https://[2606:4700::1]:8443"),
            ),
            ("https://[2606:4700::1]", json!("https://[2606:4700::1]")),
            ("https://a.test?u=x@y", json!("https://a.test")),
            ("https://bob:hunter/2@a.test/", V::Null),
            ("https://bob:hunter?2@a.test/", V::Null),
            ("https://bob:hunter\\2@a.test/", V::Null),
            ("https://bob:99999/2@a.test/", V::Null),
            ("https://user:pass@a.test/", V::Null),
            ("https://token@a.test/", V::Null),
            ("https://pass word/@a.test/", V::Null),
            ("https://[hunter]/", V::Null),
            ("https://:80/", V::Null),
            ("file:///etc/passwd", V::Null),
            ("a.test", V::Null),
            ("", V::Null),
        ] {
            assert_eq!(site(url), expected, "{url}");
        }
    }
}
