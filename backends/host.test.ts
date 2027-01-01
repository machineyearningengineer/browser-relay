// An Identity on a browser Relay did not start, through the whole service: a
// disposable Chrome stands in for a borrowed one and for a provider's.
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type RequestListener } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { WebSocketServer } from 'ws'
import { chrome } from '../probes.js'
import { executable, serve } from '../relay.js'
import { enforceDefault, enforcing, setPolicy } from '../policy.js'
import { setProxy } from '../proxy.js'
import { connect } from '../sdk.js'
import { passwordStore } from '../passwords.js'
import { grantStore } from '../grants.js'
import { grantTestAgent, TEST_AGENT } from '../testing.js'
import { backends, borrow, checkBackend, readBackend, setBackend } from './host.js'
import { borrowed, proxy, TOKEN } from './testing.js'

const KEY = 'key-super-secret'
function store() {
  const saved = new Map<string, string>()
  return {
    saved,
    ask: async (_: string, r: any) => {
      if (r.op === 'put') return saved.set(r.backend, r.secret), { stored: 'memory' }
      if (r.op === 'delete') return saved.delete(r.backend), {}
      const secret = saved.get(r.backend)
      return secret ? { secret } : { missing: true as const }
    },
  }
}
async function web(t: TestContext, answer: RequestListener) {
  const server = createServer(answer).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}
