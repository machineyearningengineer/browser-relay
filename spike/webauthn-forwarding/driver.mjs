// CDP driver: node --experimental-websocket driver.mjs
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function connect(port, match) {
  let t;
  for (let i = 0; i < 50; i++) { try { t = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((x) => x.type === 'page' && (!match || x.url.includes(match))); if (t) break; } catch {} await sleep(200); }
  const ws = new WebSocket(t.webSocketDebuggerUrl); await new Promise((r) => ws.onopen = r);
  let id = 0; const pend = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
  const send = (method, params = {}) => new Promise((ok, no) => { const i = ++id; pend.set(i, (m) => m.error ? no(new Error(method + ': ' + JSON.stringify(m.error))) : ok(m.result)); ws.send(JSON.stringify({ id: i, method, params })); });
  const evalp = async (expr) => (await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })).result.value;
  const nav = async (url) => { await send('Page.navigate', { url }); await sleep(1500); };
  return { send, evalp, nav };
}
const out = (k, v) => console.log(`\n### ${k}\n` + (typeof v === 'string' ? v : JSON.stringify(v, null, 2)));
const viewer = await connect(9223), agent = await connect(9222);
await viewer.send('Page.enable'); await agent.send('Page.enable');
// 1. policy
await viewer.nav('chrome://policy');
await sleep(1500);
out('1 viewer chrome://policy', (await viewer.evalp(`(function t(n){let s='';if(n.shadowRoot)s+=t(n.shadowRoot);for(const c of n.childNodes)s+=c.nodeType===3?c.textContent.trim()+'\\n':t(c);return s})(document.body)`)).split('\n').filter((l) => /WebAuth|Status|viewer|OK|Mandatory|Machine/i.test(l)).slice(0, 20).join('\n'));
out('1 viewer version', await viewer.evalp('navigator.userAgent'));
// virtual authenticator only in viewer
await viewer.send('WebAuthn.enable', { enableUI: false });
const { authenticatorId } = await viewer.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
await viewer.nav(process.env.VIEWER || 'https://viewer.test:8443/');
await agent.nav('https://rp.test:8443/');
await sleep(1000);
const logs = async () => (await fetch('https://viewer.test:8443/bridge/logs')).json();
out('2 logs after load', await logs());
out('3 create', await agent.evalp(`try_(doCreate)`));
out('3 viewer credentials', (await viewer.send('WebAuthn.getCredentials', { authenticatorId })).credentials.map((c) => ({ rpId: c.rpId, isResidentCredential: c.isResidentCredential, signCount: c.signCount, credentialId: c.credentialId })));
out('4 get', await agent.evalp(`try_(doGet)`));
out('6 error (unknown credential)', await agent.evalp(`doBadGet()`));
await fetch('https://viewer.test:8443/bridge/hold?on=1');
out('6 abort', await agent.evalp(`doAbortGet()`));
await sleep(500); await fetch('https://viewer.test:8443/bridge/hold?on=0');
out('all logs', await logs());
process.exit(0);
