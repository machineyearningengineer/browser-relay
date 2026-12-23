// Each transport against a fake endpoint, then the CDP client over each. No
// browser is launched.
import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { PassThrough } from 'node:stream'
import { inspect } from 'node:util'
import { WebSocketServer, type WebSocket } from 'ws'
import {
  connect,
  pipeTransport,
  webSocketTransport,
  MAX_MESSAGE,
  type Transport,
} from './transport.js'

// A fake Chromium on the far side of a pipe: what Relay writes to fd 3 arrives
// on `commands`; what the fake writes to `replies` arrives on fd 4.
function fakePipe() {
  const commands = new PassThrough(),
    replies = new PassThrough()
  const transport = pipeTransport(commands, replies)
  const written: string[] = []
  commands.setEncoding('utf8')
  commands.on('data', (chunk: string) => written.push(chunk))
  return { transport, commands, replies, written }
}

// A fake browser-level CDP endpoint that answers like Chromium does.
async function fakeEndpoint(
  answer: (packet: any, socket: WebSocket) => void = () => {},
) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  try {
    await once(server, 'listening')
  } catch (error) {
    server.close()
    throw error
  }
  const sockets: WebSocket[] = []
  let greet: (socket: WebSocket) => void = () => {}
  server.on('connection', (socket) => {
    sockets.push(socket)
    greet(socket)
    socket.on('message', (data) => answer(JSON.parse(data.toString()), socket))
  })
  const { port } = server.address() as { port: number }
  return {
    url: `ws://127.0.0.1:${port}/devtools/browser/secret-token`,
    sockets,
    onConnection(handler: (socket: WebSocket) => void) {
      greet = handler
    },
    async close() {
      for (const socket of sockets) socket.terminate()
      server.close()
      await once(server, 'close')
    },
  }
}

