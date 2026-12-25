// The way in for a person's extension: who may connect, and that strangers
// never keep out a paired device.
import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { createServer as listen, type AddressInfo } from 'node:net'
import { join } from 'node:path'
import { WebSocket } from 'ws'
import { bridge } from './bridge.js'

const ORIGIN = 'chrome-extension://' + 'a'.repeat(32)

test('strangers never keep out a paired device', { timeout: 30000 }, async (t) => {
  const dir = mkdtempSync('/tmp/br-bridge-')
  // The core: it knows whoever says `paired`, and hears the rest out.
  const heard: string[] = []
  const core = listen((socket) => {
    socket.on('close', () => core.emit('gone'))
    socket.on('error', () => {})
    socket.setEncoding('utf8').on('data', (text: string) => {
      heard.push(text)
      if (/paired|removed/.test(text)) socket.write('{"reply":1}\n')
      if (text.includes('removed')) socket.end()
    })
  }).listen(join(dir, 'sync.sock'))
  const door = bridge(dir)
  const server = createServer().listen(0, '127.0.0.1')
  server.on('upgrade', (req, stream, head) => {
    if (!door.take(req, stream, head, true)) stream.destroy()
  })
  await Promise.all([once(core, 'listening'), once(server, 'listening')])
  t.after(() => {
    for (const c of door.clients) c.terminate()
    server.close()
    core.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const { port } = server.address() as AddressInfo
  const open = async (path = '/sync', origin = ORIGIN) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { origin })
    ws.on('error', () => {})
    const opened = await new Promise<boolean>((r) => ws.on('open', () => r(true)).on('close', () => r(false)))
    return opened ? ws : false
  }
  const device = async () => {
    const ws = await open()
    assert.ok(ws)
    ws.send('paired')
    const [line] = await once(ws, 'message')
    assert.equal(String(line), '{"reply":1}')
    return ws
  }

  // No page, and no other address.
  assert.equal(await open('/sync', 'https://shop.example'), false)
  assert.equal(await open('/other'), false)

  // One that was removed hears so and takes no device's place, even if it does
  // not answer the goodbye.
  for (let i = 0; i < 8; i++) {
    const gone = await open()
    assert.ok(gone)
    gone.pause()
    gone.send('removed')
    await once(core, 'gone')
  }
  const mine = await device()
  const strangers: unknown[] = []
  for (let i = 0; i < 20; i++) strangers.push(await open(i % 2 ? '/pair' : '/sync'))
  assert.ok(strangers.every(Boolean), 'the newest goes before the oldest')
  assert.equal(door.clients.size, 8)
  // A device gets in past them, and the one that was in stays.
  const other = await device()
  assert.deepEqual([mine.readyState, other.readyState], [WebSocket.OPEN, WebSocket.OPEN])
  // One message is one line, so none can carry two.
  mine.send('paired\npaired')
  await once(mine, 'close')
  assert.ok(!heard.some((h) => h.includes('paired\npaired')))
  // A device's own connections are limited too.
  for (let i = 0; i < 7; i++) await device()
  assert.equal(await open(), false)
})
