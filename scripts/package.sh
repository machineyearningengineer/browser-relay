#!/bin/sh
# Assemble a runnable install from a built checkout into the new directory DEST.
# Build outside the checkout so Node cannot resolve development dependencies.
#
#   scripts/package.sh DEST
#
# BIN_SOURCE      directory with the built Rust helpers (default target/release,
#                 or $CARGO_TARGET_DIR/$PROFILE)
# NODE_PLATFORM   bundle the pinned Node runtime for darwin-arm64, darwin-x64,
#                 linux-x64 or linux-arm64 ("host" picks this machine's); unset
#                 uses the Node on PATH at run time
#
# Extension points for later lanes: add runtime files to scripts/package/files,
# and put any other step in scripts/package.d/NAME.sh. Each hook runs from the
# checkout root with DEST as its only argument, in name order, after the copy.
set -eu
dest=${1:?Expected a new destination directory}
root=$(cd "$(dirname "$0")/.." && pwd -P)
cd "$root"
mkdir -m 700 "$dest"
dest=$(cd "$dest" && pwd -P)
bins=${BIN_SOURCE:-${CARGO_TARGET_DIR:-target}/${PROFILE:-release}}

mkdir "$dest/bin"
cp "$bins/browser-relay-core" "$bins/browser-relay-luau" "$dest/bin"
cp scripts/launcher.sh "$dest/bin/browser-relay"
chmod 755 "$dest/bin/browser-relay"
# Marks the directory as a package the installer made and may remove when pruning.
echo 'Made by browser-relay scripts/package.sh. The installer removes this directory when it is no longer current or previous.' >"$dest/.browser-relay-package"
grep -v '^#' scripts/package/files | while IFS= read -r file; do
  [ -n "$file" ] || continue
  mkdir -p "$dest/$(dirname "$file")"
  cp "$file" "$dest/$file"
done

if [ -n "${NODE_PLATFORM:-}" ]; then
  platform=$NODE_PLATFORM
  if [ "$platform" = host ]; then
    case "$(uname -s)-$(uname -m)" in
      Darwin-arm64) platform=darwin-arm64 ;;
      Darwin-x86_64) platform=darwin-x64 ;;
      Linux-x86_64) platform=linux-x64 ;;
      Linux-aarch64 | Linux-arm64) platform=linux-arm64 ;;
      *) echo "No pinned Node for $(uname -s)-$(uname -m)" >&2; exit 1 ;;
    esac
  fi
  pin=$(grep -- "-$platform.tar.gz\$" scripts/package/node.sha256) || {
    echo "No pinned Node for $platform" >&2
    exit 1
  }
  sum=${pin%% *}
  archive=${pin##* }
  cache=${NODE_CACHE:-target/node}
  mkdir -p "$cache"
  if [ ! -f "$cache/$archive" ]; then
    version=${archive#node-}
    curl -fsSL --proto '=https' --retry 3 "https://nodejs.org/dist/${version%%-*}/$archive" -o "$cache/$archive.part"
    mv "$cache/$archive.part" "$cache/$archive"
  fi
  if command -v sha256sum >/dev/null 2>&1; then actual=$(sha256sum <"$cache/$archive"); else actual=$(shasum -a 256 <"$cache/$archive"); fi
  if [ "${actual%% *}" != "$sum" ]; then
    rm -f "$cache/$archive"
    echo "Checksum mismatch for $archive" >&2
    exit 1
  fi
  base=${archive%.tar.gz}
  tar -xzf "$cache/$archive" -C "$dest" "$base/bin/node" "$base/LICENSE"
  mv "$dest/$base/bin/node" "$dest/bin/node"
  mkdir -p "$dest/licenses"
  mv "$dest/$base/LICENSE" "$dest/licenses/node.txt"
  rm -rf "${dest:?}/$base"
fi

(cd "$dest" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund)

for hook in scripts/package.d/*.sh; do
  [ -f "$hook" ] || continue
  sh "$hook" "$dest"
done
