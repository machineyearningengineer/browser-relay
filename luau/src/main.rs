// A disposable process, never a script evaluator in the browser service.
use anyhow::{Context, Result, bail, ensure};
use mlua::{ChunkMode, Lua, LuaOptions, StdLib, Value, VmState};
use serde_json::{Value as Json, json};
use std::{cell::Cell, io::Read, os::unix::net::UnixStream, sync::mpsc, time::Duration};
use tungstenite::{Message, WebSocket, client::IntoClientRequest};

struct Agent {
    socket: WebSocket<UnixStream>,
    state: Json,
    steps: u32,
    timer: mpsc::Sender<u64>,
}

impl Agent {
    fn call(&mut self, mut request: Json) -> Result<()> {
        ensure!(self.steps <= 32, "Workflow exceeds 32 calls");
        self.steps += 1;
        let waiting = request["wait"] == true;
        self.timer.send(if waiting { 120 } else { 15 })?;
        request["id"] = json!(self.steps);
        request["epoch"] = self.state["epoch"].clone();
        request["ticket"] = self.state["last"]["next"].clone();
        self.socket.send(Message::text(request.to_string()))?;
        loop {
            match self.socket.read()? {
                Message::Ping(_) => self.socket.flush()?,
                Message::Pong(_) => continue,
                Message::Text(text) => {
                    let reply: Json = serde_json::from_str(&text)?;
                    ensure!(reply["id"] == self.steps, "Unexpected response");
                    if let Some(error) = reply["error"].as_str() {
                        bail!("{error}");
                    }
                    let next = &reply["result"];
                    ensure!(
                        next["mode"] == "agent" && next["busy"] == false,
                        "Browser unavailable: {}",
                        if next["busy"] == true {
                            "busy"
                        } else {
                            next["mode"].as_str().unwrap_or("unknown")
                        }
                    );
                    if self.steps > 1 && !waiting {
                        ensure!(next["epoch"] == self.state["epoch"], "Control changed");
                    }
                    self.state = next.clone();
                    self.timer.send(5)?;
                    return Ok(());
                }
                _ => bail!("Disconnected. Inspect before continuing."),
            }
        }
    }

    fn step(&mut self, op: &str, a: Option<String>, b: Option<String>) -> Result<String> {
        ensure!(self.steps > 1 || op == "inspect", "Inspect first");
        for arg in [&a, &b].into_iter().flatten() {
            ensure!(arg.len() <= 16384, "Argument too large");
        }
        let request = match op {
            "inspect" => match a {
                Some(line) => {
                    json!({"op":op,"offset":line.parse::<u32>().context("Line must be a whole number")?})
                }
                None => json!({"op":op}),
            },
            "goto" => json!({"op":op,"url":a.context("Missing URL")?}),
            "click" => json!({"op":op,"selector":a.context("Missing selector")?}),
            "fill" | "select" => {
                json!({"op":op,"selector":a.context("Missing selector")?,"text":b.context("Missing value")?})
            }
            "handoff" => {
                ensure!(self.steps <= 31, "Reserve two calls for handoff");
                let mut request = json!({"op":"handoff","wait":true});
                if let Some(purpose) = a {
                    request["purpose"] = json!(purpose);
                }
                self.call(request)?;
                json!({"op":"inspect"})
            }
            _ => bail!("Unsupported browser operation"),
        };
        self.call(request)?;
        // A tree for inspect; "none" for a click that changed nothing.
        let out = &self.state;
        Ok(out["tree"]
            .as_str()
            .or(out["effect"].as_str())
            .unwrap_or("")
            .to_owned())
    }
}

fn execute(mut agent: Agent, source: &str) -> mlua::Result<String> {
    let lua = Lua::new_with(
        StdLib::TABLE | StdLib::STRING | StdLib::MATH | StdLib::UTF8,
        LuaOptions::default(),
    )?;
    lua.set_memory_limit(4 * 1024 * 1024)?;
    let fuel = Cell::new(100_000u32);
    lua.set_interrupt(move |_| {
        fuel.set(
            fuel.get()
                .checked_sub(1)
                .ok_or_else(|| mlua::Error::runtime("Interrupt budget exceeded"))?,
        );
        Ok(VmState::Continue)
    });
    for name in [
        "require",
        "loadstring",
        "load",
        "dofile",
        "loadfile",
        "collectgarbage",
        "print",
        "warn",
        "getfenv",
        "setfenv",
        "pcall",
        "xpcall",
    ] {
        lua.globals().set(name, Value::Nil)?;
    }
    lua.globals().set(
        "browser",
        lua.create_function_mut(
            move |_, (op, a, b): (String, Option<String>, Option<String>)| {
                agent
                    .step(&op, a, b)
                    .map_err(|e| mlua::Error::runtime(e.to_string()))
            },
        )?,
    )?;
    lua.sandbox(true)?;
    lua.load(source)
        .set_name("workflow")
        .set_mode(ChunkMode::Text)
        .eval()
}

/// SEAM's `AgentName`: `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`.
fn valid_agent(agent: &str) -> bool {
    let ok = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-');
    (1..=64).contains(&agent.len())
        && agent.as_bytes()[0].is_ascii_alphanumeric()
        && agent.bytes().all(ok)
}

fn main() -> Result<()> {
    let path = std::env::args_os().nth(1).context("Missing agent socket")?;
    // Independent of VM interrupts, including time spent inside library functions.
    let (timer, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut seconds = 5;
        loop {
            match rx.recv_timeout(Duration::from_secs(seconds)) {
                Ok(next) => seconds = next,
                Err(mpsc::RecvTimeoutError::Disconnected) => return,
                Err(_) => {
                    eprintln!("Workflow timed out. Inspect before continuing.");
                    std::process::exit(1)
                }
            }
        }
    });
    let mut source = String::new();
    std::io::stdin().take(65537).read_to_string(&mut source)?;
    ensure!(source.len() <= 65536, "Workflow exceeds 64 KiB");
    let mut request = "ws://localhost/".into_client_request()?;
    // The agent this run speaks for, as the adapter that started it does.
    if let Some(agent) = std::env::var("BROWSER_RELAY_AGENT")
        .ok()
        .filter(|a| valid_agent(a))
    {
        request
            .headers_mut()
            .insert("x-browser-relay-agent", agent.parse()?);
    }
    let (socket, _) = tungstenite::client(request, UnixStream::connect(path)?)
        .map_err(|_| anyhow::anyhow!("Agent connection failed"))?;
    let mut agent = Agent {
        socket,
        state: Json::Null,
        steps: 0,
        timer,
    };
    agent.call(json!({"op":"status"}))?;
    // Initial status is metadata, excluded from the browser-call budget.
    let result = execute(agent, &source).map_err(|e| anyhow::anyhow!("Workflow stopped: {e}"))?;
    ensure!(result.len() <= 65536, "Workflow result exceeds 64 KiB");
    println!("{}", json!({"result":result}));
    Ok(())
}
