#!/usr/bin/env bash
# Fresh-user service test. Creates a Linux user with a systemd user session,
# installs the archive that scripts/archive.sh built in OUT as that user, then
# checks browser-relay up (twice), status, doctor and down, that Identity
# names with __ are refused, that an offline session fails closed, and that
# software devices pair, revoke each other, recover and sign in once on a
# synthetic site through the phone viewer, a sign-in that survives a restart,
# that a risky step waits for a paired device's yes and then happens exactly
# once, that a second device can be added, approve and drive, and does neither
# once it is removed, and that a newer install waits for an agent and a person
# to finish, then keeps the sign-in, pairing, grants and action policy setting. Set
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
site= site2= held= agent=
cleanup() {
  # Background helpers are sudo processes; sudo passes the signal on to node.
  for pid in $site $site2 $held $agent; do kill "$pid" 2>/dev/null || true; done
  loginctl disable-linger "$user" 2>/dev/null || true
  loginctl terminate-user "$user" 2>/dev/null || true
  userdel -r "$user" 2>/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT
cp -a "$out" "$work/release"
cp "$root/scripts/install.sh" "$work/install.sh"
cp "$root/scripts/fresh-device.mjs" "$work/fresh-device.mjs"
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
# as runs a command as the user. Background it with bg, so that $! is the sudo
# process and a kill reaches the command.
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

# A test origin stands in for Tailscale Serve: the devices below send the Host
# and Origin a phone would send through it.
started=$(as env BROWSER_RELAY_PAIR_ORIGIN=https://relay.test browser-relay up)
echo "$started"
case $started in *'service manager sets'*) fail "up still sees another user's directories" ;; esac
unit=$home/.config/systemd/user/browser-relay-default.service
cat "$unit"
grep -q "^ExecStart=\"$home/.local/bin/browser-relay\" \"serve\"" "$unit" || fail "The unit does not run the stable command"
! grep -q 'versions/' "$unit" || fail "The unit names a versioned path"
grep -q '"browser"' "$home/.cursor/mcp.json" || fail "Cursor was not set up"
# Without a terminal up lets no agent in; it prints the command.
case $started in *'browser-relay grant --agent cursor'*) ;; *) fail "up did not say how to let Cursor in" ;; esac
! as browser-relay grants | grep '^cursor ' || fail "up granted an agent without asking"
# #33: with no keyring, the service gets the key that seals generated passwords
# from the service manager, and the key stays private to the user.
grep -Eq '^LoadCredential(Encrypted)?=browser-relay-passwords:' "$unit" || fail "The unit loads no password key"
key=$(ls "$home/.config/browser-relay/"default-passwords.*)
[ "$(stat -c %a%U "$key")" = "600$user" ] || fail "The password key is not private"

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
pid=$(as systemctl --user show -p MainPID --value browser-relay-default.service)
creds=$(tr '\0' '\n' <"/proc/$pid/environ" | sed -n 's/^CREDENTIALS_DIRECTORY=//p')
[ -n "$creds" ] && [ "$(stat -c %s "$creds/browser-relay-passwords")" = 32 ] || fail "The service has no password key"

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

