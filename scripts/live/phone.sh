#!/bin/sh
# Live check: pair a real phone over Tailscale Serve, revoke it, pair again.
# Needs Tailscale with HTTPS certificates enabled for the tailnet. Do not
# share a screenshot of the QR: it pairs whoever scans it.
#   sh scripts/live/phone.sh
set -eu
browser-relay up
browser-relay doctor | grep 'Phone viewer: https://' || { echo "No phone address; see browser-relay doctor"; exit 1; }
tailscale serve status
before=$(browser-relay devices | wc -l)
browser-relay pair
printf 'Scan the QR on the phone, tap the page to take control, hand back, then press Enter. '
read -r _
[ "$(browser-relay devices | wc -l)" -gt "$before" ] || { echo "No new device"; exit 1; }
browser-relay devices
printf 'On the phone, open the device list from the phone icon and revoke this phone. Press Enter. '
read -r _
[ "$(browser-relay devices | wc -l)" -eq "$before" ] || { echo "The phone is still paired"; exit 1; }
echo "Reload the viewer on the phone: it must say it is not paired. Then pair again:"
browser-relay pair
