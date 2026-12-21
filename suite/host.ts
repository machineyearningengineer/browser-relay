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
  static async open(stream: Duplex, keys: Keys, providerKey: Buffer, log: Position = { applied: 0, head: 0 }) {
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
    lines.send({ ...auth, proof: signBytes(keys, seam.providerTranscriptBytes(t, 'host')) })
    const welcome = decode('ProviderHandshake', await lines.next())
    if (welcome.type === 'error') throw new ProviderError(welcome.tag)
    if (welcome.type !== 'welcome') throw new Error(`expected welcome, got ${welcome.type}`)
    seam.verifyProviderWelcome(providerKey, t, welcome.channel_id, welcome.revocation_seq, welcome.proof)
    const channel = new HostChannel(lines, providerKey, seam.checkWelcome(welcome.revocation_seq, log))
    channel.channel_id = welcome.channel_id
    channel.capabilities = seam.negotiate(hello.generation, hello.capabilities, auth.generation, auth.capabilities)
    return channel
  }

  /** Sends a frame after checking it is one a relay host may send. */
  send(message: object) {
    seam.decodeBytes('HostToProvider', Buffer.from(JSON.stringify(message)))
    this.lines.send(message)
  }

  /** The next provider frame, decoded. Rejects if the channel closes. */
  async next(timeoutMs?: number): Promise<Frame> {
    return decode('ProviderToHost', await this.lines.next(timeoutMs))
  }

  /** The next frame, which must be of `type`. */
  async expect(type: string, timeoutMs?: number): Promise<Frame> {
    const frame = await this.next(timeoutMs)
    if (frame.type !== type) throw new Error(`expected ${type}, got ${JSON.stringify(frame)}`)
    return frame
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
