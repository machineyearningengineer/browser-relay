// The adapter's side of SEAM's lease channel (latch docs/SEAM.md C1): one
// lease_request on a connected stream, one reply. The stream is Relay's
// built-in lease socket (<session>/lease.sock), latch's lease.sock (Direct)
// or the descriptor latch passes with --lease-fd 3 (Fronted). The
// session key is made here and never leaves this process; the lease is
// delegated to it, and the agent handshake proves it holds the key.
import { generateKeyPairSync, randomUUID, type KeyObject } from 'node:crypto'
import { fstatSync } from 'node:fs'
import { Socket, connect } from 'node:net'
import type { Duplex } from 'node:stream'

// Loaded from beside dist/ so the same path works in a checkout and in the
// package, which ships seam/v1/ts (scripts/package.d/30-seam.sh).
const seam: typeof import('./seam/v1/ts/decode.mjs') = await import(
  new URL('../seam/v1/ts/decode.mjs', import.meta.url).href
)

export const OFFERED = ['seam.core', 'seam.lease']
export type Scope = 'act' | 'observe'
export type Envelope = {
  payload_type: string
  kid: string
  payload: string
  sig: string
}
export type Lease = {
  lease: Envelope
  leaseId: string
  expiresAtMs: number
  capabilities: string[]
}
export type SessionKey = { publicKey: string; privateKey: KeyObject }

/** Why a lease was refused, as SEAM names it. */
export class LeaseRefused extends Error {
  readonly reason: string
  constructor(reason: string) {
    super(
      reason === 'unavailable'
        ? 'The provider cannot issue a lease now. Try again shortly.'
        : 'This agent has no grant here. On the browser host, run browser-relay grant --agent NAME',
    )
    this.reason = reason
  }
}

/** A fresh Ed25519 session key for one process. */
export function sessionKey(): SessionKey {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const x = publicKey.export({ format: 'jwk' }).x
  if (!x) throw Error('No session key')
  return { publicKey: x, privateKey }
}

/** Reads one LF-ended line of at most `max` bytes. */
function line(stream: Duplex, max: number, ms: number) {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    const done = (e?: Error, out?: Buffer) => {
      clearTimeout(timer)
      stream.off('data', data)
      stream.off('end', end)
      stream.off('error', done)
      if (e) reject(e)
      else resolve(out!)
    }
    const data = (chunk: Buffer) => {
      const at = chunk.indexOf(10)
      const part = at < 0 ? chunk : chunk.subarray(0, at)
      chunks.push(part)
      size += part.length
      if (size > max) return done(Error('The lease reply is too large'))
      if (at >= 0) done(undefined, Buffer.concat(chunks))
    }
    const end = () => done(Error('The lease channel closed without a reply'))
    const timer = setTimeout(
      () => done(Error('The lease channel did not answer')),
      ms,
    )
    // Waiting alone never keeps a process whose callers have given up.
    timer.unref()
    stream.on('data', data)
    stream.once('end', end)
    stream.once('error', done)
  })
}

/**
 * Asks for a lease on a connected stream. At most one request is
 * outstanding on a channel: callers wait for this before the next.
 */
export async function requestLease(
  stream: Duplex,
  key: SessionKey,
  want: { agent?: string; scopes: Scope[]; identities?: string[] },
  version: string,
  ms = 10000,
): Promise<Lease> {
  const request = {
    type: 'lease_request',
    generation: seam.GENERATION,
    tool: { name: 'browser-relay', version },
    capabilities: OFFERED,
    request_id: 'lr-' + randomUUID().replaceAll('-', ''),
    session_key: key.publicKey,
    scopes: want.scopes,
    ...(want.agent === undefined ? {} : { agent: want.agent }),
    ...(want.identities === undefined ? {} : { identities: want.identities }),
  }
  const bytes = Buffer.from(JSON.stringify(request))
  // An agent name SEAM would refuse fails here, before anything is sent.
  seam.decodeBytes('LeaseRequest', bytes)
  // Every reject closes the channel (SEAM C1). A refusal is an answer, and
  // leaves it open for the next request.
  const reject = (e: unknown): never => {
    stream.destroy()
    throw e
  }
  const reply = line(stream, seam.MAX_MESSAGE_BYTES, ms)
  stream.write(Buffer.concat([bytes, Buffer.from('\n')]))
  let answer: {
    type: 'lease' | 'refused' | 'error'
    request_id?: string
    capabilities?: string[]
    lease?: Envelope
    lease_id?: string
    expires_at_ms?: number
    reason?: string
    tag?: string
  }
  try {
    answer = seam.decodeBytes('LeaseReply', await reply) as typeof answer
    seam.checkLeaseReply(answer, request.request_id, OFFERED)
  } catch (e) {
    reject(e)
  }
  answer = answer!
  if (answer.type === 'refused') throw new LeaseRefused(answer.reason!)
  if (answer.type === 'error')
    reject(
      Error(
        answer.tag === 'meaning.version_mismatch'
          ? 'The browser host speaks another seam version. Update Browser Relay on both machines.'
          : 'The lease channel refused the request (' + answer.tag + ')',
      ),
    )
  return {
    lease: answer.lease!,
    leaseId: answer.lease_id!,
    expiresAtMs: answer.expires_at_ms!,
    capabilities: answer.capabilities!,
  }
}