// Polls until ready() holds, failing after a second instead of hanging.
async function until(ready: () => boolean) {
  const deadline = Date.now() + 1000
  while (!ready()) {
    if (Date.now() > deadline) throw Error('Timed out waiting')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function messages(transport: Transport) {
  const got: string[] = []
  transport.onMessage((message) => got.push(message))
  return got
}

test('pipe transport frames messages with NUL in both directions', async () => {
  const { transport, replies, written } = fakePipe()
  const got = messages(transport)
  transport.send('{"id":1}')
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(written, ['{"id":1}\0'])
  // Split across chunks, then two in one chunk.
  replies.write('{"id":')
  replies.write('2}\0{"a":1}\0{"b"')
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(got, ['{"id":2}', '{"a":1}'])
  replies.write(':2}\0')
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(got, ['{"id":2}', '{"a":1}', '{"b":2}'])
})

test('pipe transport closes on an oversized message and on a stream error', async () => {
  const { transport, replies, commands } = fakePipe()
  const closed: (string | undefined)[] = []
  transport.onClose((error) => closed.push(error?.message))
  const got = messages(transport)
  // An oversized message is reported but still framed whole, so a reply
  // read while the owner closes the browser is not cut in two.
  const big = JSON.stringify({ id: 1, result: { data: 'x'.repeat(MAX_MESSAGE) } })
  replies.write(big.slice(0, MAX_MESSAGE + 10))
  replies.write(big.slice(MAX_MESSAGE + 10) + '\0')
  await new Promise((resolve) => setImmediate(resolve))
  // Reported once per oversized chunk, as before the split.
  assert.ok(closed.length >= 1)
  assert.ok(closed.every((message) => message === 'CDP message too large'))
  closed.length = 0
  assert.equal(got.length, 1)
  assert.equal(got[0], big)
  commands.destroy(Error('EPIPE'))
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(closed, ['EPIPE'])
})

test('WebSocket transport sends and receives text frames', async (t) => {
  const endpoint = await fakeEndpoint((packet, socket) =>
    socket.send(JSON.stringify({ echo: packet })),
  )
  t.after(() => endpoint.close())
  const transport = await webSocketTransport(endpoint.url)
  const got = messages(transport)
  transport.send('{"id":7}')
  await until(() => got.length > 0)
  assert.deepEqual(got, ['{"echo":{"id":7}}'])
  // Binary frames are not CDP and are ignored.
  endpoint.sockets[0].send(Buffer.from('{"id":8}'), { binary: true })
  endpoint.sockets[0].send('{"id":9}')
  await until(() => got.length >= 2)
  assert.deepEqual(got, ['{"echo":{"id":7}}', '{"id":9}'])
  let closed = false
  transport.onClose(() => (closed = true))
  endpoint.sockets[0].close()
  await until(() => closed)
})

test('WebSocket transport keeps the URL out of errors', async () => {
  const endpoint = await fakeEndpoint()
  const url = endpoint.url
  await endpoint.close()
  await assert.rejects(webSocketTransport(url), (error: Error) => {
    assert.equal(error.message, 'CDP endpoint unreachable')
    assert.ok(!String(error.stack).includes('secret-token'))
    return true
  })
  await assert.rejects(
    webSocketTransport('http://127.0.0.1:1/?token=secret-token'),
    /must be ws: or wss:/,
  )
  // A malformed URL's TypeError keeps its input; ours must not.
  await assert.rejects(webSocketTransport('ws://[secret-token'), (error: Error) => {
    assert.equal(error.message, 'Invalid CDP endpoint')
    assert.ok(!inspect(error).includes('secret-token'))
    assert.ok(!JSON.stringify(error).includes('secret-token'))
    return true
  })
})

// Resolves once the client has read every frame the endpoint sent before:
// ws answers a ping only after the frames ahead of it.
async function barrier(socket: WebSocket) {
  socket.ping()
  await once(socket, 'pong', { signal: AbortSignal.timeout(1000) })
}

test('CDP client over WebSocket keeps an event sent right after the handshake', async (t) => {
  const endpoint = await fakeEndpoint()
  t.after(() => endpoint.close())
  endpoint.onConnection((socket) =>
    socket.send('{"method":"Target.targetCreated","params":{"n":1}}'),
  )
  const transport = await webSocketTransport(endpoint.url)
  await barrier(endpoint.sockets[0])
  const cdp = connect(transport, () => {})
  // Subscribed after connect() returns, as callers do.
  const [params] = await once(cdp.events, 'Target.targetCreated', {
    signal: AbortSignal.timeout(1000),
  })
  assert.deepEqual(params, { n: 1 })
  transport.close()
})

test('WebSocket transport reports a loss that happened before onClose', async (t) => {
  const endpoint = await fakeEndpoint()
  t.after(() => endpoint.close())
  const transport = await webSocketTransport(endpoint.url)
  await until(() => endpoint.sockets.length > 0)
  endpoint.sockets[0].terminate()
  await new Promise((resolve) => setTimeout(resolve, 50))
  let lost = 0
  const cdp = connect(transport, () => lost++)
  await until(() => lost === 1)
  await assert.rejects(cdp.session()('Browser.getVersion'), {
    message: 'Chromium disconnected',
  })
})

test('WebSocket transport closes, without an unhandled error, on an oversized first frame', async (t) => {
  const endpoint = await fakeEndpoint()
  t.after(() => endpoint.close())
  endpoint.onConnection((socket) => socket.send('x'.repeat(MAX_MESSAGE + 1)))
  const transport = await webSocketTransport(endpoint.url)
  const closed = new Promise<Error | undefined>((resolve) =>
    transport.onClose(resolve),
  )
  let timer: NodeJS.Timeout | undefined
  const error = await Promise.race([
    closed,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('No close')), 5000)
    }),
  ]).finally(() => clearTimeout(timer))
  assert.ok(!error || (error as Error).message === 'CDP connection failed')
})

// The CDP client behaves the same over either transport.
const kinds = {
  async pipe() {
    const { transport, replies, written } = fakePipe()
    const sent = () =>
      written
        .join('')
        .split('\0')
        .filter(Boolean)
        .map((text) => JSON.parse(text))
    return {
      transport,
      sent,
      reply: (packet: object) => replies.write(JSON.stringify(packet) + '\0'),
      lose: () => replies.destroy(Error('gone')),
      async done() {},
    }
  },
  async webSocket() {
    const received: any[] = []
    const endpoint = await fakeEndpoint((packet) => received.push(packet))
    let transport
    try {
      transport = await webSocketTransport(endpoint.url)
      await until(() => endpoint.sockets.length > 0)
    } catch (error) {
      await endpoint.close()
      throw error
    }
    return {
      transport,
      sent: () => received,
      reply: (packet: object) =>
        endpoint.sockets[0].send(JSON.stringify(packet)),
      lose: () => endpoint.sockets[0].terminate(),
      done: () => endpoint.close(),
    }
  },
}

