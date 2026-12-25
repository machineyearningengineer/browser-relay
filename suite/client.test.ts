// The real core with a provider on the other end of a Unix socket, as latch
// is: sessions set to latch take leases and revokes from it alone, and
// a session without that setting is as it was. The browser driver is a
// stand-in, so nothing here opens a browser.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash, sign } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { WebSocket } from 'ws'
import type { Envelope } from '../seam/v1/ts/types.js'
import { LatchProvider } from './latch.ts'
import { ReferenceProvider } from './reference.ts'
import { b64, envelope, newKeys, seam, unb64, type Keys } from './wire.ts'
import { emptyWorld } from './world.ts'

const CORE = join(import.meta.dirname, '../target/debug/browser-relay-core')
// Reads one page on https://shop.example, and says a click's class is its
// selector. It keeps to the driver protocol: it asks, waits, and asks again.
const DRIVER = `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const say = (o) => console.log(JSON.stringify(o))
const site = 'https://shop.example'
let ask
createInterface({ input: process.stdin }).on('close', () => process.exit()).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.action?.op === 'inspect') say(m.judged ? { read: [{ site, needed: true }] } : { result: { page: 'tree' } })
  else if (m.action) say((ask = { dispatch: m.operation, tab: 't', policy: { class: m.action.selector, site } }))
  else if (m.read !== undefined) say(m.read ? { result: { page: 'tree' } } : { error: true, refused: m.why })
  else if (m.again) say(ask)
  else if (m.dispatch && !m.wait) say(m.ok ? { result: { clicked: true } } : { error: true, refused: m.why })
})
say({ protocol: 1, dispatch: true, guard: true, operations: ['inspect', 'click'] })`

async function until<T>(what: string, check: () => Promise<T | undefined | false>): Promise<T> {
  for (let i = 0; i < 200; i++) {
    const got = await check()
    if (got) return got
    await sleep(50)
  }
  throw Error('never: ' + what)
}

/** An account of its own, never the real one, and what its cores said. */
function account(t: TestContext) {
  const home = mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'br-client-'))
  const base = join(home, '.browser-relay')
  mkdirSync(base)
  const driver = join(home, 'driver')
  writeFileSync(driver, DRIVER, { mode: 0o700 })
  const stops: (() => Promise<unknown> | void)[] = []
  t.after(async () => {
    // One that fails must not leave the rest running.
    const failed: unknown[] = []
    for (const stop of stops.reverse()) await Promise.resolve().then(stop).catch((error) => failed.push(error))
    rmSync(home, { recursive: true, force: true })
    if (failed.length) throw failed[0]
  })
  const said = { log: '', argv: '' }
  return {
    home,
    base,
    said,
    stops,
    latch(name: string, request: object) {
      mkdirSync(join(base, name), { recursive: true })
      const r = spawnSync(CORE, ['--latch', join(base, name)], { input: JSON.stringify(request), encoding: 'utf8' })
      return JSON.parse(r.stdout)
    },
    async start(name: string) {
      const dir = join(base, name)
      mkdirSync(dir, { recursive: true })
      const child = spawn(CORE, [dir, driver, '', ''], { stdio: ['pipe', 'pipe', 'pipe'] })
      const exited = once(child, 'exit')
      child.stderr.on('data', (d) => (said.log += d))
      const up = await Promise.race([once(child.stdout, 'data').then(() => true), exited.then(() => false)])
      if (!up) return
      said.argv += spawnSync('ps', ['-ww', '-o', 'args=', '-p', String(child.pid)], { encoding: 'utf8' }).stdout
      const stop = async () => {
        child.stdin.end()
        await exited
      }
      stops.push(stop)
      return { dir, stop }
    },
  }
}

