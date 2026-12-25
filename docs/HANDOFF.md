# Watch, approve and return

Open the viewer and tap or click the page once to take control, whether the agent is working or has paused for help. The viewer consumes that tap, and a quick second tap, even over a submit button. Moving the pointer leaves the agent in control. While the agent works or waits for you, the viewer shows its page. After a person's connection drops, other viewers see no page until one of them takes control. Wait for any action already in progress to finish.

Click or scroll directly on the page. Select the hostname to go back, enter an address or switch tabs. Use the keyboard icon to insert text on a phone. Keys and shortcuts, Tab included, go to the page as real key presses. Select all, undo and cut work, and copy puts the text on your clipboard. Cmd and Ctrl are swapped when the viewer and the browser run on different systems. Press Escape twice to reach **Return control**. The key icon opens sign-in options. **Return control** permits the agent to inspect the current page. Losing a connection while in control pauses the session. Reload, reclaim and check the result. The browser host must stay online.

## Choose when to return control

Use the arrow on the right of **Take over** or **Return control**, in the bar under the page. The text on the left shows who has control; a blue frame means you do. Each viewer starts in **Assisted** when opened or reloaded.

- **Manual** requires the toolbar for takeover. There is no idle reminder.
- **Assisted** lets you click to take control. After 30 seconds without input in the focused viewer, choose **Keep control** or **Hand back now**. Ignoring the reminder leaves you in control.
- **Automatic** adds a 10-second countdown after the same idle period. It requires both an explicit viewer choice and host permission. Scroll to reset the timer. **Keep control**, typing into the page, clicking through to the page or requesting sign-in requires explicit handback for that takeover. A paused session always needs explicit handback.

Only enable automatic return for a dedicated public reading session. Set `BROWSER_RELAY_AUTO_URL=https://example.org/public-guide` on the default **serve** process for one exact trusted static URL. Never approve personal, authenticated or sensitive content. The driver checks the URL, single tab and frame, and absence of common interactive elements and scripts before the countdown and again before returning control. This check cannot determine whether arbitrary text is confidential. Other drivers default to manual return. Losing focus cancels the countdown. After any handback the agent must inspect again.

![Control preferences](modes.png)

## Direct HTTPS

Use this on a private LAN or VPN with one reachable IPv4 address. Pick one session and one role per certificate pair. In this example the human device listens on `192.168.1.20`. On **each** machine, generate its own 90-day identity with OpenSSL 3 or newer.

```sh
browser-relay identity --listen 192.168.1.20 --peer demo-view
```

Exchange only the two public `cert.pem` files over a verified channel. Save the other machine's certificate as `demo-view/peer.pem` on each side. Keep each private key where it was created. This does not change OS trust. Start the browser on the browser host, then use the following commands in separate terminals.

```sh
# Browser host
browser-relay share --session demo --role viewer --direct 192.168.1.20 --port 45172 --peer demo-view

# Human device
browser-relay view --session demo --listen 192.168.1.20 --port 45172 --peer demo-view
```

If the browser host is reachable instead, use its IP during identity generation, put `--listen` on share and `--direct` on the device. Each side requires the other's exact leaf certificate. The TLS 1.3 connection carries the existing WebSocket protocol through HTTPS CONNECT. The viewer page still opens on device loopback. No SSH tunnel, public listener, hosted service or browser debugging port is needed. The listener accepts at most 16 connections. A reverse route keeps an idle request ready for the next connection. A lost controller stays paused through reconnect.

Stop share to revoke live access. Rotate by creating a new pair in fresh directories and restarting both commands. An orchestration process can use `share --exit-on-close` and close stdin to tear down the route. For agent access, create a separate pair and port, share with `--role agent --agent NAME` for each agent the other end runs as (its `BROWSER_RELAY_AGENT`), and use `status`, `mcp` or `luau` there. Only those agents can get a lease through the route. Direct Luau runs on the invoking host. Run it on the browser host to avoid round trips.

## Dedicated approval client

