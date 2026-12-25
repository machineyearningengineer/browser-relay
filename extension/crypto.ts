// The extension's half of pairing and of a sealed login (latch docs/SEAM.md C1
// and C2). Runs in Chrome and, for tests, in Node: no Node API here. The
// contract's own JavaScript needs Node, and says it is not constant time.
import { Chacha20Poly1305 } from '@hpke/chacha20poly1305'
import { CipherSuite, HkdfSha256 } from '@hpke/core'
import { DhkemX25519HkdfSha256 } from '@hpke/dhkem-x25519'
import { ed25519 } from '@noble/curves/ed25519.js'
import { p256 } from '@noble/curves/nist.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { hmac } from '@noble/hashes/hmac.js'
import { scryptAsync } from '@noble/hashes/scrypt.js'
import { sha256 } from '@noble/hashes/sha2.js'
import type { Envelope } from '../seam/v1/ts/types.js'

const text = new TextEncoder()
export const utf8 = (s: string) => text.encode(s)
export function concat(...parts: Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}
export function toB64(bytes: Uint8Array) {
  let s = ''
  for (let i = 0; i < bytes.length; i += 8192)
    s += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
/** Canonical unpadded base64url only, as SEAM asks. */
export function fromB64(s: string) {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw Error('Not base64url')
  const bytes = Uint8Array.from(
    atob(s.replace(/-/g, '+').replace(/_/g, '/')),
    (c) => c.charCodeAt(0),
  )
  if (toB64(bytes) !== s) throw Error('Not base64url')
  return bytes
}
const u32 = (n: number) => {
  const out = new Uint8Array(4)
  new DataView(out.buffer).setUint32(0, n)
  return out
}
const u64le = (n: number) => {
  const out = new Uint8Array(8)
  new DataView(out.buffer).setBigUint64(0, BigInt(n), true)
  return out
}
const field = (bytes: Uint8Array) => concat(u32(bytes.length), bytes)

// Signed envelopes.

export const keyId = (key: Uint8Array) => toB64(sha256(key))

const signed = (type: string, payload: Uint8Array) =>
  concat(utf8('latch-seam/v1/envelope\0'), utf8(type), new Uint8Array(1), payload)

export interface Identity {
  key: string
  kid: string
  // Cannot be read out of the browser, only used.
  sign: CryptoKey
}

export async function newIdentity(): Promise<Identity> {
  const pair = (await crypto.subtle.generateKey('Ed25519', false, [
    'sign',
    'verify',
  ])) as CryptoKeyPair
  const key = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))
  return { key: toB64(key), kid: keyId(key), sign: pair.privateKey }
}

export async function signEnvelope(
  me: Identity,
  type: 'sync',
  payload: object,
): Promise<Envelope> {
  const bytes = utf8(JSON.stringify(payload))
  const sig = await crypto.subtle.sign('Ed25519', me.sign, signed(type, bytes))
  return {
    payload_type: type,
    kid: me.kid,
    payload: toB64(bytes),
    sig: toB64(new Uint8Array(sig)),
  } as Envelope
}

/** The payload, if `key` signed this envelope as a `type`. */
export function openEnvelope(e: Envelope, key: string, type: string): unknown {
  const raw = fromB64(key),
    payload = fromB64(e.payload)
  if (
    e.kid !== keyId(raw) ||
    e.payload_type !== type ||
    // Strict: the same rule as the host's.
    !ed25519.verify(fromB64(e.sig), signed(type, payload), raw, { zip215: false })
  )
    throw Error('Not signed by the paired host')
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload))
}

// Sealed logins.

const INFO = 'latch-seam/v1/sync-jar'

/** What a jar opens only for: its sender, site and the four numbers. */
export function jarAad(
  kid: string,
  site: string,
  numbers: [epoch: number, version: number, logouts: number, exported: number],
) {
  return concat(
    utf8(INFO + '\0'),
    ...[kid, site, ...numbers.map(String)].map((s) => field(utf8(s))),
  )
}