# Pairing. Links and device keys stay in files only the user can read.
case $started in *'Phone viewer: https://relay.test'*) ;; *) fail "up did not publish the phone viewer" ;; esac
port=$(as "$node" -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).port' "$home/.browser-relay/default/view.json")
dev=$home/devices
as mkdir -m 700 "$dev"
device() {
  as env PKG="$home/.local/share/browser-relay/current" ORIGIN=https://relay.test PORT="$port" \
    BROWSER_RELAY_AGENT=fresh-agent "$node" "$work/fresh-device.mjs" "$@"
}
bg() { # OUT ARGS...: run a fresh-device command in the background, output to OUT
  out=$1
  shift
  sudo -u "$user" env -i HOME="$home" PKG="$home/.local/share/browser-relay/current" \
    ORIGIN=https://relay.test PORT="$port" BROWSER_RELAY_AGENT=fresh-agent \
    "$node" "$work/fresh-device.mjs" "$@" > "$out" 2>&1 &
}
pair() {
  as sh -c 'umask 077; browser-relay pair | grep "^https://relay.test/#" > "$1"' _ "$dev/invite-$1" || true
  [ -s "$dev/invite-$1" ] || fail "pair printed no link"
  device pair "$dev/invite-$1" "$dev/key-$1"
}
opened() { # FILE: wait until a held device is connected
  for _ in $(seq 40); do grep -q '^open ' "$1" && return; sleep 0.25; done
  cat "$1"; fail "A paired device could not connect"
}
closed() { # FILE: wait for a held device to be closed as revoked
  for _ in $(seq 40); do grep -q '^closed 4003$' "$1" && return; sleep 0.5; done
  cat "$1"; fail "A revoked device stayed connected"
}
site_port=47999
bg "$dev/site.out" site "$site_port" "$dev/site.log"
site=$!
a=$(pair a)
device spent "$dev/invite-a"
b=$(pair b)
[ "$(device devices "$dev/key-b")" = "$b $a" ] || fail "Device b does not list both devices"
bg "$dev/hold-a" hold "$dev/key-a"
held=$!
opened "$dev/hold-a"
device revoke "$dev/key-b" "$a"
closed "$dev/hold-a"
wait "$held" || true
held=
device rejected "$dev/key-a"
bg "$dev/hold-b" hold "$dev/key-b"
held=$!
opened "$dev/hold-b"
as browser-relay revoke --device "$b"
closed "$dev/hold-b"
wait "$held" || true
held=
device rejected "$dev/key-b"
# Recovery: with every device revoked, the host pairs a new one.
c=$(pair c)
[ "$(device devices "$dev/key-c")" = "$c" ] || fail "Revoked devices are still listed"

# Sign in once by hand through the viewer; the agent then uses the session,
# also after the service restarts.
device signin "$dev/key-c" "http://127.0.0.1:$site_port/" fresh
grep -q '^signed in fresh$' "$dev/site.log" || fail "The site never saw the sign-in"
# A new account enforces grants from the start: no agent gets in until the
# person grants it, and a refused one is told how.
if out=$(device signed "http://127.0.0.1:$site_port/" fresh 2>&1); then fail "An agent without a grant got in"; fi
case $out in *'browser-relay grant --agent'*) ;; *) echo "$out"; fail "An agent without a grant was not told how to get one" ;; esac
as browser-relay grant --agent fresh-agent
device signed "http://127.0.0.1:$site_port/" fresh
as systemctl --user restart browser-relay-default.service
for _ in $(seq 60); do as browser-relay status >/dev/null 2>&1 && break; sleep 0.5; done
device signed "http://127.0.0.1:$site_port/" fresh

# The first risky step. With the action policy on, an agent's submit waits for
# a person: unanswered or refused nothing is sent, allowed it is sent once.
at_terminal() { printf 'y\n' | as script -qec "$1" /dev/null; }
saves() { grep -c '^saved fresh$' "$dev/site.log" || true; }
at_terminal 'browser-relay policy on' || fail "The policy could not be switched on"
bg "$dev/refused" submit "http://127.0.0.1:$site_port/"
held=$!
device answer "$dev/key-c" navigate yes
device asked "$dev/key-c" submit
sleep 5
[ "$(saves)" = 0 ] || fail "The step happened before anyone allowed it"
device answer "$dev/key-c" submit no
wait "$held" || true
grep -q '^failed: .*a person said no' "$dev/refused" || { cat "$dev/refused"; fail "The agent was not told a person said no"; }
sleep 2
[ "$(saves)" = 0 ] || fail "The step happened after a person refused it"
bg "$dev/allowed" submit "http://127.0.0.1:$site_port/"
held=$!
device answer "$dev/key-c" submit yes
wait "$held" || true
held=
grep -q '^done$' "$dev/allowed" || { cat "$dev/allowed"; fail "The allowed step failed"; }
sleep 5
[ "$(saves)" = 1 ] || fail "The allowed step happened $(saves) times, not once"
echo "First risky step passed"

