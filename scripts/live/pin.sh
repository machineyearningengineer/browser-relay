#!/bin/sh
# Opt-in live check, part 2, on the agent host: an agent pinned to mac-chrome
# reaches the Mac's browser through Job Harness, and fails closed when the Mac
# goes away, while the desk's own browser, OWN (default jobs), keeps running.
# It selects mac-chrome per agent (jh browser mcp --browser), so the host's
# pin stays as it is.
#   sh scripts/live/pin.sh [OWN]
set -eu
own=${1:-jobs}
jh=${JH:-jh}
fail() { printf '%s\n' "$@"; exit 1; }
pinned() {
  printf '%s\n' \
    '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_status","arguments":{}}}' \
    '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"browser_status","arguments":{}}}' |
    "$jh" browser mcp --browser mac-chrome 2>&1
}
desk() {
  s=$(browser-relay status --session "$own" 2>&1) || fail "$s" "The desk browser $own is not answering"
  case $s in *"\"identity\":\"$own\""*) ;; *) fail "$s" "$own does not report its identity" ;; esac
  [ ! -e "$HOME/.browser-relay/$own/duplex" ] || fail "$own is published from another host, not the desk's own browser"
}
s=$(BROWSER_RELAY_AGENT=job-harness-watch browser-relay status --session mac-chrome 2>&1) || fail "$s" "mac-chrome is not connected"
case $s in *'"identity":"mac-chrome"'*) ;; *) fail "$s" "mac-chrome does not report its identity" ;; esac
p=$(pinned) || fail "$p" "jh browser mcp failed"
case $p in *'\"identity\":\"mac-chrome\"'*) ;; *) fail "$p" "A pinned agent does not reach mac-chrome" ;; esac
desk
printf 'Stop mac-chrome.sh on the Mac (Ctrl-C) or turn off its network, then press Enter. '
read -r _
sleep 2
if out=$(BROWSER_RELAY_AGENT=job-harness-watch browser-relay status --session mac-chrome 2>&1); then fail "$out" "An offline pin answered"; fi
case $out in *'"identity"'*) fail "$out" "An offline pin reached another browser" ;; esac
[ -n "$out" ] || fail "The offline pin failed without saying why"
p=$(pinned) || true
case $p in *'\"identity\":\"'*) fail "$p" "A pinned agent reached a browser with the Mac away" ;; esac
desk
echo "Passed: $out"
