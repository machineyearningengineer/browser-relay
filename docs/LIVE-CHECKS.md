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

## Afterwards

Run `browser-relay down` (and `down --session mac-chrome` on the Mac) afterwards to remove the services.
