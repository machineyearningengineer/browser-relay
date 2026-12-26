// Several paired devices against a stand-in relay socket: no browser starts.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { WebSocket, WebSocketServer } from 'ws'
import { phoneViewer, viewer } from './view.js'
import { viewerDown } from './layout.js'
import { CLI_INVITE, deviceStore } from './devices.js'

test(
  'several devices pair, revoke one another, and pair again after losing all',
  { timeout: 30000 },
  async (t) => {
    const dir = mkdtempSync('/tmp/br-view-')
    const relay = createServer().listen(join(dir, 'viewer.sock'))
    const wss = new WebSocketServer({ server: relay })
    // What reached the relay: a revoked device must add nothing here.
    const got: string[] = []
    const from: unknown[] = []
    wss.on('connection', (ws, req) => {
      from.push(req.headers['x-browser-relay-device'])
      ws.on('message', (data) => got.push(data.toString()))
      ws.send(JSON.stringify({ mode: 'agent' }))
    })
    await once(relay, 'listening')
    const probe = createServer().listen(0, '127.0.0.1')
    await once(probe, 'listening')
    const port = (probe.address() as import('node:net').AddressInfo).port
    await new Promise((r) => probe.close(r))
    const origin = 'https://viewer.invalid'
    const ui = await viewer(join(dir, 'viewer.sock'), undefined, {
      origin,
      port,
      devices: dir,
    })
    const open: WebSocket[] = []
    t.after(() => {
      for (const ws of open) ws.terminate()
      ui.close()
      wss.close()
      relay.close()
      rmSync(dir, { recursive: true, force: true })
    })
    const store = deviceStore(dir)
    // A device: connects as the phone would through the HTTPS origin.
    async function device(secret: string) {
      const ws = new WebSocket('ws://127.0.0.1:' + port, {
        headers: { Host: 'viewer.invalid', Origin: origin },
      })
      open.push(ws)
      const seen: Record<string, unknown>[] = []
      ws.on('message', (data, binary) => {
        if (!binary) seen.push(JSON.parse(data.toString()))
      })
      const closed = once(ws, 'close').then(([code]) => code as number)
      await once(ws, 'open')
      ws.send(secret)
      const next = async (key: string) => {
        for (;;) {
          const hit = seen.find((m) => key in m)
          if (hit) return (seen.splice(seen.indexOf(hit), 1), hit)
          await new Promise((r) => setTimeout(r, 20))
        }
      }
      return { ws, closed, next }
    }

    // This host: the token from the page it opens, through the loopback address.
    const local = new WebSocket('ws://127.0.0.1:' + port, {
      headers: { Origin: 'http://127.0.0.1:' + port },
    })
    open.push(local)
    const localSeen: Record<string, unknown>[] = []
    local.on('message', (data, binary) => {
      if (!binary) localSeen.push(JSON.parse(data.toString()))
    })
    await once(local, 'open')
    local.send(/#([0-9a-f]+)/.exec(readFileSync(ui.file, 'utf8'))![1])
    while (!localSeen.some((m) => 'mode' in m))
      await new Promise((r) => setTimeout(r, 20))
    // Revoke all from this host cuts every device and its browser connection.
    const relayClosed = () =>
      new Promise<void>((r) =>
        wss.once('connection', (ws) => ws.once('close', () => r())),
      )
    const zWired = relayClosed()
    const z = await device(store.invite(CLI_INVITE))
    await z.next('mode')
    local.send('revoke')
    assert.equal(await z.closed, 4003)
    await zWired
    assert.equal(store.list().length, 0)
    assert.equal(local.readyState, WebSocket.OPEN)

    // One with no token, as a link to a step opens on a phone not paired yet:
    // the page tells it to pair.
    assert.equal(await (await device('')).closed, 4003)

    const invite = store.invite(CLI_INVITE)
    const a = await device(invite)
    const aToken = (await a.next('paired')).paired as string
    const aId = (await a.next('device')).device as string
    await a.next('mode')
    // The relay hears which device each is for, and that this host is none.
    assert.equal(from[0], 'viewer')
    assert.equal(from.at(-1), aId)
    // The invite was spent.
    assert.equal(await (await device(invite)).closed, 4003)

    const b = await device(store.invite(CLI_INVITE))
    const bId = (await b.next('device')).device as string
    await b.next('mode')
    b.ws.send('devices')
    const listed = await b.next('devices')
    assert.deepEqual(
      (listed.devices as { id: string }[]).map((d) => d.id).sort(),
      [aId, bId].sort(),
    )
    assert.equal(listed.you, bId)
    assert.equal(a.ws.readyState, WebSocket.OPEN, 'pairing B kept A')

    // A paired device cannot invite.
    b.ws.send('pair')
    b.ws.send('devices')
    await b.next('devices')
    assert.equal(store.list().length, 2)

    // B revokes A: A is dropped at once and its token no longer works.
    b.ws.send('revoke ' + aId)
    assert.equal(await a.closed, 4003)
    assert.equal(await (await device(aToken)).closed, 4003)
    const gone = await b.next('removed')
    assert.deepEqual([gone.removed, gone.latch], [aId, false])

    // The host revokes B from another process: B's next command is refused and
    // never reaches the browser; without one, B is dropped at its next ping.
    store.revoke(bId)
    // It had a question on screen: its yes must not count either.
    b.ws.send(JSON.stringify({ op: 'answer', epoch: 'b', step: 's', approve: true }))
    b.ws.send(JSON.stringify({ op: 'take', epoch: 'b' }))
    assert.equal(await b.closed, 4003)
    await new Promise((r) => setTimeout(r, 100))
    assert.ok(!got.some((m) => m.includes('"epoch":"b"')))

    // Recovery: with every device gone, a new invite pairs again.
    assert.equal(store.list().length, 0)
    const c = await device(store.invite(CLI_INVITE))
    await c.next('paired')
    const cId = (await c.next('device')).device as string
    await c.next('mode')
    assert.equal(store.list().length, 1)

    // A device that revokes itself can do nothing more, even before it closes.
    const d = await device(store.invite(CLI_INVITE))
    const dId = (await d.next('device')).device as string
    await d.next('mode')
    c.ws.send('revoke ' + cId)
    c.ws.send('revoke ' + dId)
    c.ws.send(JSON.stringify({ op: 'take', epoch: 'c' }))
    assert.equal(await c.closed, 4003)
    await new Promise((r) => setTimeout(r, 100))
    assert.deepEqual(
      store.list().map((x) => x.id),
      [dId],
    )
    assert.ok(!got.some((m) => m.includes('"epoch":"c"')))
    assert.equal(d.ws.readyState, WebSocket.OPEN)

    // Where latch decides, even by a setting nobody can read, the page is told.
    writeFileSync(join(dir, 'provider.json'), '')
    local.send('revoke ' + dId)
    assert.equal(await d.closed, 4003)
    while (!localSeen.some((m) => m.removed === dId))
      await new Promise((r) => setTimeout(r, 20))
    assert.equal(localSeen.find((m) => m.removed === dId)!.latch, true)
  },
)

test('the service waits for its phone viewer port, says so, and gives up when stopped', { timeout: 20000 }, async (t) => {
  const dir = mkdtempSync('/tmp/br-view-')
  const taken = createServer().listen(0, '127.0.0.1')
  await once(taken, 'listening')
  const { port } = taken.address() as import('node:net').AddressInfo
  const origin = 'https://viewer.invalid'
  const answers = () =>
    fetch(`http://127.0.0.1:${port}/`).then((r) => r.ok, () => false)
  t.after(() => {
    taken.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const first = await phoneViewer(dir, { origin, port }, 20)
  const second = await phoneViewer(dir, { origin, port }, 20)
  assert.match(viewerDown(dir)!, new RegExp(`port ${port} is in use`))
  second()
  assert.equal(viewerDown(dir), undefined)
  // What up writes while it waits stands.
  writeFileSync(join(dir, 'viewer.down'), 'its settings changed')
  await new Promise((r) => taken.close(r))
  while (!(await answers())) await new Promise((r) => setTimeout(r, 20))
  assert.equal(viewerDown(dir), 'its settings changed')
  first()
  // Neither the stopped one nor the closed one listens afterwards.
  await new Promise((r) => setTimeout(r, 500))
  assert.equal(await answers(), false)
  // Settings that can never work still stop the service.
  await assert.rejects(phoneViewer(dir, { origin: 'http://viewer.invalid', port }), /exact HTTPS origin/)
  assert.equal(viewerDown(dir), undefined)
})

test('the service goes on when it cannot record that its phone viewer is down', { timeout: 20000 }, async (t) => {
  const taken = createServer().listen(0, '127.0.0.1')
  await once(taken, 'listening')
  t.after(() => taken.close())
  const { port } = taken.address() as import('node:net').AddressInfo
  // A directory that is not there: nothing can be written in it.
  const stop = await phoneViewer('/tmp/br-view-missing', { origin: 'https://viewer.invalid', port }, 20)
  stop()
})

test('a viewer that cannot finish starting frees its port', { timeout: 20000 }, async (t) => {
  const dir = mkdtempSync('/tmp/br-view-')
  const free = createServer().listen(0, '127.0.0.1')
  await once(free, 'listening')
  const { port } = free.address() as import('node:net').AddressInfo
  await new Promise((r) => free.close(r))
  const old = process.env.TMPDIR
  t.after(() => {
    if (old === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = old
    rmSync(dir, { recursive: true, force: true })
  })
  process.env.TMPDIR = join(dir, 'missing')
  await assert.rejects(phoneViewer(dir, { origin: 'https://viewer.invalid', port }), /ENOENT/)
  await assert.rejects(fetch(`http://127.0.0.1:${port}/`))
})

test('a viewer with a phone address drops links made before it and keeps devices', async () => {
  const dir = mkdtempSync('/tmp/br-view-')
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address() as import('node:net').AddressInfo
  await new Promise((r) => probe.close(r))
  const store = deviceStore(dir)
  const start = () => phoneViewer(dir, { origin: 'https://viewer.invalid', port })
  try {
    const device = store.redeem(store.invite(CLI_INVITE))!
    const before = store.invite(CLI_INVITE)
    let close = await start()
    try {
      assert.equal(store.redeem(before), undefined)
      assert.equal(store.check(device.token), device.id)
      assert.ok(store.redeem(store.invite(CLI_INVITE)))
    } finally {
      close()
    }
    // A damaged file lets no one in, and does not keep the viewer from starting.
    writeFileSync(join(dir, 'devices.json'), '{"devices": 1}')
    close = await start()
    close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
