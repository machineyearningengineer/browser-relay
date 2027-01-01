// Fetch interception (fetch.ts): handlers decide every request any target
// makes, fail closed, never log URLs, and tell the agent's goto apart.
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  DEADLINE,
  decide,
  guard,
  register,
  reset,
  type PausedRequest,
} from './fetch.js'
import { launch, navigate } from './pipe.js'
import { chrome } from './probes.js'

const SECRET = 'https://example.test/reset/TOKEN-secret'
const request = (url = SECRET): PausedRequest => ({
  url,
  method: 'GET',
  resourceType: 'Document',
  frameId: 'main',
  navigation: true,
  redirect: false,
  initiator: 'page',
})

// A browser that records commands. `busy` makes that many commands fail as a
// full transport does before they succeed.
function fake(busy = 0) {
  const events = new EventEmitter()
  const calls: [string | undefined, string, any][] = []
  let failing = busy
  const session =
    (sessionId?: string) => async (method: string, params?: any) => {
      if (/^Fetch\.(continue|fail)Request$/.test(method) && failing > 0) {
        failing--
        throw Error('Unavailable')
      }
      calls.push([sessionId, method, params])
      if (method === 'Target.getTargets') return { targetInfos: [] }
      if (sessionId === 'broken' && method === 'Fetch.enable') throw Error('no')
      return {}
    }
  const browser = { root: session(), session, events }
  const attach = (
    sessionId: string,
    targetId: string,
    type = 'page',
    waiting = true,
    source?: string,
  ) =>
    events.emit(
      'Target.attachedToTarget',
      {
        sessionId,
        targetInfo: { targetId, type },
        waitingForDebugger: waiting,
      },
      source,
    )
  const pause = (sessionId: string, requestId: string, extra = {}) =>
    events.emit(
      'Fetch.requestPaused',
      {
        requestId,
        request: { url: SECRET, method: 'GET' },
        frameId: 'main',
        resourceType: 'Document',
        ...extra,
      },
      sessionId,
    )
  const answered = async (n: number) => {
    for (let i = 0; i < 400; i++) {
      const done = calls.filter(([, m]) =>
        /^Fetch\.(continue|fail)Request$/.test(m),
      )
      if (done.length >= n) return done
      await new Promise((r) => setTimeout(r, 5))
    }
    throw Error('Requests left paused')
  }
  const settle = () => new Promise((r) => setTimeout(r, 20))
  return { browser, events, calls, attach, pause, answered, settle }
}

test('with no handler nothing is enabled or paused', async () => {
  reset()
  const f = fake()
  await guard(f.browser)
  f.attach('s1', 'main')
  await f.settle()
  assert.deepEqual(f.calls, [])
})

test('the first verdict wins, undecided continues, and every failure blocks', async (t) => {
  t.after(reset)
  reset()
  register({ name: 'quiet', decide: () => undefined })
  register({
    name: 'policy',
    decide: (r) =>
      r.url.endsWith('/allow')
        ? { continue: true }
        : r.url.endsWith('/block')
          ? { block: SECRET }
          : undefined,
  })
  register({ name: 'late', decide: () => ({ block: 'reached' }) })
  assert.deepEqual(await decide(request('https://a.test/allow')), {
    continue: true,
  })
  assert.deepEqual(await decide(request('https://a.test/block')), {
    block: SECRET,
  })
  assert.deepEqual(await decide(request('https://a.test/other')), {
    block: 'reached',
  })
  reset()
  register({ name: 'none', decide: () => undefined })
  assert.deepEqual(await decide(request()), { continue: true })
  for (const [name, broken] of [
    [
      'throws',
      () => {
        throw Error(SECRET)
      },
    ],
    [
      'throws null',
      () => {
        throw null
      },
    ],
    ['rejects', () => Promise.reject(Error(SECRET))],
    ['nonsense', () => ({ maybe: true }) as any],
  ] as const) {
    reset()
    register({ name, decide: broken as any })
    register({ name: 'never', decide: () => ({ continue: true }) })
    const v = await decide(request())
    assert.ok('block' in v && !v.block.includes('secret'), name)
  }
})

test(
  'a slow handler blocks, synchronous or not',
  { timeout: 3 * DEADLINE },
  async (t) => {
    t.after(reset)
    reset()
    register({
      name: 'busy',
      decide: () => {
        const end = Date.now() + DEADLINE + 100
        while (Date.now() < end);
        return { continue: true }
      },
    })
    assert.ok('block' in (await decide(request())))
    reset()
    register({ name: 'idle', decide: () => new Promise(() => {}) })
    assert.ok('block' in (await decide(request())))
  },
)

