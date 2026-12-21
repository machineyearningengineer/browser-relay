#!/bin/sh
# Live check (#33): on a Mac, generated passwords go to the login Keychain
# through Security.framework, never through argv, and read back unchanged.
# Writes one test item under "Browser Relay (live-check-...)" and deletes it.
#   cargo build --release --locked
#   sh scripts/live/keychain-password.sh [path/to/browser-relay-core]
set -eu
[ "$(uname -s)" = Darwin ] || { echo "Run this on a Mac"; exit 1; }
core=${1:-target/release/browser-relay-core}
[ -x "$core" ] || { echo "No $core. Build it with cargo build --release --locked"; exit 1; }
unset BROWSER_RELAY_MOCK_KEYCHAIN
id=live-check-$(date +%s)
tmp=$(mktemp -d)
dir="$tmp/$id"
mkdir "$dir"
service="Browser Relay ($id)"
account="https://example.test live@example.test"
cleanup() {
  security delete-generic-password -s "$service" -a "$account" >/dev/null 2>&1 || true
  rm -rf "$tmp"
}
trap cleanup EXIT
# printf is a shell builtin, so the test password is in no process's argv.
secret="Live-$(od -An -N12 -tx1 /dev/urandom | tr -d ' \n')-9"
entry='"origin":"https://example.test","account":"live@example.test"'
out=$(printf '{"op":"create",%s,"secret":"%s"}' "$entry" "$secret" | "$core" --password-store "$dir")
[ "$out" = '{"stored":"keychain"}' ] || { echo "Create failed: $out"; exit 1; }
out=$(printf '{"op":"read",%s}' "$entry" | "$core" --password-store "$dir")
[ "$out" = "{\"secret\":\"$secret\"}" ] || { echo "Read back a different value"; exit 1; }
out=$(printf '{"op":"create",%s,"secret":"%s"}' "$entry" "Another-1-password" | "$core" --password-store "$dir")
[ "$out" = '{"exists":true}' ] || { echo "A second create was not refused: $out"; exit 1; }
# Without -w, security prints the item's attributes, not its password.
security find-generic-password -s "$service" -a "$account" >/dev/null || { echo "The item is not in the Keychain"; exit 1; }
[ ! -e "$dir/passwords.enc" ] || { echo "The file store was used instead of the Keychain"; exit 1; }
echo "Passed: saved, read back and refused a replacement in the login Keychain; the test item is deleted on exit."
