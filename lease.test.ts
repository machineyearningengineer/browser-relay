import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn, spawnSync } from 'node:child_process'
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
} from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { connect, createServer as createNetServer } from 'node:net'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import { WebSocketServer } from 'ws'
import { once } from 'node:events'
import { basename, dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Duplex } from 'node:stream'
import { executable } from './relay.js'
import {
  grantStore,
  notices,
  readiness,
  READY_RECORD_MS,
  type Listing,
} from './grants.js'
import { client, socket } from './client.js'
import {
  checkNewSession,
  leaseSocket,
  routeProcesses,
  type Route,
} from './layout.js'
import { IDENTITY_HEADER, PROVIDER_HEADER, SEAM_HEADER } from './handshake.js'
import { direct, identity as createIdentity, share } from './direct.js'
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
const hello = `#!/usr/bin/env node
console.log(JSON.stringify({ protocol: 1, engine: 'fake', operations: ['inspect'], keys: [] }))
// Gone with the core: its stdin closes when the core does.
process.stdin.on('end', () => process.exit(0)).resume()
`
async function core(t: import('node:test').TestContext, source = hello) {
  const root = mkdtempSync('/tmp/br-lease-')
  const base = join(root, '.browser-relay')
  mkdirSync(base, { mode: 0o700 })
  const dir = join(base, 'work')
  mkdirSync(dir, { mode: 0o700 })
  const driver = join(base, 'driver.mjs')
  writeFileSync(driver, source)
  chmodSync(driver, 0o755)
  const child = spawn(executable('browser-relay-core'), [dir, driver, '', ''], {
    stdio: ['pipe', 'ignore', 'inherit'],
  })
  // Gone before its files are: a core still writing there makes the removal
  // fail, and one left running keeps this file from ever finishing.
  const gone = once(child, 'close')
  t.after(async () => {
    child.kill('SIGKILL')
    await gone
    rmSync(root, { recursive: true, force: true })
  })
  const sock = join(dir, 'lease.sock')
  // The core makes the socket, then sets its mode.
  const mode = () =>
    existsSync(sock) ? statSync(sock).mode & 0o777 : undefined
  for (let i = 0; i < 200 && mode() !== 0o600; i++) await sleep(25)
  assert.equal(mode(), 0o600, 'no lease socket only its owner can use')
  return { base, dir, sock }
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
  const { base, dir, sock } = await core(t)
  const store = grantStore(base)
  const g = store.grant('claude-code', ['act', 'observe'], { days: 1 })
  assert.equal(g.state, 'live')
  assert.equal(g.identities, null)
  assert.equal(statSync(join(base, 'grants.json')).mode & 0o777, 0o600)
  const key = sessionKey()
  const lease = await leaseFromSocket(
    sock,
    key,
    { agent: 'claude-code', scopes: ['act'] },
    '0.0.0',
  )
  assert.ok(lease.capabilities.includes('seam.lease'))
  assert.equal(statSync(join(dir, 'provider.key')).mode & 0o777, 0o600)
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
    store.list().grants.map((g) => [g.agent, g.state]),
    [['claude-code', 'revoked']],
  )
})

test('requestLease takes any connected stream, and refuses bad names before sending', async (t) => {
  const { base, sock } = await core(t)
  grantStore(base).grant('watcher', ['observe'], { identity: 'work' })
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
  // A frame cut off before its LF gets no answer, only a closed channel.
  const cut = connect(sock)
  await new Promise((r) => cut.once('connect', r))
  const heard: Buffer[] = []
  cut.on('data', (d) => heard.push(d))
  cut.end(JSON.stringify({ type: 'lease_request' }))
  await new Promise((r) => cut.once('close', r))
  assert.equal(Buffer.concat(heard).length, 0)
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
  const store = grantStore(base)
  assert.throws(() => store.grant('a b', ['act']), /Invalid agent name/)
  assert.throws(() => store.grant('a', ['act'], { days: 400 }), /1 to 366 days/)
  assert.equal(store.revoke('nobody'), false)
  assert.throws(
    () => store.grant('a', ['act'], { identity: 'Work' }),
    /can hold grants/,
  )
  assert.deepEqual(store.list(), {
    grants: [],
    ungranted: {
      agents: [],
      unnamed: [],
      ineligible_used: [],
      seen: {},
      since_ms: null,
      acted_since_ms: null,
      complete: true,
    },
    ineligible: [],
  })
})

test('a reply that is not a valid answer closes the channel; a refusal does not', async () => {
  // A stream whose far side answers each request with the given reply.
  const channel = (reply: (id: string) => object) => {
    const stream: Duplex = new Duplex({
      read() {},
      write(chunk, _enc, done) {
        const { request_id } = JSON.parse(String(chunk))
        stream.push(JSON.stringify(reply(request_id)) + '\n')
        done()
      },
    })
    return stream
  }
  const ask = (stream: Duplex) =>
    requestLease(stream, sessionKey(), { agent: 'a', scopes: ['act'] }, '0.0.0')
  for (const reply of [
    () => ({ type: 'refused', request_id: 'lr-other', reason: 'not_granted' }),
    () => ({ nonsense: true }),
    () => ({
      type: 'error',
      tag: 'meaning.version_mismatch',
      supported: ['seam/v2'],
    }),
  ]) {
    const stream = channel(reply)
    await assert.rejects(ask(stream))
    assert.equal(stream.destroyed, true, JSON.stringify(reply()))
  }
  const open = channel((id) => ({
    type: 'refused',
    request_id: id,
    reason: 'not_granted',
  }))
  await assert.rejects(ask(open), LeaseRefused)
  assert.equal(open.destroyed, false)
  open.destroy()
})

test('the core records which agents connect, and grants lists who still needs one', async (t) => {
  const { base, dir } = await core(t)
  const store = grantStore(base)
  store.grant('granted', ['act', 'observe'], { days: 1 })
  const before = process.env.BROWSER_RELAY_AGENT
  t.after(() => {
    if (before === undefined) delete process.env.BROWSER_RELAY_AGENT
    else process.env.BROWSER_RELAY_AGENT = before
  })
  for (const name of ['granted', 'stranger', undefined, 'not a name']) {
    if (name === undefined) delete process.env.BROWSER_RELAY_AGENT
    else process.env.BROWSER_RELAY_AGENT = name
    // Recorded at connect, even when the handshake then turns it away.
    await client(join(dir, 'agent.sock')).then(
      (c) => c.close(),
      () => {},
    )
  }
  // The workflow runner, run directly on the socket, names its agent too,
  // though it cannot pass the handshake.
  const run = spawnSync(
    executable('browser-relay-luau'),
    [join(dir, 'agent.sock')],
    {
      input: 'return 1',
      encoding: 'utf8',
      env: { ...process.env, BROWSER_RELAY_AGENT: 'runner' },
    },
  )
  assert.notEqual(run.status, 0)
  let listing = store.list()
  for (let i = 0; i < 100; i++) {
    listing = store.list()
    if (
      listing.ungranted.unnamed.length &&
      listing.ungranted.agents.length === 2
    )
      break
    await sleep(25)
  }
  assert.deepEqual(
    listing.ungranted.agents.map((a) => [a.agent, a.sessions, a.grant]),
    [
      ['runner', ['work'], 'none'],
      ['stranger', ['work'], 'none'],
    ],
  )
  assert.deepEqual(
    listing.ungranted.unnamed.map((u) => u.session),
    ['work'],
  )
  const seen = JSON.parse(readFileSync(join(base, 'agents-seen.json'), 'utf8'))
  assert.deepEqual(Object.keys(seen.agents).sort(), [
    'granted',
    'runner',
    'stranger',
  ])
  assert.equal(statSync(join(base, 'agents-seen.json')).mode & 0o777, 0o600)
  const lines = notices(listing)
  assert.ok(
    lines.some((l) => l.includes('browser-relay grant --agent stranger')),
  )
  assert.ok(lines.some((l) => l.includes('BROWSER_RELAY_AGENT')))
})

