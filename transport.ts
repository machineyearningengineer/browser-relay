// How Relay reaches a browser's DevTools protocol, separate from who owns the
// browser. Two layers:
//
// - A Transport moves whole CDP messages (one JSON text each) in both
//   directions and reports, once, that the channel is gone. It knows nothing
//   about ids, sessions or the browser process. Two exist: pipeTransport for
//   a Chromium child launched with --remote-debugging-pipe, and
//   webSocketTransport for a browser-level CDP WebSocket URL.
// - connect() turns a Transport into a CDP client: numbered requests, replies
//   matched to them, events re-emitted by method name, a timeout per request
//   and a cap on requests in flight.
//
// Neither layer exits the process or stops a browser. When a channel is lost,
// connect() rejects what is in flight and calls onLost; the owner of the
// browser (pipe.ts for a launched Chromium) decides what that means.
import { EventEmitter } from 'node:events'
import type { Readable, Writable } from 'node:stream'
import WebSocket from 'ws'
import type { ProtocolMapping } from 'devtools-protocol/types/protocol-mapping.js'
type Commands = ProtocolMapping.Commands

// The largest CDP message either transport accepts, in UTF-16 code units for
// the pipe and bytes for the WebSocket.
export const MAX_MESSAGE = 32 * 1024 * 1024

// Network events the driver does not use (watch.ts). A page decides how many
// there are and how large, so they are dropped unparsed, whatever their size,
// and an oversized Network event is no loss of the channel.
const NETWORK = '{"method":"Network.'
const ignored = (message: string) =>
  message.startsWith(NETWORK) &&
  !/^(requestWillBeSent|webSocketCreated)"/.test(
    message.slice(NETWORK.length, NETWORK.length + 20),
  )

export interface Transport {
  // Sends one CDP message. Never throws: a failed write closes the transport.
  send(message: string): void
  // Sets the handler for each whole incoming message, in order. One handler
  // at a time; a handler that throws propagates, as a malformed message is a
  // bug. A WebSocket holds messages that arrived before the handler and
  // delivers them on the next turn, after the caller has subscribed.
  onMessage(handler: (message: string) => void): void
  // Sets the handler for loss of the channel: a stream error, an oversized
  // message, or for a WebSocket the socket closing. It may run more than once
  // on a pipe (each stream reports its own error); callers must not care. A
  // pipe keeps delivering messages after an oversized one; the owner decides
  // whether to stop reading.
  // A loss that happened before the handler is set is reported on the next
  // turn.
  onClose(handler: (error?: Error) => void): void
  // Ends this side of the channel. It does not stop the browser.
  close(): void
}

// Chromium's --remote-debugging-pipe: the child reads commands on fd 3 and
// writes replies and events on fd 4, each message ended by a NUL byte.
export function pipeTransport(input: Writable, output: Readable): Transport {
  let receive: (message: string) => void = () => {},
    lost: (error?: Error) => void = () => {},
    buffer = '',
    // Inside an oversized Network event, up to its end.
    skipping = false
  input.on('error', (error) => lost(error))
  output.on('error', (error) => lost(error))
  output.setEncoding('utf8')
  output.on('data', (chunk: string) => {
    // Only the new part can hold an end, so a large message is not searched
    // again with every chunk.
    if (!chunk.includes('\0')) {
      if (skipping) return
      buffer += chunk
      if (buffer.length <= MAX_MESSAGE) return
      if (!buffer.startsWith(NETWORK))
        return lost(Error('CDP message too large'))
      buffer = ''
      skipping = true
      return
    }
    if (skipping) {
      chunk = chunk.slice(chunk.indexOf('\0') + 1)
      skipping = false
    }
    buffer += chunk
    // Reports the loss but keeps framing, so a reply still arriving while
    // the owner closes the browser is parsed whole, as before the split.
    if (buffer.length > MAX_MESSAGE && !buffer.startsWith(NETWORK))
      lost(Error('CDP message too large'))
    let end
    while ((end = buffer.indexOf('\0')) !== -1) {
      const message = buffer.slice(0, end)
      buffer = buffer.slice(end + 1)
      receive(message)
    }
  })
  return {
    send(message) {
      input.write(message + '\0')
    },
    onMessage(handler) {
      receive = handler
    },
    onClose(handler) {
      lost = handler
    },
    close() {
      input.end()
    },
  }
}

