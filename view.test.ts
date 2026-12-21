// Several paired devices against a stand-in relay socket: no browser starts.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { WebSocket, WebSocketServer } from 'ws'
import { viewer } from './view.js'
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
    wss.on('connection', (ws) => {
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

    const invite = store.invite(CLI_INVITE)
    const a = await device(invite)
    const aToken = (await a.next('paired')).paired as string
    const aId = (await a.next('device')).device as string
    await a.next('mode')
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

    // The host revokes B from another process: B's next command is refused and
    // never reaches the browser; without one, B is dropped at its next ping.
    store.revoke(bId)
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
  },
)