# From one paired device to two. The first stays connected while the second is
# added; both can drive and approve. Removed with a question open, the second
# is cut off and cannot answer it; the first still can. Another port is a new
# site to the policy, though the browser sends it the same sign-in.
bg "$dev/hold-c1" hold "$dev/key-c"
held=$!
opened "$dev/hold-c1"
d=$(pair d)
[ "$(device devices "$dev/key-d")" = "$d $c" ] || fail "The second device does not list both"
device drive "$dev/key-d"
device drive "$dev/key-c"
! grep -q '^closed' "$dev/hold-c1" || fail "Adding a device cut off the first"
kill "$held"; wait "$held" 2>/dev/null || true
site2_port=47998
bg "$dev/site2.out" site "$site2_port" "$dev/site2.log"
site2=$!
bg "$dev/second" submit "http://127.0.0.1:$site2_port/"
held=$!
device answer "$dev/key-d" navigate yes
device asked "$dev/key-d" submit
bg "$dev/hold-d" hold "$dev/key-d"
hold_d=$!
opened "$dev/hold-d"
device revoke "$dev/key-c" "$d"
closed "$dev/hold-d"
wait "$hold_d" || true
device rejected "$dev/key-d"
! grep -q '^saved' "$dev/site2.log" || fail "The step happened without a yes"
device answer "$dev/key-c" submit yes
wait "$held" || true
held=
grep -q '^done$' "$dev/second" || { cat "$dev/second"; fail "The first device's yes did not count"; }
sleep 2
[ "$(grep -c '^saved fresh$' "$dev/site2.log")" = 1 ] || fail "The step did not happen exactly once"
device drive "$dev/key-c"
[ "$(device devices "$dev/key-c")" = "$c" ] || fail "The removed device is still listed"
kill "$site2"; wait "$site2" 2>/dev/null || true
site2=
echo "Second device passed"

# A newer install, made by the installer a person would run, while an agent
# works and then a person watches. The service takes it only once both are done.
main_pid() { as systemctl --user show -p MainPID --value browser-relay-default.service; }
restarts() { as systemctl --user show -p NRestarts --value browser-relay-default.service; }
answering() { for _ in $(seq 60); do as browser-relay status >/dev/null 2>&1 && return; sleep 0.5; done; fail "The service does not answer"; }

# Something else holds the phone viewer's port as the service starts: the
# browser still runs, status and doctor say so, a stop is prompt, and the
# viewer starts once the port is free.
listening() { [ -n "$(ss -Hltn "sport = :$port")" ]; }
state() { as systemctl --user show -p "$1" --value browser-relay-default.service; }
as systemctl --user stop browser-relay-default.service
bg "$dev/taken.out" site "$port" "$dev/taken.log"
held=$!
for _ in $(seq 40); do listening && break; sleep 0.25; done
as systemctl --user start browser-relay-default.service
answering
case $(as browser-relay status 2>&1) in *"Phone viewer is not listening: port $port is in use"*) ;; *) fail "status did not say the phone viewer is not listening" ;; esac
if report=$(as browser-relay doctor); then fail "doctor passed without a phone viewer"; fi
case $report in *"phone viewer is not listening: port $port is in use"*) ;; *) echo "$report"; fail "doctor did not say the phone viewer is not listening" ;; esac
as timeout 10 systemctl --user stop browser-relay-default.service || fail "The service did not stop while its viewer waited"
[ "$(state Result)" = success ] || fail "The service did not stop cleanly while its viewer waited"
as systemctl --user start browser-relay-default.service
answering
before=$(main_pid)
count=$(restarts)
sleep 5
kill "$held"; wait "$held" 2>/dev/null || true
held=
for _ in $(seq 80); do listening && break; sleep 0.5; done
[ "$(device devices "$dev/key-c")" = "$c" ] || fail "The phone viewer did not start once its port was free"
[ "$(main_pid)" = "$before" ] && [ "$(restarts)" = "$count" ] || fail "The service restarted over its phone viewer's port"
case $(as browser-relay status 2>&1) in *'not listening'*) fail "status still says the phone viewer is not listening" ;; esac
echo "Phone viewer port passed"

mkdir "$work/next" "$work/next-release"
tar -xzf "$work/release/browser-relay-$platform.tar.gz" -C "$work/next"
sed -i 's/"version": "[^"]*"/"version": "99.0.0"/' "$work/next/browser-relay/package.json"
tar -czf "$work/next-release/browser-relay-$platform.tar.gz" -C "$work/next" browser-relay
(cd "$work/next-release" && sha256sum "browser-relay-$platform.tar.gz" > SHA256SUMS.txt)
chmod -R a+rX "$work/next-release"
# The service looks for a newer install every $idle seconds and takes it after
# $idle seconds without use, so a wrong switch shows within twice that.
idle=5
unmoved=$((2 * idle + 2))
as systemctl --user set-environment BROWSER_RELAY_IDLE_SECONDS=$idle
as systemctl --user restart browser-relay-default.service
answering
before=$(main_pid)
count=$(restarts)
bg "$dev/busy" busy "$dev/finish"
held=$!
for _ in $(seq 40); do grep -q '^working$' "$dev/busy" && break; sleep 0.25; done
as env BROWSER_RELAY_TARBALL="$work/next-release/browser-relay-$platform.tar.gz" \
  BROWSER_RELAY_SUMS="$work/next-release/SHA256SUMS.txt" sh "$work/install.sh"