test('a person can forget a nameless client once it has been gone a while', async (t) => {
  const base = join(mkdtempSync('/tmp/br-forget-'), '.browser-relay')
  t.after(() => rmSync(dirname(base), { recursive: true, force: true }))
  mkdirSync(base)
  const file = join(base, 'agents-seen.json')
  const hour = 60 * 60 * 1000
  const now = Date.now()
  const record = {
    since_ms: now - 200 * hour,
    agents: { jh: { work: now } },
    acted: {},
    acted_since_ms: now - 200 * hour,
    unnamed: { work: now - 4 * hour, busy: now - hour },
  }
  writeFileSync(file, JSON.stringify(record))
  const { BROWSER_RELAY_AGENT: _, ...env } = process.env
  const forget = (session: string, more = {}) =>
    spawnSync(
      process.execPath,
      ['cli.js', 'grants', '--forget-unnamed', session],
      { encoding: 'utf8', env: { ...env, HOME: dirname(base), ...more } },
    )
  // An agent cannot, and one seen lately may still be connected.
  const agent = forget('work', { BROWSER_RELAY_AGENT: 'jh' })
  assert.equal(agent.status, 1)
  assert.match(agent.stderr, /Only a person/)
  const busy = forget('busy')
  assert.equal(busy.status, 1)
  assert.match(busy.stderr, /may still be connected.*again in \d+ minutes/)
  const none = forget('other')
  assert.equal(none.status, 1)
  assert.match(none.stderr, /No client without a name is recorded on other/)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), record)
  const done = forget('work')
  assert.equal(done.status, 0, done.stderr)
  assert.ok(
    done.stdout.includes(new Date(record.unnamed.work).toISOString()),
    done.stdout,
  )
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
    ...record,
    unnamed: { busy: record.unnamed.busy },
  })
})

test('grants --ready says whether every agent seen lately has a grant, and what to run', async (t) => {
  const { base, dir } = await core(t)
  const ready = () =>
    spawnSync(process.execPath, ['cli.js', 'grants', '--ready'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: dirname(base) },
    })
  // Before anything is recorded, whom enforcing would cut off is unknown.
  let r = ready()
  assert.equal(r.status, 3, r.stderr)
  assert.match(r.stdout, /Nothing has recorded which agents connect/)
  asAgent(t)('stranger')
  await client(join(dir, 'agent.sock')).then(
    (c) => c.close(),
    () => {},
  )
  const seenFile = join(base, 'agents-seen.json')
  for (let i = 0; i < 100 && !existsSync(seenFile); i++) await sleep(25)
  r = ready()
  assert.equal(r.status, 3)
  assert.match(r.stdout, /stranger connected to work .* without a grant/)
  assert.match(
    r.stdout,
    /must cover seven days, which it does on \d{4}-\d\d-\d\d/,
  )
  // A week of record, and a grant for the one agent seen: ready.
  const seen = JSON.parse(readFileSync(seenFile, 'utf8'))
  seen.since_ms = seen.acted_since_ms = Date.now() - READY_RECORD_MS - 1000
  writeFileSync(seenFile, JSON.stringify(seen), { mode: 0o600 })
  r = ready()
  assert.equal(r.status, 3)
  assert.doesNotMatch(r.stdout, /must cover seven days/)
  grantStore(base).grant('stranger', ['act', 'observe'])
  r = ready()
  assert.equal(r.status, 0, r.stdout)
  assert.match(r.stdout, /Every agent seen lately has a grant that covers it/)
})

test('readiness waits for routes that name no agent and sessions no lease can carry', () => {
  const old = Date.now() - READY_RECORD_MS - 1000
  const listing = (over: Partial<Listing['ungranted']> = {}): Listing => ({
    grants: [],
    ungranted: {
      agents: [],
      unnamed: [],
      ineligible_used: [],
      seen: {},
      since_ms: old,
      acted_since_ms: old,
      complete: true,
      ...over,
    },
    ineligible: ['Batch_1'],
  })
  // An unused session with such a name is noted but does not block.
  const fine = readiness(listing(), [], true)
  assert.equal(fine.ready, true)
  assert.ok(fine.lines.some((l) => l.includes('Session Batch_1')))
  const route: Route = {
    session: 'work',
    pid: 7,
    command: 'browser-relay duplex --session work --ssh desk',
    agents: [],
  }
  const unnamed = readiness(listing(), [route], true)
  assert.equal(unnamed.ready, false)
  assert.ok(unnamed.lines.some((l) => /\(pid 7\) names no agent/.test(l)))
  // One that names agents, but not one that used its session lately.
  const named = { ...route, agents: ['a'] }
  const seen = { work: ['a', 'b'], other: ['c'] }
  const left = readiness(listing({ seen }), [named], true)
  assert.equal(left.ready, false)
  assert.ok(
    left.lines.some((l) =>
      /names a, but b also used work lately.*Restart it adding --agent b\./.test(
        l,
      ),
    ),
    left.lines.join('\n'),
  )
  // Naming everyone it carries, it is ready, and says what it cannot check.
  const all = readiness(
    listing({ seen }),
    [{ ...route, agents: ['b', 'a'] }],
    true,
  )
  assert.equal(all.ready, true)
  assert.ok(all.lines.some((l) => /far machine .* can prove a grant/.test(l)))
  const used = readiness(listing({ ineligible_used: ['Batch_1'] }), [], true)
  assert.equal(used.ready, false)
  assert.ok(used.lines.some((l) => /Batch_1 was used lately/.test(l)))
  assert.equal(readiness(listing({ complete: false }), [], true).ready, false)
  assert.equal(readiness(listing({ error: 'damaged' }), [], true).ready, false)
  const nameless = readiness(
    listing({
      unnamed: [{ session: 'work', last_seen_ms: Date.UTC(2026, 11, 22, 16) }],
    }),
    [],
    true,
  )
  assert.equal(nameless.ready, false)
  // It says when the entry clears, since naming the client does not clear it.
  assert.ok(nameless.lines.some((l) => /clears on 2027-01-21/.test(l)))
  assert.ok(
    nameless.lines.some((l) => l.includes('grants --forget-unnamed work')),
  )
  // The record of who acts must cover the week too.
  assert.equal(
    readiness(listing({ acted_since_ms: Date.now() }), [], true).ready,
    false,
  )
  // No record on a new account, with no sessions: nobody can be cut off.
  const none = { since_ms: null, acted_since_ms: null }
  assert.equal(readiness(listing(none), [], false).ready, true)
  assert.equal(readiness(listing(none), [route], false).ready, false)
  assert.equal(
    readiness(listing({ ...none, error: 'damaged' }), [], false).ready,
    false,
  )
  // On one already in use, whom it would cut off is unknown.
  const unknown = readiness(listing(none), [], true)
  assert.equal(unknown.ready, false)
  assert.match(
    unknown.lines.join('\n'),
    /must cover seven days: \d{4}-\d\d-\d\d at the earliest/,
  )
})

test('running routes are found by their process, whatever version started them', () => {
  assert.deepEqual(
    routeProcesses([
      '  11 /opt/node/bin/node /h/browser-relay/dist/cli.js duplex --session mac --ssh desk',
      '12 /h/.local/bin/browser-relay duplex --ssh desk --agent a --agent=b --session=work',
      '13 sh /h/bin/browser-relay share --role agent --listen 1.2.3.4',
      // Not routes for agents, or not Browser Relay's own processes.
      '14 browser-relay share --listen 1.2.3.4',
      '15 browser-relay serve --session work',
      '16 ssh desk browser-relay duplex --ssh mac',
      '17 vim browser-relay duplex notes',
      '18 node /h/my-browser-relay duplex',
      '',
    ]).map((r) => [r.pid, r.session, r.agents]),
    [
      [11, 'mac', []],
      [12, 'work', ['a', 'b']],
      [13, 'default', []],
    ],
  )
})