for (const [kind, make] of Object.entries(kinds)) {
  test(`CDP client over ${kind}: replies, errors, events and timeouts`, async (t) => {
    const fake = await make()
    t.after(() => fake.done())
    let lost = 0
    const cdp = connect(fake.transport, () => lost++)
    const root = cdp.session(),
      page = cdp.session('S1')
    const version = root('Browser.getVersion')
    // Assert the rejection now, before the reply can arrive unhandled.
    const failed = assert.rejects(page('Page.enable'), {
      message: 'CDP command failed',
    })
    const sent = (n: number) => until(() => fake.sent().length >= n)
    await sent(2)
    assert.deepEqual(fake.sent(), [
      { id: 1, method: 'Browser.getVersion' },
      { id: 2, sessionId: 'S1', method: 'Page.enable' },
    ])
    const event = once(cdp.events, 'Page.loadEventFired', {
      signal: AbortSignal.timeout(1000),
    })
    fake.reply({ method: 'Page.loadEventFired', params: { timestamp: 1 }, sessionId: 'S1' })
    assert.deepEqual(
      await event,
      [{ timestamp: 1 }, 'S1'],
    )
    fake.reply({ id: 99, result: {} }) // unknown id: ignored
    fake.reply({ id: 2, error: { code: -32000, message: 'no' } })
    fake.reply({ id: 1, result: { product: 'Fake/1' } })
    assert.equal((await version).product, 'Fake/1')
    await failed

    cdp.timeout(20)
    await assert.rejects(root('Browser.getVersion'), {
      message: 'CDP timeout: Browser.getVersion',
    })

    // Lost channel: in-flight requests reject and the owner hears once per loss.
    cdp.timeout(25000)
    const inflight = assert.rejects(root('Browser.getVersion'), {
      message: 'Chromium disconnected',
    })
    await sent(4)
    fake.lose()
    await inflight
    assert.ok(lost >= 1)
    // After the loss a request fails at once instead of waiting to time out.
    await assert.rejects(root('Browser.getVersion'), {
      message: 'Chromium disconnected',
    })
  })

  test(`CDP client over ${kind}: in-flight cap and closing`, async (t) => {
    const fake = await make()
    t.after(() => fake.done())
    const cdp = connect(fake.transport, () => {})
    const root = cdp.session()
    const held = Array.from({ length: 64 }, () =>
      root('Browser.getVersion').catch((error) => error),
    )
    await assert.rejects(root('Browser.getVersion'), { message: 'Unavailable' })
    // Another session has its own share.
    held.push(cdp.session('other')('Page.enable').catch((error) => error) as never)
    cdp.drop()
    for (const error of await Promise.all(held))
      assert.equal(error.message, 'Chromium disconnected')
    cdp.close()
    assert.equal(cdp.closing, true)
    await assert.rejects(root('Browser.getVersion'), { message: 'Unavailable' })
    fake.transport.close()
  })
}

test('requests to a detached session fail at once', { timeout: 5000 }, async () => {
  const { transport, replies } = fakePipe()
  const cdp = connect(transport, () => {})
  const gone = cdp.session('A')('Page.enable')
  const kept = cdp.session('B')('Page.enable')
  replies.write(
    JSON.stringify({
      method: 'Target.detachedFromTarget',
      params: { sessionId: 'A' },
    }) + '\0',
  )
  await assert.rejects(gone, /detached/)
  replies.write(JSON.stringify({ id: 2, sessionId: 'B', result: {} }) + '\0')
  await kept
})

test('unused Network events cost nothing, whatever their size', async () => {
  const { transport, commands, replies } = fakePipe()
  let lost = 0
  const { session, events } = connect(transport, () => lost++)
  commands.on('data', (chunk: string) => {
    const { id } = JSON.parse(chunk.slice(0, -1))
    replies.write(JSON.stringify({ id, result: {} }) + '\0')
  })
  const got: string[] = []
  for (const name of ['requestWillBeSent', 'webSocketCreated', 'webSocketFrameReceived', 'dataReceived'])
    events.on('Network.' + name, () => got.push(name))
  const send = (name: string, data = '') =>
    replies.write(JSON.stringify({ method: 'Network.' + name, params: { data } }) + '\0')
  send('dataReceived')
  send('requestWillBeSent')
  // Over the limit in one piece, then split across chunks with the next message.
  const big = 'x'.repeat(MAX_MESSAGE + 10)
  send('webSocketFrameReceived', big)
  const whole = JSON.stringify({ method: 'Network.requestWillBeSent', params: { big } }) + '\0'
  replies.write(whole.slice(0, -5))
  replies.write(whole.slice(-5) + JSON.stringify({ method: 'Network.webSocketCreated', params: {} }) + '\0')
  await session()('Browser.getVersion')
  // The one that came whole in a chunk is still read; the split one is not.
  assert.deepEqual(got.at(0), 'requestWillBeSent')
  assert.deepEqual(got.at(-1), 'webSocketCreated')
  assert.ok(!got.includes('webSocketFrameReceived') && !got.includes('dataReceived'))
  assert.equal(lost, 0)
  replies.write('{"method":"Page.other","params":"' + big)
  await new Promise((r) => setTimeout(r, 50))
  assert.ok(lost > 0, 'any other oversized message still ends the channel')
})
