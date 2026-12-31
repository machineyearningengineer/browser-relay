# Live checks

CI covers a fresh Linux VM with software devices and a synthetic site, including approving the first risky step and an idle upgrade. These checks need real hardware, accounts or publishing, so a person runs them. Each script stops at the first failure and prints why. None prints a pairing link or key except `browser-relay pair`, which shows its QR in your own terminal.

| Check | Where | Run |
|---|---|---|
| `up` on a real Mac (launchd) | Mac, with the darwin archive and `SHA256SUMS.txt` from a CI build | `sh scripts/live/up-mac.sh browser-relay-darwin-arm64.tar.gz SHA256SUMS.txt` |
| darwin-x64 install | Apple silicon Mac under Rosetta | `arch -x86_64 sh scripts/live/up-mac.sh browser-relay-darwin-x64.tar.gz SHA256SUMS.txt` |
| Real phone over Tailscale Serve: pair, revoke, pair again | Host with Tailscale and HTTPS certificates enabled; your phone on the tailnet | `sh scripts/live/phone.sh` |
| Real sign-in that survives a restart | Host; viewer or paired phone | `browser-relay grant --agent NAME` once, then `BROWSER_RELAY_AGENT=NAME sh scripts/live/sign-in.sh https://site/account "text shown only when signed in"` |
| First risky step refused, then allowed, from a real phone | Browser host with Node, in a checkout, after pairing the phone | `sh scripts/live/approve.sh` |
| A running service takes a newer install by itself, on a Mac with a visible window too (#76) | Right after an install, with the service still running. Leave the session alone for ten minutes | `sh scripts/live/idle-switch.sh` (or add a session name, such as `mac-chrome`) |
| Desk agents use the desk's own browser (`jobs`) | Agent host | `sh scripts/live/desk.sh` |
| Opt-in: `mac-chrome` published from the Mac | Mac | `sh scripts/live/mac-chrome.sh user@agent-host`, and leave it running |
| Opt-in: a `mac-chrome` pin fails closed | Agent host, while `mac-chrome.sh` runs | `sh scripts/live/pin.sh`, then stop `mac-chrome.sh` when asked |
| Generated passwords use the login Keychain (#33) | Mac, in a checkout after `cargo build --release --locked` | `sh scripts/live/keychain-password.sh` (writes one test item and deletes it; macOS may ask once to allow access) |
| Whether macOS can tell a person's input in a visible window from a program's (#128) | Mac, in a terminal window, with TextEdit open on an empty document | `sh scripts/live/window-input.sh` (about a minute a step; asks before it presses Shift itself; ends with a summary to paste into #128) |
| Password manager in a profile: a vault answers a passkey and locks | Machine with a screen and Google Chrome; a test account limited to one test vault | Follow [the setup and sign-in steps](HANDOFF.md#a-password-manager-in-the-profile) with a new session and a test site such as `https://webauthn.io`. Pass: `doctor` names the session, the site accepts the passkey, and after locking a second sign-in asks to unlock |
| A real site for login sync (#92) | Host with Node, in a checkout after `npm run build` and `cargo build --release --locked`; Chrome on your own device; a test account | `sh scripts/live/login-sync.sh RECIPE.json HTTPS_ADDRESS`, after [writing the recipe](#a-site-for-login-sync) |
| The page reader against the real Kitesurf engine, with no network and no account | Linux with podman, in a checkout after `npm run build` and `cargo build --locked` | `sh scripts/live/kitesurf.sh` |
| Publish the login sync extension (needs the $5 Web Store account) | Chrome Web Store developer dashboard | [Steps](#publish-the-login-sync-extension) |
| An agent's own passkey on a real site ([what it is](HANDOFF.md#an-agents-own-passkey)) | Browser host; viewer or paired phone. A throwaway name on `webauthn.io`, no account | `browser-relay grant --agent NAME` once, then `BROWSER_RELAY_AGENT=NAME sh scripts/live/agent-passkey.sh` |
| Publish the release and the Homebrew formula | Checkout at the release commit; a checkout of the tap | `sh scripts/live/publish.sh v0.1.0 ~/src/homebrew-tap` (asks before pushing the tag; you push the tap) |

## Page-request recording

After an install, `browser-relay policy` counts what the browser action policy would have decided. Nothing is blocked. To count the requests pages make by themselves, Relay also listens to the browser's network events, which costs some CPU on a busy page.

If browsing feels slower, or you suspect the recording for any reason, switch that part off on the browser host:

```sh
touch ~/.browser-relay/page-requests-off
```

- Every session on that host stops listening within about 5 seconds. Nothing restarts and no tab closes.
- Agents' own actions are still counted, and `browser-relay policy` says page requests are switched off and since when.
- To start again: `rm ~/.browser-relay/page-requests-off`.

## A site for login sync

Write a recipe for one site ([rules](../recipes/README.md)) and run the script with it. It builds an extension with that recipe only, starts a session of its own named `sync-check` and walks through pairing, the first sync, signing out and removing the device. Pass: every step says so. Then add the recipe to `recipes/` in a PR.

Two things only a real device shows: whether Chrome asks for access to your local network when the extension first connects, and whether the site ties a login to an address or device (the host then says the site did not accept it).

## Publish the login sync extension

1. `npm run build`, then zip the contents of `dist/login-sync`.
2. In the developer dashboard, create an item and upload the zip. Visibility: unlisted first.
3. Permission reasons: `cookies` and `scripting` read the login of a site the person chose, `storage` keeps the encrypted queue, `alarms` checks every 15 minutes. Site access is optional and asked for site by site.
4. Data use: authentication information, sent only to the person's own host, never to us.
5. Install it from the store on one device and pair it again. The extension's ID differs from the unpacked one, and nothing on the host depends on it.

## Afterwards

Run `browser-relay down` (and `down --session mac-chrome` on the Mac) afterwards to remove the services.
