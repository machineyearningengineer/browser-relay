#!/usr/bin/env bash
# CI only. On Ubuntu 24.04 only profiled executables can create user namespaces.
# Limit the grant to the two pinned Chromium binaries on this disposable VM.
set -euo pipefail
if [[ $(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null) == 1 ]]; then
  for binary in chrome chrome-headless-shell; do
    exe=$(realpath "bin/$binary")
    test -x "$exe"
    sudo apparmor_parser -r <<PROFILE
abi <abi/4.0>,
profile relay-$binary "$exe" flags=(unconfined) {
  userns,
}
PROFILE
  done
fi
