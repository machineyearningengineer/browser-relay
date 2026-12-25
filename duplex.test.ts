import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocketServer } from 'ws'
import { serve } from './relay.js'
import { client, mcp } from './client.js'
import { grantStore } from './grants.js'
import { LeaseRefused, leaseFromSocket, sessionKey } from './lease.js'
import { openRoutes, routeNotices } from './layout.js'
import { createInterface } from 'node:readline'
import { TEST_AGENT, grantTestAgent } from './testing.js'

// Stands in for ssh: commands run against REMOTE_HOME, -R and -L forward Unix sockets.
const fakeSsh = `#!${process.execPath}
import { spawnSync } from 'node:child_process'
import { connect, createServer } from 'node:net'
import { existsSync, writeFileSync } from 'node:fs'
const args = process.argv.slice(2), rest = [], forwards = []
let control
for (let i = 0; i < args.length; i++) {
  if (['-o', '-i'].includes(args[i])) i++
  else if (args[i] === '-S') control = args[++i]
  // Each forward listens on its first path and connects to its second.
  else if (args[i] === '-R') forwards.push(args[++i].split(':'))
  else if (args[i] === '-L') forwards.push(args[++i].split(':'))
  else if (!args[i].startsWith('-')) rest.push(args[i])
}
if (forwards.length && process.env.FAIL_FORWARD) {
  process.exit(255)
} else if (forwards.length) {
  if (process.env.TUNNEL_PID) writeFileSync(process.env.TUNNEL_PID, String(process.pid))
  let left = forwards.length
  for (const [listen, to] of forwards)
    createServer((s) => {
      const out = connect(to)
      out.on('error', () => s.destroy())
      s.on('error', () => out.destroy())
      s.pipe(out).pipe(s)
    }).listen(listen, () => --left || writeFileSync(control, ''))
  process.on('SIGTERM', () => process.exit())
} else if (process.env.OFFLINE && existsSync(process.env.OFFLINE)) {
  process.exit(255)
} else {
  const r = spawnSync('sh', ['-c', rest[1]], {
    env: { ...process.env, HOME: process.env.REMOTE_HOME },
    stdio: 'inherit',
  })
  process.exit(r.status ?? 1)
}
`

function duplex(env: NodeJS.ProcessEnv, session: string, ...more: string[]) {
  const cli = fileURLToPath(new URL('./cli.js', import.meta.url))
  const child = spawn(
    process.execPath,
    [cli, 'duplex', '--session', session, '--ssh', 'desk', ...more],
    { env, stdio: ['ignore', 'ignore', 'pipe'] },
  )
  let err = ''
  child.stderr.setEncoding('utf8').on('data', (d) => (err += d))
  return {
    child,
    ready: async () => {
      while (!err.includes('Remote agent command'))
        await Promise.race([
          once(child.stderr, 'data'),
          once(child, 'exit').then(() => {
            throw Error(err)
          }),
        ])
      return err
    },
    exit: async () => {
      await once(child, 'exit')
      return err
    },
  }
}

