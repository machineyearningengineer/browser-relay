import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createPrivateKey, createPublicKey } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { executable } from './relay.js'
import { grantStore } from './grants.js'
import {
  LeaseRefused,
  leaseFromSocket,
  requestLease,
  sessionKey,
} from './lease.js'

const seam: typeof import('./seam/v1/ts/decode.mjs') = await import(
  new URL('../seam/v1/ts/decode.mjs', import.meta.url).href
)

// A core with a driver that only says hello, in a session directory "work".
async function core(t: import('node:test').TestContext) {
  const base = mkdtempSync('/tmp/br-lease-')
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const dir = join(base, 'work')
  mkdirSync(dir, { mode: 0o700 })
  const driver = join(base, 'driver.mjs')
  writeFileSync(
    driver,
    `#!/usr/bin/env node
console.log(JSON.stringify({ protocol: 1, engine: 'fake', operations: ['inspect'], keys: [] }))
// Gone with the core: its stdin closes when the core does.
process.stdin.on('end', () => process.exit(0)).resume()
`,
  )
  chmodSync(driver, 0o755)
  const child = spawn(executable('browser-relay-core'), [dir, driver, '', ''], {
    stdio: ['pipe', 'ignore', 'inherit'],
  })
  t.after(() => child.kill('SIGKILL'))
  const sock = join(dir, 'lease.sock')
  for (let i = 0; i < 200 && !existsSync(sock); i++) await sleep(25)
  assert.ok(existsSync(sock), 'no lease socket')
  assert.equal(statSync(sock).mode & 0o777, 0o600)
  return { dir, sock }
}

// The provider's public key, from the 0600 key file.
function providerKey(dir: string) {
  const seed = Buffer.from(
    readFileSync(join(dir, 'provider.key'), 'utf8').trim(),
    'base64url',
  )
  const der = Buffer.concat([
    Buffer.from('302e020100300506032b657004220420', 'hex'),
    seed,
  ])
  const jwk = createPublicKey(
    createPrivateKey({ key: der, format: 'der', type: 'pkcs8' }),
  ).export({ format: 'jwk' })
  return Buffer.from(jwk.x!, 'base64url')
}

test('a granted agent gets a lease for its own session key, over lease.sock', async (t) => {
  const { dir, sock } = await core(t)
  const store = grantStore(dir)
  const g = store.grant('claude-code', ['act', 'observe'], 1)
  assert.equal(g.state, 'live')
  assert.equal(statSync(join(dir, 'provider.key')).mode & 0o777, 0o600)
  assert.equal(statSync(join(dir, 'grants.json')).mode & 0o777, 0o600)
  const key = sessionKey()
  const lease = await leaseFromSocket(
    sock,
    key,
    { agent: 'claude-code', scopes: ['act'] },
    '0.0.0',
  )
  assert.ok(lease.capabilities.includes('seam.lease'))
  assert.ok(lease.expiresAtMs <= Date.now() + 3600_000)
  const payload = JSON.parse(
    seam
      .openEnvelope(
        lease.lease as never,
        [providerKey(dir)],
        'session_lease' as never,
      )
      .toString(),
  )
  assert.equal(payload.agent, 'claude-code')
  assert.deepEqual(payload.identities, ['work'])
  assert.deepEqual(payload.scopes, ['act'])
  assert.equal(payload.session_key, key.publicKey)
  assert.equal(payload.lease_id, lease.leaseId)

  // Revoked: the next request is refused, as not_granted, like a stranger's.
  assert.equal(store.revoke('claude-code'), true)
  for (const agent of ['claude-code', 'stranger']) {
    await assert.rejects(
      leaseFromSocket(sock, sessionKey(), { agent, scopes: ['act'] }, '0.0.0'),
      (e) => e instanceof LeaseRefused && e.reason === 'not_granted',
    )
  }
  assert.deepEqual(
    store.list().map((g) => [g.agent, g.state]),
    [['claude-code', 'revoked']],
  )
})

test('requestLease takes any connected stream, and refuses bad names before sending', async (t) => {
  const { dir, sock } = await core(t)
  grantStore(dir).grant('watcher', ['observe'])
  const stream = connect(sock)
  t.after(() => stream.destroy())
  await new Promise((r) => stream.once('connect', r))
  const lease = await requestLease(
    stream,
    sessionKey(),
    { agent: 'watcher', scopes: ['observe'], identities: ['work'] },
    '0.0.0',
  )
  assert.match(lease.leaseId, /^lease-/)
  // An observe grant never yields act.
  await assert.rejects(
    leaseFromSocket(
      sock,
      sessionKey(),
      { agent: 'watcher', scopes: ['act'] },
      '0.0.0',
    ),
    (e) => e instanceof LeaseRefused && e.reason === 'not_granted',
  )
  await assert.rejects(
    leaseFromSocket(
      sock,
      sessionKey(),
      { agent: '-bad', scopes: ['act'] },
      '0.0.0',
    ),
    /schema/,
  )
})

test('a person grants, lists and revokes with clear errors', async (t) => {
  const base = mkdtempSync('/tmp/br-grants-')
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const dir = join(base, 'work')
  mkdirSync(dir, { mode: 0o700 })
  const store = grantStore(dir)
  assert.throws(() => store.grant('a b', ['act']), /Invalid agent name/)
  assert.throws(() => store.grant('a', ['act'], 400), /1 to 366 days/)
  assert.equal(store.revoke('nobody'), false)
  const upper = join(base, 'Work')
  mkdirSync(upper, { mode: 0o700 })
  assert.throws(
    () => grantStore(upper).grant('a', ['act']),
    /cannot hold grants/,
  )
  assert.equal(existsSync(join(upper, 'provider.key')), false)
})