test("notices keep a grant's limits, and say when the record is incomplete", () => {
  const g = (
    agent: string,
    state: string,
    expiring: boolean,
    renew: string,
  ) => ({
    agent,
    scopes: ['observe'],
    identities: ['work'],
    expires_at_ms: Date.UTC(2027, 0, 2),
    expiring,
    state: state as 'live',
    renew,
  })
  const lines = notices({
    grants: [
      g(
        'soon',
        'live',
        true,
        'browser-relay grant --agent soon --observe --session work',
      ),
      g('gone', 'expired', false, 'browser-relay grant --agent gone'),
      g('fine', 'live', false, 'x'),
    ],
    ungranted: {
      agents: [
        {
          agent: 'soon',
          sessions: ['jobs-a1'],
          more_sessions: 3,
          last_seen_ms: Date.UTC(2027, 0, 1),
          grant: 'other_sessions',
          scopes: ['observe'],
          identities: ['work'],
        },
      ],
      unnamed: [],
      ineligible_used: [],
      seen: {},
      since_ms: 1,
      acted_since_ms: 1,
      complete: false,
    },
    ineligible: ['Batch_1'],
  })
  assert.deepEqual(lines, [
    "soon's grant expires on 2027-01-02. Renew it: browser-relay grant --agent soon --observe --session work",
    "gone's grant expired on 2027-01-02. Renew it: browser-relay grant --agent gone",
    'soon connected to jobs-a1 and 3 more (last 2027-01-01), outside its grant, which covers only work. To cover every session, run browser-relay grant --agent soon --observe; that replaces its grant.',
    "Session Batch_1 has a name no grant can cover once grants are enforced. Use a session named with lower-case letters, digits and -, starting with a letter or digit; Batch_1's profile stays untouched.",
    'More agents and sessions connected than the record keeps, so this list may miss some.',
  ])
})

test('browser-relay luau gives a standalone workflow its agent name', async (t) => {
  const { base, dir } = await core(t)
  grantStore(base).grant('standalone', ['act', 'observe'], { days: 1 })
  const run = spawnSync(
    process.execPath,
    ['cli.js', 'luau', '--session', 'work'],
    {
      input: 'return 1',
      encoding: 'utf8',
      timeout: 20000,
      env: {
        ...process.env,
        HOME: dirname(base),
        BROWSER_RELAY_AGENT: 'standalone',
      },
    },
  )
  assert.equal(run.status, 0, run.stderr)
  let seen
  for (let i = 0; i < 100 && !seen?.agents?.standalone; i++) {
    await sleep(25)
    try {
      seen = JSON.parse(readFileSync(join(base, 'agents-seen.json'), 'utf8'))
    } catch {}
  }
  assert.deepEqual(Object.keys(seen.agents.standalone), [basename(dir)])
})

