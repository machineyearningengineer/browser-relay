# Agent-passkey feasibility gate (lane I1)

Status: done, 2026-12-23. The gate is in latch `docs/SEAM.md`, "Passkeys and
WebAuthn"; the feature is Relay `docs/PLAN.md` R10, built by lane I2.

## Question

Can any mechanism hold an agent passkey to exactly one assertion per
approval, whatever the page does?

## Result

**Positive, but not with Chrome's virtual authenticator.** Keep the private
key in Relay, outside Chrome. A small Relay extension uses
`chrome.webAuthenticationProxy` to hand each WebAuthn request to Relay, and
Relay returns one finished assertion.

| Mechanism | One assertion per approval? |
|---|---|
| CDP virtual authenticator, credential removed on its first assertion | **No.** 87 to 99 of 100 approvals gave more than one, depending on the Chrome version |
| The same, with presence simulation off until approval | **No.** A waiting ceremony stays stuck when presence is turned on, and later ones are signed freely |
| Signer in Relay, reached through `webAuthenticationProxy` | **Yes**, in every adversarial test below |

Lane I2 has since built it ([how it works](../PROTOCOL.md#an-agents-own-passkeys)),
off by default. The prototype and its tests were in `passkey-gate.test.ts`, last
in commit `58c44b4`. The real signer's are in `src/passkey/tests.rs` and
[passkey.test.ts](../../passkey.test.ts).

## Why the virtual authenticator fails

It holds the key and signs for as long as the credential is loaded. Relay
learns of an assertion only afterwards, from `credentialAsserted`, so a page
that asks again at once can be signed again before Relay's removal arrives.
When removal was 100 ms late, the page got 5 of 5. It is also not bound to a
challenge: loaded for one, it signed another that the page chose.

SEAM's example (load the credential for the approved ceremony, remove it on
its first assertion, presence simulation off) is this mechanism, so it does
not pass.

## Why the signer holds

1. The page calls `navigator.credentials.get()`. Chrome gives the extension
   the request, with an origin Chrome fills in itself.
2. Relay shows the person that request. The approval is bound to the request
   ID, challenge, RP ID, origin, browser run, agent, epoch and expiry.
3. Relay checks the approval, durably marks it used and reserves the next
   counter value, then signs once. Nothing can run between the check and
   the signature.
4. The extension returns the assertion to that request only.

Chrome never holds the key, so a page has nothing to race. Every failure
tested left zero signatures or one, never two.

SEAM's P5 model asks for a permit bound to the approved challenge and used up
by the assertion itself. Step 3 is both. [spec/p5](../../spec/p5/passkey.md)
replays the model against the signer that lane I2 built.

## Adversarial tests

They ran in CI with `npm test`, against a synthetic site on `localhost` with
throwaway keys and profiles. `@simplewebauthn/server` plays the site's
verifier.

| Case | Outcome |
|---|---|
| Register, then sign in twice | The site verifies both, and the counter rises |
| Eight tabs and a frame race with the approved challenge | One assertion. Chrome refuses the frame's request while its page has one pending |
| Ask again with a used challenge | Refused |
| Different challenge, request, origin, RP ID, agent, epoch or browser run | Refused, without spending the approval |
| Cross-origin frame | Chrome reports the frame's own origin; refused |
| Page supplies its own `remoteDesktopClientOverride` origin | Chrome replaces it with the real one |
| Page asks for another site's RP ID | Chrome refuses before Relay hears of it |
| Page cancels, then a late answer arrives | It reaches no page, and the used approval cannot sign again |
| Expired or revoked | Nothing is signed |
| Relay dies after marking the approval used, before signing | Nothing is signed, and the approval cannot be used again |
| Browser killed with an approval open | The approval does not fit the restarted browser's request |
| No extension attached | The page gets no assertion |

Removing any one of these guards from the prototype makes at least one test
fail: consuming the approval, storing that durably, expiry, revoke, the
binding as a whole, the challenge, the browser run, the site check and the
counter.

## Versions

All tests passed on each, at 100 approvals per run:

| Browser | Virtual authenticator: approvals signed more than once | Signer in Relay |
|---|---|---|
| Chromium 156.0.8078.159, Linux arm64 container | 87 of 100, up to 5 | never |
| Google Chrome 158.0.8127.88 (the ordinary release), Linux x64 CI | 93 of 100, up to 4 | never |
| Chrome for Testing 159.0.8154.112, Linux x64 CI | 92 of 100, up to 4 | never |
| Chrome for Testing 160.0.8195.19, Linux x64 CI | 99 of 100, up to 4 | never |
| Chrome for Testing 162.0.8228.0, Linux x64 CI | 95 of 100, up to 5 | never |

CI runs: [Chrome for Testing](https://github.com/machineyearningengineer/browser-relay/actions/runs/51311460149)
and [Google Chrome](https://github.com/machineyearningengineer/browser-relay/actions/runs/51318680007).
Google Chrome first refused to start on the runner, whose copy of
`chrome-sandbox` had the wrong mode; the passing run restored mode 4755.

## What lane I2 needs to know

- **Full Chrome only.** The headless shell was not tried; the mechanism needs
  extension support.
- **One launch flag.** I2 does without it: `--load-extension` works with
  Chromium and Chrome for Testing, and opens nothing. The test loads the extension with
  `Extensions.loadUnpacked` over the debugging pipe, which needs
  `--enable-unsafe-extension-debugging`. That is a change to `pipe.ts`
  (lane G). It also lets whoever holds the pipe read extension storage,
  which matters if a password manager is in the same profile.
- **It takes every WebAuthn request in that browser.** While attached, sites
  cannot reach the device's own passkeys, so do not attach it in
  `--passkeys` sessions. Relay must answer or refuse every request.
- **"User verified" is Relay's word.** Relay sets that flag, so it must mean
  that a person passed verification in the approval step.
- **No attestation.** Sites that require a hardware authenticator refuse it.
- **A finite suite is not a proof** for every page. The argument is that only
  Relay can sign, and it signs once; the tests check the prototype does that.

## Not tested

macOS and Windows; a real site or account; several accounts on one site; passkey autofill (conditional
mediation); a password manager in the same profile; the extension's worker
being stopped mid-request; and two extensions competing for the proxy.

## Run it

```sh
git checkout 58c44b4
npm ci && npm run browsers && npm run build && npx tsc -p tsconfig.test.json
cd dist && GATE_ROUNDS=100 BROWSER_RELAY_MOCK_KEYCHAIN=1 node --test passkey-gate.test.js
```

`GATE_ROUNDS` sets how many approvals the virtual authenticator is measured
over (5 in CI). The share varies with timing and machine.
