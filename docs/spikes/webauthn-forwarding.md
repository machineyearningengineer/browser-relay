# Spike X: forwarding WebAuthn to the person's own Chrome

Status: done, 2026-12-20. The success criteria were committed before any
experiment ran. Lane X in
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

**Positive on Chrome 161 and later; negative on Chrome 159 and earlier,
unless the profile is enterprise-affiliated.** On Chrome for Testing 161
beta and 162 canary, all six criteria pass: the site in the agent's Chrome
received a credential made by the viewer's authenticator in another Chrome,
and the RP's signature check passed. On Chromium 156 and Chrome for Testing
159 stable, the policy loads (Machine, Mandatory, OK) but the viewer is
refused: `NotAllowedError: This origin is not permitted to use the
'remoteDesktopClientOverride' extension.` Chrome 160 was not run; its
latest Chrome for Testing build (160.0.8195.19) does not contain the
feature below, so it should refuse like 159.

| Criterion | 156 (Debian) | 159 stable | 161 beta | 162 canary |
|---|---|---|---|---|
| 1 Policy loads | pass | pass | pass | pass |
| 2 Proxy attaches | pass | pass | pass | pass |
| 3 Forwarded create | **fail** | **fail** | pass | pass |
| 4 Forwarded get, RP verifies | **fail** | **fail** | pass | pass |
| 5 Policy is the gate | n/a | n/a | not run | pass |
| 6 Cancel and error | pass | pass | pass | pass |

### Why older Chrome refuses

`ChromeWebAuthenticationDelegateBase::OriginMayUseRemoteDesktopClientOverride`
in `chrome/browser/webauthn/chrome_web_authentication_delegate_base.cc`:

- **Up to 159** (read at tag `156.0.8078.159`), the policy counts only if
  `enterprise_util::IsProfileAffiliated(profile)` is true. A personal
  profile on an unmanaged machine is never affiliated, so the origin list is
  ignored however it is set.
