#!/bin/sh
# Lane S2: ship the seam contract's generated validators and decoding stages
# (latch docs/SEAM.md, Packaging), with their licence files, so an installed
# Relay decodes seam messages with no source checkout. check-fixtures.mjs
# runs them against a fixture directory: node seam/v1/ts/check-fixtures.mjs DIR
set -eu
dest=${1:?Expected the package directory}
src=seam/v1/ts
mkdir -p "$dest/$src/validate"
cp seam/LICENSE-MIT seam/LICENSE-APACHE "$dest/seam/"
for f in decode.mjs decode.d.mts pairing.mjs pairing.d.mts validate.mjs check-fixtures.mjs types.ts; do
  cp "$src/$f" "$dest/$src/$f"
done
cp "$src"/validate/*.mjs "$dest/$src/validate/"
