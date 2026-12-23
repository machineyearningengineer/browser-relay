// The client half of SEAM's agent handshake (latch docs/SEAM.md C0, C1).
// A host that runs it says so in its WebSocket upgrade response
// (SEAM_HEADER), then sends `hello`; the client answers `auth` with a
// session lease from the lease socket beside the agent socket and the
// session key's proof, and the host binds the connection with `welcome`.
// A host without the header predates grants and gets no handshake.
import { createHash, sign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { WebSocket } from 'ws'
import { leaseSocket } from './layout.js'
import {
  LeaseRefused,
  leaseFromSocket,
  sessionKey,
  type Envelope,
  type Scope,
  type SessionKey,
} from './lease.js'

const seam: typeof import('./seam/v1/ts/decode.mjs') = await import(
  new URL('../seam/v1/ts/decode.mjs', import.meta.url).href
)

/** Set by a host that runs the handshake; its value is the generation. */
export const SEAM_HEADER = 'x-browser-relay-seam'
/** What this client offers on an agent connection. */
export const CORE = ['seam.core']
const WAIT_MS = 10000
// A lease this close to expiry is not used for a new connection.
const MARGIN_MS = 60000

export type Welcome = {
  type: 'welcome'
  connection_id: string
  agent: string
  lease_id: string
  scope: Scope
  capabilities: string[]
  epoch: number
}
type Hello = {
  type: 'hello'
  generation: string
  tool: { name: string; version: string }
  capabilities: string[]
  nonce: string
  binding: 'unix' | 'tls-exporter'
}
type HandshakeError = {
  type: 'error'
  tag: string
  message?: string
  supported?: string[]
}
type Held = {
  lease: Envelope
  leaseId: string
  expiresAtMs: number
  scope: Scope
}

let version: string | undefined
/** This package's version, as `tool.version`. */
export function toolVersion() {
  return (version ??= JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  ).version as string)
}

// One session key per process, never written anywhere; leases are
// delegated to it, so they are useless to any other process.
let key: SessionKey | undefined
const leases = new Map<string, Promise<Held>>()

// A full grant first; an agent granted only `observe` gets that.
async function ask(path: string, agent: string): Promise<Held> {
  key ??= sessionKey()
  const want = async (scopes: Scope[]) => {
    const lease = await leaseFromSocket(
      path,
      key!,
      { agent, scopes },
      toolVersion(),
    )
    return {
      lease: lease.lease,
      leaseId: lease.leaseId,
      expiresAtMs: lease.expiresAtMs,
      scope: scopes[0],
    }
  }
  try {
    return await want(['act', 'observe'])
  } catch (e) {
    if (!(e instanceof LeaseRefused) || e.reason !== 'not_granted') throw e
    return await want(['observe'])
  }
}

function lease(path: string, agent: string) {
  const id = path + '\0' + agent
  const cached = leases.get(id)
  const fresh = (held: Held) => held.expiresAtMs - Date.now() > MARGIN_MS
  const next = async () => {
    const held = cached && (await cached.catch(() => undefined))
    if (held && fresh(held)) return held
    return ask(path, agent)
  }
  const pending = next()
  leases.set(id, pending)
  pending.catch(() => leases.get(id) === pending && leases.delete(id))
  return pending
}
/** Forgets a lease the host refused, so the next connection asks again. */
function forget(path: string, agent: string) {
  leases.delete(path + '\0' + agent)
}

/** Frames received on `ws` from now on, read one at a time. */
export function frames(ws: WebSocket) {
  const queue: Buffer[] = []
  let wake: (() => void) | undefined
  let closed = false
  const push = (raw: unknown) => {
    queue.push(Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw)))
    wake?.()
  }
  const close = () => {
    closed = true
    wake?.()
  }
  ws.on('message', push)
  ws.once('close', close)
  return {
    /** Stops collecting, and returns what arrived but was not read. */
    stop() {
      ws.off('message', push)
      ws.off('close', close)
      return queue.splice(0)
    },
    async next(ms = WAIT_MS): Promise<Buffer> {
      if (!queue.length && !closed)
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, ms)
          wake = () => {
            clearTimeout(timer)
            resolve()
          }
        })
      wake = undefined
      const frame = queue.shift()
      if (frame) return frame
      throw Error(
        closed
          ? 'The browser host closed the connection during the handshake.'
          : 'The browser host did not answer the handshake.',
      )
    },
  }
}

/** A handshake error from the host, as something a person can act on. */
export function hostError(e: HandshakeError) {
  if (e.tag === 'meaning.version_mismatch')
    return Error(
      'The browser host speaks ' +
        (e.supported?.join(', ') || 'another protocol version') +
        '. Update Browser Relay on both machines.',
    )
  return Error(
    e.message ??
      'The browser host refused this connection (' +
        e.tag +
        '). On the browser host, run browser-relay grants',
  )
}