/** Frames in order, and whether the host closed. */
async function open(path: string, headers = {}) {
  const ws = new WebSocket('ws+unix:' + path + ':/', { headers })
  const frames: any[] = []
  let response: Record<string, unknown> = {}
  ws.on('error', () => {})
  ws.on('message', (m) => frames.push(JSON.parse(String(m))))
  ws.on('upgrade', (r) => (response = r.headers))
  await Promise.race([once(ws, 'open'), once(ws, 'close')])
  return {
    ws,
    response,
    next: () => until('a frame', async () => frames.shift()),
    closed: () => until('closed', async () => ws.readyState === WebSocket.CLOSED),
  }
}

async function status(dir: string) {
  const c = await open(join(dir, 'approval.sock'))
  c.ws.send('{"op":"status","id":1}')
  for (;;) {
    const got = await c.next()
    if (!got.result) continue
    c.ws.close()
    return got.result
  }
}

const session = newKeys()
function lease(keys: Keys, fields: object = {}) {
  const now = Date.now()
  return envelope(keys, 'session_lease', {
    type: 'session_lease',
    lease_id: 'l-1',
    agent: 'claude-code',
    identities: ['work'],
    scopes: ['act', 'observe'],
    session_key: b64(session.public),
    parent_lease_id: 'grant-1',
    issued_at_ms: now - 1000,
    expires_at_ms: now + 600_000,
    ...fields,
  })
}

/** An agent's connection, up to the host's answer to its lease. */
async function agent(dir: string, held: Envelope) {
  const c = await open(join(dir, 'agent.sock'), { 'x-browser-relay-agent': 'claude-code' })
  const hello = await c.next()
  const capabilities = ['seam.core']
  const proof = sign(
    null,
    seam.transcriptBytes({
      generation: seam.GENERATION,
      nonce: unb64(hello.nonce),
      leaseSha256: createHash('sha256').update(unb64(held.payload)).digest(),
      binding: 'unix',
      bindingValue: Buffer.alloc(0),
      scope: 'act',
      helloCapabilities: hello.capabilities,
      authCapabilities: capabilities,
    }),
    session.private,
  )
  const tool = { name: 'browser-relay', version: '0' }
  c.ws.send(JSON.stringify({ type: 'auth', generation: seam.GENERATION, tool, capabilities, scope: 'act', lease: held, proof: b64(proof) }))
  const answer = await c.next()
  let id = 100
  /** One operation, by its reply: `result`, or `error`. */
  const call = async (op: object) => {
    c.ws.send(JSON.stringify({ ...op, id: ++id }))
    for (;;) {
      const got = await c.next()
      if (got.id === id) return got
    }
  }
  return { ...c, answer, call }
}

/** `provider` behind a Unix socket, where latch would listen. */
async function listen(path: string, provider: ReferenceProvider): Promise<Server> {
  const server = createServer(async (socket) => {
    const channel = await provider.connect()
    socket.on('error', () => channel.destroy()).on('close', () => channel.destroy())
    channel.on('error', () => socket.destroy()).on('close', () => socket.destroy())
    socket.pipe(channel).pipe(socket)
  })
  server.listen(path)
  await once(server, 'listening')
  return server
}

