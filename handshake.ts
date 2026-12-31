// The client half of SEAM's agent handshake (latch docs/SEAM.md C0, C1).
// A host that runs it says so in its WebSocket upgrade response
// (SEAM_HEADER), then sends `hello`; the client answers `auth` with a
// session lease from the lease socket beside the agent socket and the
// session key's proof, and the host binds the connection with `welcome`.
// A host without the header predates grants and gets no handshake.
import { createHash, sign } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { WebSocket } from 'ws'
import { REMOTE, grantable, leaseSocket } from './layout.js'
import { latchLeases } from './latch.js'
import {
  LeaseRefused,
  leaseFromSocket,
  sessionKey,
  type LeaseChannel,
  type Envelope,
  type Scope,
  type SessionKey,
} from './lease.js'

const seam: typeof import('./seam/v1/ts/decode.mjs') = await import(
  new URL('../seam/v1/ts/decode.mjs', import.meta.url).href
)

/** Set by a host that runs the handshake; its value is the generation. */
export const SEAM_HEADER = 'x-browser-relay-seam'
/** Set beside it to `latch` by a host that believes only latch's leases. */
export const PROVIDER_HEADER = 'x-browser-relay-provider'
/** Set with that to the session's Identity, which latch is asked to cover. */
export const IDENTITY_HEADER = 'x-browser-relay-identity'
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

// The channel latch started this process with, if it did. Then every lease
// comes from there, whatever a host says, and never from a socket.
let channel: LeaseChannel | undefined
let lastExpiry = 0
/**
 * Takes every lease from `from`. Once it closes, no new connection is
 * admitted, and `done` runs when the last lease has run out.
 */
export function useLeaseChannel(from: LeaseChannel, done: () => void) {
  channel = from
  void from.closed.then(() => {
    leases.clear()
    setTimeout(done, Math.max(0, lastExpiry - Date.now())).unref()
  })
}

/** Where a lease is asked for, and for whom. */
type Wanted = { path: string; agent?: string; identity?: string }

// A full grant first; an agent granted only `observe` gets that.
async function ask({ path, agent, identity }: Wanted): Promise<Held> {
  key ??= sessionKey()
  const want = async (scopes: Scope[]) => {
    const what = { scopes, ...(identity ? { identities: [identity] } : {}) }
    const lease = channel
      ? await channel.ask(key!, what, toolVersion())
      : await leaseFromSocket(path, key!, { agent, ...what }, toolVersion())
    lastExpiry = Math.max(lastExpiry, lease.expiresAtMs)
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

// A lease covers the Identity it was asked for, so each has its own.
const leaseId = ({ path, agent, identity = '' }: Wanted) =>
  (channel ? '' : path + '\0' + agent) + '\0' + identity
function lease(wanted: Wanted) {
  const id = leaseId(wanted)
  const cached = leases.get(id)
  const fresh = (held: Held) => held.expiresAtMs - Date.now() > MARGIN_MS
  const next = async () => {
    const held = cached && (await cached.catch(() => undefined))
    if (held && fresh(held)) return held
    return ask(wanted)
  }
  const pending = next()
  leases.set(id, pending)
  pending.catch(() => leases.get(id) === pending && leases.delete(id))
  return pending
}
/** Forgets a lease the host refused, so the next connection asks again. */
function forget(wanted: Wanted) {
  leases.delete(leaseId(wanted))
}

/**
 * Why an agent has no lease for a browser on another host where latch decides.
 * The latch asked is this machine's, which rarely is the one that host
 * believes, so a grant here would not help and could replace a good one.
 */
const elsewhere = (why: string) =>
  Error(
    `This browser is on another computer and takes its leases only from the latch set there. An agent here can ask only this computer's latch, and ${why}. If the browser's latch runs on its own computer, run the agent there. If this computer can reach that one over SSH, a person can still watch from here with browser-relay view --ssh.`,
  )

/** Why latch issued no lease, as something a person can act on. */
function latchRefused(
  e: unknown,
  { agent, identity }: Wanted,
  remote: boolean,
  own: boolean,
): Error {
  const code = (e as { code?: string }).code
  // latch started this agent, but nothing done there opens this browser.
  if (own && e instanceof LeaseRefused)
    return Error(
      'This browser gives out its own grants, so a grant in latch will not help. This agent was started by latch and can ask only there. Ask the person to start it without latch and, on the browser host, run browser-relay grant --agent NAME. Or, to have latch decide for this browser, run browser-relay up --latch KEY there.',
    )
  if (remote) {
    if (code === 'ENOENT' || code === 'ECONNREFUSED')
      return elsewhere('it is not running')
    if (e instanceof LeaseRefused)
      return elsewhere(
        e.reason === 'unavailable'
          ? 'it cannot issue one now, for example while locked'
          : 'it has no grant that covers this browser',
      )
  }
  if (code === 'ENOENT' || code === 'ECONNREFUSED')
    return Error(
      'This browser takes its leases from latch, and latch is not running on this machine. Start latch.',
    )
  if (!(e instanceof LeaseRefused)) return e as Error
  if (e.reason === 'unavailable')
    return Error('latch cannot issue a lease now, for example while locked.')
  const none = `${agent ?? 'This agent'} has no grant in latch that covers this browser. Ask the person to `
  if (!agent || !identity) return Error(none + 'grant it there.')
  return Error(
    none +
      `run: latch browser grant ${agent} --identity ${identity} --direct. ` +
      `It replaces the grant ${agent} has, if any, so name every browser it needs, separated by commas.`,
  )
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
  said: { provider?: unknown; identity?: unknown },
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
  // latch knows which agent it started this process for.
  if (channel) agent = undefined
  else if (!agent) {
    ws.close()
    throw Error(
      'Set BROWSER_RELAY_AGENT to the name this agent was granted. On the browser host: browser-relay grant --agent NAME',
    )
  }
  // Never one for the other: a lease from the wrong one is worth nothing.
  const latch = channel || said.provider === 'latch'
  // Also with latch's own channel here, the host may keep grants of its own.
  const remote = said.provider === 'latch' && existsSync(join(dirname(agentSocket), REMOTE))
  const path = latch ? latchLeases() : leaseSocket(agentSocket)
  // A grant in latch may cover Identities by prefix, and then latch must hear
  // which one. A host from before the header names none: latch then issues
  // only for the Identities the grant names in full.
  const wanted: Wanted = { path, agent }
  if (latch && typeof said.identity === 'string' && grantable(said.identity))
    wanted.identity = said.identity
  let held: Held
  try {
    // A caller that gives up stops waiting; the lease, shared with other
    // connections in this process, is still fetched for them.
    held = await new Promise<Held>((resolve, reject) => {
      const stop = () => reject(signal!.reason)
      if (signal?.aborted) return stop()
      signal?.addEventListener('abort', stop, { once: true })
      lease(wanted)
        .then(resolve, reject)
        .finally(() => signal?.removeEventListener('abort', stop))
    })
  } catch (e) {
    ws.close()
    if (latch && !signal?.aborted) throw latchRefused(e, wanted, remote, said.provider !== 'latch')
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
    if (reply.tag.startsWith('auth.')) forget(wanted)
    ws.close()
    if (remote && reply.tag === 'auth.unknown_key')
      throw elsewhere('the browser does not accept its lease')
    throw hostError(reply)
  }
  if (
    reply.type !== 'welcome' ||
    (agent !== undefined && reply.agent !== agent) ||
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
