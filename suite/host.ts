// The relay host's side of the provider channel, as the suite plays it: it
// runs the handshake, sends what a relay host may send and decodes
// everything the provider sends through the seam's four stages.
import type { Duplex } from 'node:stream'
import { Lines, b64, nonce, seam, signBytes, unb64, type Keys } from './wire.ts'

export const HOST_CAPABILITIES = ['seam.core', 'seam.money', 'seam.provider']
const TOOL = { name: 'browser-relay', version: '0.1.0' }

export interface Position {
  applied: number
  head: number
}

/** A frame the provider sent, decoded as ProviderToHost. */
export type Frame = Record<string, any>

export class HostChannel {
  channel_id = ''
  heartbeat_seq = 0
  capabilities: string[] = []

  readonly lines: Lines
  private readonly providerKey: Buffer
  log: Position

  private constructor(lines: Lines, providerKey: Buffer, log: Position) {
    this.lines = lines
    this.providerKey = providerKey
    this.log = log
  }

  /**
   * Runs the provider handshake on `stream` as the relay host with `keys`,
   * pinning `providerKey`. `log` is the revocation position the host kept
   * from earlier connections. Resolves with the channel after a verified
   * welcome, or rejects with the provider's error or a seam error.
   */
  static async open(
    stream: Duplex,
    keys: Keys,
    providerKey: Buffer,
    log: Position = { applied: 0, head: 0 },
    opts: { badProof?: boolean } = {},
  ) {
    const lines = new Lines(stream)
    const hello = decode('ProviderHandshake', await lines.next())
    if (hello.type !== 'hello') throw new Error(`expected hello, got ${hello.type}`)
    const auth = {
      type: 'auth',
      generation: seam.GENERATION,
      tool: TOOL,
      capabilities: HOST_CAPABILITIES,
      host_kid: keys.kid,
      nonce: nonce(),
    }
    const t = {
      generation: auth.generation,
      providerNonce: unb64(hello.nonce),
      hostNonce: unb64(auth.nonce),
      binding: hello.binding,
      bindingValue: Buffer.alloc(0),
      helloCapabilities: hello.capabilities,
      authCapabilities: auth.capabilities,
      hostKid: auth.host_kid,
    }
    // A bad proof signs the transcript with another nonce.
    const signed = opts.badProof ? { ...t, hostNonce: Buffer.alloc(32) } : t
    lines.send({ ...auth, proof: signBytes(keys, seam.providerTranscriptBytes(signed, 'host')) })
    const welcome = decode('ProviderHandshake', await lines.next())
    if (welcome.type === 'error') {
      // A handshake error closes the channel.
      if ((await lines.next(2000).catch(() => Buffer.from('timeout'))) !== null) throw new Error('the provider kept the channel open after a handshake error')
      throw new ProviderError(welcome.tag)
    }
    if (welcome.type !== 'welcome') throw new Error(`expected welcome, got ${welcome.type}`)
    seam.verifyProviderWelcome(providerKey, t, welcome.channel_id, welcome.revocation_seq, welcome.proof)
    const channel = new HostChannel(lines, providerKey, seam.checkWelcome(welcome.revocation_seq, log))
    channel.channel_id = welcome.channel_id
    channel.capabilities = seam.negotiateFor('seam.provider', hello.generation, hello.capabilities, auth.generation, auth.capabilities)
    return channel
  }

  /**
   * Sends a frame after checking it is one a relay host may send on this
   * channel: adapter evidence only when seam.money was negotiated.
   */
  send(message: Record<string, any>) {
    seam.decodeBytes('HostToProvider', Buffer.from(JSON.stringify(message)))
    const evidence = message.evidence ?? message.descriptor?.evidence ?? message.receipt?.evidence
    if ((evidence || message.type === 'dispatch_intent') && !this.capabilities.includes('seam.money')) {
      throw new Error('the suite sent adapter evidence without seam.money')
    }
    this.lines.send(message)
  }

  /** Frames the provider sent on its own while the host waited for a reply. */
  unsolicited: Frame[] = []

  /** The next provider frame, decoded. Rejects if the channel closes. */
  async next(timeoutMs?: number): Promise<Frame> {
    return decode('ProviderToHost', await this.lines.next(timeoutMs))
  }

  /**
   * The next frame of `type`. A heartbeat or revoke the provider sends on
   * its own before it is verified and applied as a relay host would, and
   * waiting goes on; any other frame is a failure.
   */
  async expect(type: string, timeoutMs?: number): Promise<Frame> {
    for (;;) {
      const frame = await this.next(timeoutMs)
      if (frame.type === type) return frame
      if (frame.type === 'heartbeat') {
        const hb = this.open(frame.heartbeat, 'heartbeat', 'Heartbeat')
        seam.checkHeartbeat(hb as never, { channel_id: this.channel_id, heartbeat_seq: this.heartbeat_seq }, this.log)
        this.heartbeat_seq = hb.seq
      } else if (frame.type === 'revoke') {
        const r = this.open(frame.revoke, 'revoke', 'Revoke')
        seam.checkRevoke(r as never, this.log.applied)
        this.log = { applied: r.seq, head: Math.max(this.log.head, r.seq) }
      } else throw new Error(`expected ${type}, got ${JSON.stringify(frame)}`)
      this.unsolicited.push(frame)
    }
  }

  /** Resolves once `ms` pass with no frame, or rejects with the frame. */
  async silent(ms: number) {
    let line: Buffer | null
    try {
      line = await this.lines.next(ms)
    } catch {
      return
    }
    if (line) throw new Error(`expected no frame, got ${line.toString()}`)
  }

  /** Opens a signed envelope from the provider as `message`. */
  open(envelope: Frame, payloadType: string, message: string): Frame {
    return seam.openAs(envelope as never, [this.providerKey], payloadType as never, message as never) as Frame
  }

  close() {
    this.lines.stream.end()
  }
}

export class ProviderError extends Error {
  readonly tag: string
  constructor(tag: string) {
    super(`provider error ${tag}`)
    this.tag = tag
  }
}

function decode(message: string, line: Buffer | null): Frame {
  if (!line) throw new Error('the provider closed the channel')
  return seam.decodeBytes(message as never, line) as Frame
}

export { b64 }
