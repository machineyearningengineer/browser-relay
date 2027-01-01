#!/bin/sh
# The page reader against the real Kitesurf (reader.test.ts), on Linux with
# podman, after `npm run build` and `cargo build`. The engine runs in a
# throwaway container with no network. The test joins its network namespace, so
# the only pages either can reach are the ones the test serves there.
set -eu
cd "$(dirname "$0")/../.."
image=${KITESURF_IMAGE:-ghcr.io/cloudflare/kitesurf@sha256:1eb607fb2cf06866323eb72e911829c3ca9c682eebea15d3460013e7d5d0ee67}
npx tsc -p tsconfig.test.json
id=$(podman run -d --network none --add-host public.test:127.0.0.1 --add-host inner.test:127.0.0.1 "$image")
trap 'podman rm -f "$id" >/dev/null' EXIT
trap 'exit 1' INT TERM
pid=$(podman inspect -f '{{.State.Pid}}' "$id")
inside() { podman unshare nsenter -t "$pid" -n "$@"; }
tries=0
until inside curl -fsS -m 2 http://127.0.0.1:8787/health; do
  tries=$((tries + 1))
  [ "$tries" -lt 20 ] || exit 1
  sleep 0.5
done
cd dist
inside env BROWSER_RELAY_TEST_KITESURF=ws://127.0.0.1:8787/devtools/browser \
  node --test --test-name-pattern='real Kitesurf' reader.test.js
