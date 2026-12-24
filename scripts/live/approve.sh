#!/bin/sh
# Live check: a real phone refuses, then allows, an agent's first risky step.
# Run it from a checkout, on the browser host, with a paired phone. It uses the
# default session and a small site of its own on this machine, and puts the
# action policy, the grant and its files back when it ends.
#   sh scripts/live/approve.sh
set -eu
here=$(cd "$(dirname "$0")/.." && pwd -P)
[ -n "$(browser-relay devices)" ] || { echo "Pair a phone first: sh scripts/live/phone.sh"; exit 1; }
tmp=$(mktemp -d)
site="" agent="" switched=""
stop() {
  for pid in $agent $site; do kill "$pid" 2>/dev/null || true; done
  browser-relay revoke --agent live-check >/dev/null 2>&1 || true
  [ -z "$switched" ] || { echo "Switching the action policy off again:"; browser-relay policy off; }
  rm -rf "$tmp"
}
trap stop EXIT
trap 'exit 1' INT TERM
url=http://127.0.0.1:47998/
node "$here/fresh-device.mjs" site 47998 "$tmp/log" &
site=$!
browser-relay grant --agent live-check --days 1
printf 'On the phone, take control, open %s, type live, press Enter, and hand back. Then press Enter here. ' "$url"
read -r _
grep -q '^signed in live$' "$tmp/log" || { echo "The site saw no sign-in as live"; exit 1; }
case $(browser-relay status 2>/dev/null) in
  *'"policy":"enforced"'*) ;;
  *) switched=1; browser-relay policy on ;;
esac
pkg=$(cd "$(dirname "$(readlink -f "$(command -v browser-relay)")")/.." && pwd -P)
submit() {
  PKG=$pkg ORIGIN=https://unused.invalid PORT=1 BROWSER_RELAY_AGENT=live-check \
    node "$here/fresh-device.mjs" submit "$url" > "$tmp/out" &
  agent=$!
}
saves() { grep -c '^saved live$' "$tmp/log" || true; }
submit
echo "The agent is asking. On the phone, allow it to open the site, then REFUSE the form."
wait "$agent" || true
grep -q 'a person said no' "$tmp/out" || { cat "$tmp/out"; echo "The refusal did not reach the agent"; exit 1; }
[ "$(saves)" = 0 ] || { echo "The form was sent although it was refused"; exit 1; }
submit
echo "It is asking again. This time ALLOW the form."
wait "$agent" || true
agent=
sleep 3
grep -q '^done$' "$tmp/out" && [ "$(saves)" = 1 ] || { cat "$tmp/out"; echo "The form was sent $(saves) times, not once"; exit 1; }
echo "Passed: nothing was sent until the phone allowed it, then once."
