// A proxy per Identity, against a mock proxy that answers for sites that do
// not exist. Nothing here leaves the machine.
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createSocket } from 'node:dgram'
import { fileURLToPath } from 'node:url'
import { once } from 'node:events'
import { networkInterfaces } from 'node:os'
import type { AddressInfo } from 'node:net'
import { chrome, until } from './probes.js'
import { launch } from './pipe.js'
import { guard, reset } from './fetch.js'
import { serve } from './relay.js'
import { connect } from './sdk.js'
import { grantTestAgent } from './testing.js'
import { checkProxy, clearProxy, launchOptions, proxyLogin, proxies, proxyServer, readProxy, saveProxy, setProxy } from './proxy.js'

const LOGIN = { username: 'proxy-user', password: 'pröxy secret:1' }
const basic = ({ username, password }: typeof LOGIN) =>
  'Basic ' + Buffer.from(username + ':' + password).toString('base64')

const shell = realpathSync(fileURLToPath(new URL('../bin/chrome-headless-shell', import.meta.url)))

// The password store, in memory.
function store() {
  const saved = new Map<string, string>()
  const state = {
    saved,
    locked: false,
    reads: 0,
    ask: async (_: string, r: any) => {
      if (state.locked) return { error: 'The keyring is locked' }
      if (r.op === 'put') return saved.set(r.backend, r.secret), { stored: 'memory' }
      if (r.op === 'delete') return saved.delete(r.backend), {}
      state.reads++
      const secret = saved.get(r.backend)
      return secret ? { secret } : { missing: true as const }
    },
  }
  return state
}
function folder(t: TestContext) {
  const dir = mkdtempSync('/tmp/br-proxy-')
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  return dir
}
async function mock(t: TestContext, login?: typeof LOGIN) {
  const asked: { url: string; sent?: string; site?: string }[] = []
  const refuse = (req: IncomingMessage) =>
    login && req.headers['proxy-authorization'] !== basic(login)
  const server = createServer((req, res) => {
    const url = req.url!
    asked.push({ url, sent: req.headers['proxy-authorization'], site: req.headers.authorization })
    if (refuse(req)) return void res.writeHead(407, { 'proxy-authenticate': 'Basic realm="proxy"' }).end()
    // A site with a login of its own, which is none of Relay's business.
    if (url.startsWith('http://private.test/'))
      return void res.writeHead(401, { 'www-authenticate': 'Basic realm="site"' }).end('<title>site refused</title>')
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end(`<title>via proxy</title><p>${req.headers['accept-language']}</p><button>Buy</button>`)
  })
  server.on('connect', (req, socket) => {
    asked.push({ url: req.url!, sent: req.headers['proxy-authorization'] })
    // Chrome may drop it at any time.
    socket.on('error', () => {})
    socket.end(refuse(req) ? 'HTTP/1.1 407 No\r\nProxy-Authenticate: Basic realm="proxy"\r\n\r\n' : 'HTTP/1.1 502 No\r\n\r\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  return { asked, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }
}

test('a proxy address is kept without a login, and nothing else gets through', () => {
  assert.equal(proxyServer('http://proxy.test'), 'http://proxy.test:80')
  assert.equal(proxyServer('https://proxy.test:8443/'), 'https://proxy.test:8443')
  assert.equal(proxyServer('socks5://[2001:db8::1]:9'), 'socks5://[2001:db8::1]:9')
  for (const bad of [undefined, '', 'proxy.test:80', 'ftp://a.test', 'http://a.test/x', 'http://a.test?x', 'http://a,direct://:1', 'http://a;b:1'])
    assert.throws(() => proxyServer(bad), /Name the proxy as/, String(bad))
  assert.throws(
    () => proxyServer('http://me:hunter2@a.test:1'),
    (e: Error) => /Leave the login out/.test(e.message) && !/hunter2/.test(e.message),
  )
  assert.throws(() => checkProxy({ server: 'socks5://a.test:1', login: true }), /SOCKS/)
  for (const timezone of ['Mars/Base', '+02:00'])
    assert.throws(() => checkProxy({ server: 'http://a.test', timezone }), /time zone/)
  assert.equal(checkProxy({ server: 'http://a.test', timezone: 'europe/berlin' }).timezone, 'Europe/Berlin')
  assert.throws(() => checkProxy({ server: 'http://a.test', languages: 'de --x' }), /languages/)
})

test('the setting holds no login, and one that is damaged stops the start', async (t) => {
  const dir = folder(t)
  const kept = store()
  assert.equal(readProxy(dir), undefined)
  assert.deepEqual(launchOptions(undefined), { args: [] })
  await saveProxy(dir, { server: 'http://a.test:3128', timezone: 'Europe/Berlin', languages: 'de-DE,de' }, LOGIN, kept.ask)
  assert.doesNotMatch(readFileSync(join(dir, 'proxy.json'), 'utf8'), /proxy-user|secret/)
  const options = launchOptions(readProxy(dir))
  assert.deepEqual(options.env, { TZ: 'Europe/Berlin' })
  assert.ok(options.args.includes('--proxy-server=http://a.test:3128'))
  assert.doesNotMatch(options.args.join(), /proxy-user|secret/)
  // The store takes printable ASCII only.
  assert.match(kept.saved.get('proxy')!, /^[\x21-\x7e]+$/)

  for (const damaged of ['', '{}', '{"server":"direct://"}', '{"server":"http://a.test","login":1}']) {
    writeFileSync(join(dir, 'proxy.json'), damaged)
    assert.throws(() => readProxy(dir), /was not started/)
  }
  await clearProxy(dir, kept.ask)
  assert.equal(readProxy(dir), undefined)
  assert.equal(kept.saved.size, 0)

  // Not saved without its login. One that never had any needs no store.
  kept.locked = true
  await saveProxy(dir, { server: 'http://a.test' }, undefined, kept.ask)
  // Another driver might not use it, so it does not start.
  await assert.rejects(serve(dir, { driver: '/nowhere/driver.js' }), /only the default driver/)
  await clearProxy(dir, kept.ask)
  await assert.rejects(clearProxy(dir, kept.ask), /may still be saved/)
  await assert.rejects(saveProxy(dir, { server: 'http://a.test' }, LOGIN, kept.ask), /locked/)
  assert.ok(!existsSync(join(dir, 'proxy.json')))
})

test('only a person sets a proxy, and is told what goes where', async (t) => {
  const base = folder(t)
  const dir = join(base, 'shop')
  mkdirSync(dir)
  const kept = store()
  const said: string[] = []
  const say = (line: string) => void said.push(line)
  const asked: [string, boolean | undefined][] = []
  const answers = [LOGIN.username, LOGIN.password]
  const ask = async (q: string, secret?: boolean) => (asked.push([q, secret]), answers.shift() ?? '')
  const set = (address: string, person: object = { ask, say }, more = {}) =>
    setProxy(dir, 'shop', address, more, person as any, kept.ask)
  await assert.rejects(set('http://a.test:1', { say }), /Only a person/)
  await assert.rejects(set('nonsense'), /Name the proxy as/)
  assert.equal(asked.length, 0)
  await set('http://a.test:1', undefined, { timezone: 'Europe/Berlin' })
  assert.deepEqual(asked.map(([, secret]) => !!secret), [false, true])
  assert.deepEqual(proxies(base), [{ ok: true, text: 'Session shop: goes out through http://a.test:1, with a login, Europe/Berlin' }])
  // Chrome has no login for these, so none is asked for.
  await set('socks5://a.test:1')
  assert.equal(asked.length, 2)
  // The login of the one before is of no more use.
  assert.equal(kept.saved.size, 0)
  // A question closed instead of answered changes nothing.
  answers.push(LOGIN.username, LOGIN.password)
  await set('http://a.test:1')
  const before = [readFileSync(join(dir, 'proxy.json'), 'utf8'), kept.saved.get('proxy')]
  for (const given of [[], ['someone']])
    await assert.rejects(
      set('http://b.test:1', {
        say,
        ask: async () => {
          if (!given.length) throw Error('Cancelled')
          return given.shift()
        },
      }),
      /Cancelled/,
    )
  assert.deepEqual([readFileSync(join(dir, 'proxy.json'), 'utf8'), kept.saved.get('proxy')], before)
  writeFileSync(join(dir, 'proxy.json'), '{')
  assert.equal(proxies(base)[0].ok, false)
  await set('off')
  assert.deepEqual(proxies(base), [])
  assert.doesNotMatch(said.join(), /proxy-user|secret/)
})

test('the login goes to the proxy it was saved for, and to nobody else', async (t) => {
  const dir = folder(t)
  const kept = store()
  const proxy = await saveProxy(dir, { server: 'http://a.test:3128' }, LOGIN, kept.ask)
  const answer = proxyLogin(dir, proxy, kept.ask)
  assert.equal(await answer({ source: 'Server', origin: 'http://a.test:3128' }), undefined)
  assert.equal(await answer({ source: 'Proxy', origin: 'http://b.test:3128' }), undefined)
  assert.equal(kept.reads, 0)
  // A store that was locked is asked again; an answer is kept.
  kept.locked = true
  assert.equal(await answer({ source: 'Proxy', origin: 'http://a.test:3128' }), undefined)
  kept.locked = false
  for (let i = 0; i < 2; i++)
    assert.deepEqual(await answer({ source: 'Proxy', origin: 'http://a.test:3128' }), LOGIN)
  assert.equal(kept.reads, 1)
  // Another proxy, with the old one's login still in the store.
  const moved = proxyLogin(dir, { server: 'http://b.test:3128', login: true }, kept.ask)
  assert.equal(await moved({ source: 'Proxy', origin: 'http://b.test:3128' }), undefined)
})

test('Chrome goes through the proxy, and logs in to it alone', { skip: !chrome, timeout: 60000 }, async (t) => {
  const run = async (login: typeof LOGIN, wanted: typeof LOGIN) => {
    const proxy = await mock(t, wanted)
    const dir = folder(t)
    const kept = store()
    await saveProxy(dir, { server: proxy.url, timezone: 'Asia/Tokyo', languages: 'de-DE,de' }, login, kept.ask)
    const browser = await launch(chrome, join(dir, 'profile'), false, kept.ask)
    const lines: string[] = []
    const stop = await guard(browser, undefined, (l) => lines.push(l))
    t.after(async () => {
      await stop()
      await browser.close()
      reset()
    })
    const [{ targetId }] = (await browser.root('Target.getTargets')).targetInfos.filter((x) => x.type === 'page')
    const send = browser.session(await browser.attach(targetId))
    const value = async (expression: string) =>
      (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result.value
    const go = async (url: string) => {
      const { errorText } = await send('Page.navigate', { url })
      return errorText
    }
    return { proxy, lines, value, go }
  }

  const { proxy, lines, value, go } = await run(LOGIN, LOGIN)
  await go('http://shop.test/')
  await until(async () => (await value('document.title').catch(() => '')) === 'via proxy', 'the page', 8000)
  assert.match(await value('document.body.innerText'), /^de-DE,de;q=0\.9/)
  assert.equal(await value('Intl.DateTimeFormat().resolvedOptions().timeZone'), 'Asia/Tokyo')
  assert.equal(await value('navigator.language'), 'de-DE')
  // Asked once: Chrome remembers the login for what follows.
  assert.equal(proxy.asked.filter((a) => a.url === 'http://shop.test/').length, 2)
  // A site's own challenge is not answered with it.
  await go('http://private.test/')
  await until(async () => proxy.asked.some((a) => a.url.startsWith('http://private.test/')), 'the private site', 8000)
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.ok(proxy.asked.every((a) => a.site === undefined))
  // Neither is a site reached through a tunnel.
  await value(`fetch('https://shop.test/').catch(() => 0)`)
  assert.ok(proxy.asked.some((a) => a.url === 'shop.test:443' && a.sent === basic(LOGIN)))
  assert.deepEqual(lines, [])
  reset()

  // One the proxy refuses is not sent again and again.
  const other = await run({ ...LOGIN, password: 'wrong' }, LOGIN)
  await other.go('http://shop.test/')
  await new Promise((resolve) => setTimeout(resolve, 500))
  const tries = other.proxy.asked.filter((a) => a.url === 'http://shop.test/')
  assert.deepEqual(tries.map((a) => a.sent), [undefined, basic({ ...LOGIN, password: 'wrong' })])
  assert.match(other.lines.join(), /did not accept a login/)
  assert.doesNotMatch(other.lines.join(), /wrong|proxy-user/)
})

test('WebRTC does not go around the proxy', { skip: !chrome, timeout: 60000 }, async (t) => {
  const socket = createSocket('udp4').bind(0, '0.0.0.0')
  await once(socket, 'listening')
  t.after(() => void socket.close())
  let packets = 0
  socket.on('message', () => packets++)
  const host = Object.values(networkInterfaces()).flat().find((n) => n?.family === 'IPv4' && !n.internal)?.address
  const heard = async (binary: string, proxied: boolean) => {
    const dir = folder(t)
    if (proxied) await saveProxy(dir, { server: (await mock(t)).url })
    const browser = await launch(binary, join(dir, 'profile'), false)
    try {
      const [{ targetId }] = (await browser.root('Target.getTargets')).targetInfos.filter((x) => x.type === 'page')
      packets = 0
      await browser.session(await browser.attach(targetId))('Runtime.evaluate', {
        expression: `(async()=>{const c=new RTCPeerConnection({iceServers:[{urls:'stun:${host}:${socket.address().port}'}]});c.createDataChannel('x');await c.setLocalDescription();await new Promise(r=>setTimeout(r,1500))})()`,
        awaitPromise: true,
      })
      return packets
    } finally {
      await browser.close()
    }
  }
  // Without a proxy it does go out, or this test shows nothing.
  if (!host || !(await heard(chrome, false))) return t.skip('no network interface WebRTC would use')
  for (const binary of [chrome, shell])
    assert.equal(await heard(binary, true), 0, binary)
})

test('an Identity with a proxy uses it from the first page on', { skip: !chrome, timeout: 60000 }, async (t) => {
  const home = folder(t)
  const base = join(home, '.browser-relay')
  const dir = join(base, 'away')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const creds = join(home, 'creds')
  mkdirSync(creds)
  writeFileSync(join(creds, 'browser-relay-passwords'), 'k'.repeat(32), { mode: 0o600 })
  const before = { HOME: process.env.HOME, CREDENTIALS_DIRECTORY: process.env.CREDENTIALS_DIRECTORY }
  Object.assign(process.env, { HOME: home, CREDENTIALS_DIRECTORY: creds })
  let stop: (() => Promise<unknown>) | undefined
  let a: Awaited<ReturnType<typeof connect>> | undefined
  t.after(async () => {
    a?.close()
    await stop?.()
    for (const [key, value] of Object.entries(before))
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
  })
  grantTestAgent(base)
  const proxy = await mock(t, LOGIN)
  // Through the real password store (src/secret.rs).
  await saveProxy(dir, { server: proxy.url }, LOGIN)
  assert.doesNotMatch(readFileSync(join(dir, 'passwords.enc'), 'latin1'), /proxy-user/)
  stop = await serve(dir, { executablePath: chrome })
  a = await connect('away')
  await a.act(await a.inspect(), 'goto', { url: 'http://shop.test/' })
  assert.match((await a.inspect()).tree!, /Buy/)
  assert.ok(proxy.asked.some((x) => x.url === 'http://shop.test/' && x.sent === basic(LOGIN)))
  a.close()
  await stop()

  // Damaged, it starts nothing rather than going out directly.
  writeFileSync(join(dir, 'proxy.json'), '{')
  const seen = proxy.asked.length
  stop = undefined
  await assert.rejects(serve(dir, { executablePath: chrome }).then((s) => (stop = s)))
  assert.equal(proxy.asked.length, seen)
})
