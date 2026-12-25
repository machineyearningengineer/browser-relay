// Each provider's adapter against a mock of its API, written from its public
// docs, alone and with a disposable Chrome behind it. No account, key or live
// service is involved.
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { inspect } from 'node:util'
import type { AddressInfo } from 'node:net'
import { until } from '../probes.js'
import { attachBrowser } from './attach.js'
import { borrowed, memory, proxy } from './testing.js'
import { provide, PROVIDERS, ProviderError, type Ledger, type ProviderName } from './providers.js'

const KEY = 'key-super-secret'
const TAG = 'tag-0123'
type Session = { id: string; tag?: string; running: boolean; erased?: boolean; asked: number; hidden?: boolean }
type Asked = { method: string; path: string; query: URLSearchParams; body: any }

async function mock(t: TestContext, name: ProviderName) {
  const sessions: Session[] = []
  const asked: Asked[] = []
  const state = {
    base: '',
    // Another host, for a redirect to point at.
    elsewhere: '',
    sessions,
    asked,
    // Answers in the API's place, or drops the connection.
    fault: (_: Asked): number | 'drop' | 'done, then drop' | 'redirect' | undefined => undefined,
    // A filter the provider does not apply.
    unfiltered: false,
    // How many more answers come before the browser is up, and before the
    // records of an ended session can go.
    starting: 0,
    ending: 0,
    url: (s: Session) => `wss://cdp.example/${s.id}?token=url-secret-${s.asked}`,
    pageSize: 100,
    add: (tag?: string, running = true) => {
      const s = { id: `s${sessions.length + 1}`, tag, running, asked: 0 }
      sessions.push(s)
      return s
    },
    running: () => sessions.filter((s) => s.running).map((s) => s.id),
  }
  const shape = (s: Session, url = true) => {
    const at = url && !(state.starting > 0 && state.starting--) ? state.url(s) : undefined
    if (name === 'kernel')
      return { session_id: s.id, tags: { browser_relay: s.tag }, cdp_ws_url: at }
    if (name === 'browserbase')
      return { id: s.id, status: s.running ? 'RUNNING' : 'COMPLETED', userMetadata: { browser_relay: s.tag }, connectUrl: at }
    return { id: s.id, status: s.running ? 'active' : 'stopped', metadata: { browser_relay: s.tag }, cdpUrl: s.running ? at?.replace('wss:', 'https:') : null }
  }
  function answer(a: Asked, header: (k: string, v: string) => void): [number, unknown?] {
    const parts = a.path.split('/').filter(Boolean)
    if (name === 'browserbase') assert.equal(parts.shift(), 'v1')
    assert.equal(parts.shift(), name === 'browserbase' ? 'sessions' : 'browsers')
    const [id, rest] = parts
    if (!id && a.method === 'POST') {
      const tag = (a.body.tags ?? a.body.userMetadata ?? a.body.metadata).browser_relay
      return [name === 'kernel' ? 200 : 201, shape(state.add(tag))]
    }
    if (!id) {
      const filters = {
        kernel: ['status', 'active', 'tags[browser_relay]', TAG],
        browserbase: ['q', `user_metadata['browser_relay']:'${TAG}'`, 'q', `user_metadata['browser_relay']:'${TAG}'`],
        'browser-use': ['filterBy', 'active', 'metadata', 'browser_relay=' + TAG],
      }[name]
      assert.equal(a.query.get(filters[0]), filters[1])
      assert.equal(a.query.get(filters[2]), filters[3])
      let found = sessions.filter((s) => !s.hidden && (state.unfiltered || (s.running && s.tag === TAG)))
      if (name === 'browserbase' && a.query.get('status') !== 'RUNNING') found = []
      const page = Number(a.query.get('page_token') ?? a.query.get('pageNumber') ?? 1)
      const size = name === 'browserbase' ? Infinity : state.pageSize
      const items = found.slice((page - 1) * size, page * size).map((s) => shape(s, false))
      if (name === 'kernel' && found.length > page * size) header('X-Next-Page-Token', String(page + 1))
      return [200, name === 'browser-use' ? { items, totalItems: found.length } : items]
    }
    const s = sessions.find((s) => s.id === id)
    // Kernel no longer knows a deleted browser; the others keep a record.
    if (!s || (name === 'kernel' && !s.running)) return [404, {}]
    if (rest === 'artifacts') {
      if (s.running || (state.ending > 0 && state.ending--)) return [409]
      s.erased = true
      return [204]
    }
    if (a.method === 'GET') {
      s.asked++
      return [200, shape(s)]
    }
    const stop = { kernel: ['DELETE', undefined], browserbase: ['POST', { status: 'REQUEST_RELEASE' }], 'browser-use': ['PATCH', { action: 'stop' }] }[name]
    assert.deepEqual([a.method, a.body], stop)
    if (!s.running) return [400, { error: 'already ended' }]
    s.running = false
    return name === 'kernel' ? [204] : [200, shape(s)]
  }
  const server = createServer(async (req, res) => {
    let text = ''
    for await (const chunk of req) text += chunk
    const url = new URL(req.url!, 'http://mock')
    const a = { method: req.method!, path: url.pathname, query: url.searchParams, body: text ? JSON.parse(text) : undefined }
    asked.push(a)
    const sent = { kernel: req.headers.authorization, browserbase: req.headers['x-bb-api-key'], 'browser-use': req.headers['x-browser-use-api-key'] }[name]
    const fault = state.fault(a)
    if (fault === 'drop') return void req.socket.destroy()
    if (fault === 'redirect') return void res.writeHead(307, { location: state.elsewhere }).end()
    if (typeof fault === 'number') return void res.writeHead(fault).end(JSON.stringify({ error: 'echo ' + sent }))
    if (sent !== (name === 'kernel' ? 'Bearer ' : '') + KEY) return void res.writeHead(401).end()
    try {
      const [status, body] = answer(a, (k, v) => res.setHeader(k, v))
      if (fault === 'done, then drop') return void req.socket.destroy()
      res.writeHead(status).end(body === undefined ? undefined : JSON.stringify(body))
    } catch (error) {
      failures.push(error)
      res.writeHead(500).end()
    }
  }).listen(0, '127.0.0.1')
  const failures: unknown[] = []
  await once(server, 'listening')
  state.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  t.after(() => {
    server.closeAllConnections()
    server.close()
    assert.deepEqual(failures, [])
  })
  return state
}
function ledger(...ids: string[]) {
  const l = {
    tag: TAG,
    ids,
    read: () => l.ids,
    write: (next: string[]) => void (l.ids = next),
  }
  return l satisfies Ledger
}
const isCreate = (a: Asked) => a.method === 'POST' && /\/(browsers|sessions)$/.test(a.path)
const isStop = (a: Asked) => a.method === 'DELETE' ? !a.path.endsWith('/artifacts') : a.method === 'PATCH' || a.body?.status === 'REQUEST_RELEASE'