test(
  'duplex publishes a named identity, replaces its own stale socket and never a remote browser',
  { timeout: 30000 },
  async (t) => {
    const root = mkdtempSync('/tmp/br-dx-')
    // Stop the tunnel and the browser first, so neither writes into root after it goes.
    let run: ReturnType<typeof duplex> | undefined
    let stop: (() => unknown) | undefined
    t.after(async () => {
      if (run?.child.kill('SIGTERM')) await once(run.child, 'exit')
      await stop?.()
      rmSync(root, { recursive: true, force: true })
    })
    const [local, remote, bin] = ['l', 'r', 'b'].map((d) => join(root, d))
    for (const d of [local, remote, bin]) mkdirSync(d)
    writeFileSync(join(bin, 'ssh'), fakeSsh)
    chmodSync(join(bin, 'ssh'), 0o755)
    const env = {
      ...process.env,
      HOME: local,
      REMOTE_HOME: remote,
      PATH: bin + ':' + process.env.PATH,
    }
    mkdirSync(join(local, '.browser-relay', 'mac'), { recursive: true })
    grantTestAgent(join(local, '.browser-relay'))
    stop = await serve(join(local, '.browser-relay', 'mac'))

    // A tunnel that dropped left its socket and marker behind.
    const named = join(remote, '.browser-relay', 'mac')
    mkdirSync(named, { recursive: true })
    writeFileSync(join(named, 'duplex'), '')
    writeFileSync(join(named, 'agent.sock'), '')
    writeFileSync(join(named, 'lease.sock'), '')
    run = duplex(env, 'mac', '--agent', 'remote-agent', '--agent', TEST_AGENT)
    assert.match(await run.ready(), /browser-relay mcp --session mac\n/)
    const c = await client(join(named, 'agent.sock'))
    const status = await c.call({ op: 'status' })
    assert.equal(status.identity, 'mac')
    assert.equal(status.protocol, 1)
    c.close()
    // On the agent host, a person's list and doctor leave this browser alone
    // and say so: asking without a name would count as a nameless client.
    const cli = fileURLToPath(new URL('./cli.js', import.meta.url))
    const ask = (command: string, agent?: string) => {
      const { BROWSER_RELAY_AGENT: _, ...rest } = process.env
      return new Promise<string[]>((resolve) =>
        execFile(
          process.execPath,
          [cli, command],
          {
            timeout: 20000,
            env: { ...rest, HOME: remote, ...(agent && { BROWSER_RELAY_AGENT: agent }) },
          },
          (_, out, err) => resolve([out, err]),
        ),
      )
    }
    const skipped = /Session mac: its browser is on another host, not checked/
    const [listed, note] = await ask('list')
    assert.deepEqual(JSON.parse(listed), [])
    assert.match(note, skipped)
    assert.match((await ask('doctor'))[0], skipped)
    assert.deepEqual(
      grantStore(join(local, '.browser-relay')).list().ungranted.unnamed,
      [],
    )
    // A granted agent's list still finds it.
    const [found, quiet] = await ask('list', TEST_AGENT)
    assert.deepEqual(
      JSON.parse(found).map((s: { name: string }) => s.name),
      ['mac'],
    )
    assert.equal(quiet, '')
    assert.deepEqual(
      openRoutes(join(local, '.browser-relay')).map((r) => [r.session, r.agents]),
      [['mac', ['remote-agent', TEST_AGENT]]],
    )
    // The agent host asks the browser host for its lease beside the socket,
    // only for the agents the route names.
    const store = grantStore(join(local, '.browser-relay'))
    store.grant('remote-agent', ['act'], { days: 1 })
    store.grant('host-only', ['act', 'observe'], { days: 1 })
    const lease = (agent: string) =>
      leaseFromSocket(
        join(named, 'lease.sock'),
        sessionKey(),
        { agent, scopes: ['act'] },
        '0.0.0',
      )
    assert.match((await lease('remote-agent')).leaseId, /^lease-/)
    await assert.rejects(
      lease('host-only'),
      (e) => e instanceof LeaseRefused && e.reason === 'not_granted',
    )
    run.child.kill('SIGTERM')
    await run.exit()
    assert.ok(!existsSync(named), 'the remote session is removed on exit')

    // The remote host's own browser keeps its name.
    const own = join(remote, '.browser-relay', 'jobs')
    mkdirSync(join(own, 'profile'), { recursive: true })
    mkdirSync(join(local, '.browser-relay', 'jobs'))
    writeFileSync(join(local, '.browser-relay', 'jobs', 'agent.sock'), '')
    const refused = duplex(env, 'jobs')
    assert.match(await refused.exit(), /Could not reserve jobs/)
    assert.ok(existsSync(join(own, 'profile')))

    // Naming no agent, the route carries no lease socket, and grants says so
    // until it stops.
    run = duplex(env, 'mac')
    await run.ready()
    assert.ok(existsSync(join(named, 'agent.sock')))
    assert.ok(!existsSync(join(named, 'lease.sock')))
    // The browser host checks grants, so an agent there is told why (one
    // with no lease cached from the named route above).
    process.env.BROWSER_RELAY_AGENT = 'remote-agent'
    try {
      await assert.rejects(
        client(join(named, 'agent.sock')),
        /no lease reaches this machine.*must name it too: --agent remote-agent/,
      )
    } finally {
      process.env.BROWSER_RELAY_AGENT = TEST_AGENT
    }
    const [notice] = routeNotices(openRoutes(join(local, '.browser-relay')))
    assert.match(
      notice,
      /^browser-relay duplex --session mac --ssh desk \(pid \d+\) names no agent.*Restart it naming each: browser-relay duplex --session mac --ssh desk --agent NAME$/,
    )
    run.child.kill('SIGTERM')
    await run.exit()
    assert.deepEqual(openRoutes(join(local, '.browser-relay')), [])
  },
)

