#!/usr/bin/env bash
# An ephemeral Linux home keeps the test CA out of the user's trust stores.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
temp=$(mktemp -d)
trap 'rm -rf "$temp"' EXIT
export PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}"
export HOME="$temp" NODE_EXTRA_CA_CERTS="$temp/ca.crt" RELAY_TEST_HTTPS=1
unset BROWSER_RELAY_TEST_ORIGIN XDG_CONFIG_HOME XDG_DATA_HOME
cd "$temp"
mkdir -p .pki/nssdb .local/share/pki/nssdb
umask 077
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 -subj '/CN=Fixture CA' -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign' -keyout ca.key -out ca.crt 2>/dev/null
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj '/CN=localhost' -keyout site.key -out site.csr 2>/dev/null
printf 'subjectAltName=DNS:localhost\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n' > ext.cnf
openssl x509 -req -in site.csr -CA ca.crt -CAkey ca.key -CAcreateserial -out site.crt -days 1 -extfile ext.cnf
for db in .pki/nssdb .local/share/pki/nssdb; do
certutil -N -d "sql:$PWD/$db" --empty-password
certutil -A -d "sql:$PWD/$db" -n "fixture" -t "C,," -i ca.crt
done

cd "$root/dist"
node --test --test-timeout=60000 approval.test.js