test('new targets run only after interception, children too; the driver’s sessions are never adopted', async (t) => {
  t.after(reset)
  reset()
  register({ name: 'pass', decide: () => undefined })
  const f = fake()
  const stop = await guard(f.browser)
  t.after(stop)
  assert.ok(
    f.calls.some(
      ([s, m, p]) =>
        s === undefined &&
        m === 'Target.setAutoAttach' &&
        p.waitForDebuggerOnStart,
    ),
  )
  // A popup paused at start: Fetch, then its own children, then it runs.
  f.attach('popup', 'p1')
  // The driver's own session on a page: not waiting, from the root.
  f.attach('driver', 'p2', 'page', false)
  await f.settle()
  // A cross-site frame and a service worker under the popup's session.
  f.attach('frame', 'f1', 'iframe', false, 'popup')
  f.attach('sw', 'w1', 'service_worker', true, 'popup')
  // A dedicated worker runs at once; its frame's interception sees it.
  f.attach('dw', 'd1', 'worker', true, 'popup')
  // A frame the driver's own session auto-attached, paused at start: the
  // driver's, not ours.
  f.attach('driver-frame', 'f2', 'iframe', true, 'driver')
  // One frame reported to both, in either order: ours is adopted.
  f.attach('driver-f3', 'f3', 'iframe', true, 'driver')
  f.attach('ours-f3', 'f3', 'iframe', true, 'popup')
  f.attach('ours-f4', 'f4', 'iframe', true, 'popup')
  f.attach('driver-f4', 'f4', 'iframe', true, 'driver')
  await f.settle()
  const on = (s: string) => f.calls.filter(([x]) => x === s).map(([, m]) => m)
  assert.deepEqual(on('popup'), [
    'Fetch.enable',
    'Target.setAutoAttach',
    'Runtime.runIfWaitingForDebugger',
  ])
  assert.deepEqual(on('frame'), ['Fetch.enable', 'Target.setAutoAttach'])
  assert.deepEqual(on('sw'), [
    'Fetch.enable',
    'Runtime.runIfWaitingForDebugger',
  ])
  assert.deepEqual(on('dw'), ['Runtime.runIfWaitingForDebugger'])
  assert.deepEqual(on('driver'), [])
  assert.deepEqual(on('driver-frame'), [])
  for (const ours of ['ours-f3', 'ours-f4'])
    assert.deepEqual(on(ours), [
      'Fetch.enable',
      'Target.setAutoAttach',
      'Runtime.runIfWaitingForDebugger',
    ])
  assert.deepEqual(on('driver-f3'), [])
  assert.deepEqual(on('driver-f4'), [])
  // Requests on the driver's session are not ours to answer.
  f.pause('driver', 'r0')
  f.pause('popup', 'r1')
  const [[s]] = await f.answered(1)
  assert.equal(s, 'popup')
})

test('startup waits for every adoption it began', async (t) => {
  t.after(reset)
  reset()
  register({ name: 'pass', decide: () => undefined })
  const events = new EventEmitter()
  let release!: () => void
  const held = new Promise<void>((r) => (release = r))
  const session =
    (sessionId?: string) => async (method: string, _params?: any) => {
      if (method === 'Target.getTargets')
        return {
          targetInfos: [
            { targetId: 'p1', type: 'page' },
            { targetId: 'f1', type: 'iframe' },
          ],
        }
      if (method === 'Target.attachToTarget') return { sessionId: 'page' }
      // The page's own auto-attach reports its running frame at once, and
      // Fetch on that frame is slow to answer.
      if (sessionId === 'page' && method === 'Target.setAutoAttach')
        events.emit(
          'Target.attachedToTarget',
          {
            sessionId: 'frame',
            targetInfo: { targetId: 'f1', type: 'iframe' },
            waitingForDebugger: false,
          },
          'page',
        )
      if (sessionId === 'frame' && method === 'Fetch.enable') await held
      return {}
    }
  let ready = false
  const started = guard({ root: session(), session, events }).then((stop) => {
    ready = true
    return stop
  })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(ready, false)
  release()
  t.after(await started)
  assert.equal(ready, true)
})

test('a worker that ends before it is attached to does not stop the start, one still there does', async (t) => {
  t.after(reset)
  reset()
  register({ name: 'pass', decide: () => undefined })
  for (const ends of [true, false]) {
    let asked = 0
    const worker = { targetId: 'w1', type: 'shared_worker' }
    const session = () => async (method: string, params?: any) => {
      if (method === 'Target.getTargets')
        return { targetInfos: asked++ && ends ? [] : [worker] }
      if (params?.targetId === 'w1') throw Error('CDP command failed')
      return {}
    }
    const started = guard({ root: session(), session, events: new EventEmitter() })
    if (ends) t.after(await started)
    else await assert.rejects(started, /CDP command failed/)
  }
})

test('a target that cannot be intercepted is closed, and never let go', async (t) => {
  t.after(reset)
  reset()
  register({ name: 'pass', decide: () => undefined })
  const f = fake()
  const lines: string[] = []
  t.after(await guard(f.browser, undefined, (l) => lines.push(l)))
  f.attach('broken', 'b1')
  await f.settle()
  assert.ok(
    f.calls.some(
      ([s, m, p]) =>
        s === undefined && m === 'Target.closeTarget' && p.targetId === 'b1',
    ),
  )
  // What it was loading ends first.
  const at = (method: string) => f.calls.findIndex(([, m]) => m === method)
  assert.ok(at('Page.stopLoading') >= 0 && at('Page.stopLoading') < at('Target.closeTarget'))
  assert.ok(
    !f.calls.some(
      ([s, m]) => s === 'broken' && m === 'Runtime.runIfWaitingForDebugger',
    ),
  )
})

