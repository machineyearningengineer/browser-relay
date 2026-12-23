import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  copyFileSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { serve } from './relay.js'
import { client } from './client.js'
import { share, direct, identity as createIdentity } from './direct.js'
import { grantTestAgent } from './testing.js'

function identity(base, name) {
  const dir = join(base, name)
  createIdentity(dir, '127.0.0.1')
  return dir
}
function pin(dir, peer) {
  copyFileSync(join(peer, 'cert.pem'), join(dir, 'peer.pem'))
}
test(
  'direct mTLS checks both peers, role and session, then releases the connection',
  { timeout: 18000 },
  async (t) => {
    const base = mkdtempSync('/tmp/br-direct-')
    const host = '127.0.0.1'
    const probe = createServer().listen(0, host)
    await once(probe, 'listening')
    const port = (probe.address() as import('node:net').AddressInfo).port
    await new Promise((resolve) => probe.close(resolve))
    const server = identity(base, 'server'),
      device = identity(base, 'device'),
      other = identity(base, 'other')
    assert.throws(() => identity(base, 'server'), /EEXIST/)
    assert.throws(
      () => createIdentity(join(base, 'invalid'), '0.0.0.0'),
      /private/,
    )
    pin(server, device)
    pin(device, server)
    pin(other, server)
    const cleanup: Array<() => unknown> = []
    t.after(async () => {
      for (const f of cleanup.reverse()) await f()
      rmSync(base, { recursive: true, force: true })
    })
    cleanup.push(await serve(base))
    const opts = { host, port, role: 'agent', session: 'test' }
    const source = { ...opts, dir: server, path: join(base, 'agent.sock') }
    const stopShare = await share(source)
    cleanup.push(stopShare)
    let count = 0
    async function open(dir, override = {}) {
      const path = join(base, 'p' + ++count + '.sock')
      cleanup.push(await direct({ ...opts, dir, path, ...override }))
      return client(path)
    }
    await assert.rejects(open(other))
    await assert.rejects(open(device, { role: 'viewer' }))
    await assert.rejects(open(device, { session: 'different' }))
    pin(device, other)
    await assert.rejects(open(device))
    pin(device, server)
    const c = await open(device)
    cleanup.push(c.close)
    const s = await c.call({ op: 'status' })
    assert.equal(s.engine, 'shell')
    assert.equal(
      (await c.call({ op: 'inspect', epoch: s.epoch })).tabs!.length,
      1,
    )
    stopShare()
    const path = join(base, 'reverse.sock')
    cleanup.push(await direct({ ...opts, dir: device, path, inbound: true }))
    const end = await share({ ...source, outbound: true })
    cleanup.push(end)
    const first = await client(path)
    const second = await client(path)
    cleanup.push(first.close, second.close)
    for (const peer of [first, second])
      assert.equal((await peer.call({ op: 'status' })).engine, 'shell')
    end()
    await new Promise((resolve) => setTimeout(resolve, 40))
    await assert.rejects(first.call({ op: 'status' }), /Disconnected/)
    cleanup.push(await share({ ...source, outbound: true }))
    const reconnected = await client(path)
    cleanup.push(reconnected.close)
    assert.equal((await reconnected.call({ op: 'status' })).engine, 'shell')
  },
)
test(
  'automatic selection, engine restart, persistent storage and capacity',
  { timeout: 25000 },
  async (t) => {
    const home = mkdtempSync('/tmp/br-engine-'),
      base = join(home, '.browser-relay')
    const jobs = join(base, 'jobs-check'),
      light = join(base, 'light')
    for (const dir of [jobs, light]) mkdirSync(dir, { recursive: true })
    writeFileSync(join(base, 'max-sessions'), '1')
    grantTestAgent(base)
    const site = createServer((req, res) =>
      res.writeHead(200, {
        'Content-Type': 'text/html',
        'Set-Cookie':
          'preference=blue; Max-Age=1800; HttpOnly; SameSite=Strict; Path=/',
      })
        .end(`<h1>Fresh document</h1><p>${req.headers.cookie?.includes('preference=blue') ? 'Cookie retained' : 'No cookie'}</p><input placeholder="Draft"><script>
 if(localStorage.test==='kept') document.querySelector('h1').textContent='Stored preference'
 localStorage.test='kept'
 </script>`),
    ).listen(0, '127.0.0.1')
    await once(site, 'listening')
    t.after(() => {
      site.close()
      rmSync(home, { recursive: true, force: true })
    })
    async function run(dir, engine, expected, first = false) {
      const stop = await serve(dir, { engine })
      let c
      try {
        c = await client(join(dir, 'agent.sock'))
        let s = await c.call({ op: 'status' })
        assert.equal(s.slot, 1)
        assert.equal(s.engine, expected)
        if (dir === jobs) {
          const attempt = await serve(light).catch(() => null)
          if (attempt) {
            await attempt()
            assert.fail('Slot overflow')
          }
          return
        }
        const call = async (op, args = {}) =>
          (s = await c.call({
            op,
            epoch: s.epoch,
            ticket: s.last?.next,
            ...args,
          }))
        await call('inspect')
        await call('goto', {
          url:
            'http://127.0.0.1:' +
            (site.address() as import('node:net').AddressInfo).port,
        })
        const { tree } = await call('inspect')
        assert.match(tree, first ? /Fresh document/ : /Stored preference/)
        assert.match(tree, first ? /No cookie/ : /Cookie retained/)
        assert.doesNotMatch(tree, /not persisted/)
        if (first)
          await call('fill', { selector: 'input', text: 'not persisted' })
      } finally {
        c?.close()
        await stop()
      }
    }
    await run(jobs, 'auto', 'full')
    await run(light, 'auto', 'shell', true)
    await run(light, 'auto', 'shell')
    if (process.platform === 'darwin') {
      await assert.rejects(serve(light, { engine: 'full' }), /failed to start/)
      await run(light, 'auto', 'shell')
      return
    }
    await run(light, 'full', 'full')
    await run(light, 'auto', 'full')
    await run(light, 'shell', 'shell')
  },
)
