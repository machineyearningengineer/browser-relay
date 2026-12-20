const B = 'https://viewer.test:8443/bridge';
const P = chrome.webAuthenticationProxy;
const log = (m) => fetch(B + '/log', { method: 'POST', body: JSON.stringify({ from: 'ext', m }) }).catch(() => {});
async function forward(kind, requestId, json, complete) {
  log(`${kind} request ${requestId}: ${json}`);
  await fetch(B + '/request', { method: 'POST', body: JSON.stringify({ kind, requestId, json }) });
  for (;;) {
    const r = await fetch(B + '/response?requestId=' + requestId);
    if (r.status === 204) continue;
    const res = await r.json();
    if (res.cancelled) return;
    const arg = res.error ? { requestId, error: res.error } : { requestId, responseJson: res.responseJson };
    try { await complete(arg); log(`${kind} ${requestId} completed ${res.error ? 'with error ' + JSON.stringify(res.error) : 'with credential'}`); }
    catch (e) { log(`${kind} ${requestId} complete threw ${e}`); }
    return;
  }
}
P.onIsUvpaaRequest.addListener(({ requestId }) => { log('isUvpaa ' + requestId); P.completeIsUvpaaRequest({ requestId, isUvpaa: true }); });
P.onCreateRequest.addListener(({ requestId, requestDetailsJson }) => forward('create', requestId, requestDetailsJson, (a) => P.completeCreateRequest(a)));
P.onGetRequest.addListener(({ requestId, requestDetailsJson }) => forward('get', requestId, requestDetailsJson, (a) => P.completeGetRequest(a)));
P.onRequestCanceled.addListener((requestId) => { log('onRequestCanceled ' + requestId); fetch(B + '/cancel', { method: 'POST', body: JSON.stringify({ requestId }) }); });
P.attach().then((err) => log(err ? 'attach failed: ' + err : 'attached'), (e) => log('attach threw ' + e));