test('a tab that could not be set up or closed does not hold up a change', async (t) => {
  reset()
  register({ name: 'pass', decide: () => undefined })
  const f = fake()
  const root = async (method: string, params?: any) => {
    if (method === 'Target.closeTarget') throw Error('no')
    return (f.browser.root as any)(method, params)
  }
  // As one that cannot reach its opener: it answers this only once it runs.
  const session = (id: string) => async (method: string, params?: any) =>
    method === 'Network.enable' ? new Promise(() => {}) : f.browser.session(id)(method, params)
  let except = ['https://a.test']
  const stop = await guard({ ...f.browser, root, session } as any, undefined, undefined, () => ({ except }))
  t.after(async () => {
    await stop()
    reset()
  })
  f.attach('broken', 'b1')
  await f.settle()
  except = []
  assert.equal(await Promise.race([stop.refresh().then(() => 'done'), new Promise((r) => setTimeout(r, 1000, 'held up'))]), 'done')
  assert.ok(f.calls.some(([s, m]) => s === 'broken' && m === 'Network.emulateNetworkConditionsByRule'))
})

test('a full transport delays an answer but never drops one', async (t) => {
  t.after(reset)
  reset()
  register({
    name: 'half',
    decide: (r) => (r.url.endsWith('1') ? { block: 'x' } : undefined),
  })
  const f = fake(70)
  t.after(await guard(f.browser))
  f.attach('s1', 'main')
  await f.settle()
  for (let i = 0; i < 65; i++)
    f.pause('s1', 'r' + i, {
      request: { url: 'https://a.test/' + i, method: 'GET' },
    })
  const done = await f.answered(65)
  assert.deepEqual(new Set(done.map(([, , p]) => p.requestId)).size, 65)
  // After its target goes, nothing more is answered on that session.
  f.events.emit('Target.detachedFromTarget', { sessionId: 's1' })
  f.pause('s1', 'gone')
  await f.settle()
  assert.ok(!f.calls.some(([, , p]) => p?.requestId === 'gone'))
})

test('logs carry no URL; attribution needs the agent’s say for a main-frame document', async (t) => {
  t.after(reset)
  reset()
  const seen: PausedRequest[] = []
  register({
    name: 'record',
    decide: (r) => {
      seen.push(r)
      return { block: 'reason with ' + SECRET }
    },
  })
  const f = fake()
  const lines: string[] = []
  const asked: string[][] = []
  t.after(
    await guard(
      f.browser,
      (target, url, method) => (asked.push([target, url, method]), true),
      (l) => lines.push(l),
    ),
  )
  f.attach('s1', 'main')
  await f.settle()
  f.pause('s1', 'r1')
  f.pause('s1', 'r2', { redirectedRequestId: 'r1' })
  f.pause('s1', 'r3', { frameId: 'child' })
  f.pause('s1', 'r4', { resourceType: 'XHR' })
  await f.answered(4)
  assert.deepEqual(
    seen.map((r) => [r.initiator, r.navigation, r.redirect]),
    [
      ['agent', true, false],
      ['page', true, true],
      ['page', false, false],
      ['page', false, false],
    ],
  )
  // Only the plain main-frame document was put to the agent's check.
  assert.deepEqual(asked, [['main', SECRET, 'GET']])
  assert.ok(
    lines.length &&
      lines.every((l) => !l.includes('TOKEN') && !l.includes('example')),
  )
})

test('a worker whose rule cannot be set waits only in a browser Relay started', async (t) => {
  for (const alone of [true, false, undefined])
    for (const fails of ['', 'Network.enable', 'Network.emulateNetworkConditionsByRule', 'Target.setAutoAttach']) {
      reset()
      register({ name: 'test', decide: () => undefined })
      const f = fake()
      const session = (id: string) => async (method: string, params?: any) => {
        const answer = await f.browser.session(id)(method, params)
        if (id === 'worker' && method === fails) throw Error('no')
        return method === 'Runtime.evaluate' ? { result: { objectId: 'gate' } } : answer
      }
      const stop = await guard({ ...f.browser, session, alone } as any, undefined, undefined, () => ({ except: [] }))
      t.after(async () => {
        await stop()
        reset()
      })
      f.attach('page', 'p1')
      await new Promise((r) => setTimeout(r, 10))
      f.attach('worker', 'w1', 'worker', true, 'page')
      await new Promise((r) => setTimeout(r, 10))
      const sent = f.calls.filter(([id]) => id === 'worker').map(([, method]) => method)
      assert.equal(sent.includes('Runtime.runIfWaitingForDebugger'), !alone || !fails, `${alone} ${fails}`)
    }
})