test('a session set to latch takes its leases and revokes from it alone', { timeout: 60_000 }, async (t) => {
  const a = account(t)
  const provider = new ReferenceProvider()
  const keys = (provider as unknown as { keys: Keys }).keys
  const path = join(a.home, 'provider.sock')
  const { host_key } = a.latch('work', { op: 'on', key: b64(provider.key), socket: path })
  await provider.start(emptyWorld(), unb64(host_key))
  let server = await listen(path, provider)
  const close = async () => {
    await provider.stop()
    if (server.listening) await new Promise((done) => server.close(done))
  }
  a.stops.push(close)
  const { dir } = (await a.start('work'))!

  // It proves both keys and catches up, and waits for a heartbeat.
  const beating = () =>
    until('admitted', async () => {
      await provider.heartbeat()
      return !(await status(dir)).blocked
    })
  assert.match((await status(dir)).blocked, /latch, which cannot be reached now/)
  await beating()
  assert.equal((await status(dir)).provider, 'latch')

  const held = lease(keys)
  const one = await agent(dir, held)
  assert.equal(one.response['x-browser-relay-provider'], 'latch')
  assert.equal(one.response['x-browser-relay-identity'], 'work')
  assert.equal(one.answer.type, 'welcome', JSON.stringify(one.answer))
  assert.equal(one.answer.agent, 'claude-code')
  // One the built-in provider would sign means nothing here, and it signs none.
  assert.equal((await agent(dir, lease(newKeys()))).answer.tag, 'auth.unknown_key')
  assert.equal((await agent(dir, lease(keys, { identities: ['other'] }))).answer.tag, 'auth.scope')
  const other = await agent(dir, lease(keys, { lease_id: 'l-2', agent: 'codex', parent_lease_id: 'grant-2' }))
  assert.equal(other.answer.type, 'welcome')

  // The action policy is off, so nothing needs latch's decision.
  const read = await one.call({ op: 'inspect', epoch: (await status(dir)).epoch })
  assert.equal(read.result?.page, 'tree', JSON.stringify(read))

  // A revoke ends the connections it covers at once, and only those.
  await provider.revoke({ type: 'agent', agent: 'claude-code' })
  await one.closed()
  assert.equal(other.ws.readyState, WebSocket.OPEN)
  assert.equal((await agent(dir, held)).answer.tag, 'auth.expired')

  // Gone, nothing is allowed; back, with the revokes it had, it goes on.
  await close()
  await until('blocked', async () => (await status(dir)).blocked)
  server = await listen(path, provider)
  await beating()
  assert.equal((await agent(dir, held)).answer.tag, 'auth.expired')

  // No key, lease or address is in what it logged, was started with or says.
  const secret = readFileSync(join(a.base, 'host.key'), 'utf8').trim()
  assert.ok(secret.length > 20)
  assert.equal(lstatSync(join(a.base, 'host.key')).mode & 0o777, 0o600)
  const seen = JSON.stringify([a.said, await status(dir), read, one.answer])
  for (const kept of [secret, held.payload, held.sig, path, b64(provider.key)]) assert.ok(!seen.includes(kept), kept)
  assert.match(a.said.log, /latch is connected/)
  assert.match(a.said.log, /cannot be reached now/)
})

