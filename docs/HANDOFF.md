# Watch, approve and return

Open the viewer and click the page once to take control. The viewer consumes that click, even over a submit button. Moving the pointer leaves the agent in control. **Take control** also works when an agent has paused for help. Wait for any action already in progress to finish.

Click or scroll directly on the page. Select the hostname to go back, enter an address or switch tabs. Use the keyboard icon to insert text on a phone. The key icon opens sign-in options. **Hand back** permits the agent to inspect the current page. Losing a connection while in control pauses the session. Reload, reclaim and check the result. The browser host must stay online.

## Choose when to return control

Use the arrow on the right of **Take control** or **Hand back**. The text on the left shows who currently has control. Each viewer starts in **Assisted** when opened or reloaded.

- **Manual** requires the toolbar for takeover. There is no idle reminder.
- **Assisted** lets you click to take control. After 30 seconds without input in the focused viewer, choose **Keep control** or **Hand back now**. Ignoring the reminder leaves you in control.
- **Automatic** adds a 10-second countdown after the same idle period. It requires both an explicit viewer choice and host permission. Scroll to reset the timer. **Keep control**, typing into the page, clicking through to the page or requesting sign-in requires explicit handback for that takeover. A paused session always needs explicit handback.

Only enable automatic return for a dedicated public reading session. Set `BROWSER_RELAY_AUTO_URL=https://example.org/public-guide` on the Playwright **serve** process for one exact trusted static URL. Never approve personal, authenticated or sensitive content. The driver checks the URL, single tab and frame, and absence of common interactive elements and scripts before the countdown and again before returning control. This check cannot determine whether arbitrary text is confidential. Other drivers default to manual return. Losing focus cancels the countdown. After any handback the agent must inspect again.

![Control preferences](modes.png)

## Pair a phone

A loopback viewer is the default. For a second device, the host operator needs a **dedicated private HTTPS origin** with a trusted certificate and a WebSocket-capable reverse proxy. Preserve Host and Origin, forward the root path to 127.0.0.1:4177, and disable body and WebSocket logging. Keep this origin separate from sites the agent visits. Only enable the route for trusted users.

```sh
browser-relay view --session demo --pair-origin https://viewer.example.internal --port 4177
```

Use the exact origin with no trailing slash. A private VPN HTTPS proxy such as [Tailscale Serve](https://tailscale.com/kb/1312/serve) can provide this route. Network setup is separate. The relay binds loopback only.

In the desktop viewer, click the phone icon (**Pair device**) and scan the private QR within 60 seconds. The fragment carries a single-use invite. The paired browser keeps a session key in session storage. Re-pairing revokes the old device. **Revoke access** or stop the viewer to disconnect it. Do not share a screenshot of a QR. Only one paired device is supported per viewer process. A second device must take control before it can act.

## Passkeys

For sites without a device link, start the session on the machine with your passkey provider. Install Google Chrome there. Run the following on that machine with the SSH destination set to the agent host.

```sh
browser-relay duplex --passkeys --session login --ssh user@host
```

This opens a dedicated, sandboxed Chrome profile and the viewer. The terminal prints the agent commands for the temporary reverse route. Keep it open. For a local agent, use `browser-relay serve --passkeys --session login` and open the viewer separately.

1. Have the agent stop before authentication. In Luau, `browser("handoff")` waits up to two minutes.
2. Take control in the viewer. Use the actual Chrome window to check the site and approve with your device provider. OS dialogs can be invisible in the stream.
3. Close sensitive tabs, then choose **Hand back** in the viewer. The waiting script inspects again. If the controller disconnected or the script timed out, review the session manually.

Use a fresh session name. The site's cookies persist in that session's `native-profile` on the local machine. No existing remote tab is migrated. Chrome can offer system providers enabled on this device. Extensions installed in a personal profile do not carry over. Automatic handback and driver overrides are disabled in this mode. Never approve a request you did not initiate.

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

[The authentication module](../auth/approval.js) validates the invitation. The optional [site helper](../auth/site.js) runs on a participating site with `@simplewebauthn/server` v14. Create one pending sign-in per fresh challenge using a server-held session identifier, a registered credential for the intended account, a trusted origin and its exact hostname as the RP ID. Show the account and requesting device before approval. Verify on a same-origin POST. Only the original session can consume a successful result once. Cancel the transaction when the site abandons the request. The reference helper is single-process and in-memory. A distributed site needs atomic shared storage, credential counter persistence, request limits and its own session management.

Serve [device.js](../auth/device.js) from the site's own origin. On the confirmation button click, call `await approveSignIn(options, signal)` with the site's fresh WebAuthn request options in JSON form. Set `rpId` to the exact hostname and `userVerification` to `required`. The browser must support WebAuthn JSON conversion. The helper posts the assertion to the current approval URL. Check the request origin and JSON content type, then return 204 only after verification. On cancellation, expiry or an uncertain result, check the original session before starting a fresh request.

[Remote FIDO](https://github.com/Percivio-Ltd/remote-fido/blob/main/docs/ARCHITECTURE-0.5.md) informs the explicit choice of approver and cancellation tests. [CrabAuth](https://github.com/madhavajay/crabauth) demonstrates fresh verification per request. The [W3C remote desktop explainer](https://github.com/w3c/webauthn/blob/main/explainers/remote-desktop-support.md) describes the risk of origin overrides. Keep verification on the participating site's real origin.

This is an approval handoff. It does not redirect arbitrary WebAuthn calls, export keys, impersonate another origin or require a browser policy override. The [test](../approval.test.js) uses a loopback-only fixture and virtual authenticator. No third-party site integration is implied. See [WebAuthn](https://www.w3.org/TR/webauthn-3/), [Chrome's remote desktop API](https://developer.chrome.com/docs/extensions/reference/api/webAuthenticationProxy) and [Bitwarden's provider architecture](https://contributing.bitwarden.com/architecture/deep-dives/passkeys/implementations/provider/browser-extension/).
