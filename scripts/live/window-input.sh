#!/bin/sh
# Live check (#128): can macOS tell Relay that a person is using a window
# directly? It reads how long ago the last key or click was and which app is in
# front, while you type and click. It installs nothing and changes no setting.
# It posts input only if you say yes: three presses of Shift.
# Open APP first (default TextEdit, with an empty document), then run this in
# a terminal window on the Mac itself, not over SSH.
#   sh scripts/live/window-input.sh [APP]
set -eu
[ "$(uname -s)" = Darwin ] || { echo "Run this on a Mac"; exit 1; }
[ -z "${SSH_CONNECTION:-}" ] || { echo "Run this in a terminal window on the Mac, not over SSH"; exit 1; }
app=${1:-TextEdit}
# States and types from CGEventTypes.h, as numbers: JavaScript has no
# kCGAnyInputEventType, and undefined reads as event type 0 without an error.
js='
ObjC.import("AppKit"); ObjC.import("CoreGraphics");
const SESSION = 0, HID = 1;                  // kCGEventSourceStateCombinedSessionState, ...HIDSystemState
const ANY = 0xffffffff, CLICK = 1, KEY = 10, SHIFT = 12; // any input, LeftMouseDown, KeyDown, FlagsChanged
const idle = (state, ...types) => Math.round(1000 * Math.min(...types.map(t => $.CGEventSourceSecondsSinceLastEventType(state, t))));
function run([mode]) {
  if (mode === "read") {                     // time, idle ms, front app; reads only
    const front = $.NSWorkspace.sharedWorkspace.frontmostApplication;
    return [Date.now(), idle(HID, ANY), idle(HID, KEY, CLICK), idle(SESSION, KEY, CLICK),
      front.processIdentifier, ObjC.unwrap(front.localizedName)].join(" ");
  }
  if (mode === "access")                     // asks nothing: the CGRequest... calls would prompt
    return [$.CGPreflightListenEventAccess(), $.CGPreflightPostEventAccess()].map(Boolean).join(" ");
  if (mode !== "post") throw new Error("unknown mode");
  const ways = [["HID tap, HID source", 0, HID], ["HID tap, no source", 0, null], ["session tap, session source", 1, SESSION]];
  return ways.map(([name, tap, state]) => {
    for (let n = 0; idle(HID, ANY) < 3000 || idle(SESSION, ANY) < 3000; n++) {
      if (n > 100) throw new Error("The keyboard and mouse were never quiet for 3 seconds");
      delay(0.2);
    }
    const source = state === null ? $() : $.CGEventSourceCreate(state);
    const down = $.CGEventCreateKeyboardEvent(source, 56, true), up = $.CGEventCreateKeyboardEvent(source, 56, false);
    $.CGEventPost(tap, down); $.CGEventPost(tap, up);
    delay(0.3);
    const hid = idle(HID, SHIFT) < 2000, session = idle(SESSION, SHIFT) < 2000;
    return "  " + name + ": " + (hid ? "counts" : session ? "does not count" : "not settled, the event did not arrive");
  }).join("\n");
}'
probe() { osascript -l JavaScript -e "$js" "$1"; }
fail() { printf '%s\n' "$@"; exit 1; }
yes() { printf '%s [y/N] ' "$1"; read -r ok; [ "$ok" = y ] || [ "$ok" = Y ]; }
read_now() {
  out=$(probe read) || fail "macOS did not answer"
  read -r now any hid session pid name <<EOF
$out
EOF
}
# Look N times. Input counts for an app only if it came after the last look and
# the app was in front both times, so the click that switches apps is left out.
target=
watch() {
  n=$1 in_hid=0 in_session=0 elsewhere=0
  read_now
  while [ "$n" -gt 0 ] && [ "$in_hid" -lt 3 ] && [ "$in_session" -lt 6 ]; do
    n=$((n - 1)) last=$now before=$pid
    sleep 0.4
    read_now
    [ -n "$target" ] || [ "$name" != "$app" ] || target=$pid
    [ "$pid" = "$before" ] || continue
    gap=$((now - last))
    if [ "$pid" = "$target" ]; then
      [ "$hid" -ge "$gap" ] || in_hid=$((in_hid + 1))
      [ "$session" -ge "$gap" ] || in_session=$((in_session + 1))
    elif [ "$hid" -lt "$gap" ]; then
      elsewhere=$((elsewhere + 1))
    fi
  done
}

read_now
terminal=$name
[ "$terminal" != "$app" ] || fail "$app is this terminal. Name another app: sh scripts/live/window-input.sh TextEdit"
echo "1. Last input $any ms ago. In front: $name (process $pid)."
if yes "Did macOS show a permission window?"; then
  permission="macOS asked for one"
else
  access=$(probe access) || fail "macOS did not say which permissions this terminal has"
  case $access in
    "false false") permission="none needed" ;;
    *) permission="not settled: no window, but $terminal already has access. Rerun from a terminal without Accessibility or Input Monitoring" ;;
  esac
fi

echo "2. Click into $app and keep typing there until this says seen (up to 30 seconds)."
watch 50
[ -n "$target" ] || fail "$app never came to the front. Is that its name in the menu bar?"
[ "$in_hid" -ge 3 ] || fail "Input in $app was not seen (hardware state $in_hid times, session state $in_session times)"
echo "   Seen in $app."

printf '3. Leave %s open. Come back here, press Enter, then keep clicking in this window for 10 seconds. ' "$app"
read -r _
watch 16
[ "$in_hid" = 0 ] || fail "Input here was counted for $app"
[ "$elsewhere" -ge 3 ] || fail "Your clicks here were not seen, so this proves nothing. Run it again"
echo "   Seen here, and not counted for $app."

posted="not tried"
if yes "4. May this script press Shift three times itself?"; then
  access=$(probe access) || fail "macOS did not say which permissions this terminal has"
  case $access in
    *" true")
      echo "   Hands off the keyboard and mouse for about 12 seconds."
      result=$(probe post) || fail "Could not finish posting. If Shift seems stuck, tap it once"
      posted="
$result" ;;
    *)
      posted="not settled: macOS does not let $terminal post input without the Accessibility permission"
      echo "   macOS refuses: $terminal has no Accessibility permission. To settle this, allow it in System Settings, rerun, then take it away again." ;;
  esac
fi

shared="not tried"
if yes "5. Optional: are you ready to control this Mac by screen sharing from another device?"; then
  echo "   From the other device only, click into $app and keep typing there (up to 60 seconds)."
  watch 100
  if [ "$in_hid" -ge 3 ]; then shared="counts"
  elif [ "$in_hid" = 0 ] && [ "$in_session" -ge 3 ]; then shared="does not count"
  else shared="not settled (hardware state $in_hid times, session state $in_session times)"; fi
  echo "   Input over screen sharing: $shared"
fi

cat <<EOF

Done. Paste this into #128:

macOS $(sw_vers -productVersion), run from $terminal, tried with $app
- Permission to read idle time and the front app: $permission
- A person's keys and clicks in $app: seen
- Use of another app: not counted for $app
- Shift pressed by another program: $posted
- Typing over screen sharing: $shared
EOF
