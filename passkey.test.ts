// Agent passkeys end to end: a site that checks every answer as real ones do,
// Relay's own browser and service, an agent, and a person in the viewer. The
// site's page is the adversary: it runs whatever a test gives it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { verifyAuthenticationResponse, verifyRegistrationResponse, type WebAuthnCredential } from '@simplewebauthn/server'
import { socket } from './client.js'
import { googleChrome, passkeyReport, proxy, setPasskeys, unfit } from './passkeys.js'
import { chrome, launchViewer, visible } from './probes.js'
import { serve } from './relay.js'
import { connect } from './sdk.js'
import { grantTestAgent, TEST_AGENT } from './testing.js'
import { viewer } from './view.js'

const PAGE = `<!doctype html><title>Synthetic site</title><button onclick="window.open('/')">New tab</button><script>
const bytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))
var abort
async function get(challenge, more = {}) {
  abort = new AbortController()
  if (more.allowCredentials) more.allowCredentials = more.allowCredentials.map((id) => ({ type: 'public-key', id: bytes(id) }))
  const publicKey = { challenge: bytes(challenge), rpId: 'localhost', userVerification: 'preferred', timeout: 60000, ...more }
  try { return { ok: (await navigator.credentials.get({ publicKey, signal: abort.signal })).toJSON() } }
  catch (e) { return { error: e.name } }
}
async function create(challenge, name, more = {}) {
  const publicKey = { challenge: bytes(challenge), rp: { id: 'localhost', name: 'Site' },
    user: { id: new TextEncoder().encode(name), name, displayName: name },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
    authenticatorSelection: { residentKey: 'required', userVerification: 'preferred' }, ...more }
  try { return { ok: (await navigator.credentials.create({ publicKey })).toJSON() } }
  catch (e) { return { error: e.name } }
}
function frame(src) {
  const f = document.createElement('iframe')
  f.allow = 'publickey-credentials-get *; publickey-credentials-create *'
  f.src = src
  return new Promise((done) => { f.onload = () => done(f); document.body.append(f) })
}
if (parent !== window) addEventListener('message', async (e) => parent.postMessage(await get(e.data), '*'))
else setInterval(async () => {
  const plan = await (await fetch('/plan?tab=TAB')).json()
  if (plan) fetch('/done?' + plan.id, { method: 'POST', body: JSON.stringify(await eval(plan.js) ?? null) })
}, 50)
</script>`

type Result = { ok?: any; error?: string }
const challenge = () => randomBytes(32).toString('base64url')
const localhost = (server: ReturnType<typeof createServer>) =>
  'http://localhost:' + (server.address() as AddressInfo).port

/** A site whose open tabs, counted from 0, each run what `run` gives them. */
async function site() {
  let tabs = 0
  let id = 0
  const plans: { tab: number; id: number; js: string }[] = []
  const done = new Map<number, (result: any) => void>()
  const server = createServer(async (req, res) => {
    const [path, query] = req.url!.split('?')
    if (path === '/plan') {
      const i = plans.findIndex((p) => 'tab=' + p.tab === query)
      return res.end(JSON.stringify(i < 0 ? null : plans.splice(i, 1)[0]))
    }
    if (path === '/done') {
      let body = ''
      for await (const chunk of req) body += chunk
      done.get(+query)?.(JSON.parse(body))
      return res.end()
    }
    if (path !== '/') return res.writeHead(404).end()
    res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE.replace('TAB', String(tabs++)))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    server,
    origin: localhost(server),
    tabs: () => tabs,
    run<T = Result>(js: string, tab = tabs - 1) {
      const plan = { tab, id: ++id, js }
      plans.push(plan)
      return new Promise<T>((resolve) => done.set(plan.id, resolve))
    },
  }
}