A participating site supplies a short-lived [device link](#optional-site-integration). For an approval-only connection, repeat the pairing above with a fresh directory named `demo-approval`. The agent inspects the page and waits with Luau `browser("handoff")`, MCP `hand_off` with `wait: true`, or SDK `handoff(snapshot, { wait: true })`.

```sh
# Browser host
browser-relay share --session demo --role approval --direct 192.168.1.20 --port 45173 --peer demo-approval

# Approving device, using the exact site origin you expect
browser-relay approve --session demo --listen 192.168.1.20 --port 45173 --peer demo-approval --site https://login.example.org
```

Check the origin, type `open` within a minute and confirm the account and action on the site's page. The default browser handles this one link. The original browser stays on its host. Type `hand back` only after checking the result. The terminal expires after two minutes. Cancellation or loss of the waiting agent leaves the session paused. Reclaim it in a viewer to review. Always inspect again before acting.

An application can call [approvalClient](../auth/client.ts) with the private approval socket path, expected HTTPS origin and an optional abort signal. After human confirmation, call `open(handler)` once to give a trusted local handler the site's URL. The client checks that the invitation is still present and unchanged before opening it. Call `handBack()` only on explicit permission and `close()` in a finally block. This role cannot receive frames, inspect, navigate or send input. The site verifies the passkey on its own origin. A site without this integration needs its own device flow or a browser running where its authenticator is available.

## Pair a phone

A phone needs a **dedicated private HTTPS origin** that forwards to the viewer on the host. With [Tailscale](https://tailscale.com/kb/1312/serve) installed and HTTPS certificates enabled for the tailnet, `browser-relay up` sets this up: it publishes the viewer at `https://<host>.<tailnet>.ts.net` with Tailscale Serve, and the service runs the viewer on a loopback port. It never replaces something else published there. `browser-relay down` turns Serve off only if `up` published it at this host's current name and Serve still holds nothing else. It forgets that address once the route is gone; while the route stays, run `down` again to retry. If Serve cannot be read or set up, `up` publishes nothing and forgets any old Tailscale address. The address is up only while the viewer runs: the service takes it down when it stops, and puts it back once the viewer listens again. After any other end of the service, its next start or `browser-relay down` sets the address right. The service changes only the route `up` made. If you add routes of your own at that address, it leaves them all as they are, so keep it for the viewer alone. `up` and `doctor` print the phone address. If the viewer cannot start, the browser runs without it, and `status` and `doctor` say so. If the viewer changes while the service runs, run `down`, then `up`, which closes open tabs.

Without Tailscale, use any WebSocket-capable HTTPS reverse proxy with a trusted certificate. Keep this origin separate from sites the agent visits, and only enable it for trusted users. Run `BROWSER_RELAY_PAIR_ORIGIN=https://viewer.example.internal browser-relay up` with the exact origin, no trailing slash. It prints the loopback port: forward the root path there, preserve Host and Origin, and disable body and WebSocket logging. Later runs of `up` and `down` keep this origin. If `up` says the viewer has a new port, change the proxy, then run `up` again before you pair a device. The proxy is yours: Relay cannot turn it off, so turn it off yourself when you stop using the viewer. For a session you run by hand instead of as a service:

```sh
browser-relay view --session demo --pair-origin https://viewer.example.internal --port 4177
```

The relay binds loopback only. If `up` set up this origin before, use the port it printed.

In a viewer that has a phone address, click the phone icon (**Pair device**) and scan the private QR within 60 seconds. A desktop `browser-relay view` has one only with `--pair-origin`. Or run `browser-relay pair` on the host (add `--session NAME` for another Identity): it prints a QR and a link that work once within 15 minutes, until the viewer next starts, using the origin `browser-relay up` set up or `--pair-origin`. The fragment carries a single-use invite. Do not share a screenshot of a QR or the link.

Several devices can be paired at once, each with its own key. A paired browser keeps its key in local storage, so it stays paired across visits. The host keeps only hashes of keys and invites, in `~/.browser-relay/<session>/devices.json`. A second device must take control before it can act.

To revoke a device, for example a lost phone: open the device list from the phone icon on the host viewer or any paired device, and click **Revoke**. Or on the host run `browser-relay devices` and `browser-relay revoke --device ID` (`--device all` revokes every device and pending invite). A revoked device is disconnected within seconds. Then pair a new device the same way.

A yes given on that device for one step stops counting at once. What it approved for later, such as an agent submitting forms on a site, still stands, so replacing a phone does not lock an agent out. The command lists those approvals. If the device was lost, end them with it: `browser-relay revoke --device ID --approvals`. This also works after the device is gone, and `--device all --approvals` ends what every paired device approved. Approvals from before Relay recorded the device are listed as "device not recorded". Only `browser-relay revoke --agent NAME` ends those.

Where latch decides for the session, it keeps what people approve there, and removing a device here does not end that. The command says so. Revoke those under **Standing grants** in latch's inbox.

## Passkeys

For sites without a device link, start the session on the machine with your passkey provider. Install Google Chrome there. Run the following on that machine with the SSH destination set to the agent host.

```sh
browser-relay duplex --passkeys --session login --ssh user@host
```

This opens a dedicated, sandboxed Chrome profile and the viewer. The terminal prints the agent commands for the temporary reverse route. Keep it open. For a local agent, use `browser-relay serve --passkeys --session login` and open the viewer separately.

1. Have the agent stop before authentication. In Luau, `browser("handoff")` waits up to two minutes.
2. Take control in the viewer. Use the actual Chrome window to check the site and approve with your device provider. OS dialogs can be invisible in the stream.
3. Close sensitive tabs, then choose **Return control** in the viewer. The waiting script inspects again. If the controller disconnected or the script timed out, review the session manually.

Use a fresh session name. The site's cookies persist in that session's `native-profile` on the local machine. No existing remote tab is migrated. Chrome can offer system providers enabled on this device. Extensions installed in a personal profile do not carry over. Automatic handback and driver overrides are disabled in this mode. Never approve a request you did not initiate.

### A password manager in the profile

An Identity can also keep its passkeys in Bitwarden or 1Password, installed in its own profile. The extension answers the site itself and no key is exported. Relay profiles start with no extensions, so this is a step you take for each Identity. It needs a Chrome window on the browser host: Relay streams only pages, not the toolbar where the extension is unlocked.

**Limit it to one vault first.** What the extension can open, a page the agent drives may be able to use.

- **1Password:** sign in as an account that can open only that vault. A [guest](https://support.1password.com/guests/) has access to a single vault; on a team plan, [share only that vault](https://support.1password.com/create-share-vaults-teams/) with the account. The extension's **Filter list** only hides vaults, so do not rely on it.
- **Bitwarden:** make a separate account for this Identity and create its passkeys there. Do not add your own account with [account switching](https://bitwarden.com/help/account-switching/).

**Set it up**

1. On the machine with the screen, run `browser-relay serve --passkeys --session work`, using a new session name. Always start this session with `--passkeys`.
2. Take control in the viewer, then use the Chrome window. Install the extension from the Chrome Web Store and sign in with the limited account.
3. Turn off filling on page load. Set it to lock after a short time and when the browser restarts. Do not choose Bitwarden's **Never**, which [stores the encryption key unencrypted](https://bitwarden.com/help/vault-timeout/).
4. Run `browser-relay doctor`. It lists the sessions with Bitwarden or 1Password installed. It reads only the names of installed extensions, so it cannot say whether one is turned on or unlocked.

**Sign in**

1. Have the agent stop before the passkey step, and take control.
2. Unlock the extension from the toolbar. Check the site, then confirm the passkey in the extension's own prompt.
3. **Lock the extension and close any window it opened** before you choose **Return control**. An agent cannot use the extension's own window or frames, but it can use pages the unlocked extension fills or signs for, and any controls the extension adds straight to a page.

**User verification.** Do not treat this as proof that a person approved each sign-in. Bitwarden's developer docs say its extension [does not yet fully support user verification](https://contributing.bitwarden.com/architecture/deep-dives/passkeys/implementations/provider/browser-extension/), and 1Password's [passkey page](https://support.1password.com/save-use-passkeys/) describes only a **Use passkey** button. While the extension is unlocked, assume one click is enough. For Bitwarden, turn on **Master password re-prompt** for the login to be [asked for it before the passkey is used](https://bitwarden.com/help/storing-passkeys/).

These steps come from the vendors' documentation and a test with a synthetic extension. They have not been run with a real vault; [LIVE-CHECKS](LIVE-CHECKS.md) has that check.

### An agent's own passkey

Experimental, and off until you switch it on. The agent gets a passkey of its own for an account you made for it, and you approve each sign-in. Relay keeps the key on the browser host and signs there, outside the browser: a page gets one finished answer for each yes, and there is nothing it could use again.

1. On the browser host, run `browser-relay passkey on --session work` in a terminal, then restart the session. It needs Chromium or Chrome for Testing: Google Chrome does not take the extension Relay uses for this. If Google Chrome is what Relay finds, start a new session with `BROWSER_RELAY_FULL` set to the other browser. On macOS a session that began on the headless shell cannot change either: begin a new one with `browser-relay serve --engine full --session NAME`.
2. Take control in the viewer, sign in to the agent's account and add a passkey in its settings. The viewer asks whether to add it. Say yes, then return control.
3. When the agent signs in, the viewer shows which agent asks, the site and the account. **Allow** signs once. **Refuse**, taking over, a change of page, a revoked agent or 5 minutes without an answer sign nothing. If [latch decides](PROTOCOL.md#leases-from-latch) for the session, it asks you instead.

`browser-relay passkey` lists the passkeys, `passkey remove PASSKEY` deletes one, and `passkey off` stops all of them at once. Remove a passkey from the account too, and keep another way to sign in: the key cannot be exported or recovered.

**Limits**

- It works only with a browser Relay starts itself, not with [one elsewhere](INSTALL.md#another-browser-for-one-identity).
- Use an account that is the agent's own. Whoever controls that account can add and remove passkeys.
- While it is on, sites in that browser cannot use a security key or a passkey from your phone or computer. Do not switch it on for a session where you sign in with your own.
- Relay's viewer knows your device, not you. A site that demands user verification, such as many banks, is refused there. latch can verify you, so it can approve those. A site that demands it when you add the passkey is refused either way, so it cannot have one here.
- A passkey is chosen only if the site says which account it wants or has one passkey here. Relay does not guess. Sign-in by autofill, where the browser offers passkeys in a text field, is not supported.
- Sites that accept only certified hardware refuse it.

### Sites with their own device flow

If a site offers its own QR or device-code flow, follow its instructions. Standard [FIDO cross-device authentication](https://fidoalliance.org/passkeys-2/) can require physical proximity to the browser host.

### Remote passkey support

Some remote desktop clients support [WebAuthn redirection](https://learn.microsoft.com/en-us/azure/virtual-desktop/redirection-configure-webauthn). [Remote FIDO](https://github.com/Percivio-Ltd/remote-fido) is a separate prototype for selecting an enrolled approver. [CrabAuth](https://github.com/madhavajay/crabauth) tests host-managed credentials for macOS virtual machines. Browser Relay does not install either project. Both [Bitwarden](https://bitwarden.com/help/storing-passkeys/) and [1Password](https://support.1password.com/macos-autofill/) offer native macOS providers. Streaming a tab does not invoke them. Compatibility with redirected requests depends on the remote desktop client and provider. See [Bitwarden’s open documentation question](https://github.com/bitwarden/contributing-docs/issues/932).

### Optional site integration

A participating site can publish its own short-lived approval URL in the top-level document.

```html
<link rel="browser-relay-approval" href="/devices/approve/OPAQUE_SINGLE_USE_ID">
```

This link relation is specific to Browser Relay. The controlling viewer clicks the key icon (**Sign in on this device**), checks the displayed HTTPS origin and opens the link. Only a same-origin HTTPS link is accepted in production. The callback opens in a separate local tab without an opener or referrer. It follows the controlling viewer, so there is no per-device callback address to register in the relay.

The relying party must bind its nonce to the original pending browser session and intended account and operation, show those details for confirmation, expire and consume it atomically, and verify the challenge, origin, RP ID and user verification on its server. A GET must never approve anything. The original site can poll its own server or use an event stream. Do not put session cookies or reusable credentials in the URL. Press Escape or select the key again to dismiss the invitation. Dismissing a link cannot cancel a sign-in already opened on the site. The viewer hides the link one minute after the request. Expiration and revocation are the site's responsibility.

[The authentication module](../auth/approval.ts) validates the invitation. The optional [site helper](../auth/site.ts) runs on a participating site with `@simplewebauthn/server` v14. Create one pending sign-in per fresh challenge using a server-held session identifier, a registered credential for the intended account, a trusted origin and its exact hostname as the RP ID. Show the account and requesting device before approval. Verify on a same-origin POST. Only the original session can consume a successful result once. Cancel the transaction when the site abandons the request. The reference helper is single-process and in-memory. Supply an async `saveCounter({id, previous, next})` callback to atomically persist the verified credential counter. Return true only on success, including for authenticators that always report zero. A distributed site also needs shared transaction storage, request limits and its own session management.

Serve [dist/auth/device.js](../auth/device.ts) from the site's own origin. On the confirmation button click, call `await approveSignIn(options, signal)` with the site's fresh WebAuthn request options in JSON form. Set `rpId` to the exact hostname and `userVerification` to `required`. The browser must support WebAuthn JSON conversion. The helper posts the assertion to the current approval URL. Check the request origin and JSON content type, then return 204 only after verification. On cancellation, expiry or an uncertain result, check the original session before starting a fresh request.

[Remote FIDO](https://github.com/Percivio-Ltd/remote-fido/blob/main/docs/ARCHITECTURE-0.5.md) informs the explicit choice of approver and cancellation tests. [CrabAuth](https://github.com/madhavajay/crabauth) demonstrates fresh verification per request. The [W3C remote desktop explainer](https://github.com/w3c/webauthn/blob/main/explainers/remote-desktop-support.md) describes the risk of origin overrides. Keep verification on the participating site's real origin.

This is an approval handoff. It does not redirect arbitrary WebAuthn calls, export keys, impersonate another origin or require a browser policy override. The [test](../approval.test.ts) uses a loopback-only fixture and virtual authenticator. On Linux, run `scripts/test-https.sh` with libnss3-tools installed to test full Chromium with a disposable HTTPS origin and trust store. See [WebAuthn](https://www.w3.org/TR/webauthn-3/), [Chrome's remote desktop API](https://developer.chrome.com/docs/extensions/reference/api/webAuthenticationProxy) and [Bitwarden's provider architecture](https://contributing.bitwarden.com/architecture/deep-dives/passkeys/implementations/provider/browser-extension/).