/** requestLease on a lease socket path, one connection per request. */
export async function leaseFromSocket(
  path: string,
  key: SessionKey,
  want: { agent?: string; scopes: Scope[]; identities?: string[] },
  version: string,
) {
  const socket = connect(path)
  socket.unref()
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('error', reject)
    })
    return await requestLease(socket, key, want, version)
  } finally {
    socket.destroy()
  }
}

export type LeaseChannel = {
  /** Asks on the channel, one request at a time. It names no agent: latch
   * started this process for one and knows which. */
  ask: (
    key: SessionKey,
    want: { scopes: Scope[]; identities?: string[] },
    version: string,
  ) => Promise<Lease>
  /** Settles when the channel has closed. */
  closed: Promise<void>
}

/** The lease channel latch left open on `fd` (SEAM C1, Fronted). */
export function leaseChannel(fd: number): LeaseChannel {
  const wrong = () =>
    Error(`--lease-fd ${fd} is not a Unix stream socket. Only latch passes it`)
  let stream: Socket
  try {
    if (!fstatSync(fd).isSocket()) throw wrong()
    stream = new Socket({ fd, readable: true, writable: true })
  } catch {
    throw wrong()
  }
  // Only an internet socket has a port here.
  if (stream.remoteAddress || 'port' in stream.address()) {
    stream.destroy()
    throw wrong()
  }
  let open = true
  const closed = new Promise<void>((done) => {
    const end = () => {
      open = false
      stream.destroy()
      done()
    }
    stream.on('error', end).on('end', end).on('close', end)
  })
  // Read from the start, or its end would go unseen; it keeps no process.
  stream.resume()
  stream.unref()
  let last: Promise<unknown> = Promise.resolve()
  return {
    closed,
    ask(key, want, version) {
      const next = last.then(() => {
        if (!open)
          throw Error(
            'latch closed the channel this adapter gets its leases on. Start the agent again through latch.',
          )
        return requestLease(stream, key, want, version)
      })
      last = next.catch(() => {})
      return next
    },
  }
}

/**
 * A route's own lease endpoint (`duplex` or `share --role agent` with
 * `--agent`): its peer check would only see the tunnel's user, so it answers
 * one request itself. A request naming one of `agents` goes on to the browser
 * host's lease socket at `path`; any other is `not_granted`, as the host
 * would answer an agent it does not know.
 */
export function routeLease(stream: Duplex, path: string, agents: string[]) {
  stream.on('error', () => stream.destroy())
  const answer = (reply: object) => stream.end(JSON.stringify(reply) + '\n')
  line(stream, seam.MAX_MESSAGE_BYTES, 10000).then(
    (bytes) => {
      let request: { request_id: string; agent?: string }
      try {
        request = seam.decodeBytes('LeaseRequest', bytes) as typeof request
      } catch (e) {
        return answer({
          type: 'error',
          tag: (e as { tag?: string }).tag ?? 'parse.malformed',
        })
      }
      if (!request.agent || !agents.includes(request.agent))
        return answer({
          type: 'refused',
          request_id: request.request_id,
          reason: 'not_granted',
        })
      const host = connect(path)
      host.on('error', () => stream.destroy())
      stream.once('close', () => host.destroy())
      host.write(Buffer.concat([bytes, Buffer.from('\n')]))
      host.pipe(stream)
    },
    () => stream.destroy(),
  )
  // A stream paused to look at its first bytes stays paused for a listener.
  stream.resume()
}