test('a new session must be one grants can cover; an existing one keeps working', () => {
  const base = mkdtempSync('/tmp/br-names-')
  try {
    assert.throws(
      () => checkNewSession(join(base, 'Batch_1'), 'Batch_1'),
      /lower-case letters, digits and -.*such as batch-1/,
    )
    checkNewSession(join(base, 'batch-1'), 'batch-1')
    mkdirSync(join(base, 'Old_one'))
    checkNewSession(join(base, 'Old_one'), 'Old_one')
    // The exact name: an existing work does not make Work an existing session.
    mkdirSync(join(base, 'work'))
    assert.throws(() => checkNewSession(join(base, 'Work'), 'Work'))
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('the core records which agents act, so an observe-only grant is flagged for them', async (t) => {
  const { base, dir } = await core(t)
  const store = grantStore(base)
  store.grant('actor', ['observe'], { days: 1 })
  store.grant('watcher', ['observe'], { days: 1 })
  const agent = join(dir, 'agent.sock')
  const as = asAgent(t)
  // A watcher: status, which also subscribes to events.
  as('watcher')
  const watch = await client(agent)
  await watch.call({ op: 'status', watch: true } as never)
  // An agent that asks to act, refused but recorded: anything but status.
  as('actor')
  const act = await client(agent)
  await assert.rejects(act.call({ op: 'inspect', epoch: 'e' } as never))
  let listing = store.list()
  for (let i = 0; i < 100 && !listing.ungranted.agents.length; i++) {
    await sleep(25)
    listing = store.list()
  }
  watch.close()
  act.close()
  assert.deepEqual(
    listing.ungranted.agents.map((a) => [a.agent, a.grant, a.sessions]),
    [['actor', 'observe_only', ['work']]],
  )
  assert.ok(
    notices(listing).some(
      (l) =>
        l.startsWith('actor asked work for operations that need act') &&
        l.includes('run browser-relay grant --agent actor;'),
    ),
  )
})

test('an agent with both kinds of gap gets one command that closes both', () => {
  const gap = (grant: 'observe_only' | 'other_sessions', session: string) => ({
    agent: 'jh',
    sessions: [session],
    more_sessions: 0,
    last_seen_ms: Date.UTC(2027, 0, 1),
    grant,
    scopes: ['observe'],
    identities: ['work'],
  })
  const lines = notices({
    grants: [],
    ungranted: {
      agents: [gap('other_sessions', 'jobs-a1'), gap('observe_only', 'work')],
      unnamed: [],
      ineligible_used: [],
      seen: {},
      since_ms: 1,
      acted_since_ms: 1,
      complete: true,
    },
    ineligible: [],
  })
  assert.equal(lines.length, 2)
  for (const line of lines)
    assert.ok(line.includes('run browser-relay grant --agent jh;'), line)
})

// A host that runs SEAM's agent handshake, checked with the shared decoder
// alone: it trusts the provider key of `session` and answers each operation with what it knows
// of the connection. `seen` collects the frames clients send it.
async function seamHost(
  t: import('node:test').TestContext,
  path: string,
  session: string | Buffer,
  {
    generation = seam.GENERATION as string,
    refuse = '',
    garbage = false,
    provider = '',
    identity = '',
  } = {},
) {
  const http = createServer().listen(path)
  const wss = new WebSocketServer({ server: http })
  wss.on('headers', (headers) => {
    headers.push(SEAM_HEADER + ': ' + generation)
    if (provider) headers.push(PROVIDER_HEADER + ': ' + provider)
    if (identity) headers.push(IDENTITY_HEADER + ': ' + identity)
  })
  const seen: any[] = []
  wss.on('connection', (ws) => {
    const nonce = randomBytes(32)
    const hello = {
      type: 'hello',
      generation,
      tool: { name: 'browser-relay', version: '0.0.0' },
      capabilities: ['seam.core'],
      nonce: seam.b64urlEncode(nonce),
      binding: 'unix',
    }
    ws.send(JSON.stringify(hello))
    // A frame no WebSocket may send: the client errors while it fetches
    // its lease.
    if (garbage) (ws as any)._socket.write(Buffer.from([0x8f, 0x00]))
    let bound: { scope: string; agent: string } | undefined
    ws.on('message', (raw: Buffer) => {
      if (bound) {
        const { id, op } = JSON.parse(raw.toString())
        return ws.send(
          JSON.stringify(
            op === 'status' || bound.scope === 'act'
              ? { id, result: { protocol: 1, op, ...bound } }
              : { id, error: 'This agent may only observe' },
          ),
        )
      }
      const auth = seam.decodeBytes('Handshake', raw) as any
      seen.push(auth)
      if (auth.type !== 'auth') return ws.close()
      try {
        if (refuse) throw new seam.SeamError(refuse as never)
        const lease = seam.verifyAuth(
          {
            providerKeys: [
              typeof session === 'string' ? providerKey(session) : session,
            ],
            nonce,
            binding: 'unix',
            bindingValue: Buffer.alloc(0),
            helloCapabilities: hello.capabilities as never,
            nowMs: Date.now(),
          },
          auth,
        ) as any
        const capabilities = seam.negotiate(
          generation,
          hello.capabilities as never,
          auth.generation,
          auth.capabilities,
        )
        bound = { scope: auth.scope, agent: lease.agent }
        ws.send(
          JSON.stringify({
            type: 'welcome',
            connection_id: 'c' + seen.length,
            agent: lease.agent,
            lease_id: lease.lease_id,
            scope: auth.scope,
            capabilities,
            epoch: 1,
          }),
        )
      } catch (e) {
        ws.send(
          JSON.stringify({
            type: 'error',
            tag: (e as { tag?: string }).tag ?? 'schema.invalid',
            ...(refuse ? { message: 'Refused by the test host' } : {}),
          }),
        )
        ws.close()
      }
    })
  })
  t.after(() => {
    wss.close()
    http.close()
  })
  await once(http, 'listening')
  return seen
}
// Stands in for ssh: runs commands with HOME at `root`, the remote host's,
// and serves each -L forward.
const fakeSsh = (root: string) => `#!${process.execPath}
import { spawnSync } from 'node:child_process'
import { connect, createServer } from 'node:net'
import { writeFileSync } from 'node:fs'
const args = process.argv.slice(2), rest = [], forwards = []
let control
for (let i = 0; i < args.length; i++) {
  if (['-o', '-i'].includes(args[i])) i++
  else if (args[i] === '-S') control = args[++i]
  else if (args[i] === '-L') forwards.push(args[++i].split(':'))
  else if (!args[i].startsWith('-')) rest.push(args[i])
}
if (forwards.length) {
  let left = forwards.length
  for (const [listen, to] of forwards)
    createServer((s) => s.pipe(connect(to)).pipe(s)).listen(listen, () => --left || writeFileSync(control, ''))
  process.on('SIGTERM', () => process.exit())
} else {
  const r = spawnSync('sh', ['-c', rest[1]], { env: { ...process.env, HOME: ${JSON.stringify(root)} }, stdio: 'inherit' })
  process.exit(r.status ?? 1)
}
`
function asAgent(t: import('node:test').TestContext) {
  const before = process.env.BROWSER_RELAY_AGENT
  t.after(() => {
    if (before === undefined) delete process.env.BROWSER_RELAY_AGENT
    else process.env.BROWSER_RELAY_AGENT = before
  })
  return (name?: string) => {
    if (name === undefined) delete process.env.BROWSER_RELAY_AGENT
    else process.env.BROWSER_RELAY_AGENT = name
  }
}

test('a client proves the lease from beside the agent socket to a host that asks', async (t) => {
  const { base, dir } = await core(t)
  const store = grantStore(base)
  store.grant('claude-code', ['act', 'observe'], { days: 1 })
  store.grant('watcher', ['observe'], { days: 1 })
  const as = asAgent(t)
  // The host shares the session's lease socket (layout.ts leaseSocket).
  const path = join(dir, 'seam.sock')
  const seen = await seamHost(t, path, dir)

  as('claude-code')
  const c = await client(path)
  assert.equal(c.welcome?.scope, 'act')
  assert.equal(c.welcome?.agent, 'claude-code')
  assert.equal(((await c.call({ op: 'click' } as never)) as any).scope, 'act')
  c.close()
  // A second connection in the process proves the same lease afresh.
  const again = await client(path)
  again.close()
  assert.deepEqual(seen[1].lease, seen[0].lease)
  assert.notEqual(seen[1].proof, seen[0].proof)

  // A grant to observe gives an observing connection.
  as('watcher')
  const w = await client(path)
  assert.equal(w.welcome?.scope, 'observe')
  assert.equal(((await w.call({ op: 'status' })) as any).scope, 'observe')
  await assert.rejects(w.call({ op: 'click' } as never), /only observe/)
  w.close()

  as('stranger')
  await assert.rejects(
    client(path),
    /stranger has no grant that covers this browser\. On the browser host, run browser-relay grants to see why, or browser-relay grant --agent stranger to let it act on every session there\. If this machine reaches the browser through browser-relay duplex or share, that command must name it too: --agent stranger$/,
  )
  as(undefined)
  await assert.rejects(client(path), /^Error: Set BROWSER_RELAY_AGENT/)

  // A host that predates grants gets no handshake.
  as('claude-code')
  const plain = join(dir, 'plain.sock')
  const http = createServer().listen(plain)
  const wss = new WebSocketServer({ server: http })
  wss.on('connection', (ws) =>
    ws.on('message', (raw) => {
      const { id } = JSON.parse(raw.toString())
      ws.send(JSON.stringify({ id, result: { protocol: 1 } }))
    }),
  )
  t.after(() => {
    wss.close()
    http.close()
  })
  await once(http, 'listening')
  const old = await client(plain)
  assert.equal(old.welcome, undefined)
  assert.equal((await old.call({ op: 'status' })).protocol, 1)
  old.close()
})

test('a client on another generation, or refused, says what to do and asks again', async (t) => {
  const { base, dir } = await core(t)
  grantStore(base).grant('claude-code', ['act', 'observe'], { days: 1 })
  asAgent(t)('claude-code')
  const newer = join(dir, 'v2.sock')
  const heard = await seamHost(t, newer, dir, {
    generation: 'seam/v2',
  })
  await assert.rejects(
    client(newer),
    /speaks seam\/v2 and this machine seam\/v1\. Update Browser Relay on both machines/,
  )
  for (let i = 0; i < 100 && !heard.length; i++) await sleep(10)
  assert.deepEqual(heard[0], {
    type: 'error',
    tag: 'meaning.version_mismatch',
    message: heard[0].message,
    supported: ['seam/v1'],
  })

  const refusing = join(dir, 'no.sock')
  const seen = await seamHost(t, refusing, dir, {
    refuse: 'auth.expired',
  })
  await assert.rejects(client(refusing), /Refused by the test host/)
  await assert.rejects(client(refusing), /Refused by the test host/)
  // A refused lease is not offered again.
  assert.notDeepEqual(seen[1].lease, seen[0].lease)
})

test('an agent reaches its lease over SSH', async (t) => {
  const { base, dir } = await core(t)
  grantStore(base).grant('claude-code', ['act', 'observe'], { days: 1 })
  asAgent(t)('claude-code')
  const root = dirname(base)
  // A session on the remote host whose agent socket runs the handshake,
  // beside that host's lease socket.
  const remote = join(base, 'far')
  mkdirSync(remote, { mode: 0o700 })
  symlinkSync(join(dir, 'lease.sock'), join(remote, 'lease.sock'))
  const seen = await seamHost(t, join(remote, 'agent.sock'), dir)

  const local = mkdtempSync('/tmp/br-near-')
  t.after(() => rmSync(local, { recursive: true, force: true }))
  const bin = join(local, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'ssh'), fakeSsh(root))
  chmodSync(join(bin, 'ssh'), 0o755)
  // Not spawnSync: the host above answers from this process.
  const stdout = await new Promise<string>((resolve, reject) =>
    execFile(
      process.execPath,
      ['cli.js', 'status', '--session', 'far', '--ssh', 'desk'],
      {
        timeout: 20000,
        env: {
          ...process.env,
          HOME: local,
          PATH: bin + ':' + process.env.PATH,
        },
      },
      (error, out, err) =>
        error ? reject(Error(err || error.message)) : resolve(out),
    ),
  )
  assert.equal(JSON.parse(stdout).agent, 'claude-code')
  assert.equal(seen.length, 1)
})

test('a connection that fails during the handshake is an error, never a crash', async (t) => {
  const { base, dir } = await core(t)
  grantStore(base).grant('claude-code', ['act', 'observe'], { days: 1 })
  asAgent(t)('claude-code')
  const path = join(dir, 'bad.sock')
  await seamHost(t, path, dir, { garbage: true })
  await assert.rejects(
    client(path),
    /closed the connection during the handshake/,
  )
  // A caller that gives up stops waiting at once.
  const slow = join(dir, 'slow.sock')
  await seamHost(t, slow, dir)
  const controller = new AbortController()
  controller.abort(Error('gave up'))
  await assert.rejects(
    client(slow, undefined, controller.signal),
    /aborted|gave up/,
  )
})

// browser-relay luau for session `session` under `home`, fed `input`;
// SIGTERM after `stopAfter` ms when given.
function luau(
  home: string,
  session: string,
  input: Buffer | undefined,
  stopAfter?: number,
) {
  const child = spawn(
    process.execPath,
    ['cli.js', 'luau', '--session', session],
    {
      env: { ...process.env, HOME: home, BROWSER_RELAY_AGENT: 'claude-code' },
    },
  )
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (d) => (stdout += d))
  child.stderr.setEncoding('utf8').on('data', (d) => (stderr += d))
  // Without input, stdin stays open, as a producer still writing.
  if (input) child.stdin.end(input)
  if (stopAfter) setTimeout(() => child.kill('SIGTERM'), stopAfter).unref()
  return once(child, 'exit').then(([code]) => ({ code, stdout, stderr }))
}

test('browser-relay luau fails a stalled start, bad source and an interrupted run', async (t) => {
  const { base } = await core(t)
  grantStore(base).grant('claude-code', ['act', 'observe'], { days: 1 })
  const home = dirname(base)
  // A socket that accepts and never upgrades.
  const stalled = join(base, 'stall')
  mkdirSync(stalled, { mode: 0o700 })
  const silent = createNetServer(() => {}).listen(join(stalled, 'agent.sock'))
  await once(silent, 'listening')
  t.after(() => silent.close())
  const late = await luau(home, 'stall', Buffer.from('return 1'))
  assert.equal(late.code, 1)
  assert.match(late.stderr, /Workflow timed out/)

  const bad = await luau(home, 'work', Buffer.from([0x72, 0xff, 0x0a]))
  assert.equal(bad.code, 1)
  assert.match(bad.stderr, /not valid UTF-8/)

  // The test driver never answers inspect, so the run is still going.
  const stopped = await luau(
    home,
    'work',
    Buffer.from('browser("inspect") return "done"'),
    4000,
  )
  assert.equal(stopped.code, 1, stopped.stderr)
  assert.equal(stopped.stdout, '')
  assert.match(stopped.stderr, /interrupted/)

  // Interrupted before it starts, it fails too.
  const early = await luau(home, 'work', undefined, 2000)
  assert.equal(early.code, 1, early.stderr)
  assert.equal(early.stdout, '')

  // The start's bound ends with the start: a browser call may take the
  // runner's own 15 seconds.
  // A fresh browser: the interrupted inspect above is still pending there.
  const fresh = dirname((await core(t)).base)
  grantStore(join(fresh, '.browser-relay')).grant(
    'claude-code',
    ['act', 'observe'],
    {
      days: 1,
    },
  )
  const started = Date.now()
  const slow = await luau(fresh, 'work', Buffer.from('browser("inspect")'))
  assert.equal(slow.code, 1)
  assert.match(slow.stderr, /timed out/)
  assert.ok(Date.now() - started > 12000, slow.stderr)
})

test('a direct agent route asks for leases only for the agents it names', async (t) => {
  const { base, dir } = await core(t)
  const store = grantStore(base)
  store.grant('claude-code', ['act', 'observe'], { days: 1 })
  store.grant('host-only', ['act', 'observe'], { days: 1 })
  const ids = mkdtempSync('/tmp/br-ids-')
  t.after(() => rmSync(ids, { recursive: true, force: true }))
  const [server, device] = ['server', 'device'].map((n) => {
    createIdentity(join(ids, n), '127.0.0.1')
    return join(ids, n)
  })
  copyFileSync(join(device, 'cert.pem'), join(server, 'peer.pem'))
  copyFileSync(join(server, 'cert.pem'), join(device, 'peer.pem'))
  // One route naming claude-code, and one naming no agent.
  const routes: { near: string; lease: string }[] = []
  for (const agents of [['claude-code'], []]) {
    const probe = createNetServer().listen(0, '127.0.0.1')
    await once(probe, 'listening')
    const port = (probe.address() as import('node:net').AddressInfo).port
    await new Promise((r) => probe.close(r))
    const route = { host: '127.0.0.1', port, role: 'agent', session: 'work' }
    t.after(
      await share({
        ...route,
        dir: server,
        path: join(dir, 'agent.sock'),
        agents,
      }),
    )
    // As a client finds it: lease.sock beside the agent socket.
    const near = join(ids, 'p' + port, 'agent.sock')
    const lease = leaseSocket(near)
    mkdirSync(dirname(near), { mode: 0o700 })
    t.after(await direct({ ...route, dir: device, path: near, lease }))
    routes.push({ near, lease })
  }
  const ask = (path: string, agent: string) =>
    leaseFromSocket(path, sessionKey(), { agent, scopes: ['act'] }, '0.0.0')
  const [named, unnamed] = routes
  assert.match((await ask(named.lease, 'claude-code')).leaseId, /^lease-/)
  await assert.rejects(
    ask(named.lease, 'host-only'),
    (e) => e instanceof LeaseRefused && e.reason === 'not_granted',
  )
  await assert.rejects(
    ask(unnamed.lease, 'claude-code'),
    (e) => e instanceof LeaseRefused && e.reason === 'not_granted',
  )
  // The named route lets claude-code in; the other gets no lease, so no agent.
  asAgent(t)('claude-code')
  const c = await client(named.near)
  assert.equal((await c.call({ op: 'status' })).protocol, 1)
  c.close()
  await assert.rejects(
    client(unnamed.near),
    /must name it too: --agent claude-code/,
  )
  await assert.rejects(
    share({
      host: '127.0.0.1',
      port: 1,
      role: 'viewer',
      session: 'work',
      dir: server,
      path: join(dir, 'viewer.sock'),
      agents: ['a'],
    }),
    /Only an agent route/,
  )
})

test('the core lets in only an agent whose lease its grant still allows', async (t) => {
  const { base, dir } = await core(t)
  const store = grantStore(base)
  store.grant('claude-code', ['act', 'observe'], { days: 1 })
  store.grant('watcher', ['observe'], { days: 1 })
  store.grant('elsewhere', ['act', 'observe'], { identity: 'other' })
  const as = asAgent(t)
  const path = join(dir, 'agent.sock')

  as('claude-code')
  const c = await client(path)
  assert.equal(c.welcome?.agent, 'claude-code')
  assert.equal(c.welcome?.scope, 'act')
  assert.equal(c.welcome?.connection_id.startsWith('conn-'), true)
  assert.equal(typeof c.welcome?.epoch, 'number')
  assert.equal((await c.call({ op: 'status' })).protocol, 1)

  as('watcher')
  const w = await client(path)
  assert.equal(w.welcome?.scope, 'observe')
  assert.equal((await w.call({ op: 'status' })).protocol, 1)
  await assert.rejects(
    w.call({ op: 'inspect' } as never),
    /watcher may only observe here: its grant has no act/,
  )
  w.close()

  for (const [agent, why] of [
    ['stranger', /stranger has no grant that covers this browser/],
    ['elsewhere', /elsewhere has no grant that covers this browser/],
  ] as const) {
    as(agent)
    await assert.rejects(client(path), why)
  }
  as(undefined)
  await assert.rejects(client(path), /Set BROWSER_RELAY_AGENT/)

  // An adapter from before grants hears what to update.
  const old = socket(path)
  const said = new Promise<any>((resolve) =>
    old.on('message', (raw) => {
      const msg = JSON.parse(raw.toString())
      if (msg.id === 7) resolve(msg)
    }),
  )
  await once(old, 'open')
  old.send(JSON.stringify({ id: 7, op: 'status' }))
  assert.match(
    (await said).error,
    /predates the browser host's.*Update Browser Relay on this machine/,
  )
  await once(old, 'close')
  // So does the workflow runner, run directly on the socket.
  const runner = spawnSync(executable('browser-relay-luau'), [path], {
    input: 'return 1',
    encoding: 'utf8',
  })
  assert.notEqual(runner.status, 0)

  // Grants that cannot be read refuse the next action.
  as('claude-code')
  const grants = join(base, 'grants.json')
  const good = readFileSync(grants)
  const d = await client(path)
  // The first heartbeat is 6 seconds after connecting, well after this.
  await d.call({ op: 'status' })
  writeFileSync(grants, good.subarray(0, good.length / 2))
  await assert.rejects(d.call({ op: 'inspect' } as never), /Not granted now/)
  writeFileSync(grants, good)
  d.close()
  // The very next action after a revoke is refused, on the open connection.
  const e = await client(path)
  await e.call({ op: 'status' })
  const started = Date.now()
  assert.equal(store.revoke('claude-code'), true)
  await assert.rejects(e.call({ op: 'inspect' } as never), /Not granted now/)
  // The client lets go at once, so its next call would connect again.
  assert.equal(e.open(), false)
  // The next heartbeat closes the connections.
  for (let i = 0; i < 150 && c.open(); i++) await sleep(100)
  assert.equal(c.open(), false, 'still open after revoke')
  assert.ok(Date.now() - started < 15000)
  // Its lease, still unexpired, no longer opens one.
  as('claude-code')
  await assert.rejects(client(path), /claude-code/)
})

// Inspects at once, and clicks for 8 seconds, past the first heartbeat.
const slow = `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const say = (m) => console.log(JSON.stringify(m))
say({ protocol: 1, engine: 'fake', operations: ['inspect', 'click'], keys: [], dispatch: true })
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line)
  if (m.operation) say({ dispatch: m.operation })
  else if (m.dispatch) setTimeout(() => say(m.ok ? { result: { clicked: true } } : { error: true }), 8000)
  else if (m.action) say({ result: { tree: 'page' } })
}
process.exit(0)
`

test('a click in flight when its grant is revoked is reported before the heartbeat closes', async (t) => {
  const { base, dir } = await core(t, slow)
  const store = grantStore(base)
  store.grant('claude-code', ['act', 'observe'], { days: 1 })
  asAgent(t)('claude-code')
  const c = await client(join(dir, 'agent.sock'))
  const { epoch } = await c.call({ op: 'status' })
  const { last } = await c.call({ op: 'inspect', epoch } as never)
  const click = c.call({
    op: 'click',
    selector: 'a',
    epoch,
    ticket: last!.next,
  } as never)
  await sleep(500)
  assert.equal(store.revoke('claude-code'), true)
  assert.equal(((await click) as { clicked?: boolean }).clicked, true)
  for (let i = 0; i < 80 && c.open(); i++) await sleep(100)
  assert.equal(c.open(), false, 'still open with nothing in flight')
})

test('a sign-in outlasts the lease of the agent that waits for it, and events go on after', async (t) => {
  const { base, dir } = await core(t, slow)
  const store = grantStore(base)
  store.grant('claude-code', ['act', 'observe'], { days: 1 })
  // A lease never outlasts its grant: end the grant soon, take the lease,
  // then put the grant back, so that only the lease runs out.
  const file = join(base, 'grants.json')
  const good = readFileSync(file, 'utf8')
  const short = JSON.parse(good)
  const ends = Date.now() + 4000
  short.grants[0].expires_at_ms = ends
  writeFileSync(file, JSON.stringify(short), { mode: 0o600 })
  const proc = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      'import {mcp} from "./client.js";await mcp(process.argv[1])',
      join(dir, 'agent.sock'),
    ],
    { env: { ...process.env, BROWSER_RELAY_AGENT: 'claude-code' } },
  )
  t.after(() => proc.kill())
  const replies = new Map<number, (r: any) => void>()
  createInterface({ input: proc.stdout }).on('line', (line) => {
    const msg = JSON.parse(line)
    replies.get(msg.id)?.(msg)
  })
  let id = 0
  const rpc = (method: string, params?: object) =>
    new Promise<any>((resolve) => {
      replies.set(++id, resolve)
      proc.stdin.write(JSON.stringify({ id, method, params }) + '\n')
    })
  await rpc('initialize')
  assert.ok(Date.now() < ends, 'the lease ran out before the test began')
  writeFileSync(file, good, { mode: 0o600 })
  const page = await rpc('tools/call', { name: 'inspect_page', arguments: {} })
  assert.ok(!page.result.isError, JSON.stringify(page))
  const viewer = socket(join(dir, 'viewer.sock'))
  t.after(() => viewer.terminate())
  let state: any
  viewer.on('message', (raw, binary) => {
    if (!binary) state = JSON.parse(raw.toString())
  })
  await once(viewer, 'open')
  const until = async (mode: string) => {
    for (let i = 0; i < 100 && state?.mode !== mode; i++) await sleep(50)
    assert.equal(state?.mode, mode)
  }
  await until('agent')
  const waiting = rpc('tools/call', {
    name: 'hand_off',
    arguments: { epoch: state.epoch, purpose: 'authentication', wait: true },
  })
  await until('paused')
  viewer.send(JSON.stringify({ op: 'take', epoch: state.epoch }))
  await until('human')
  // Two heartbeats after the lease ran out, the person hands back.
  await sleep(ends + 12500 - Date.now())
  viewer.send(JSON.stringify({ op: 'release', epoch: state.epoch }))
  const back = await waiting
  assert.ok(!back.result?.isError, JSON.stringify(back))
  // The next heartbeat closes the connection; events open another.
  await sleep(7000)
  const events = await rpc('events/list')
  assert.ok(events.result?.events.length, JSON.stringify(events))
})

