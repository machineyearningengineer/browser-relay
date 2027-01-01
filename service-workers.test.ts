// The WebSockets of service workers, in a browser Relay started and in a borrowed one.
import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { WebSocketServer } from 'ws'
import { guard, register, reset, type Sockets } from './fetch.js'
import { launch } from './pipe.js'
import { chrome } from './probes.js'
import { attachBrowser } from './backends/attach.js'
import { borrowed, memory, proxy, type Packet } from './backends/testing.js'

type Test = import('node:test').TestContext
type Send = (method: any, params?: any) => Promise<any>
async function until(ok: () => unknown, what: () => unknown = () => '') {
  for (let i = 0; !(await ok()); i++) {
    assert.ok(i < 800, 'timed out: ' + ok + JSON.stringify(what()))
    await new Promise((r) => setTimeout(r, 25))
  }
}

// A site whose service worker answers for its pages. It tries a socket as it starts, and
// again when asked on the channel 'ask'. `hits` has each socket that reached the site,
// and what each that did not says.
async function site(t: Test) {
  const hits: string[] = []
  const tries = (name: string) =>
    `{ const name = ${name}; const s = new WebSocket('ws://' + (self.home ?? location.host) + '/' + name); s.onopen = () => s.close(); s.onerror = () => fetch('/stopped?' + name) }`
  const code: Record<string, string> = {
    '/service.js': `${tries(`'start'`)}; fetch('/refused', { method: 'POST' }).catch(() => {}); new BroadcastChannel('ask').onmessage = (e) => ${tries('e.data')}
      onfetch = (e) => e.respondWith(fetch(e.request)); oninstall = () => skipWaiting(); onactivate = (e) => e.waitUntil(clients.claim())`,
    '/own.js': tries(`'own'`),
    '/shared.js': tries(`'shared'`),
    '/framed.js': tries(`'framed'`),
  }
  const server = createServer((req, res) => {
    const { pathname, search } = new URL(req.url!, 'http://x')
    if (pathname === '/refused') hits.push('refused')
    if (pathname === '/stopped') hits.push('stopped ' + search.slice(1))
    res.setHeader('content-type', pathname in code ? 'text/javascript' : 'text/html')
    res.end(code[pathname] ?? (pathname === '/framed' ? `<script>onload = () => setTimeout(() => new Worker('/framed.js'), 500)</script>` : `<title>Page</title>${pathname === '/inline' ? `<script>${tries(`'inline'`)}</script>` : ''}`))
  }).listen(0, '127.0.0.1')
  new WebSocketServer({ server }).on('connection', (_, req) => hits.push('socket ' + req.url!.slice(1)))
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const { port } = server.address() as import('node:net').AddressInfo
  return { hits, url: `http://127.0.0.1:${port}/`, other: `http://localhost:${port}/`, seen: (hit: string) => until(() => hits.includes(hit), () => hits) }
}
const run = (send: Send, expression: string) => send('Runtime.evaluate', { expression: expression + ';0' })
const ask = (send: Send, name: string) => run(send, `new BroadcastChannel('ask').postMessage('${name}')`)
async function visit(send: Send, url: string) {
  await send('Page.navigate', { url })
  const at = () =>
    send('Runtime.evaluate', { expression: 'document.readyState + location.href', returnByValue: true })
      .then(({ result }) => result.value === 'complete' + url)
      .catch(() => false)
  await until(at)
}
const serve = (send: Send) =>
  send('Runtime.evaluate', {
    expression: `navigator.serviceWorker.register('/service.js').then(() => navigator.serviceWorker.ready).then(() => 1)`,
    awaitPromise: true,
  })

