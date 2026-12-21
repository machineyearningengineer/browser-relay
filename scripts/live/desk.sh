#!/bin/sh
# Live check, part 1, on the Mac: run Chrome on the Mac as the mac-chrome
# Identity and connect it to the agent host. Leave it running, then run
# scripts/live/pin.sh on the agent host.
#   sh scripts/live/desk.sh user@agent-host
set -eu
browser-relay up --session mac-chrome
exec browser-relay duplex --session mac-chrome --ssh "$1"