- **From 161** (read at `HEAD`, which is 162; 161 is covered by the
  feature string in its binary and a passing run), the feature
  `WebAuthnRemoteDesktopAllowedOriginsMachinePolicy` replaces that with "the
  pref must come from policy" (`IsManagedPreference`); affiliation is
  checked only for cloud user policy. A machine policy file on Linux, or a
  configuration profile on a Mac, is enough. It is a kill switch,
  `FEATURE_ENABLED_BY_DEFAULT` in `device/fido/public/features.cc` ("enabled
  by default in M160. Remove in or after M163"), and has no entry in
  `testing/variations/fieldtrial_testing_config.json`. Its name is in the
  161 and 162 binaries and absent from 159 and 160.0.8195.19. The 162 run
  passes with no flags; `--disable-features=` that name brings back the
  refusal. Because it is a kill switch, Google could turn it off remotely
  for real Chrome installs.
- `WebAuthenticationRemoteProxiedRequestsAllowed`,
  `--webauthn-remote-desktop-support` and
  `--webauthn-remote-proxied-requests-allowed-additional-origin` do not help
  on 156: the first only unlocks Google-internal CRD origins, and the flag
  only adds an origin after the affiliation check has passed.

So R10's "a machine policy on a personal Mac" holds only from Chrome 161.
Relay `docs/PLAN.md` R10 should say "Chrome 161+" instead of "Chrome 136+"
(this PR leaves PLAN.md alone; it is the doc only).

### What the passing runs showed

- **The request carries the site's origin.** `requestDetailsJson` from
  `onCreateRequest`/`onGetRequest` already contains
  `"extensions":{"remoteDesktopClientOverride":{"origin":"https://rp.test:8443","sameOriginWithAncestors":true}}`.
  The viewer passes the parsed options straight to
  `navigator.credentials.create`/`get` after re-adding that extension
  (`parse*OptionsFromJSON` drops it), and returns `credential.toJSON()` as
  `responseJson`.
- **The RP cannot tell it was forwarded.** `clientDataJSON` on get was
  `{"type":"webauthn.get","challenge":"…","origin":"https://rp.test:8443","crossOrigin":false}`;
  the RP ID hash, challenge, credential ID and ES256 signature all verified,
  flags `0x05` (UP, UV). This is the phishing-resistance loss the W3C
  explainer warns about: only the bridge and the person's confirmation stand
  between a page and the person's passkeys.
- **Credential custody.** The credential exists only in the viewer's
  virtual authenticator (`WebAuthn.getCredentials`: one resident credential
  for `rp.test`); the agent's Chrome had no authenticator.
- **Errors and cancel pass through.** A get for an unknown credential came
  back to the RP as `NotAllowedError`. Aborting on the RP fired
  `onRequestCanceled` in the extension and rejected with `AbortError`.
- **Negatives on 162.** No policy: the viewer's call is treated as an
  ordinary cross-site call (`SecurityError: The relying party ID is not a
  registrable domain suffix …`). Viewer on `https://other.test:8443`, not in
  the list: `NotAllowedError: This origin is not permitted …`.
- **The extension side needs no allowlist.** An unpacked MV3 extension with
  the `webAuthenticationProxy` permission attached in every version tested,
  headless included. `onIsUvpaaRequest` never fired in these flows, but the
  prototype answers it anyway.

### Not tested

Chrome 160; macOS or Windows; a real platform authenticator or security key
(the live check); Chrome's own WebAuthn UI in a headed viewer; conditional
mediation (passkey autofill); cross-origin iframes; and authentication,
encryption and confirmation on the bridge, which the prototype leaves open
on purpose.

## How it was run

Prototype (throwaway, not for merge): branch
`spike/x-webauthn-forwarding-prototype` at `1d0eac5`, folder
`spike/webauthn-forwarding/`. It holds the Dockerfiles, the extension
(`ext/`), the bridge and RP server (`server.mjs`), the pages, the CDP driver
and the raw output of every run (`runs/`).

- `run.sh` makes a throwaway CA trusted only in the container's NSS
  database, writes the policy to the Chromium, Chrome and Chrome for Testing
  policy folders, starts the server and two headless Chromes (viewer on CDP
  port 9223 with the policy and a virtual authenticator; agent on 9222 with
  the extension), and runs `driver.mjs`.
- Environment: `CHROME` (binary), `POLICY=none`, `POLICY_JSON`,
  `VIEWER` (viewer URL), `VIEWER_FLAGS`.

```sh
cd spike/webauthn-forwarding
# Chromium 156 (arm64)
docker build -t lane-x-webauthn-spike .
CID=$(docker run -d --rm -v "$PWD":/spike lane-x-webauthn-spike sleep 3600)
docker exec "$CID" /spike/run.sh
# Chrome for Testing 159 and 162 (amd64, under Rosetta on Apple silicon)
docker build --platform linux/amd64 -f Dockerfile.cft -t lane-x-webauthn-spike-cft .
C2=$(docker run -d --rm --platform linux/amd64 -v "$PWD":/spike lane-x-webauthn-spike-cft sleep 3600)
docker exec -e CHROME=/opt/cft/162.0.8228.0/chrome-linux64/chrome "$C2" /spike/run.sh
docker exec -e CHROME=/opt/cft/162.0.8228.0/chrome-linux64/chrome -e POLICY=none "$C2" /spike/run.sh
docker exec -e CHROME=/opt/cft/162.0.8228.0/chrome-linux64/chrome -e VIEWER=https://other.test:8443/ "$C2" /spike/run.sh
docker exec -e CHROME=/opt/cft/162.0.8228.0/chrome-linux64/chrome \
  -e VIEWER_FLAGS=--disable-features=WebAuthnRemoteDesktopAllowedOriginsMachinePolicy "$C2" /spike/run.sh
docker exec -e CHROME=/opt/cft/159.0.8154.112/chrome-linux64/chrome "$C2" /spike/run.sh
# 161 beta: download chrome-for-testing-public/161.0.8219.4/linux64 into the
# container and pass it as CHROME.
docker rm -f "$CID" "$C2"; docker rmi lane-x-webauthn-spike lane-x-webauthn-spike-cft
```

## Live check for Owen (Mac)

This checks the one thing the container cannot: that Chrome on a personal
Mac honours the policy from a configuration profile, against a real passkey.
It needs no Relay code.

1. **Version.** Open `chrome://version`. It must be **161 or later** (Beta
   or Canary today; Stable is 159). On 159 the check will fail as above;
   that is the expected result, not a setup mistake.
2. **Enrol a passkey** on <https://webauthn.io> (Register with Touch ID or
   iCloud Keychain). Note the username.