test('a service worker from an earlier visit is set up before it runs', { skip: !chrome, timeout: 60000 }, async (t) => {
  const { hits, url, other, seen } = await site(t)
  const profile = mkdtempSync(join(tmpdir(), 'relay-service-'))
  let browser = await launch(chrome!, profile, false)
  t.after(async () => {
    await browser.close()
    rmSync(profile, { recursive: true, force: true })
    reset()
  })
  const tab = async (another = false) => {
    const targetId = another
      ? (await browser.root('Target.createTarget', { url: 'about:blank' })).targetId
      : (await browser.root('Target.getTargets')).targetInfos.find((x) => x.type === 'page')!.targetId
    return browser.session(await browser.attach(targetId)) as Send
  }
  let page = await tab()
  await visit(page, url)
  await serve(page)
  await seen('socket start')
  await browser.close()

  browser = await launch(chrome!, profile, false)
  hits.length = 0
  reset()
  register({ name: 'test', decide: () => undefined })
  let stop: Sockets = { except: [] }
  // What Relay sends each service worker of the site, over whichever session.
  const sent = new Map<string, string[]>()
  const sessions = new Map<string, string>()
  const types = new Map<string, string[]>()
  browser.events.prependListener('Target.attachedToTarget', ({ sessionId, targetInfo, waitingForDebugger }, source) => {
    if (source && waitingForDebugger) types.set(targetInfo.type, [...(types.get(targetInfo.type) ?? []), sessionId])
    if (targetInfo.type !== 'service_worker' || !targetInfo.url.startsWith(url)) return
    sessions.set(sessionId, targetInfo.targetId)
    if (!sent.has(targetInfo.targetId)) sent.set(targetInfo.targetId, [])
  })
  const start = () =>
    guard(
      {
        ...browser,
        session: (id: string) => (method: any, ...params: any[]) => {
          sent.get(sessions.get(id)!)?.push(method)
          return (browser.session(id) as any)(method, ...params)
        },
      },
      undefined,
      undefined,
      () => stop,
    )
  let held = await start()
  page = await tab()
  await visit(page, url)
  await until(() => hits.some((h) => h.endsWith(' start')), () => hits)
  const [methods] = [...sent.values()]
  const [rule, runs] = ['Network.emulateNetworkConditionsByRule', 'Runtime.runIfWaitingForDebugger'].map((m) => methods.indexOf(m))
  assert.ok(rule >= 0 && rule < runs, methods.join())
  assert.equal(methods.filter((m) => m === 'Runtime.runIfWaitingForDebugger').length, 1)

  // Another tab has the same one. What else a page starts is still held through the page.
  const second = await tab(true)
  await visit(second, url)
  await ask(second, 'two')
  await seen('stopped two')
  await run(page, `new Worker('/own.js'); new SharedWorker('/shared.js'); document.body.append(Object.assign(document.createElement('iframe'), { src: '${other}framed' }))`)
  for (const name of ['own', 'shared', 'framed']) await seen('stopped ' + name)
  for (const type of ['worker', 'iframe']) assert.ok(types.get(type)?.length, type)
  assert.ok(!types.has('service_worker'))
  assert.deepEqual(hits.filter((h) => h.startsWith('socket')), [])

  // It follows each change as it runs.
  for (const [name, except] of [['allowed', [url.slice(0, -1)]], ['refused', []], ['person', undefined], ['again', []]] as const) {
    stop = except && { except: [...except] }
    await held.refresh()
    await ask(page, name)
    await seen((name === 'allowed' || name === 'person' ? 'socket ' : 'stopped ') + name)
  }
  await held()
  await ask(page, 'off')
  await seen('socket off')
  held = await start()
  await ask(second, 'on')
  await seen('stopped on')
  assert.deepEqual(hits.filter((h) => h.startsWith('socket')), ['socket allowed', 'socket person', 'socket off'])
  await held()
})