test('latch decides what an agent does, and nothing is done without it', { timeout: 60_000 }, async (t) => {
  const a = account(t)
  const provider = new ReferenceProvider()
  const keys = (provider as unknown as { keys: Keys }).keys
  const path = join(a.home, 'provider.sock')
  const { host_key } = a.latch('work', { op: 'on', key: b64(provider.key), socket: path })
  const world = { ...emptyWorld(), leases: [{ lease_id: 'l-1', agent: 'claude-code', identities: ['work'] }] }
  await provider.start({ ...world, levels: { work: 'default' } }, unb64(host_key))
  writeFileSync(join(a.base, 'work', 'action-policy.json'), '{"enforced":true,"level":"default"}')
  const server = await listen(path, provider)
  a.stops.push(async () => {
    await provider.stop()
    if (server.listening) await new Promise((done) => server.close(done))
  })
  const { dir } = (await a.start('work'))!
  await until('admitted', async () => {
    await provider.heartbeat()
    return !(await status(dir)).blocked
  })
  const c = await agent(dir, lease(keys))
  assert.equal(c.answer.type, 'welcome', JSON.stringify(c.answer))
  const epoch = (await status(dir)).epoch
  const inspect = async () => {
    const got = await c.call({ op: 'inspect', epoch })
    assert.equal(got.result?.page, 'tree', JSON.stringify(got))
    return got.result.last.next
  }
  const click = async (selector: string) => c.call({ op: 'click', selector, epoch, ticket: await inspect() })
  const asked = () => until('asked', async () => (await status(dir)).asks)

  assert.equal((await click('read')).result?.clicked, true)
  assert.match((await click('pay')).error, /a person must do this step/)
  for (const yes of [false, true]) {
    const waits = click('submit')
    const q = await asked()
    assert.deepEqual([q.latch, q.class, q.agent], [true, 'submit', 'claude-code'])
    await provider.answer(q.step, yes)
    const got = await waits
    if (yes) assert.equal(got.result?.clicked, true, JSON.stringify(got))
    else assert.match(got.error, /a person said no/)
  }
  // latch goes while its question is open: refused at once, and an answer to
  // it later, or the reconnect, does nothing.
  const waits = click('navigate')
  const q = await asked()
  await provider.stop()
  assert.match((await waits).error, /latch, which cannot be reached now/)
  await provider.answer(q.step, true)
  await until('blocked', async () => (await status(dir)).blocked)
  assert.match((await c.call({ op: 'inspect', epoch })).error, /cannot be reached now/)
  await until('admitted', async () => {
    await provider.heartbeat()
    return !(await status(dir)).blocked
  })
  // latch has a receipt for each, the one that ended while it was away too.
  const { receipts } = provider as unknown as { receipts: Map<string, number> }
  await until('receipts', async () => receipts.size === 5)
  await until('acked', async () => readFileSync(join(dir, 'operations.jsonl'), 'utf8').trim().split('\n').filter((l) => JSON.parse(l).receipt?.acked).length === 5)
  assert.deepEqual([...receipts.values()], [1, 2, 3, 4, 5])
  const log = readFileSync(join(dir, 'operations.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(log.filter((l) => l.state === 'dispatching').length, 2)
  assert.deepEqual([log.at(-1).state, log.at(-1).receipt.reason], ['refused', 'provider_unreachable'])
})

// latch signs no lease for this test to hold, so it covers the connection
// alone, on latch's own timers.
const noLatch = !process.env.LATCH_PROVIDER && 'needs LATCH_PROVIDER, a build of latch'
test('a session set to latch keeps a connection to latch itself', { timeout: 60_000, skip: noLatch }, async (t) => {
  const a = account(t)
  const latch = new LatchProvider()
  t.after(() => latch.stop())
  // Its key is known once it runs, and the host's once the session is set.
  const key = await latch.launch()
  const path = join(a.home, 'provider.sock')
  const { host_key } = a.latch('work', { op: 'on', key: b64(key), socket: path })
  assert.equal(await latch.trust(emptyWorld(), unb64(host_key)), undefined)
  const { dir } = (await a.start('work'))!
  assert.match((await status(dir)).blocked, /latch, which cannot be reached now/)
  for (let i = 0; i < 2; i++) {
    await latch.listen(path)
    await until('admitted', async () => !(await status(dir)).blocked)
    await latch.hangup()
    await until('blocked', async () => (await status(dir)).blocked)
  }
})

// The latch a person runs, in a home of its own: it issues the lease, decides,
// and keeps the caller's tag and the receipt.
const { LATCH_BIN } = process.env
const noBinary = LATCH_BIN ? false : 'LATCH_BIN is not set'
test('latch itself leases, decides and records whose call it was', { timeout: 60_000, skip: noBinary }, async (t) => {
  const a = account(t)
  const root = join(a.home, 'latch')
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    LATCH_HOME: root,
    LATCH_MASTER_KEY_FILE: join(a.home, 'key'),
    LATCH_HTTP_PORT: '0',
  }
  delete env.LATCH_LEASE
  delete env.ACP_SESSION_TAG
  const latch = (...args: string[]) => {
    const r = spawnSync(LATCH_BIN!, args, { env, encoding: 'utf8', timeout: 30_000 })
    assert.equal(r.status, 0, `latch ${args.join(' ')}: ${r.stderr}`)
    return r.stdout.trim()
  }
  // `up` can give up on a daemon that then starts, so stopping it may take a while.
  const stopped = async () => spawnSync(LATCH_BIN!, ['up', '--stop'], { env, timeout: 30_000 }).status === 0
  a.stops.push(() => until('latch stopped', stopped))
  latch('up')
  const name = 'jobs-app-x'
  const { host_key } = a.latch(name, { op: 'on', key: latch('browser', 'key'), socket: join(root, 'provider.sock') })
  latch('browser', 'trust', host_key)
  latch('browser', 'grant', 'claude-code', '--identity', 'jobs-*', '--direct')
  writeFileSync(join(a.base, name, 'action-policy.json'), '{"enforced":true,"level":"default"}')
  const { dir } = (await a.start(name))!
  await until('admitted', async () => !(await status(dir)).blocked)

  // Relay's own lease client, as built. A prefix covers only a name asked for.
  const { leaseFromSocket } = await import(new URL('../dist/lease.js', import.meta.url).href)
  const key = { publicKey: b64(session.public), privateKey: session.private }
  const ask = (identities?: string[]) =>
    leaseFromSocket(join(root, 'lease.sock'), key, { agent: 'claude-code', scopes: ['act', 'observe'], identities }, '0')
  await assert.rejects(ask(), { reason: 'not_granted' })
  await assert.rejects(ask(['work']), { reason: 'not_granted' })
  const { lease: held } = await ask([name])
  assert.deepEqual(JSON.parse(String(unb64(held.payload))).identities, [name])

  const c = await agent(dir, held)
  assert.equal(c.answer.type, 'welcome', JSON.stringify(c.answer))
  const { epoch } = await status(dir)
  const calls = [['read', 'acp:session-41'], ['read', undefined], ['pay', 'acp:session-42']]
  for (const [selector, acpSession] of calls) {
    const page = await c.call({ op: 'inspect', epoch, acpSession })
    assert.equal(page.result?.page, 'tree', JSON.stringify(page))
    const got = await c.call({ op: 'click', selector, epoch, ticket: page.result.last.next, acpSession })
    if (selector === 'read') assert.equal(got.result?.clicked, true, JSON.stringify(got))
    else assert.match(got.error, /a person must do this step/)
  }
  const db = new DatabaseSync(join(root, 'state.db'), { readOnly: true })
  a.stops.push(() => db.close())
  const rows = (sql: string) => db.prepare(sql).all().map((row) => Object.values(row).join(' '))
  const receipts = () => rows("SELECT outcome, ifnull(acp_session, '-') FROM browser_receipts ORDER BY seq")
  await until('receipts', async () => receipts().length === 3)
  assert.deepEqual(receipts(), ['done acp:session-41', 'done -', 'refused acp:session-42'])
  // Each read and each click was decided, for whose call it was.
  const decided = rows("SELECT agent, identity, class, verdict, ifnull(acp_session, '-') FROM browser_decisions")
  const by = `claude-code ${name}`
  assert.deepEqual(decided.sort(), [
    `${by} pay gate acp:session-42`,
    `${by} read allow -`,
    `${by} read allow -`,
    `${by} read allow acp:session-41`,
    `${by} read allow acp:session-41`,
    `${by} read allow acp:session-42`,
  ])
})

test('without that setting nothing changes, and a damaged one never means that', { timeout: 60_000 }, async (t) => {
  const a = account(t)
  const { dir, stop } = (await a.start('work'))!
  const s = await status(dir)
  assert.ok(!('provider' in s) && !('blocked' in s))
  assert.equal(s.policy, 'recording')
  const c = await open(join(dir, 'agent.sock'), { 'x-browser-relay-agent': 'claude-code' })
  assert.equal(c.response['x-browser-relay-seam'], seam.GENERATION)
  assert.ok(!('x-browser-relay-provider' in c.response))
  assert.ok(!('x-browser-relay-identity' in c.response))
  assert.ok(!existsSync(join(a.base, 'host.key')))
  // Set under a running session: it stops, and says to restart.
  writeFileSync(join(dir, 'provider.json'), '{')
  assert.match((await status(dir)).blocked, /changed after it started/)
  await stop()
  assert.equal(await a.start('work'), undefined, 'it does not start')
  assert.match(a.said.log, /that setting cannot be read/)
  assert.deepEqual(a.latch('work', { op: 'off' }), {})
  assert.ok(await a.start('work'))
})
