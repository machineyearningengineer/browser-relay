# Browser Relay and Executor Browse

Both let an agent use a signed-in browser. Executor Browse ships its own Chromium fork, an extension and a CLI, and syncs browser storage between your devices. Browser Relay runs a dedicated Chrome profile on a host you choose and lets a person watch, take over and hand back the same tab. This table describes what Relay ships today; the Executor column comes from its public description, so check its site for current details.

| | Executor Browse | Browser Relay today |
|---|---|---|
| Browser | Its own Chromium fork, also a daily browser | Your Chrome or Chromium, in a separate profile per Identity. Not a daily browser |
| Install | Desktop app | From a checkout; install script and Homebrew from the first release. `browser-relay up` runs it as a user service |
| Sync logins between devices | Yes, end-to-end encrypted | From your Chrome to the host, for the sites you choose, end-to-end encrypted ([login sync](LOGIN-SYNC.md)). No site recipes ship yet |
| Identities | Yes, each with its own key | Named sessions, each with its own profile and service. No key per Identity yet |
| Pairing a device | One-time code, 15 minutes | One-use QR or link, 15 minutes. Several devices; any device or the host can revoke any other |
| Watching agents | Read-only snapshots | Live view; one tap takes control and the agent waits until you hand back |
| Live sign-in | Delivered to an awake device | You open the viewer and sign in yourself; nothing is delivered for you |
| Passkeys | Chromium WebAuthn patches | No fork: a passkey on your device approves through the site's own flow, or the host's browser uses its own |
| Agent access | All current and future Identities | Each MCP entry names one Identity; `up` adds only the one it starts |
| Approval per action | None | Off until you switch it on for a session (`browser-relay policy on`). Then a new site or a form asks you in the viewer, and paying, sending or deleting is yours to do |
| Hosted service | Yes | None. Relay runs on your machines only |

Choose Executor Browse for one browser whose logins follow you between devices. Choose Browser Relay to keep an agent's browser on a host you control, separate from your daily browser, with a person able to step in at any point.