test('a tab that is slow to start is sent the latest WebSocket rule last', async (t) => {
  reset()
  register({ name: 'test', decide: () => undefined })
  const f = fake()
  const answers: (() => void)[] = []
  const rules: number[] = []
  let except = ['https://a.test']
  const browser = {
    ...f.browser,
    session: (id: string) => async (method: string, params?: any) => {
      if (method === 'Network.enable') await new Promise<void>((go) => answers.push(go))
      if (method === 'Network.emulateNetworkConditionsByRule')
        rules.push(params.matchedNetworkConditions.length)
      return f.browser.session(id)(method, params)
    },
  }
  const stop = await guard(browser as any, undefined, undefined, () => ({ except }))
  t.after(async () => {
    await stop()
    reset()
  })
  const settle = () => new Promise((r) => setTimeout(r, 20))
  f.attach('page', 'p1')
  await settle()
  except = []
  const refreshed = stop.refresh()
  await settle()
  while (answers.length) answers.pop()!()
  await refreshed
  await settle()
  // One for each site allowed, and two for the rest.
  assert.equal(rules[0], 3)
  assert.equal(rules.at(-1), 2)
})

test(
  'a link to a new tab loads, and its first WebSocket is stopped',
  { skip: !chrome, timeout: 30000 },
  async (t) => {
    const hits: string[] = []
    const server = createServer((req, res) => {
      hits.push(req.url!)
      res.writeHead(200, { 'content-type': 'text/html' }).end(
        req.url === '/'
          ? '<title>Links</title>'
          : `<script>new WebSocket(location.href.replace('http', 'ws')).onerror = () => fetch('/stopped' + location.pathname)</script>`,
      )
    }).listen(0, '127.0.0.1')
    server.on('upgrade', (req, socket) => {
      hits.push('socket ' + req.url)
      socket.destroy()
    })
    await once(server, 'listening')
    const url = `http://127.0.0.1:${(server.address() as any).port}/`
    const profile = mkdtempSync(join(tmpdir(), 'relay-fetch-'))
    const browser = await launch(chrome!, profile, false)
    t.after(async () => {
      await browser.close()
      server.close()
      server.closeAllConnections()
      rmSync(profile, { recursive: true, force: true })
      reset()
    })
    register({ name: 'test', decide: () => ({ continue: true }) })
    // The rule is slow to arrive, so a tab that does not wait for it is too early.
    const slow = (id: string) => {
      const send = browser.session(id) as (method: string, params?: object) => Promise<any>
      return async (method: string, params?: object) => {
        if (method === 'Network.emulateNetworkConditionsByRule')
          await new Promise((r) => setTimeout(r, 300))
        return send(method, params)
      }
    }
    await guard({ ...browser, session: slow }, undefined, undefined, () => ({ except: [] }))
    const { targetInfos } = await browser.root('Target.getTargets')
    const session = await browser.attach(targetInfos.find((x: any) => x.type === 'page')!.targetId)
    const send = browser.session(session)
    await send('Page.enable')
    await send('Page.setLifecycleEventsEnabled', { enabled: true })
    await navigate(browser.events, send, session, url)
    const ways = {
      opener: `open('/opener')`,
      noopener: `open('/noopener', '_blank', 'noopener')`,
      link: `const a = document.createElement('a'); a.href = '/link'; a.target = '_blank'; a.click()`,
    }
    for (const [name, expression] of Object.entries(ways)) {
      await send('Runtime.evaluate', { expression: `{${expression}}0`, userGesture: true })
      for (let i = 0; !hits.includes('/stopped/' + name); i++) {
        assert.ok(i < 200, name + ' did not load: ' + hits)
        await new Promise((r) => setTimeout(r, 25))
      }
    }
    assert.deepEqual(hits.filter((hit) => hit.startsWith('socket')), [])
  },
)