test('a person sees status and running sessions without a grant', async (t) => {
  const { base } = await core(t)
  const root = dirname(base)
  const local = mkdtempSync('/tmp/br-near-')
  t.after(() => rmSync(local, { recursive: true, force: true }))
  const bin = join(local, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'ssh'), fakeSsh(root))
  chmodSync(join(bin, 'ssh'), 0o755)
  const { BROWSER_RELAY_AGENT: _, ...env } = process.env
  const cli = (home: string, ...args: string[]) =>
    new Promise<any>((resolve, reject) =>
      execFile(
        process.execPath,
        ['cli.js', ...args],
        {
          timeout: 20000,
          env: { ...env, HOME: home, PATH: bin + ':' + env.PATH },
        },
        (error, out, err) =>
          error
            ? reject(Error(err || error.message))
            : resolve(JSON.parse(out)),
      ),
    )
  assert.equal(
    (await cli(root, 'status', '--session', 'work')).identity,
    'work',
  )
  assert.deepEqual(
    (await cli(root, 'list')).map((s: { name: string }) => s.name),
    ['work'],
  )
  const far = await cli(local, 'status', '--session', 'work', '--ssh', 'desk')
  assert.equal(far.identity, 'work')
  // Nor does it count as an agent that named itself nothing.
  assert.deepEqual(grantStore(base).list().ungranted.unnamed, [])
})

