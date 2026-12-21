// Framing, keys and signing shared by the suite's relay host and the
// reference provider. The contract is latch's seam/v1, vendored in ../seam.
import { generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto'
import type { Duplex } from 'node:stream'
import * as seam from '../seam/v1/ts/decode.mjs'
import type { Envelope, PayloadType } from '../seam/v1/ts/types.js'

export { seam }
export const b64 = seam.b64urlEncode
export const unb64 = seam.b64urlDecode
export const nonce = () => b64(randomBytes(32))

/** An Ed25519 key pair; `public` is the raw 32-byte key. */
export interface Keys {
  private: KeyObject
  public: Buffer
  kid: string
}

export function newKeys(): Keys {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const raw = unb64(publicKey.export({ format: 'jwk' }).x as string)
  return { private: privateKey, public: raw, kid: seam.keyId(raw) }
}

export const signBytes = (keys: Keys, bytes: Buffer) => b64(sign(null, bytes, keys.private))

/** A signed envelope over the payload's exact JSON bytes. */
export function envelope(keys: Keys, payloadType: PayloadType, payload: object): Envelope {
  const bytes = Buffer.from(JSON.stringify(payload))
  return {
    payload_type: payloadType,
    kid: keys.kid,
    payload: b64(bytes),
    sig: signBytes(keys, seam.envelopeSigningInput(payloadType, bytes)),
  }
}

/**
 * One JSON object per line, ended by LF, at most 1 MiB, on a byte stream
 * (the seam's framing). `next()` returns the raw bytes of the next line;
 * the caller decodes them as the message it expects.
 */
export class Lines {
  private buffer = Buffer.alloc(0)
  private queue: Buffer[] = []
  private waiting: ((line: Buffer | null) => void)[] = []
  private ended = false
  readonly stream: Duplex

  constructor(stream: Duplex) {
    this.stream = stream
    stream.on('data', (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk])
      for (let i = this.buffer.indexOf(10); i >= 0; i = this.buffer.indexOf(10)) {
        this.push(this.buffer.subarray(0, i))
        this.buffer = this.buffer.subarray(i + 1)
      }
      if (this.buffer.length > seam.MAX_MESSAGE_BYTES) stream.destroy(new Error('line too long'))
    })
    const end = () => {
      this.ended = true
      for (const w of this.waiting.splice(0)) w(null)
    }
    stream.on('end', end)
    stream.on('close', end)
    stream.on('error', end)
  }

  private push(line: Buffer) {
    const w = this.waiting.shift()
    if (w) w(line)
    else this.queue.push(line)
  }

  /**
   * The next line, or null once the peer has closed. Rejects after
   * `timeoutMs`; 0 waits without a timer.
   */
  next(timeoutMs = 5000): Promise<Buffer | null> {
    const queued = this.queue.shift()
    if (queued) return Promise.resolve(queued)
    if (this.ended) return Promise.resolve(null)
    return new Promise((resolve, reject) => {
      if (timeoutMs === 0) {
        this.waiting.push(resolve)
        return
      }
      const timer = setTimeout(() => {
        this.waiting.splice(this.waiting.indexOf(done), 1)
        reject(new Error(`no frame within ${timeoutMs} ms`))
      }, timeoutMs)
      const done = (line: Buffer | null) => {
        clearTimeout(timer)
        resolve(line)
      }
      this.waiting.push(done)
    })
  }

  /** Whether a frame arrives within `ms`; used to assert silence. */
  async quiet(ms: number): Promise<boolean> {
    try {
      return (await this.next(ms)) === null
    } catch {
      return true
    }
  }

  send(value: object) {
    this.stream.write(JSON.stringify(value) + '\n')
  }

  sendRaw(bytes: string) {
    this.stream.write(bytes + '\n')
  }
}