test("in a borrowed browser a person's own service worker is left alone, and Relay's is held", { skip: !chrome, timeout: 60000 }, async (t) => {
  const mine = await site(t)
  const theirs = await site(t)
  const { url, owner, session } = await borrowed(t, { cache: false })
  const wires = [await proxy(t, url), await proxy(t, url)]
  const from = { url: async () => wires[0].url, release: async () => {} }
  const b = await attachBrowser(from, memory(), { policed: true, patience: 0 })
  from.url = async () => wires[1].url
  const stops = (): Sockets => ({ except: [] })
  await b.spare(() => {}, stops)
  // Each connection's sessions on the person's service worker.
  const left = wires.map((wire) => {
    const ids = new Set<string>()
    const mineToo = new Set<string>()
    wire.hear = (text) => {
      const { method, params, sessionId } = JSON.parse(text)
      if (method !== 'Target.attachedToTarget') return
      if (params.targetInfo.url.startsWith(theirs.url)) ids.add(params.sessionId)
      // Those on Relay's own that came through its page.
      if (sessionId && params.targetInfo.type === 'service_worker') mineToo.add(params.sessionId)
    }
    return { wire, ids, mineToo }
  })
  const go = async () => ({ continue: true }) as const
  const held = await guard(b, undefined, undefined, stops, go)
  b.ready()

  const { targetId } = await owner('Target.createTarget', { url: 'about:blank' })
  const person = session((await owner('Target.attachToTarget', { targetId, flatten: true })).sessionId) as Send
  await visit(person, theirs.url)
  await serve(person)
  await theirs.seen('socket start')

  const [page] = (await b.root('Target.getTargets')).targetInfos.filter((x) => x.type === 'page')
  const relay = b.session(await b.attach(page.targetId)) as Send
  await visit(relay, mine.url)
  await serve(relay)
  await mine.seen('stopped start')
  await ask(relay, 'mine')
  await mine.seen('stopped mine')
  // Here each connection holds it through the page as well.
  for (const { mineToo } of left) assert.ok(mineToo.size)
  await ask(person, 'theirs')
  await theirs.seen('socket theirs')

  await held()
  b.unspare()
  // The second connection's rule goes once the browser sees that it closed.
  await until(async () => (await ask(relay, 'off'), mine.hits.includes('socket off')), () => mine.hits)
  await ask(person, 'after')
  await theirs.seen('socket after')
  assert.deepEqual([...new Set(mine.hits.filter((h) => h.startsWith('socket')))], ['socket off'])
  assert.ok(!theirs.hits.some((h) => h.startsWith('stopped')))
  for (const { wire, ids } of left) {
    assert.ok(ids.size)
    const told = wire.sent.filter((p: Packet) => ids.has(p.sessionId!)).map((p) => p.method)
    assert.deepEqual([...new Set(told)], ['Runtime.runIfWaitingForDebugger'])
  }
  await b.close()
})

// Ends the process of every page and worker, as a crash does.
async function crash(root: Send) {
  const { processInfo } = await root('SystemInfo.getProcessInfo')
  for (const { type, id } of processInfo) if (type === 'renderer') process.kill(id, 'SIGKILL')
}
const ends = (events: import('node:events').EventEmitter, url: string) => {
  const ids = new Set<string>()
  let ended = 0
  events.prependListener('Target.attachedToTarget', ({ sessionId, targetInfo }) => {
    if (targetInfo.type === 'service_worker' && targetInfo.url.startsWith(url)) ids.add(sessionId)
  })
  events.on('Inspector.targetCrashed', (_, source) => ids.has(source) && ended++)
  return (times: number) => until(() => ended >= times, () => ended)
}

