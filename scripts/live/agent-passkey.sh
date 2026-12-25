#!/bin/sh
# Live check: an agent signs in on a real site with a passkey of its own, and
# the site turns down nothing Relay signs. Uses a throwaway account on a public
# test site: no real account is involved.
# The agent needs a grant first: browser-relay grant --agent NAME
#   BROWSER_RELAY_AGENT=NAME sh scripts/live/agent-passkey.sh [SESSION]
set -eu
session=${1:-passkey-check} url=https://webauthn.io/
: "${BROWSER_RELAY_AGENT:?Set it to the name of a granted agent}"
export BROWSER_RELAY_AGENT
wait_up() { for _ in $(seq 60); do browser-relay status --session "$session" >/dev/null 2>&1 && return; sleep 0.5; done; echo "The session did not start"; exit 1; }
enter() { printf '%s\nThen press Enter. ' "$1"; read -r _; }
browser-relay up --session "$session"
wait_up
# Only a person may switch it, so this runs without an agent's name.
env -u BROWSER_RELAY_AGENT browser-relay passkey on --session "$session"
browser-relay down --session "$session" && browser-relay up --session "$session"
wait_up
pkg=$HOME/.local/share/browser-relay/current
"$pkg/bin/node" --input-type=module -e '
  const { connect } = await import(process.argv[1] + "/dist/sdk.js")
  const b = await connect(process.argv[2])
  await b.act(await b.inspect(), "goto", { url: process.argv[3] })
  b.close()' "$pkg" "$session" "$url"
enter "Open the viewer (browser-relay view --session $session) and take control. Type any name on the page, open its advanced settings and set user verification to Discouraged or Preferred, choose Register, allow the passkey when the viewer asks, then return control."
env -u BROWSER_RELAY_AGENT browser-relay passkey --session "$session" | grep -q webauthn.io || { echo "No passkey for webauthn.io was kept"; exit 1; }
"$pkg/bin/node" --input-type=module -e '
  const { connect } = await import(process.argv[1] + "/dist/sdk.js")
  const b = await connect(process.argv[2])
  const page = await b.inspect()
  const button = /(@e\d+) button "Authenticate"/.exec(page.tree)?.[1]
  if (!button) { console.log("No Authenticate button on the page"); process.exit(1) }
  await b.act(page, "click", { selector: button })
  console.log("The agent asks to sign in. Check the site and the account in the viewer, then allow it.")
  for (let i = 0; i < 120; i++) {
    await new Promise((r) => setTimeout(r, 1000))
    const { passkey } = await b.status()
    if (passkey?.refused) { console.log("Refused: " + passkey.refused); process.exit(1) }
    if (!passkey && /logged in|success/i.test((await b.inspect()).tree)) process.exit(0)
  }
  console.log("The site did not say it signed the agent in")
  process.exit(1)' "$pkg" "$session"
echo "Passed: the site accepted a passkey of the agent's own, approved once by you."
echo "Clean up: browser-relay passkey remove PASSKEY --session $session, then browser-relay down --session $session"