/**
 * Runs the handshake on an open connection. `read` yields the frames the
 * host sent; a failure sends an error frame when the host should hear it,
 * then throws. Returns the host's `welcome`.
 */
export async function handshake(
  ws: WebSocket,
  read: ReturnType<typeof frames>,
  agentSocket: string,
  agent: string | undefined,
  signal?: AbortSignal,
): Promise<Welcome> {
  const refuse = (tag: string, message: string): never => {
    ws.send(
      JSON.stringify({
        type: 'error',
        tag,
        message,
        ...(tag === 'meaning.version_mismatch'
          ? { supported: [seam.GENERATION] }
          : {}),
      }),
    )
    ws.close()
    throw Error(message)
  }
  const hello = seam.decodeBytes('Handshake', await read.next()) as
    Hello | HandshakeError
  if (hello.type === 'error') throw hostError(hello)
  if (hello.type !== 'hello')
    return refuse(
      'schema.invalid',
      'The browser host did not start the handshake.',
    )
  if (hello.generation !== seam.GENERATION)
    return refuse(
      'meaning.version_mismatch',
      'The browser host speaks ' +
        hello.generation +
        ' and this machine ' +
        seam.GENERATION +
        '. Update Browser Relay on both machines.',
    )
  const capabilities = CORE.filter((c) => hello.capabilities.includes(c))
  if (!capabilities.length)
    return refuse(
      'meaning.no_common_capability',
      'The browser host offers no capability this machine speaks. Update Browser Relay on both machines.',
    )
  // The binding is the Unix socket the OS (and any SSH tunnel) authenticates.
  if (hello.binding !== 'unix')
    return refuse(
      'auth.bad_signature',
      'The browser host asked for a TLS binding on a Unix socket.',
    )
  if (!agent) {
    ws.close()
    throw Error(
      'Set BROWSER_RELAY_AGENT to the name this agent was granted. On the browser host: browser-relay grant --agent NAME',
    )
  }
  const path = leaseSocket(agentSocket)
  let held: Held
  try {
    // A caller that gives up stops waiting; the lease, shared with other
    // connections in this process, is still fetched for them.
    held = await new Promise<Held>((resolve, reject) => {
      const stop = () => reject(signal!.reason)
      if (signal?.aborted) return stop()
      signal?.addEventListener('abort', stop, { once: true })
      lease(path, agent)
        .then(resolve, reject)
        .finally(() => signal?.removeEventListener('abort', stop))
    })
  } catch (e) {
    ws.close()
    // Maybe no grant, or one that expired or covers other sessions or only
    // observing: grants says which, and keeps its limits when renewing.
    // A route from another machine (duplex or share) passes leases only for
    // the agents it names.
    const route =
      ' If this machine reaches the browser through browser-relay duplex or share, that command must name it too: --agent ' +
      agent
    if (e instanceof LeaseRefused && e.reason === 'not_granted')
      throw Error(
        agent +
          ' has no grant that covers this browser. On the browser host, run browser-relay grants to see why, or browser-relay grant --agent ' +
          agent +
          ' to let it act on every session there.' +
          route,
      )
    const code = (e as { code?: string }).code
    if (
      code === 'ENOENT' ||
      code === 'ECONNREFUSED' ||
      (e as Error).message === 'The lease channel closed without a reply'
    )
      throw Error(
        "The browser host checks each agent's grant, and no lease reaches this machine from it." +
          route,
      )
    throw e
  }
  const payload = seam.b64urlDecode(held.lease.payload)
  const proof = sign(
    null,
    seam.transcriptBytes({
      generation: seam.GENERATION,
      nonce: seam.b64urlDecode(hello.nonce),
      leaseSha256: createHash('sha256').update(payload).digest(),
      binding: 'unix',
      bindingValue: Buffer.alloc(0),
      scope: held.scope,
      helloCapabilities: hello.capabilities,
      authCapabilities: capabilities,
    }),
    key!.privateKey,
  )
  ws.send(
    JSON.stringify({
      type: 'auth',
      generation: seam.GENERATION,
      tool: { name: 'browser-relay', version: toolVersion() },
      capabilities,
      scope: held.scope,
      lease: held.lease,
      proof: seam.b64urlEncode(proof),
    }),
  )
  const reply = seam.decodeBytes('Handshake', await read.next()) as
    Welcome | HandshakeError
  if (reply.type === 'error') {
    if (reply.tag.startsWith('auth.')) forget(path, agent)
    ws.close()
    throw hostError(reply)
  }
  if (
    reply.type !== 'welcome' ||
    reply.agent !== agent ||
    reply.lease_id !== held.leaseId ||
    reply.scope !== held.scope ||
    !reply.capabilities.includes('seam.core') ||
    !reply.capabilities.every((c) => capabilities.includes(c))
  )
    return refuse(
      'meaning.wrong_operation',
      'The browser host answered the handshake for another lease.',
    )
  return reply
}
