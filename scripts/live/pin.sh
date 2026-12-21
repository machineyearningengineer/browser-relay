#!/bin/sh
# Live check, part 2, on the agent host: an agent pinned to mac-chrome uses
# the Mac's browser, and fails closed when the Mac goes away, even with a
# local browser running.
#   sh scripts/live/pin.sh
set -eu
browser-relay status --session mac-chrome | grep '"identity":"mac-chrome"' || { echo "mac-chrome is not connected"; exit 1; }
browser-relay status | grep '"identity"' || echo "No local default browser; start one with browser-relay up to make this check stronger."
printf 'Stop desk.sh on the Mac (Ctrl-C) or turn off its network, then press Enter. '
read -r _
sleep 2
if out=$(browser-relay status --session mac-chrome 2>&1); then echo "$out"; echo "An offline pin answered"; exit 1; fi
case $out in *'"identity"'*) echo "$out"; echo "An offline pin reached another browser"; exit 1 ;; esac
echo "Passed: $out"