3. **Install the policy as a profile.** Save this as
   `relay-webauthn-spike.mobileconfig`, open it, then approve it in System
   Settings → General → Device Management. The origin is a test value.
   While the profile is installed, `https://example.com`, a site you do not
   control, may make WebAuthn calls for any site from **every** Chrome
   profile on this Mac, your real one included. Install it, run steps 4 and
   5, and remove it straight away.

   ```xml
   <?xml version="1.0" encoding="UTF-8"?>
   <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
   <plist version="1.0"><dict>
     <key>PayloadType</key><string>Configuration</string>
     <key>PayloadVersion</key><integer>1</integer>
     <key>PayloadIdentifier</key><string>dev.relay.webauthn-spike</string>
     <key>PayloadUUID</key><string>6C1F7C4E-2E7B-4F35-9C66-4A8D0B1C2A10</string>
     <key>PayloadDisplayName</key><string>Relay WebAuthn forwarding spike</string>
     <key>PayloadScope</key><string>System</string>
     <key>PayloadContent</key><array><dict>
       <key>PayloadType</key><string>com.google.Chrome</string>
       <key>PayloadVersion</key><integer>1</integer>
       <key>PayloadIdentifier</key><string>dev.relay.webauthn-spike.chrome</string>
       <key>PayloadUUID</key><string>0E3B5D21-8C55-4A3B-9B7E-5D1A2F6C9E44</string>
       <key>WebAuthenticationRemoteDesktopAllowedOrigins</key>
       <array><string>https://example.com</string></array>
     </dict></array>
   </dict></plist>
   ```

   If step 4 shows no row in Chrome Beta or Canary, change both
   `com.google.Chrome` payload types to that channel's bundle ID
   (`com.google.Chrome.beta` or `com.google.Chrome.canary`) and reinstall.
   A `defaults write` is not enough: it lands as a
   user-level, recommended preference.
4. **Confirm it loaded.** `chrome://policy` → Reload policies. The row
   `WebAuthenticationRemoteDesktopAllowedOrigins` must show Status OK,
   Level Mandatory, Scope Machine.
5. **Forward one get.** Open `https://example.com`, open DevTools Console,
   and run:

   ```js
   const c = new Uint8Array(32); crypto.getRandomValues(c);
   const a = await navigator.credentials.get({ publicKey: { rpId: 'webauthn.io', challenge: c,
     userVerification: 'preferred',
     extensions: { remoteDesktopClientOverride: { origin: 'https://webauthn.io', sameOriginWithAncestors: true } } } });
   JSON.parse(new TextDecoder().decode(a.response.clientDataJSON))
   ```

   **Pass:** Chrome offers the webauthn.io passkey, Touch ID completes, and
   the result shows `"origin": "https://webauthn.io"`. **Fail:**
   `NotAllowedError: This origin is not permitted to use the
   'remoteDesktopClientOverride' extension`.
6. **Remove the profile** in System Settings → General → Device
   Management, then Reload policies and check the row is gone.
