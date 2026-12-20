#!/bin/sh
# Installed as bin/browser-relay. Follows links back to the install, then runs
# the bundled Node when the package has one, else the Node on PATH.
self=$0
case $self in */*) ;; *) self=$(command -v -- "$self") ;; esac
while [ -L "$self" ]; do
  link=$(readlink "$self")
  case $link in /*) self=$link ;; *) self=${self%/*}/$link ;; esac
done
root=$(cd "${self%/*}/.." && pwd -P)
node=$root/bin/node
if [ ! -x "$node" ]; then
  node=$(command -v node) || {
    echo 'browser-relay: Node.js 22.13 or newer is required' >&2
    exit 1
  }
fi
exec "$node" "$root/dist/cli.js" "$@"