test('an agent signs in with its own passkey, once for each yes', { skip: !chrome, timeout: 58000 }, async (t) => {
  const home = mkdtempSync('/tmp/br-passkey-'),
    base = join(home, '.browser-relay'),
    dir = join(base, 'work')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(home, 'browser-relay-passwords'), randomBytes(32).toString('hex'))
  const old = { HOME: process.env.HOME, CREDENTIALS_DIRECTORY: process.env.CREDENTIALS_DIRECTORY }
  process.env.CREDENTIALS_DIRECTORY = home
  grantTestAgent(base)
  const shop = await site()
  const other = await site()
  const cleanups: (() => unknown)[] = []
  t.after(async () => {
    for (const clean of cleanups.reverse()) await clean()
    for (const { server } of [shop, other]) {
      server.close()
      server.closeAllConnections()
    }
    for (const [key, value] of Object.entries(old))
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    rmSync(home, { recursive: true, force: true })
  })

  // Off until a person says otherwise, at a terminal.
  const says: string[] = []
  const at = { say: (line: string) => says.push(line), status: async () => undefined }
  await assert.rejects(setPasskeys(dir, 'work', { op: 'on' }, at), /Only a person/)
  assert.match(passkeyReport(dir, 'work')[0], /are off$/)
  assert.equal(await setPasskeys(dir, 'work', { op: 'on' }, { ...at, ask: async () => 'n' }), false)
  assert.match(passkeyReport(dir, 'work')[0], /are off$/)
  assert.equal(await setPasskeys(dir, 'work', { op: 'on' }, { ...at, ask: async () => 'y' }), true)

  let a!: Awaited<ReturnType<typeof connect>>
  let ws!: ReturnType<typeof socket>
  let stop!: () => Promise<unknown>
  const said: any[] = []
  const start = async () => {
    stop = await serve(dir, { executablePath: chrome })
    process.env.HOME = home
    a = await connect('work')
    said.length = 0
    ws = socket(join(dir, 'viewer.sock'))
    ws.on('message', (data, binary) => binary || said.push(JSON.parse(data.toString())))
    await until(() => now())
  }
  const end = async () => {
    a.close()
    ws.terminate()
    await stop()
  }
  const until = async (ok: () => unknown) => {
    for (let i = 0; i < 400; i++) {
      if (await ok()) return
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.fail('timed out: ' + ok)
  }
  const now = () => said.findLast((m) => m.mode)
  let n = 0
  const send = async (op: string, more = {}) => {
    const id = ++n
    ws.send(JSON.stringify({ id, op, epoch: now().epoch, ...more }))
    await until(() => said.some((m) => m.id === id))
    return said.find((m) => m.id === id)
  }
  const asked = async () => {
    await until(() => now().asks)
    return now().asks
  }
  const answer = async (approve: boolean, step = now().asks.step) => send('answer', { step, approve })
  const mode = async (op: 'take' | 'release', to: string) => {
    ws.send(JSON.stringify({ op, epoch: now().epoch }))
    await until(() => now().mode === to)
  }
  const refused = async (why: RegExp) => {
    const { passkey } = await a.status()
    assert.match((passkey as { refused: string }).refused, why)
  }
  await start()
  cleanups.push(end)
  const open = async () => {
    const before = shop.tabs()
    await a.act(await a.inspect(), 'goto', { url: shop.origin + '/' })
    await until(() => shop.tabs() > before)
  }
  await open()

  // An agent cannot add a passkey.
  assert.deepEqual(await shop.run(`create("${challenge()}", "agent")`), { error: 'NotAllowedError' })
  await refused(/only a person in control/)

  // A person does, once for each account.
  await mode('take', 'human')
  const keys: WebAuthnCredential[] = []
  for (const name of ['agent', 'second']) {
    const c = challenge()
    const adding = shop.run(`create("${c}", "${name}")`)
    const asks = await asked()
    assert.deepEqual([asks.class, asks.site, asks.account], ['passkey_new', shop.origin, name])
    await answer(true)
    const { registrationInfo, verified } = await verifyRegistrationResponse({
      response: (await adding).ok,
      expectedChallenge: c,
      expectedOrigin: shop.origin,
      expectedRPID: 'localhost',
      requireUserVerification: false,
    })
    assert.equal(verified, true)
    keys.push(registrationInfo!.credential)
    await until(() => !now().asks)
  }
  const [key, second] = keys
  // A site that knows it already is told so, and no other is made.
  const again = `create("${challenge()}", "agent", { excludeCredentials: [{ type: 'public-key', id: bytes("${key.id}") }] })`
  assert.deepEqual(await shop.run(again), { error: 'InvalidStateError' })
  await mode('release', 'agent')
  await a.inspect()
  assert.equal(passkeyReport(dir, 'work').length, 3)

  const counters = new Map<string, number>()
  const verify = async (response: any, c: string, by = key) => {
    const { verified, authenticationInfo } = await verifyAuthenticationResponse({
      response,
      expectedChallenge: c,
      expectedOrigin: shop.origin,
      expectedRPID: 'localhost',
      requireUserVerification: false,
      credential: { ...by, counter: counters.get(by.id) ?? 0 },
    })
    assert.equal(verified, true)
    counters.set(by.id, authenticationInfo.newCounter)
    return authenticationInfo
  }
  const get = (c: string, by = key, more = '') => `get("${c}", { allowCredentials: ["${by.id}"] ${more} })`

  // Signed in through the viewer a person uses.
  const ui = await viewer(join(dir, 'viewer.sock'))
  cleanups.push(ui.close)
  const browser = await launchViewer()
  cleanups.push(browser.close)
  const person = await browser.newPage()
  await person.goto('file://' + ui.file)
  await visible(person, 'Agent has control')
  let c = challenge()
  let signing = shop.run(get(c))
  await visible(person, `${TEST_AGENT} wants to sign in with its passkey on ${shop.origin} as “agent”`)
  if (process.env.PASSKEY_SHOT) await person.screenshot({ path: process.env.PASSKEY_SHOT })
  assert.deepEqual((await a.status()).passkey, { waiting: shop.origin })
  await person.waitForSelector('#allow:enabled', { visible: true })
  await person.click('#allow')
  const info = await verify((await signing).ok, c)
  // The site is not told that Relay knows who approved it.
  assert.deepEqual([info.newCounter, info.userVerified], [1, false])
  await until(async () => !(await a.status()).passkey)

  // The site chose neither account, or needs the person verified.
  assert.deepEqual(await shop.run(`get("${challenge()}")`), { error: 'NotAllowedError' })
  await refused(/several passkeys/)
  assert.deepEqual(await shop.run(get(challenge(), key, ', userVerification: "required"')), { error: 'NotAllowedError' })
  await refused(/needs latch/)
  // It names the other one.
  c = challenge()
  signing = shop.run(get(c, second))
  assert.equal((await asked()).account, 'second')
  await answer(true)
  await verify((await signing).ok, c, second)

  // A person says no. The page gives up: a yes is then too late.
  signing = shop.run(get(challenge()))
  await asked()
  await answer(false)
  assert.deepEqual(await signing, { error: 'NotAllowedError' })
  await until(() => !now().asks)
  signing = shop.run(get(challenge()))
  let { step } = await asked()
  await shop.run('abort.abort()')
  assert.deepEqual(await signing, { error: 'AbortError' })
  await until(() => !now().asks)
  assert.match((await answer(true, step)).error, /no longer open/)

  // Another site in a frame of this page, which the page lets use passkeys.
  await shop.run(`frame("${other.origin}/").then(() => 0)`)
  const framed = await shop.run(`new Promise((done) => {
    addEventListener('message', (e) => done(e.data), { once: true })
    frames[0].postMessage("${challenge()}", '*')
  })`)
  assert.deepEqual(framed, { error: 'NotAllowedError' })
  await refused(/on its own site/)
  // The page cannot say it is another site, or reach the extension.
  const claim = `, extensions: { remoteDesktopClientOverride: { origin: "${other.origin}", sameOriginWithAncestors: true } }`
  signing = shop.run(get(challenge(), key, claim))
  assert.equal((await asked()).site, shop.origin)
  await answer(false)
  await signing
  await until(() => !now().asks)
  assert.deepEqual(await shop.run('[typeof relay, typeof chrome?.runtime?.sendMessage]'), ['undefined', 'undefined'])

  // Taken over while a person was asked.
  signing = shop.run(get(challenge()))
  await asked()
  await mode('take', 'human')
  assert.deepEqual(await signing, { error: 'NotAllowedError' })
  // Signed in by hand, they use a passkey of their own, not the agent's.
  assert.deepEqual(await shop.run(get(challenge())), { error: 'NotAllowedError' })
  await mode('release', 'agent')

  // Tabs race with the challenge a person approves.
  const state = await a.inspect()
  const ref = /(@e\d+) \w+ "New tab"/.exec(state.tree!)?.[1]
  assert.ok(ref, state.tree)
  const tab = shop.tabs() - 1
  // The click opens a tab, so the agent is told that the page changed.
  await a.act(state, 'click', { selector: ref }).catch((e: Error) => assert.match(e.message, /page changed/))
  await until(() => shop.tabs() === tab + 2)
  await a.inspect()
  c = challenge()
  signing = shop.run(get(c), tab)
  ;({ step } = await asked())
  const race = [0, 1, 2].map(() => shop.run(get(c), tab + 1))
  assert.deepEqual((await Promise.all(race)).map((r) => r.ok), [undefined, undefined, undefined])
  assert.equal(now().asks.step, step, 'the first still waits')
  await answer(true)
  await verify((await signing).ok, c)
  assert.match((await answer(true, step)).error, /no longer open/)
  // The same challenge again is another question.
  signing = shop.run(get(c), tab + 1)
  assert.notEqual((await asked()).step, step)
  await answer(false)
  assert.deepEqual(await signing, { error: 'NotAllowedError' })
  await until(() => !now().asks)

  // The extension's process dies while a person is asked. Whatever the page
  // hears of that request, the next one works.
  if (process.platform === 'linux') {
    signing = shop.run(get(challenge()), tab)
    await asked()
    const [pid] = extensionProcess(dir)
    assert.ok(pid, 'the extension has a process')
    process.kill(pid)
    await until(() => extensionProcess(dir)[0] !== pid)
    await answer(true).catch(() => {})
    await until(() => !now().asks)
    await shop.run('abort.abort()', tab)
    await signing
    c = challenge()
    let signed: Result = {}
    for (let i = 0; i < 20 && !signed.ok; i++) {
      signing = shop.run(get(c), tab)
      const asks = await Promise.race([asked(), signing.then(() => undefined)])
      if (asks) await answer(true)
      signed = await signing
    }
    await verify(signed.ok, c)
  }

  // Relay stops while a person is asked, and starts again.
  shop.run(get(challenge()), tab)
  ;({ step } = await asked())
  const { passkeys } = JSON.parse(readFileSync(join(dir, 'passkeys.json'), 'utf8'))
  await end()
  await start()
  assert.equal(now().asks ?? null, null)
  assert.match((await answer(true, step)).error, /no longer open/)
  await open()
  c = challenge()
  signing = shop.run(get(c))
  await asked()
  await answer(true)
  assert.equal((await verify((await signing).ok, c)).newCounter, passkeys[0].counter + 1)

  // Off again: nothing more is signed, even before the browser restarts.
  await setPasskeys(dir, 'work', { op: 'off' }, { ...at, ask: async () => 'y' })
  assert.deepEqual(await shop.run(get(challenge())), { error: 'NotAllowedError' })
  await refused(/are off/)
  const [, first] = passkeyReport(dir, 'work')
  assert.match(first, /^pk-\w+ {2}localhost {2}"agent" {2}added \d{4}-\d\d-\d\d, used \d+ times$/)
  await setPasskeys(dir, 'work', { op: 'remove', credential: first.split(' ')[0] }, { ...at, ask: async () => 'y' })
  assert.equal(passkeyReport(dir, 'work').length, 2)
  assert.deepEqual(says.slice(-1), ['Saved.'], 'its key went too')
})

