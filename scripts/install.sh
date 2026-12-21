#!/bin/sh
# Install or update Browser Relay from a GitHub release. The release bundles
# Node, so this needs no Node, Rust or C++ compiler.
#
#   curl -fsSL https://raw.githubusercontent.com/machineyearningengineer/browser-relay/main/scripts/install.sh | sh
#
# BROWSER_RELAY_VERSION  a MAJOR.MINOR.PATCH release (default: the latest)
# BROWSER_RELAY_HOME     install root (default ~/.local/share/browser-relay)
# BIN_DIR                where the browser-relay command goes (default ~/.local/bin)
# BROWSER_RELAY_TARBALL  with BROWSER_RELAY_SUMS: install a local archive and
#                        its SHA256SUMS.txt instead of downloading (tests)
set -eu

REPO=machineyearningengineer/browser-relay
VERSION=${BROWSER_RELAY_VERSION:-latest}
ROOT=${BROWSER_RELAY_HOME:-$HOME/.local/share/browser-relay}
BIN_DIR=${BIN_DIR:-$HOME/.local/bin}

fail() {
  echo "$*" >&2
  exit 1
}
fetch() { curl -fsSL --proto '=https' --proto-redir '=https' --connect-timeout 10 --max-time 300 --retry 2 "$@"; }
digest() {
  if command -v sha256sum >/dev/null 2>&1; then
    sum=$(sha256sum <"$1")
  elif command -v shasum >/dev/null 2>&1; then
    sum=$(shasum -a 256 <"$1")
  else
    fail "Neither sha256sum nor shasum found"
  fi
  printf '%s\n' "${sum%% *}"
}
valid() { printf '%s\n' "$1" | awk 'NR != 1 || !/^[0-9]+\.[0-9]+\.[0-9]+$/ {exit 1}'; }
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) PLATFORM=darwin-arm64 ;;
  Darwin-x86_64) PLATFORM=darwin-x64 ;;
  Linux-x86_64) PLATFORM=linux-x64 ;;
  Linux-aarch64 | Linux-arm64) PLATFORM=linux-arm64 ;;
  *) fail "No Browser Relay release for $(uname -s) $(uname -m). Install from a checkout: docs/INSTALL.md" ;;
esac
ARCHIVE=browser-relay-$PLATFORM.tar.gz

# Physical paths, as the kernel resolves them, so this script and the installer agree.
case $(basename "$ROOT") in . | ..) fail "Set BROWSER_RELAY_HOME to a directory name, not . or .." ;; esac
mkdir -p "$(dirname "$ROOT")" "$BIN_DIR"
PARENT=$(CDPATH= cd -P -- "$(dirname "$ROOT")" && pwd -P) || fail "Cannot open $(dirname "$ROOT")"
ROOT=$PARENT/$(basename "$ROOT")
BIN_DIR=$(CDPATH= cd -P -- "$BIN_DIR" && pwd -P) || fail "Cannot open $BIN_DIR"

# Fail fast before downloading. install-local.mjs checks the link itself under the install
# lock, along with the downgrade check, and runs the installed command before it finishes.
if [ -e "$BIN_DIR/browser-relay" ] && [ ! -L "$BIN_DIR/browser-relay" ]; then
  fail "$BIN_DIR/browser-relay is not a link this installer made. Move it away first"
fi

# Stage beside the install so the final rename stays on one filesystem.
TMP=$(mktemp -d "$(dirname "$ROOT")/.browser-relay-install.XXXXXXXX")
trap 'rm -rf "$TMP"' EXIT INT TERM

if [ -n "${BROWSER_RELAY_TARBALL:-}" ]; then
  [ -n "${BROWSER_RELAY_SUMS:-}" ] || fail "Set BROWSER_RELAY_SUMS with BROWSER_RELAY_TARBALL"
  cp "$BROWSER_RELAY_TARBALL" "$TMP/$ARCHIVE"
  cp "$BROWSER_RELAY_SUMS" "$TMP/SHA256SUMS.txt"
else
  if [ "$VERSION" = latest ]; then
    latest=$(fetch -I -o /dev/null -w '%{url_effective}' "https://github.com/$REPO/releases/latest")
    case $latest in
      "https://github.com/$REPO/releases/tag/v"*) VERSION=${latest##*/v} ;;
      *) fail "Could not find the latest Browser Relay release" ;;
    esac
  fi
  VERSION=${VERSION#v}
  valid "$VERSION" || fail "Expected a stable MAJOR.MINOR.PATCH release"
  base=https://github.com/$REPO/releases/download/v$VERSION
  fetch "$base/$ARCHIVE" -o "$TMP/$ARCHIVE"
  fetch "$base/SHA256SUMS.txt" -o "$TMP/SHA256SUMS.txt"
fi

expected=$(awk -v f="$ARCHIVE" '$2 == f || $2 == "*"f { print $1 }' "$TMP/SHA256SUMS.txt")
[ -n "$expected" ] && [ "$(digest "$TMP/$ARCHIVE")" = "$expected" ] || fail "Checksum mismatch for $ARCHIVE"
tar -xzf "$TMP/$ARCHIVE" -C "$TMP"
pkg=$TMP/browser-relay
for file in bin/node bin/browser-relay bin/browser-relay-core bin/browser-relay-luau dist/cli.js scripts/install-local.mjs; do
  [ -f "$pkg/$file" ] && [ ! -L "$pkg/$file" ] || fail "The archive is missing $file"
done
info=$("$pkg/bin/browser-relay" --version) || fail "The bundled runtime does not start on this system"
release=${info#browser-relay }
valid "$release" && [ "$info" = "browser-relay $release" ] || fail "Unrecognized release: $info"
if [ "$VERSION" != latest ] && [ "$VERSION" != "$release" ]; then
  fail "Expected $VERSION, the archive holds $release"
fi

BROWSER_RELAY_HOME=$ROOT BIN_DIR=$BIN_DIR "$pkg/bin/node" "$pkg/scripts/install-local.mjs" --from "$pkg" --name "$release"
case ":$PATH:" in
  *":$BIN_DIR:"*) echo "Next: browser-relay serve" ;;
  *) echo "Add $BIN_DIR to your PATH, then run: browser-relay serve" ;;
esac
