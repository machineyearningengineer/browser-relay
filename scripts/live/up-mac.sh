#!/bin/sh
# Live check: install a release archive on a real Mac and run it as a launchd
# agent. Pass the archive and its SHA256SUMS.txt (from a CI build or a release).
# Under Rosetta (arch -x86_64 sh up-mac.sh ...) it checks the darwin-x64 archive.
#   sh scripts/live/up-mac.sh browser-relay-darwin-arm64.tar.gz SHA256SUMS.txt
set -eu
here=$(cd "$(dirname "$0")" && pwd -P)
BROWSER_RELAY_TARBALL=$(realpath "$1") BROWSER_RELAY_SUMS=$(realpath "$2") sh "$here/../install.sh"
export PATH="$HOME/.local/bin:$PATH"
case $1 in *darwin-x64*) arch=x86_64 ;; *) arch=arm64 ;; esac
file "$HOME/.local/share/browser-relay/current/bin/node" | grep -q "$arch" || { echo "The installed Node is not $arch"; exit 1; }
browser-relay up
for _ in $(seq 60); do browser-relay status >/dev/null 2>&1 && break; sleep 0.5; done
browser-relay status | grep -q '"identity":"default"' || { echo "The service did not start"; exit 1; }
browser-relay up | grep -q 'unchanged, running' || { echo "A second up changed the service"; exit 1; }
browser-relay doctor
browser-relay doctor | grep -q 'is running' || { echo "doctor did not see the launchd agent"; exit 1; }
echo "Passed. Run browser-relay down to remove the service when you are done."