// Starts Chrome on a profile whose page asks for others ahead of a visit, and says
// which were fetched.
async function ahead(t: TestContext) {
  reset()
  const rules = (kind: string) =>
    `<script type="speculationrules">{"${kind}":[{"source":"list","urls":["/${kind}"],"eagerness":"immediate"}]}</script>`
  const hits: string[] = []
  const server = createServer((req, res) => {
    hits.push(req.url!)
    res
      .writeHead(200, { 'content-type': 'text/html' })
      .end(req.url === '/' ? '<title>Ahead</title>' + rules('prefetch') + rules('prerender') : '')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const profile = mkdtempSync(join(tmpdir(), 'relay-fetch-'))
  t.after(() => {
    server.close()
    rmSync(profile, { recursive: true, force: true })
    reset()
  })
  register({
    name: 'test',
    decide: (r) => (new URL(r.url).pathname === '/' ? undefined : { block: 'test' }),
  })
  const folder = join(profile, 'Default')
  const file = join(folder, 'Preferences')
  const visit = async () => {
    hits.length = 0
    const browser = await launch(chrome!, profile, false)
    try {
      const stop = await guard(browser)
      const { targetInfos } = await browser.root('Target.getTargets')
      const tab = targetInfos.find((x: any) => x.type === 'page')!.targetId
      const send = browser.session(await browser.attach(tab))
      await send('Page.navigate', { url: `http://127.0.0.1:${(server.address() as any).port}/` })
      await new Promise((r) => setTimeout(r, 2500))
      await stop()
    } finally {
      await browser.close()
    }
    return [...hits]
  }
  return { folder, file, visit, saved: () => JSON.parse(readFileSync(file, 'utf8')) }
}

test(
  'nothing is loaded ahead of a visit, in a new profile or one with settings',
  { skip: !chrome, timeout: 60000 },
  async (t) => {
    const { file, visit, saved } = await ahead(t)
    for (const kept of [undefined, { net: { network_prediction_options: 0, other: 1 }, relay: { kept: true } }]) {
      if (kept) {
        const { net: _, ...rest } = saved()
        writeFileSync(file, JSON.stringify({ ...rest, ...kept }))
      }
      assert.deepEqual(await visit(), ['/'])
      assert.equal(saved().net.network_prediction_options, 2)
    }
    // The rest of what was there is.
    assert.deepEqual(saved().relay, { kept: true })
  },
)

test(
  'settings that start with a byte order mark are kept',
  { skip: !chrome, timeout: 60000 },
  async (t) => {
    const { folder, file, visit, saved } = await ahead(t)
    mkdirSync(folder, { recursive: true })
    writeFileSync(file, '\uFEFF{"net":{"network_prediction_options":0},"relay":{"kept":true}}')
    assert.deepEqual(await visit(), ['/'])
    assert.equal(saved().net.network_prediction_options, 2)
    assert.deepEqual(saved().relay, { kept: true })
    assert.deepEqual(readdirSync(folder).filter((f) => f.includes('damaged')), [])
  },
)

for (const [name, text] of [
  ['cut short', '{"relay":{"kept":true},"net":{"network_pre'],
  ['only null', 'null'],
  ['empty', ''],
  ['a list', '[{"relay":{"kept":true}}]'],
] as const)
  test(
    `nor with settings that are damaged (${name}), and the damaged file is kept`,
    { skip: !chrome, timeout: 60000 },
    async (t) => {
      const { folder, file, visit, saved } = await ahead(t)
      mkdirSync(folder, { recursive: true })
      writeFileSync(file, text)
      assert.deepEqual(await visit(), ['/'])
      assert.equal(saved().net.network_prediction_options, 2)
      const aside = readdirSync(folder).filter((f) => f.startsWith('Preferences.damaged-'))
      assert.deepEqual(aside.map((f) => readFileSync(join(folder, f), 'utf8')), [text])
    },
  )

test(
  'a real page: popups, cross-site frames and service workers are intercepted; navigations are told apart',
  { skip: !chrome, timeout: 90000 },
  async (t) => {
    reset()
    const hits: string[] = []
    const server = createServer((req, res) => {
      hits.push(req.url!)
      if (req.url === '/r')
        return res.writeHead(302, { Location: '/final' }).end()
      const js = { 'Content-Type': 'text/javascript' }
      if (req.url === '/sw.js')
        return res.writeHead(200, js).end(
          `self.addEventListener('install', () => self.skipWaiting())
           self.addEventListener('activate', (e) => e.waitUntil(clients.claim()))
           self.addEventListener('message', (e) => fetch('/sw-blocked').then(() => e.source.postMessage('leaked'), () => e.source.postMessage('blocked')))`,
        )
      const body: Record<string, string> = {
        '/': `<title>start</title><script>
          fetch('/blocked').then(() => document.title = 'leaked', () => document.title = 'blocked')
        </script>`,
        '/go': `<title>go</title><script>location.href = '/r'</script>`,
        '/final': '<title>final</title>',
        '/popup': `<title>popup</title><script>fetch('/popup-blocked').catch(() => {})</script>`,
        '/frame': `<script>fetch('/frame-blocked').catch(() => {})</script>`,
        '/sw': `<title>sw</title><script>
          navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready).then((r) => {
            navigator.serviceWorker.onmessage = (e) => document.title = e.data
            r.active.postMessage('go')
          })
        </script>`,
      }
      res
        .writeHead(200, { 'Content-Type': 'text/html' })
        .end(body[req.url!] ?? '')
    }).listen(0, '127.0.0.1')
    await once(server, 'listening')
    const port = (server.address() as any).port
    const origin = `http://127.0.0.1:${port}`
    const profile = mkdtempSync(join(tmpdir(), 'relay-fetch-'))
    const browser = await launch(chrome!, profile, false)
    t.after(async () => {
      await browser.close()
      server.close()
      rmSync(profile, { recursive: true, force: true })
      reset()
    })
    const seen: PausedRequest[] = []
    register({
      name: 'test',
      decide: (r) => {
        seen.push(r)
        return /blocked$/.test(r.url) ? { block: 'test' } : undefined
      },
    })
    // The driver's rule (cdp.ts): the next GET of the agent's URL in its tab.
    let goto: string | undefined
    let tab = ''
    t.after(
      await guard(browser, (target, url, method) => {
        const mine =
          target === tab && method === 'GET' && url.split('#')[0] === goto
        if (mine) goto = undefined
        return mine
      }),
    )
    const { targetInfos } = await browser.root('Target.getTargets')
    tab = targetInfos.find((x: any) => x.type === 'page')!.targetId
    const sessionId = await browser.attach(tab)
    const send = browser.session(sessionId)
    await send('Page.enable')
    await send('Page.setLifecycleEventsEnabled', { enabled: true })
    const title = async (want: string) => {
      for (let i = 0; i < 200; i++) {
        const { result } = await send('Runtime.evaluate', {
          expression: 'document.title',
        })
        if (result.value === want) return
        await new Promise((r) => setTimeout(r, 50))
      }
      assert.fail('title never became ' + want)
    }
    goto = origin + '/'
    await navigate(browser.events, send, sessionId, origin + '/#top')
    await title('blocked')
    // /go moves on by script before it finishes loading, so it is started
    // directly rather than awaited as a finished navigation.
    goto = origin + '/go'
    await send('Page.navigate', { url: origin + '/go' })
    await title('final')
    const docs = seen
      .filter((r) => r.navigation)
      .map((r) => [new URL(r.url).pathname, r.initiator, r.redirect])
    assert.deepEqual(docs, [
      ['/', 'agent', false],
      ['/go', 'agent', false],
      ['/r', 'page', false],
      ['/final', 'page', true],
    ])
    // A popup, and a frame on another site (its own process), are seen from
    // their first request.
    await send('Runtime.evaluate', {
      userGesture: true,
      expression: `window.open('/popup'); const f = document.createElement('iframe'); f.src = 'http://localhost:${port}/frame'; document.body.append(f)`,
    })
    // Both are seen before the tab moves on.
    for (
      let i = 0;
      i < 200 &&
      !['/frame-blocked', '/popup-blocked'].every((p) =>
        seen.some((r) => r.url.endsWith(p)),
      );
      i++
    )
      await new Promise((r) => setTimeout(r, 50))
    // A service worker's own fetch is seen too.
    await navigate(browser.events, send, sessionId, origin + '/sw')
    await title('blocked')
    for (const path of [
      '/blocked',
      '/popup-blocked',
      '/frame-blocked',
      '/sw-blocked',
    ]) {
      assert.ok(
        seen.some((r) => r.url.endsWith(path)),
        path + ' was not intercepted',
      )
      assert.ok(!hits.includes(path), path + ' reached the server')
    }
    assert.ok(
      seen.some((r) => r.url.endsWith('/popup') && r.initiator === 'page'),
    )
  },
)

test(
  'with the policy on from the start, sandboxed frames are asked about too',
  { skip: !chrome, timeout: 30000 },
  async (t) => {
    const posts: string[] = []
    const server = createServer((req, res) => {
      if (req.method === 'POST') posts.push(req.url!)
      res.writeHead(200, { 'content-type': 'text/html' }).end('<title>Frames</title>')
    }).listen(0, '127.0.0.1')
    await once(server, 'listening')
    const url = `http://127.0.0.1:${(server.address() as any).port}`
    const profile = mkdtempSync(join(tmpdir(), 'relay-fetch-'))
    const old = process.env.BROWSER_RELAY_GUARD
    process.env.BROWSER_RELAY_GUARD = '1'
    const browser = await launch(chrome!, profile, false).finally(() => {
      if (old === undefined) delete process.env.BROWSER_RELAY_GUARD
      else process.env.BROWSER_RELAY_GUARD = old
    })
    t.after(async () => {
      await browser.close()
      server.close()
      server.closeAllConnections()
      rmSync(profile, { recursive: true, force: true })
      reset()
    })
    const asked: string[] = []
    register({
      name: 'test',
      decide: (r) => {
        if (r.method !== 'POST') return
        asked.push(new URL(r.url).pathname)
        return { block: 'test' }
      },
    })
    await guard(browser, undefined, undefined, () => ({ except: [] }))
    const { targetInfos } = await browser.root('Target.getTargets')
    const session = await browser.attach(targetInfos.find((x: any) => x.type === 'page')!.targetId)
    const send = browser.session(session)
    await send('Page.enable')
    await send('Page.setLifecycleEventsEnabled', { enabled: true })
    await navigate(browser.events, send, session, url + '/')
    await send('Runtime.evaluate', {
      expression: `for (let n = 0; n < 10; n++) {
        const frame = document.createElement('iframe')
        frame.sandbox = 'allow-scripts'
        frame.srcdoc = "<script>fetch('${url}/" + n + "', { method: 'POST', mode: 'no-cors' })</scr" + "ipt>"
        document.body.append(frame)
      }; 0`,
    })
    for (let i = 0; asked.length + posts.length < 10; i++) {
      assert.ok(i < 200, 'the frames did not run')
      await new Promise((r) => setTimeout(r, 25))
    }
    await new Promise((r) => setTimeout(r, 200))
    assert.deepEqual(posts, [])
  },
)

test(
  'beacons and workers of every kind are held, WebSockets are stopped, and it can be switched off and on',
  { skip: !chrome, timeout: 60000 },
  async (t) => {
    reset()
    const hits: string[] = []
    // Every script posts and opens a WebSocket. Two start another inside them,
    // which only a page's own workers can.
    const server = createServer((req, res) => {
      const js = req.url!.match(/^\/(\w+)\.js$/)?.[1]
      if (!js) hits.push(`${req.method} ${req.url}`)
      res.setHeader('content-type', js ? 'text/javascript' : 'text/html').end(
        js &&
          `const s = new WebSocket('ws://' + location.host + '/socket-${js}')
           s.onerror = () => fetch('/barred-${js}')
           fetch('/post-${js}', { method: 'POST' }).catch(() => {})
           ${js === 'own' || js === 'own_in' ? `new Worker('/${js}_in.js')` : ''}`,
      )
    }).listen(0, '127.0.0.1')
    server.on('upgrade', (req, socket) => {
      hits.push('socket ' + req.url)
      socket.destroy()
    })
    await once(server, 'listening')
    const url = `http://127.0.0.1:${(server.address() as any).port}/`
    const profile = mkdtempSync(join(tmpdir(), 'relay-fetch-'))
    const browser = await launch(chrome!, profile, false)
    t.after(async () => {
      await browser.close()
      server.close()
      server.closeAllConnections()
      rmSync(profile, { recursive: true, force: true })
      reset()
    })
    const held: string[] = []
    register({
      name: 'test',
      decide: (r) => {
        if (r.method !== 'POST') return
        held.push(`${new URL(r.url).pathname} ${r.page ? 'tab' : 'none'}`)
        assert.equal(r.from + '/', url)
        return { block: 'test' }
      },
    })
    const start = () => guard(browser, () => false, () => {}, () => ({ except: [] }))
    const until = async (ok: () => boolean) => {
      for (let i = 0; !ok(); i++) {
        assert.ok(i < 400, 'timed out: ' + ok + JSON.stringify({ held, hits }))
        await new Promise((r) => setTimeout(r, 25))
      }
    }
    const stop = await start()
    const { targetInfos } = await browser.root('Target.getTargets')
    const session = await browser.attach(targetInfos.find((x: any) => x.type === 'page')!.targetId)
    const send = browser.session(session)
    // Shared workers with their script at hand: they could start before Fetch is on.
    const atHand = `for (const kind of ['blob', 'data']) {
      const script = "fetch('" + location.origin + "/barred-" + kind + "', { mode: 'no-cors' })"
      new SharedWorker(kind === 'blob' ? URL.createObjectURL(new Blob([script])) : 'data:text/javascript,' + encodeURIComponent(script))
    }; 0`
    await send('Page.enable')
    await send('Page.setLifecycleEventsEnabled', { enabled: true })
    await navigate(browser.events, send, session, url)
    const run = (expression: string) => send('Runtime.evaluate', { expression })
    await run(atHand)
    await run(`new Worker('/own.js'); new SharedWorker('/shared.js')
      navigator.serviceWorker.register('/service.js', { scope: '/none' })
      navigator.sendBeacon('/post-beacon', 'x'); 0`)
    const workers = ['own', 'own_in', 'own_in_in', 'shared', 'service']
    await until(() => workers.every((w) => hits.includes(`GET /barred-${w}`)) && held.length > 5)
    assert.deepEqual(
      held.sort(),
      [
        '/post-beacon tab',
        ...workers.map((w) => `/post-${w} ${w.startsWith('own') ? 'tab' : 'none'}`),
      ].sort(),
    )
    const through = () => hits.filter((h) => /^(POST|socket)/.test(h))
    assert.deepEqual(through(), [])
    // Those do not run, and nothing else is held up by them.
    assert.ok(!hits.some((h) => /barred-(blob|data)/.test(h)), hits.join())
    // Off: the page and its workers are as without it.
    await stop()
    await run(atHand)
    await until(() => ['blob', 'data'].every((w) => hits.includes('GET /barred-' + w)))
    const again = `fetch('/post-page', { method: 'POST' }).catch(() => {})
      new WebSocket(location.origin.replace('http', 'ws') + '/socket-page').onerror = () => fetch('/barred-page'); 0`
    await run(again)
    await until(() => hits.includes('GET /barred-page'))
    await until(() => through().length === 2)
    // On again, for a page that is already open.
    await start()
    hits.length = held.length = 0
    await run(again)
    await until(() => hits.includes('GET /barred-page') && held.length === 1)
    assert.deepEqual(through(), [])
  },
)

test(
  'none of many workers with their script at hand runs, however late Relay is',
  { skip: !chrome, timeout: 60000 },
  async (t) => {
    const got: string[] = []
    const server = createServer((req, res) => {
      got.push(req.url!)
      res.writeHead(200, { 'content-type': 'text/html' }).end('<title>Many</title>')
    }).listen(0, '127.0.0.1')
    await once(server, 'listening')
    const url = `http://127.0.0.1:${(server.address() as any).port}`
    const profile = mkdtempSync(join(tmpdir(), 'relay-fetch-'))
    const browser = await launch(chrome!, profile, false)
    t.after(async () => {
      await browser.close()
      server.close()
      server.closeAllConnections()
      rmSync(profile, { recursive: true, force: true })
      reset()
    })
    register({ name: 'test', decide: () => ({ continue: true }) })
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))
    // As with a browser elsewhere.
    const late = (send: any) => async (...args: any[]) => (await pause(20), send(...args))
    await guard(
      { ...browser, root: late(browser.root), session: (id?: string) => late(browser.session(id)) } as any,
      undefined,
      undefined,
      () => ({ except: [] }),
    )
    const { targetInfos } = await browser.root('Target.getTargets')
    const session = await browser.attach(targetInfos.find((x: any) => x.type === 'page')!.targetId)
    const send = browser.session(session)
    await send('Page.enable')
    await send('Page.setLifecycleEventsEnabled', { enabled: true })
    await navigate(browser.events, send, session, url + '/')
    const running = async () =>
      (await browser.root('Target.getTargets')).targetInfos.filter((x: any) => x.type === 'shared_worker').length
    for (let i = 0; i < 24; i++) {
      await send('Runtime.evaluate', {
        expression: `for (let n = 0; n < 10; n++) {
          const script = "fetch('${url}/ran-${i}-" + n + "', { method: 'POST', mode: 'no-cors' })"
          new SharedWorker(n % 2 ? URL.createObjectURL(new Blob([script])) : 'data:text/javascript,' + encodeURIComponent(script))
        }; 0`,
      })
      await pause(80)
    }
    for (let i = 0; await running(); i++) {
      assert.ok(i < 200, 'they are still there')
      await pause(25)
    }
    // Nor as the page goes.
    await navigate(browser.events, send, session, url + '/next')
    await pause(300)
    assert.deepEqual(got.filter((path) => path.startsWith('/ran-')), [])
  },
)

