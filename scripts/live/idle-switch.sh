#!/bin/sh
# Live check: a running service takes a newer install by itself (#76). Run it
# right after installing a newer version, with the service still running, and
# leave the session alone meanwhile: ten quiet minutes start the switch.
#   sh scripts/live/idle-switch.sh [SESSION]
set -eu
session=${1:-default}
status() { browser-relay status --session "$session" 2>/dev/null; }
waiting() { case $(status) in *'"new_build":true'*) return 0 ;; *) return 1 ;; esac; }
waiting || { echo "No newer install is waiting for $session. If it runs a version from before this check, restart it once first"; exit 1; }
before=$(browser-relay devices --session "$session"; browser-relay grants)
policy=$(status | grep -o '"policy":"[a-z]*"')
echo "Waiting for $session to be idle, up to 30 minutes"
n=0
while waiting || ! status >/dev/null; do
  n=$((n + 1))
  [ "$n" -lt 180 ] || { echo "It did not switch. Is a viewer open, or an agent working?"; exit 1; }
  sleep 10
done
# A first start that met a profile still in use would be gone by now.
for _ in 1 2 3 4 5 6; do
  sleep 5
  status >/dev/null || { echo "The first start after the switch did not hold. See the service's log"; exit 1; }
done
[ "$(browser-relay devices --session "$session"; browser-relay grants)" = "$before" ] || { echo "Paired devices or grants changed"; exit 1; }
[ "$(status | grep -o '"policy":"[a-z]*"')" = "$policy" ] || { echo "The action policy setting changed"; exit 1; }
echo "Switched, with its devices, grants and policy. Now check that its log has one line saying a new build is installed and no 'Browser driver exited' after it."