// An account directory of its own, with the key a service manager would hand over.
function account(t: TestContext) {
  const home = mkdtempSync('/tmp/br-host-')
  const base = join(home, '.browser-relay')
  const dir = join(base, 'far')
  const creds = join(home, 'creds')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  mkdirSync(creds)
  writeFileSync(join(creds, 'browser-relay-passwords'), 'k'.repeat(32), { mode: 0o600 })
  const before = { ...process.env }
  Object.assign(process.env, { HOME: home, CREDENTIALS_DIRECTORY: creds })
  // Never the keyring of whoever runs this.
  delete process.env.DBUS_SESSION_BUS_ADDRESS
  const stops: (() => Promise<unknown>)[] = []
  t.after(async () => {
    for (const stop of stops.reverse()) await stop()
    for (const name of Object.keys(process.env)) if (!(name in before)) delete process.env[name]
    Object.assign(process.env, before)
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  grantTestAgent(base)
  return {
    base,
    dir,
    async start() {
      const stop = await serve(dir)
      let done: Promise<unknown> | undefined
      const once = () => (done ??= stop())
      stops.push(once)
      return once
    },
    // On its own, as the end of a service ends its process.
    async apart() {
      const child = spawn(process.execPath, ['cli.js', 'serve', '--session', 'far'], { stdio: ['ignore', 'ignore', 'pipe'] })
      const exited = once(child, 'exit')
      stops.push(async () => {
        child.kill()
        await exited
      })
      const service = { said: '', stop: () => child.kill(), exited: exited.then(([code]) => code as number | null) }
      child.stderr.setEncoding('utf8').on('data', (text) => (service.said += text))
      await until(() => /Browser ready/.test(service.said) || child.exitCode !== null, 'a start', 20000)
      assert.equal(child.exitCode, null, service.said)
      return service
    },
    async agent() {
      const a = await connect('far')
      stops.push(async () => a.close())
      return a
    },
  }
}
const until = async <T>(ok: () => Promise<T> | T, what: string, ms = 10000) => {
  for (const end = Date.now() + ms; ; ) {
    const got = await ok()
    if (got) return got
    if (Date.now() > end) assert.fail('timed out: ' + what)
    await new Promise((r) => setTimeout(r, 25))
  }
}
type Agent = Awaited<ReturnType<typeof connect>>
async function click(a: Agent, name: string) {
  const s = await a.inspect()
  await a.act(s, 'click', { selector: new RegExp(`(@e\\d+) button "${name}"`).exec(s.tree!)![1] })
}
const everything = (dir: string): string =>
  readdirSync(dir)
    .map((name) => join(dir, name))
    .map((path) => (statSync(path).isDirectory() ? everything(path) : statSync(path).isFile() ? readFileSync(path, 'latin1') : ''))
    .join('\n')

test('only a person chooses the browser, and nothing secret is in the setting', async (t) => {
  const base = mkdtempSync('/tmp/br-host-')
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const dir = join(base, 'shop')
  mkdirSync(dir)
  const kept = store()
  const said: string[] = []
  const say = (line: string) => void said.push(line)
  let answer = ''
  let running = false
  const person = { ask: async () => answer, say, running: async () => running }
  const set = (choice: string, who: object = person) => setBackend(dir, 'shop', choice, who as any, kept.ask)

  await assert.rejects(set('cdp', { ...person, ask: undefined }), /Only a person/)
  await assert.rejects(set('elsewhere'), /Choose local, cdp, kernel/)
  running = true
  await assert.rejects(set('cdp'), /Stop shop first/)
  running = false
  for (answer of ['', 'http://a.test/', 'ws://a.test/?key=hunter2'])
    await assert.rejects(set('cdp'), (e: Error) => /as wss:/.test(e.message) && !/hunter2/.test(e.message))
  assert.equal(readBackend(dir), undefined)

  answer = 'wss://a.test/?key=hunter2'
  await set('cdp')
  assert.equal(readBackend(dir), 'cdp')
  assert.deepEqual(backends(base), [{ ok: true, text: 'Session shop: uses a browser at an address you gave' }])
  assert.doesNotMatch(everything(dir) + said.join(), /hunter2|a\.test/)
  assert.throws(() => checkBackend(dir, true), /--headed and --passkeys do not apply/)

  // What the browser would silently not do is refused, either way round.
  await assert.rejects(setProxy(dir, 'shop', 'http://p.test:1', {}, person, kept.ask), /uses a browser elsewhere/)
  assert.ok(!existsSync(join(dir, 'proxy.json')))
  writeFileSync(join(dir, 'proxy.json'), JSON.stringify({ server: 'http://p.test:1', login: false }))
  assert.throws(() => checkBackend(dir), /has a proxy/)
  await assert.rejects(set('cdp'), /has a proxy/)
  rmSync(join(dir, 'proxy.json'))

  writeFileSync(join(dir, 'backend.json'), '{')
  assert.throws(() => checkBackend(dir), /damaged/)
  assert.equal(backends(base)[0].ok, false)
  await assert.rejects(serve(dir), /damaged/)
  // Started while the question stood.
  let asked = false
  await assert.rejects(
    set('cdp', { say, ask: async () => ((asked = true), 'wss://b.test/'), running: async () => asked }),
    /Stop shop first/,
  )
  await set('local')
  assert.equal(readBackend(dir), undefined)
  assert.equal(kept.saved.size, 0)
})

test('a provider that keeps failing is left alone for longer and longer', async (t) => {
  const dir = mkdtempSync('/tmp/br-host-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  let calls = 0
  const api = await web(t, (_, res) => void (calls++, res.writeHead(401).end()))
  const kept = store()
  const choose = () =>
    setBackend(dir, 'shop', 'kernel', { ask: async () => KEY, say() {}, running: async () => false }, kept.ask, api)
  const lines: string[] = []
  const start = () => borrow(dir, 'kernel', (line) => void lines.push(line), { ask: kept.ask, base: api, patience: 0 })
  await choose()
  for (let i = 0; i < 3; i++) await assert.rejects(start(), /Kernel refused/)
  const before = calls
  await assert.rejects(start(), /Waiting before trying the provider again/)
  assert.equal(calls, before)
  assert.match(lines.at(-1)!, /trying again in 1[45] s/)
  // The time passes.
  const path = join(dir, 'backend-state.json')
  const saved = JSON.parse(readFileSync(path, 'utf8'))
  saved.failed.at -= 15000
  writeFileSync(path, JSON.stringify(saved))
  await assert.rejects(start(), /Kernel refused/)
  await assert.rejects(start(), /Waiting/)
  assert.match(lines.at(-1)!, /trying again in (29|30) s/)
  assert.doesNotMatch(lines.join(), new RegExp(KEY))
  // Stopped during the wait, it asks for nothing more.
  const stopped = calls
  const halt = new AbortController()
  const waiting = borrow(dir, 'kernel', () => {}, { ask: kept.ask, base: api, patience: 60000, halt: halt.signal })
  setTimeout(() => halt.abort(), 50)
  await assert.rejects(waiting, { name: 'AbortError' })
  assert.equal(calls, stopped)
})

test('a browser with a window is not used under the policy, and nothing is left in it', { skip: !chrome, timeout: 30000 }, async (t) => {
  const own = await borrowed(t)
  const far = await proxy(t, own.url)
  far.answer = ({ method }) =>
    method === 'Browser.getVersion' ? { result: { userAgent: 'Chrome/1' } } : undefined
  const dir = mkdtempSync('/tmp/br-host-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const kept = store()
  await setBackend(dir, 'shop', 'cdp', { ask: async () => far.url, say() {}, running: async () => false }, kept.ask)
  writeFileSync(join(dir, 'action-policy.json'), JSON.stringify({ enforced: true, level: 'default' }))
  await assert.rejects(borrow(dir, 'cdp', () => {}, { ask: kept.ask }), /has a visible window/)
  // Nor was anything done there first.
  assert.equal(far.count('Target.createBrowserContext'), 0)
  assert.deepEqual((await own.owner('Target.getBrowserContexts')).browserContextIds, [])
})

test('a provider whose browser keeps its back/forward cache is not used under the policy', { skip: !chrome, timeout: 30000 }, async (t) => {
  const own = await borrowed(t)
  const odd = await proxy(t, (await borrowed(t, { cache: false })).url)
  let url = own.url
  let running = 0
  const api = await web(t, (req, res) => {
    const reply = (status: number, body?: object) => void res.writeHead(status).end(body && JSON.stringify(body))
    if (req.method === 'POST') return running++, reply(200, { session_id: 's1', cdp_ws_url: url })
    if (req.method === 'DELETE') return running--, reply(204)
    reply(200, [])
  })
  const dir = mkdtempSync('/tmp/br-host-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const kept = store()
  await setBackend(dir, 'shop', 'kernel', { ask: async () => KEY, say() {}, running: async () => false }, kept.ask, api)
  const start = () => borrow(dir, 'kernel', () => {}, { ask: kept.ask, base: api })
  const policy = (enforced: boolean) => writeFileSync(join(dir, 'action-policy.json'), JSON.stringify({ enforced, level: 'default' }))
  policy(true)
  await assert.rejects(start(), /cache of this browser is on.*--disable-back-forward-cache/)
  // It is not left running, and billed.
  assert.equal(running, 0)
  // Nor is one that says something else than Chrome does.
  odd.hear = (text) => text.replace('"notRestoredExplanations"', '"other"')
  url = odd.url
  await assert.rejects(start(), /could not tell.*--disable-back-forward-cache/)
  assert.equal(running, 0)
  url = own.url
  policy(false)
  await (await start()).close()
  assert.equal(running, 0)
})

test('a connection that goes silent under the policy ends the session', { skip: !chrome, timeout: 90000 }, async (t) => {
  const own = await borrowed(t, { cache: false })
  const far = await proxy(t, own.url)
  const { dir, base, apart, agent } = account(t)
  const site = await web(t, (_, res) => {
    res.setHeader('content-type', 'text/html')
    res.end(`<title>Shop</title><p>Look</p>`)
  })
  await setBackend(dir, 'far', 'cdp', { ask: async () => far.url, say() {}, running: async () => false })
  writeFileSync(join(dir, 'action-policy.json'), JSON.stringify({ enforced: true, level: 'default' }))
  grantStore(base).allowSite(TEST_AGENT, 'far', site)
  const service = await apart()
  const a = await agent()
  await a.act(await a.inspect(), 'goto', { url: site + '/' })
  // What that covered lapses in ten seconds, and the change that needs
  // fails before the next heartbeat has.
  const dials = far.urls.length
  far.answer = () => (far.urls.length > dials ? undefined : 'hold')
  assert.equal(await service.exited, 1)
  assert.deepEqual((await own.owner('Target.getBrowserContexts')).browserContextIds, [])
  a.close()
})

test('an Identity works in a borrowed browser, through a lost connection', { skip: !chrome, timeout: 60000 }, async (t) => {
  const own = await borrowed(t)
  const far = await proxy(t, own.url)
  const { dir, base, start, agent } = account(t)
  const hits: string[] = []
  const site = await web(t, (req, res) => {
    if (req.url === '/buy') hits.push(req.url)
    if (req.url !== '/') return void res.end()
    res.setHeader('content-type', 'text/html')
    res.end(`<title>Shop</title><button onclick="fetch('/buy')">Buy</button><input type=password aria-label=Password>`)
  })
  await setBackend(dir, 'far', 'cdp', { ask: async () => far.url, say() {}, running: async () => false })
  // Chrome has workers of its own that come and go.
  const tabs = async () =>
    (await own.owner('Target.getTargets')).targetInfos.filter((x) => x.type === 'page').map((x) => x.targetId)
  const before = await tabs()
  const stop = await start()
  const a = await agent()
  const status = await a.status()
  const running = () => spawnSync(executable('browser-relay-core'), ['--running', dir]).status
  assert.equal(running(), 0)
  // Ctrl-C reaches the driver as well, which still has a browser to let go of.
  const driver = spawnSync('ps', ['-axo', 'pid=,args='], { encoding: 'utf8' })
    .stdout.split('\n').find((line) => line.includes('cdp.js ' + dir) && !line.includes('browser-relay-core'))
  process.kill(parseInt(driver!), 'SIGINT')
  assert.equal(status.engine, 'cdp')
  assert.equal(status.no_view, undefined)
  for (const op of ['password', 'upload']) assert.ok(!status.operations.includes(op), op)
  await a.act(await a.inspect(), 'goto', { url: site + '/' })
  await click(a, 'Buy')
  await until(() => hits.length === 1, 'the click')

  // What was seen before the loss is of no more use, and is not done again.
  const seen = await a.inspect()
  const dials = far.urls.length
  far.cut()
  await until(() => far.urls.length > dials, 'a new connection')
  const selector = /(@e\d+) button "Buy"/.exec(seen.tree!)![1]
  await assert.rejects(a.act(seen, 'click', { selector }))
  await until(async () => {
    try {
      return (await a.inspect()).epoch !== seen.epoch
    } catch {}
  }, 'control under a new epoch')
  assert.equal(hits.length, 1)
  await click(a, 'Buy')
  await until(() => hits.length === 2, 'the click after it')

  // Down for longer, the agent is told and nothing hangs.
  far.down = true
  const tries = far.urls.length
  far.cut()
  await until(() => far.urls.length > tries, 'the loss noticed')
  await assert.rejects(a.inspect(), /connection to the browser was lost/)
  far.down = false
  await until(() => a.inspect().then(() => true, () => false), 'the browser again')

  assert.doesNotMatch(everything(base), new RegExp(TOKEN))
  a.close()
  await stop()
  assert.equal(running(), 3)
  // Relay's tabs are gone, and the browser and its own are not.
  assert.deepEqual(await tabs(), before)
  assert.deepEqual((await own.owner('Target.getBrowserContexts')).browserContextIds, [])
  assert.equal(own.child.exitCode, null)
})

test('a reconnect goes on when a tab closes or the connection goes again meanwhile', { skip: !chrome, timeout: 60000 }, async (t) => {
  const own = await borrowed(t)
  const far = await proxy(t, own.url)
  const { dir, start, agent } = account(t)
  const site = await web(t, (req, res) => {
    res.setHeader('content-type', 'text/html')
    res.end(`<title>${req.url}</title><button onclick="window.open('/second')">Open</button>`)
  })
  await setBackend(dir, 'far', 'cdp', { ask: async () => far.url, say() {}, running: async () => false })
  await start()
  const a = await agent()
  await a.act(await a.inspect(), 'goto', { url: site + '/first' })
  await click(a, 'Open').catch(() => {}) // the new tab can make its outcome unknown
  const tab = async (path: string) =>
    (await own.owner('Target.getTargets')).targetInfos.find((x) => x.url === site + path)?.targetId
  const second = await until(() => tab('/second'), 'the second tab')
  await a.act(await a.inspect(), 'tab', { index: 1 })
  // What happens as Relay goes back to a tab, once.
  const once = (method: string, then: () => object | 'hold') => {
    let left = 1
    far.answer = (p) => (p.method === method && left-- > 0 ? then() : undefined)
    return () => left < 1
  }
  const works = async (path: string) =>
    until(async () => a.inspect().then((s) => s.tree!.includes(path), () => false), 'control of ' + path, 20000)

  const lost = once('Target.attachToTarget', () => (far.cut(), 'hold'))
  far.cut()
  await until(lost, 'a second loss')
  await works('/second')

  const closed = once('Target.attachToTarget', () => {
    void own.owner('Target.closeTarget', { targetId: second })
    return { error: { code: -32000, message: 'No target with given id found' } }
  })
  far.cut()
  await until(closed, 'the tab closing')
  await works('/first')
  assert.equal(await tab('/second'), undefined)
})

test('a dialog in a borrowed browser with a window waits for a person', { skip: !chrome, timeout: 60000 }, async (t) => {
  const own = await borrowed(t)
  const far = await proxy(t, own.url)
  far.answer = ({ method }) =>
    method === 'Browser.getVersion' ? { result: { userAgent: 'Chrome/1' } } : undefined
  const { dir, start, agent } = account(t)
  const site = await web(t, (_, res) => {
    res.setHeader('content-type', 'text/html')
    res.end(`<title>Shop</title><button onclick="document.title=confirm('Sure?')?'Yes':'No'">Delete</button>`)
  })
  await setBackend(dir, 'far', 'cdp', { ask: async () => far.url, say() {}, running: async () => false })
  const stop = await start()
  const a = await agent()
  await a.act(await a.inspect(), 'goto', { url: site + '/' })
  const { targetInfos } = await own.owner('Target.getTargets')
  const { targetId } = targetInfos.find((x) => x.url === site + '/')!
  const { sessionId } = await own.owner('Target.attachToTarget', { targetId, flatten: true })
  const person = own.session(sessionId)
  await person('Page.enable')
  for (const [accept, title] of [[true, 'Yes'], [false, 'No']] as const) {
    await assert.rejects(click(a, 'Delete'), /A person must answer it there first/)
    assert.match((await a.inspect()).tree!, /^The page has a dialog open/)
    await person('Page.handleJavaScriptDialog', { accept })
    assert.match((await a.inspect()).tree!, new RegExp(`RootWebArea "${title}"`))
  }
  a.close()
  await stop()
})

test('a connection lost while a dialog is open leaves nothing waiting for it', { skip: !chrome, timeout: 60000 }, async (t) => {
  for (const policy of [true, false])
    await t.test(policy ? 'under the policy' : 'without it', async (t) => {
      const own = await borrowed(t, { cache: !policy })
      const far = await proxy(t, own.url)
      // Under the policy Relay answers a dialog, but here that is never heard.
      far.answer = ({ method }) =>
        policy
          ? method === 'Page.handleJavaScriptDialog' ? 'hold' : undefined
          : method === 'Browser.getVersion' ? { result: { userAgent: 'Chrome/1' } } : undefined
      const { dir, base, apart, agent } = account(t)
      const site = await web(t, (req, res) => {
        res.setHeader('content-type', 'text/html')
        res.end(
          req.url === '/other'
            ? `<title>Other</title><button onclick="document.title='Looked'">Look</button>`
            : `<title>Shop</title><button onclick="window.open('/other','_blank','noopener')">Open</button><button onclick="confirm('Sure?')">Delete</button>${policy ? '<script>setTimeout(confirm,500)</script>' : ''}`,
        )
      })
      await setBackend(dir, 'far', 'cdp', { ask: async () => far.url, say() {}, running: async () => false })
      if (policy) {
        writeFileSync(join(dir, 'action-policy.json'), JSON.stringify({ enforced: true, level: 'default' }))
        grantStore(base).allowSite(TEST_AGENT, 'far', site)
      }
      const service = await apart()
      const a = await agent()
      await a.act(await a.inspect(), 'goto', { url: site + '/' })
      if (policy) {
        await until(() => far.count('Page.handleJavaScriptDialog'), 'the dialog')
        const began = Date.now()
        far.cut()
        assert.equal(await service.exited, 1)
        assert.ok(Date.now() - began < 5000)
        assert.match(service.said, /connection lost/)
        assert.deepEqual((await own.owner('Target.getBrowserContexts')).browserContextIds, [])
      } else {
        // A new tab makes the outcome of the click uncertain.
        await click(a, 'Open').catch(() => {})
        await until(async () => (await a.inspect()).tabs!.length === 2, 'the other tab')
        await assert.rejects(click(a, 'Delete'), /A person must answer it there first/)
        far.cut()
        // The tab with the dialog does not answer, so the other one is used.
        await until(() => a.inspect().then((s) => /"Other"/.test(s.tree!), () => false), 'the other tab in use', 20000)
        await click(a, 'Look')
        assert.match((await a.inspect()).tree!, /"Looked"/)
      }
      a.close()
    })
})

test('a page cannot get past the policy by breaking the connection', { skip: !chrome, timeout: 60000 }, async (t) => {
  const own = await borrowed(t, { cache: false })
  const far = await proxy(t, own.url)
  const { dir, base, apart, agent } = account(t)
  const sent: string[] = []
  const other = (await web(t, (req, res) => void (sent.push(req.url!), req.resume(), res.end()))).replace('127.0.0.1', 'localhost')
  // More than one message may hold, with what the page asks for in it.
  const site = await web(t, (_, res) => {
    res.setHeader('content-type', 'text/html')
    res.end(`<title>Shop</title><p>Shop</p>
      <script>const post=(to,body)=>fetch('${other}'+to,{method:'POST',mode:'no-cors',body}).catch(()=>{});
      post('/small','x');setTimeout(()=>post('/large','x'.repeat(40*1024*1024)),2000)</script>`)
  })
  await setBackend(dir, 'far', 'cdp', { ask: async () => far.url, say() {}, running: async () => false })
  writeFileSync(join(dir, 'action-policy.json'), JSON.stringify({ enforced: true, level: 'default' }))
  grantStore(base).allowSite(TEST_AGENT, 'far', site)
  const service = await apart()
  const a = await agent()
  const dials = far.urls.length
  await a.act(await a.inspect(), 'goto', { url: site + '/' })
  assert.equal(await service.exited, 1)
  assert.ok(far.urls.length > dials, 'the page broke it')
  await new Promise((r) => setTimeout(r, 500))
  assert.deepEqual(sent, [])
  assert.deepEqual((await own.owner('Target.getBrowserContexts')).browserContextIds, [])
  assert.match(service.said, /connection lost/)
  assert.doesNotMatch(service.said + everything(base), new RegExp(TOKEN))
  a.close()
})

test('the second connection to a borrowed browser follows the policy', { skip: !chrome, timeout: 60000 }, async (t) => {
  const own = await borrowed(t, { cache: false })
  const far = await proxy(t, own.url)
  const { dir, base, apart, agent } = account(t)
  let sockets = 0
  const server = createServer((_, res) => {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end(`<title>Live</title><script>new WebSocket('ws://'+location.host)</script>`)
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  new WebSocketServer({ server }).on('connection', (s) => (sockets++, s.close()))
  t.after(() => void server.close())
  const site = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const turned = async (what: () => boolean) => {
    for (let i = 0; !what(); i++) {
      assert.ok(i < 200)
      await new Promise((r) => setTimeout(r, 25))
    }
  }
  await setBackend(dir, 'far', 'cdp', { ask: async () => far.url, say() {}, running: async () => false })
  const policy = (enforced: boolean) => writeFileSync(join(dir, 'action-policy.json'), JSON.stringify({ enforced, level: 'default' }))
  policy(true)
  grantStore(base).allowSite(TEST_AGENT, 'far', site)
  await apart()
  const a = await agent()
  assert.equal(far.open(), 2)
  // An allowed action covers the site's sockets, which both have to let through.
  await a.act(await a.inspect(), 'goto', { url: site + '/' })
  await turned(() => sockets > 0)
  policy(false)
  await a.inspect()
  await turned(() => far.open() === 1)
  policy(true)
  await a.inspect()
  await turned(() => far.open() === 2)
  assert.match((await a.inspect()).tree!, /Live/)
  a.close()
})

test("a stop does not wait for a person's worker that never loads", { skip: !chrome, timeout: 60000 }, async (t) => {
  const own = await borrowed(t, { cache: false })
  const far = await proxy(t, own.url)
  const { dir, apart } = account(t)
  const asked: string[] = []
  const site = await web(t, (req, res) => {
    asked.push(req.url!)
    if (req.url === '/never.js') return
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end(`<title>Theirs</title><script>new SharedWorker('/never.js')</script>`)
  })
  await setBackend(dir, 'far', 'cdp', { ask: async () => far.url, say() {}, running: async () => false })
  writeFileSync(join(dir, 'action-policy.json'), JSON.stringify({ enforced: true, level: 'default' }))
  const service = await apart()
  await own.owner('Target.createTarget', { url: site + '/' })
  await until(() => asked.includes('/never.js'), 'the worker')
  const start = Date.now()
  service.stop()
  await service.exited
  // The core ends a driver that takes 18 seconds.
  assert.ok(Date.now() - start < 9000, `it took ${Date.now() - start} ms`)
  assert.equal(far.open(), 0)
  assert.deepEqual((await own.owner('Target.getBrowserContexts')).browserContextIds, [])
})

test('the policy has to be on before a borrowed browser is used', { skip: !chrome, timeout: 60000 }, async (t) => {
  const own = await borrowed(t)
  const far = await proxy(t, own.url)
  const { dir, apart, agent } = account(t)
  await setBackend(dir, 'far', 'cdp', { ask: async () => far.url, say() {}, running: async () => false })
  const service = await apart()
  const a = await agent()
  const status = await a.status()
  const person = { ask: async () => 'y', say() {}, status: async () => status }
  await assert.rejects(setPolicy(dir, 'far', 'default', person), /Stop far first/)
  assert.ok(!existsSync(join(dir, 'action-policy.json')))
  // With it stopped, the person is told what cannot be held there.
  let said = ''
  await setPolicy(dir, 'far', 'default', { ...person, say: (line) => void (said += line), status: async () => undefined })
  let latch = ''
  enforceDefault(dir, 'far', (line) => void (latch += line))
  for (const told of [said, latch, enforcing('default', { dir }), enforcing(undefined, status)])
    assert.match(told, /a browser that Relay did not start, so it cannot hold everything there/)
  // Nor does it go on if that is got around.
  writeFileSync(join(dir, 'action-policy.json'), JSON.stringify({ enforced: true, level: 'default' }))
  await a.inspect().catch(() => {})
  assert.equal(await service.exited, 1)
  assert.match(service.said, /needs a new start/)
  assert.deepEqual((await own.owner('Target.getBrowserContexts')).browserContextIds, [])
  a.close()
})

test('a provider’s browser is made for the session and stopped with it', { skip: !chrome, timeout: 90000 }, async (t) => {
  const own = await borrowed(t)
  const far = await proxy(t, own.url)
  const { dir, base, start, agent } = account(t)
  // Kernel's API, as far as Relay uses it (providers.test.ts has the rest).
  const made: { id: string; tag: string; running: boolean }[] = []
  let refuse = false
  let slow: Promise<void> | undefined
  const api = await web(t, async (req, res) => {
    let text = ''
    for await (const chunk of req) text += chunk
    const reply = (status: number, body?: object) => void res.writeHead(status).end(body && JSON.stringify(body))
    if (refuse || req.headers.authorization !== 'Bearer ' + KEY) return reply(401)
    const id = /^\/browsers\/(\w+)$/.exec(req.url!)?.[1]
    if (req.method === 'POST') {
      const one = { id: 's' + (made.length + 1), tag: JSON.parse(text).tags.browser_relay, running: true }
      made.push(one)
      await slow
      return reply(200, { session_id: one.id, cdp_ws_url: far.url })
    }
    if (!id)
      return reply(200, made.filter((s) => s.running).map((s) => ({ session_id: s.id, tags: { browser_relay: s.tag } })))
    const one = made.find((s) => s.id === id && s.running)
    if (!one) return reply(404, {})
    if (req.method === 'DELETE') return (one.running = false), reply(204)
    reply(200, { session_id: id, cdp_ws_url: far.url })
  })
  process.env.BROWSER_RELAY_TEST_PROVIDER = api
  const running = () => made.filter((s) => s.running).map((s) => s.id)
  const choose = (choice: string) =>
    setBackend(dir, 'far', choice, { ask: async () => KEY, say() {}, running: async () => false })
  await choose('kernel')
  assert.equal(made.length, 0)

  let stop = await start()
  assert.deepEqual(running(), ['s1'])
  const a = await agent()
  assert.equal((await a.status()).engine, 'kernel')
  assert.match((await a.inspect()).tree!, /RootWebArea/)
  // A start counts as failed until it has lasted, through a lost connection too.
  const failed = () => JSON.parse(readFileSync(join(dir, 'backend-state.json'), 'utf8')).failed
  assert.equal(failed().count, 1)
  far.cut()
  await until(() => a.inspect().then(() => true, () => false), 'the browser again')
  assert.equal(failed()?.count, 1)
  await until(() => !failed(), 'a start that lasted', 15000)
  a.close()
  await stop()
  assert.deepEqual(running(), [])

  // One an earlier run left is stopped at the next start, and with the choice.
  const state = JSON.parse(readFileSync(join(dir, 'backend-state.json'), 'utf8'))
  const leave = () => made.push({ id: 's' + (made.length + 1), tag: state.tag, running: true })
  leave()
  stop = await start()
  assert.deepEqual(running(), ['s3'])
  await stop()

  // Stopped while the provider still makes it.
  let answer = () => {}
  slow = new Promise((resolve) => (answer = resolve))
  let halt = async () => {}
  const count = made.length
  void serve(dir, { onStart: (stop) => void (halt = stop) })
  await until(() => made.length > count, 'a session being made')
  const halted = halt()
  answer()
  await halted
  slow = undefined
  assert.deepEqual(running(), [])

  leave()
  refuse = true
  await assert.rejects(choose('local'), /Nothing was changed.*Kernel refused/)
  assert.equal(readBackend(dir), 'kernel')
  refuse = false
  await choose('local')
  assert.deepEqual(running(), [])
  assert.ok(!existsSync(join(dir, 'backend-state.json')))
  assert.ok((await passwordStore(dir, { op: 'read', backend: 'browser' })).missing)
  assert.doesNotMatch(everything(base), new RegExp(KEY + '|' + TOKEN))
})
