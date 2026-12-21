#!/bin/sh
# Live check on the desk (the agent host): its agents use the desk's own
# browser, SESSION (default jobs), not a browser published from another host.
# Pinning mac-chrome is opt-in; check that with mac-chrome.sh and pin.sh.
# It starts, stops and pins nothing.
#   sh scripts/live/desk.sh [SESSION]
set -eu
name=${1:-jobs}
jh=${JH:-jh}
status=$(browser-relay status --session "$name" 2>&1) || { echo "$status"; echo "The desk browser $name is not running"; exit 1; }
case $status in *"\"identity\":\"$name\""*) ;; *) echo "$status"; echo "$name does not report its identity"; exit 1 ;; esac
[ ! -e "$HOME/.browser-relay/$name/duplex" ] || { echo "$name is published here from another host, not the desk's own browser"; exit 1; }
# What a desk agent gets: jh browser mcp follows this host's pin, else jobs.
# Ask by Relay's current and older status names; the unknown one errors.
out=$(printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_status","arguments":{}}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"browser_status","arguments":{}}}' |
  "$jh" browser mcp 2>&1) || { echo "$out"; echo "jh browser mcp failed"; exit 1; }
case $out in
  *"\\\"identity\\\":\\\"$name\\\""*) ;;
  *'\"identity\":\"'*) echo "$out"; echo "Desk agents are pinned to another browser; jh browser pin unpins"; exit 1 ;;
  *) echo "$out"; echo "jh browser mcp did not reach a browser"; exit 1 ;;
esac
echo "Passed: the desk's agents use its own browser, $name."