test('only a browser that takes the extension can have agent passkeys', () => {
  for (const path of [
    '/opt/google/chrome/chrome',
    '/usr/bin/google-chrome-stable',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ]) assert.equal(googleChrome(path), true, path)
  const others = [
    '/x/bin/chromium',
    '/x/google-chrome-for-testing/chrome-linux64/chrome',
    '/x/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
  ]
  for (const path of others) assert.equal(googleChrome(path), false, path)
  const dir = mkdtempSync('/tmp/br-passkey-')
  try {
    const google = '/opt/google/chrome/chrome'
    assert.equal(unfit(dir, 'work', 'darwin', others[0]), undefined)
    assert.match(unfit(dir, 'work', 'linux', google)!, /Chrome for Testing/)
    // What the session runs counts, not what this terminal would start.
    writeFileSync(join(dir, 'browser'), others[0] + '\n')
    assert.equal(unfit(dir, 'work', 'linux', google), undefined)
    writeFileSync(join(dir, 'browser'), google + '\n')
    assert.match(unfit(dir, 'work', 'linux', others[0])!, /Chrome for Testing/)
    writeFileSync(join(dir, 'engine'), 'shell\n')
    assert.equal(unfit(dir, 'work', 'linux', others[0]), undefined)
    assert.match(unfit(dir, 'work', 'darwin', others[0])!, /headless shell/)
    writeFileSync(join(dir, 'backend.json'), JSON.stringify({ backend: 'cdp' }))
    assert.match(unfit(dir, 'work', 'linux', others[0])!, /a browser elsewhere/)
    rmSync(join(dir, 'backend.json'))
    writeFileSync(join(dir, 'engine'), 'chrome\n')
    assert.match(unfit(dir, 'work', 'linux', others[0])!, /without --passkeys/)
  } finally {
    rmSync(dir, { recursive: true })
  }
})

