// SPAKE2+ pairing for seam/v1 (RFC 9383, P256-SHA256-HKDF-SHA256-HMAC-SHA256).
// A hand-written mirror of ../rust/src/pairing.rs for the fixture runner and
// reference provider; pairing.json in ../fixtures holds both to the same
// bytes. The curve arithmetic uses BigInt and is not constant-time: use it to
// test, not to pair real devices.
// Needs only Node's built-in modules.

import { createHash, createHmac, hkdfSync, scryptSync, timingSafeEqual } from 'node:crypto'
import { SeamError, b64urlDecode } from './decode.mjs'

export const PAIRING_CONTEXT = Buffer.from('latch-seam/v1/pairing\0')
export const SCRYPT_LOG_N = 15

const p = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn
const n = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n
const b = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn
const G = {
  x: 0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296n,
  y: 0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5n,
}

const mod = (a, m = p) => ((a % m) + m) % m
function pow(base, exp, m = p) {
  let out = 1n
  base = mod(base, m)
  while (exp > 0n) {
    if (exp & 1n) out = (out * base) % m
    base = (base * base) % m
    exp >>= 1n
  }
  return out
}
const inv = (a) => pow(a, p - 2n)
const onCurve = ({ x, y }) => mod(y * y - (x * x * x - 3n * x + b)) === 0n

// Affine points; null is the identity.
function add(P, Q) {
  if (P === null) return Q
  if (Q === null) return P
  if (P.x === Q.x) {
    if (mod(P.y + Q.y) === 0n) return null
    const l = mod((3n * P.x * P.x - 3n) * inv(2n * P.y))
    const x = mod(l * l - 2n * P.x)
    return { x, y: mod(l * (P.x - x) - P.y) }
  }
  const l = mod((Q.y - P.y) * inv(Q.x - P.x))
  const x = mod(l * l - P.x - Q.x)
  return { x, y: mod(l * (P.x - x) - P.y) }
}
const neg = (P) => (P === null ? null : { x: P.x, y: mod(-P.y) })
function mul(P, k) {
  let out = null
  for (let bit = BigInt(k.toString(2).length) - 1n; bit >= 0n; bit--) {
    out = add(out, out)
    if ((k >> bit) & 1n) out = add(out, P)
  }
  return out
}

const big = (bytes) => (bytes.length === 0 ? 0n : BigInt(`0x${Buffer.from(bytes).toString('hex')}`))
const be32 = (v) => Buffer.from(v.toString(16).padStart(64, '0'), 'hex')
const scalar = (bytes) => mod(big(bytes), n)

/** SEC1 uncompressed encoding. */
export const encode = (P) => Buffer.concat([Buffer.from([4]), be32(P.x), be32(P.y)])

function decompress(hex) {
  const bytes = Buffer.from(hex, 'hex')
  const x = big(bytes.subarray(1))
  let y = pow(x * x * x - 3n * x + b, (p + 1n) / 4n)
  if (Number(y & 1n) !== (bytes[0] & 1)) y = p - y
  return { x, y }
}

// RFC 9383 section 4 constants for P-256.
const M = decompress('02886e2f97ace46e55ba9dd7242579f2993b64e16ef3dcab95afd497333d8fa12f')
const N = decompress('03d8bbd6c639c62937b04d997f38c3770719c629d7014d49a24b4f98baa1292b49')

/** Decodes a 65-byte SEC1 point on the curve, or auth.bad_share. */
export function decodePoint(bytes) {
  if (bytes.length !== 65 || bytes[0] !== 4) throw new SeamError('auth.bad_share')
  const P = { x: big(bytes.subarray(1, 33)), y: big(bytes.subarray(33)) }
  if (P.x >= p || P.y >= p || !onCurve(P)) throw new SeamError('auth.bad_share')
  return P
}

/** A `P256Point` from the wire, checked; returns its 65 bytes. */
export function shareFromWire(text) {
  let bytes
  try {
    bytes = b64urlDecode(text)
  } catch {
    throw new SeamError('auth.bad_share')
  }
  decodePoint(bytes)
  return bytes
}

const u64le = (v) => {
  const out = Buffer.alloc(8)
  out.writeBigUInt64LE(BigInt(v))
  return out
}
const field4 = (bytes) => {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(bytes.length)
  return Buffer.concat([len, bytes])
}
const capabilityList = (list) => Buffer.concat(list.map((c) => field4(Buffer.from(c))))

