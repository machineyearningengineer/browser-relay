#!/usr/bin/env bash
# Fresh-user service test. Creates a Linux user with a systemd user session,
# installs the archive that scripts/archive.sh built in OUT as that user, then
# checks browser-relay up (twice), status, doctor and down, that Identity
# names with __ are refused, and that an offline session fails closed. Set
# BROWSER_RELAY_FULL to a Chromium the test may copy and use. Run it as root on
# a disposable Linux VM only: it creates and deletes a user.
#
#   sudo BROWSER_RELAY_FULL=/path/to/chrome scripts/test-up.sh OUT
set -euo pipefail
[ "$(uname -s)" = Linux ] && [ "$(id -u)" = 0 ] || { echo "Run the service test as root on a disposable Linux VM" >&2; exit 1; }
out=$(cd "${1:?Expected the archive directory}" && pwd -P)
root=$(cd "$(dirname "$0")/.." && pwd -P)
chrome=$(realpath "${BROWSER_RELAY_FULL:?Set BROWSER_RELAY_FULL}")
case "$(uname -m)" in x86_64) platform=linux-x64 ;; *) platform=linux-arm64 ;; esac
user=relay-fresh
fail() { echo "$*" >&2; exit 1; }
id "$user" >/dev/null 2>&1 && { echo "User $user already exists" >&2; exit 1; }

# Everything the new user reads, outside the runner's private home.
work=$(mktemp -d /opt/relay-up.XXXXXX)
cleanup() {
  loginctl disable-linger "$user" 2>/dev/null || true
  loginctl terminate-user "$user" 2>/dev/null || true
  userdel -r "$user" 2>/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT
cp -a "$out" "$work/release"
cp "$root/scripts/install.sh" "$work/install.sh"
cp -a "$(dirname "$chrome")" "$work/chrome"
chmod -R a+rX "$work"
# The userns grant is per path: give it to the copy the service runs.
"$root/scripts/allow-chromium-userns.sh" "$work/chrome/$(basename "$chrome")"

useradd -m -s /bin/sh "$user"
uid=$(id -u "$user")
home=$(getent passwd "$user" | cut -d: -f6)
loginctl enable-linger "$user"
for _ in $(seq 100); do [ -S "/run/user/$uid/systemd/private" ] && break; sleep 0.2; done
[ -S "/run/user/$uid/systemd/private" ] || fail "No systemd user manager for $user"
bus=
[ -S "/run/user/$uid/bus" ] && bus=DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$uid/bus
as() {
  sudo -u "$user" env -i HOME="$home" PATH="$home/.local/bin:/usr/bin:/bin" \
    XDG_RUNTIME_DIR="/run/user/$uid" $bus \
    BROWSER_RELAY_MOCK_KEYCHAIN=1 BROWSER_RELAY_FULL="$work/chrome/$(basename "$chrome")" "$@"
}
as env BROWSER_RELAY_TARBALL="$work/release/browser-relay-$platform.tar.gz" \
  BROWSER_RELAY_SUMS="$work/release/SHA256SUMS.txt" sh "$work/install.sh"
as mkdir -p "$home/.cursor"

# doctor must notice a service manager that hands the user another user's
# directories. GitHub runners do that for real: /etc/environment names the
# runner's own XDG_CONFIG_HOME and XDG_RUNTIME_DIR, and Chromium then aborts.
as systemctl --user set-environment XDG_CONFIG_HOME=/root/.config
report=$(as browser-relay doctor 2>&1 || true)
case $report in *'XDG_CONFIG_HOME=/root/.config, which is not yours'*) ;; *)
    echo "$report"; fail "doctor did not notice a foreign XDG_CONFIG_HOME" ;; esac
# unset-environment cannot drop a value that came from /etc/environment.
as systemctl --user set-environment XDG_CONFIG_HOME="$home/.config" XDG_CACHE_HOME="$home/.cache" \
  XDG_DATA_HOME="$home/.local/share" XDG_STATE_HOME="$home/.local/state" XDG_RUNTIME_DIR="/run/user/$uid"

started=$(as browser-relay up)
echo "$started"
case $started in *'service manager sets'*) fail "up still sees another user's directories" ;; esac
unit=$home/.config/systemd/user/browser-relay-default.service
cat "$unit"
grep -q "^ExecStart=\"$home/.local/bin/browser-relay\" \"serve\"" "$unit" || fail "The unit does not run the stable command"
! grep -q 'versions/' "$unit" || fail "The unit names a versioned path"
grep -q '"browser"' "$home/.cursor/mcp.json" || fail "Cursor was not set up"

status=
for _ in $(seq 60); do
  if status=$(as browser-relay status 2>/dev/null); then break; fi
  sleep 0.5
done
echo "$status"
case $status in *'"identity":"default"'*) ;; *)
    as systemctl --user status browser-relay-default.service || true
    journalctl _UID="$uid" --no-pager -n 30 || true
    as systemctl --user show-environment | grep '^XDG_' || true
    fail "The service did not start" ;;
esac

# Identity names never contain __: the duplex route joins its parts with it.
if out=$(as browser-relay status --session a__b 2>&1); then fail "A name with __ was accepted"; fi
case $out in *'without __'*) ;; *) echo "$out"; fail "A name with __ was not refused clearly" ;; esac

# A session whose browser went away fails closed, even with the default
# browser running: its stale socket answers nothing and nothing else is tried.
node=$home/.local/share/browser-relay/current/bin/node
as mkdir -m 700 -p "$home/.browser-relay/mac"
as "$node" -e 'require("net").createServer().listen(process.argv[1], () => process.exit(0))' "$home/.browser-relay/mac/agent.sock"
[ -S "$home/.browser-relay/mac/agent.sock" ] || fail "Could not leave a stale socket"
if out=$(as browser-relay status --session mac 2>&1); then echo "$out"; fail "An offline session answered"; fi
case $out in *'"identity"'*) echo "$out"; fail "An offline session reached another browser" ;; esac
as rm -r "$home/.browser-relay/mac"

again=$(as browser-relay up)
echo "$again"
case $again in *'unchanged, running'*) ;; *) fail "A second up changed the running service" ;; esac

as browser-relay doctor || fail "doctor found a problem on a fresh install"
as browser-relay doctor | grep -q 'browser-relay-default.service is running' || fail "doctor did not see the service"

as browser-relay down
[ ! -e "$unit" ] || fail "down left the unit"
! as systemctl --user is-active --quiet browser-relay-default.service || fail "down left the service running"
echo "Fresh service test passed"
