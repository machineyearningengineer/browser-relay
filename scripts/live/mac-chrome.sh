#!/bin/sh
# Opt-in live check, part 1, on the Mac: run Chrome on the Mac as the
# mac-chrome Identity and connect it to the agent host. The desk's agents use
# their own browser by default (scripts/live/desk.sh); mac-chrome is a pin a
# person chooses. Leave this running, then run scripts/live/pin.sh on the
# agent host.
#   sh scripts/live/mac-chrome.sh user@agent-host
set -eu
browser-relay up --session mac-chrome
# up returns before the browser is listening; duplex needs its socket.
for _ in $(seq 60); do browser-relay status --session mac-chrome >/dev/null 2>&1 && break; sleep 0.5; done
browser-relay status --session mac-chrome | grep -q '"identity":"mac-chrome"' || { echo "mac-chrome did not start"; exit 1; }
exec browser-relay duplex --session mac-chrome --ssh "$1" --agent job-harness --agent job-harness-watch
