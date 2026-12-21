#!/bin/sh
# Opt-in live check, part 2, on the agent host: an agent pinned to mac-chrome
# uses the Mac's browser, and fails closed when the Mac goes away, even with
# the desk's own browser, LOCAL (default jobs), running.
#   sh scripts/live/pin.sh [LOCAL]
set -eu
own=${1:-jobs}
browser-relay status --session mac-chrome | grep '"identity":"mac-chrome"' || { echo "mac-chrome is not connected"; exit 1; }
local=no
if browser-relay status --session "$own" | grep '"identity"'; then local=yes; else echo "The desk browser $own is not running; start it to make this check stronger."; fi
printf 'Stop mac-chrome.sh on the Mac (Ctrl-C) or turn off its network, then press Enter. '
read -r _
sleep 2
if out=$(browser-relay status --session mac-chrome 2>&1); then echo "$out"; echo "An offline pin answered"; exit 1; fi
case $out in *'"identity"'*) echo "$out"; echo "An offline pin reached another browser"; exit 1 ;; esac
[ -n "$out" ] || { echo "The offline pin failed without saying why"; exit 1; }
if [ $local = yes ]; then browser-relay status --session "$own" | grep -q '"identity"' || { echo "The local browser stopped answering too, so this proves nothing"; exit 1; }; fi
echo "Passed: $out"
