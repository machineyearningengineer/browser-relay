import https from 'node:https'; import fs from 'node:fs'; import crypto from 'node:crypto';
const queue = [], responses = new Map(), logs = [], store = {}; let hold = false;
const log = (o) => { logs.push(o); console.log(JSON.stringify(o)); };
const page = (f) => fs.readFileSync(new URL(f, import.meta.url));
const body = (req) => new Promise((ok) => { let d = ''; req.on('data', (c) => d += c); req.on('end', () => ok(d ? JSON.parse(d) : {})); });
const b64u = (s) => Buffer.from(s, 'base64url');
https.createServer({ key: fs.readFileSync('/spike/site.key'), cert: fs.readFileSync('/spike/site.crt') }, async (req, res) => {
  const u = new URL(req.url, 'https://' + req.headers.host), host = u.hostname;
  const json = (code, o) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(o === undefined ? '' : JSON.stringify(o)); };
  if (u.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(page(host === 'rp.test' ? 'rp.html' : 'viewer.html')); }
  if (u.pathname === '/bridge/log') { log(await body(req)); return json(200, {}); }
  if (u.pathname === '/bridge/logs') return json(200, logs);
  if (u.pathname === '/bridge/hold') { hold = u.searchParams.get('on') === '1'; return json(200, { hold }); }
  if (u.pathname === '/bridge/request') { queue.push(await body(req)); return json(200, {}); }
  if (u.pathname === '/bridge/next') { if (hold || !queue.length) return json(204); return json(200, queue.shift()); }
  if (u.pathname === '/bridge/response' && req.method === 'POST') { const b = await body(req); responses.set(b.requestId, b); return json(200, {}); }
  if (u.pathname === '/bridge/response') { const id = Number(u.searchParams.get('requestId')); for (let i = 0; i < 50 && !responses.has(id); i++) await new Promise((r) => setTimeout(r, 100)); if (!responses.has(id)) return json(204); const r = responses.get(id); responses.delete(id); return json(200, r); }
  if (u.pathname === '/bridge/cancel') { const { requestId } = await body(req); const i = queue.findIndex((q) => q.requestId === requestId); if (i >= 0) queue.splice(i, 1); responses.set(requestId, { cancelled: true }); return json(200, {}); }
  if (u.pathname === '/rp/challenge') { store.challenge = crypto.randomBytes(32).toString('base64url'); return json(200, { challenge: store.challenge }); }
  if (u.pathname === '/rp/register') { const c = await body(req); store.cred = { id: c.id, publicKey: c.response.publicKey, alg: c.response.publicKeyAlgorithm }; const cd = JSON.parse(b64u(c.response.clientDataJSON)); log({ from: 'rp', m: 'register', clientData: cd }); return json(200, { ok: cd.origin === 'https://rp.test:8443' && cd.type === 'webauthn.create' && cd.challenge === store.challenge, clientData: cd }); }
  if (u.pathname === '/rp/verify') {
    const a = await body(req); const cdRaw = b64u(a.response.clientDataJSON), cd = JSON.parse(cdRaw), ad = b64u(a.response.authenticatorData);
    const key = crypto.createPublicKey({ key: b64u(store.cred.publicKey), format: 'der', type: 'spki' });
    const sigOk = crypto.verify('sha256', Buffer.concat([ad, crypto.createHash('sha256').update(cdRaw).digest()]), key, b64u(a.response.signature));
    const rpIdHashOk = ad.subarray(0, 32).equals(crypto.createHash('sha256').update('rp.test').digest());
    const r = { sigOk, rpIdHashOk, idOk: a.id === store.cred.id, originOk: cd.origin === 'https://rp.test:8443', typeOk: cd.type === 'webauthn.get', challengeOk: cd.challenge === store.challenge, flags: ad[32], clientData: cd };
    log({ from: 'rp', m: 'verify', ...r }); return json(200, r);
  }
  json(404, {});
}).listen(8443, () => console.log('listening 8443'));