test(
  'a duplex run cleans up only what it still holds',
  { timeout: 30000 },
  async (t) => {
    const root = mkdtempSync('/tmp/br-ov-')
    const runs: ReturnType<typeof duplex>[] = []
    let stop: (() => unknown) | undefined
    t.after(async () => {
      for (const { child } of runs)
        if (child.exitCode === null && child.kill('SIGTERM'))
          await once(child, 'exit')
      await stop?.()
      rmSync(root, { recursive: true, force: true })
    })
    const [local, remote, bin] = ['l', 'r', 'b'].map((d) => join(root, d))
    for (const d of [local, remote, bin]) mkdirSync(d)
    writeFileSync(join(bin, 'ssh'), fakeSsh)
    chmodSync(join(bin, 'ssh'), 0o755)
    const start = (more = {}) => {
      const env = {
        ...process.env,
        HOME: local,
        REMOTE_HOME: remote,
        PATH: bin + ':' + process.env.PATH,
        ...more,
      }
      const run = duplex(env, 'mac', '--agent', TEST_AGENT)
      runs.push(run)
      return run
    }
    mkdirSync(join(local, '.browser-relay', 'mac'), { recursive: true })
    grantTestAgent(join(local, '.browser-relay'))
    stop = await serve(join(local, '.browser-relay', 'mac'))
    const named = join(remote, '.browser-relay', 'mac')

    // A supervisor starts the replacement before the old run has cleaned up.
    const older = start()
    await older.ready()
    const newer = start()
    await newer.ready()
    older.child.kill('SIGTERM')
    await older.exit()
    for (const file of ['duplex', 'agent.sock', 'lease.sock'])
      assert.ok(existsSync(join(named, file)), `the newer run keeps ${file}`)
    const c = await client(join(named, 'agent.sock'))
    assert.equal((await c.call({ op: 'status' })).identity, 'mac')
    c.close()
    newer.child.kill('SIGTERM')
    await newer.exit()
    assert.ok(!existsSync(named), 'the last run removes the session')

    // A failed start removes its own reservation, never one made since.
    const failed = start({ FAIL_FORWARD: '1' })
    assert.match(await failed.exit(), /SSH forwarding failed/)
    assert.ok(!existsSync(named), 'a failed start leaves nothing behind')
    // Here the newer run reserves between the check and the move.
    writeFileSync(
      join(bin, 'mv'),
      '#!/bin/sh\necho newer > "$1" && echo > agent.sock && exec /bin/mv "$@"\n',
    )
    chmodSync(join(bin, 'mv'), 0o755)
    await start({ FAIL_FORWARD: '1' }).exit()
    assert.deepEqual(readdirSync(named).sort(), ['agent.sock', 'duplex'])
    assert.equal(readFileSync(join(named, 'duplex'), 'utf8'), 'newer\n')
  },
)

test('MCP refuses a browser host on another protocol', async (t) => {
  const root = mkdtempSync('/tmp/br-pv-')
  const path = join(root, 'agent.sock')
  const http = createServer().listen(path)
  const wss = new WebSocketServer({ server: http })
  wss.on('connection', (ws) =>
    ws.on('message', (raw) => {
      const { id } = JSON.parse(raw.toString())
      ws.send(JSON.stringify({ id, result: { protocol: 2, operations: [] } }))
    }),
  )
  t.after(() => {
    wss.close()
    http.close()
    rmSync(root, { recursive: true, force: true })
  })
  await once(http, 'listening')
  await assert.rejects(mcp(path), /versions differ/)
})

