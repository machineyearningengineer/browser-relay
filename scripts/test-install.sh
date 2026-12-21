#!/usr/bin/env bash
# Fresh-VM install test. Installs the archive that scripts/archive.sh built in
# OUT into an empty home, with no Node, Rust or Cargo on PATH, then starts a
# browser from the installed command and reads its status. Set
# BROWSER_RELAY_FULL to a Chromium the test may use. Run it on a disposable
# Linux VM or container only: it starts a browser under a throwaway HOME.
#
#   scripts/test-install.sh OUT
set -euo pipefail
[ "$(uname -s)" = Linux ] || { echo "Run the fresh install test on a disposable Linux VM or container" >&2; exit 1; }
out=$(cd "${1:?Expected the archive directory}" && pwd -P)
root=$(cd "$(dirname "$0")/.." && pwd -P)
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) platform=darwin-arm64 ;;
  Darwin-x86_64) platform=darwin-x64 ;;
  Linux-x86_64) platform=linux-x64 ;;
  Linux-aarch64 | Linux-arm64) platform=linux-arm64 ;;
esac
# Short, so session socket paths stay under the Unix limit.
home=$(mktemp -d /tmp/br-fresh.XXXXXX)
pids=()
cleanup() {
  for pid in ${pids[@]+"${pids[@]}"}; do kill "$pid" 2>/dev/null && wait "$pid" 2>/dev/null || true; done
  rm -rf "$home"
}
trap cleanup EXIT
fresh() {
  env -i HOME="$home" PATH=/usr/bin:/bin BROWSER_RELAY_MOCK_KEYCHAIN=1 ${BROWSER_RELAY_FULL:+BROWSER_RELAY_FULL="$BROWSER_RELAY_FULL"} "$@"
}
relay=$home/.local/bin/browser-relay

fresh sh -c '! command -v node && ! command -v cargo' >/dev/null || {
  echo "Node or Cargo is on the fresh PATH" >&2
  exit 1
}
install() {
  fresh env BROWSER_RELAY_TARBALL="$out/browser-relay-$platform.tar.gz" \
    BROWSER_RELAY_SUMS="$out/SHA256SUMS.txt" sh "$root/scripts/install.sh"
}
install
fresh "$relay" --version
# Installing the same release again reuses it.
before=$(readlink "$home/.local/share/browser-relay/current")
install
[ "$(readlink "$home/.local/share/browser-relay/current")" = "$before" ]

fresh "$relay" serve --session demo &
pids+=($!)
for _ in $(seq 60); do
  if status=$(fresh "$relay" status --session demo 2>/dev/null); then break; fi
  sleep 0.5
done
echo "$status"
case $status in *'"identity":"demo"'*) ;; *) echo "The installed browser did not start" >&2; exit 1 ;; esac
echo "Fresh install passed"