/**
 * `w0` and `w1` from the code: scrypt (N = 2^15, r = 8, p = 1, 80 bytes) of
 * len(code) || code || len("") || len("") with 8-byte little-endian lengths,
 * salted with PAIRING_CONTEXT || pairing_id; each 40-byte half read
 * big-endian and reduced mod the group order. Returns 32-byte big-endian
 * scalars.
 */
export function derive(code, pairingId) {
  const codeBytes = Buffer.from(code)
  const password = Buffer.concat([u64le(codeBytes.length), codeBytes, u64le(0), u64le(0)])
  const salt = Buffer.concat([PAIRING_CONTEXT, Buffer.from(pairingId)])
  const out = scryptSync(password, salt, 80, { N: 2 ** SCRYPT_LOG_N, r: 8, p: 1, maxmem: 64 * 1024 * 1024 })
  return { w0: be32(scalar(out.subarray(0, 40))), w1: be32(scalar(out.subarray(40))) }
}

/** The verifier's registration record L = w1·P. */
export const registration = (w1) => encode(mul(G, scalar(w1)))

/** The pairing context: generation, pairing ID, hello and share capabilities. */
export const context = (generation, pairingId, helloCapabilities, shareCapabilities) =>
  Buffer.concat([
    PAIRING_CONTEXT,
    ...[Buffer.from(generation), Buffer.from(pairingId), capabilityList(helloCapabilities), capabilityList(shareCapabilities)].map(field4),
  ])

/** X = x·P + w0·M. */
export const proverShare = (x, w0) => encode(add(mul(G, scalar(x)), mul(M, scalar(w0))))
/** Y = y·P + w0·N. */
export const verifierShare = (y, w0) => encode(add(mul(G, scalar(y)), mul(N, scalar(w0))))

const hmac = (key, message) => createHmac('sha256', key).update(message).digest()

function keys(parties, w0, Z, V) {
  if (Z === null || V === null) throw new SeamError('auth.bad_share')
  const fields = [
    parties.context,
    parties.proverKey,
    parties.verifierKey,
    encode(M),
    encode(N),
    parties.shareP,
    parties.shareV,
    encode(Z),
    encode(V),
    w0,
  ]
  const transcript = Buffer.concat(fields.flatMap((f) => [u64le(f.length), Buffer.from(f)]))
  const kMain = createHash('sha256').update(transcript).digest()
  const confirm = Buffer.from(hkdfSync('sha256', kMain, Buffer.alloc(0), 'ConfirmationKeys', 64))
  const kShared = Buffer.from(hkdfSync('sha256', kMain, Buffer.alloc(0), 'SharedKey', 32))
  const kConfirmP = confirm.subarray(0, 32)
  const kConfirmV = confirm.subarray(32)
  return {
    transcript,
    kMain,
    kConfirmP,
    kConfirmV,
    kShared,
    confirmP: hmac(kConfirmP, parties.shareV),
    confirmV: hmac(kConfirmV, parties.shareP),
  }
}

/**
 * The prover's side. `parties` holds context, proverKey, verifierKey (raw
 * Ed25519 keys), shareP and shareV (65-byte points).
 */
export function proverFinish(x, { w0, w1 }, parties) {
  const base = add(decodePoint(parties.shareV), neg(mul(N, scalar(w0))))
  return keys(parties, w0, mul(base, scalar(x)), mul(base, scalar(w1)))
}

/** The verifier's side, from y, w0 and the registration record L. */
export function verifierFinish(y, w0, L, parties) {
  const base = add(decodePoint(parties.shareP), neg(mul(M, scalar(w0))))
  return keys(parties, w0, mul(base, scalar(y)), mul(decodePoint(L), scalar(y)))
}

/** Checks a received confirmation, or auth.bad_confirmation. */
export function checkConfirmation(key, share, received) {
  let mac
  try {
    mac = b64urlDecode(received)
  } catch {
    throw new SeamError('auth.bad_confirmation')
  }
  const want = hmac(key, share)
  if (mac.length !== want.length || !timingSafeEqual(mac, want)) throw new SeamError('auth.bad_confirmation')
}
