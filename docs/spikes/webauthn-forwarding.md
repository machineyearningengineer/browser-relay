# Spike X: forwarding WebAuthn to the person's own Chrome

Status: criteria written before any experiment, 2026-12-20. Lane X in
latch `docs/LANES.md`; mechanism in Relay `docs/PLAN.md` R10.

## Question

Can an agent's Chrome hand a site's WebAuthn request to a viewer page in a
different Chrome, through the `webAuthenticationProxy` extension API, and
can that viewer answer it with `remoteDesktopClientOverride` under the
`WebAuthenticationRemoteDesktopAllowedOrigins` policy, so that the site
gets a credential it accepts?

## Setup under test

- **R**, the relying party: a test page on `https://rp.test:8443`, open in
  the **agent** Chrome.
- **Agent Chrome:** its own profile, an unpacked extension with the
  `webAuthenticationProxy` permission, attached as the proxy.
- **Bridge:** a small HTTPS server that carries requests from the
  extension to the viewer and responses back.
- **V**, the viewer: a page on `https://viewer.test:8443`, open in a
  **separate** Chrome with its own profile, the policy listing V, and a
  CDP virtual authenticator as the only authenticator.
- All in one disposable Linux container; a test CA trusted only in the
  container's NSS database.

## Success criteria

Each is pass or fail and observable.

1. **Policy loads.** The viewer Chrome is version 136 or later, and
   `chrome://policy` lists `WebAuthenticationRemoteDesktopAllowedOrigins`
   with status OK and the value `https://viewer.test:8443`.
2. **Proxy attaches.** The extension loads in the agent Chrome and
   `chrome.webAuthenticationProxy.attach()` succeeds.
3. **Forwarded create.** `navigator.credentials.create()` on R resolves in
   the agent Chrome, the credential exists in the viewer's virtual
   authenticator (CDP `WebAuthn.getCredentials`), and the agent Chrome has
   no authenticator of its own.
4. **Forwarded get.** `navigator.credentials.get()` on R resolves with that
   credential, and the RP's check passes: the signature verifies against the
   public key from step 3, `clientDataJSON.origin` is R and the type is
   `webauthn.get`. The full `clientDataJSON` is recorded, so this doc says
   whether the RP can tell the request was forwarded.
5. **The policy is the gate.** The same viewer flow from an origin not in
   the policy (or with no policy) fails, and R gets a rejection rather than
   a credential.
6. **Cancel and error.** Aborting the request on R (`AbortController`)
   reaches the extension as `onRequestCanceled`, and an error completion
   from the extension reaches R as a rejection.

Criteria 1 to 4 decide the result. 5 and 6 are recorded if reached within
the time box. A failure at any step is a valid, negative finish.

## Result

(Filled in after the run.)
