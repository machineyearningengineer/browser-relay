#!/bin/sh
# Package a built checkout as OUT/browser-relay-PLATFORM.tar.gz with the pinned
# Node, and append its checksum to OUT/SHA256SUMS.txt. The release workflow and
# the fresh-VM install test both use this, so CI installs what a release ships.
#
#   scripts/archive.sh PLATFORM OUT     (PLATFORM: darwin-arm64, darwin-x64,
#                                        linux-x64, linux-arm64 or host)
set -eu
platform=${1:?Expected a platform}
out=${2:?Expected an output directory}
root=$(cd "$(dirname "$0")/.." && pwd -P)
mkdir -p "$out"
out=$(cd "$out" && pwd -P)
if [ "$platform" = host ]; then
  case "$(uname -s)-$(uname -m)" in
    Darwin-arm64) platform=darwin-arm64 ;;
    Darwin-x86_64) platform=darwin-x64 ;;
    Linux-x86_64) platform=linux-x64 ;;
    Linux-aarch64 | Linux-arm64) platform=linux-arm64 ;;
    *) echo "Unsupported platform $(uname -s)-$(uname -m)" >&2; exit 1 ;;
  esac
fi
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
NODE_PLATFORM=$platform sh "$root/scripts/package.sh" "$work/browser-relay"
archive=browser-relay-$platform.tar.gz
# One top-level directory, so Homebrew and the installer can unpack it as is.
tar -czf "$out/$archive" -C "$work" browser-relay
cd "$out"
if command -v sha256sum >/dev/null 2>&1; then sum=$(sha256sum <"$archive"); else sum=$(shasum -a 256 <"$archive"); fi
touch SHA256SUMS.txt
grep -v "  $archive\$" SHA256SUMS.txt >SHA256SUMS.tmp || true
printf '%s  %s\n' "${sum%% *}" "$archive" >>SHA256SUMS.tmp
mv SHA256SUMS.tmp SHA256SUMS.txt
echo "$out/$archive"
