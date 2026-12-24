// The real core with a provider on the other end of a Unix socket, as latch
// will be: sessions set to latch take leases and revokes from it alone, and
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
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { WebSocket } from 'ws'
import type { Envelope } from '../seam/v1/ts/types.js'
import { ReferenceProvider } from './reference.ts'
import { b64, envelope, newKeys, seam, unb64, type Keys } from './wire.ts'
import { emptyWorld } from './world.ts'

const CORE = join(import.meta.dirname, '../target/debug/browser-relay-core')
const DRIVER = `#!/usr/bin/env node
process.stdin.on('end', () => process.exit()).resume()
console.log('{"protocol":1,"dispatch":true,"guard":true,"operations":["inspect"]}')`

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
    for (const stop of stops.reverse()) await stop()
    rmSync(home, { recursive: true, force: true })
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
  return { ...c, answer: await c.next() }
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
  assert.equal(one.answer.type, 'welcome', JSON.stringify(one.answer))
  assert.equal(one.answer.agent, 'claude-code')
  // One the built-in provider would sign means nothing here, and it signs none.
  assert.equal((await agent(dir, lease(newKeys()))).answer.tag, 'auth.unknown_key')
  assert.equal((await agent(dir, lease(keys, { identities: ['other'] }))).answer.tag, 'auth.scope')
  const other = await agent(dir, lease(keys, { lease_id: 'l-2', agent: 'codex', parent_lease_id: 'grant-2' }))
  assert.equal(other.answer.type, 'welcome')

  // This version asks latch for no decision, so it allows nothing.
  one.ws.send(JSON.stringify({ op: 'inspect', id: 5, epoch: one.answer.epoch }))
  const refused = await until('a refusal', async () => {
    const got = await one.next()
    return got.error && got
  })
  assert.ok(refused.error)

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
  const seen = JSON.stringify([a.said, await status(dir), refused, one.answer])
  for (const kept of [secret, held.payload, held.sig, path, b64(provider.key)]) assert.ok(!seen.includes(kept), kept)
  assert.match(a.said.log, /latch is connected/)
  assert.match(a.said.log, /cannot be reached now/)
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