for (const how of ['its process ended', 'Chrome stopped it'])
  test(`a service worker starts again under the policy after ${how}`, { skip: !chrome, timeout: 60000 }, async (t) => {
    const { hits, url, seen } = await site(t)
    const profile = mkdtempSync(join(tmpdir(), 'relay-service-'))
    const browser = await launch(chrome!, profile, false)
    t.after(async () => {
      await browser.close()
      rmSync(profile, { recursive: true, force: true })
      reset()
    })
    reset()
    register({ name: 'test', decide: (r) => (r.url.endsWith('/refused') ? { block: 'policy' } : undefined) })
    const ended = ends(browser.events, url)
    // What it is sent from each start on.
    const workers = new Set<string>()
    let sent: string[] = []
    browser.events.prependListener('Target.attachedToTarget', (e) => {
      if (e.targetInfo.type === 'service_worker' && e.targetInfo.url.startsWith(url)) workers.add(e.sessionId)
    })
    browser.events.prependListener('Inspector.targetReloadedAfterCrash', (_, source) => {
      if (workers.has(source)) sent = []
    })
    let stop: Sockets = { except: [] }
    const held = await guard(
      {
        ...browser,
        session: (id: string) => (method: any, ...params: any[]) => {
          if (workers.has(id)) sent.push(method)
          return (browser.session(id) as any)(method, ...params)
        },
      },
      undefined,
      undefined,
      () => stop,
    )
    const tab = async () => {
      const { targetId } = await browser.root('Target.createTarget', { url: 'about:blank' })
      return browser.session(await browser.attach(targetId)) as Send
    }
    const end = async (page: Send, times: number) => {
      if (how === 'its process ended') await crash(browser.root as Send)
      else {
        await page('ServiceWorker.enable')
        await page('ServiceWorker.stopAllWorkers')
      }
      await ended(times)
    }
    let page = await tab()
    await visit(page, url)
    await serve(page)
    await seen('stopped start')

    // A change as it is down is made, and holds once it is back.
    await end(page, 1)
    hits.length = 0
    stop = { except: ['http://other.test'] }
    await held.refresh()
    page = await tab()
    await visit(page, url)
    await seen('stopped start')
    // Its rules are sent again, and before it is let go.
    const [rule, runs] = ['Network.emulateNetworkConditionsByRule', 'Runtime.runIfWaitingForDebugger'].map((m) => sent.indexOf(m))
    assert.ok(rule >= 0 && rule < runs, sent.join())
    await ask(page, 'again')
    await seen('stopped again')
    stop = { except: [url.slice(0, -1)] }
    await held.refresh()
    await ask(page, 'allowed')
    await seen('socket allowed')
    stop = { except: [] }
    await held.refresh()

    // So is one on its way as it goes down.
    await end(page, 2)
    page = await tab()
    await visit(page, url)
    await ask(page, 'twice')
    await seen('stopped twice')
    assert.deepEqual(hits.filter((h) => /^(socket|refused)/.test(h)), ['socket allowed'])

    // The policy can go off as it is down.
    await end(page, 3)
    await held()
    page = await tab()
    await visit(page, url)
    await seen('socket start')
  })

