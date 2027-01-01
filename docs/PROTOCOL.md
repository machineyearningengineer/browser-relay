# Session and driver contracts

## Agent clients

For JavaScript use [sdk.ts](../sdk.ts). Call connect with the session name. Hold the connection for the task. Inspect claims the agent slot, status reads metadata, act takes a snapshot plus an operation and arguments, handoff pauses, close relinquishes the agent slot. The stdio MCP adapter exposes get_status, inspect_page, hand_off and supported driver methods. Tool schemas come from tools/list.

### MCP scope and migration

Run `browser-relay 'mcp?toolsets=observe,navigate' --session demo` or `browser-relay 'mcp?read_only=true' --session demo`. Quote the command as one argument. Filters intersect. Unknown or repeated filters fail at startup. Read-only permits only `get_status` because inspection takes the driver slot and a screenshot rotates the next ticket. Each selected action set needs `inspect_page` for the initial claim.

| Toolset | MCP tools |
|---|---|
| observe | get_status, inspect_page, capture_screenshot |
| navigate | open_url, read_page, go_back, switch_tab, close_tab |
| interact | click_element, click_point, scroll_page, press_key, type_text, fill_form, fill_password, upload_file |
| control | hand_off |
| workflow | run_workflow |

Refresh tool discovery when migrating from the old names, and update any client permission rules that list them. Until every caller is updated, `tools/call` still accepts an old name for a tool the caller has, with the same arguments, and never lists it. `browser_fill` and `browser_select` took other arguments and return `Unknown tool`: use `fill_form`.

| Old | New |
|---|---|
| browser_status | get_status |
| browser_inspect | inspect_page |
| browser_screenshot | capture_screenshot |
| browser_goto | open_url |
| browser_back | go_back |
| browser_tab | switch_tab |
| browser_close | close_tab |
| browser_click | click_element |
| browser_point | click_point |
| browser_scroll | scroll_page |
| browser_key | press_key |
| browser_text | type_text |
| browser_fill, browser_select, browser_form | fill_form |
| browser_upload | upload_file |
| browser_handoff | hand_off |
| browser_run | run_workflow |

Use `fill_form` with one entry for a single fill or select. Only configured uploads and supported driver actions appear. Workflow grants the full Luau action set including navigation, clicks, edits and handoff.

This stdio adapter uses one process per caller. A trusted launcher can map an authenticated caller's grants to a comma-separated list of MCP names in `BROWSER_RELAY_MCP_TOOLS`. Unset allows all, empty allows none and an unknown name fails at startup. Include `inspect_page` for actions and grant `open_url,click_element,fill_form,hand_off` alongside `run_workflow` for Luau. The adapter accepts no bearer tokens. Keep credentials out of arguments, including URLs, field values and scripts. Use human handoff for authentication. `BROWSER_RELAY_WORKFLOW_HANDOFFS` limits what a workflow may pause for, as a comma-separated list of [handoff purposes](#luau). When set, a script's handoff must name a listed purpose; any other, or none, ends the run without pausing the browser. Empty refuses every workflow handoff, and an unknown purpose fails at startup. The adapter checks each call the script makes, not its source. It then lists `run_workflow` with `_meta["browser-relay/workflow-handoffs"]` set to that list. An older adapter ignores the setting, so a launcher that depends on it must check for that key. `browser-relay luau` obeys the same setting. Filters only govern this adapter and cannot restrict a process with independent socket access.

Text results are limited to 16 KiB. A longer page tree is cut between lines and returns `truncated` with `nextOffset`. Pass that as `offset` to `inspect_page` for the next part. Each part is a fresh inspection, so only its own references work and lines can shift if the page changes. Restart at 0 when that happens. Invalid arguments are refused before anything reaches the service, and the error names the argument. Encoded screenshots over 1 MiB return an error. Retrieve a fresh snapshot after a failed capture.

The tree lists the page first, then each visible iframe followed by those inside it. A frame starts at its own `RootWebArea` line, marked `frame=` with the host it came from, or `inline` when it has no address. Use an `@eN` reference inside a frame, because CSS selectors only search the page itself. A reference is refused once its frame has navigated. A click in a frame is sent only after every document from that frame up to the page confirms the target is on top at that point. Rotated or skewed frames are refused. `fill` works only on a field itself. A cell that opens its editor on a click is refused before any input: click it, inspect, check the field that opened, then fill that. The line of the element with keyboard focus starts with `focused`, and is listed even if it has no name or text. Frames are read one after another, so if focus moves meanwhile, two lines or none can be marked: inspect again. A rich-text editor inside a web component can be marked but not filled. A fill replaces everything in the field. A rich-text editor is read back a moment later. If a line, a blank line, a space or a zero-width character is missing or changed, or the editor was replaced or can no longer be seen, the outcome is reported as uncertain. A paragraph break counts as one blank line. Several spaces that show as one, but that the editor holds, are not lost. A cross-origin frame that does not answer within a few seconds is left out. Its `Iframe` line remains, and a `Note:` line at the end of the tree says so.

### Read a public page without the browser

`read_page` (op `read`) returns the text or HTML of one public `http` or `https` page, in parts of up to 12 KB, and with `screenshot` a picture. It opens no tab, needs no inspection, epoch or ticket, and leaves the driver slot alone. It has no cookies, saved logins, form input, takeover or handoff.

