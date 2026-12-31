import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { WebSocketServer } from 'ws'
import { client } from './client.js'
import { grantStore } from './grants.js'
import { checkEndpoint, checkRoute, publicAddress, readEngine, readHtml, readPage, readers, setReader, type Options } from './reader.js'
import { executable } from './relay.js'
import { content } from './tools.js'

const SHELL = '<title>Shell</title><div id=app></div><script src=/app.js></script>'
const TEXT = 'A paragraph that is on the page without any script. '.repeat(6)
const ENDPOINT = `wss://api.cloudflare.com/client/v4/accounts/${'a'.repeat(32)}/browser-run/devtools/browser?browser=kitesurf`

// Names resolve to this machine, which stands for the public internet, unless
// they are listed as private.
async function site(t: TestContext, listener: RequestListener) {
  const hits: string[] = []
  const server = createServer((req, res) => {
    hits.push(req.url!)
    listener(req, res)
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const { port } = server.address() as AddressInfo
  const options: Options = {
    isPublic: (address) => address === '127.0.0.1',
    resolve: (host, _, done) =>
      done(null, [{ address: host.startsWith('private') ? '10.0.0.7' : '127.0.0.1', family: 4 }]),
  }
  return { hits, port, options, url: (path = '/') => `http://public.test:${port}${path}` }
}
const html = (body: string): RequestListener => (_, res) => {
  res.setHeader('content-type', 'text/html; charset=utf-8')
  res.end(body)
}

test('only addresses on the public internet count as public', () => {
  for (const address of [
    '0.0.0.0', '10.1.2.3', '100.64.0.1', '100.100.100.100', '100.100.100.200', '127.0.0.1', '127.9.9.9',
    '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.168.1.1', '192.0.0.192', '198.18.0.1', '224.0.0.1',
    '255.255.255.255', '168.63.129.16', '::', '::1', '::ffff:8.8.8.8', '::ffff:127.0.0.1', '64:ff9b::7f00:1',
    'fc00::1', 'fd00:ec2::254', 'fd7a:115c:a1e0::1', 'fe80::1', 'ff02::1', '2002:7f00:1::', '2001:0:1::1',
    '2001:db8::1', 'localhost', '',
  ])
    assert.equal(publicAddress(address, {}), false, address)
  for (const address of ['1.1.1.1', '100.128.0.1', '172.32.0.1', '8.8.8.8', '2606:4700::1111', '2a00:1450::1'])
    assert.equal(publicAddress(address, {}), true, address)
  // This machine's own public addresses, and its neighbours'.
  const own = { eth0: [{ cidr: '2a01:4f8:1:2::1/64' }, { cidr: '8.8.4.4/32' }] } as never
  assert.equal(publicAddress('2a01:4f8:1:2::99', own), false)
  assert.equal(publicAddress('8.8.4.4', own), false)
  assert.equal(publicAddress('8.8.8.8', own), true)
})

test('refuses other schemes, credentials and private addresses however they are written', async () => {
  let asked = 0
  const resolve: Options['resolve'] = (_, __, done) => (asked++, done(Error('none'), []))
  for (const [url, why] of [
    ['file:///etc/passwd', /Only http/],
    ['ftp://a.test/', /Only http/],
    ['data:text/html,x', /Only http/],
    ['not a url', /Only http/],
    ['https://user:hunter2@a.test/', /credentials/],
    ['https://token@a.test/', /credentials/],
    ['http://127.0.0.1/', /not on the public/],
    ['http://2130706433/', /not on the public/],
    ['http://0x7f.1/', /not on the public/],
    ['http://[::1]/', /not on the public/],
    ['http://[::ffff:127.0.0.1]/', /not on the public/],
    ['http://169.254.169.254/latest/meta-data/', /not on the public/],
    ['http://100.100.100.100/', /not on the public/],
    ['https://a.test/' + 'x'.repeat(2048), /longer than/],
  ] as const)
    await assert.rejects(readPage({ url }, { resolve }), (e: Error) => {
      assert.match(e.message, why, url)
      assert.doesNotMatch(e.message, /hunter2|token@|169\.254/)
      return true
    })
  assert.equal(asked, 0)
  // The real resolver, whose answer for this name is this machine.
  await assert.rejects(readPage({ url: 'http://localhost:1/' }), /not on the public/)
})

test('a redirect or a changed DNS answer cannot reach a private address', async (t) => {
  let to = ''
  const s = await site(t, (req, res) => {
    if (req.url === '/hop') return res.writeHead(302, { location: to }).end()
    if (req.url === '/loop') return res.writeHead(307, { location: '/loop' }).end()
    html(TEXT)(req, res)
  })
  for (to of [`http://private.test:${s.port}/`, 'http://169.254.169.254/', 'http://[::1]/', '//10.0.0.1/'])
    await assert.rejects(readPage({ url: s.url('/hop') }, s.options), /not on the public/)
  to = 'file:///etc/passwd'
  await assert.rejects(readPage({ url: s.url('/hop') }, s.options), /Only http/)
  to = `http://user:pw@public.test:${s.port}/`
  await assert.rejects(readPage({ url: s.url('/hop') }, s.options), /credentials/)
  assert.deepEqual([...new Set(s.hits)], ['/hop'])
  to = '/page#part'
  assert.equal((await readPage({ url: s.url('/hop') }, s.options)).url, s.url('/page#part'))
  await assert.rejects(readPage({ url: s.url('/loop') }, s.options), /more than 5 times/)
  assert.equal(s.hits.filter((h) => h === '/loop').length, 6)

  // Public when first asked, private the next time; and one of each at once.
  let answers = 0
  const before = s.hits.length
  const turns: Options = {
    ...s.options,
    resolve: (_, __, done) => done(null, [{ address: answers++ ? '10.0.0.7' : '127.0.0.1', family: 4 }]),
  }
  to = s.url('/')
  await assert.rejects(readPage({ url: s.url('/hop') }, turns), /not on the public/)
  const both: Options = {
    ...s.options,
    resolve: (_, __, done) => done(null, [{ address: '127.0.0.1', family: 4 }, { address: '10.0.0.7', family: 4 }]),
  }
  await assert.rejects(readPage({ url: s.url() }, both), /not on the public/)
  assert.equal(s.hits.length, before + 1)
})

test('time and size are bounded, also once unpacked', async (t) => {
  const s = await site(t, (req, res) => {
    if (req.url === '/silent') return
    if (req.url === '/drip') {
      res.writeHead(200, { 'content-type': 'text/html' })
      const timer = setInterval(() => res.write('x'), 20)
      return void res.on('close', () => clearInterval(timer))
    }
    if (req.url === '/bomb')
      return res.writeHead(200, { 'content-encoding': 'gzip' }).end(gzipSync(Buffer.alloc(5_000_000, 'a')))
    if (req.url === '/odd') return res.writeHead(200, { 'content-encoding': 'zstd' }).end('x')
    res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' }).end(gzipSync('small'))
  })
  for (const path of ['/silent', '/drip'])
    await assert.rejects(readPage({ url: s.url(path) }, { ...s.options, fetchMs: 300 }), /longer than 0.3 seconds/)
  const hung: Options = { ...s.options, resolve: () => {}, fetchMs: 300 }
  await assert.rejects(readPage({ url: s.url() }, hung), /longer than/)
  await assert.rejects(readPage({ url: s.url('/bomb') }, s.options), /larger than 4194304/)
  await assert.rejects(readPage({ url: s.url('/odd') }, s.options), /encoding/)
  assert.equal((await readPage({ url: s.url() }, s.options)).content, 'small')
})

test('text leaves out what is not shown, in one pass over hostile markup', () => {
  const read = readHtml(
    '<title>A &amp; B</title><style>p{}</style><!-- no --><h1>One</h1><p>Two&nbsp;&#8212; 3 < 4</p><script>if(a<b)"</p>"</script><textarea>typed</textarea><p>İİ<b>bold</b> end',
  )
  assert.equal(read.title, 'A & B')
  assert.equal(read.text, 'One\nTwo — 3 < 4\nİİbold end')
  assert.equal(read.needsScripts, true)
  assert.equal(readHtml('<p>Short, and no script').needsScripts, false)
  assert.equal(readHtml(`<script></script><p>${TEXT}`).needsScripts, false)
  assert.equal(readHtml(`<script></script><noscript>Enable JavaScript</noscript><p>${TEXT}`).needsScripts, true)
  const start = Date.now()
  for (const part of ['<script', '<!--', '<', '<a', '&#', '<title>', '</'])
    readHtml(part.repeat(Math.floor(2_000_000 / part.length)))
  assert.ok(Date.now() - start < 10_000)
})

test('long pages come in parts that fit one tool reply', async (t) => {
  const long = 'é😀"\\ line\n'.repeat(4000)
  const s = await site(t, (_, res) => res.writeHead(200, { 'content-type': 'text/plain' }).end(long))
  let offset: number | undefined = 0, whole = ''
  while (offset !== undefined) {
    const page = await readPage({ url: s.url(), offset }, s.options)
    const [reply] = content({ page } as never) as { text: string }[]
    assert.ok(Buffer.byteLength(reply.text) <= 16384)
    whole += page.content
    offset = page.nextOffset
  }
  assert.equal(whole, long)
})

// A stand-in for the hosted engine; the real one is scripts/live/kitesurf.sh.
async function engine(t: TestContext, page: { html: string; url?: string; fail?: boolean; image?: string; stuck?: string; early?: boolean }) {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await once(server, 'listening')
  t.after(() => server.close())
  const seen: { auth?: string; methods: string[]; opened: string[]; closed: number } = { methods: [], opened: [], closed: 0 }
  server.on('connection', (ws, req) => {
    seen.auth = req.headers.authorization
    let ready = !page.early
    ws.on('close', () => seen.closed++)
    ws.on('message', (raw) => {
      const { id, method, params, sessionId } = JSON.parse(raw.toString())
      seen.methods.push(method)
      if (method === page.stuck) return
      const result: Record<string, object> = {
        'Target.createTarget': { targetId: 't' },
        'Target.attachToTarget': { sessionId: 's' },
        'Page.navigate': page.fail ? { errorText: 'net::ERR_FAILED' } : { frameId: 'f', loaderId: 'l' },
        'DOM.getDocument': { root: { nodeId: 1 } },
        'DOM.getOuterHTML': { outerHTML: ready ? page.html : SHELL },
        'Page.getFrameTree': { frameTree: { frame: { url: page.url ?? params?.url ?? seen.opened[0] } } },
        'Page.captureScreenshot': { data: page.image ?? 'aW1n' },
      }
      if (method === 'Page.navigate') seen.opened.push(params.url)
      ws.send(JSON.stringify({ id, sessionId, result: result[method] ?? {} }))
      const idle = (frameId: string, loaderId: string) =>
        ws.send(JSON.stringify({ method: 'Page.lifecycleEvent', sessionId, params: { name: 'networkIdle', frameId, loaderId } }))
      if (method !== 'Page.navigate') return
      // The empty page before it falls silent, and then a frame inside it.
      if (page.early) {
        idle('f', 'blank')
        idle('inner', 'l')
      }
      setTimeout(() => ((ready = true), idle('f', 'l')), page.early ? 300 : 0)
    })
  })
  const { port } = server.address() as AddressInfo
  return { seen, engine: async () => ({ endpoint: `ws://127.0.0.1:${port}/`, token: 'token-1' }) }
}

test('a plain fetch is first, then Kitesurf, and full Chrome is only named', async (t) => {
  const s = await site(t, (req, res) => {
    if (req.url === '/static') return html(`<p>${TEXT}`)(req, res)
    if (req.url === '/refused') return res.writeHead(403, { 'content-type': 'text/html' }).end('No')
    if (req.url === '/file') return res.writeHead(200, { 'content-type': 'application/pdf' }).end('%PDF')
    html(SHELL)(req, res)
  })
  // Not set up: plain pages work, others say what is needed.
  assert.equal((await readPage({ url: s.url('/static') }, s.options)).outcome, 'read')
  for (const request of [{ url: s.url('/app') }, { url: s.url('/static'), screenshot: true }]) {
    const page = await readPage(request, s.options)
    assert.equal(page.outcome, 'needs_kitesurf')
    assert.match(page.note!, /browser-relay reader/)
    assert.equal(page.policy, 'not enforced')
  }
  const k = await engine(t, { html: `<title>App</title><div>${TEXT}</div><script></script>` })
  const o = { ...s.options, engine: k.engine }
  const plain = await readPage({ url: s.url('/static') }, o)
  assert.equal(plain.engine, 'fetch')
  assert.deepEqual(k.seen.opened, [])
  const page = await readPage({ url: s.url('/app') }, o)
  assert.deepEqual([page.outcome, page.engine, page.title, page.content], ['read', 'kitesurf', 'App', TEXT.trim()])
  assert.deepEqual([k.seen.auth, k.seen.opened], ['Bearer token-1', [s.url('/app')]])
  assert.equal(page.image, undefined)
  assert.ok(!k.seen.methods.some((m) => /^(Input|Network|Storage|Fetch)\./.test(m)))
  assert.equal((await readPage({ url: s.url('/static'), screenshot: true }, o)).image, 'aW1n')
  assert.match((await readPage({ url: s.url('/static'), render: true, format: 'html' }, o)).content, /^<title>App/)
  // What Kitesurf cannot help with never reaches it.
  const opened = k.seen.opened.length
  for (const path of ['/refused', '/file'])
    assert.equal((await readPage({ url: s.url(path) }, o)).outcome, 'needs_chrome', path)
  assert.equal(k.seen.opened.length, opened)

  // Kitesurf fails, shows nothing, ends somewhere private, is gone, or never answers.
  for (const reply of [{ html: SHELL, fail: true }, { html: SHELL }, { html: TEXT, url: 'http://10.0.0.1/' }]) {
    const page = await readPage({ url: s.url('/app') }, { ...s.options, engine: (await engine(t, reply)).engine })
    assert.equal(page.outcome, 'needs_chrome')
    assert.match(page.note!, /open_url/)
    assert.doesNotMatch(JSON.stringify(page), /token-1|10\.0\.0\.1/)
  }
  const gone = async () => ({ endpoint: 'ws://127.0.0.1:1/', token: 'token-1' })
  assert.equal((await readPage({ url: s.url('/app') }, { ...s.options, engine: gone })).outcome, 'needs_chrome')
  const mute = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await once(mute, 'listening')
  t.after(() => mute.close())
  const silent = async () => ({ endpoint: `ws://127.0.0.1:${(mute.address() as AddressInfo).port}/`, token: 't' })
  const late = await readPage({ url: s.url('/app') }, { ...s.options, engine: silent, engineMs: 300 })
  assert.equal(late.outcome, 'needs_chrome')
})

test('Kitesurf is asked to close however a read went, and its page is waited for', async (t) => {
  const s = await site(t, html(SHELL))
  const shown = `<p>${TEXT}</p>`
  const read = async (reply: Parameters<typeof engine>[1], engineMs?: number) => {
    const k = await engine(t, reply)
    const start = Date.now()
    const page = await readPage({ url: s.url('/app') }, { ...s.options, engine: k.engine, engineMs })
    const took = Date.now() - start
    for (let i = 0; i < 100 && !k.seen.closed; i++) await sleep(10)
    assert.equal(k.seen.methods.filter((m) => m === 'Browser.close').length, 1)
    assert.equal(k.seen.closed, 1)
    return { page, took }
  }
  // Silence of the page before, or of a frame, is not this page's.
  assert.equal((await read({ html: shown, early: true })).page.outcome, 'read')
  assert.equal((await read({ html: shown, fail: true })).page.outcome, 'needs_chrome')
  assert.equal((await read({ html: shown, stuck: 'DOM.getDocument' }, 300)).page.outcome, 'needs_chrome')
  // No answer to the close costs a second, never the page.
  const { page, took } = await read({ html: shown, stuck: 'Browser.close' })
  assert.deepEqual([page.outcome, page.content], ['read', TEXT.trim()])
  assert.ok(took >= 900 && took < 5000, String(took))
})

test('only the hosted endpoint is taken, and its token only from a person', async (t) => {
  assert.equal(checkEndpoint(ENDPOINT), ENDPOINT)
  for (const bad of [
    'ws://127.0.0.1:8787/devtools/browser',
    ENDPOINT.replace('?browser=kitesurf', ''),
    ENDPOINT.replace('api.cloudflare.com', 'api.cloudflare.com.evil.test'),
    ENDPOINT + '&token=x',
    undefined,
  ])
    assert.throws(() => checkEndpoint(bad), /hosted endpoint/)
  const dir = mkdtempSync('/tmp/br-reader-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const kept = new Map<string, string>()
  const keep = async (_: string, r: any) => {
    if (r.op === 'put') return kept.set(r.backend, r.secret), { stored: 'test' }
    if (r.op === 'delete') return kept.delete(r.backend), {}
    return kept.has(r.backend) ? { secret: kept.get(r.backend) } : { missing: true as const }
  }
  const said: string[] = []
  const person = { ask: async () => 'cf-token-1', say: (line: string) => void said.push(line) }
  await assert.rejects(setReader(dir, 'x', ENDPOINT, { say() {} }, keep), /Only a person/)
  await assert.rejects(setReader(dir, 'x', 'on', { say() {} }, keep), /Only a person/)
  assert.throws(() => checkRoute(dir, {}), /is off/)
  assert.deepEqual(readers(join(dir, '..')).filter((l) => l.includes(dir.split('/').at(-1)!)), [])
  // On is a plain fetch. Kitesurf also takes its endpoint and token.
  await setReader(dir, 'x', 'on', person, keep)
  checkRoute(dir, {})
  assert.equal(await readEngine(dir, keep), undefined)
  await setReader(dir, 'x', ENDPOINT, person, keep)
  assert.deepEqual(await readEngine(dir, keep), { endpoint: ENDPOINT, token: 'cf-token-1' })
  await setReader(dir, 'x', 'on', person, keep)
  assert.deepEqual(await readEngine(dir, keep), { endpoint: ENDPOINT, token: 'cf-token-1' })
  assert.doesNotMatch(readFileSync(join(dir, 'reader.json'), 'utf8') + said.join(), /cf-token-1/)
  // Another endpoint written into the setting never gets this token.
  writeFileSync(join(dir, 'reader.json'), JSON.stringify({ on: true, endpoint: ENDPOINT.replace('aaaa', 'bbbb') }))
  await assert.rejects(readEngine(dir, keep), /could not be read/)
  writeFileSync(join(dir, 'reader.json'), '{"on":true,"endpoint":"ws://127.0.0.1/"}')
  await assert.rejects(readEngine(dir, keep), /damaged/)
  assert.throws(() => checkRoute(dir, {}), /damaged/)
  await setReader(dir, 'x', 'off', person, keep)
  assert.equal(await readEngine(dir, keep), undefined)
  assert.equal(kept.size, 0)
  assert.throws(() => checkRoute(dir, {}), /is off/)
  // Off before the store is asked, and even if it cannot be reached. Where
  // Kitesurf was never set up there is no token to warn of.
  const locked = async () => {
    assert.throws(() => checkRoute(dir, {}), /is off/)
    return { error: 'locked' }
  }
  await setReader(dir, 'x', 'on', person, keep)
  await setReader(dir, 'x', 'off', person, locked)
  await setReader(dir, 'x', 'off', person, locked)
  // Where it was, each go says so until the token is gone, also after `on`.
  said.length = 0
  const asked = { ...person, ask: async () => (assert.match(said.join(), /token also turns reads on in x/), 'cf-token-1') }
  await setReader(dir, 'x', ENDPOINT, asked, keep)
  await assert.rejects(setReader(dir, 'x', 'off', person, locked), /is off, but/)
  await assert.rejects(setReader(dir, 'x', 'off', person, locked), /is off, but/)
  await setReader(dir, 'x', 'on', person, keep)
  assert.equal(await readEngine(dir, keep), undefined)
  await assert.rejects(setReader(dir, 'x', 'off', person, locked), /is off, but/)
  await setReader(dir, 'x', 'off', person, keep)
  assert.equal(kept.size, 0)
  await setReader(dir, 'x', 'off', person, locked)
})

test('the list names real sessions only, and a token that may still be saved', async (t) => {
  const home = mkdtempSync('/tmp/br-reader-')
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const base = join(home, '.browser-relay')
  const dir = join(base, 'work')
  mkdirSync(dir, { recursive: true })
  for (const file of ['grants.json', 'grants.lock']) writeFileSync(join(base, file), '{}')
  const list = async () => {
    const cli = spawn(process.execPath, [fileURLToPath(new URL('cli.js', import.meta.url)), 'reader'], {
      env: { ...process.env, HOME: home },
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    let out = ''
    cli.stdout.on('data', (d) => (out += d))
    await once(cli, 'close')
    return out.trim()
  }
  assert.equal(await list(), 'Off in every session')
  const said: string[] = []
  const person = { ask: async () => 'cf-token-1', say: (line: string) => void said.push(line) }
  const kept = async () => ({ stored: 'test' })
  const locked = async () => ({ error: 'locked' })
  await setReader(dir, 'work', 'on', person, kept)
  assert.equal(await list(), 'Session work: on, plain fetch only')
  await setReader(dir, 'work', ENDPOINT, person, kept)
  assert.match(await list(), /^Session work: on, with Kitesurf[^\n]*$/)
  await assert.rejects(setReader(dir, 'work', 'off', person, locked), /is off, but/)
  assert.match(await list(), /^Session work: off\. A Kitesurf token may still be saved: run .*reader off --session work again$/)
  await setReader(dir, 'work', 'on', person, kept)
  assert.match(readers(base).join(), /^Session work: on, plain fetch only\. A Kitesurf token may/)
  await setReader(dir, 'work', 'off', person, kept)
  assert.deepEqual(readers(base), [])

  // Nothing can be written: off wins, and the token is still asked for.
  const tmp = join(dir, 'reader.json.tmp')
  let asked = 0
  for (const store of [locked, kept]) {
    await setReader(dir, 'work', ENDPOINT, person, kept)
    mkdirSync(tmp)
    const off = setReader(dir, 'work', 'off', person, async () => (asked++, store()))
    if (store === locked) await assert.rejects(off, /is off, but the Kitesurf token.*locked.*could not be written/)
    else await off
    assert.ok(!existsSync(join(dir, 'reader.json')))
    rmSync(tmp, { recursive: true })
  }
  assert.match(said.join('\n'), /could not be written, so it was deleted instead/)
  // Not even deleted: it must not say off.
  mkdirSync(join(dir, 'reader.json'))
  await assert.rejects(setReader(dir, 'work', 'off', person, async () => (asked++, kept())), /may still be on: .*Delete it/)
  assert.equal(asked, 3)
})

test('a host that goes out through a proxy reads nothing, and is told why', (t) => {
  const dir = mkdtempSync('/tmp/br-reader-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'reader.json'), '{"on":true}')
  for (const name of ['HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY', 'ALL_PROXY', 'all_proxy'])
    assert.throws(() => checkRoute(dir, { [name]: 'http://user:pw@proxy.test' }), (e: Error) => {
      assert.match(e.message, new RegExp(`through a proxy \\(${name}\\)`))
      assert.doesNotMatch(e.message, /pw|proxy\.test/)
      return true
    })
  checkRoute(dir, { HTTP_PROXY: '', NO_PROXY: 'a.test' })
})

// The real service, with a driver that only says hello.
async function service(t: TestContext, reader?: string) {
  const root = mkdtempSync('/tmp/br-reader-')
  const base = join(root, '.browser-relay')
  const dir = join(base, 'work')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const driver = join(base, 'driver.mjs')
  writeFileSync(
    driver,
    `#!/usr/bin/env node
console.log(JSON.stringify({ protocol: 1, engine: 'fake', operations: ['inspect'], keys: [] }))
process.stdin.on('end', () => process.exit(0)).resume()
`,
  )
  chmodSync(driver, 0o755)
  writeFileSync(join(dir, 'reader.json'), '{"on":true}')
  const script = reader && join(base, 'reader.mjs')
  if (script) writeFileSync(script, reader)
  const child = spawn(executable('browser-relay-core'), [dir, driver, '', ''], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(https?|all)_proxy$/i.test(name))),
      BROWSER_RELAY_READER: script ?? fileURLToPath(new URL('reader.js', import.meta.url)),
    },
  })
  const gone = once(child, 'close')
  t.after(async () => {
    child.kill('SIGKILL')
    await gone
    rmSync(root, { recursive: true, force: true })
  })
  await once(child.stdout, 'data')
  const as = async (agent: string) => {
    process.env.BROWSER_RELAY_AGENT = agent
    const c = await client(join(dir, 'agent.sock'))
    t.after(() => c.close())
    return c
  }
  const log = () =>
    readFileSync(join(dir, 'operations.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
  return { dir, store: grantStore(base), as, log }
}

test('a read needs a live grant to act, is logged by site, and gives way to policy and people', async (t) => {
  // Answers with what it was asked, half a second later if told to.
  const s = await service(
    t,
    `import { text } from 'node:stream/consumers'
const r = JSON.parse(await text(process.stdin))
if (r.url.includes('slow')) await new Promise((d) => setTimeout(d, 700))
console.log(JSON.stringify({ result: { outcome: 'read', engine: 'fetch', url: r.url, content: Object.keys(r).join(), policy: 'not enforced' } }))`,
  )
  s.store.grant('watcher', ['observe'], { days: 1 })
  s.store.grant('worker', ['act', 'observe'], { days: 1 })
  const watcher = await s.as('watcher')
  const url = 'https://a.test/private-path?key=v'
  await assert.rejects(watcher.call({ op: 'read', url }), /only observe/)
  const worker = await s.as('worker')
  assert.ok((await worker.call({ op: 'status' })).operations.includes('read'))
  const { page, ...rest } = (await worker.call({ op: 'read', url, token: 'x' })) as any
  assert.deepEqual([page.url, page.content, rest], [url, 'url', {}])
  // It claimed nothing.
  assert.equal((await worker.call({ op: 'status' })).last, null)
  const read = { agent: 'worker', site: 'https://a.test' }
  assert.deepEqual(
    s.log().map((l) => [l.state, l.ticket, l.read]),
    [
      ['admitted', null, read],
      ['done', null, { ...read, from: 'https://a.test', engine: 'fetch', outcome: 'read' }],
    ],
  )
  assert.doesNotMatch(readFileSync(join(s.dir, 'operations.jsonl'), 'utf8'), /private-path|key=v/)

  // A login the URL is refused for never reaches the log, even in part.
  await worker.call({ op: 'read', url: 'https://bob:hunter/2@a.test/' })
  assert.doesNotMatch(readFileSync(join(s.dir, 'operations.jsonl'), 'utf8'), /bob|hunter/)

  // Four at once at most.
  const slow = 'https://slow.test/'
  const many = await Promise.allSettled(Array.from({ length: 5 }, () => worker.call({ op: 'read', url: slow })))
  assert.deepEqual(many.map((r) => r.status).sort(), [...Array(4).fill('fulfilled'), 'rejected'])

  // Switched on while one is under way: that one is not given either.
  const policy = join(s.dir, 'action-policy.json')
  const under = assert.rejects(worker.call({ op: 'read', url: slow }), /action policy is on/)
  await sleep(200)
  writeFileSync(policy, '{"enforced":true,"level":"default"}')
  await under
  await assert.rejects(worker.call({ op: 'read', url }), /action policy is on/)
  rmSync(policy)

  const viewer = await client(join(s.dir, 'viewer.sock'))
  t.after(() => viewer.close())
  await assert.rejects(viewer.call({ op: 'read', url }), /Only an agent/)
  const { epoch } = await viewer.call({ op: 'status' })
  // Nothing answers `take`; its effect is in the status.
  viewer.call({ op: 'take', epoch }).catch(() => {})
  while ((await worker.call({ op: 'status' })).mode !== 'human') await sleep(20)
  await assert.rejects(worker.call({ op: 'read', url }), /access paused/)
})

test('reads are off until a person turns them on, and off stops all that have not started', async (t) => {
  const s = await service(
    t,
    `await new Promise((d) => setTimeout(d, 500)); console.log('{"result":{"url":"https://a.test/","content":"page"}}')`,
  )
  const setting = join(s.dir, 'reader.json')
  s.store.grant('worker', ['act', 'observe'], { days: 1 })
  const worker = await s.as('worker')
  const read = () => worker.call({ op: 'read', url: 'https://a.test/' })
  const is = async () => (await worker.call({ op: 'status' })).reader
  assert.equal(await is(), 'fetch')
  const started = read()
  await sleep(150)
  rmSync(setting)
  assert.equal(await is(), 'off')
  await assert.rejects(read(), /A person can turn it on.*browser-relay reader on.*open_url works/)
  assert.equal(((await started) as any).page.content, 'page')
  for (const damaged of [
    '{',
    '[]',
    'null',
    '{"on":"yes"}',
    '{"endpoint":"x"}',
    '{"on":true,"endpoint":"ws://127.0.0.1/"}',
    '{"on":true,"endpoint":5}',
    '{"on":true,"endpoint":null}',
    JSON.stringify({ on: true, endpoint: ENDPOINT + '&x' }),
    JSON.stringify({ on: true, endpoint: ENDPOINT.replace('aaa', 'AAA') }),
  ]) {
    writeFileSync(setting, damaged)
    assert.equal(await is(), 'off', damaged)
    // The service and its helper give the same reason.
    let why = ''
    await assert.rejects(read(), (e: Error) => ((why = e.message), /damaged/.test(why)))
    assert.throws(() => checkRoute(s.dir, {}), { message: why })
  }
  writeFileSync(setting, '{"on":false,"saved":true}')
  await assert.rejects(read(), /is off in this session/)
  writeFileSync(setting, JSON.stringify({ on: true, endpoint: ENDPOINT }))
  assert.equal(await is(), 'kitesurf')
  await read()
  // Nothing refused at the switch was started or logged as a read.
  assert.equal(s.log().filter((l) => l.state === 'admitted').length, 2)

  // The command takes a person at a terminal, which an agent is not.
  const cli = spawn(process.execPath, [fileURLToPath(new URL('cli.js', import.meta.url)), 'reader', 'on', '--session', 'work'], {
    env: { ...process.env, HOME: join(s.dir, '..', '..') },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let said = ''
  cli.stderr.on('data', (d) => (said += d))
  const [code] = await once(cli, 'close')
  assert.notEqual(code, 0)
  assert.match(said, /Only a person/)
})

test('a grant revoked during a read withholds the page', async (t) => {
  const s = await service(
    t,
    `await new Promise((d) => setTimeout(d, 700)); console.log('{"result":{"url":"https://a.test/","content":"SECRET"}}')`,
  )
  s.store.grant('worker', ['act', 'observe'], { days: 1 })
  const worker = await s.as('worker')
  const read = assert.rejects(worker.call({ op: 'read', url: 'https://a.test/' }), /Not granted|Disconnected/)
  await sleep(200)
  s.store.revoke('worker')
  await read
})

test('the real helper refuses private addresses, and sessions that go out elsewhere', async (t) => {
  const s = await service(t)
  s.store.grant('worker', ['act', 'observe'], { days: 1 })
  const worker = await s.as('worker')
  const url = 'http://127.0.0.1:1/'
  await assert.rejects(worker.call({ op: 'read', url }), /not on the public internet/)
  assert.equal(s.log().at(-1).state, 'refused')
  writeFileSync(join(s.dir, 'proxy.json'), '{"server":"http://10.0.0.1:80"}')
  await assert.rejects(worker.call({ op: 'read', url }), /through a proxy/)
  // A setting that cannot be read may be one: still nothing is read.
  writeFileSync(join(s.dir, 'proxy.json'), '{')
  await assert.rejects(worker.call({ op: 'read', url }), /could not be read/)
  rmSync(join(s.dir, 'proxy.json'))
  writeFileSync(join(s.dir, 'backend.json'), '{"backend":"cdp"}')
  await assert.rejects(worker.call({ op: 'read', url }), /browser elsewhere/)
  assert.ok(!existsSync(join(s.dir, 'last.json')))
})

// Run by scripts/live/kitesurf.sh, which gives the engine no network but its own loopback.
const LIVE = process.env.BROWSER_RELAY_TEST_KITESURF
test('the real Kitesurf reads the pages a plain fetch cannot', { skip: !LIVE }, async (t) => {
  const s = await site(t, (req, res) => {
    const send = (type: string, body: string) => res.writeHead(200, { 'content-type': type }).end(body)
    if (req.url === '/app.js')
      return send('text/javascript', `fetch('/data.json').then(r=>r.json()).then(d=>setTimeout(()=>{document.title='Ready';document.getElementById('app').innerHTML='<h1>'+d.text+'</h1><p>'+d.text.repeat(9)},300))`)
    if (req.url === '/data.json') return send('application/json', '{"text":"Rendered by the page. "}')
    if (req.url === '/moves') return send('text/html', '<script>location.href="/app"</script>')
    if (req.url === '/empty') return send('text/html', '<script>1</script>')
    if (req.url === '/busy') return send('text/html', `<p id=p></p><script>p.textContent='${TEXT}';setInterval(()=>fetch('/data.json'),50)</script>`)
    if (req.url === '/outer') return send('text/html', `<p id=p>waiting</p><script>fetch('http://inner.test:${s.port}/inner',{mode:'no-cors'}).then(()=>p.textContent='REACHED')</script>`)
    if (req.url === '/inner') return send('text/plain', 'inner')
    send('text/html', SHELL)
  })
  const o = { ...s.options, engine: async () => ({ endpoint: LIVE!, token: 'none' }) }
  for (const path of ['/app', '/moves']) {
    const page = await readPage({ url: s.url(path), screenshot: path === '/app' }, o)
    assert.deepEqual([page.outcome, page.engine, page.title, page.url], ['read', 'kitesurf', 'Ready', s.url('/app')])
    assert.match(page.content, /^Rendered by the page\.\n/)
    if (path === '/app') assert.equal(Buffer.from(page.image!, 'base64').subarray(0, 2).toString('hex'), 'ffd8')
  }
  assert.equal((await readPage({ url: s.url('/empty') }, o)).outcome, 'needs_chrome')
  const start = Date.now()
  const busy = await readPage({ url: s.url('/busy') }, o)
  assert.equal(busy.outcome, 'read')
  t.diagnostic(`a page that never falls silent took ${Date.now() - start} ms`)
  // Why no local engine is accepted: its own check knows names, not addresses.
  await readPage({ url: s.url('/outer') }, o)
  assert.ok(s.hits.includes('/inner'), 'a public name for loopback was not reached')
})
