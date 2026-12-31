// Relay on a disposable Chrome it did not launch, borrowed over a CDP WebSocket.
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { inspect } from 'node:util'
import type { AddressInfo } from 'node:net'
import { WebSocketServer } from 'ws'
import { chrome, until } from '../probes.js'
import { guard, register, reset } from '../fetch.js'
import { attachBrowser, Refusal, type Source } from './attach.js'
import { borrowed, memory, proxy, TOKEN, type Packet } from './testing.js'

function source(url: string) {
  const s = { url: async () => url, released: 0, release: async () => void s.released++ }
  return s satisfies Source
}
async function site(t: TestContext) {
  const hits: string[] = []
  const server = createServer((req, res) => {
    hits.push(req.url!)
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<input autofocus>')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => void server.close())
  return { hits, url: 'http://127.0.0.1:' + (server.address() as AddressInfo).port }
}
// Chrome starts service workers of its own in each new context, a little later.
const pages = async (b: Awaited<ReturnType<typeof attachBrowser>>) =>
  (await b.root('Target.getTargets')).targetInfos.filter((t) => t.type === 'page')
const value = async (send: any, expression: string) =>
  (await send('Runtime.evaluate', { expression, returnByValue: true, userGesture: true }))
    .result.value
// Until a tab shows its page, what a test runs in it can meet the blank one it
// started on, or fail as that goes. The server hears of the page before then.
const loaded = (send: any, path: string) =>
  until(
    () => value(send, `document.readyState+location.pathname`).then((at) => at === 'complete' + path, () => false),
    path,
    5000,
  )

test('borrows a browser without touching or stopping what is not its own', { timeout: 40000 }, async (t) => {
  const { url, child, owner } = await borrowed(t)
  const web = await site(t)
  const theirs = (await owner('Target.createTarget', { url: web.url + '/theirs' })).targetId
  const watch = await proxy(t, url)
  const from = source(watch.url)
  const saved = memory()
  const b = await attachBrowser(from, saved)
  const heard: any[] = []
  for (const name of ['Target.targetCreated', 'Target.attachedToTarget'])
    b.events.on(name, (params) => heard.push(params.targetInfo))

  await b.root('Target.setDiscoverTargets', { discover: true, filter: [{ type: 'page' }] })
  const targetInfos = await pages(b)
  assert.equal(targetInfos.length, 1)
  const [mine] = targetInfos
  assert.equal(mine.browserContextId, saved.saved)
  assert.deepEqual(heard.map((t) => t.targetId), [mine.targetId])

  // Nothing beyond its own context, and never the browser itself.
  const all = (await owner('Target.getTargets')).targetInfos
  assert.ok(all.some((t) => t.targetId === theirs))
  await assert.rejects(b.attach(theirs), /Not available/)
  await assert.rejects(b.root('Target.closeTarget', { targetId: theirs }), /Not available/)
  await assert.rejects(b.root('Browser.close'), /Not available/)
  assert.ok(!watch.sent.some((p) => p.params?.targetId === theirs))
  assert.equal(b.supports.viewer, true)
  assert.equal(b.supports.files, false)

  // Auto-attach holds Relay's popup before its first request, and lets the
  // owner's new tab go.
  await b.root('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true })
  const send = b.session(await b.attach(mine.targetId))
  await send('Page.navigate', { url: web.url + '/mine' })
  await loaded(send, '/mine')
  const popups: any[] = []
  b.events.on('Target.attachedToTarget', (p) => p.targetInfo.type === 'page' && popups.push(p))
  await value(send, `void open('/popup','_blank','noopener')`)
  const event = (await until(async () => popups[0], 'popup', 5000))!
  assert.equal(event.waitingForDebugger, true)
  const later = (await owner('Target.createTarget', { url: web.url + '/later' })).targetId
  await until(async () => web.hits.includes('/later'), 'owner tab to load', 5000)
  await until(
    async () => !(await owner('Target.getTargetInfo', { targetId: later })).targetInfo.attached,
    'owner tab let go',
    5000,
  )
  assert.ok(!web.hits.includes('/popup'))
  assert.ok(!heard.some((t) => t.targetId === later || t.targetId === theirs))

  await b.close()
  await b.close()
  assert.equal(from.released, 1)
  assert.equal(saved.saved, undefined)
  assert.equal(watch.count('Browser.close'), 0)
  assert.equal(child.exitCode, null)
  assert.deepEqual((await owner('Target.getBrowserContexts')).browserContextIds, [])
  const left = (await owner('Target.getTargets')).targetInfos.map((t) => t.targetId)
  assert.ok(left.includes(theirs) && left.includes(later))
})

test('a reconnect finds the same tab, and sends nothing twice', { timeout: 40000 }, async (t) => {
  const { url, owner } = await borrowed(t)
  const web = await site(t)
  const wire = await proxy(t, url)
  const saved = memory()
  const b = await attachBrowser(source(wire.url), saved)
  t.after(() => b.close())
  await b.root('Target.setDiscoverTargets', { discover: true, filter: [{ type: 'page' }] })
  const { targetId } = (await pages(b))[0]
  const old = await b.attach(targetId)
  const send = b.session(old)
  await send('Page.navigate', { url: web.url + '/form' })
  await loaded(send, '/form')
  await value(send, `document.querySelector('input').focus()`)
  // A tab the page closes while Relay is away.
  await value(send, `void(globalThis.other=open('/other'))`)
  const popup = await until(
    async () => (await pages(b)).find((t) => t.targetId !== targetId),
    'popup',
    5000,
  )

  // The text goes out, its answer never comes back.
  wire.answer = (p) => (p.method === 'Input.insertText' ? 'hold' : undefined)
  const typed = send('Input.insertText', { text: 'x' })
  const failed = assert.rejects(typed, /disconnected/)
  await until(async () => wire.count('Input.insertText') === 1, 'text', 5000)
  const detached: string[] = []
  b.events.on('Target.detachedFromTarget', (p) => detached.push(p.sessionId))
  const news: string[] = []
  b.events.on('Target.targetCreated', (p) => news.push(p.targetInfo.targetId))
  const destroyed: string[] = []
  b.events.on('Target.targetDestroyed', (p) => destroyed.push(p.targetId))
  let back: Promise<number> | undefined
  b.onLost((promise) => (back = promise))
  wire.down = true
  wire.cut()
  await failed
  await until(async () => !!back, 'loss', 5000)
  assert.ok(detached.includes(old))
  // While away, nothing is kept for later.
  await assert.rejects(send('Input.insertText', { text: 'y' }), /detached/)
  await assert.rejects(b.root('Target.getTargets'), /disconnected/)
  await owner('Target.closeTarget', { targetId: popup!.targetId })
  const away = Date.now()
  await new Promise((resolve) => setTimeout(resolve, 300))
  wire.down = false
  assert.ok((await back!) >= Date.now() - away - 300 && (await back!) >= 300)
  assert.deepEqual(destroyed, [popup!.targetId])
  assert.deepEqual(news, [])

  // The old session stays dead; the tab is as it was.
  await assert.rejects(send('Input.insertText', { text: 'z' }), /detached/)
  const again = b.session(await b.attach(targetId))
  assert.equal(await value(again, `location.pathname+document.querySelector('input').value`), '/form')
  assert.equal(wire.count('Input.insertText'), 1)
  assert.equal(web.hits.filter((h) => h === '/form').length, 1)
  // Downloads are refused on the new connection too.
  const policies = wire.sent.filter((p) => p.method === 'Browser.setDownloadBehavior')
  assert.equal(policies.length, 2)
  assert.ok(policies.every((p) => p.params.behavior === 'deny' && p.params.browserContextId === saved.saved))
})

test("someone else's tab held when Relay dies runs on by itself", { timeout: 30000 }, async (t) => {
  const { url, owner, session } = await borrowed(t)
  const web = await site(t)
  const { targetId } = await owner('Target.createTarget', { url: web.url + '/host' })
  const { sessionId } = await owner('Target.attachToTarget', { targetId, flatten: true })
  await loaded(session(sessionId), '/host')
  const wire = await proxy(t, url)
  const b = await attachBrowser(source(wire.url), memory(), { patience: 0 })
  await b.root('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true })
  // Relay dies before its release gets out.
  wire.answer = (p) =>
    ['Runtime.runIfWaitingForDebugger', 'Target.detachFromTarget'].includes(p.method) ? 'hold' : undefined
  wire.sent.length = 0
  const opened = value(session(sessionId), `void open('/theirs')`)
  await until(async () => wire.count('Runtime.runIfWaitingForDebugger') === 1, 'hold', 5000)
  await new Promise((resolve) => setTimeout(resolve, 500))
  assert.ok(!web.hits.includes('/theirs'), 'the tab was held')
  wire.down = true
  wire.cut()
  await until(async () => web.hits.includes('/theirs'), 'their tab to run on', 5000)
  await opened
  // Nothing was asked of it but to go on.
  assert.deepEqual(
    wire.sent.filter((p) => p.sessionId).map((p) => p.method),
    ['Runtime.runIfWaitingForDebugger'],
  )
})

test('under the policy the browser drops the tabs with the connection', { timeout: 45000 }, async (t) => {
  const { url, owner } = await borrowed(t)
  const wire = await proxy(t, url)
  // Tabs kept by an earlier start without it go too.
  const saved = memory()
  const loose = await attachBrowser(source(wire.url), saved, { patience: 0 })
  loose.onLost(() => {})
  const kept = saved.saved!
  wire.cut()
  const b = await attachBrowser(source(wire.url), saved, { policed: true })
  const contexts = async () => (await owner('Target.getBrowserContexts')).browserContextIds
  const now = await contexts()
  assert.equal(now.length, 1)
  assert.ok(!now.includes(kept))
  assert.equal(saved.saved, undefined)
  let back: Promise<number> | undefined
  b.onLost((promise) => (back = promise))
  wire.cut()
  await until(async () => !(await contexts()).length, 'tabs to go', 5000)
  await until(async () => !!back, 'loss', 5000)
  await assert.rejects(back!, Refusal)

  // Even if the browser has not noticed the loss.
  const c = await attachBrowser(source(wire.url), saved, { policed: true, heartbeat: 100 })
  c.ready()
  back = undefined
  c.onLost((promise) => (back = promise))
  const asked = wire.count('Browser.getVersion')
  wire.answer = (p) => (p.method === 'Browser.getVersion' ? 'hold' : undefined)
  await until(async () => wire.count('Browser.getVersion') > asked, 'heartbeat', 5000)
  wire.stall()
  await until(async () => !!back, 'silent loss', 12000)
  await assert.rejects(back!, Refusal)
  assert.deepEqual(await contexts(), [])
})

test('a page gets nothing out as the connection goes, with a second one', { timeout: 60000 }, async (t) => {
  const { url, owner } = await borrowed(t)
  const sent: string[] = []
  const server = createServer((req, res) => {
    if (req.method === 'POST') sent.push(req.url!)
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end(`<title>Sends</title><script>setInterval(()=>fetch(location.search,{method:'POST',body:'x'}).catch(()=>{}),5)</script>`)
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => void server.close())
  const at = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  let asked = 0
  // Nothing but the page itself is allowed.
  const judge = async (r: { method: string }) => (r.method === 'GET' ? { continue: true as const } : (asked++, { block: 'policy' }))
  async function lose(name: string) {
    // Each connection goes its own way. Only the first is cut, as a page can do.
    const wire = await proxy(t, url)
    const other = await proxy(t, url)
    const from = source(wire.url)
    const b = await attachBrowser(from, memory(), { policed: true, patience: 0 })
    from.url = async () => other.url
    let back: Promise<number> | undefined
    b.onLost((promise) => (back = promise))
    await b.spare(() => {})
    await guard(b, undefined, undefined, undefined, judge)
    const [{ targetId }] = await pages(b)
    const send = b.session(await b.attach(targetId))
    const before = asked
    await send('Page.navigate', { url: `${at}/?${name}` })
    // It is not held up, and what it sends is refused as ever.
    await until(async () => asked > before + 5, 'posts', 5000)
    assert.equal(sent.filter((s) => s.endsWith(name)).length, 0)
    wire.cut()
    await until(async () => !!back, 'loss', 5000)
    await back!.catch(() => {})
    await until(async () => !(await owner('Target.getBrowserContexts')).browserContextIds.length, 'tabs to go', 5000)
    other.cut()
  }
  // Without the second, one gets out in most of these.
  for (let i = 0; i < 8; i++) await lose('t' + i)
  await new Promise((r) => setTimeout(r, 200))
  assert.deepEqual(sent, [])
})

test('without a second connection the first goes on alone', { timeout: 40000 }, async (t) => {
  const { url } = await borrowed(t)
  const wire = await proxy(t, url)
  const lines: string[] = []
  const from = source(wire.url)
  const b = await attachBrowser(from, memory(), { policed: true, log: (line) => void lines.push(line) })
  t.after(() => b.close())
  const only = from.url
  from.url = async () => 'ws://127.0.0.1:1/'
  await b.spare(() => assert.fail('it was never there'))
  assert.match(lines.join(''), /no second connection/)
  assert.ok((await pages(b)).length)

  // One lost later is told, while the first still holds everything.
  from.url = only
  let gone = 0
  const count = wire.urls.length
  await b.spare(() => void gone++)
  assert.equal(wire.urls.length, count + 1)
  wire.cutLast()
  await until(async () => gone === 1, 'word of it', 5000)
  assert.ok((await pages(b)).length)
})

test('a silent connection counts as lost, and a lost context ends the session', { timeout: 40000 }, async (t) => {
  const { url, owner } = await borrowed(t)
  const wire = await proxy(t, url)
  const saved = memory()
  const b = await attachBrowser(source(wire.url), saved, { heartbeat: 100 })
  t.after(() => b.close())
  b.ready()
  let back: Promise<number> | undefined
  b.onLost((promise) => (back = promise))
  wire.answer = (p) => (p.method === 'Browser.getVersion' ? 'hold' : undefined)
  await until(async () => wire.count('Browser.getVersion') > 0, 'heartbeat', 5000)
  wire.stall()
  await until(async () => !!back, 'loss', 12000)
  // What the old connection still says is not taken for news of the new one.
  const late: string[] = []
  b.events.on('Target.attachedToTarget', (p) => late.push(p.sessionId))
  wire.say({
    method: 'Target.attachedToTarget',
    params: {
      sessionId: 'late',
      waitingForDebugger: false,
      targetInfo: { targetId: 'late', type: 'page', url: '', browserContextId: saved.saved },
    },
  })
  wire.answer = () => undefined
  await back
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.deepEqual(late, [])

  back = undefined
  await owner('Target.disposeBrowserContext', { browserContextId: saved.saved! })
  wire.cut()
  await until(async () => !!back, 'second loss', 5000)
  await assert.rejects(back!, Refusal)
  assert.equal(saved.saved, undefined)
})

test('gives up on a browser that stays away', { timeout: 30000 }, async (t) => {
  const { url } = await borrowed(t)
  const wire = await proxy(t, url)
  const from = source(wire.url)
  const b = await attachBrowser(from, memory(), { patience: 600 })
  let back: Promise<number> | undefined
  b.onLost((promise) => (back = promise))
  wire.down = true
  wire.cut()
  await until(async () => !!back, 'loss', 5000)
  await assert.rejects(back!, /did not come back/)
  // Nobody has to close it for that, and closing it does not do it twice.
  await until(async () => from.released === 1, 'release', 5000)
  await b.close()
  assert.equal(from.released, 1)
})

test("the driver's interception holds Relay's tabs only, and starts again after a reconnect", { timeout: 60000 }, async (t) => {
  const { url, owner, session } = await borrowed(t)
  const web = await site(t)
  const sockets: string[] = []
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  t.after(() => server.close())
  server.on('connection', (_, req) => sockets.push(req.url!))
  const ws = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/`
  const wire = await proxy(t, url)
  const b = await attachBrowser(source(wire.url), memory())
  t.after(() => b.close())
  register({
    name: 'test',
    decide: ({ url }) => (url.includes('/blocked') ? { block: 'test' } : undefined),
  })
  t.after(reset)
  const start = () => guard(b, undefined, undefined, () => ({ except: [] }))
  let stop = await start()
  const [mine] = await pages(b)
  let send = b.session(await b.attach(mine.targetId))
  // What each kind of request from Relay's tab comes to.
  const tries = async (name: string) => {
    const { result } = await send('Runtime.evaluate', {
      expression: `Promise.all([
        fetch('/blocked-${name}').then(()=>'sent',()=>'blocked'),
        fetch('/open-${name}').then(()=>'sent',()=>'blocked'),
        new Promise(r=>{const s=new WebSocket('${ws}${name}');s.onopen=()=>r('open');s.onerror=()=>r('stopped')})
      ])`,
      awaitPromise: true,
      returnByValue: true,
    })
    assert.deepEqual(result.value, ['blocked', 'sent', 'stopped'], name)
  }
  await send('Page.navigate', { url: web.url + '/mine' })
  await loaded(send, '/mine')
  await tries('first')
  // Someone else's tab is none of its business, new or old.
  const { targetId } = await owner('Target.createTarget', { url: web.url + '/theirs' })
  await until(async () => web.hits.includes('/theirs'), "the owner's tab", 5000)
  const { sessionId } = await owner('Target.attachToTarget', { targetId, flatten: true })
  // Let go first, if Relay was given it for a moment.
  await new Promise((resolve) => setTimeout(resolve, 500))
  await loaded(session(sessionId), '/theirs')
  await session(sessionId)('Runtime.evaluate', { expression: `fetch('/blocked-theirs').catch(()=>{})`, awaitPromise: true })

  let back: Promise<number> | undefined
  b.onLost((promise) => (back = promise))
  wire.cut()
  await until(async () => !!back, 'loss', 5000)
  await stop()
  await back
  stop = await start()
  send = b.session(await b.attach(mine.targetId))
  await tries('again')
  // One verdict each: nothing of the old interception is left to answer.
  assert.equal(b.events.listenerCount('Fetch.requestPaused'), 1)
  await stop()
  assert.deepEqual(web.hits.filter((h) => /blocked|open/.test(h)), ['/open-first', '/blocked-theirs', '/open-again'])
  assert.deepEqual(sockets, [])
})

test('shows live frames, and again after a reconnect', { timeout: 40000 }, async (t) => {
  const { url } = await borrowed(t)
  const wire = await proxy(t, url)
  const b = await attachBrowser(source(wire.url), memory())
  t.after(() => b.close())
  const [page] = await pages(b)
  // Two at once, as when the viewer moves on: each hears only its own frames.
  const watch = async () => {
    const cdp = await b.newCDPSession(page)
    const frames: string[] = []
    cdp.on('Page.screencastFrame', ({ sessionId, data }) => {
      frames.push(data)
      cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {})
    })
    return { cdp, frames }
  }
  const start = { format: 'jpeg', quality: 65, maxWidth: 1280, maxHeight: 800 } as const
  const [one, idle] = [await watch(), await watch()]
  await one.cdp.send('Page.startScreencast', start)
  await until(async () => one.frames.length > 0, 'frame', 5000)
  assert.equal(Buffer.from(one.frames[0], 'base64').subarray(0, 2).toString('hex'), 'ffd8')
  assert.deepEqual(idle.frames, [])
  await idle.cdp.detach()
  await assert.rejects(idle.cdp.send('Page.startScreencast', start), /detached/)

  let back: Promise<number> | undefined
  b.onLost((promise) => (back = promise))
  wire.cut()
  await until(async () => !!back, 'loss', 5000)
  // media.ts lets go of the old one first, whether or not Relay is back.
  await one.cdp.detach()
  assert.equal(b.events.listenerCount('Page.screencastFrame'), 0)
  await back
  const again = await watch()
  await again.cdp.send('Page.startScreencast', start)
  await until(async () => again.frames.length > 0, 'frame after reconnect', 5000)
  await again.cdp.detach()
})

test('a start after a crash finds its tabs again', { timeout: 30000 }, async (t) => {
  const { url, owner } = await borrowed(t)
  const wire = await proxy(t, url)
  const saved = memory()
  const first = await attachBrowser(source(wire.url), saved, { patience: 0 })
  const tabs = (await pages(first)).map((t) => t.targetId)
  const context = saved.saved
  first.onLost(() => {})
  wire.down = true
  wire.cut()
  wire.down = false
  const second = await attachBrowser(source(wire.url), saved)
  assert.equal(saved.saved, context)
  assert.deepEqual((await pages(second)).map((t) => t.targetId), tabs)
  await second.close()
  // One the browser does not know is replaced, not trusted.
  const stale = memory('0'.repeat(32))
  const third = await attachBrowser(source(wire.url), stale)
  assert.notEqual(stale.saved, '0'.repeat(32))
  await third.close()
  assert.deepEqual((await owner('Target.getBrowserContexts')).browserContextIds, [])
})

test('refuses a browser it cannot police or drive alone, and leaves nothing in it', { timeout: 40000 }, async (t) => {
  const { url, owner } = await borrowed(t)
  const error = { error: { code: -32601, message: 'not here' } }
  const cases: [string, RegExp, (p: Packet) => object | undefined][] = [
    ['no Fetch', /policy could not be enforced/, (p) => (p.method === 'Fetch.enable' ? error : undefined)],
    // Accepts the command but holds nothing.
    ['Fetch in name only', /policy could not be enforced/, (p) => (p.method === 'Fetch.enable' ? { result: {} } : undefined)],
    ['no WebSocket rule', /policy could not be enforced/, (p) => (p.method === 'Network.emulateNetworkConditionsByRule' ? error : undefined)],
    ['WebSocket rule in name only', /policy could not be enforced/, (p) => (p.method === 'Network.emulateNetworkConditionsByRule' ? { result: {} } : undefined)],
    ['no auto-attach', /policy could not be enforced/, (p) => (p.method === 'Target.setAutoAttach' ? error : undefined)],
    ['input that never arrives', /does not accept input/, (p) => (p.method === 'Input.dispatchMouseEvent' ? { result: {} } : undefined)],
    // Made by a script in the page, as a proxy that imitates input would.
    ['imitated input', /does not accept input/, (p) => (p.params?.expression === 'pressed' ? { result: { result: { type: 'boolean', value: false } } } : undefined)],
  ]
  await Promise.all(
    cases.map(async ([name, message, answer]) => {
      const wire = await proxy(t, url)
      wire.answer = answer
      const from = source(wire.url)
      const saved = memory()
      await assert.rejects(attachBrowser(from, saved), (e: Error) => {
        assert.ok(e instanceof Refusal, name)
        assert.match(e.message, message, name)
        return true
      })
      assert.equal(from.released, 1, name)
      assert.equal(saved.saved, undefined, name)
    }),
  )
  // A viewer is one thing it can do without.
  const plain = await proxy(t, url)
  plain.answer = (p) => (p.method === 'Page.startScreencast' ? error : undefined)
  const b = await attachBrowser(source(plain.url), memory())
  assert.equal(b.supports.viewer, false)
  await b.close()
  // Another program that attaches to every tab.
  await owner('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true })
  await assert.rejects(attachBrowser(source(url), memory()), /Another program controls/)
  assert.deepEqual((await owner('Target.getBrowserContexts')).browserContextIds, [])
})

test('the connection URL stays out of errors and logs', { timeout: 30000 }, async (t) => {
  const { url } = await borrowed(t)
  const wire = await proxy(t, url)
  const lines: string[] = []
  const b = await attachBrowser(source(wire.url), memory(), { patience: 300, log: (l) => lines.push(l) })
  let back: Promise<number> | undefined
  b.onLost((promise) => (back = promise))
  wire.down = true
  wire.cut()
  await until(async () => !!back, 'loss', 5000)
  const errors = [
    await back!.catch((e) => e),
    await attachBrowser(source(wire.url), memory()).catch((e) => e),
    await attachBrowser(source('ws://[' + TOKEN), memory()).catch((e) => e),
  ]
  for (const e of errors) {
    assert.ok(e instanceof Error)
    assert.ok(!inspect(e, { showHidden: true, depth: 9 }).includes(TOKEN))
  }
  assert.ok(lines.length && !lines.join('').includes(TOKEN))
})

test('a browser with a window keeps one when Relay leaves', { skip: !chrome, timeout: 20000 }, async (t) => {
  const { url, owner } = await borrowed(t)
  const far = await proxy(t, url)
  // Headless Chrome stays without a window, so only the name says it has one.
  far.answer = ({ method }) =>
    method === 'Browser.getVersion' ? { result: { userAgent: 'Chrome/1' } } : undefined
  const tabs = async () => (await owner('Target.getTargets')).targetInfos.filter((x) => x.type === 'page')
  for (const alone of [false, true]) {
    const browser = await attachBrowser({ url: async () => far.url, release: async () => {} }, memory())
    if (alone)
      for (const { targetId, browserContextId } of await tabs())
        if (!(await browser.root('Target.getTargets')).targetInfos.some((x) => x.browserContextId === browserContextId))
          await owner('Target.closeTarget', { targetId })
    // The answer can come before the tab is gone.
    if (alone) await until(async () => (await tabs()).length === 1, 'the owner’s tab gone', 5000)
    await browser.close()
    assert.deepEqual((await tabs()).map((x) => x.url), ['about:blank'])
  }
})
