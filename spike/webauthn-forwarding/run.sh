#!/bin/sh
# Inside the container. POLICY=none skips the policy file. VIEWER overrides the viewer URL.
set -e
cd /spike
grep -q viewer.test /etc/hosts || echo "127.0.0.1 rp.test viewer.test other.test" >> /etc/hosts
mkdir -p /root/.pki/nssdb
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 -subj '/CN=Spike CA' -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign' -keyout ca.key -out ca.crt 2>/dev/null
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj '/CN=rp.test' -keyout site.key -out site.csr 2>/dev/null
printf 'subjectAltName=DNS:rp.test,DNS:viewer.test,DNS:other.test\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n' > ext.cnf
openssl x509 -req -in site.csr -CA ca.crt -CAkey ca.key -CAcreateserial -out site.crt -days 1 -extfile ext.cnf 2>/dev/null
[ -f /root/.pki/nssdb/cert9.db ] || certutil -N -d sql:/root/.pki/nssdb --empty-password
certutil -A -d sql:/root/.pki/nssdb -n spike -t C,, -i ca.crt
export NODE_EXTRA_CA_CERTS=/spike/ca.crt
PD="/etc/chromium/policies/managed /etc/opt/chrome/policies/managed /etc/opt/chrome_for_testing/policies/managed"; for d in $PD; do mkdir -p $d; rm -f $d/webauthn.json; done
if [ "$POLICY" = none ]; then :
else D='{"WebAuthenticationRemoteDesktopAllowedOrigins":["https://viewer.test:8443"]}'; for d in $PD; do echo "${POLICY_JSON:-$D}" > $d/webauthn.json; done; fi
cat /etc/chromium/policies/managed/webauthn.json 2>/dev/null || echo "(no policy file)"
node server.mjs > server.log 2>&1 & SRV=$!
F="--headless=new --no-sandbox --disable-dev-shm-usage --no-first-run --host-resolver-rules=MAP\ *.test\ 127.0.0.1"
rm -rf /tmp/viewer /tmp/agent
${CHROME:-chromium} --headless=new --no-sandbox --disable-dev-shm-usage --no-first-run "--host-resolver-rules=MAP *.test 127.0.0.1" --user-data-dir=/tmp/viewer $VIEWER_FLAGS --remote-debugging-port=9223 about:blank > viewer.log 2>&1 & V=$!
${CHROME:-chromium} --headless=new --no-sandbox --disable-dev-shm-usage --no-first-run "--host-resolver-rules=MAP *.test 127.0.0.1" --user-data-dir=/tmp/agent --remote-debugging-port=9222 --load-extension=/spike/ext --disable-extensions-except=/spike/ext about:blank > agent.log 2>&1 & A=$!
sleep 3
timeout 120 node --experimental-websocket driver.mjs 2>&1 || echo "driver exit $?"
kill $A $V $SRV 2>/dev/null || true