test('an agent over SSH proves its lease to the browser host, and an old adapter there hears what to update', async (t) => {
  const { base, dir } = await core(t)
  grantStore(base).grant('claude-code', ['act', 'observe'], { days: 1 })
  asAgent(t)('claude-code')
  const root = dirname(base)
  const local = mkdtempSync('/tmp/br-near-')
  t.after(() => rmSync(local, { recursive: true, force: true }))
  const bin = join(local, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'ssh'), fakeSsh(root))
  chmodSync(join(bin, 'ssh'), 0o755)
  const env = {
    ...process.env,
    HOME: local,
    PATH: bin + ':' + process.env.PATH,
  }
  const stdout = await new Promise<string>((resolve, reject) =>
    execFile(
      process.execPath,
      ['cli.js', 'status', '--session', 'work', '--ssh', 'desk'],
      { timeout: 20000, env },
      (error, out, err) =>
        error ? reject(Error(err || error.message)) : resolve(out),
    ),
  )
  assert.equal(JSON.parse(stdout).identity, 'work')

  // An adapter from before grants, through the same kind of tunnel.
  const ctl = join(local, 'ctl')
  const near = join(local, 'old.sock')
  const tunnel = spawn(join(bin, 'ssh'), [
    '-S',
    ctl,
    '-L',
    near + ':' + join(dir, 'agent.sock'),
    'desk',
  ])
  t.after(() => tunnel.kill())
  for (let i = 0; i < 100 && !existsSync(ctl); i++) await sleep(50)
  const old = socket(near)
  await once(old, 'open')
  const said = new Promise<any>((resolve) =>
    old.on('message', (raw) => {
      const msg = JSON.parse(raw.toString())
      if (msg.id === 1) resolve(msg)
    }),
  )
  old.send(JSON.stringify({ id: 1, op: 'status', watch: true }))
  assert.match((await said).error, /Update Browser Relay on this machine/)
})

