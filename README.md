# Browser Relay

**Build the best human-agent browser coordination infrastructure.**

Run a browser beside your agent. Watch it from another device, take the controls and hand back the same tab.

![Browser Relay in human control on a synthetic studio booking form](docs/drive.png)

- **Drive.** Connect an MCP client, a JavaScript loop or a Luau workflow. Inspect the page, use short element references, fill forms and follow tabs.
- **Take over.** One viewer gets input. Agent reads and actions stop. Other viewers lose the picture. An action already admitted can finish before human input starts.
- **Reconnect.** Close a controller and the session pauses. Reclaim it, check what happened and explicitly hand it back. Old commands fail.
- **Change the driver.** Rust owns session state, sockets and recovery. Playwright is the default browser driver. A smaller Puppeteer example exercises the same protocol.

Early release for macOS and Linux. No hosted account, model provider or database required. Use a dedicated OS account or sandbox for untrusted agents. Read the [trust boundaries](SECURITY.md) before using real accounts.

## Quick start

Install Node 22.13+, current stable Rust and a C++ compiler for Luau. Install the Chromium system dependencies for your distribution if needed.

```sh
git clone https://github.com/machineyearningengineer/browser-relay
cd browser-relay
npm ci
npx playwright install chromium
cargo build --locked --release
mkdir -p "$HOME/.local/bin"
ln -s "$PWD/cli.js" "$HOME/.local/bin/browser-relay"
export PATH="$HOME/.local/bin:$PATH"
browser-relay serve --session demo
```

Leave the server running. In a second terminal run `browser-relay view --session demo`. Click the stream once to take control, then use the hostname to navigate. Choose **Hand back** when finished. The [handoff guide](docs/HANDOFF.md) covers manual, assisted and automatic modes. The server keeps a private profile under `~/.browser-relay/demo`. Use a different name for each independent session.

For a coding agent, give it the [agent setup guide](docs/AGENT-SETUP.md). For an application, use the [SDK and protocol](docs/PROTOCOL.md). [Job Harness](https://github.com/machineyearningengineer/job-harness) integrates with the same service.

### MCP

```json
{"mcpServers":{"browser":{"command":"browser-relay","args":["mcp","--session","demo"]}}}
```

### Agent SDK

Run from the checkout with Node in module mode. The SDK never retries an action.

```js
import { connect } from './sdk.js'
const browser = await connect('demo')
try {
  const current = await browser.inspect()
  await browser.act(current, 'goto', { url: 'https://example.com/' })
  const page = await browser.inspect()
  console.log(page.tree)
  await browser.handoff(page)
} finally {
  browser.close()
}
```

For a short workflow, use `run` in a trusted caller. The callback stays on the caller's machine. The browser receives individual commands over one connection. Each run permits at most 32 steps and ends on an ownership change. Start another run with a fresh inspection after a handoff.

```js
import { run } from './sdk.js'
const title = await run('demo', async call => {
  const page = await call('inspect')
  return page.tree.split('\n')[0]
}, { maxSteps: 1, signal: AbortSignal.timeout(5000) })
```

### Luau code mode

Run a short script beside the browser. Add `--ssh user@host` to run it on a machine with Browser Relay on its PATH. Only the script and result cross that SSH connection.

```sh
browser-relay luau --session demo <<'LUA'
local page = browser("inspect")
if string.find(page, "Sign in", 1, true) then
    page = browser("handoff")
end
return string.sub(page, 1, 120)
LUA
```

Handoff waits for a person to take control and explicitly return it. The script receives a new inspection. Check the site result before continuing. See [instructions and limits](docs/PROTOCOL.md#luau).

## Where the browser runs

| Goal | Command |
|---|---|
| Use local Chrome passkeys with a remote agent | `browser-relay duplex --passkeys --session login --ssh user@host` |
| Run beside the agent | `browser-relay serve --session demo` |
| Watch the remote browser | `browser-relay view --session demo --ssh user@host` |
| Run beside the human with native prompts | `browser-relay serve --session demo --headed` |
| Let the remote agent reach this local browser | `browser-relay duplex --session demo --ssh user@host` |
| Check state without claiming control | `browser-relay status --session demo` |

Duplex prints MCP and Luau commands for the agent machine. Keep the tunnel running. Only the agent socket crosses the reverse route. Browser state stays on the original host. SSH uses the system SSH configuration, known hosts, and optionally `--identity PATH`. The CLI fails closed if a tunnel dies. Restart the command and inspect before resuming.

[Pair another device and handle passkeys](docs/HANDOFF.md) · [Design and prior art](docs/DESIGN.md) · [Contribute](CONTRIBUTING.md)