test(
  'what is held stays held when the frame, tab or worker that sent it ends',
  { skip: !chrome, timeout: 60000 },
  async (t) => {
    reset()
    const posts: string[] = []
    const post = (name: string) =>
      `fetch('/${name}', { method: 'POST', keepalive: true }).catch(() => {});`
    const server = createServer((req, res) => {
      const [, kind, n] = req.url!.match(/^\/(\w)(\d+)$/) ?? []
      if (req.method === 'POST') posts.push(req.url!)
      const js = kind === 'w'
      res.setHeader('content-type', js ? 'text/javascript' : 'text/html').end(
        kind === 'f'
          ? `<script>${post('frame' + n)}</script>`
          : kind === 't'
            ? `<script>${post('tab' + n)} setTimeout(() => close(), 20)</script>`
            : js && `${post('worker' + n)} setTimeout(() => self.close(), 20)`,
      )
    }).listen(0, '127.0.0.1')
    await once(server, 'listening')
    const { port } = server.address() as any
    const url = `http://127.0.0.1:${port}/`
    const profile = mkdtempSync(join(tmpdir(), 'relay-fetch-'))
    const browser = await launch(chrome!, profile, false)
    t.after(async () => {
      await browser.close()
      server.close()
      rmSync(profile, { recursive: true, force: true })
      reset()
    })
    const asked: string[] = []
    register({
      name: 'test',
      async decide(r) {
        if (r.method !== 'POST') return
        asked.push(new URL(r.url).pathname)
        await new Promise((r) => setTimeout(r, 150))
        return { block: 'test' }
      },
    })
    const stop = await guard(browser)
    const { targetInfos } = await browser.root('Target.getTargets')
    const tab = targetInfos.find((x: any) => x.type === 'page')!.targetId
    const sessionId = await browser.attach(tab)
    const send = browser.session(sessionId)
    await send('Page.enable')
    await send('Page.setLifecycleEventsEnabled', { enabled: true })
    await navigate(browser.events, send, sessionId, url)
    for (let n = 0; n < 20; n++) {
      await send('Runtime.evaluate', {
        userGesture: true,
        expression: `{
          const f = document.createElement('iframe')
          f.src = 'http://localhost:${port}/f${n}'
          document.body.append(f)
          setTimeout(() => f.remove(), 150)
          open('/t${n}')
          new SharedWorker('/w${n}')
        }`,
      })
      await new Promise((r) => setTimeout(r, 200))
    }
    await new Promise((r) => setTimeout(r, 1000))
    for (const kind of ['frame', 'tab', 'worker'])
      assert.ok(asked.some((p) => p.startsWith('/' + kind)), `no ${kind} asked`)
    assert.deepEqual(posts, [])
    assert.equal(new Set(asked).size, asked.length, 'a request was judged twice')
    // Switched off, nothing holds the page any more.
    await stop()
    await send('Runtime.evaluate', {
      awaitPromise: true,
      expression: `fetch('/after', { method: 'POST' })`,
    })
    assert.deepEqual(posts, ['/after'])
  },
)
