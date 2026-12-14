# Watch, approve and return

Open the viewer on the device you want to use. Click **Take control**. Wait for any action already in progress to finish. Click or scroll directly on the page. Select the hostname to go back, enter an address or switch tabs. Use the keyboard icon to insert text on a phone. The key icon opens sign-in options. **Hand back** permits the agent to inspect the current page. Losing a connection while in control pauses the session. Reload, reclaim and check the result. The browser host must stay online.

## Pair a phone

A loopback viewer is the default. For a second device, the host operator needs a **dedicated private HTTPS origin** with a trusted certificate and a WebSocket-capable reverse proxy. Preserve Host and Origin, forward the root path to 127.0.0.1:4177, and disable body and WebSocket logging. Keep this origin separate from sites the agent visits. Only enable the route for trusted users.

```sh
browser-relay view --session demo --pair-origin https://viewer.example.internal --port 4177
```

Use the exact origin with no trailing slash. A private VPN HTTPS proxy such as [Tailscale Serve](https://tailscale.com/kb/1312/serve) can provide this route. Network setup is separate. The relay binds loopback only.

In the desktop viewer, click the phone icon (**Pair device**) and scan the private QR within 60 seconds. The fragment carries a single-use invite. The paired browser keeps a session key in session storage. Re-pairing revokes the old device. **Revoke access** or stop the viewer to disconnect it. Do not share a screenshot of a QR. Only one paired device is supported per viewer process. A second device must take control before it can act.

## Passkeys

The computer running the actual site owns the native WebAuthn prompt. A page stream cannot show every OS dialog. Start a headed browser on a device where the intended credential provider is available, then connect the remote agent via duplex. Use the native window only while you hold control. An extension in a different browser profile will not automatically appear. Neither a personal profile nor an unlocked vault is imported.

If a site offers its own QR or device-code flow, follow its instructions. Standard [FIDO cross-device authentication](https://fidoalliance.org/passkeys-2/) can require physical proximity to the browser host.

### Optional site integration

A participating site can publish its own short-lived approval URL in the top-level document.

```html
<link rel="browser-relay-approval" href="/devices/approve/OPAQUE_SINGLE_USE_ID">
```

This link relation is specific to Browser Relay. The controlling viewer clicks the key icon (**Sign in on this device**), checks the displayed HTTPS origin and opens the link. Only a same-origin HTTPS link is accepted in production. The callback opens in a separate local tab without an opener or referrer. It follows the controlling viewer, so there is no per-device callback address to register in the relay.

The relying party must bind its nonce to the original pending browser session and intended account and operation, show those details for confirmation, expire and consume it atomically, and verify the challenge, origin, RP ID and user verification on its server. A GET must never approve anything. The original site can poll its own server or use an event stream. Do not put session cookies or reusable credentials in the URL. The viewer hides the link after one minute. Expiration and revocation are the site's responsibility.

This is an approval handoff. It does not redirect arbitrary WebAuthn calls, export keys, impersonate another origin or require a browser policy override. The [test](../approval.test.js) uses a loopback-only fixture and virtual authenticator. No third-party site integration is implied. See [WebAuthn](https://www.w3.org/TR/webauthn-3/), [Chrome's remote desktop API](https://developer.chrome.com/docs/extensions/reference/api/webAuthenticationProxy) and [Bitwarden's provider architecture](https://contributing.bitwarden.com/architecture/deep-dives/passkeys/implementations/provider/browser-extension/).
