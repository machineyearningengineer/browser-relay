// Relay on a disposable Chrome it did not launch, borrowed over a CDP WebSocket.
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { inspect } from 'node:util'
import { setTimeout as after } from 'node:timers/promises'
import type { AddressInfo } from 'node:net'
import { WebSocketServer } from 'ws'
import { chrome, until } from '../probes.js'
import { guard, register, reset, type PausedRequest, type Sockets, type Verdict } from '../fetch.js'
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
  const met = new Map<string, { type: string; url: string; openerId?: string }>()
  wire.hear = (text) => {
    const { method, params } = JSON.parse(text)
    if (method === 'Target.attachedToTarget') met.set(params.sessionId, params.targetInfo)
  }
  const b = await attachBrowser(source(wire.url), memory(), { patience: 0 })
  await b.root('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true })
  // Relay dies before its release gets out.
  wire.answer = (p) =>
    ['Runtime.runIfWaitingForDebugger', 'Target.detachFromTarget'].includes(p.method) ? 'hold' : undefined
  wire.sent.length = 0
  // What was asked of each session, and of the browser about it.
  const asked = () => {
    const all = new Map<string, string[]>()
    for (const { method, params, sessionId = params?.sessionId } of wire.sent)
      if (sessionId) all.set(sessionId, [...(all.get(sessionId) ?? []), method])
    return all
  }
  const theirs = () => [...met].find(([, info]) => info.openerId === targetId)?.[0] ?? ''
  const opened = value(session(sessionId), `void open('/theirs')`)
  await until(async () => asked().get(theirs())?.includes('Runtime.runIfWaitingForDebugger'), 'hold', 5000)
  await new Promise((resolve) => setTimeout(resolve, 500))
  assert.ok(!web.hits.includes('/theirs'), 'the tab was held')
  wire.down = true
  wire.cut()
  await until(async () => web.hits.includes('/theirs'), 'their tab to run on', 5000)
  await opened
  // Nothing was asked of it but to go on. The browser can start others of its own
  // meanwhile, which are only let go.
  const others = [...asked()].filter(([id]) => id !== theirs())
  const named = others
    .map(([id, methods]) => `${met.get(id)?.type} ${met.get(id)?.url.split(':')[0]}: ${methods}`)
    .join('; ')
  if (others.some(([, methods]) => methods.includes('Runtime.runIfWaitingForDebugger')))
    t.diagnostic(`also held: ${named}`)
  assert.deepEqual(asked().get(theirs()), ['Runtime.runIfWaitingForDebugger'], `others: ${named}`)
  assert.ok(
    others.every(([, methods]) =>
      methods.every((m) => ['Runtime.runIfWaitingForDebugger', 'Target.detachFromTarget'].includes(m)),
    ),
    named,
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

// Two connections to one browser, each with its own delay, and what guards on both.
async function pair(t: TestContext, url: string, [near, far]: number[], judge: (r: PausedRequest) => Promise<Verdict>, stops = (): Sockets => ({ except: [] })) {
  const wire = await proxy(t, url, near)
  const other = await proxy(t, url, far)
  const from = source(wire.url)
  const b = await attachBrowser(from, memory(), { policed: true, patience: 0 })
  from.url = async () => other.url
  let back: Promise<number> | undefined
  b.onLost((promise) => (back = promise))
  await b.spare(() => {}, stops)
  const held = await guard(b, undefined, undefined, stops, judge)
  const [{ targetId }] = await pages(b)
  const send = b.session(await b.attach(targetId))
  return { b, wire, other, held, send, lost: () => back }
}

test('little gets out as the connection goes, with a second one', { timeout: 60000 }, async (t) => {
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
  const judge = async (r: PausedRequest): Promise<Verdict> => (r.method === 'GET' ? { continue: true } : (asked++, { block: 'policy' }))
  for (let i = 0; i < 8; i++) {
    const { wire, other, send, lost } = await pair(t, url, [0, 0], judge)
    const posts = new Set<string>()
    other.hear = (text) => {
      const { method, params } = JSON.parse(text)
      if (method === 'Fetch.requestPaused' && params.request.method === 'POST') posts.add(params.requestId)
    }
    const before = asked
    await send('Page.navigate', { url: `${at}/?${i}` })
    // It is not held up, and what it sends is refused as ever.
    await until(async () => asked > before + 5, 'posts', 5000)
    assert.ok(!sent.includes(`/?${i}`))
    // As a page can do: only the first is cut.
    wire.cut()
    await until(async () => !!lost(), 'loss', 5000)
    await lost()!.catch(() => {})
    await until(async () => !(await owner('Target.getBrowserContexts')).browserContextIds.length, 'tabs to go', 5000)
    other.cut()
    assert.ok(!other.sent.some((p) => p.method === 'Fetch.continueRequest' && posts.has(p.params.requestId)))
  }
  await new Promise((r) => setTimeout(r, 200))
  // The browser itself lets go of what waits as a tab is destroyed, so one now and
  // then gets out. Without the second connection it is most of them.
  assert.ok(new Set(sent).size < 4, sent.join())
})

test('no worker opens a socket before both connections hold it', { timeout: 60000 }, async (t) => {
  const { url } = await borrowed(t)
  const opened: string[] = []
  const socket = (name: string) => `fetch('/ran-${name}').catch(()=>{});{const s=new WebSocket('ws://'+location.host+'/${name}');s.onerror=()=>fetch('/stopped-${name}').catch(()=>{})}`
  const stopped: string[] = []
  const ran: string[] = []
  const server = createServer((req, res) => {
    const path = req.url!
    if (path.startsWith('/stopped-')) stopped.push(path.slice(9))
    if (path.startsWith('/ran-')) ran.push(path)
    const script = path.endsWith('.js')
    res.writeHead(200, { 'content-type': script ? 'text/javascript' : 'text/html' })
    res.end(script ? socket(path.slice(1, -3)) : '<title>Workers</title>')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  new WebSocketServer({ server }).on('connection', (s, req) => (opened.push(req.url!), s.close()))
  t.after(() => void server.close())
  const at = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  let on = true
  const judged = new Set<string>()
  for (const delays of [[0, 0], [5, 5], [40, 0], [0, 40]]) {
    const { b, held, send } = await pair(t, url, delays, async (r) => (judged.add(new URL(r.url).pathname), { continue: true }), () => (on ? { except: [] } : undefined))
    await send('Page.navigate', { url: at + '/' })
    await loaded(send, '/')
    const run = (name: string) => value(send, `new SharedWorker('/shared-${name}.js');new Worker('/own-${name}.js');void navigator.serviceWorker.register('/service-${name}.js',{scope:'/${name}'})`)
    const all = (name: string) => ['own', 'service', 'shared'].map((kind) => `${kind}-${name}`)
    const about = (list: string[], name: string) => list.filter((s) => s.endsWith('-' + name)).map((s) => s.replace('/', '')).sort()
    const name = delays.join('-')
    for (const n of [1, 2, 3]) {
      await run(`${name}-${n}`)
      await until(async () => about(stopped, `${name}-${n}`).length === 3, 'each to try', 10000)
      assert.deepEqual(about(stopped, `${name}-${n}`), all(`${name}-${n}`))
    }
    assert.deepEqual(opened, [])
    // Nor does one ask for anything the first has not seen.
    for (const path of ran) assert.ok(judged.has(path), path)
    // Both have to let one go, so both are asked again.
    on = false
    await Promise.all([held.refresh(), b.refresh()])
    await run(name + '-off')
    await until(async () => about(opened, name + '-off').length === 3, 'sockets', 10000)
    on = true
    opened.length = 0
    await b.close()
  }
})

for (const two of [false, true])
  test(`the policy can be switched off and on while workers come and go, with ${two ? 'two connections' : 'one'}`, { timeout: 60000 }, async (t) => {
    const { url } = await borrowed(t)
    const server = createServer((req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<title>Short</title>')).listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => void server.close())
    const go = async () => ({ continue: true }) as const
    // The second hears that a worker is gone well before the first asks about it.
    const { b, held, send } = await pair(t, url, [20, 0], go)
    await send('Page.navigate', { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` })
    await loaded(send, '/')
    // Faster than they can be attached, and with some that end at any moment of it.
    await value(send, `let n=0;setInterval(()=>{const w=new Worker(URL.createObjectURL(new Blob(['0'])));setTimeout(()=>w.terminate(),n++*7%150)},5);0`)
    let stop: () => Promise<void> = held
    for (let time = 1; time <= 8; time++) {
      await stop()
      await b.unspare()
      const on = (async () => {
        if (two) await b.spare(() => {}, () => ({ except: [] }))
        return guard(b, undefined, undefined, () => ({ except: [] }), go)
      })()
      const next = await Promise.race([on, after(6000, undefined, { ref: false })])
      assert.ok(next, 'switched on again, time ' + time)
      stop = next
    }
    await b.close()
  })

test('a busy worker holds up the second connection no longer than the first', { timeout: 60000 }, async (t) => {
  const { url } = await borrowed(t)
  let busy = false
  const server = createServer((req, res) => {
    const js = req.url!.endsWith('.js')
    // The worker does nothing else while it waits for this, and then never stops.
    if (req.url === '/more.js') busy = true
    res.writeHead(200, { 'content-type': js ? 'text/javascript' : 'text/html' })
    res.end(req.url === '/busy.js' ? `importScripts('/more.js'); for (;;);` : js ? '' : '<title>Busy</title>')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => void server.close())
  const { b, held, send } = await pair(t, url, [0, 0], async () => ({ continue: true }))
  b.ready()
  await send('Page.navigate', { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` })
  await loaded(send, '/')
  // Switched off, and on again once the worker answers nothing. It starts first: one that
  // starts as a connection closes can stay paused by it, and is then not busy.
  await held()
  await value(send, `new SharedWorker('/busy.js');0`)
  await until(async () => busy, 'the worker to be busy', 10000)
  await b.unspare()
  const start = Date.now()
  await b.spare(() => {}, () => ({ except: [] }))
  assert.ok(Date.now() - start < 15000, `it took ${Date.now() - start} ms`)
  await b.close()
})

// A page with workers that start workers, and a second connection that cannot set up the
// outer one: the browser refuses `method` for it there, or never answers.
async function partial(t: TestContext, method: string, silent = false) {
  const { url } = await borrowed(t)
  const ran: string[] = []
  const server = createServer((req, res) => {
    const path = req.url!
    if (path.startsWith('/ran-')) ran.push(path.slice(5))
    const files: Record<string, string> = {
      '/outer.js': `fetch('/ran-outer');const go=()=>new Worker('/inner.js');onmessage=go;new BroadcastChannel('go').onmessage=go`,
      '/inner.js': `fetch('/ran-inner');new Worker('/innermost.js')`,
      '/innermost.js': `fetch('/ran-innermost')`,
    }
    res.writeHead(200, { 'content-type': path.endsWith('.js') ? 'text/javascript' : 'text/html' })
    res.end(files[path] ?? '<title>Starts</title>')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => void server.close())
  const go = async () => ({ continue: true }) as const
  const { b, other, held, send } = await pair(t, url, [0, 0], go)
  b.ready()
  const failing = new Set<string>()
  let refused = 0
  other.hear = (text) => {
    const { method, params } = JSON.parse(text)
    if (method === 'Target.attachedToTarget' && params.targetInfo.url.endsWith('/outer.js')) failing.add(params.sessionId)
  }
  other.answer = (p) => {
    if (p.method !== method || !failing.has(p.sessionId!)) return
    refused++
    return silent ? 'hold' : { error: { code: -32000, message: 'no' } }
  }
  const { port } = server.address() as AddressInfo
  await send('Page.navigate', { url: `http://127.0.0.1:${port}/` })
  await loaded(send, '/')
  return { b, held, send, ran, go, refused: () => refused }
}

for (const [method, silent] of [['Network.enable', false], ['Target.setAutoAttach', false], ['Network.enable', true]] as const)
  test(`what a worker starts runs, where the second connection ${silent ? 'got no answer to' : 'was refused'} ${method} for it`, { timeout: 60000 }, async (t) => {
    const { b, send, ran, refused } = await partial(t, method, silent)
    await value(send, `self.w=new Worker('/outer.js');w.postMessage(0);0`)
    await until(async () => ran.includes('innermost'), 'the last worker', 12000)
    assert.ok(refused())
    await b.close()
  })

test('the policy is switched on over a worker that runs, where the second connection cannot set it up', { timeout: 60000 }, async (t) => {
  const { b, held, send, ran, go, refused } = await partial(t, 'Network.enable')
  await held()
  await b.unspare()
  await value(send, `self.w=new Worker('/outer.js');0`)
  await until(async () => ran.includes('outer'), 'the worker', 5000)
  await b.spare(() => {}, () => ({ except: [] }))
  const on = guard(b, undefined, undefined, () => ({ except: [] }), go)
  assert.ok(await Promise.race([on, after(6000, undefined, { ref: false })]), 'switched on')
  assert.ok(refused())
  await value(send, `w.postMessage(0);0`)
  await until(async () => ran.includes('innermost'), 'the last worker', 6000)
  await b.close()
})

for (const [method, more] of [['Fetch.enable'], ['Network.enable'], ['Target.setAutoAttach'], ['Fetch.enable', 'nested'], ['Fetch.enable', 'silent']] as const)
  test(`a tab of Relay's closes where the first connection ${more === 'silent' ? 'got no answer to' : 'was refused'} ${method} for a frame in ${more === 'nested' ? 'a frame of it' : 'it'}`, { timeout: 60000 }, async (t) => {
    const { url, owner } = await borrowed(t)
    const hits: string[] = []
    const server = createServer((req, res) => {
      hits.push(req.url!)
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end(req.url === '/outer' ? `<iframe src="http://127.0.0.1:${port}/frame"></iframe>` : req.url === '/frame' ? `<script>for(let i=0;i<20;i++)fetch('/from-frame')</script>` : '<title>Page</title>')
    }).listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => void server.close())
    const { port } = server.address() as AddressInfo
    const { targetId: theirs } = await owner('Target.createTarget', { url: `http://127.0.0.1:${port}/theirs` })
    const { b, wire, send } = await pair(t, url, [0, 0], async (r) => (r.url.endsWith('/from-frame') ? { block: 'policy' } : { continue: true }))
    b.ready()
    await send('Page.navigate', { url: `http://127.0.0.1:${port}/` })
    await loaded(send, '/')
    const [{ targetId }] = await pages(b)
    const outer = new Set<string>()
    const frames = new Set<string>()
    let page: string | undefined
    let refused = 0
    wire.hear = (text) => {
      const { method, params, sessionId } = JSON.parse(text)
      if (method !== 'Target.attachedToTarget' || params.targetInfo.type !== 'iframe') return
      // The first one is in the page itself.
      page ??= sessionId
      ;(more === 'nested' && !outer.has(sessionId) ? outer : frames).add(params.sessionId)
    }
    wire.answer = (p) => {
      if (p.method !== method || !frames.has(p.sessionId!)) return
      refused++
      return more === 'silent' ? 'hold' : { error: { code: -32000, message: 'no' } }
    }
    await value(send, `document.body.append(Object.assign(document.createElement('iframe'),{src:'http://localhost:${port}/${more === 'nested' ? 'outer' : 'frame'}'}));0`)
    await until(async () => refused > 0, 'the frame', 5000)
    const ids = async () => (await owner('Target.getTargets')).targetInfos.map((x: any) => x.targetId)
    await until(async () => !(await ids()).includes(targetId), 'the tab to close', more === 'silent' ? 15000 : 5000)
    await after(300)
    // What the page was loading ends, not only what the frame was.
    assert.deepEqual(wire.sent.filter((p) => p.method === 'Page.stopLoading').map((p) => p.sessionId), [page])
    // Relay never starts it.
    assert.ok(!wire.sent.some((p) => p.method === 'Runtime.runIfWaitingForDebugger' && frames.has(p.sessionId!)))
    assert.ok(!hits.includes('/from-frame'), hits.join())
    assert.ok((await ids()).includes(theirs))
    await b.close()
  })

// A person's page that can start workers whose scripts take `slow` ms to come, or come
// only with load() where that is Infinity, and what
// has run there. `attached` is how many of the person's targets have more than the test's
// own session, which is on the page.
async function person(t: TestContext, slow = 0) {
  const waiting: (() => void)[] = []
  const { url, owner, session } = await borrowed(t)
  const ran: string[] = []
  const server = createServer((req, res) => {
    const path = req.url!
    if (path.startsWith('/ran-')) ran.push(path.slice(5))
    const script = path.endsWith('.js')
    res.writeHead(200, { 'content-type': script ? 'text/javascript' : 'text/html' })
    const end = () => res.end(script ? `fetch('/ran-${path.slice(1, -3)}')` : '<title>Theirs</title>')
    if (script && slow === Infinity) waiting.push(end)
    else setTimeout(end, script ? slow : 0)
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
  const { targetId } = await owner('Target.createTarget', { url: at })
  const theirs = session((await owner('Target.attachToTarget', { targetId, flatten: true })).sessionId)
  await loaded(theirs, '/')
  const attached = async () =>
    (await owner('Target.getTargets')).targetInfos.filter((x) => x.attached && x.targetId !== targetId && x.url.startsWith(at)).length
  return {
    url,
    owner,
    theirs,
    at,
    attached,
    start: () => value(theirs, `globalThis.kept=[new SharedWorker('/shared.js'),new Worker('/own.js')];void navigator.serviceWorker.register('/service.js')`),
    // All of them have, and nothing of Relay's is left on one.
    ran: async () => {
      await until(async () => ['shared', 'own', 'service'].every((name) => ran.includes(name)), 'each to run', (slow === Infinity ? 0 : slow) + 10000)
      await until(async () => !(await attached()), 'each to be let go', 5000)
    },
    load: () => waiting.splice(0).forEach((end) => end()),
  }
}
const seen = (wire: Awaited<ReturnType<typeof proxy>>, name: string) => {
  let ids: string[] = []
  wire.hear = (text) => {
    const { method, params } = JSON.parse(text)
    if (method === 'Target.attachedToTarget' && params.targetInfo.url.endsWith(name)) ids.push(params.sessionId)
  }
  return () => ids
}
// What is not Relay's is only ever told to run.
const untouched = (wires: Awaited<ReturnType<typeof proxy>>[], ids: string[]) => {
  for (const wire of wires) for (const p of wire.sent) assert.ok(!ids.includes(p.sessionId!) || p.method === 'Runtime.runIfWaitingForDebugger', p.method)
}

for (const slow of [0, 2000, 10000])
  for (const how of ['the policy goes off', 'Relay closes', 'the first connection is lost', 'the second connection is lost']) {
    // An end waits only so long (docs/PROTOCOL.md).
    if (slow === 10000 && /Relay|first/.test(how)) continue
    test(`a person's workers run where ${how} as they start, with scripts that take ${slow} ms`, { timeout: 60000 }, async (t) => {
      const p = await person(t, slow)
      const { b, wire, other, held } = await pair(t, p.url, [0, 0], async () => ({ continue: true }))
      b.ready()
      const ids = [seen(wire, '/shared.js'), seen(other, '/shared.js')]
      await p.start()
      await until(async () => ids.every((x) => x().length), 'the workers', 5000)
      const start = Date.now()
      if (how === 'the policy goes off') {
        await Promise.all([b.unspare(), held()])
        // The caller is not kept for what is slow.
        assert.ok(Date.now() - start < 1500, `it took ${Date.now() - start} ms`)
      } else if (how === 'Relay closes') {
        await b.close()
        assert.ok(Date.now() - start < slow + 2000, `it took ${Date.now() - start} ms`)
      }
      else (how.includes('first') ? wire : other).cut()
      await p.ran()
      untouched([wire, other], ids.flatMap((x) => x()))
      await b.close()
    })
  }

test("a person's worker that never loads keeps nothing of the policy, and no more connections", { timeout: 60000 }, async (t) => {
  const p = await person(t, Infinity)
  let judged = 0
  const judge = async (): Promise<Verdict> => (judged++, { continue: true })
  const { b, wire, other, held, send } = await pair(t, p.url, [0, 0], judge)
  b.ready()
  const ids = [seen(wire, '/shared.js'), seen(other, '/shared.js')]
  await p.start()
  await until(async () => ids.every((x) => x().length), 'the worker', 5000)
  // Elsewhere, so as not to count as the person's.
  await send('Page.navigate', { url: p.at.replace('127.0.0.1', 'localhost') + 'relay' })
  await loaded(send, '/relay')
  const fetched = async () => {
    await value(send, `globalThis.done=0;void fetch('/again').then(()=>{done=1})`)
    await until(async () => (await value(send, 'done')) === 1, 'the request', 5000)
  }
  let off: () => Promise<unknown> = held
  for (let i = 0; i < 4; i++) {
    judged = 0
    await fetched()
    assert.ok(judged > 0)
    await Promise.all([b.unspare(), off()])
    // Relay's own page goes by it no longer, as the second connection has gone.
    await until(async () => !other.open(), 'the second connection to go', 1000)
    judged = 0
    await fetched()
    assert.equal(judged, 0)
    await b.spare(() => {}, () => ({ except: [] }))
    off = await guard(b, undefined, undefined, () => ({ except: [] }), judge)
    assert.equal(other.open(), 1)
  }
  // Nor does what waited for it turn off the policy that is on again.
  wire.sent.length = 0
  p.load()
  await p.ran()
  await after(300)
  assert.ok(!wire.sent.some((x) => x.method === 'Target.setAutoAttach' && !x.sessionId))
  await b.close()
})

test("the source is released while a person's worker is still waited for", { timeout: 60000 }, async (t) => {
  const p = await person(t, Infinity)
  let released = 0
  const b = await attachBrowser({ ...source(p.url), release: async () => void (released = Date.now()) }, memory(), { patience: 0 })
  await b.root('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true })
  await p.start()
  await until(async () => (await p.attached()) > 0, 'the worker', 5000)
  const start = Date.now()
  await b.close()
  assert.ok(released - start < 2000, `released after ${released - start} ms`)
  assert.ok(Date.now() - released > 2000, 'it waited')
  assert.ok(Date.now() - start < 7000, `it took ${Date.now() - start} ms`)
})

test('with the first connection lost, the tabs of Relay go before anything starts without a pause', { timeout: 60000 }, async (t) => {
  const { url } = await borrowed(t)
  const { wire, other, lost } = await pair(t, url, [0, 0], async () => ({ continue: true }))
  let gone = false
  let early = false
  other.wait = (p) => (p.method === 'Target.disposeBrowserContext' ? after(500).then(() => void (gone = true)) : undefined)
  other.answer = (p) => {
    if (p.method === 'Target.setAutoAttach' && !p.sessionId && !gone) early = true
    return undefined
  }
  wire.cut()
  await until(async () => !!lost(), 'the loss', 5000)
  await lost()!.catch(() => {})
  await until(async () => !other.open(), 'the end', 10000)
  assert.ok(gone)
  assert.ok(!early)
})

for (const [lost, how, when] of ['before', 'after'].flatMap((when) => [['first', 'the policy goes off', when], ['second', 'the policy goes off', when], ['first', 'Relay closes', when], ['second', 'Relay closes', when]]))
  test(`a worker only the ${lost} connection has paused runs where that is lost as ${how}, ${when} the other hears of it`, { timeout: 60000 }, async (t) => {
    const p = await person(t)
    const { b, wire, other, held } = await pair(t, p.url, [0, 0], async () => ({ continue: true }))
    b.ready()
    const [gone, left] = lost === 'first' ? [wire, other] : [other, wire]
    // The other no longer pauses what starts, and this one still does.
    const never = new Promise<void>(() => {})
    let eased = 0
    const change = (p: Packet) => p.method === 'Target.setAutoAttach' && !p.sessionId && p.params.autoAttach && !p.params.waitForDebuggerOnStart
    gone.wait = (p) => (change(p) ? never : undefined)
    left.hear = (text) => {
      const { id } = JSON.parse(text)
      if (id && left.sent.some((p) => p.id === id && change(p))) eased++
    }
    const off = how === 'Relay closes' ? b.close() : Promise.all([b.unspare(), held()])
    await until(async () => eased > 0, 'the change', 5000)
    const ids = seen(gone, '/shared.js')
    gone.wait = (p) => (p.method === 'Runtime.runIfWaitingForDebugger' && ids().includes(p.sessionId!) ? never : undefined)
    const others = seen(left, '/shared.js')
    let hear = () => {}
    const noticed = new Promise<void>((resolve) => (hear = resolve))
    // What the other says to that is slow to arrive, and longer than the caller waits.
    let slow: Promise<void> | undefined
    if (when === 'after' && how === 'the policy goes off')
      left.wait = (p) => (slow ??= others().includes(p.sessionId!) ? after(2500) : undefined)
    if (when === 'before') left.keep = (text) => (text.includes('/shared.js') ? noticed : undefined)
    await p.start()
    await until(async () => ids().length > 0 && others().length > 0, 'the worker', 5000)
    if (when === 'after') await until(async () => left.sent.some((p) => others().includes(p.sessionId!)), 'the other to hear of it', 5000)
    gone.cut()
    await after(300)
    hear()
    await p.ran()
    await off
    await b.close()
  })

test("a person's tabs are not attached to as the policy goes off or Relay closes", { timeout: 60000 }, async (t) => {
  const p = await person(t)
  await p.start()
  await p.ran()
  for (const policed of [false, true]) {
    const wires = [await proxy(t, p.url), await proxy(t, p.url)]
    const from = source(wires[0].url)
    const b = await attachBrowser(from, memory(), { policed, patience: 0 })
    from.url = async () => wires[1].url
    b.ready()
    let held = async () => {}
    if (policed) {
      await b.spare(() => {}, () => ({ except: [] }))
      held = await guard(b, undefined, undefined, () => ({ except: [] }), async () => ({ continue: true }))
    }
    // Nor to a worker, where nothing was attached to before.
    const ids = wires.map((wire) => seen(wire, policed ? p.at : ''))
    await Promise.all([b.unspare(), held()])
    await b.close()
    assert.deepEqual(ids.flatMap((x) => x()), [])
  }
})

for (const how of ['the policy goes off', 'Relay closes'])
  test(`tabs a person opens as ${how} load`, { timeout: 60000 }, async (t) => {
    const p = await person(t)
    const { b, held } = await pair(t, p.url, [0, 0], async () => ({ continue: true }))
    b.ready()
    let more = true
    const opened: string[] = []
    const opening = (async () => {
      while (more) {
        opened.push((await p.owner('Target.createTarget', { url: p.at })).targetId)
        await after(10)
      }
    })()
    await until(async () => opened.length > 3, 'some tabs', 5000)
    await (how === 'Relay closes' ? b.close() : Promise.all([b.unspare(), held()]))
    more = false
    await opening
    await until(async () => {
      const { targetInfos } = await p.owner('Target.getTargets')
      return opened.every((id) => targetInfos.some((x) => x.targetId === id && x.title === 'Theirs' && !x.attached))
    }, 'each tab', 15000)
    await b.close()
  })

test('a browser that does not answer does not hold up the end of a connection', { timeout: 60000 }, async (t) => {
  const p = await person(t, 4000)
  const { b, wire, other } = await pair(t, p.url, [0, 0], async () => ({ continue: true }))
  b.ready()
  await p.start()
  const quick = async (what: string, work: Promise<unknown>, most: number) => {
    const start = Date.now()
    await work
    assert.ok(Date.now() - start < most, `${what} took ${Date.now() - start} ms`)
  }
  wire.answer = other.answer = () => 'hold'
  await quick('the end of the second', b.unspare(), 5000)
  await quick('the close', b.close(), 14000)
  await until(async () => !wire.open() && !other.open(), 'both to close', 5000)
})

test('two hundred requests at once all go on', { timeout: 60000 }, async (t) => {
  const { url } = await borrowed(t)
  const server = createServer((req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<title>Many</title>')).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => void server.close())
  const at = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  for (const delays of [[0, 0], [10, 10]]) {
    const { b, wire, send } = await pair(t, url, delays, async () => ({ continue: true }))
    await send('Page.navigate', { url: at + '/' })
    await loaded(send, '/')
    const before = wire.count('Browser.getVersion')
    await value(send, `globalThis.done=0;for(let i=0;i<200;i++)fetch('/?'+i).then(()=>done++);0`)
    await until(async () => (await value(send, 'done')) === 200, 'all of them', 10000)
    // They share the questions.
    assert.ok(wire.count('Browser.getVersion') - before < 100)
    await b.close()
  }
})

test('the first connection is asked first in a popup too', { timeout: 60000 }, async (t) => {
  const { url } = await borrowed(t)
  const server = createServer((req, res) => {
    const { port } = server.address() as AddressInfo
    const page: Record<string, string> = {
      '/popup': `<iframe src="http://localhost:${port}/frame"></iframe>`,
      '/frame': `<script>fetch('/post',{method:'POST',body:'x'}).catch(()=>{})</script>`,
    }
    res.writeHead(200, { 'content-type': 'text/html' }).end(page[req.url!] ?? '<title>Opens</title>')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => void server.close())
  const at = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  for (const delays of [[0, 0], [0, 15], [0, 15], [15, 0]]) {
    const order: string[] = []
    let go = () => {}
    const { b, wire, other, send } = await pair(t, url, delays, async (r) => {
      if (r.method === 'POST') await new Promise<void>((resolve) => (go = resolve))
      return { continue: true }
    })
    for (const [name, link] of [['first', wire], ['second', other]] as const)
      link.hear = (text) => {
        const { method, params } = JSON.parse(text)
        if (method === 'Fetch.requestPaused' && params.request.method === 'POST') order.push(name)
      }
    await send('Page.navigate', { url: at + '/' })
    await loaded(send, '/')
    await value(send, `void window.open('/popup')`)
    await until(async () => order.length > 0, 'a request', 5000)
    await new Promise((r) => setTimeout(r, 100))
    // The first still has it, and only what it lets go comes to the second.
    assert.deepEqual(order, ['first'], delays.join('/'))
    go()
    await until(async () => order.length > 1, 'the second', 5000)
    await b.close()
  }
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

  // Ended on purpose, it is not missed.
  from.url = only
  let gone = 0
  const count = wire.urls.length
  await b.spare(() => void gone++)
  assert.equal(wire.open(), 2)
  await b.unspare()
  await until(async () => wire.open() === 1, 'it to go', 5000)

  // One lost later is told, while the first still holds everything.
  await b.spare(() => void gone++)
  assert.equal(wire.urls.length, count + 2)
  assert.equal(gone, 0)
  wire.cutLast()
  await until(async () => gone === 1, 'word of it', 5000)
  assert.ok((await pages(b)).length)
})

test('a second connection that goes silent is missed as soon as the first would be', { timeout: 40000 }, async (t) => {
  const { url } = await borrowed(t)
  const wire = await proxy(t, url)
  const other = await proxy(t, url)
  const from = source(wire.url)
  const b = await attachBrowser(from, memory(), { policed: true, heartbeat: 1000 })
  t.after(() => b.close())
  from.url = async () => other.url
  let gone = false
  await b.spare(() => (gone = true))
  other.answer = () => 'hold'
  await until(async () => gone, 'word of it', 12000)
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
