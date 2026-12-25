#!/bin/sh
# Live check: a real site's login moves from your own Chrome to the host, and
# leaves again. Use a test account. Run it on the browser host, in a checkout
# after `npm run build` and `cargo build --release --locked`.
#   sh scripts/live/login-sync.sh RECIPE.json HTTPS_ADDRESS
# HTTPS_ADDRESS is where your device reaches 127.0.0.1:9371 on this host, such
# as `tailscale serve --https=9371 http://127.0.0.1:9371` gives.
set -eu
recipe=${1:?Give the site recipe to try}
address=${2:?Give the HTTPS address that leads to 127.0.0.1:9371 on this host}
work=$(mktemp -d)
mkdir "$work/recipes"
cp "$recipe" "$work/recipes/site.json"
site=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1])).site' "$recipe")
node scripts/extension.mjs "$work/extension" --recipes "$work/recipes"
export BROWSER_RELAY_RECIPES="$work/recipes"
relay() { node dist/cli.js "$@"; }
# `up` writes this for a service. It says where the way in for devices is.
dir=$HOME/.browser-relay/sync-check
mkdir -p "$dir"
chmod 700 "$HOME/.browser-relay" "$dir"
rm -f "$dir/syncctl.sock"
printf '{"origin":"%s","port":9371}\n' "${address%/}" > "$dir/view.json"
relay serve --session sync-check &
service=$!
trap 'kill "$service" 2>/dev/null; wait "$service" 2>/dev/null; rm -rf "$work"' EXIT
for _ in $(seq 120); do [ -S "$dir/syncctl.sock" ] && break; sleep 0.5; done
[ -S "$dir/syncctl.sock" ] || { echo 'Failed: the session did not start'; exit 1; }
has() { relay sync --session sync-check | grep -q "^$site  $1"; }
wait_for() {
  for _ in $(seq 120); do if has "$1"; then return 0; fi; sleep 1; done
  echo "Failed: $2"; exit 1
}
echo "Copy $work/extension to your own device and load it there (chrome://extensions, Developer mode, Load unpacked)."
relay sync pair --session sync-check --label 'Live check' --pair-origin "$address"
printf 'Sign in at %s in your own Chrome. In the extension, choose "Sync this login", then press Enter here. ' "$site"
read -r _
wait_for 'login stored' 'the login did not arrive, or the site did not accept it on this host'
echo "Passed: the host is signed in at $site with your login."
printf 'Now sign out at %s in your own Chrome, then press Enter here. ' "$site"
read -r _
wait_for 'no login yet' 'signing out did not reach the host'
echo 'Passed: signing out there signed the host out.'
relay revoke --device all --session sync-check
echo 'Passed: the device is removed. Remove the extension from your Chrome, and run "tailscale serve" off if you turned it on for this.'
