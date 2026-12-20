# Browser Relay plan (draft)

Status: draft v5, 2026-12-20. v4 added reach (R9) and passkeys (R10) from
Owen's decisions D6-D9 in SEAM.md; v5 folds in Astra's xhigh review of v4. Shared interface
with latch: `latch/docs/SEAM.md`. Latch's own plan: `latch/docs/PLAN.md`.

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

## Where it stands (verified on `origin/main` 28b43d5)

- One Rust actor per session; TypeScript CDP driver; epoch and action-ticket
  protocol; never replays; unknown outcomes reported after disconnect.
- Viewer: tap to take control, control bar, keyboard passthrough, handback
  grants inspect only.
- Approval and passkey handoff (`auth/`), `duplex --passkeys`, pinned-TLS
  `share --direct/--listen`, `--ssh`, Luau `browser_run`, MCP, SDK.
- Install: `npm run install-local` from a checkout (#17). It needs Node
  22.13+, Rust and a C++ compiler, keeps versioned installs with `previous`
  for rollback, and a supervised `serve` switches to a new version once idle
  (#29). No prebuilt release yet.
- An Identity today is the session directory's name (`src/main.rs:192-195`);
  it has no key of its own yet.
- The phone viewer needs a private HTTPS origin behind a reverse proxy, and
  supports one paired device per viewer (`docs/HANDOFF.md`, "Pair a phone").
- Policy is enforced at the input layer only (`pipe.ts:142-169`).
- #20: naming and pinning a duplex browser shipped (#25); Job Harness pins
  `mac-chrome` and a pin to a sleeping host fails closed. Still open: the real
  host pin and a real run through the agent host's own `servers.json`.
- Open: #33 generated passwords the agent never sees; #15 approval test
  flake.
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

### R1. Install and first run (lane B, start now)

- Release workflow copied from latch's `release.yml`: one tarball per
  platform that **bundles the Node runtime**, so users need no Node, Rust or
  C++. A Homebrew tap, an install script and a "paste this into your agent"
  line. No Apple Developer account (D3): install through brew or the script.
- Upgrade and rollback reuse the existing versioned layout and `previous`.
- `browser-relay up`: starts the supervised host service, creates a default
  session (no `--session demo` on every command), shows a pairing QR, and
  writes the agent's MCP config. Running it twice changes nothing.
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
- Fresh-VM test of Relay alone: paste one line, pair a phone, sign in once,
  approve the first risky step.

### R2. Login flow on the host (lane B, start now; highest leverage)

- Each Identity: its own host-local profile and isolated browser process,
  under its own OS user where possible.
- A person signs in once through the viewer or `duplex --passkeys`. The agent
  gets scoped access. Revocation is tested end to end.
- Close #20: Owen chooses the real host pin; a desk run applies through
  `mac-chrome` with no manual commands. Test that an offline pinned host
  fails closed.
- No copying from the everyday browser yet. This proves custody first.

### R3. Generated passwords (#33, lane G)

Generate in the driver, fill the password and its confirm field, store in the
OS secret store (Keychain or libsecret), and refill later on sign-in. The
agent gets an opaque receipt, never the value. Tests assert the value is
absent from context, tool arguments, logs, argv, screenshots and
accessibility snapshots.

### R4. Built-in policy (lane G) and seam client (lane D, after SEAM.md)

- Per-agent grants (SEAM C0): `browser-relay grant <agent>` with its own
  key, expiry and revoke; a key per Identity.
- Three policy levels, the same as latch (SEAM C3, D7): `strict`, `default`
  and `trusted`, a scoped, expiring relaxation a person approves. `trusted`
  can turn off, per Identity: gates, http(s)-only navigation, inspect-only
  handback and the 120-second per-handoff limit (made configurable).
  Password powers are separate switches: typing into password fields (on
  today, `cdp.ts:529`), copying out of them (blocked today, `cdp.ts:648`) and
  revealing a password Relay stores for the Identity. Revealing puts the
  password in the agent's transcript for good; the approval says so. Never
  off: authentication and revoke, no replay of a lost reply, one driver per
  epoch with fresh inspection after handback (`src/main.rs`), receipts. Only
  a person raises the level, in the viewer or inbox.
- Built-in consequence policy enforced in the host for every operation,
  including each step of `browser_run`, forms, keys, uploads and redirects,
  plus page-initiated navigations and requests through CDP's Fetch domain.
  Uncertain steps are `unknown` and become human steps. Same defaults as
  latch PLAN L4, so behaviour does not change when latch is added.
- Seam client (lane D): custody provider interface; proof of possession on
  the agent socket; action descriptors before dispatch; revalidate
  single-use gate approvals; one inbox; obey latch revoke; send `done`,
  `refused` and `unknown` receipts.
- Pass `ACP_SESSION_TAG` and Job Harness metadata into receipts (SEAM C7).
- The same relay test suite runs with the built-in provider and with latch.

### R5. Login sync (lane F, after R2, Quint P5 and SEAM v1)

- Chrome extension from the Chrome Web Store (D5): per-site opt-in ("Sync
  this login"), narrow host permissions, partitioned cookies handled
  explicitly.
- Cookies for the selected origins by default; other storage only through a
  checked-in site recipe; unknown storage rejected; import bound to the
  origins it came from (SEAM C2).
- Encrypt each jar to the relay host's key for that Identity; stored
  encrypted on the host; atomic replace with rollback, tested after a
  logout; no whole profiles.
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

### R6. Remote route and browser backends (lane H)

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
  screencasting, and `cdp.ts` discovers every page. Split the transport
  (pipe or WebSocket) from the browser lifecycle; use a dedicated browser
  context and attach only to its targets. At attach Relay asks the backend
  what it supports and turns off, one by one, what it cannot do: viewer,
  takeover, proxy settings, file transfer, passkeys, jar loading, standby.
  Relay refuses a backend that cannot enforce policy or give the driver
  exclusive input. A reconnect rotates the epoch and never resends a
  mutation. Loading a synced login jar into a third party's browser is a
  separate grant (SEAM C2, D1), off by default. Agent passkeys never go to a
  third-party browser. Relay runs one session per browser; fleets of
  thousands are the provider's job.
- **Standby.** After an idle period (default 10 minutes) Relay stops that
  Identity's Chrome, keeps the profile and records open tabs. The next agent
  call or viewer connection starts it again and restores the tabs, except
  sensitive URLs and pages reached by a POST; unsaved form state is lost and
  the receipt says so. Cloud backends use the provider's standby, whose
  limits vary (Kernel's depends on the connection). With login sync (R5) an
  always-on host or VM keeps the logins, so the Mac can sleep (the #20
  problem).

### R7. Assurance

- Quint P4 (lane C) models the actor as it is today: takeover changes
  ownership at once but waits for admitted actions before human input;
  handback grants inspect only; `done`, `refused` and `unknown` receipts;
  never replay; explicit fairness or timeout for "eventually handback".
  State the bounds. Map each model action to one protocol-test driver call
  with Quint Connect.
- #15: find the root cause, then require 20 consecutive CI passes.
- Fuzz the agent-socket JSON parsing in the Rust core; property tests on the
  actor state machine.

### R8. Docs

- README keeps "How it works" to three steps; AGENT-SETUP drops `--session`
  boilerplate once a default exists.
- An honest comparison with Executor Browse, like latch's comparison table.
- Remove "hosted route" wording or mark it clearly as not built.

### R9. Reach: proxies, fingerprint, CAPTCHA (lane H; D6, D8, D9)

- **Proxy per Identity.** Each Identity runs its own Chrome process (R2), so
  it gets `--proxy-server`; several contexts in one browser use
  `Target.createBrowserContext` with `proxyServer`. Proxy credentials come
  from the secret store and are answered through `Fetch.authRequired` only
  when the challenge comes from the proxy, never a site's own challenge, and
  never put in argv. Timezone, locale and `Accept-Language` follow the exit
  country. `doctor` shows the exit IP per Identity. Bring your own provider;
  Relay sells nothing.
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
    servers and tests;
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
  3. **Agent tries.** For a puzzle, `browser_status` reports the challenge
     and Relay returns a screenshot cropped to it; the agent's own model
     picks tiles or drags with ordinary input. Two attempts, then step 4,
     so a looping agent cannot lock the account out. No keys, no third
     party; the cost is the agent's own tokens.
  4. **The person** takes over in the viewer (shipped: Take over, Return
     control, `browser_handoff`), through the one inbox when latch is
     present.
  `strict` skips steps 2 and 3. On cloud backends the provider's built-in
  solving is off unless the person turns it on for that backend (Browserbase
  solves by default). We promise no solve rate. For comparison, OpenAI's
  Operator hands CAPTCHAs to the person.

### R10. Passkeys (lane I, forwarding spike now; D6)

The person picks where each passkey lives (SEAM "Passkeys and WebAuthn").
- **A and B stay the defaults.** A, Chrome on the authenticator's machine
  (`duplex --passkeys`), stops when the Mac sleeps. B, the site's own
  approval link, needs each site's cooperation.
- **Password manager in the profile.** The person installs Bitwarden or
  1Password in that Identity's profile, unlocks it and scopes it to one
  vault. The vault answers WebAuthn itself, so no key is exported. Docs
  cover unlock and user verification, and `doctor` shows which Identities
  have one.
- **Agent passkey (experimental, opt-in).** Relay creates a separate passkey
  per Identity and site with CDP's virtual authenticator (CTAP2, `internal`
  or cross-platform transport, user verification on), and the person adds
  it to their account once during live sign-in. The private key is stored
  encrypted with that Identity's secrets and loaded only for an approved
  ceremony, bound to challenge, RP ID, origin, account, agent, epoch and
  expiry (one inbox, C4). Ceremonies are serialized, the signature counter
  is persisted, and the authenticator is removed afterwards. Receipts hold
  an opaque credential reference, RP ID, approval ID and outcome, never the
  `credentialAsserted` event, which carries the private key; raw CDP
  traffic is excluded from diagnostics and recordings. Never loaded into a
  third-party browser. Limit: sites that require hardware attestation refuse
  it. It becomes a default only after tests show one approval allows exactly
  one assertion, including concurrent requests, cancellation, a crash
  mid-ceremony and revoke.
- **Export** (Bitwarden JSON or CLI, FIDO CXF) hands over the private key:
  a one-off migration a person runs, never routine signing.
- **Forward to your own Chrome (separate spike).** `webAuthenticationProxy`
  in the agent's Chrome hands each request to the viewer. The viewer, on a
  dedicated HTTPS origin listed in the Chrome policy
  `WebAuthenticationRemoteDesktopAllowedOrigins` (Chrome 136+ on Windows,
  macOS, Linux, ChromeOS and Android; ignored under a managed account that
  is not affiliated; a machine policy on a personal Mac), calls WebAuthn with
  `remoteDesktopClientOverride` and returns the result. Requests are
  authenticated end to end, cancellable, and confirmed by the person, who
  sees the requesting origin and agent. The W3C explainer says this
  override gives up phishing resistance, so it has its own switch. Chrome
  only.

## Order

1. Now, in parallel: R1 and R2 (lane B), Quint P4 (lane C), latch OIDC
   (lane A).
2. R3 and the built-in half of R4.
3. Seam client (R4) once SEAM.md v1 has schemas and fixtures.
4. R6 and R9 (proxy and fingerprint hygiene first, then CAPTCHA steps 2
   and 3).
5. R10: password manager in the profile first; agent passkey (opt-in)
   after C0 and C4; the forwarding spike any time.
6. R5 last, after P5.

## Lane briefs (for parallel threads)

**Lane B.** Repository: browser-relay, worktree from `origin/main`. Read
DESIGN.md, PROTOCOL.md, INSTALL.md, SECURITY.md, this file and SEAM.md. Own
R1 and R2: release workflow with bundled Node, brew tap, install script,
`up`, `doctor`, default session, host-local Identity profiles, relay's own
QR pairing for several devices with revoke and recovery, offline-pin failure
test, Relay-alone fresh-VM test. Defer the shared SPAKE2+ mechanism and
anything else in SEAM.md. Start only after these plans are merged to
`main`. Coordinate with lane C before changing actor behaviour.

**Lane C.** Repository: browser-relay, worktree from `origin/main`. Read
PROTOCOL.md, HANDOFF.md, `src/main.rs` (actor, about lines 366-398 and 510)
and this file. Own the Quint P4 spec and its test adapter only. Model current
behaviour; report any mismatch as an issue rather than changing production
code. Hand lane B any change the model shows is needed.

**Lanes G, H and I** start after lane B merges. G owns R3 and the
built-in half of R4 (policy levels, password switches, Fetch coverage). H
owns R6 and R9 and first splits `pipe.ts` into transport and browser
lifecycle; G waits for that split before changing `cdp.ts`. I owns R10:
password manager in the profile first, the agent passkey after C0 and C4.
The forwarding spike is a short separate thread that can start now: a
throwaway prototype and a written result, no production code.

## Not doing

- A Chromium fork for daily browsing.
- Copying whole profile directories.
- Claiming guaranteed purchase approval for sites without an adapter.
- Forwarding WebAuthn outside Chrome's remote-desktop policy path (R10).
- A Chromium fork for stealth (D9); attach a cloud browser instead.
- External CAPTCHA-solving services such as CapSolver or 2Captcha (D8).
- Running a browser fleet; Relay attaches to one.
