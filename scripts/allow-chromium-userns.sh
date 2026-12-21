#!/usr/bin/env bash
# CI only. On Ubuntu 24.04 only profiled executables can create user namespaces.
# Limit the grant to the pinned Chromium binaries on this disposable VM, or to
# the executables named as arguments.
set -euo pipefail
if [[ $(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null) == 1 ]]; then
  [ $# -gt 0 ] || set -- bin/chrome bin/chrome-headless-shell
  for path in "$@"; do
    exe=$(realpath "$path")
    test -x "$exe"
    # One profile per path, so a later grant never replaces an earlier one.
    name=relay-$(basename "$exe")-$(printf %s "$exe" | cksum | cut -d' ' -f1)
    sudo apparmor_parser -r <<PROFILE
abi <abi/4.0>,
profile $name "$exe" flags=(unconfined) {
  userns,
}
PROFILE
  done
fi