// A browser stand-in: answers status as the named Identity and counts connections.
async function fakeBrowser(path: string, identity: string) {
  const http = createServer().listen(path)
  const wss = new WebSocketServer({ server: http })
  const seen = { connections: 0 }
  wss.on('connection', (ws) => {
    seen.connections++
    ws.on('message', (raw) => {
      const { id } = JSON.parse(raw.toString())
      ws.send(
        JSON.stringify({
          id,
          result: { identity, protocol: 1, mode: 'agent', operations: [] },
        }),
      )
    })
  })
  await once(http, 'listening')
  return {
    seen,
    close: () => {
      for (const ws of wss.clients) ws.terminate()
      wss.close()
      http.close()
    },
  }
}

test(
  'an offline pinned host fails closed and never falls back to another browser',
  { timeout: 30000 },
  async (t) => {
    const root = mkdtempSync('/tmp/br-pin-')
    const [local, remote, bin] = ['l', 'r', 'b'].map((d) => join(root, d))
    const pid = join(root, 'tunnel.pid'),
      offline = join(root, 'offline')
    const stops: (() => unknown)[] = []
    t.after(async () => {
      for (const stop of stops.reverse()) await stop()
      rmSync(root, { recursive: true, force: true })
    })
    for (const d of [local, remote, bin]) mkdirSync(d)
    writeFileSync(join(bin, 'ssh'), fakeSsh)
    chmodSync(join(bin, 'ssh'), 0o755)
    const env = {
      ...process.env,
      HOME: local,
      REMOTE_HOME: remote,
      PATH: bin + ':' + process.env.PATH,
      TUNNEL_PID: pid,
      OFFLINE: offline,
    }
    // The browser host's Identity, and the agent host's own default browser: the
    // fallback a pinned agent must never reach.
    mkdirSync(join(local, '.browser-relay', 'mac'), { recursive: true })
    mkdirSync(join(remote, '.browser-relay', 'default'), { recursive: true })
    const pinned = await fakeBrowser(
      join(local, '.browser-relay', 'mac', 'agent.sock'),
      'mac',
    )
    const fallback = await fakeBrowser(
      join(remote, '.browser-relay', 'default', 'agent.sock'),
      'default',
    )
    stops.push(pinned.close, fallback.close)
    const run = duplex(env, 'mac')
    stops.push(async () => {
      if (run.child.exitCode === null && run.child.kill('SIGTERM'))
        await once(run.child, 'exit')
    })
    await run.ready()

    // The agent host's MCP server, pinned to mac.
    const cli = fileURLToPath(new URL('./cli.js', import.meta.url))
    const agent = spawn(process.execPath, [cli, 'mcp', '--session', 'mac'], {
      env: { ...process.env, HOME: remote },
      stdio: ['pipe', 'pipe', 'inherit'],
    })
    stops.push(async () => {
      if (agent.exitCode === null && agent.kill('SIGTERM'))
        await once(agent, 'exit')
    })
    const replies = createInterface({ input: agent.stdout })[
      Symbol.asyncIterator
    ]()
    let id = 0
    const call = async (method: string, params: object = {}) => {
      agent.stdin.write(
        JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n',
      )
      for (;;) {
        const { value, done } = await replies.next()
        if (done) throw Error('MCP server exited')
        const msg = JSON.parse(value)
        if (msg.id === id) return msg.result
      }
    }
    await call('initialize')
    const status = () =>
      call('tools/call', { name: 'get_status', arguments: {} })
    assert.match((await status()).content[0].text, /"identity":"mac"/)

    // The network drops: the tunnel dies, and the duplex cannot reach the host to clean up.
    writeFileSync(offline, '')
    process.kill(Number(readFileSync(pid, 'utf8')), 'SIGKILL')
    await run.exit()
    assert.ok(
      existsSync(join(remote, '.browser-relay', 'mac', 'agent.sock')),
      'the stale socket stays, as after a real outage',
    )
    const after = await status()
    assert.equal(after.isError, true)
    assert.match(after.content[0].text, /not running for this session/)
    assert.equal(fallback.seen.connections, 0)
  },
)