export async function sealJar(
  sealingKey: string,
  aad: Uint8Array,
  plain: Uint8Array,
  // For the fixed run only.
  ephemeral?: CryptoKeyPair,
) {
  const suite = new CipherSuite({
    kem: new DhkemX25519HkdfSha256(),
    kdf: new HkdfSha256(),
    aead: new Chacha20Poly1305(),
  })
  const { enc, ct } = await suite.seal(
    {
      recipientPublicKey: await suite.kem.deserializePublicKey(
        fromB64(sealingKey) as any,
      ),
      info: utf8(INFO),
      ...(ephemeral && { ekm: ephemeral }),
    },
    plain as any,
    aad as any,
  )
  return { enc: toB64(new Uint8Array(enc)), ct: toB64(new Uint8Array(ct)) }
}

// Pairing: the person types the code here, so this side is the prover of
// SPAKE2+ (RFC 9383, P256-SHA256-HKDF-SHA256-HMAC-SHA256).

const Point = p256.Point
const Fn = Point.Fn
const M = Point.fromHex('02886e2f97ace46e55ba9dd7242579f2993b64e16ef3dcab95afd497333d8fa12f')
const N = Point.fromHex('03d8bbd6c639c62937b04d997f38c3770719c629d7014d49a24b4f98baa1292b49')
const CONTEXT = utf8('latch-seam/v1/pairing\0')
type P = typeof Point.BASE

const big = (bytes: Uint8Array) =>
  bytes.reduce((n, b) => (n << 8n) | BigInt(b), 0n)
const encode = (p: P) => p.toBytes(false)
const times = (p: P, k: bigint) => (k === 0n ? Point.ZERO : p.multiply(k))

export async function derive(code: string, pairingId: string) {
  const bytes = utf8(code)
  const out = await scryptAsync(
    concat(u64le(bytes.length), bytes, u64le(0), u64le(0)),
    concat(CONTEXT, utf8(pairingId)),
    { N: 2 ** 15, r: 8, p: 1, dkLen: 80 },
  )
  return {
    w0: Fn.create(big(out.subarray(0, 40))),
    w1: Fn.create(big(out.subarray(40))),
  }
}

const list = (names: string[]) => concat(...names.map((n) => field(utf8(n))))

export interface Hello {
  generation: string
  pairing_id: string
  capabilities: string[]
}

export async function prove(
  code: string,
  hello: Hello,
  wants: string[],
  key: Uint8Array,
  // For the contract's fixed run only.
  x: bigint = Fn.fromBytes(p256.utils.randomSecretKey()),
) {
  const { w0, w1 } = await derive(code, hello.pairing_id)
  const share = encode(times(Point.BASE, x).add(times(M, w0)))
  const context = concat(
    CONTEXT,
    ...[
      utf8(hello.generation),
      utf8(hello.pairing_id),
      list(hello.capabilities),
      list(wants),
    ].map(field),
  )
  return {
    share,
    /** Checks the host's answer, and returns what proves this side. */
    finish(hostKey: Uint8Array, hostShare: Uint8Array, confirm: Uint8Array) {
      if (hostShare.length !== 65 || hostShare[0] !== 4) throw Error('Bad share')
      const Y = Point.fromBytes(hostShare)
      Y.assertValidity()
      const base = Y.subtract(times(N, w0))
      const Z = times(base, x),
        V = times(base, w1)
      if (Z.is0() || V.is0()) throw Error('Bad share')
      const transcript = concat(
        ...[
          context,
          key,
          hostKey,
          encode(M),
          encode(N),
          share,
          hostShare,
          encode(Z),
          encode(V),
          Fn.toBytes(w0),
        ].flatMap((f) => [u64le(f.length), f]),
      )
      const keys = hkdf(sha256, sha256(transcript), undefined, utf8('ConfirmationKeys'), 64)
      const want = hmac(sha256, keys.subarray(32), share)
      let differs = confirm.length ^ want.length
      for (let i = 0; i < want.length; i++) differs |= want[i]! ^ (confirm[i] ?? 0)
      if (differs) throw Error('Wrong code')
      return hmac(sha256, keys.subarray(0, 32), hostShare)
    },
  }
}
