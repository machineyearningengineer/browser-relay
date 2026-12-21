#!/bin/sh
# Live check: publish a release and its Homebrew formula. Pushing the tag runs
# .github/workflows/release.yml, which builds and publishes the archives. Then
# this renders the formula into a checkout of the tap for you to review and push.
#   sh scripts/live/publish.sh v0.1.0 ~/src/homebrew-tap
set -eu
version=$1 tap=$2
root=$(cd "$(dirname "$0")/../.." && pwd -P)
repo=machineyearningengineer/browser-relay
[ "$(jq -r .version "$root/package.json")" = "${version#v}" ] || { echo "package.json is not $version"; exit 1; }
printf 'Push tag %s from %s? [y/N] ' "$version" "$(git -C "$root" rev-parse --short HEAD)"
read -r ok
[ "$ok" = y ] || exit 1
git -C "$root" tag "$version" && git -C "$root" push origin "$version"
sha=$(git -C "$root" rev-parse "$version^{commit}")
run=
for _ in $(seq 60); do
  run=$(gh run list -R "$repo" --workflow release.yml --commit "$sha" --event push --limit 1 --json databaseId -q '.[0].databaseId')
  [ -n "$run" ] && break
  sleep 5
done
[ -n "$run" ] || { echo "No release run started for $version"; exit 1; }
gh run watch -R "$repo" --exit-status "$run" || { echo "The release run failed"; exit 1; }
dir=$(mktemp -d)
gh release download "$version" -R "$repo" -p SHA256SUMS.txt -D "$dir"
mkdir -p "$tap/Formula"
sh "$root/scripts/render-homebrew-formula.sh" "$version" "$dir/SHA256SUMS.txt" > "$tap/Formula/browser-relay.rb"
rm -r "$dir"
git -C "$tap" diff
echo "Review, then commit and push the tap. Then check: brew install machineyearningengineer/tap/browser-relay"