// latch's end of a lease channel: signs what is asked, for the agent named or,
// on a channel of its own, `own`. `asked` collects the requests.
function fakeLatch(own?: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const key = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url')
  const asked: any[] = []
  const set = { ttl: 600_000, refuse: '' }
  const answer = (stream: Duplex) => {
    stream.on('error', () => {})
    createInterface({ input: stream }).on('line', (line) => {
      const request = seam.decodeBytes('LeaseRequest', Buffer.from(line)) as any
      asked.push(request)
      const { request_id } = request
      if (set.refuse)
        return stream.write(
          JSON.stringify({ type: 'refused', request_id, reason: set.refuse }) +
            '\n',
        )
      const now = Date.now()
      const lease_id = 'l-' + asked.length
      const payload = Buffer.from(
        JSON.stringify({
          type: 'session_lease',
          lease_id,
          agent: own ?? request.agent,
          identities: request.identities ?? ['work'],
          scopes: request.scopes,
          session_key: request.session_key,
          issued_at_ms: now - 1000,
          expires_at_ms: now + set.ttl,
        }),
      )
      const type = 'session_lease' as never
      const sig = sign(
        null,
        seam.envelopeSigningInput(type, payload),
        privateKey,
      )
      stream.write(
        JSON.stringify({
          type: 'lease',
          request_id,
          capabilities: ['seam.core', 'seam.lease'],
          lease_id,
          expires_at_ms: now + set.ttl,
          lease: {
            payload_type: type,
            kid: seam.keyId(key),
            payload: seam.b64urlEncode(payload),
            sig: seam.b64urlEncode(sig),
          },
        }) + '\n',
      )
    })
  }
  return { key, asked, set, answer }
}

test('where latch decides, a client asks latch and nobody else', async (t) => {
  const { base, dir } = await core(t)
  grantStore(base).grant('claude-code', ['act', 'observe'], { days: 1 })
  asAgent(t)('claude-code')
  const home = mkdtempSync('/tmp/br-latch-home-')
  const before = process.env.LATCH_HOME
  process.env.LATCH_HOME = home
  t.after(() => {
    if (before === undefined) delete process.env.LATCH_HOME
    else process.env.LATCH_HOME = before
    rmSync(home, { recursive: true, force: true })
  })
  // Built-in grants cover this agent, beside this very socket.
  const latch = fakeLatch()
  const path = join(dir, 'latch.sock')
  const seen = await seamHost(t, path, latch.key, { provider: 'latch' })
  await assert.rejects(client(path), /latch is not running on this machine/)
  assert.equal(seen.length, 0, 'no built-in lease was offered')

  const server = createNetServer(latch.answer).listen(join(home, 'lease.sock'))
  t.after(() => server.close())
  await once(server, 'listening')
  latch.set.refuse = 'not_granted'
  await assert.rejects(client(path), /claude-code has no grant in latch/)
  latch.set.refuse = 'unavailable'
  await assert.rejects(client(path), /latch cannot issue a lease now/)
  latch.set.refuse = ''
  latch.asked.length = 0
  const c = await client(path)
  assert.equal(c.welcome?.agent, 'claude-code')
  c.close()
  assert.deepEqual(
    latch.asked.map((r) => r.agent),
    ['claude-code'],
  )
  // This host named no Identity, so neither does the request.
  assert.ok(!('identities' in latch.asked[0]))

  // One that does gets a lease for it, and each Identity its own.
  latch.asked.length = 0
  for (const [name, identity] of [
    ['one', 'jobs-one'],
    ['two', 'jobs-two'],
    ['bad', 'Jobs__two'],
  ]) {
    const to = join(dir, name + '.sock')
    await seamHost(t, to, latch.key, { provider: 'latch', identity })
    for (let i = 0; i < 2; i++) (await client(to)).close()
  }
  // The last is no Identity SEAM allows: the first lease, naming none, serves.
  assert.deepEqual(
    latch.asked.map((r) => r.identities),
    [['jobs-one'], ['jobs-two']],
  )
  latch.asked.length = 1

  // Without a grant, the person hears which command gives one.
  const ungranted = join(dir, 'ungranted.sock')
  const identity = 'jobs-three'
  await seamHost(t, ungranted, latch.key, { provider: 'latch', identity })
  latch.set.refuse = 'not_granted'
  await assert.rejects(
    client(ungranted),
    /run: latch browser grant claude-code --identity jobs-three --direct\. It replaces/,
  )
  latch.set.refuse = ''
  latch.asked.length = 1

  // A host without the header still gets a built-in one.
  const plain = join(dir, 'builtin.sock')
  await seamHost(t, plain, dir)
  ;(await client(plain)).close()
  assert.equal(latch.asked.length, 1)
})