test('the driver waits for the extension to have started', async () => {
  let asked = 0
  const ran: string[] = []
  const events = new EventEmitter()
  const session = () => async (method: string, params: { expression?: string }) => {
    if (method !== 'Runtime.evaluate') return {}
    const looks = params.expression!.startsWith('typeof')
    if (!looks) ran.push(params.expression!)
    return { result: { value: looks ? ++asked > 3 : undefined } }
  }
  const fake = { attach: async () => 's', session, events } as unknown as Parameters<typeof proxy>[0]
  const { ready } = proxy(fake, () => {})
  const url = 'chrome-extension://jphinbbcmjbjlbbmpfiekapinohcmnfi/background.js'
  events.emit('Target.targetCreated', { targetInfo: { type: 'service_worker', url, targetId: 't' } })
  await ready
  assert.equal(asked, 4)
  assert.equal(ran.length, 1)
})

/** The processes of the extension in this session's own browser. */
function extensionProcess(dir: string) {
  const all = readdirSync('/proc')
    .filter((p) => /^\d+$/.test(p))
    .flatMap((pid) => {
      try {
        const args = readFileSync(`/proc/${pid}/cmdline`, 'latin1')
        const stat = readFileSync(`/proc/${pid}/stat`, 'latin1')
        return [{ pid: +pid, args, parent: +stat.slice(stat.lastIndexOf(')') + 4).split(' ')[0] }]
      } catch {
        return []
      }
    })
  const ours = new Set(all.filter((p) => p.args.includes('--user-data-dir=' + dir)).map((p) => p.pid))
  for (let size = -1; size !== ours.size; ) {
    size = ours.size
    for (const p of all) if (ours.has(p.parent)) ours.add(p.pid)
  }
  return all.filter((p) => ours.has(p.pid) && p.args.includes('--extension-process')).map((p) => p.pid)
}
