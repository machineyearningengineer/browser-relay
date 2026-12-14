#!/bin/sh
# Build outside the checkout so Node cannot resolve development dependencies.
set -eu
dest=${1:?Expected a new destination directory}
mkdir -m 700 "$dest"
mkdir "$dest/bin" "$dest/dist" "$dest/dist/auth"
cp package.json package-lock.json "$dest"
cp "${CARGO_TARGET_DIR:-target}/${PROFILE:-release}"/browser-relay-core "${CARGO_TARGET_DIR:-target}/${PROFILE:-release}"/browser-relay-luau "$dest/bin"
for module in cdp cli client direct events media pipe protocol relay sdk terminal view viewer; do
  cp "dist/$module.js" "dist/$module.d.ts" "$dest/dist"
done
cp dist/viewer.html "$dest/dist"
cp dist/auth/approval.js dist/auth/client.js "$dest/dist/auth"
cd "$dest"
npm ci --omit=dev --ignore-scripts --no-audit --no-fund
