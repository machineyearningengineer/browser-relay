# Install Browser Relay

Install Chrome or Chromium. For a custom location, set `BROWSER_RELAY_FULL` to the executable. The optional headless shell uses `BROWSER_RELAY_SHELL`.

## From a checkout

Install Node 22.13+, current stable Rust and a C++ compiler for Luau. Install, and later update, from a checkout with one command:

```sh
git clone https://github.com/machineyearningengineer/browser-relay
cd browser-relay
npm run install-local
export PATH="$HOME/.local/bin:$PATH"
```

A checkout install uses the Node on your PATH. A service started by `browser-relay up` gets a short PATH, so if Node lives somewhere else, such as Homebrew's `/opt/homebrew/bin`, run `NODE_PLATFORM=host npm run install-local` instead to bundle the pinned Node runtime.

The command installs dependencies, builds the runtime and Rust helpers, and packages them into `~/.local/share/browser-relay/versions/<version>-<commit>`. It then points `current` and `~/.local/bin/browser-relay` at the new version and keeps `previous`, the version that was current before. Older versions stay and are listed. Remove one only when no other link or running process uses it. To update, run `git pull` and `npm run install-local` again. Running it with no new commit reuses the installed version without rebuilding. Uncommitted changes install as a separate `-dirty-<time>` version.

After an update it lists running `browser-relay` processes started before it, which still run the older code. It does not stop them. A `serve` run by systemd or launchd switches to the new version by itself once idle: agent control, no action in flight, no question open, nobody connected but watchers, and ten minutes since an agent or a person last did anything. So it does not restart between two steps of an agent's task. The profile, sign-ins, paired devices, grants and action policy setting stay as they are; open tabs do not. Until then `browser-relay status` and `doctor` say that a newer version is waiting. Set `BROWSER_RELAY_IDLE_SECONDS` in the service's environment to change the ten minutes. It exits with status 75 and its service manager starts it again, so it must restart on failure. A systemd unit you write yourself must run `browser-relay` directly, or through a wrapper that ends in `exec`, to switch by itself. A browser paused for a person keeps running. Restart other sessions yourself; a restart loses open tabs. Set `BROWSER_RELAY_HOME` or `BIN_DIR` to install elsewhere.

Before the first switch to a version that checks each agent's grant, the installer runs that version's `browser-relay grants --ready`. It keeps the version in use, and prints the commands to run, unless every agent seen in the last 30 days has a grant covering the sessions it used and what it did there, every client named its agent (`BROWSER_RELAY_AGENT`), no session used lately has a name grants cannot cover, every running `duplex` and agent `share` names each agent (`--agent`) that used its session lately, and the record of who connects covers at least seven days. It prints the date that happens. It asks the same when no version is in use, since sessions may remain from an install you moved away. A client that named no agent counts for 30 days after its last connection; the message gives the date. Once you have named that client and granted the name, `browser-relay grants --forget-unnamed SESSION` clears the entry without waiting. It works from three hours after the client last connected without a name, so one that is still connected is not missed, and a client that comes back without a name is recorded again. It cannot tell whether Browser Relay on another machine is new enough to prove a grant, so update that machine first. An account with no sessions and no record is new, so it enforces grants from the start. Run what it prints, then install again. To switch anyway, set `BROWSER_RELAY_ENFORCE_NOW=1`; agents without a grant then get an error naming the command that lets them in. A machine that reaches this browser host over `--ssh` or a route needs this version too: an older client there is told to update.

Update Job Harness before Relay. Relay renamed its MCP tools, so `browser_handoff` is now `hand_off` and `browser_status` is `get_status`. The CAPTCHA guard in `jh browser mcp` knows the new names only from the first Job Harness release after 0.8.0; an older one lets a verification handoff under the new name through and pauses the browser. Relay still accepts the old names on `tools/call` without listing them, so an older Job Harness keeps working until it is updated.

The installer deletes nothing. It refuses a `BROWSER_RELAY_HOME` that holds anything but `versions`, `current` and `previous`, such as a checkout, unless `current` already points to an installed version; then other files stay as they are. It also refuses a `browser-relay` link in `BIN_DIR` that another install made. After switching it runs `browser-relay --version`, and puts the earlier version back if that fails. An install from before `versions/` (`~/.local/share/browser-relay` holding `dist/` directly) is refused: move it away or remove it, remove `~/.local/bin/browser-relay` if it points into it, then install again. Sessions in `~/.browser-relay` are not affected.