test('over SSH, duplex or a direct route, an agent hears that latch is on the browser host', async (t) => {
  const { base, dir } = await core(t)
  asAgent(t)('claude-code')
  const root = dirname(base)
  const local = mkdtempSync('/tmp/br-near-')
  t.after(() => rmSync(local, { recursive: true, force: true }))
  const far = fakeLatch()
  const near = fakeLatch()
  const remote = join(base, 'far')
  mkdirSync(remote, { mode: 0o700 })
  const seen = await seamHost(t, join(remote, 'agent.sock'), far.key, {
    provider: 'latch',
    identity: 'far',
  })
  // As in a latch session, the browser host's own lease socket gives none.
  symlinkSync(join(dir, 'lease.sock'), join(remote, 'lease.sock'))
  const bin = join(local, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'ssh'), fakeSsh(root))
  chmodSync(join(bin, 'ssh'), 0o755)
  const latchHome = join(local, '.latch')
  mkdirSync(latchHome)
  // What a duplex leaves on the agent's computer.
  const published = join(local, '.browser-relay', 'mac')
  mkdirSync(published, { recursive: true, mode: 0o700 })
  writeFileSync(join(published, 'duplex'), 'token')
  symlinkSync(join(remote, 'agent.sock'), join(published, 'agent.sock'))
  // The device's end of a direct route.
  const ids = join(local, 'ids')
  mkdirSync(ids)
  const [server, device] = ['server', 'device'].map((n) => {
    createIdentity(join(ids, n), '127.0.0.1')
    return join(ids, n)
  })
  copyFileSync(join(device, 'cert.pem'), join(server, 'peer.pem'))
  copyFileSync(join(server, 'cert.pem'), join(device, 'peer.pem'))
  const probe = createNetServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address() as import('node:net').AddressInfo
  await new Promise((r) => probe.close(r))
  t.after(
    await share({
      host: '127.0.0.1',
      port,
      role: 'agent',
      session: 'far',
      dir: server,
      path: join(remote, 'agent.sock'),
      agents: ['claude-code'],
    }),
  )
  const env = {
    ...process.env,
    HOME: local,
    LATCH_HOME: latchHome,
    PATH: bin + ':' + process.env.PATH,
  }
  const status = (...args: string[]) =>
    new Promise<string>((resolve) =>
      execFile(
        process.execPath,
        ['cli.js', 'status', ...args],
        { timeout: 20000, env },
        (error, out, err) => resolve(error ? err : 'worked: ' + out),
      ),
    )
  const ways = [
    ['--session', 'far', '--ssh', 'desk'],
    ['--session', 'mac'],
    [
      ...['--session', 'far', '--direct', '127.0.0.1'],
      ...['--port', String(port), '--peer', device],
    ],
  ]
  const every = async (why: RegExp) => {
    for (const said of await Promise.all(ways.map((w) => status(...w)))) {
      assert.match(said, /on another computer.*run the agent there/)
      assert.match(said, why)
      assert.doesNotMatch(said, /latch browser grant|Start latch/)
    }
  }
  await every(/it is not running/)
  const latch = createNetServer(near.answer).listen(
    join(latchHome, 'lease.sock'),
  )
  t.after(() => latch.close())
  await once(latch, 'listening')
  near.set.refuse = 'not_granted'
  await every(/it has no grant that covers this browser/)
  near.set.refuse = 'unavailable'
  await every(/it cannot issue one now/)
  assert.equal(seen.length, 0)
  // This computer's latch gives a lease, which the browser host refuses.
  near.set.refuse = ''
  await every(/the browser does not accept its lease/)
  assert.equal(seen.length, ways.length)
  assert.equal(far.asked.length, 0)
})

// A client whose leases come from descriptor 3: connects once per line.
const FRONTED = `
import { createInterface } from 'node:readline'
import { spawnSync } from 'node:child_process'
import { client } from './client.js'
import { leaseChannel } from './lease.js'
import { useLeaseChannel } from './handshake.js'
const say = (o) => console.log(JSON.stringify(o))
useLeaseChannel(leaseChannel(3), () => { say({ ended: true }); process.exit(7) })
const probe = "try{console.log(require('fs').fstatSync(3).isSocket()?'open':'none')}catch{console.log('none')}"
say({ child: spawnSync(process.execPath, ['-e', probe], { encoding: 'utf8' }).stdout.trim() })
for await (const path of createInterface({ input: process.stdin }))
  await Promise.all([1, 2].map(() => client(path).then((c) => c))).then(
    (cs) => { say({ agent: cs[0].welcome.agent }); cs.map((c) => c.close()) },
    (e) => say({ error: e.message }))
`

test('an adapter latch started takes every lease from its descriptor', async (t) => {
  const { base, dir } = await core(t)
  grantStore(base).grant('claude-code', ['act', 'observe'], { days: 1 })
  const latch = fakeLatch('fronted-agent')
  const path = join(dir, 'latch.sock')
  const seen = await seamHost(t, path, latch.key, { provider: 'latch' })
  const builtin = join(dir, 'builtin.sock')
  await seamHost(t, builtin, fakeLatch().key)
  // Node's pipes to a child are Unix stream socket pairs.
  const child = spawn(
    process.execPath,
    ['--input-type=module', '-e', FRONTED],
    {
      cwd: import.meta.dirname,
      stdio: ['pipe', 'pipe', 'inherit', 'pipe'],
      env: { ...process.env, BROWSER_RELAY_AGENT: 'claude-code' },
    },
  )
  t.after(() => child.kill())
  const channel = child.stdio[3] as unknown as Duplex
  latch.answer(channel)
  const lines = createInterface({ input: child.stdout! })[
    Symbol.asyncIterator
  ]()
  const next = async () => JSON.parse((await lines.next()).value!)
  const connect = async (to: string) => {
    child.stdin!.write(to + '\n')
    return next()
  }
  assert.deepEqual(await next(), { child: 'none' })
  // Under a minute left, a lease is not used again: each connection asks.
  latch.set.ttl = 3000
  assert.deepEqual(await connect(path), { agent: 'fronted-agent' })
  assert.ok(latch.asked.length > 0)
  assert.ok(latch.asked.every((r) => !('agent' in r)))
  assert.equal(seen.length, 2)
  // Each request names the Identity of the session it is for.
  assert.ok(latch.asked.every((r) => !('identities' in r)))
  for (const identity of ['jobs-one', 'jobs-two']) {
    const to = join(dir, identity + '.sock')
    await seamHost(t, to, latch.key, { provider: 'latch', identity })
    const from = latch.asked.length
    assert.deepEqual(await connect(to), { agent: 'fronted-agent' })
    const asked = latch.asked.slice(from)
    assert.ok(asked.length > 0)
    assert.ok(asked.every((r) => r.identities.join() === identity))
  }
  // A host of the built-in provider gets the same lease, and refuses it.
  assert.match((await connect(builtin)).error, /auth\.unknown_key/)
  // If latch gives none, a grant there is not what is missing.
  for (const reason of ['not_granted', 'unavailable'] as const) {
    latch.set.refuse = reason
    assert.match((await connect(builtin)).error, /gives out its own grants, so a grant in latch will not help/)
  }
  assert.match((await connect(path)).error, /latch cannot issue a lease now/)
  latch.set.refuse = ''
  // On another computer too, and only one that takes latch's leases is said to.
  for (const [name, provider] of [['own', undefined], ['latches', 'latch']] as const) {
    const there = join(dir, name)
    mkdirSync(there)
    writeFileSync(join(there, 'duplex'), 'token')
    await seamHost(t, join(there, 'agent.sock'), fakeLatch().key, provider && { provider })
    const { error } = await connect(join(there, 'agent.sock'))
    if (provider) assert.match(error, /on another computer.*If this computer can reach that one over SSH/)
    else assert.match(error, /auth\.unknown_key/)
  }
  // Closed: no new connection, and it ends once its last lease has.
  const exited = once(child, 'exit')
  const at = Date.now()
  channel.destroy()
  await sleep(200)
  assert.match((await connect(path)).error, /latch closed the channel/)
  assert.deepEqual(await next(), { ended: true })
  assert.deepEqual((await exited)[0], 7)
  assert.ok(Date.now() - at > 1000, 'not before its lease ran out')
})

test('--lease-fd takes only a Unix stream socket, and only with mcp', async (t) => {
  const run = (args: string[], fd?: unknown) =>
    spawnSync(process.execPath, ['cli.js', ...args], {
      encoding: 'utf8',
      timeout: 20000,
      stdio: [
        'ignore',
        'pipe',
        'pipe',
        ...(fd === undefined ? [] : [fd]),
      ] as never,
    })
  assert.match(
    run(['status', '--lease-fd', '3']).stderr,
    /Use --lease-fd 3 with mcp/,
  )
  assert.match(
    run(['mcp', '--lease-fd', '4']).stderr,
    /Use --lease-fd 3 with mcp/,
  )
  const http = createServer().listen(0, '127.0.0.1')
  await once(http, 'listening')
  t.after(() => http.close())
  const tcp = connect((http.address() as { port: number }).port, '127.0.0.1')
  await once(tcp, 'connect')
  t.after(() => tcp.destroy())
  for (const fd of [undefined, 'ignore', (tcp as any)._handle.fd]) {
    const at = Date.now()
    const r = run(['mcp', '--lease-fd', '3'], fd)
    assert.equal(r.status, 1)
    assert.ok(Date.now() - at < 10000, 'it exits by itself')
    assert.match(r.stderr, /--lease-fd 3 is not a Unix stream socket/)
  }
})
