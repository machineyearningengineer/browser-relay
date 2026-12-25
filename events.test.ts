import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { serve } from './relay.js'
import { socket } from './client.js'
import { eventChannel } from './events.js'

const name = 'browser.control'
// Any tag SEAM accepts, not only a UUID.
const acpSession = 'acp:session-41'
const key = 'io.modelcontextprotocol/subscriptionId'
const version = 'io.modelcontextprotocol/protocolVersion'
function connection(path, t) {
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      'import {mcp} from "./client.js"; await mcp(process.argv[1])',
      path,
    ],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  )
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const exit = once(child, 'exit')
  const close = async () => {
    child.stdin.end()
    await exit
  }
  t.after(close)
  return {
    close,
    send(id, method, params = {}, meta = {}) {
      child.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          method,
          params: { ...params, _meta: { ...meta, [version]: '2026-07-28' } },
        }) + '\n',
      )
    },
    async next() {
      const row = await lines.next()
      assert.ok(!row.done)
      return JSON.parse(row.value)
    },
  }
}
test(
  'stdio events survive MCP reconnect, never claim control and work while a tool waits',
  { timeout: 20000 },
  async (t) => {
    const dir = mkdtempSync('/tmp/br-events-')
    const stop = await serve(dir)
    const viewer = socket(join(dir, 'viewer.sock'))
    t.after(async () => {
      viewer.terminate()
      await stop()
      rmSync(dir, { recursive: true, force: true })
    })
    const path = join(dir, 'agent.sock')
    let state
    viewer.on('message', (data, binary) => {
      if (!binary) {
        const msg = JSON.parse(data.toString())
        if (msg.mode) state = msg
      }
    })
    await once(viewer, 'open')
    const rpc = connection(path, t)
    rpc.send(1, 'server/discover')
    const { result } = await rpc.next()
    assert.deepEqual(result.capabilities.extensions, {
      'io.modelcontextprotocol/events': {},
    })
    rpc.send(2, 'events/list')
    assert.deepEqual((await rpc.next()).result.events[0].delivery, [
      'push',
      'poll',
    ])
    rpc.send(3, 'events/poll', { name, cursor: null })
    const start = (await rpc.next()).result
    assert.deepEqual(start.events, [])
    for (const id of [4, 'second']) {
      rpc.send(id, 'events/stream', {
        name,
        cursor: start.cursor,
        heartbeatMs: id === 4 ? 1000 : 30000,
      })
      const active = await rpc.next()
      assert.equal(active.method, 'notifications/events/active')
      assert.equal(active.params._meta[key], id)
    }
    const beat = await rpc.next()
    assert.equal(beat.method, 'notifications/events/heartbeat')
    assert.equal(beat.params.cursor, start.cursor)
    rpc.send(undefined, 'notifications/cancelled', { requestId: 4 })
    rpc.send(5, 'tools/call', { name: 'inspect_page', arguments: {} })
    const { epoch } = JSON.parse((await rpc.next()).result.content[0].text)
    rpc.send('invalid', 'tools/call', {
      name: 'hand_off',
      arguments: { epoch, purpose: 'private text' },
    })
    assert.equal((await rpc.next()).result.isError, true)
    // By the name from before the rename: a waiting handoff parks under either.
    rpc.send(6, 'tools/call', {
      name: 'browser_handoff',
      arguments: { epoch, wait: true, purpose: 'question' },
    }, { 'org.job-harness/acp-session': acpSession })
    const records: string[] = []
    async function event(mode, reason, extra = {}) {
      const e = await rpc.next()
      assert.equal(e.method, 'notifications/events/event')
      assert.equal(e.params._meta[key], 'second')
      assert.deepEqual(e.params.data, { mode, reason, acpSession, ...extra })
      assert.equal(e.params.name, name)
      assert.ok(Number.isFinite(Date.parse(e.params.timestamp)))
      records.push(e.params.eventId)
    }
    await event('paused', 'handoff', { purpose: 'question' })
    rpc.send(9, 'tools/call', { name: 'get_status' })
    assert.equal(
      JSON.parse((await rpc.next()).result.content[0].text).purpose,
      'question',
    )
    rpc.send(7, 'events/poll', { name, cursor: start.cursor })
    assert.equal((await rpc.next()).result.events[0].eventId, records[0])
    async function act(op, expected) {
      while (state?.mode !== expected) await once(viewer, 'message')
      viewer.send(JSON.stringify({ op, epoch: state.epoch }))
    }
    await act('take', 'paused')
    await event('human', 'takeover')
    await act('release', 'human')
    await event('agent', 'handback')
    assert.equal((await rpc.next()).id, 6)
    await act('take', 'agent')
    assert.deepEqual((await rpc.next()).params.data, { mode: 'human', reason: 'takeover' })
    await rpc.close()
    const again = connection(path, t)
    again.send(1, 'events/poll', { name, cursor: start.cursor, maxEvents: 2 })
    const batch = (await again.next()).result
    assert.deepEqual(
      batch.events.map((e) => e.eventId),
      records.slice(0, 2),
    )
    assert.equal(batch.events[0].data.acpSession, acpSession)
    assert.equal(batch.events[0].data.purpose, 'question')
    assert.equal(batch.hasMore, true)
    again.send(2, 'events/stream', { name, cursor: batch.cursor })
    assert.equal((await again.next()).params.truncated, false)
    assert.equal((await again.next()).params.eventId, records[2])
    assert.equal((await again.next()).params.data.acpSession, undefined)
    again.send(undefined, 'notifications/cancelled', { requestId: 2 })
    again.send(3, 'events/poll', { name, cursor: 'another-session' })
    assert.equal((await again.next()).result.truncated, true)
    for (const [method, params, code] of [
      ['events/stream', { name: 'unknown' }, -32023],
      ['events/poll', { name, arguments: { url: 'x' } }, -32602],
      ['events/subscribe', { name }, -32601],
    ]) {
      again.send(4, method, params)
      assert.equal((await again.next()).error.code, code)
    }
  },
)
test('stale cursors signal a gap and replay respects maxAgeMs', () => {
  const messages: object[] = []
  const channel = eventChannel((msg) => messages.push(msg))
  channel.seed([{ eventId: 'start' }])
  for (let i = 0; i < 66; i++)
    channel.transition({
      eventId: String(i),
      time: Date.now() - 5000,
      data: { mode: 'paused', reason: 'handoff' },
    })
  for (const params of [{ cursor: 'start' }, { cursor: '12', maxAgeMs: 10 }]) {
    channel.handle({
      id: 1,
      method: 'events/poll',
      params: { name, ...params },
    })
    const { result } = messages.pop() as {
      result: { events: unknown[]; cursor: string; truncated: boolean }
    }
    assert.equal(result.truncated, true)
    assert.equal(result.cursor, '65')
    assert.deepEqual(result.events, [])
  }
  channel.close()
})