The browser binaries stay separate. The installed runtime holds only production dependencies.

## From a release

No release has been published yet, so the script and formula below are not available. Until the first release, install from a checkout as above.

A release archive bundles Node, so a machine needs neither Node nor Rust. On macOS or Linux, x64 or arm64:

```sh
curl -fsSL https://github.com/machineyearningengineer/browser-relay/releases/latest/download/install.sh | sh
export PATH="$HOME/.local/bin:$PATH"
browser-relay up
```

The script checks the archive against the release's `SHA256SUMS.txt` before it installs anything. Run it again to update; it refuses to install an older version over a newer one. Set `BROWSER_RELAY_VERSION` to pin a version. To install an archive you already have, set `BROWSER_RELAY_TARBALL` to the archive and `BROWSER_RELAY_SUMS` to its checksum file.

With Homebrew:

```sh
brew install machineyearningengineer/tap/browser-relay
```

Homebrew owns that copy. The install script refuses to replace a `browser-relay` it did not install, so use one or the other.

## Run it as a service

`browser-relay up` runs the `default` session as a user service and adds it to your agents. On macOS it is a launchd agent; on Linux, a systemd user unit. The service runs the `browser-relay` link on your PATH, so it follows updates. It restarts if it stops with an error, which includes the idle switch to a newer install described under [From a checkout](#from-a-checkout). Run `up` again at any time. It changes nothing that is already set up, and it does not restart a running service. Add `--session NAME` for another Identity. Names use letters, digits, `-` and `_`, and never `__`.

`up` adds an MCP server called `browser` (or `browser-NAME`) to Claude Code and Codex when their commands are on PATH, and to Cursor when `~/.cursor` exists. Each entry names its agent (`claude-code`, `codex` or `cursor`) in `BROWSER_RELAY_AGENT`. Before an agent can connect, you must allow it. In a terminal, `up` says what that permits and asks once for the agents it just set up; the answer is no unless you type `y`. Otherwise it allows nothing and prints the commands to run, such as `browser-relay grant --agent claude-code`. It never replaces an entry that already exists. If it finds no agent, it prints the entry to add yourself.

To have [latch](PROTOCOL.md#leases-from-latch) decide what agents may do, `latch up --setup` runs `browser-relay up --latch LATCH_KEY` for you. That starts the same service with latch deciding and the action policy on, and leaves your agents' settings and grants as they are.

`browser-relay down` stops the service and removes it. Session data in `~/.browser-relay/NAME` and agent settings stay.

`browser-relay doctor` checks Node, the browser, session folder permissions, profiles, the service and Tailscale, and exits with status 1 when something needs fixing. It also lists the sessions with [a password manager](HANDOFF.md#a-password-manager-in-the-profile) installed, without reading the vault. On a Linux server without a desktop login, run `sudo loginctl enable-linger $USER` once so the service keeps running after you log out.

## Try a session

Start a session in one terminal:

```sh
browser-relay serve --session demo
```

Leave the server running. In a second terminal run `browser-relay view --session demo`. Click the stream once to take control, then use the hostname to navigate. Choose **Return control** when finished. The [handoff guide](HANDOFF.md) covers manual, assisted and automatic modes. The server keeps a private profile under `~/.browser-relay/demo`. Use a different name for each independent session.

For a coding agent, give it the [agent setup guide](AGENT-SETUP.md). For an application, use the [SDK and protocol](PROTOCOL.md). [Job Harness](https://github.com/machineyearningengineer/job-harness) integrates with the same service.

### MCP

```json
{"mcpServers":{"browser":{"command":"browser-relay","args":["mcp","--session","demo"],"env":{"BROWSER_RELAY_AGENT":"my-agent"}}}}
```

### Agent SDK

Run from the checkout with Node in module mode, with `BROWSER_RELAY_AGENT` set to a name granted with `browser-relay grant --agent NAME`. The SDK never retries an action.

```js
import { connect } from './dist/sdk.js'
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
import { run } from './dist/sdk.js'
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

Handoff waits for a person to take control and explicitly return it. The script receives a new inspection. Check the site result before continuing. See [instructions and limits](PROTOCOL.md#luau).

## Keep the tab alive

Takeover and handback keep the original process, document, cookies and unfinished form. A restart can lose open tabs, draft text and session storage. Keep a workflow on one browser until it finishes.

On first launch, `serve --engine auto` picks full Chromium for `jobs`, names beginning with `jobs-`, upload sessions and headed windows. Other sessions prefer the headless shell when installed and otherwise use full Chromium. Auto remembers the last successful selection. A headed window requires full Chromium. Choose `--engine full` for a new interactive workflow or `--engine shell` for headless work. The shell still runs a renderer. `--passkeys` selects installed Chrome with a separate profile.

Run `browser-relay status --session demo` to see the engine and slot. The default limit is four simultaneous sessions per user. To change it, stop the services, put an integer from 1 through 256 in `~/.browser-relay/max-sessions` and restart. Excess launches fail without closing existing tabs. [Session storage and limits](DESIGN.md#budget-for-persistent-sessions) explains compatibility.

## Watch in your terminal

Run `browser-relay list` on the host to find running sessions. In Kitty, Ghostty, iTerm2 or WezTerm, run `browser-relay terminal --session demo`. Add `--ssh user@host` for a remote browser. Press Ctrl-T to take control, click and type, then Ctrl-G to hand back. Ctrl-C exits. Disconnecting while in control pauses the session. Use the web viewer for tab selection and device approval.

## Where the browser runs

| Goal | Command |
|---|---|
| Use local Chrome passkeys with a remote agent | `browser-relay duplex --passkeys --session login --ssh user@host` |
| Run beside the agent | `browser-relay serve --session demo` |
| Watch the remote browser | `browser-relay view --session demo --ssh user@host` |
| Run beside the human with native prompts | `browser-relay serve --session demo --headed` |
| Let the remote agent reach this local browser | `browser-relay duplex --session demo --ssh user@host --agent NAME` |
| Check state without claiming control | `browser-relay status --session demo` |

[Direct HTTPS](HANDOFF.md#direct-https) pairs two private hosts for viewer, agent or approval traffic. Either host can initiate the connection. [Device approval](HANDOFF.md#dedicated-approval-client) lets a participating site finish sign-in in the original remote tab.

Duplex prints MCP and Luau commands for the agent machine. Keep the tunnel running. Only the agent socket, and a lease endpoint for the agents named with `--agent NAME`, cross the reverse route; name each agent the remote host runs as (its `BROWSER_RELAY_AGENT`). Browser state stays on the original host. SSH uses the system SSH configuration, known hosts, and optionally `--identity PATH`. The CLI fails closed if a tunnel dies. Restart the command and inspect before resuming.

### Browser identities

A duplex session keeps its name on the agent host, so the name is the browser identity: `duplex --session mac-chrome --ssh user@host` appears there as `mac-chrome` in `browser-relay list` run as an agent granted on the browser host, and an agent pins it with `mcp --session mac-chrome`. The browser host answers only a named agent there, so without `BROWSER_RELAY_AGENT`, `list` and `doctor` name the session but do not check it. `get_status` reports it as `identity`. Cookies, passkeys and the profile stay in the browser's own storage on its host; only the agent socket, the lease endpoint for the named agents and the name cross. Duplex refuses a name the agent host already uses for its own browser, and reclaims the socket a dropped tunnel left behind. Run the browser (`serve`) and the tunnel (`duplex` without `--passkeys`) as two services so a dropped connection never closes the browser, and let the service manager restart the tunnel. Status carries a protocol number; the MCP adapter refuses a browser host on another protocol, so update both hosts together.

### Use logins from your own Chrome

See [Login sync](LOGIN-SYNC.md).

### A proxy for one identity

Bring your own proxy; Relay sells and recommends none. In a terminal on the browser host:

```sh
browser-relay proxy http://proxy.example:3128 --session shop --timezone Europe/Berlin --languages de-DE,de
browser-relay proxy                      # which sessions have one
browser-relay proxy off --session shop
```

It asks for the proxy's user name and password and keeps them in the same store as [generated passwords](PROTOCOL.md#passwords-the-agent-never-sees), never in the setting, the browser's arguments or a log. Restart the session afterwards. `http`, `https` and `socks5` proxies work; Chrome cannot log in to a SOCKS one. Set the time zone and languages to fit where the proxy comes out, or they give the browser away. WebRTC media is kept from going around the proxy. Addresses on this machine are still reached directly. If the setting is damaged the browser does not start, rather than going out directly.

On Linux without a keyring, a login can be saved only for a session `browser-relay up` made, and not if its password key is encrypted (`systemd-creds`).

### Another browser for one identity

By default Relay starts Chrome on this machine. An identity can use a browser elsewhere instead. Stop its session, then in a terminal on the browser host:

```sh
browser-relay backend cdp --session shop          # one you run: asks for its CDP address
browser-relay backend kernel --session shop       # or browserbase, browser-use: asks for your API key
browser-relay backend                             # which sessions use another browser
browser-relay backend local --session shop        # back to the browser on this machine
```

The address and the key are secrets, kept where a proxy login is. An address must be `wss://`, or `ws://` on this machine, such as the end of an SSH tunnel.

- **Who can see it.** Whoever runs that browser can see and do all that Relay does in it, logins included.
- **Your own browser (`cdp`).** Relay works in a separate set of tabs with its own cookies, closes only those, and never stops the browser. If Relay has the last open window, it leaves an empty one, as Chrome would otherwise quit. Give it one that no other program drives. If it has a visible window, the [action policy](PROTOCOL.md#browser-action-policy) cannot be switched on.
- **A provider.** Relay creates a browser when the session starts, on your account, and stops it when the session stops. One left by a crash is stopped at the next start, or when you choose another backend. Each start is a new browser with no logins. Their CAPTCHA solving and recording stay off. If it fails to start three times in a row, Relay waits between tries, up to five minutes. The three providers were tested against stand-ins for their APIs only, never the real services.
- **The action policy.** Do not switch the [action policy](PROTOCOL.md#browser-action-policy) on for an identity that uses another browser yet. Relay does not check the tabs and workers there that are not its own, so it cannot hold everything, and it has not been tried with a real provider. A session with it on starts only in a browser that was started with `--disable-back-forward-cache`, which also makes going back slower in your own tabs there. A provider that cannot do that cannot be used with the policy on. For strict work, use a browser that Relay starts.
- **What is left out.** Filling saved passwords, uploads, agent passkeys and the proxy work only with the browser on this machine.
- **A lost connection.** Relay reconnects for up to a minute, then ends the session. The agent has to inspect again, and nothing it sent is repeated. The pages run on meanwhile, and the service log says for how long. Without the action policy their requests are not checked at any time. With the [action policy](PROTOCOL.md#browser-action-policy) on, at either level, there is no reconnecting: the browser drops Relay's tabs with their logins, and the session ends. Relay keeps a second connection to that browser, which goes on holding requests and stopping WebSockets while the tabs go, so a page gains little by breaking the first. If the second one is lost, the session ends too. One can still get out now and then, as Chrome lets go of what it holds for a tab while it removes it. It is likely if both connections are lost at the same moment, as when Relay is killed, or if the browser's provider allows only one, which the service log says. The policy has to be on before the session starts.

### Read public pages without the browser

Agents can read a public page with a plain fetch, with no browser tab and no logins ([`read_page`](PROTOCOL.md#read-a-public-page-without-the-browser)). It is off in each session until you turn it on, in a terminal on the browser host. An agent cannot:

```sh
browser-relay reader on --session shop            # plain fetch only
browser-relay reader                              # which sessions have it on
browser-relay reader off --session shop           # no reads at all, and forget the token
```

Pages that need scripts can also use Kitesurf, Cloudflare's experimental browser engine. This turns reads on as well:

```sh
browser-relay reader 'wss://api.cloudflare.com/client/v4/accounts/ACCOUNT_ID/browser-run/devtools/browser?browser=kitesurf' --session shop
```

It asks for a Cloudflare API token with `Browser Run - Edit` and keeps it where a proxy login is. Cloudflare then sees the address and content of each page read that way. The hosted service has not been tried with Relay yet: only [the engine itself](LIVE-CHECKS.md), on pages made for the test. To go back to plain fetch only, turn it off and on. Changes apply from the next read, without a restart.

[Pair another device and handle passkeys](HANDOFF.md) · [Design and prior art](DESIGN.md) · [Contribute](../CONTRIBUTING.md)
