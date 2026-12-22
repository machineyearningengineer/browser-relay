#!/bin/sh
# Live check: sign in once on a real site through the viewer; the agent then
# uses the session, also after the service restarts. TEXT is something the
# page shows only when signed in, such as your account name.
# The agent needs a grant first: browser-relay grant --agent NAME
#   BROWSER_RELAY_AGENT=NAME sh scripts/live/sign-in.sh https://example.com/account "Your account"
set -eu
url=$1 text=$2
: "${BROWSER_RELAY_AGENT:?Set it to the name of a granted agent}"
export BROWSER_RELAY_AGENT
pkg=$HOME/.local/share/browser-relay/current
check() {
  "$pkg/bin/node" --input-type=module -e '
    const { connect } = await import(process.argv[1] + "/dist/sdk.js")
    const b = await connect()
    await b.act(await b.inspect(), "goto", { url: process.argv[2] })
    const { tree } = await b.inspect()
    b.close()
    process.exit(tree.includes(process.argv[3]) ? 0 : 1)' "$pkg" "$url" "$text"
}
browser-relay up
for _ in $(seq 60); do browser-relay status >/dev/null 2>&1 && break; sleep 0.5; done
if check; then echo "The page already shows \"$text\" before you sign in; pass text only a signed-in page shows"; exit 1; fi
printf 'Open the viewer (browser-relay view, or the paired phone), take control, sign in at %s, return control, then press Enter. ' "$url"
read -r _
check || { echo "The agent does not see the sign-in"; exit 1; }
echo "Signed in. Restarting the service (open tabs close)."
browser-relay down && browser-relay up
for _ in $(seq 60); do browser-relay status >/dev/null 2>&1 && break; sleep 0.5; done
check || { echo "The sign-in did not survive a restart"; exit 1; }
echo "Passed: the agent is still signed in after a restart."