// Each crash is of a tab whose own script opens a socket as it loads. The rules Relay
// sends that tab once it is back are held up, so only those sent before can count.
for (const when of ['before the change', 'during the change', 'twice', 'and is changed twice', 'and the policy goes off'])
  test(`a tab that crashes ${when} has what holds as it loads again`, { skip: !chrome, timeout: 60000 }, async (t) => {
    const { hits, url, seen } = await site(t)
    const profile = mkdtempSync(join(tmpdir(), 'relay-service-'))
    const browser = await launch(chrome!, profile, false)
    t.after(async () => {
      await browser.close()
      rmSync(profile, { recursive: true, force: true })
      reset()
    })
    reset()
    register({ name: 'test', decide: () => undefined })
    const allowed = { except: [url.slice(0, -1)] }
    const { targetId } = (await browser.root('Target.getTargets')).targetInfos.find((x) => x.type === 'page')!
    const own = new Set<string>()
    let crashes = 0
    let back: Promise<void> | undefined
    // Called once Relay has asked the tab for something.
    let asked: (() => void) | undefined
    browser.events.prependListener('Target.attachedToTarget', (e, source) => {
      if (!source && e.targetInfo.targetId === targetId) own.add(e.sessionId)
    })
    browser.events.prependListener('Inspector.targetReloadedAfterCrash', (_, source) => {
      if (own.has(source)) back = new Promise((r) => setTimeout(r, 400))
    })
    browser.events.on('Target.targetCrashed', (e) => e.targetId === targetId && crashes++)
    await browser.root('Target.setDiscoverTargets', { discover: true })
    let stop: Sockets = allowed
    const held = await guard(
      {
        ...browser,
        session: (id: string) => async (method: any, ...params: any[]) => {
          if (own.has(id) && method.startsWith('Network.')) await back
          const reply = (browser.session(id) as any)(method, ...params)
          if (own.has(id) && method === 'Network.enable') asked?.()
          return reply
        },
      },
      undefined,
      undefined,
      () => stop,
    )
    const page = browser.session(await browser.attach(targetId)) as Send
    await visit(page, url + 'inline')
    await seen('socket inline')
    const change = async (to: Sockets) => {
      stop = to
      await held.refresh()
    }
    const down = async (times: number) => {
      await crash(browser.root as Send)
      await until(() => crashes >= times)
    }
    if (when === 'during the change') {
      // It answers nothing more, so the change is under way until it ends.
      page('Runtime.evaluate', { expression: 'for (;;);' }).catch(() => {})
      const sent = new Promise<void>((r) => (asked = r))
      const changed = change({ except: [] })
      await sent
      await down(1)
      await changed
    } else {
      await down(1)
      if (when === 'and is changed twice') await change({ except: ['http://other.test'] })
      await change({ except: [] })
      if (when === 'and the policy goes off') await held()
    }
    hits.length = 0
    await visit(page, url + 'inline')
    await seen(when === 'and the policy goes off' ? 'socket inline' : 'stopped inline')
    if (when === 'twice') {
      await down(2)
      hits.length = 0
      await visit(page, url + 'inline')
      await seen('stopped inline')
    }
    if (when === 'and the policy goes off') return
    assert.ok(!hits.includes('socket inline'))
    await held()
  })

test("in a borrowed browser Relay's service worker starts again under the policy, and a person's as ever", { skip: !chrome, timeout: 60000 }, async (t) => {
  const mine = await site(t)
  const theirs = await site(t)
  const { url, owner, session } = await borrowed(t, { cache: false })
  const wires = [await proxy(t, url), await proxy(t, url)]
  const from = { url: async () => wires[0].url, release: async () => {} }
  const b = await attachBrowser(from, memory(), { policed: true, patience: 0 })
  from.url = async () => wires[1].url
  const stops = (): Sockets => ({ except: [] })
  await b.spare(() => {}, stops)
  const ended = ends(b.events, mine.url)
  const held = await guard(b, undefined, undefined, stops, async (r) => (r.url.endsWith('/refused') ? { block: 'policy' } : { continue: true }))
  b.ready()
  const person = async () => {
    const { targetId } = await owner('Target.createTarget', { url: 'about:blank' })
    return session((await owner('Target.attachToTarget', { targetId, flatten: true })).sessionId) as Send
  }
  const [page] = (await b.root('Target.getTargets')).targetInfos.filter((x) => x.type === 'page')
  const a = b.session(await b.attach(page.targetId)) as Send
  let c = await person()
  await visit(a, mine.url)
  await serve(a)
  await mine.seen('stopped start')
  await visit(c, theirs.url)
  await serve(c)
  await theirs.seen('socket start')

  await crash(owner as Send)
  await ended(1)
  mine.hits.length = theirs.hits.length = 0
  await Promise.all([held.refresh(), b.refresh()])
  c = await person()
  await visit(c, theirs.url)
  await theirs.seen('socket start')
  await visit(a, mine.url)
  await mine.seen('stopped start')
  await ask(a, 'again')
  await mine.seen('stopped again')
  assert.deepEqual(mine.hits.filter((h) => /^(socket|refused)/.test(h)), [])
  await b.close()
})