// A browser-level CDP endpoint (ws:// or wss://), such as a remote or cloud
// browser's webSocketDebuggerUrl. The URL can carry a bearer token, so it never
// appears in an error. Resolves once the socket is open.
export async function webSocketTransport(
  url: string,
  options: {
    timeout?: number
    largest?: number
    headers?: Record<string, string>
  } = {},
): Promise<Transport> {
  // URL and ws errors keep the input (TypeError.input), so neither escapes.
  let protocol
  try {
    protocol = new URL(url).protocol
  } catch {
    throw Error('Invalid CDP endpoint')
  }
  if (protocol !== 'ws:' && protocol !== 'wss:')
    throw Error('CDP endpoint must be ws: or wss:')
  let socket: WebSocket
  try {
    socket = new WebSocket(url, {
      perMessageDeflate: false,
      maxPayload: options.largest ?? MAX_MESSAGE,
      handshakeTimeout: options.timeout ?? 10000,
      followRedirects: false,
      headers: options.headers,
    })
  } catch {
    throw Error('Invalid CDP endpoint')
  }
  // Messages wait here until onMessage is set and one turn has passed, so an
  // event sent right after the handshake reaches listeners the caller adds
  // after connect() returns. Order is kept.
  const early: string[] = []
  let receive: ((message: string) => void) | undefined,
    lost: ((error?: Error) => void) | undefined,
    open = false,
    gone = false,
    // The loss, kept for an onClose handler set after it happened.
    cause: Error | undefined
  const close = (error?: Error) => {
    if (gone) return
    gone = true
    cause = error
    lost?.(error)
  }
  socket.on('message', (data, binary) => {
    if (binary) return
    if (receive) receive(data.toString())
    else early.push(data.toString())
  })
  // One error handler for the socket's whole life, so no error is ever
  // unhandled. The ws error can name the URL, so a fixed message replaces it.
  let fail: (() => void) | undefined
  // A failed channel is dead: drop it rather than wait out ws's 30 s close.
  socket.on('error', () => {
    if (!open) return fail?.()
    socket.terminate()
    close(Error('CDP connection failed'))
  })
  socket.on('close', () => {
    if (open) close()
    else fail?.()
  })
  await new Promise<void>((resolve, reject) => {
    fail = () => {
      fail = undefined
      socket.terminate()
      reject(Error('CDP endpoint unreachable'))
    }
    socket.once('open', () => {
      open = true
      resolve()
    })
  })
  return {
    send(message) {
      if (socket.readyState === WebSocket.OPEN) socket.send(message)
      else close(Error('CDP connection closed'))
    },
    onMessage(handler) {
      setImmediate(() => {
        for (const message of early.splice(0)) handler(message)
        receive = handler
      })
    },
    onClose(handler) {
      lost = handler
      if (gone) setImmediate(() => handler(cause))
    },
    close() {
      socket.close()
    },
  }
}

type Reply = {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
  sessionId?: string
}

// A CDP client over any Transport. session(id) returns a typed send bound to a
// flattened target session; session() is the browser itself. Events are
// emitted as (params, sessionId) under their method name.
export function connect(transport: Transport, onLost: () => void) {
  const events = new EventEmitter()
  const pending = new Map<number, Reply>()
  let serial = 0,
    closing = false,
    // Set once the channel is lost: later sends fail at once, not on timeout.
    broken = false,
    // A cold start of a large profile on a busy machine can exceed 8 s.
    limit = 25000
  function drop() {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(Error('Chromium disconnected'))
    }
    pending.clear()
  }
  // A detached session never replies, so its requests fail at once.
  function gone(sessionId: string) {
    for (const [id, entry] of pending)
      if (entry.sessionId === sessionId) {
        pending.delete(id)
        clearTimeout(entry.timer)
        entry.reject(Error('Target detached'))
      }
  }
  transport.onClose(() => {
    broken = true
    drop()
    onLost()
  })
  transport.onMessage((message) => {
    if (ignored(message)) return
    const packet = JSON.parse(message)
    if (!packet.id) {
      if (packet.method === 'Target.detachedFromTarget')
        gone(packet.params.sessionId)
      events.emit(packet.method, packet.params, packet.sessionId)
      return
    }
    const reply = pending.get(packet.id)
    if (!reply) return
    pending.delete(packet.id)
    clearTimeout(reply.timer)
    if (packet.error) reply.reject(Error('CDP command failed'))
    else reply.resolve(packet.result)
  })
  // Counted per session, so frames that hang cannot use up the page's share.
  function full(sessionId?: string) {
    let own = 0
    for (const entry of pending.values())
      if (entry.sessionId === sessionId) own++
    return own >= 64
  }
  function session(sessionId?: string) {
    return function send<M extends keyof Commands>(
      method: M,
      ...[params]: Commands[M]['paramsType']
    ): Promise<Commands[M]['returnType']> {
      const id = ++serial
      return new Promise((resolve, reject) => {
        if (closing || full(sessionId)) return reject(Error('Unavailable'))
        if (broken) return reject(Error('Chromium disconnected'))
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(Error('CDP timeout: ' + method))
        }, limit)
        pending.set(id, {
          resolve: (value) => resolve(value as Commands[M]['returnType']),
          reject,
          timer,
          sessionId,
        })
        transport.send(JSON.stringify({ id, sessionId, method, params }))
      })
    }
  }
  return {
    session,
    events,
    // For a session that ended without its own event, such as one inside another.
    gone,
    // Rejects everything in flight, as when the channel is lost.
    drop,
    // Timeout for each request sent from now on, in milliseconds.
    timeout(ms: number) {
      limit = ms
    },
    // From now on every send is refused with 'Unavailable'.
    close() {
      closing = true
    },
    get closing() {
      return closing
    },
  }
}