[ "$(as browser-relay --version)" = "browser-relay 99.0.0" ] || fail "The newer install is not in use"
sleep "$unmoved"
# The person arrives before the agent leaves, so the session is never unused.
agent=$held
bg "$dev/hold-c" hold "$dev/key-c"
held=$!
opened "$dev/hold-c"
as touch "$dev/finish"
wait "$agent" || { cat "$dev/busy"; fail "The agent was cut off"; }
sleep "$unmoved"
case $(as browser-relay status 2>&1) in *'a newer Browser Relay is installed'*) ;; *) fail "status did not say that a newer install waits" ;; esac
case $(as browser-relay doctor 2>&1 || true) in *'Session default: a newer Browser Relay is installed'*) ;; *) fail "doctor did not say that a newer install waits" ;; esac
[ "$(main_pid)" = "$before" ] || fail "The upgrade did not wait for the agent and the person"
kill "$held"; wait "$held" 2>/dev/null || true
held=
for _ in $(seq 90); do
  now=$(main_pid)
  [ "$now" != "$before" ] && [ "$now" != 0 ] && break
  sleep 0.5
done
[ "$now" != "$before" ] && [ "$now" != 0 ] || fail "The service never took the newer install"
answering
sleep 3
case $(readlink "/proc/$(main_pid)/exe") in */versions/99.0.0/*) ;; *) fail "The service does not run the newer install" ;; esac
[ "$(restarts)" = $((count + 1)) ] || {
  journalctl _UID="$uid" --no-pager -n 40
  fail "The first start after the switch did not hold"
}
case $(as browser-relay status 2>/dev/null) in *'"policy":"enforced"'*) ;; *) fail "The upgrade lost the action policy setting" ;; esac
[ "$(device devices "$dev/key-c")" = "$c" ] || fail "The upgrade lost the pairing"
as browser-relay grants | grep -q '^fresh-agent .*  live  ' || fail "The upgrade lost the grant"
at_terminal 'browser-relay policy off' || fail "The policy could not be switched off"
device signed "http://127.0.0.1:$site_port/" fresh
echo "Idle upgrade passed"
kill "$site"; wait "$site" 2>/dev/null || true
site=

again=$(as browser-relay up)
echo "$again"
case $again in *'unchanged, running'*) ;; *) fail "A second up changed the running service" ;; esac

# At a terminal it asks once about the agents it sets up, and yes lets them in.
as rm "$home/.cursor/mcp.json"
printf 'y\n' | as script -qec 'browser-relay up' /dev/null | grep -v '#' || fail "up failed at a terminal"
as browser-relay grants | grep -q '^cursor  act,observe  .*  live  ' || fail "A yes at the terminal did not let Cursor in"

as browser-relay doctor || fail "doctor found a problem on a fresh install"
as browser-relay doctor | grep -q 'browser-relay-default.service is running' || fail "doctor did not see the service"

# With another address the running service has no viewer yet: no pairing until
# it starts again.
moved=$(as env BROWSER_RELAY_PAIR_ORIGIN=https://moved.test browser-relay up)
case $moved in *'Pair a device'*) echo "$moved"; fail "up offered pairing before the viewer started" ;; esac
if as browser-relay pair >/dev/null 2>&1; then fail "pair offered pairing before the viewer started"; fi
as browser-relay down
as browser-relay up
offered=
for _ in $(seq 60); do offered=$(as browser-relay pair 2>/dev/null) && listening && break; sleep 0.5; done
case $offered in *'https://moved.test/#'*) ;; *) fail "pair did not offer pairing once the viewer had started" ;; esac
echo "Changed phone address passed"

as browser-relay down
[ ! -e "$unit" ] || fail "down left the unit"
! as systemctl --user is-active --quiet browser-relay-default.service || fail "down left the service running"
echo "Fresh service test passed"
