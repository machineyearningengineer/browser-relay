#!/bin/sh
# Lane F1: ship the login sync extension, unpacked, with the site recipes the
# host checks logins against. Both come from one build, so they agree.
set -eu
dest=${1:?Expected the package directory}
test -f dist/login-sync/manifest.json
mkdir -p "$dest/dist/login-sync" "$dest/recipes"
cp dist/login-sync/manifest.json dist/login-sync/*.html dist/login-sync/*.js "$dest/dist/login-sync/"
for f in recipes/*.json; do
  if [ -f "$f" ]; then cp "$f" "$dest/recipes/"; fi
done