for (const name of PROVIDERS) {
  const each = (what: string, run: (t: TestContext) => Promise<void>) =>
    test(`${name}: ${what}`, { timeout: 20000 }, run)

  each('creates a session, finds it again to reconnect, and stops it once', async (t) => {
    const api = await mock(t, name)
    const kept = ledger()
    const source = await provide(name, KEY, kept, { base: api.base })
    assert.deepEqual(kept.ids, ['s1'])
    assert.match(await source.url(), /^wss:\/\/cdp\.example\/s1\?token=url-secret-0$/)
    // A reconnect asks again, so a token that ended is replaced.
    assert.match(await source.url(), /url-secret-1$/)
    assert.equal(api.sessions.length, 1)
    await Promise.all([source.release(), source.release()])
    assert.deepEqual(api.running(), [])
    assert.deepEqual(kept.ids, [])
    assert.equal(api.asked.filter(isStop).length, 1)
    if (name === 'browserbase') assert.equal(api.sessions[0].erased, true)
    await assert.rejects(source.url(), /was stopped/)
  })

  each("keeps the provider's CAPTCHA solving and recording off", async (t) => {
    const api = await mock(t, name)
    await provide(name, KEY, ledger(), { base: api.base })
    const { body } = api.asked.find(isCreate)!
    if (name === 'kernel') {
      assert.deepEqual(body.challenge_handling, { enabled: false })
      assert.equal(body.start_replay, false)
      assert.ok(!('stealth' in body))
    } else if (name === 'browserbase')
      assert.deepEqual(body.browserSettings, { solveCaptchas: false, recordSession: false, logSession: false })
    else {
      assert.equal(body.solveCaptchas, false)
      assert.equal(body.enableRecording, false)
    }
  })

  each('stops what an earlier start left, and nothing else', async (t) => {
    const api = await mock(t, name)
    api.pageSize = 1
    const known = api.add(TAG)
    // Made by a start that died before it heard the ID.
    api.add(TAG)
    api.add(TAG)
    const other = api.add('another-identity')
    const untagged = api.add()
    const ended = api.add(TAG, false)
    const kept = ledger(known.id, ended.id)
    // Browser Use ends a listing at a page that is not full.
    if (name === 'browser-use') api.pageSize = 100
    await provide(name, KEY, kept, { base: api.base })
    assert.deepEqual(api.running(), [other.id, untagged.id, 's7'])
    assert.deepEqual(kept.ids, ['s7'])
  })

  each('leaves other sessions alone when the API ignores the filter', async (t) => {
    const api = await mock(t, name)
    const other = api.add('another-identity')
    api.unfiltered = true
    await provide(name, KEY, ledger(), { base: api.base })
    assert.deepEqual(api.running(), [other.id, 's2'])
  })

  each('stops the session when the browser cannot be attached', async (t) => {
    const api = await mock(t, name)
    // Nothing listens there.
    api.url = () => 'wss://127.0.0.1:1/?token=url-secret'
    const kept = ledger()
    const source = await provide(name, KEY, kept, { base: api.base })
    await assert.rejects(attachBrowser(source, { read: () => undefined, write() {} }), /unreachable/)
    assert.deepEqual(api.running(), [])
    assert.deepEqual(kept.ids, [])
  })

  each('stops a session whose creation was never answered', async (t) => {
    const api = await mock(t, name)
    api.fault = (a) => (isCreate(a) ? 'done, then drop' : undefined)
    await assert.rejects(provide(name, KEY, ledger(), { base: api.base, settle: 10 }), /did not answer \(create\)/)
    assert.equal(api.sessions.length, 1)
    assert.deepEqual(api.running(), [])

    // Listed only after the first look.
    let looks = 0
    api.fault = (a) => {
      if (isCreate(a)) return 'done, then drop'
      const last = api.sessions.at(-1)!
      if (api.sessions.length === 2 && a.method === 'GET') last.hidden = looks++ < (name === 'browserbase' ? 2 : 1)
    }
    const lines: string[] = []
    const options = { base: api.base, settle: 300, log: (l: string) => void lines.push(l) }
    await assert.rejects(provide(name, KEY, ledger(), options), /did not answer \(create\)/)
    assert.equal(api.sessions.length, 2)
    assert.deepEqual(api.running(), [])
    assert.deepEqual(lines, [])

    // When it cannot be looked for, somebody is told.
    api.fault = (a) => (isCreate(a) ? 'done, then drop' : api.sessions.length === 3 ? 500 : undefined)
    await assert.rejects(provide(name, KEY, ledger(), options), /did not answer \(create\)/)
    assert.deepEqual(api.running(), ['s3'])
    assert.equal(lines.length, 1)
    assert.match(lines[0], /may still be running/)
  })

  each('stops the sessions it knows of when it cannot list the rest', async (t) => {
    const api = await mock(t, name)
    const known = api.add(TAG)
    const kept = ledger(known.id)
    api.fault = (a) => (a.method === 'GET' && /\/(browsers|sessions)$/.test(a.path) ? 500 : undefined)
    await assert.rejects(provide(name, KEY, kept, { base: api.base }), /refused \(list\): HTTP 500/)
    assert.deepEqual(api.running(), [])
    assert.deepEqual(kept.ids, [])
    assert.equal(api.sessions.length, 1)
  })

  each('waits for a browser that is still starting, and reports one that ended', async (t) => {
    const api = await mock(t, name)
    api.starting = 2
    const source = await provide(name, KEY, ledger(), { base: api.base })
    assert.match(await source.url(), /^wss:/)
    api.starting = 0
    // At the provider's own time limit, say.
    api.sessions[0].running = false
    await assert.rejects(source.url(), /is no longer running/)
    api.ending = 1
    await source.release()
    if (name === 'browserbase') assert.equal(api.sessions[0].erased, true)
  })

  test(`${name}: a browser it made is used, reconnected to and stopped`, { timeout: 40000 }, async (t) => {
    const { url, owner } = await borrowed(t)
    const wire = await proxy(t, url)
    const api = await mock(t, name)
    api.url = (s) => `${wire.url}&ask=${s.asked}`
    const kept = ledger()
    const lines: string[] = []
    const log = (l: string) => void lines.push(l)
    const start = async (patience?: number) => {
      const from = await provide(name, KEY, kept, { base: api.base })
      return attachBrowser(from, memory(), { patience, log })
    }
    type Browser = Awaited<ReturnType<typeof start>>
    const page = async (b: Browser) =>
      (await b.root('Target.getTargets')).targetInfos.find((t) => t.type === 'page')?.targetId
    const cut = async (b: Browser, down: boolean) => {
      let back: Promise<number> | undefined
      b.onLost((promise) => (back = promise))
      wire.down = down
      wire.cut()
      await until(async () => !!back, 'loss', 5000)
      return { back: back! }
    }

    // The way back is asked for again, not remembered, and nothing new is made.
    let b = await start()
    const mine = await page(b)
    assert.ok(mine)
    await (await cut(b, false)).back
    assert.equal(await page(b), mine)
    assert.deepEqual(wire.urls.map((u) => new URL(u, 'http://x').searchParams.get('ask')), ['0', '1'])
    assert.equal(api.asked.filter(isCreate).length, 1)
    assert.deepEqual(kept.ids, ['s1'])
    await Promise.all([b.close(), b.close()])
    assert.equal(api.asked.filter(isStop).length, 1)
    assert.deepEqual(api.running(), [])

    // Closed while Relay is trying to get back, whatever it was at.
    b = await start()
    let lost = await cut(b, true)
    await Promise.all([assert.rejects(lost.back), b.close()])
    assert.deepEqual(api.running(), [])
    wire.down = false

    // Stopped too when Relay gives up, with nobody closing it.
    b = await start(300)
    lost = await cut(b, true)
    await assert.rejects(lost.back, /did not come back/)
    await until(async () => !api.running().length && !kept.ids.length, 'stop', 5000)
    await b.close()
    assert.equal(api.asked.filter(isStop).length, 3)

    // One that can be neither used nor stopped is written down, and said.
    assert.ok(!lines.some((l) => /could not stop/.test(l)))
    api.fault = (a) => (isStop(a) ? 500 : undefined)
    await assert.rejects(start(), /unreachable|closed|disconnected/i)
    assert.ok(lines.some((l) => /could not stop/.test(l)))
    assert.deepEqual(kept.ids, ['s4'])
    assert.doesNotMatch(lines.join(''), /secret/)
    // The browser itself was never Relay's to close.
    assert.ok((await owner('Browser.getVersion')).product)
  })

  each('stops a session it cannot write down', async (t) => {
    const api = await mock(t, name)
    const kept = ledger()
    kept.write = () => {
      throw Error('disk full')
    }
    await assert.rejects(provide(name, KEY, kept, { base: api.base }), /disk full/)
    assert.equal(api.sessions.length, 1)
    assert.deepEqual(api.running(), [])
  })

  each('tries again to stop, and remembers what it could not', async (t) => {
    const api = await mock(t, name)
    const kept = ledger()
    const source = await provide(name, KEY, kept, { base: api.base })
    let refusals = 0
    api.fault = (a) => (isStop(a) && refusals++ < 1 ? 503 : undefined)
    await source.release()
    assert.deepEqual(api.running(), [])

    const second = await provide(name, KEY, kept, { base: api.base })
    api.fault = (a) => (isStop(a) ? 'drop' : undefined)
    await assert.rejects(second.release(), /did not answer \(stop\)/)
    assert.deepEqual(kept.ids, ['s2'])
    // No second browser while the first may still be billed.
    await assert.rejects(provide(name, KEY, kept, { base: api.base }), ProviderError)
    assert.equal(api.sessions.length, 2)
    api.fault = () => undefined
    await provide(name, KEY, kept, { base: api.base })
    assert.deepEqual(api.running(), ['s3'])
  })

  each('keeps the key and the URL out of errors, and off other hosts', async (t) => {
    const api = await mock(t, name)
    const errors: unknown[] = []
    let strayed = 0
    const other = createServer((_, res) => void (strayed++, res.end('[]'))).listen(0, '127.0.0.1')
    await once(other, 'listening')
    t.after(() => void (other.closeAllConnections(), other.close()))
    api.elsewhere = `http://127.0.0.1:${(other.address() as AddressInfo).port}/`
    const lines: string[] = []
    const options = { base: api.base, log: (l: string) => void lines.push(l) }
    const fails = async (run: () => Promise<unknown>) =>
      errors.push(await run().then(() => assert.fail('should fail'), (e) => e))
    // The mock repeats the key in its error text.
    for (const fault of [401, 500, 'drop', 'redirect'] as const) {
      api.fault = () => fault
      await fails(() => provide(name, KEY, ledger(), options))
    }
    api.fault = () => undefined
    await fails(() => provide(name, KEY + '\n', ledger(), options))
    // In the clear, or not a URL at all.
    for (const url of ['ws://cdp.example/?token=url-secret', 'url-secret']) {
      api.url = () => url
      const source = await provide(name, KEY, ledger(), options)
      await fails(() => source.url())
      await source.release()
    }
    if (name === 'browserbase') {
      const source = await provide(name, KEY, ledger(), options)
      api.fault = (a) => (a.path.endsWith('/artifacts') ? 500 : undefined)
      await source.release()
      assert.equal(lines.length, 1)
    }
    assert.equal(strayed, 0)
    for (const e of errors) {
      assert.ok(e instanceof ProviderError)
      assert.doesNotMatch(inspect(e, { showHidden: true, depth: 9 }), /super-secret|url-secret/)
    }
    assert.doesNotMatch(lines.join(''), /secret/)
  })
}

test('browser-use: stops more sessions than one page lists', { timeout: 20000 }, async (t) => {
  const api = await mock(t, 'browser-use')
  for (let i = 0; i < 101; i++) api.add(TAG)
  await provide('browser-use', KEY, ledger(), { base: api.base })
  assert.deepEqual(api.running(), ['s102'])
})