It is off in each session until a person [turns it on](INSTALL.md#read-public-pages-without-the-browser). `status` says which is on, as `reader`: `off`, `fetch` or `kitesurf`. While it is off, `read_page` says that a person can turn it on, and `open_url` works as before. Turning it off stops every read that has not started. A setting that cannot be read is off.

1. A plain fetch, always first.
2. If the page needs scripts, or `render` or `screenshot` asks for them, [Kitesurf](https://kitesurf.dev), where a person [set it up](INSTALL.md#read-public-pages-without-the-browser).
3. Otherwise the result says so, and nothing more happens. To go on in full Chrome the agent calls `open_url`, under its own grant.

| `outcome` | Meaning |
|---|---|
| `read` | `content` is the page. `nextOffset` is there if more follows; each part is a new read |
| `needs_kitesurf` | It needs scripts and Kitesurf is not set up. `content` is what the plain page had |
| `needs_chrome` | The site refused, the file is not text, or Kitesurf failed or found almost no text |

Whether a page needs scripts is a guess: it has scripts and under 200 characters of text, or asks for JavaScript. If the content looks incomplete, pass `render`.

- **Who may.** An agent whose grant has `act`, while agents have control. The grant is checked before the read and again before the result is given. At most four run at once in a session.
- **Not under the action policy.** Every result says `"policy":"not enforced"`. Where the [action policy](#browser-action-policy) is on, or latch decides, a read is refused. It is also refused in a session with a proxy or a browser elsewhere, and on a host whose service has `HTTP_PROXY`, `HTTPS_PROXY` or `ALL_PROXY` set, since it would leave straight from this machine.
- **Where it may go.** Private, loopback, link-local, tailnet and metadata addresses are refused, and so are this machine's own networks, credentials in the URL and other schemes. The connection goes to the very address that was checked, and each redirect (five at most) is checked again. A plain fetch has 15 seconds and 4 MiB once unpacked; Kitesurf has 30 seconds.
- **What Kitesurf loads by itself is not held to that rule.** Its own check knows host names, not what they resolve to, and it lets a paused request go on after 5 seconds. So Relay accepts only Cloudflare's hosted Kitesurf, whose requests leave from Cloudflare's network, never one you run.
- **What is recorded.** `operations.jsonl` gets the agent, the site before and after redirects, the engine and the outcome, under `read`. Never the path, query or content, and no site if the address is not a plain host and port. The newest 512 reads are kept, counted apart from other operations.

### Checks for a person

When the page shows a Cloudflare Turnstile, reCAPTCHA or hCaptcha check, the page tree ends with a `Note:` that names it and says what to do: click the checkbox by its reference, or take a screenshot of the puzzle at the place given and answer it with `click_point`. These are ordinary actions, under the same grants, tickets and action policy. Relay clicks nothing by itself and uses no solving service. An agent gets 2 clicks on a checkbox and 24 in a puzzle for each site; then they are refused and the note says to hand off. Every click that lands in the check counts, however it was named, and so do Enter and typed text while it has the focus. The count starts again once an inspection sees the checkbox checked, once a person clicks or types on that site in the viewer, or after ten minutes without a try. A check that removes its checkbox when it is passed looks like one still at work, so its count stays. While the action policy is enforced at `strict`, an agent gets no tries: the check is left to a person. A check hidden in a place Relay does not know is not noted or counted.

### Page dialogs

A page stops while its `alert`, `confirm` or `prompt` is open. In a browser without a window, also one with [an agent's own passkeys](#an-agents-own-passkeys), Relay closes it at once and answers Cancel. When a page asks before it is left, Relay answers leave if the page is being left by `goto` or `back`, and stay if by anything else, such as a link. The agent's result then has an `effect` that says what was asked and answered, in fixed words. For a dialog that opens between actions, the next result says so, or a `Note:` line at the end of the tree. The page's own text is never included. In a Luau workflow, `click`, `goto`, `fill` and `select` return that sentence instead of the string listed for them.

In a browser with a window (`--headed`, `--passkeys` or [your own](INSTALL.md#another-browser-for-one-identity)), a person may be looking at the dialog, so Relay leaves it open. The action ends with an error that says so. Until a person answers it in the window, `inspect` returns only that notice and the tabs, and other actions on that tab are refused. The agent can change to another tab meanwhile, except one the page opened and keeps a link to (`window.opener`): Chrome stops those as well.

While a [synced login](LOGIN-SYNC.md) is moved in or deleted, the site's open pages are left without waiting for anyone, also in a window: a page that asks first is told to leave, and one already stopped by a dialog is closed. Unsaved changes there are lost.

### Native sessions

Use `sessions()` to list local sessions without claiming them. After a disconnect, call `connect(name)`, then `session.resume(ticket)` with the original action ticket. Check `receipt` and the fresh `snapshot` before continuing. A missing snapshot means the browser is busy or waiting for handback. An unknown receipt requires reconciliation.

A native agent can speak WebSocket over the private Unix socket ~/.browser-relay/NAME/agent.sock. Send JSON text messages. Each request carries an id. Replies echo id and contain result or error. Use status to obtain the current epoch. A fresh inspect with the current epoch is mandatory before actions. An agent disconnect rotates the epoch and releases its claim.

```json
{"id":1,"op":"status"}
{"id":2,"op":"inspect","epoch":"FROM_STATUS"}
{"id":3,"op":"click","selector":"@e2","epoch":"FROM_INSPECT","ticket":"FROM_LAST_NEXT"}
```

Each action consumes last.next. The last.ticket field names the last dispatched agent mutation and last.operation_id its entry in the operation log. Its state is pending, completed, refused or unknown. Completed means the driver returned successfully. A stale ticket is rejected. The host keeps a durable operation log, `operations.jsonl` in the session directory: one line per state of each agent mutation (`admitted`, `dispatching`, then `done`, `refused` or `unknown`, the states of latch docs/SEAM.md's Action lifecycle), synced before the change takes effect. `admitted` is written when the action is accepted; `dispatching` when the driver asks, right before its first input reaches the page, and only if the agent still holds control under the action's epoch. An operation that never reached `dispatching` ends `refused`. Status reports `dispatching` as pending and `done` as completed. A line holds the operation ID, ticket, state and time, the caller's tag if it sent one (`caller`, see [ACP hosts](#acp-tag)), and in a session [latch decides for](#leases-from-latch) what its receipt needs, never page contents. After a restart an operation left in `dispatching` is `unknown` and the session stays paused until a person hands back; nothing is dispatched twice. The log keeps the latest 512 operations, and older ones latch has yet to ack a receipt for. On connection loss, compare status and inspect actual site state. Do not replay a side effect. A browser restart preserves a profile but may lose open forms, tabs and temporary site state.

| Operation | Fields |
|---|---|
| inspect | offset, optional, in tree lines |
| screenshot, back | None |
| goto | url |
| tab, close | zero-based index (close refuses the last tab; an agent cannot choose a tab that is not a web page) |
| click | selector |
| fill, select | selector, text (label for select) |
| upload | selector, file |
| password | selector, account, new (boolean), length (12 to 64, default 20) |
| point | x, y in a 1280 × 800 viewport |
| scroll | dy |
| key, text | key or text respectively |

The MCP adapter adds `fill_form` when the driver supports fill or select. Its `fields` is a list of up to 50 `{selector, text, op}` entries, where op is fill (the default when supported) or select. Each entry runs as its own fill or select action on the previous result's ticket, so every edit keeps its receipt and only the model round trips between them go away. It stops at the first failure and says which field failed; earlier fields stay filled.

### Passwords the agent never sees

An agent sees and uses only web pages and blank tabs. A tab that holds anything else, such as an extension's window (`chrome-extension:`), a browser page (`chrome:`) or a local file, stays in the tab list so indexes hold, under the name `Not a web page`. If it is the active tab, inspect returns only the tab list, and every other agent operation except switching or closing another tab is refused before acting. A person sees and uses it as before.

The same goes for a frame an extension puts in a web page, such as a password manager's menu. Inspect leaves its contents out. A click that would land in it, or a key or text while it has the focus, is refused; so is a click anywhere in another site's frame that holds one. This does not cover controls an extension adds to the page without a frame, which cannot be told from the page's own, nor what a screenshot shows. Chromium's PDF viewer counts as part of the page.

`fill_password` (driver operation `password`) fills a password field without the value passing through the agent. With `new: true` the driver generates a random password from lower and upper case letters, digits and `-_.!@#%+=`, at least one of each, then saves it for the Identity, the page's origin and the named `account` (for example the sign-up email), reads it back, and only then fills the field. Only the named field is filled: a confirm field can look just like one for a PIN, so fill it with a second call and `new: false`, then inspect: the page may have cleared the first. A field marked `current-password` never takes a new password. It never replaces a saved password: a second `new: true` for the same account and origin is refused. With `new: false` it reads the saved password and fills the field with it. The origin comes from the browser's own record of the page, not from the agent, so a password saved for one site is never typed into another. Only HTTPS pages qualify, plus plain HTTP on loopback for tests. The field must be a visible, editable `input type=password` in the top page, not in a frame or a closed shadow root.

The result is `{ password: { origin, account, created, filled } }`. A store that is missing, locked or unreachable refuses before anything is typed. A store that fails to save a new password, or does not return the one it was given, reports the outcome as uncertain, also with nothing typed. Page trees show a password this driver filled as `[password]` wherever its text appears. While that password is anywhere in the page, masked in its field or not, a screenshot is refused; submitting or leaving the page ends that. The check reads field values, text and attributes in an isolated world, including open shadow roots and every frame. A frame that does not answer refuses the screenshot. A field must be visible (not `visibility: hidden`) and enabled (not in a disabled fieldset) when the value is written. `filled` is always 1. A store helper that exits uncleanly counts as no answer.

The driver saves through `browser-relay-core --password-store SESSION_DIR`, one JSON request on stdin and one reply on stdout, so the value is never in argv, the environment or a log. Where it is saved:

| Host | Store |
|---|---|
| macOS | The login Keychain through Security.framework: a generic password, service `Browser Relay (IDENTITY)`, account `ORIGIN ACCOUNT` |
| Linux with a Secret Service (gnome-keyring, KeePassXC) | That service's default collection, attributes `application=browser-relay`, `identity`, `origin`, `account`. A locked keyring refuses; Relay never prompts to unlock it |
| Linux without one | `passwords.enc` in the session directory, XChaCha20-Poly1305 with the Identity as associated data, under a key the service manager provides as the credential `browser-relay-passwords` (`$CREDENTIALS_DIRECTORY`). `browser-relay up` makes the key once, as an encrypted systemd credential where `systemd-creds --user` can make one (systemd 256 and later) and otherwise as a private key file in `~/.config/browser-relay`, and never replaces it; `down` keeps it. Without that key the store refuses |

On Linux the first saved password records its store in the session directory's `password-store` file (a keyring before its first item, the sealed file once written), and later requests use only that store: if it becomes unreachable they refuse rather than switch, and a sealed file that has gone missing refuses rather than start empty. The file store is chosen only when there is no session bus at all or the bus says no Secret Service runs or can be started; a bus that does not answer refuses. Relay never answers a keyring's prompts, so a save that would need one is refused. Saves never overwrite: the Keychain and Secret Service add an item only if none exists, and the file store takes a lock, writes a new file and renames it into place.

The same store can hold secrets of the Identity's browser backend, a connection URL or a provider key, for a browser Relay does not launch ([setup](INSTALL.md#another-browser-for-one-identity)). They sit apart from passwords: Keychain service `Browser Relay backend (IDENTITY)`, keyring attributes `application=browser-relay-backend`, `identity`, `name`, and their own keys in `passwords.enc`. A request names either `origin` and `account` or a `backend` secret, and one naming both is refused, so filling a password can never read one, whatever origin a page has. They can be replaced (`put`) and deleted (`delete`); a saved password cannot.

The test-only `BROWSER_RELAY_MOCK_KEYCHAIN=1` uses only the encrypted file, so tests never reach an OS store. A person can still read a saved password in Keychain Access or the keyring. Relay has no operation that returns one.

### An agent's own passkeys

[How a person uses them](HANDOFF.md#an-agents-own-passkey). `browser-relay passkey on` writes `passkeys.json` in the session directory (mode 0600): the switch, each passkey's opaque name, credential ID, RP ID, account, public key and signature counter, and the last 1024 used approvals. A file that cannot be read refuses every use and is never replaced. Private keys are in the same store as [passwords](#passwords-the-agent-never-sees), as backend secrets the driver cannot name.

With the switch on, the core starts the driver with `BROWSER_RELAY_AGENT_PASSKEYS=1`. The driver loads a small extension (written to `passkey-extension` in the session directory, with `--load-extension`; no flag opens the browser to more. Google Chrome ignores that flag, and the headless shell has no extensions, so neither can use this) and its greeting says `"passkeys":true` once the extension listens. Chrome's `webAuthenticationProxy` then gives the extension every WebAuthn request, and the driver passes each on:

| Line | Meaning |
|---|---|
| `{"passkey":{"request":N,"kind":"get","details":{...}}}` to the core | A page asks. `kind` is `get` or `create`. `details` is Chrome's own JSON, with the origin Chrome fills in |
| `{"passkey":{"request":N,"response":{...}}}` to the driver | The finished answer for that request |
| `{"passkey":{"request":N,"error":"NotAllowedError"}}` to the driver | Refused |
| `{"passkey":{"request":N,"returned":true}}` to the core | The page got the answer, or with `false` it did not |
| `{"passkey":{"request":N,"canceled":true}}` to the core | The page gave up |

The core holds one request at a time and refuses others meanwhile. A sign-in must come from the top page of a site while an agent with `act` drives on a live lease, and name one passkey kept here. A person is then asked: in the viewer, as `asks` with class `passkey` and an `account`, or by latch, which gets SEAM's `passkey_request` if it offered `seam.passkey` and answers with a signed `passkey_approval`. Either answer passes the contract's check against what the browser holds open at that moment, is marked used in one durable write with the next counter value, and signs once. Relay sets the "user verified" flag only if latch says it verified the person. Anything that rotates the epoch ends the wait.

Each sign-in is an operation in the log with no ticket: `admitted`, `awaiting`, `dispatching` before the signature exists, then `done`, `refused`, or `unknown` if nothing says that the page got its answer. `status` tells the agent `"passkey":{"waiting":"https://shop.example"}` while a person is asked and `"passkey":{"refused":"..."}` after a refusal.

Adding one (`create`) works only while a person controls the browser from a viewer, which asks them (class `passkey_new`). If the page does not get the answer, the new passkey is dropped again.

[spec/p5](../spec/p5/passkey.md) replays latch's model of this against the signer.

### Grants and leases (built-in)

Relay alone is its own provider (latch `docs/SEAM.md` C0 and C1). A person
grants an agent on the browser host:

```sh
browser-relay grant --agent claude-code [--observe] [--days N] [--session NAME]
browser-relay revoke --agent claude-code
browser-relay grants
```

A grant covers every Identity (session) on the host, including sessions made
later, such as the one Job Harness makes per application; `--session` limits
it to one. It names the agent, its scopes (`act` and `observe`, or `observe` only
with `--observe`) and an expiry, 90 days unless `--days` says 1 to 366. Granting
the same agent the same scopes and sessions again extends it; anything
different replaces it, and leases issued under the old grant stop counting. A
revoke is written and synced before it is reported. Grants live in
`~/.browser-relay/grants.json`, one per agent, with no secret in them. Only
sessions named with lower-case letters, digits and `-` get leases, as SEAM's
Identity names require.

Each Identity has its own Ed25519 provider key, `provider.key` in the session
directory (mode 0600, made at its first lease, never replaced). It signs
session leases. `BROWSER_RELAY_AGENT` names the agent a client process speaks
for, as granted; it is a name, not a credential.

A client sends that name, when it is a valid agent name, in the
`x-browser-relay-agent` header when it opens
`agent.sock`: everything built on `client()` (the MCP adapter, the SDK,
`status`, and `browser-relay luau` locally, over `--direct` or over
`--ssh`, whose runner calls through that connection). The core records, in
`~/.browser-relay/agents-seen.json` (mode 0600), which agents connected to
which session and which connections named none: at connect, then hourly while
connected, at most once an hour per agent and session. It keeps the newest 256
agents, 64 sessions each and 64 nameless sessions; when it drops a recent one
it marks the record incomplete. It is a label, never authority.
`browser-relay grants --forget-unnamed SESSION` removes one session's nameless
entry and nothing else. It refuses until three hours after the last sighting,
since a client that stays connected is written again within that time.

`browser-relay grants`, and `status` on the browser host (on stderr, not for
a duplex session's agent host), list what enforcing grants would cut off: each
agent seen in the last 30 days on a session no valid grant of its own covers,
and each session with a connection that named no agent. It also records, per
agent and session, whether the agent asked for any operation but `status`
(which also subscribes to events), whether or not it succeeded, before the
operation reaches the browser. Such an agent needs `act`: an observe-only
grant there is listed, with the command that lets it act. When an agent has
gaps of both kinds, every notice gives the one command that closes both. A
core from before this rewrites the record without it, so the listing says
which agents act is known only since `acted_since_ms` and is not complete
until then. They also list grants that expire within 14 days,
or have expired, and existing sessions no grant can cover. Every command
shown keeps a grant's `--observe` and `--session`; one that would widen a
grant says so. They say when the record is incomplete or damaged; a damaged
record stops recording until it is removed. A lease refused for an expired
grant is logged on the host with the renew command; the agent sees only
`not_granted`. `browser-relay grant` without `--session` says the grant
covers every current and future session.

A new session on this host needs a name grants can cover: lower-case
letters, digits and `-`, starting with a letter or digit. `serve`, `up`,
`duplex`, `pair`, `devices` and the local clients refuse to make one
otherwise; the name must match an existing session exactly, case included.
A client reaching a browser over `--ssh` or `--viewer-socket` makes no
session here and is not checked, and `down` always works. A session that
already exists under another name keeps working, and `grants` and `status`
list it, because no grant can cover it once grants are enforced. Relay never
renames or deletes a profile.

`lease.sock` in the session directory is the built-in lease channel, SEAM's
Direct topology: JSON lines, one `lease_request` and one reply per connection,
from the session directory's owner only (peer credentials). The request names
the agent and carries the client's own session public key; the key never
leaves the client. The reply is a `session_lease` envelope delegated to that
key, for the scopes asked, lasting an hour at most and never past the grant.
It also carries the grant's own end (`parent_expires_at_ms`): requests from a
page the agent left for a person can count under the lease until then, while
the agent itself can do nothing past the lease.
Every refusal about authority is `not_granted`: an unknown agent, a revoked or
expired grant, or a scope or Identity the grant does not cover, so a caller
learns nothing about which agents exist. A provider key that cannot be read is
`unavailable`.

The agent handshake checks a lease on each agent-socket connection (SEAM C1,
`Handshake`). A host that runs it answers the WebSocket upgrade with an
`x-browser-relay-seam` header naming its generation, then sends `hello`.
The client, `client()` and so every caller above, asks `lease.sock` beside
the agent socket for a lease for `BROWSER_RELAY_AGENT`, delegated to a session
key it makes once per process and keeps in memory: `act` and `observe`
first, `observe` alone if only that is granted. It reuses the lease for
later connections until a minute before it expires, and drops one the host
refuses. It answers `auth` with the lease and the key's proof over the
transcript (`unix` binding) and waits for `welcome`. A host on another
generation gets an `error` naming the client's (`supported`), and the client
says to update Browser Relay on both machines. Without
`BROWSER_RELAY_AGENT`, or without a grant, the client says which command
fixes it. A host without the header predates grants and gets no handshake.
`--ssh` forwards the remote `lease.sock` beside the local end of the agent
socket; the caller already logs in as the browser host's user. `duplex` and an agent `share` (the `--direct`/`--listen` agent route) give
the far machine its own lease endpoint, limited to the agents named with
`--agent NAME` (repeat it): a request naming another agent is `not_granted`
there, even one granted on this host, because the far machine's processes
are not this host's user. It forwards each allowed request to the session's
`lease.sock`. The agent end of a direct route listens on `lease.sock` beside
its agent socket, and the share end tells a lease request (starting with
`{`) from an agent connection (its HTTP upgrade). A route started without
`--agent` passes no lease: `duplex` carries no lease socket and a direct
route refuses every request. While it runs, `grants`, `status` and the
upgrade guard name it with the command to restart it, and a client there is
told the route must name its agent.

The core runs the host half on every agent connection to a session in
`~/.browser-relay`; a session outside an account directory, such as a
test's or an embedder's, has no grants and no handshake. It sends `hello`
and waits 10 seconds for `auth`. It admits the connection only if the lease
verifies against the session's provider key, names this Identity, comes from
the agent's current grant (the same grant id) and that grant is still valid
and covers this session and the scope. `welcome` carries the agent, the lease
id, the scope, a connection id and an epoch, a Uint53 counting the
session's tab changes (operations still use the epoch `status` returns). An
`observe` lease gets `status` and events; any other operation is refused
with the reason and recorded as acting. The core reads the grants again for
every other operation, and once more when the driver asks to dispatch an
action's first input: if the lease expired, by the host's clock or by the
time passed since connecting, or its grant was revoked, replaced or cannot be
read, the operation is refused (`Not granted now`). So a revoke stops the
very next action, and one admitted but not yet dispatched; an action already
`dispatching` finishes and is reported (SEAM C5), as does a read already
under way. The core holds the grants lock from each check until it has
recorded what it started, so nothing starts after a revoke has reported
success. A heartbeat every 6 seconds closes such a connection once nothing of
its is in flight. While its grant is still live and only the lease ran out (a
lease lasts at most an hour), two kinds stay open: one whose `handoff` with
`wait: true` still waits for a person, and an observing agent's, which only
ever gets status. Everything else they ask is refused. A lease's time runs on
while the machine sleeps. The client asks for a new lease when it reconnects,
which the MCP adapter does at the next tool or `events/*` request. `browser-relay status` without
`BROWSER_RELAY_AGENT`, `list` and `doctor` are a person's: they ask
`approval.sock`, which answers `status` and needs no grant. A duplex session
shares only its agent socket, so on the agent host they see it only as an
agent its route names. A client from before the handshake, which
sends an operation instead of `auth`, gets an error asking to update
Browser Relay on its machine, and the connection closes. The installer
switches to the first version that enforces grants only when nothing it
would cut off was seen lately ([INSTALL](INSTALL.md)).

Use the epoch on all calls except status. Inspect, screenshot and handoff do not consume an action ticket. A tab switch or close rotates the epoch, so inspect again for fresh indexes. If the service restarts, the MCP adapter reconnects on the next tool call; the call that was in flight still reports a disconnect and is never replayed. A viewer can claim and return control. A distinct `approval.sock` accepts status, one device approval while an inspected agent waits in handoff, and explicit release by the same controller. Only that endpoint or the controlling viewer can request the invitation. The endpoint receives no screenshots. An agent can wait by passing `wait: true` to handoff. Disconnect cancels the wait. Status includes the protocol number, the identity (the session name, which a duplex keeps on the agent host), the selected engine and a one-based slot, or null outside the standard session pool. The optional viewer operation `check_resume` asks the driver whether the approved read-only document is still eligible. Return `{ "canResume": true, "final": false }` only after checking eligibility and echo the boolean final flag. The viewer checks again with final set before requesting release. This operation itself never changes ownership. A viewer `key` carries `key`, `code`, CDP `modifiers` (Alt 1, Ctrl 2, Meta 4, Shift 8) and `mac`, the viewer's platform. The driver swaps Ctrl and Meta when that differs from its own, and copy or cut returns `{ copied }`. An agent names a key such as `Enter` or `PageDown`. The default driver accepts a unique CSS selector or an `@eN` reference from the latest inspection. References survive fill, select, upload, text, key and scroll. Other actions invalidate them. Alternate drivers can expose a subset. Read their selector semantics before use.

A viewer whose status has `"looking":true` may say that its page is hidden, with `{"op":"looking","id":N,"on":false}`, and shown again, with `"on":true`. It needs no epoch and changes no control. A hidden viewer still gets every status but no pictures, and nothing is filmed while no viewer that may see the page is shown. The answer is `{"id":N,"result":{"looking":true}}`, and the current picture follows it. A picture that comes before the answer may be from before the page was hidden, so the viewer passes no input on, except a tab change or an address, until one comes after it. When either of those is answered in the same epoch, it says hidden and shown again, so that the picture it waits for is a new one. A viewer that never says so counts as shown. The field is missing from an older host, and where the browser cannot show its pages (`no_view`).

## MCP Events

The stdio adapter advertises [MCP Events](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/seps/3415-events-extension.md) through `server/discover` for 2026-07-28. Older clients can keep using `hand_off` with `wait: true`.

```json
{"jsonrpc":"2.0","id":1,"method":"events/list"}
{"jsonrpc":"2.0","id":2,"method":"events/stream","params":{"name":"browser.control","cursor":null}}
{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":2}}
```

Use `events/poll` with the same parameters for periodic checks. Save the cursor and pass it on reconnect. A null cursor starts now. The session keeps 64 changes in memory. A restart or expired cursor returns `truncated: true`. Read status and inspect again before acting.

Each payload contains `mode` (agent, human or paused) and `reason` (handoff, takeover, approval, handback or disconnect). The optional `purpose` on `hand_off` accepts `authentication`, `verification` or `question`. It appears on the handoff event and paused status, then clears on takeover. Never include page text or personal information. An event grants no control and proves no sign-in or submission. There are no webhook callbacks.

<a id="acp-tag"></a>ACP hosts can set `ACP_SESSION_TAG` on the stdio process or pass a tag in `params._meta["org.job-harness/acp-session"]` on any tool call. The environment takes precedence. A tag is 1 to 128 letters, digits, `.`, `_`, `:` or `-`, starting with a letter or digit (SEAM's `CallerTag`); any other is dropped and the call goes on without it. The adapter sends it as `acpSession` with every message of the call. The host records it with the operation in its log and, where latch agreed to it, in what [latch](#leases-from-latch) is told. After a `hand_off`, events carry `data.acpSession` through handback, then clear it. Treat this as an untrusted label. It never replaces a ticket, epoch or approval, and the page never sees it. A host from before tags were recorded passes the field on to its driver, which ignores it.

## Luau

`browser-relay luau --session NAME` reads UTF-8 Luau source from stdin and writes one JSON object with a string `result`. Return a string. Install the same version on both ends.

The MCP adapter offers the same runner as `run_workflow` with a `source` argument when `browser-relay-luau` is installed. It returns only the string the script returns, so a workflow can read several trees and send the model one line. The runner's calls travel over the adapter's own connection through a private per-call socket, so the run keeps the adapter's claim, epoch and events. While a run is in progress the adapter answers only `get_status`; other browser tools are refused until the run returns. If a run's handoff wait times out, the page stays paused and the adapter keeps the agent slot. Inspect again after the person returns control. A run can consume the adapter's ticket. Inspect again before the next tool action. `browser-relay luau` runs the same way, through the command's own connection, so a standalone workflow holds its agent's lease like the adapter does. The Rust runner opens no other socket. A separate process holds one Luau VM per invocation. Building only `cargo build --release --locked -p browser-relay-core` omits code mode.

| Call | Result |
|---|---|
| `browser("inspect")` | Current accessibility tree, up to 30,000 characters. Required first. |
| `browser("inspect", line)` | The tree from that line on. Empty past the end. |
| `browser("goto", url)` | Empty string |
| `browser("click", selector)` | `none` if nothing changed within 2 seconds, otherwise an empty string |
| `browser("fill", selector, value)`, `browser("select", selector, label)` | Empty string |
| `browser("handoff", purpose)` | Fresh tree after explicit human return. `purpose` is optional: `authentication`, `verification` or `question` |

The runner binds commands to one epoch and supplies the last action ticket. Unexpected takeover ends the run on its next call. An explicit `handoff` with `wait: true` reserves the reply for the same connection. A controller disconnect cancels it. Only handback issues a new epoch to the waiting client. A fresh inspect is mandatory and counts as a second call. Never retry an action on a timeout.

Limits are 32 browser calls, 64 KiB of source and result each (`run_workflow` returns the first 16 KiB of the result), 16 KiB per argument, a 4 MiB VM heap and 100,000 Luau interrupt checks. The watchdog allows five seconds of computation between calls, 15 seconds per browser operation and 120 seconds for handoff. A timeout ends the worker. A pending site action may still complete.

To fill cells that open an editor, let a script click each one, inspect, check the editor and fill it. That is three calls a cell, so one script fills up to ten. The focused field may be another one, such as a search box, or hold more text than the cell showed, so stop unless exactly one field is focused and its name and text are what you expect. This example is for an editor with the name of its cell. Escape characters such as `-` and `.` in a pattern with `%`.

```lua
local tree = browser("inspect")
local function only(pattern)
  local found
  for ref in string.gmatch(tree, pattern) do
    assert(not found, "more than one " .. pattern)
    found = ref
  end
  return assert(found, "no " .. pattern)
end
for name, text in {B1 = {"10", "12"}, B2 = {"8", "15"}} do
  local shows = ' textbox "' .. name .. '" "' .. text[1] .. '"'
  assert(browser("click", only("(@e%d+)" .. shows)) ~= "none", "nothing opened")
  tree = browser("inspect")
  local field = only("\nfocused (@e%d+)")
  assert(field == only("\nfocused (@e%d+)" .. shows))
  browser("fill", field, text[2])
end
return "done"
```

### Leases from latch

A person can have [latch](https://github.com/machineyearningengineer/latch) issue
and revoke agents' leases for a session, in place of the grants above. Without
this setting nothing here applies. In a terminal on the browser host:

```sh
browser-relay latch on --key LATCH_KEY [--socket PATH] [--session NAME]
browser-relay latch [--session NAME]
browser-relay latch off [--session NAME]
```

`latch browser key` prints LATCH_KEY. The socket is latch's `provider.sock`, in
`$LATCH_HOME` or `~/.latch`. `latch on` prints the command that makes latch trust
this host's own key, one for the account (`~/.browser-relay/host.key`, mode
0600). If latch has revoked that key, remove the file and run `latch on` again
for a new one. A running session must be restarted after either switch, and
allows agents nothing until it is.

`browser-relay up --latch LATCH_KEY [--session NAME]` does this and starts the
service. `latch up --setup` runs it. Running it is the person's yes, so it asks
nothing. Before it writes a setting it says on stderr what it is about to turn on
and how to undo it; a run that turns nothing on does not. It refuses unless stdin
and stderr are a terminal, and where `BROWSER_RELAY_AGENT` or a coding agent's own
variable, such as `CLAUDECODE`, is set. With `--check` it changes nothing, needs
no terminal and prints one JSON line: `on`, whether the policy, latch (with this key,
at the default socket) and a running service are all in place; `does` and `undo`, the
lines a run would print; and `host_key` and `origin`, null until there is one. Before the service starts, latch decides for the
session at its default socket and the [action policy](#switching-it-on) is on at
`default`; a `strict` one stays. It adds no MCP server to any agent and grants
nothing, as agents reach the browser through latch. Where another key is set, it
changes nothing and says to run `latch off` first. What it can refuse, it refuses
before it saves a setting; if the service then fails to start, it says so and how
to undo what it saved. Run again with the same key it
changes nothing but, while no device is paired, makes a new invite. It never
restarts a running session.

People read stderr. stdout gets one JSON line, once everything worked:

| Field | Value |
|---|---|
| `host_key` | This host's public key, for `latch browser trust` |
| `origin` | The phone viewer's HTTPS origin, or null |
| `pair` | A one-use pairing link, good for 15 minutes, or null when there is no origin or a device is paired. Keep it private |
| `restart` | Whether what is running must be restarted to take what this run changed. stderr says how |

The setting is `provider.json` in the session directory. One that cannot be read
stops the session from starting. Nothing ever falls back to the built-in
provider: with this setting, an agent whose latch cannot be reached gets `status`
and nothing else, and a person in the viewer is not affected.

The host (`src/latch.rs`) connects to that socket, which must belong to the same
OS user, and both sides prove their keys (SEAM C1, `seam.provider`). It refuses a
latch that speaks another generation or lacks `seam.core` or `seam.provider`. With
a latch that offers `seam.caller_meta` it takes that up too, and the descriptors
and receipts it sends then name the [caller's tag](#acp-tag) as `caller`, except
for requests a page makes by itself. Any other latch is never sent it. It
then follows latch's revocation log from the start and admits agents only while
it has all of it and a heartbeat less than 15 seconds old (C5). A revoke ends the
connections it covers at once. Revoking an Identity ends every lease that covers
it, also on the browsers of other Identities the lease covers. A lease latch issued after an agent's revoke stays
good, also when the log is read again from the start. It reconnects by itself,
after at most 5 seconds.

The upgrade response then also carries `x-browser-relay-provider: latch` and the
session's Identity as `x-browser-relay-identity`, and
`lease.sock` in the session directory answers `unavailable`. `status` carries
`"provider":"latch"`, and for a person `blocked`, saying why agents are allowed
nothing now.

Relay's client, seeing that header, asks latch on its own machine for a lease, at
`lease.sock` beside `provider.sock`, naming `BROWSER_RELAY_AGENT` and that
Identity, so a grant there may cover Identities by prefix. When latch
itself starts the adapter it passes `mcp --lease-fd 3`: every lease then comes
from that descriptor, which must be a Unix stream socket, and names no agent.
Once latch closes it, the adapter opens no new connection and exits when its last
lease runs out. Neither way falls back to the other or to built-in grants.

So where the browser host's own latch decides, an agent on another computer gets
no lease: `--ssh`, `duplex` and direct routes carry the session's `lease.sock`,
never latch's, which answers only programs on its own machine. `status`, `mcp`
and other agent commands then fail, say so, and name no grant to make, as one
made on the agent's computer would not count. Run the agent on the browser host.
A person's `view --ssh`, and `status --ssh` without `BROWSER_RELAY_AGENT`, still
work.

**Decisions.** The [action policy](#browser-action-policy) stays the switch, off
by default. While it is on in such a session, latch decides instead of the
built-in provider, on the same descriptions and under the same checks, and the
level, standing approvals, allowed sites and who is asked are latch's: `policy
allow` and `policy disallow` refuse there. A question latch puts to a person
carries `"latch":true` in `asks`: the viewer shows it without buttons, and
`answer` refuses it. Every decision goes through the driver's `wait` and
`again` ([drivers](#driver-protocol-v1)), so an action is dispatched only if the page and
control are as they were.

latch has 5 seconds to decide an action or a read and about 3 for a request a
page makes. Without an answer it is refused. When the channel goes, whatever
waits for a decision or a person is refused at once. After a reconnect nothing is
asked or dispatched again, and an answer to something no longer waiting is
ignored.

**Receipts.** latch gets one for every agent mutation that ended in such a
session, whether or not the policy is on: `done`, `unknown`, or `refused` with
the contract's reason, and the approval it used. The operation log keeps what it
needs under `receipt`, so one is sent again, with the same sequence number, until
latch acks it: after 30 seconds, a reconnect or a restart. Sending one never runs
its action again. When latch asks what became of an operation, Relay looks in the
log of every session of the account. It calls one missing, which latch takes as
never to be dispatched, only if it could read them all, and otherwise does not
answer.

**A link to one step.** latch's inbox can open the viewer at the step it is
about: the viewer's address with the fragment `#step=ID`, where `ID` is the
`request_id` of latch's gate. The viewer signs the person in as always, with
the token a paired device keeps, then sends
`{"op":"step","step":"ID"}` and shows the session, agent and site of what
waits. `{"step":null}` means nothing does any more, and the viewer just opens.
The ID allows nothing, and an agent cannot use the operation. A step only a
person can do waits until its gate ends, its agent is revoked or a person hands
back.

Relay does not offer `seam.money`: it has no site adapters, and without the
evidence they read there is no amount to reserve. So it sends no dispatch intent,
and refuses a `dispatch_ack`.

## Login sync

[LOGIN-SYNC](LOGIN-SYNC.md) is the person's guide. The wire is SEAM C2 (`seam.sync`): `SyncToHost` and `SyncToExtension`, one JSON message per WebSocket message.

- `wss://ADDRESS/pair` and `/sync` are on the viewer's server, for a `chrome-extension://` origin only. It passes messages to `sync.sock` and reads none. `src/sync.rs` checks and decides them.
- `sync.json` holds devices, sites and what is still owed to the browser, never a value. One write is one change, so a crash leaves the state before it or after it. A site is `unwritten` from a change to its login until this browser has run for another minute or closed by itself; one still marked at a start is cleared before agents get in. Sealed logins are files beside it. Where latch decides, it also names latch's key and this host's own. If either is another one at a start, or the host's is not named, every device waits until latch lets it in again. If latch no longer decides at a start, every device it let in has to pair again. A device that waits is told of no site (`sites` is empty).
- `sync-off.json` in the account directory turns sync off for every session: `{"locked": true}` for good. A session with the strict policy is locked too.
- `get_status` has `sync`: `on`, `off` or `locked`.
- The driver offers `logins: true` in its first message. It then takes `{"login": {"id", "op": "check"|"read"|"load", "recipe", "items"}}` and answers with the same `id`. A driver without it cannot sync, nor can one whose browser is on another host: a login does not leave this one. It exits with 0 only if its browser closed by itself. For 65 seconds after a `load` it watches Chrome's network and storage processes and says nothing before it knows that both are still the ones from before the change. If one is not, it kills the browser and exits with 1 ([written.ts](../written.ts)).

## Browser action policy

**Nothing is blocked until a person [switches it on](#switching-it-on) for a
session.** Until then SEAM C3's consequence policy only counts what it would have
decided about each action an agent sends to a page, including each step of a
workflow, and each request the page makes by
itself. Grants, leases, tickets and the
password guards are enforced as before. `status` carries `"policy":"recording"`,
and on the command line `status` (on stderr) and `doctor` say so.

`browser-relay policy` prints the report, per session and agent: counts by
class and by what the `default` level would do with nothing granted yet, and
for `unknown` the reason it could not be classified. Those reasons are the
codes in `classify.ts`. The classifier goes by the page's markup, so a script
behind an ordinary link can do more than its class says; when it is in doubt it
says `unknown`. `unreadable` means the control could not be read before the
action went ahead, because nothing waits for the recorder.

The counts are in `policy-seen.json` in the session directory (mode 0600), by
day, for 30 days. They hold no URL, selector, name or page text. Sites are only
counted, except those of new WebSockets that enforcing would have stopped: these
are listed, so you can see what would lose one. A site is
counted again after the service restarts. If an
action could not be recorded, or the service stopped without closing the
record, the report says INCOMPLETE and how often. A record that cannot be read
is reported and left alone. A session outside `~/.browser-relay` has no named
agents and records nothing.

While nothing is enforced, page requests are watched, never paused, and counted by who drove last, not
who drives now:

- An agent, connected or not: judged as its own while its lease and grant are
  good, and refused once either ends.
- An agent whose handoff waits for a person: judged as its own until its grant
  ends, even if its lease has.
- A person, through the viewer or an approval: not counted, as they are let
  through, until an agent inspects again. A person using a visible browser window
  directly is not seen, so what they do in a tab an agent drove last counts as
  the agent's. The report says on how many days the window was visible.
- Nobody, in a profile no one has driven: not counted, as they are let through.
- Not known, in a profile used before Relay kept the record, or one whose
  record cannot be read: `cannot_tell`, until someone drives.

Who drove last is saved in `drove.json` in the session directory (mode 0600),
so a restart keeps it: a worker an agent left in the profile outlives one. It
holds the agent's name, its grant's ID and when its lease ends, or that a
person drove.

To stop watching page requests, `touch ~/.browser-relay/page-requests-off` on
the browser host. Every session stops within about 5 seconds, with no restart,
and actions are still counted. Remove the file to start again.

 A reading request is `read`, a main-frame navigation `navigate`, one
that can change something `unknown: page_write`, and a WebSocket
`unknown: page_socket`.

An agent's action often causes requests, such as a form's POST after a click
on Submit. Those to the action's own site within 10 seconds, before the
agent's next action, are listed apart as `with_action`: the decision on the
action covers them. A scroll or a change of tab covers nothing.

Some requests are not counted, and the report says so:

- Those from workers and from tabs the driver is not on, and the first ones of
  a new tab or cross-site frame, before the driver is on it. A tab no agent
  touched is let through anyway, but a popup an agent's page opened is not, so
  its refusals are missing here.
- Around a change of control, up to a tenth of a second of them can be counted
  on the wrong side of it.

### Switching it on

`browser-relay policy on --session NAME`, in a terminal on the browser host, says
what will and won't be stopped and asks. [`up --latch`](#leases-from-latch) also
switches it on. `policy off` switches back to counting.
It is off for every session, new ones
too, until someone does this. No socket, tool or API offers it, so an agent
cannot do it through Relay, and the command refuses without a terminal or where
`BROWSER_RELAY_AGENT` is set. A process that already runs as your user on the
browser host could still write the file.

With `--strict` an agent opens, reads and types only on sites a person allowed it.
`browser-relay policy allow https://shop.example --agent NAME --session NAME` allows
one, under the same conditions as the switch, and `policy disallow` takes it back.
Both count at once. The whole site is allowed, for that agent and session, until its
grant is revoked, replaced or expires. Submitting a form there still asks each time.
At `default` it saves the question a new site would raise. The sites are in
`sites.json` (mode 0600) in the session directory, and `browser-relay policy` lists
them. While that file cannot be read, agents are allowed nothing.

It counts within a second, with no restart, and what was approved before stays
approved. `status` then carries `"policy":"enforced"`, and `status`, `doctor` and
`browser-relay policy` say so and what is not covered.

It is refused where it could not be kept to, and a person's `status` says why in
`cannot_enforce`:

- `window`: the session has a visible window (`--headed` or `--passkeys`). A
  person can use it directly and Relay cannot see that, so what they do would be
  judged as the agent's. Such a session does not start while the policy is on.
- `driver`: a custom driver that does not ask first (below).

For a session on [another browser](INSTALL.md#another-browser-for-one-identity)
it has to be on before the session starts, as only then do its tabs go when the
connection to them does. Do not switch it on there yet: it still has to be tried with a
real provider.

The setting is `action-policy.json` in the session directory,
`{"enforced":true,"level":"default"}`. While one is there that cannot be read, or
says anything else, agents are allowed nothing and are told why. `status` shows a
person `"policy_damaged":true`, `doctor` fails, and switching it on or off again
mends it.

### When it is enforced

Before an agent's action reaches the page, the host asks the built-in provider
(`src/provider.rs`) about it, in SEAM's own signed messages, and does one of three
things:

- Lets it go ahead.
- Refuses it. An action no one can classify is a person's to do: the agent is
  told to hand off. An action on a page with no web address is too.
- Holds it, for up to 5 minutes, while a person is asked. The agent's request
  stays open and nothing reaches the page.

A viewer sees the question as `asks` in its status, and an approval client in its
reply to `status`: `step`, `until`, `agent`, `op`, `class`, `site` and `stands`.
Agents never see it. Either answers with
`{"op":"answer","step":"ID","approve":true}` under the current epoch, which takes
no control. After a yes the driver looks at the page again, and the action goes
ahead only if the page, the control and its class are still the ones asked about.
A takeover, a change of tab, a revoke or a lost agent ends the question, and the
action is refused.

At `default` a yes also stands for later actions of that class by that agent on
that site (`"stands":true`), for 90 days or until its grant is revoked or
replaced. These are kept in `standing.json` (mode 0600) in the session directory.
At `strict` each yes covers one action.

The browser host names where a viewer comes from in the `x-browser-relay-device`
header: a paired device's ID, or `viewer` for one that is no paired device. An
approval keeps it, and one a paired device gave counts only while `devices.json`
lists that ID under `devices` or `removed`:

- `browser-relay revoke --device ID` moves the device to `removed`. It can no longer
  connect, and what it approved stays and is listed.
- `--approvals` takes the ID out of both, which ends what it approved.
- An unused yes from a device that is no longer paired never counts.
- With no `devices.json`, no device's approval counts. While the file is damaged
  none counts either, but they are kept until it can be read.
- An approval from before this was recorded shows "device not recorded" and still
  counts.

Where [latch decides](#leases-from-latch) none of this applies to what people
approve there: latch keeps it, and `revoke` says so.

What an agent reads is asked about too, once it is captured and before any of it
is returned:

- An inspect needs the page's own site allowed. A frame from another site that is
  not allowed is left out, and the snapshot says so. A frame with no address of
  its own belongs to the page around it.
- A screenshot needs every site in it.
- A tab on a site that is not allowed keeps its place in `tabs` with its host
  hidden.
- An error that would quote the page, such as a list's options, does so only
  where the agent may read the page.
- A blank tab needs no permission. A page with no web address, such as `file:`,
  is not read.

At `default` reads are allowed. At `strict` each one is asked about: it fails at
once, saying a person has been asked, and a yes covers one later read of the same
kind on that site under the same lease, within 5 minutes. A change of control
drops the questions and any unused yes.

A page can also send requests by itself, and an agent can leave a script behind
that does. While the policy is enforced every request from a tab, a frame or a
worker waits until it is decided, by who drove last:

- A person, or nobody yet: it goes through.
- An agent, connected or not: it is judged as the agent's while its lease and
  grant are good, and refused after. While its handoff waits for a person it
  counts until the grant ends, even if the lease has.
- Not known, because the record is missing or damaged: it is refused.

Only what an agent could have caused is held. A tab is the agent's once it acts
on it or reads it, and so is any tab opened from one, a tab that was open when
the service started, and a worker no single tab owns. A tab opened any other way
is left alone, and so are a browser extension's own frames and workers.

A shared worker made from a `blob:` or `data:` address does not run while the policy
is enforced, whoever drives. Its script is there at once, so it could send something
before Relay can hold it.

At `default` a page may read from any site. A page that loads a new site is asked
about once, and one that sends anything but a plain request (a POST, say) is a
person's to do, except on the site of the action the agent was just allowed:
for 10 seconds, or until its next action, what the tab it acted in sends there is
part of the action. So is a redirect of such a request to the same site, even one
that comes later. The browser cannot hold a request for as long as a person takes,
so one that needs a person fails at once and is never sent later. The agent is told
in the next snapshot. A yes lets the page try again: always, where it leaves a
standing approval, and otherwise for one later request of the same kind and method
to that site. While a question is open, the same is refused without another.

What to do with each request is the contract's own `page_outcome`
(`seam/v1/rust/src/page.rs`), so latch and Relay answer alike.

A new WebSocket can carry anything, so it goes by the same rule as a POST: it
connects only to the site of the action the agent was just allowed, from the tab
it acted in, and never from a worker no single tab owns. That is set before the
page tries, so none connects first and is cut after. For service workers that was
checked on Chrome 160; an older one may not hold them from their start. A page that
reconnects later than that is refused until the agent acts on its site again.

At `strict` there is no site an agent may use without asking, so a page gets what an
allowed action covers, and each other request needs a yes of its own.

What this does not stop:

- What a page asks the browser to load ahead of a visit (speculation rules) is not seen.
  Chrome or Chromium that Relay starts has it switched off, whatever the policy. The
  headless shell has no such setting, and a borrowed browser keeps its own. A `Preferences`
  file that is not plain JSON, such as one with comments, is kept as
  `Preferences.damaged-<time>`, and Chrome's settings start afresh.
- A WebSocket that was open before the agent drove stays open. It is counted, as
  `open_socket`, where Relay saw it open.
- A shared worker that ran before the policy was switched on, or whose script the
  site's own service worker supplies, can send without being asked about.
- If the tab, frame or worker that made a request ends while Relay holds it, Chrome can
  let the request go. In a browser Relay started, Relay catches it then, except from a
  page or worker already open when the policy was switched on, until it loads again. In a
  borrowed browser it does not.
- Once a person takes over, a script the agent left cannot be told from the page,
  and its requests go through. Close the tab and open the site again if in
  doubt. A service worker can outlast even that.
- What a sandboxed frame sends is held from its start only in a browser Relay started
  with the policy on. In a browser elsewhere, or a session where the policy was
  switched on later, its first requests can go without being asked about; restart the
  session for the second. To hold them, such a frame shares a process with the page around it
  while Chrome would give it its own, so a page that breaks out of Chrome's script
  engine there could reach that page too.
- A dedicated worker in a frame on the page's own site is held by code Relay runs in it
  first, in a browser Relay started. That code runs beside the page's own and is not a
  rule Chrome enforces, so it is weaker than the rest. A change of what is allowed reaches it once it has
  finished what it is doing. One that ran before the policy was switched on, or in a
  borrowed browser, is not held.
- The policy is not used in a borrowed browser whose back/forward cache is on, or where
  Relay cannot tell: the session does not start, and says to start that browser with
  `--disable-back-forward-cache`. Relay checks at each start, on a tab of its own. In
  a borrowed browser, WebSockets of a page that is being left are stopped on a best-effort
  basis.
- In a borrowed browser, a worker that Relay could not set up still runs, and so do the
  workers it starts, so their WebSockets may go unchecked.
- In a browser Relay started, a service worker can still run if Chrome refuses to set it
  up or does not answer, so its WebSockets may go unchecked. Its other requests do not.
- In a borrowed browser, a person's worker that starts just as every connection is lost at
  once, as when Relay is killed, can stay paused. So can one that starts after a connection
  is lost and before the browser notices, if the other ends by then, and one whose script
  is still loading as the last connection goes. When Relay stops, it waits up to 4 seconds
  for those, and it does so too where the first of its two connections is lost as the
  policy goes off. If the first is lost just after the second has closed for that, nothing
  waits, and expect every shared worker whose script is still loading then to stay paused.
- In a borrowed browser, requests a service worker makes just as a tab of its site closes
  can go without being asked about.
- In Relay's own context, a tab, popup or shared worker closes if Relay cannot set it up,
  and a tab also if Relay cannot set up a frame in it. That includes one a person opened
  there.
- Tabs on one site share storage and workers, so a tab the agent never used can
  still be affected by it.
- WebRTC and WebTransport are stopped only in full Chromium that Relay started with
  the policy on. The headless shell and Google Chrome take no extension, and a browser
  elsewhere is given none, so in those a page can still send by them. So can one in a
  session where the policy was switched on later, until the session starts again.
- Where they are stopped, it is in every tab while an agent drives, on the site of an
  allowed action too. WebRTC goes by how a page was loaded: one that a person loaded
  keeps it when an agent takes over, and one loaded for an agent needs a reload before
  a person can make a call. If it tries to make one while a person has control, the
  viewer tells them to open its address again. A connection already open stays open. A page that a site's
  service worker makes itself keeps WebRTC.
- Lookups such as DNS prefetching are not seen.

A custom driver that does not ask about its actions, its reads and page requests
cannot be used by an agent while the policy is enforced.

## Driver protocol v1

Set BROWSER_RELAY_DRIVER on the browser host to the absolute path of a trusted executable. It receives three arguments in order, session directory, optional upload directory and optional Chromium executable (empty strings when absent). Drivers can include a nonempty `keys` array in their greeting to limit the MCP key enum. Each implementation owns its own profile folder. The service owns the session lock. Communicate using one JSON object per line over stdin and stdout. Log only non-sensitive diagnostics to stderr. Close the browser on EOF.

1. Announce readiness with `{"protocol":1,"operations":["inspect","goto"]}`. Include only supported operations. The core requires inspect. Use the defined names and arguments. New primitives require a corresponding client schema.
2. For `{"action":{"op":"inspect"},"human":false}`, reply once with `{"result":{"tree":"...","tabs":[]}}` or `{"error":true}`. An inspect can carry `offset`, the number of tree lines to skip. A driver that supports it returns the same `offset` in its result and sets `truncated` when more follows. Without that echo the client skips the lines itself. Other actions return an object, usually empty. A screenshot result uses image with base64 JPEG bytes. Never log the input. The server serializes driver actions.
3. Emit `{"changed":true}` for an unsolicited tab change. An explicit tab action rotates the epoch on success. References from the previous tab are discarded. Do not blindly replay the operation that opened the new tab.
4. For `{"stream":true,"epoch":"..."}` send JPEG frames as `{"frame":"BASE64","tabs":[{"host":"example.com","active":true}],"epoch":"..."}`. Stop on stream false. Stream commands do not receive an action reply. Never retag an old frame with a new epoch. Frame coordinates cover the logical viewport.
5. A driver that sets `"dispatch":true` in its greeting gets an agent mutation with `"operation":"ID"` beside the action. Right before the first input reaches the page, it sends `{"dispatch":"ID"}` and waits for `{"dispatch":"ID","ok":true}`, which the host sends only after writing `dispatching` and only while the agent still holds control under the action's epoch. On `"ok":false` it touches nothing and refuses. After asking, it never refuses: a failure is `{"error":true}`, optionally with a `reason` the agent is shown, and the operation ends `unknown`. An action that changes nothing still asks before it succeeds. If the action came with `"judged":true`, the policy is enforced: the driver adds `"policy":{"class":"submit","site":"https://shop.example"}` (as in 6, without `operation`) and `"tab":"TAB"`, its name for the tab it acts in, to its `dispatch` line, and without `policy` the action is refused as a person's to do. The host may first answer `{"dispatch":"ID","wait":true}` while a person or latch is asked. Then `"ok":false` with a `why` refuses, and `{"dispatch":"ID","again":true}` tells the driver to check that the page and the control are unchanged and send its `dispatch` line once more. Either can follow `wait` at once, as when latch decides. An inspect or screenshot can also come with `"judged":true`. The driver then captures the content and, before returning any, sends `{"read":[{"site":"https://shop.example","needed":true}]}` with every site in it, and gets `{"read":[true]}` in the same order. It leaves out what is `false`. `{"read":null,"why":"..."}` means a needed site is not allowed: it returns nothing and refuses. A driver without `dispatch` has `dispatching` written as the action is sent, so its refusals also end `unknown` and reach the agent as uncertain.
6. After `"ok":true`, and before its reply, a driver can send `{"policy":{"operation":"ID","class":"submit","site":"https://shop.example"}}`, with `why` for class `unknown` and `"password":true` for input to a password field. It is only counted ([above](#browser-action-policy)) and gets no answer; an action without one counts as not recorded. At any time it can send `{"requests":[{"class":"read","site":"https://shop.example","count":3}],"missed":0}` for requests a page made by itself, with `missed` for how many it could not classify.
7. A driver that sets `"guard":true` in its greeting holds what pages request by themselves while the policy is enforced. It starts out holding if `BROWSER_RELAY_GUARD` is `1`, and `{"guard":{"on":true,"judge":true,"live":true}}` changes it: `on` is whether the policy is enforced, `judge` whether an agent drove last, or nobody knows who, and `live` whether that agent's lease still holds. It also stops new WebSockets, all but those from the tab and to the site of the last allowed action, for 10 seconds, and all of them once `live` is false. With both, it sends `{"request":"ID","class":"read","site":"https://shop.example","from":"https://news.example","method":"GET","navigation":false,"tab":"TAB"}` for each request an agent could have caused, and blocks it unless the answer is `{"request":"ID","ok":true}`. `tab` is as in `dispatch`, and left out for a worker no one tab owns. `"covered":true` in the answer means the request is part of the last action; if it is redirected, the driver sends the new request with `"redirect_of"` and the first one's site. It keeps at most 32 unanswered. No answer within seconds blocks the request.
8. Verify any site-specific approval on the host and keep credentials outside the agent protocol. See [handoff](HANDOFF.md).

A session with a proxy starts only with the default driver, as Relay cannot tell whether another would use it.

The [reader example](../examples/reader.ts) exposes only inspect and goto to agents. Set BROWSER_RELAY_CHROMIUM to a Chromium executable and BROWSER_RELAY_DRIVER to the absolute path of dist/examples/reader.js in a development build.
