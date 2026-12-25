# Browser Relay plan (draft)

Status: draft v6, 2026-12-20. v4 added reach (R9) and passkeys (R10) from
Owen's decisions D6-D9 in SEAM.md; v5 folded in Astra's xhigh review of v4;
v6 folds in Astra's review of plan readiness. Shared interface with latch:
`latch/docs/SEAM.md`. Who builds what, and in what order:
`latch/docs/LANES.md`. Latch's own plan: `latch/docs/PLAN.md`.

## What Browser Relay is

Browser Relay answers: **where does the browser live, and who is driving right
now?** One browser stays on an always-on host. An agent drives it; a person can
watch, take the wheel and hand back. Logins stay in that browser, not with the
agent.

It must stay a first-class primitive on its own, with no latch installed.
Alone it holds its own logins and passwords (the host profile plus the OS
secret store), syncs selected logins to its host, pairs devices, applies a
built-in consequence policy and asks for approval in its viewer. With latch it
gains one approval inbox and one revoke across every tool, spend caps, and API
keys and OAuth for the same agent.

### Alone, locally and remotely

| Where | What runs | What the person does |
|---|---|---|
| One machine | `browser-relay up`: a supervised host service, a default session, MCP wired | Paste one line |
| Agent elsewhere, browser on an always-on host | Pinned-TLS `share` or `--ssh`; the agent host pins an Identity (#25) | Pair once with a code or QR |
| Person on a phone | Viewer: watch, tap to take control, hand back | Sign in once; approve risky steps |
| Laptop shut | The browser lives on the always-on host, so agents keep their logins | Nothing |

## Where it stands (verified on `origin/main` 51b80aa)

- One Rust actor per session; TypeScript CDP driver, split into a CDP
  transport (`transport.ts`) and the browser lifecycle (`pipe.ts`, #53);
  epoch and action-ticket protocol; never replays; unknown outcomes reported
  after disconnect. A Quint model of the actor (P4) is replayed against Rust
  in CI (#45, #54).
- Viewer: tap to take control, control bar, keyboard passthrough, handback
  grants inspect only.
- Approval and passkey handoff (`auth/`), `duplex --passkeys`, pinned-TLS
  `share --direct/--listen`, `--ssh`, Luau `run_workflow`, MCP, SDK. MCP tools
  are scoped per caller (`read_only`, `toolsets`, `BROWSER_RELAY_MCP_TOOLS`),
  renamed from `browser_*` and checked before dispatch (#59); long inspections
  are paged (#61). `tools/call` still accepts the old names, unlisted, for
  callers not yet updated, except `browser_fill` and `browser_select` (#60).
- Install: `npm run install-local` from a checkout (#17). It needs Node
  22.13+, Rust and a C++ compiler, keeps versioned installs with `previous`
  for rollback, and a supervised `serve` switches to a new version once idle
  (#29). `up`, `down` and `doctor` run a session as a user service (#44).
  Release archives, the install script and the fresh-VM install job exist
  (#43), but no release is published yet, so `docs/INSTALL.md` leads with
  the checkout install and the Homebrew formula does not exist yet.
- An Identity today is the session directory's name (`src/main.rs:195-199`);
  it has no key of its own yet. One profile per Identity (`layout.ts:59`,
  `cdp.ts:51`, #44).
- The phone viewer needs a private HTTPS origin behind a reverse proxy.
  Several devices can be paired at once, each with its own key, and revoked
  (#48; `docs/HANDOFF.md`, "Pair a phone").
- Policy is enforced at the input layer only (`pipe.ts:101-108`).
- #20: naming and pinning a duplex browser shipped (#25); Job Harness can pin
  `mac-chrome` and a pin to a sleeping host fails closed. Owen decided on
  2026-12-21 (henny-linux#61) that desk agents keep the desk's own browser,
  `jobs`, by default; `mac-chrome` is an opt-in pin. Still open: the live
  checks below on the real desk.
- Open: #33 generated passwords the agent never sees. #15, the approval test
  flake, is fixed (#40).
- A default session already exists (`cli.ts:25`).
- Browser choice can still fall back to the headless shell on a desktop: a
  new session picks full Chromium only when headed, serving uploads, named
  `jobs` or `jobs-*`, or when no shell is installed (`cdp.ts:63-69`).
- Relay keeps only the latest action (`protocol.ts:24-28`), as `pending`,
  `completed`, `refused` or `unknown`.
- The local checkout is behind `origin/main`; work from `origin/main`.

## What we learn from Executor Browse

Executor Browse ships a Chromium fork, a Chrome extension, the `sq` CLI and
end-to-end encrypted iroh sync of cookies, localStorage, IndexedDB and OPFS
between paired devices, plus a headless agent browser and live sign-in.

Why a fork: its unification contract patches Chromium's native storage so
every storage type can be read and written, adds silent agent tabs, and
patches WebAuthn. A fork buys complete storage access and a daily browser;
it costs a browser to maintain. We get most of the value from an extension
plus CDP on the host, and verify storage parity per type before claiming it.

| Feature | Executor | Relay target |
|---|---|---|
| Sync logins between devices | Yes | Parity, selected sites only, strict off switch (R5, D1) |
| Identities with their own key | Yes | Gap: names shipped (#25); a key per Identity is still to build (R4) |
| Pairing | One-time code, 15 min | Parity plus QR, SPAKE2+ |
| Agent scope by default | All current and future Identities | Better: nothing until granted |
| Approval per action | None | Better: by consequence, alone or with latch |
| Live sign-in | Yes, delivered automatically, routed to an awake device | Gap: viewer only today; parity needs delivery through the one inbox (C4) |
| Passkeys / WebAuthn | Chromium WebAuthn patches | Different, no fork: the person picks where each passkey lives (device, password manager in the profile, or an opt-in agent passkey); forwarding through Chrome's remote-desktop WebAuthn API is a spike (R10) |
| Device-bound (DBSC) logins | Stay local; routed to an awake peer | Parity target: one notification opens live sign-in on the host |
| Watch and take over agents | Read-only snapshots | Better: shipped |
| Its own daily browser | Chromium fork | Skip: your Chrome plus an extension |
| Install | Desktop app download | Parity needed: prebuilt release (R1) |

Browser Use's cloud (a C++ Chromium fork, home-IP proxies, a CAPTCHA solver,
live takeover, 1Password fill) is the other bar. Per agent we can match it
without a fork (R9, R10); for thousands of browsers at once, Relay attaches
to a cloud browser instead of becoming one.

## Workstreams

### R1. Install and first run (lane B1; final acceptance B2)

- Release workflow copied from latch's `release.yml`: one tarball per
  platform that **bundles the Node runtime**, so users need no Node, Rust or
  C++. A Homebrew tap, an install script and a "paste this into your agent"
  line. No Apple Developer account (D3): install through brew or the script.
- Upgrade and rollback reuse the existing versioned layout and `previous`.
- Releases: B1 builds and tests release artifacts and opens the Homebrew
  tap PR: homebrew-tap#8 adds an updater that writes the formula from each
  stable release, left unmerged until the first release. Publishing both is
  a live check for Owen.
- `browser-relay up`: provisions and supervises the host service for the
  existing `default` session, shows a pairing QR, and writes the agent's
  MCP config for the agents it finds. Running it twice changes nothing.
- One profile per Identity: resolve the `profile` and `native-profile`
  split into one documented layout, migrating existing sessions.
- Identity names reject `__`, so latch's route `browser-<name>` never
  collides (latch PLAN L4).
- `browser-relay doctor`: missing Chrome, ports, permissions, phone HTTPS,
  sync setting.
- Phone viewer: `up` uses Tailscale Serve when present for the private
  HTTPS origin; otherwise it stays loopback-only and says exactly what is
  missing. Support several paired devices, each revocable.
- Headless Linux hosts: Chrome installed or named by `doctor`; passwords
  encrypted at rest with a key from the service manager's credential store
  when no libsecret is running.
- Recovery: lose the phone, revoke it from the host or another paired
  device, pair again.
- Fresh-VM test of Relay alone. B1: paste one line, pair a software device,
  sign in once on a synthetic site. B2, after lane G's policy: approve the
  first risky step, migrate from one paired device to several, and upgrade
  while idle. A real phone is a live check.

### R2. Login flow on the host (lane B1; highest leverage)

- Each Identity: its own host-local profile and isolated browser process,
  under its own OS user where possible.
- A person signs in once through the viewer or `duplex --passkeys`. Scoped
  agent grants and their revoke tests come with lane G (R4).
- Test that an offline pinned host fails closed. Closing #20 needs live
  checks by Owen on the desk, which keeps its own browser `jobs` by default
  (henny-linux#61): `scripts/live/desk.sh` shows desk agents reach `jobs`,
  then sign in on that browser through the viewer and run one desk
  application through it. `mac-chrome` stays an opt-in pin, checked with
  `scripts/live/mac-chrome.sh` and `pin.sh`.
- No copying from the everyday browser yet. This proves custody first.

### R3. Generated passwords (#33, lane G)

Generate in the driver, fill the named password field, store in the
OS secret store (Keychain or libsecret), and refill it in the confirm field
and later on sign-in. The
agent gets an opaque receipt, never the value. Tests assert the value is
absent from context, tool arguments, logs, argv, screenshots and
accessibility snapshots.

### R4. Built-in policy (lane G) and seam client (lane D2)

- Per-agent grants (SEAM C0): `browser-relay grant <agent>` with its own
  key, expiry and revoke; a key per Identity. Every agent-socket connection
  runs SEAM C1's handshake, including the SDK, the Luau runner, status and
  event subscriptions.
- A durable operation log with `operation_id` and the states in SEAM's
  Action lifecycle, replacing the single latest-action record; on restart,
  anything in `dispatching` becomes `unknown`.
- Descriptor variants `action`, `observe`, `page` and `human` (SEAM C3).
- A gated operation inside `run_workflow` waits under the 120-second handoff
  timer, not the 15-second watchdog (`luau/src/main.rs:20`); calls, not
  only events, can be cancelled.
- Three policy levels, the same as latch (SEAM C3, D7): `strict`, `default`
  and `trusted`, a scoped, expiring relaxation a person approves. `trusted`
  can turn off, per Identity: gates, http(s)-only navigation and the
  120-second per-handoff limit (made configurable).
  Password powers are separate switches: typing into password fields (on
  today, `cdp.ts:529`), copying out of them (blocked today, `cdp.ts:648`) and
  revealing a password Relay stores for the Identity. Revealing puts the
  password in the agent's transcript for good; the approval says so; every
  other surface still redacts it. Never off: authentication and revoke, no
  replay of a lost reply, one driver per epoch with fresh inspection after
  handback (`src/main.rs`), receipts. Only a person raises the level, in the
  viewer or inbox.
- Built-in consequence policy enforced in the host for every operation,
  including each step of `run_workflow`, forms, keys, uploads and redirects,
  plus page-initiated navigations and requests through CDP's Fetch domain.
  Uncertain steps are `unknown` and become human steps. Defaults are SEAM
  C3's policy matrix, the same vectors latch runs, so behaviour does not
  change when latch is added. A Luau script gets no decision of its own;
  each operation inside it is checked.
- Linux secret store contract: libsecret when running, otherwise the
  service manager's credential store (R1), with the same tests.
- Seam client (lane D2): the provider channel, both topologies, capability
  negotiation that fails closed, descriptors, revalidated single-use gates,
  dispatch intents, heartbeat and revocation-log sync, receipts resent until
  acked (SEAM C1, C5, Action lifecycle).
- Pass `ACP_SESSION_TAG` and the allowlisted Job Harness keys into receipts
  (SEAM C6, C7). Job Harness keeps launching Relay directly (lane D3).
- The shared acceptance suite (SEAM Wire) passes with the built-in provider
  (G) and with a real latch (D2).

### R5. Login sync (lane F1; latch side F2)

- First milestone: atomic jar replace with rollback on the host, tested
  after a logout.
- Chrome extension (D5): per-site opt-in ("Sync this login"), narrow host
  permissions, partitioned cookies handled explicitly. Tests use the
  unpacked extension; Web Store publication is a live check.
- Only sites with a checked-in recipe sync; anything else uses live sign-in
  (SEAM C2). Import is bound to the recipe's origins, and an existing valid
  session is never overwritten unless the person asks.
- Transport: the extension sends each jar over HTTPS to the paired host's
  endpoint (pinned TLS or Tailscale Serve, the same as the viewer),
  authenticated by its device key. The jar is encrypted end to end to that
  Identity's host key, so the transport only delivers it. Offline, the
  extension queues encrypted jars for at most 24 hours; a removed device's
  jars are refused and its queue is wiped at next contact.
- Stored encrypted on the host; no whole profiles.
- `sync = off`, global or per Identity, enforced by the host, which refuses
  every incoming jar; it also stops export, drops queued transfers, stops
  restoring stored jars and offers to delete them; a strict install locks it
  off (D1).
- Verify storage parity per type (cookies, localStorage, IndexedDB, OPFS)
  before claiming it.
- DBSC and passkey sites never sync; they use live sign-in.
- IP-bound sessions may need a fresh login; detect and fall back to live
  sign-in.
- Revocation semantics from P5: removing a device or site, stale offline
  copies, logout propagation, and the difference between cutting the agent
  and signing out at the site.
- Chrome app-bound encryption protects cookies on disk from other programs; it
  does not limit an extension that has permission. Treat the extension as a
  custodian.

### R6. Remote route and browser backends (lanes H1, H2)

Replace manual `cert.pem` exchange with SPAKE2+ code or QR pairing. Managed
duplex with reconnect and version checks. Lost-device recovery: revoke a
device from any other paired device. The hosted route stays unbuilt (D4).

- **Any browser as a backend.** Each Identity has a `backend`. The default
  and primary is `local`: headed Chrome launched by Relay over inherited
  pipes, as today. Others:
  - `cdp`: any browser-level CDP WebSocket URL (a boat.dev VM, your own
    server). Relay borrows it and never stops it.
  - provider adapters (Kernel, Browserbase, Browser Use): Relay owns the
    session through the provider's API: create, attach, reconnect, stop and
    delete. Browser Use keeps SDK-created sessions billable after a
    disconnect, so Relay always stops what it created.
  Provider keys and connection URLs are bearer secrets: they stay in host
  custody (secret store or latch) and never reach the agent, argv or logs.
  Work needed: `pipe.ts` mixes framing, process lifetime, downloads and
  screencasting, and `cdp.ts` discovers every page. Lane H1 first splits the
  transport (pipe or WebSocket) from the browser lifecycle with no change in
  behaviour; H2 does the rest: use a dedicated browser
  context and attach only to its targets. At attach Relay asks the backend
  what it supports and turns off, one by one, what it cannot do: viewer,
  takeover, proxy settings, file transfer, passkeys, jar loading, standby.
  Relay refuses a backend that cannot enforce policy or give the driver
  exclusive input. A reconnect rotates the epoch and never resends a
  mutation. Loading a synced login jar into a third party's browser is a
  separate grant (SEAM C2, D1), off by default. Agent passkeys never go to a
  third-party browser. Relay runs one session per browser; fleets of
  thousands are the provider's job.
  Built (`browser-relay backend`), with these limits: a reconnect goes to the
  same tabs, which ran on unchecked meanwhile, and with the action policy on
  there is none: the tabs go with the connection; every start at
  a provider is a new session, as no jar is loaded; the live view, passwords,
  uploads, passkeys and the proxy are off as listed in `supports`. Tested
  against mock APIs and a disposable Chrome, never a real provider.
- **Standby.** After an idle period (default 10 minutes) Relay stops that
  Identity's Chrome, keeps the profile and records open tabs. The next agent
  call or viewer connection starts it again and restores the tabs, except
  sensitive URLs and pages reached by a POST; unsaved form state is lost and
  the receipt says so. Cloud backends use the provider's standby, whose
  limits vary (Kernel's depends on the connection). With login sync (R5) an
  always-on host or VM keeps the logins, so the Mac can sleep (the #20
  problem).

### R7. Assurance (lane C; #15 is lane J)

- Quint P4 (lane C) models the actor as it is today: takeover changes
  ownership at once but waits for admitted actions before human input;
  handback grants inspect only; `done`, `refused` and `unknown` receipts;
  never replay; explicit fairness or timeout for "eventually handback".
  State the bounds. Map each model action to one protocol-test driver call
  with Quint Connect, and meet SEAM's five model requirements. Lanes G and
  H2 update P4 when they change the actor.
- #15 (lane J): find the root cause, then require 20 consecutive CI passes.
- Fuzz the agent-socket JSON parsing in the Rust core; property tests on the
  actor state machine.
- Built (lane C): the model, replay, property tests and fuzz target are in
  [spec/p4](../spec/p4/README.md), which states the bounds and what is not yet
  checked (Apalache). Its one known violation, a departed person's input
  completing an agent's receipt (#46), is fixed and now checked in `SAFETY`.

### R8. Docs (lane B1; then each lane for what it changes)

- README keeps "How it works" to three steps; AGENT-SETUP drops `--session`
  boilerplate once a default exists.
- An honest comparison with Executor Browse, like latch's comparison table.
- Remove "hosted route" wording or mark it clearly as not built.

### R9. Reach: proxies, fingerprint, CAPTCHA (lane H2; D6, D8, D9)

- **Proxy per Identity.** Each Identity runs its own Chrome process (R2), so
  it gets `--proxy-server`; several contexts in one browser use
  `Target.createBrowserContext` with `proxyServer`. Proxy credentials come
  from the secret store and are answered through `Fetch.authRequired` only
  when the challenge comes from the proxy, never a site's own challenge, and
  never put in argv. Timezone, locale and `Accept-Language` follow the exit
  country. `doctor` shows the exit IP per Identity. Bring your own provider;
  Relay sells nothing.
  Built, except the exit IP: finding it means asking a service outside, and
  none has been chosen. The person names the time zone and languages.
- **Fingerprint without a fork.** The industry split: hosted vendors fork
  Chromium in C++; self-hosted tools win by being a real headed Chrome on real
  hardware with a home IP and a small CDP footprint. A fork means rebasing
  every Chrome release and multi-hour builds; we don't (D9). Instead:
  - keep never calling `Runtime.enable` (true today) and add a test that
    fails if any code path does;
  - run Relay's page scripts in an isolated world
    (`Page.createIsolatedWorld`), not the page's main world;
  - in headed mode, size the real window instead of
    `Emulation.setDeviceMetricsOverride`, so screen and viewport agree;
  - headed Chrome is the default on desktop hosts; headless shell stays for
    servers and tests (today `cdp.ts:43-112` can still pick the shell on a
    desktop);
  - verify `isTrusted` on dispatched input in our build;
  - a nightly detection suite (public bot-detection pages plus our own
    fixtures) records a score per release, so regressions show.
  Chrome 136+ refuses remote debugging on the default profile, so Identities
  stay separate profiles and logins arrive by sign-in or sync (R5).
  When someone needs fork-grade stealth, attach a cloud browser (R6).
- **Signed agent (optional).** An Identity can sign its requests with Web Bot
  Auth (HTTP message signatures, Cloudflare signed agents) to be let in as a
  declared agent instead of hiding. Off by default; needs the operator's own
  registration with Cloudflare.
- **CAPTCHA (D8): our own, no external services.** In order, steps 1-3 on
  by default:
  1. **Avoid.** Proxy and fingerprint hygiene above, or a signed agent.
     Most checks never show a puzzle to a browser that looks real.
  2. **Click.** Relay detects checkbox challenges (Turnstile, reCAPTCHA v2,
     hCaptcha) and clicks them with real input inside the challenge frame.
  3. **Agent tries.** For a puzzle, `get_status` reports the challenge
     and Relay returns a screenshot cropped to it; the agent's own model
     picks tiles or drags with ordinary input. Two attempts, then step 4,
     so a looping agent cannot lock the account out. No keys, no third
     party; the cost is the agent's own tokens.
  4. **The person** takes over in the viewer (shipped: Take over, Return
     control, `hand_off`), through the one inbox when latch is
     present.
  Built differently: the agent clicks the checkbox itself, told
  to by `inspect`, so the click is admitted, judged and logged like any other;
  and it gets the puzzle's place in the ordinary screenshot rather than a
  cropped one, so `click_point` needs no other coordinates. `inspect` reports
  it, not `get_status`. An agent gets 2 clicks on a checkbox and 24 in a
  puzzle, which is about two rounds. Tests use local pages only, as the
  providers' test keys load their real scripts from the internet.
  `strict` skips steps 2 and 3. Tests use the challenge providers'
  published test site keys and local fixtures. On cloud backends the provider's built-in
  solving is off unless the person turns it on for that backend (Browserbase
  solves by default). We promise no solve rate. For comparison, OpenAI's
  Operator hands CAPTCHAs to the person.

### R10. Passkeys (lanes I1, I2; forwarding spike X; D6)

The person picks where each passkey lives (SEAM "Passkeys and WebAuthn").
- **A and B stay the defaults.** A, Chrome on the authenticator's machine
  (`duplex --passkeys`), stops when the Mac sleeps. B, the site's own
  approval link, needs each site's cooperation.
- **Password manager in the profile.** The person installs Bitwarden or
  1Password in that Identity's profile, unlocks it and scopes it to one
  vault. The vault answers WebAuthn itself, so no key is exported. Docs
  cover unlock and user verification, and `doctor` shows which Identities
  have one.
- **Agent passkey (experimental, opt-in; built by I2,
  [how to use it](HANDOFF.md#an-agents-own-passkey)).** Lane I1's gate
  passed for one mechanism ([result](spikes/agent-passkey.md)): Relay holds a
  separate passkey per Identity and site and signs outside Chrome, and a
  Relay extension passes requests to it through `webAuthenticationProxy`.
  CDP's virtual authenticator failed the gate and is not used. The person
  adds the passkey to their account once during live sign-in. The private key
  is stored encrypted with that Identity's secrets, never enters a browser,
  and signs only for an approved ceremony, bound to request, challenge, RP
  ID, origin, account, agent, epoch and expiry (one inbox, C4). The approval
  is durably consumed and the signature counter persisted before signing.
  Receipts hold an opaque credential reference, RP ID, approval ID and
  outcome. Never used with a third-party browser. Limits: full Chrome only,
  and sites that require hardware attestation refuse it.
- **Export** (Bitwarden JSON or CLI, FIDO CXF) hands over the private key:
  a one-off migration a person runs, never routine signing.
- **Forward to your own Chrome (separate spike).** `webAuthenticationProxy`
  in the agent's Chrome hands each request to the viewer. The viewer, on a
  dedicated HTTPS origin listed in the Chrome policy
  `WebAuthenticationRemoteDesktopAllowedOrigins` (a machine policy on a
  personal Mac counts only from Chrome 161, behind a kill switch that is on
  by default, `WebAuthnRemoteDesktopAllowedOriginsMachinePolicy`; earlier
  versions need an enterprise-affiliated profile; lane X result in #41),
  calls WebAuthn with
  `remoteDesktopClientOverride` and returns the result. Requests are
  authenticated end to end, cancellable, and confirmed by the person, who
  sees the requesting origin and agent. The W3C explainer says this
  override gives up phishing resistance, so it has its own switch. Chrome
  only. The spike (lane X) runs in a disposable Linux Chrome with the policy
  file and a software authenticator, and writes up its result; a negative
  result is a valid finish. Setting the policy on Owen's Mac is a live
  check.

## Order and lanes

`latch/docs/LANES.md` is the only order and file-ownership list. Relay's
lanes: B1, B2, C, G, H1, H2, I1, I2, J, X, D2 and F1; S1 and S2 add the
contract pin and shared suite here. Each lane's brief is its row there plus
the sections above.

## Not doing

- A Chromium fork for daily browsing.
- Copying whole profile directories.
- Claiming guaranteed purchase approval for sites without an adapter.
- Forwarding WebAuthn outside Chrome's remote-desktop policy path (R10).
- A Chromium fork for stealth (D9); attach a cloud browser instead.
- External CAPTCHA-solving services such as CapSolver or 2Captcha (D8).
- Running a browser fleet; Relay attaches to one.
