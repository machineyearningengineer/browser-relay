// The seam/v1 decoding stages for JavaScript: parse, schema, authentication
// and meaning. A hand-written mirror of ../rust/src/{json,decode,sign,meaning}.rs;
// the shared fixtures in ../fixtures hold both to the same results.
// Needs only Node's built-in modules and the generated ./validate.mjs.

import { createHash, createPublicKey, verify } from 'node:crypto'
import * as validators from './validate.mjs'

export const GENERATION = 'seam/v1'
export const MAX_MESSAGE_BYTES = 1024 * 1024
export const MAX_DEPTH = 32
const MAX_INTEGER = Number.MAX_SAFE_INTEGER

/** A rejected message. `tag` is one of the schema's ErrorTag values. */
export class SeamError extends Error {
  constructor(tag) {
    super(tag)
    this.name = 'SeamError'
    this.tag = tag
  }
}
const fail = (tag) => {
  throw new SeamError(tag)
}

/** The stage a tag belongs to: parse, schema, auth or meaning. */
export const stageOf = (tag) => tag.split('.')[0]

// ---- parse ---------------------------------------------------------------

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/** Parses one message under the strict rules in ../rust/src/json.rs. */
export function parse(bytes) {
  if (bytes.length > MAX_MESSAGE_BYTES) fail('parse.too_large')
  let text
  try {
    text = utf8.decode(bytes)
  } catch {
    fail('parse.malformed')
  }
  const r = new Reader(text)
  r.ws()
  const value = r.value(0)
  r.ws()
  if (r.pos !== text.length) fail('parse.malformed')
  return value
}

class Reader {
  constructor(text) {
    this.s = text
    this.pos = 0
  }
  peek() {
    return this.s[this.pos]
  }
  next() {
    if (this.pos >= this.s.length) fail('parse.malformed')
    return this.s[this.pos++]
  }
  expect(c) {
    if (this.next() !== c) fail('parse.malformed')
  }
  ws() {
    while (' \t\n\r'.includes(this.peek() ?? 'x')) this.pos++
  }
  value(depth) {
    const c = this.peek()
    if (c === '{') return this.object(depth + 1)
    if (c === '[') return this.array(depth + 1)
    if (c === '"') return this.string()
    if (c === 't') return this.literal('true', true)
    if (c === 'f') return this.literal('false', false)
    if (c === 'n') return this.literal('null', null)
    if (c === '-' || (c >= '0' && c <= '9')) return this.number()
    fail('parse.malformed')
  }
  literal(word, value) {
    if (this.s.startsWith(word, this.pos)) {
      this.pos += word.length
      return value
    }
    fail('parse.malformed')
  }
  object(depth) {
    if (depth > MAX_DEPTH) fail('parse.too_deep')
    this.expect('{')
    const out = {}
    const seen = new Set()
    this.ws()
    if (this.peek() === '}') {
      this.pos++
      return out
    }
    for (;;) {
      this.ws()
      if (this.peek() !== '"') fail('parse.malformed')
      const key = this.string()
      this.ws()
      this.expect(':')
      this.ws()
      const value = this.value(depth)
      if (seen.has(key)) fail('parse.duplicate_key')
      seen.add(key)
      Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true })
      this.ws()
      const c = this.next()
      if (c === '}') return out
      if (c !== ',') fail('parse.malformed')
    }
  }
  array(depth) {
    if (depth > MAX_DEPTH) fail('parse.too_deep')
    this.expect('[')
    const out = []
    this.ws()
    if (this.peek() === ']') {
      this.pos++
      return out
    }
    for (;;) {
      this.ws()
      out.push(this.value(depth))
      this.ws()
      const c = this.next()
      if (c === ']') return out
      if (c !== ',') fail('parse.malformed')
    }
  }
  number() {
    const negative = this.peek() === '-'
    if (negative) this.pos++
    const start = this.pos
    const first = this.next()
    if (first === '0') {
      if (/[0-9]/.test(this.peek() ?? '')) fail('parse.malformed')
    } else if (first >= '1' && first <= '9') {
      while (/[0-9]/.test(this.peek() ?? '')) this.pos++
    } else {
      fail('parse.malformed')
    }
    if ('.eE'.includes(this.peek() ?? 'x')) fail('parse.bad_number')
    const digits = this.s.slice(start, this.pos)
    if (digits.length > 16) fail('parse.bad_number')
    const magnitude = Number(digits)
    if (magnitude > MAX_INTEGER) fail('parse.bad_number')
    if (negative && magnitude === 0) fail('parse.bad_number')
    return negative ? -magnitude : magnitude
  }
  string() {
    this.expect('"')
    let out = ''
    for (;;) {
      const start = this.pos
      while (this.pos < this.s.length) {
        const c = this.s.charCodeAt(this.pos)
        if (c === 0x22 || c === 0x5c || c < 0x20) break
        this.pos++
      }
      out += this.s.slice(start, this.pos)
      const c = this.next()
      if (c === '"') return out
      if (c !== '\\') fail('parse.malformed')
      out += this.escape()
    }
  }
  escape() {
    const c = this.next()
    const simple = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' }
    if (Object.hasOwn(simple, c)) return simple[c]
    if (c !== 'u') fail('parse.malformed')
    const first = this.hex4()
    if (first >= 0xdc00 && first <= 0xdfff) fail('parse.malformed')
    if (first >= 0xd800 && first <= 0xdbff) {
      this.expect('\\')
      this.expect('u')
      const second = this.hex4()
      if (second < 0xdc00 || second > 0xdfff) fail('parse.malformed')
      return String.fromCharCode(first, second)
    }
    return String.fromCharCode(first)
  }
  hex4() {
    const h = this.s.slice(this.pos, this.pos + 4)
    if (!/^[0-9A-Fa-f]{4}$/.test(h)) fail('parse.malformed')
    this.pos += 4
    return parseInt(h, 16)
  }
}

// ---- schema --------------------------------------------------------------

/** The messages the schema defines, by name. */
export const MESSAGES = Object.keys(validators)

/** Parse and schema stages: returns the checked value. */
export function decodeBytes(message, bytes) {
  const check = validators[message]
  if (!check) throw new Error(`unknown message ${message}`)
  const value = parse(bytes)
  if (!check(value)) fail('schema.invalid')
  if (ORIGIN_MESSAGES.has(message) && ![value.origin, value.initiator].every((o) => typeof o !== 'string' || canonicalOrigin(o))) fail('schema.invalid')
  if (message === 'Descriptor' && !urlAtOrigin(value)) fail('schema.invalid')
  return value
}

const ORIGIN_MESSAGES = new Set(['Decision', 'Approval', 'Descriptor'])

/**
 * Whether a schema-valid origin is exactly how the WHATWG URL standard
 * serializes it, so two spellings of one origin cannot both pass: no default
 * port, a port from 1 to 65535 without leading zeros, a host that ends in a
 * number only as a dotted-decimal IPv4 address, and an IPv6 address in its
 * compressed form. Domain labels are not checked further: xn-- labels are
 * compared as written, without punycode validation (which differs across
 * Node versions).
 */
export function canonicalOrigin(origin) {
  const [scheme, authority] = origin.split('://')
  const colon = authority.lastIndexOf(':')
  const hasPort = colon !== -1 && !authority.slice(colon).includes(']')
  const host = hasPort ? authority.slice(0, colon) : authority
  if (hasPort) {
    const port = authority.slice(colon + 1)
    if (port.startsWith('0') || port === (scheme === 'https' ? '443' : '80') || Number(port) > 65535) return false
  }
  if (host.startsWith('[')) {
    try {
      return new URL(`http://${host}`).hostname === host
    } catch {
      return false
    }
  }
  const last = host.slice(host.lastIndexOf('.') + 1)
  if (!/^([0-9]+|0x[0-9a-f]*)$/.test(last)) return true
  const octets = host.split('.')
  return octets.length === 4 && octets.every((o) => /^(0|[1-9][0-9]{0,2})$/.test(o) && Number(o) <= 255)
}

// Whether a schema-valid descriptor's url, unless absent or about:blank, has
// exactly the descriptor's origin as its scheme and authority. Both omit
// default ports, so :443 on one side only fails. A WebSocket always has a
// handshake URL, never about:blank.
function urlAtOrigin({ url, origin, op }) {
  if (typeof url !== 'string' || typeof origin !== 'string') return true
  if (url === 'about:blank') return op !== 'websocket'
  const start = url.indexOf('://') + 3
  const slash = url.indexOf('/', start)
  return url.slice(0, slash === -1 ? url.length : slash) === origin
}

export const b64urlEncode = (bytes) => Buffer.from(bytes).toString('base64url')

/** Unpadded, canonical base64url, or schema.invalid. */
export function b64urlDecode(text) {
  if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) fail('schema.invalid')
  const bytes = Buffer.from(text, 'base64url')
  if (b64urlEncode(bytes) !== text) fail('schema.invalid')
  return bytes
}

// ---- authentication ------------------------------------------------------

const ENVELOPE_CONTEXT = Buffer.from('latch-seam/v1/envelope\0')
const HANDSHAKE_CONTEXT = Buffer.from('latch-seam/v1/handshake\0')

const sha256 = (bytes) => createHash('sha256').update(bytes).digest()

/** The key ID of a raw 32-byte Ed25519 public key. */
export const keyId = (publicKey) => b64urlEncode(sha256(publicKey))

const P = (1n << 255n) - 19n
const L = (1n << 252n) + 27742317777372353535851937790883648493n
// The canonical encodings of the eight points of small order.
const SMALL_ORDER = new Set([
  '0000000000000000000000000000000000000000000000000000000000000000',
  '0000000000000000000000000000000000000000000000000000000000000080',
  '0100000000000000000000000000000000000000000000000000000000000000',
  '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05',
  '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85',
  'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a',
  'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa',
  'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
])

const littleEndian = (bytes) => bytes.reduceRight((n, b) => (n << 8n) | BigInt(b), 0n)

// A canonical point encoding (y below p; no sign bit when x is 0) outside the
// small-order subgroup. Encodings that are not on the curve fail verify().
function strictPoint(bytes) {
  if (bytes.length !== 32) return false
  const y = littleEndian(bytes) & ((1n << 255n) - 1n)
  if (y >= P) return false
  if (bytes[31] & 0x80 && (y === 1n || y === P - 1n)) return false
  return !SMALL_ORDER.has(Buffer.from(bytes).toString('hex'))
}

/**
 * Strict Ed25519 verification, identical to latch-seam's on every Node
 * version: canonical key and R outside the small-order subgroup, S below the
 * group order, then the cofactorless check.
 */
export function ed25519Verify(publicKey, data, sig) {
  if (sig.length !== 64 || !strictPoint(publicKey) || !strictPoint(sig.subarray(0, 32))) return false
  if (littleEndian(sig.subarray(32)) >= L) return false
  try {
    const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: b64urlEncode(publicKey) }, format: 'jwk' })
    return verify(null, data, key, sig)
  } catch {
    return false
  }
}

export const envelopeSigningInput = (payloadType, payload) =>
  Buffer.concat([ENVELOPE_CONTEXT, Buffer.from(payloadType), Buffer.from([0]), payload])

/**
 * Verifies an envelope against trusted raw public keys and returns its
 * payload bytes. Order: auth.unknown_key, auth.bad_signature,
 * auth.wrong_payload_type.
 */
export function openEnvelope(envelope, keys, want) {
  const key = keys.find((k) => keyId(k) === envelope.kid)
  if (!key) fail('auth.unknown_key')
  const payload = b64urlDecode(envelope.payload)
  const sig = b64urlDecode(envelope.sig)
  if (!ed25519Verify(key, envelopeSigningInput(envelope.payload_type, payload), sig)) fail('auth.bad_signature')
  if (envelope.payload_type !== want) fail('auth.wrong_payload_type')
  return payload
}

/** Opens an envelope and runs parse and schema on its payload. */
export const openAs = (envelope, keys, want, message) => decodeBytes(message, openEnvelope(envelope, keys, want))

/** The bytes the session key signs in `auth`. */
export function transcriptBytes({ generation, nonce, leaseSha256, binding, bindingValue, scope, helloCapabilities, authCapabilities }) {
  const capabilities = (list) => Buffer.concat(list.map((c) => field(Buffer.from(c))))
  return Buffer.concat([
    HANDSHAKE_CONTEXT,
    ...[
      Buffer.from(generation),
      nonce,
      leaseSha256,
      Buffer.from(binding),
      bindingValue,
      Buffer.from(scope),
      capabilities(helloCapabilities),
      capabilities(authCapabilities),
    ].map(field),
  ])
}

// The binding value's length: nothing for unix; for tls-exporter, the RFC 9266
// exporter (label EXPORTER-Channel-Binding, empty context, 32 bytes).
const BINDING_LENGTH = { unix: 0, 'tls-exporter': 32 }

// A 4-byte big-endian length, then the bytes.
function field(bytes) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(bytes.length)
  return Buffer.concat([len, bytes])
}

/**
 * The authentication stage for an `auth` frame. `ctx` holds providerKeys
 * (raw public keys), nonce and bindingValue (bytes), binding,
 * helloCapabilities and nowMs.
 * Returns the session lease.
 */
export function verifyAuth(ctx, auth) {
  const payload = openEnvelope(auth.lease, ctx.providerKeys, 'session_lease')
  const lease = decodeBytes('SessionLease', payload)
  if (ctx.nowMs < lease.issued_at_ms) fail('auth.not_yet_valid')
  if (ctx.nowMs >= lease.expires_at_ms) fail('auth.expired')
  if (ctx.bindingValue.length !== BINDING_LENGTH[ctx.binding]) fail('auth.bad_signature')
  const transcript = transcriptBytes({
    generation: auth.generation,
    nonce: ctx.nonce,
    leaseSha256: sha256(payload),
    binding: ctx.binding,
    bindingValue: ctx.bindingValue,
    scope: auth.scope,
    helloCapabilities: ctx.helloCapabilities,
    authCapabilities: auth.capabilities,
  })
  if (!ed25519Verify(b64urlDecode(lease.session_key), transcript, b64urlDecode(auth.proof))) fail('auth.bad_signature')
  if (!lease.scopes.includes(auth.scope)) fail('auth.scope')
  return lease
}

// ---- meaning -------------------------------------------------------------

/** Generation and capability negotiation; returns the capabilities in use. */
export function negotiate(hostGeneration, hostCapabilities, clientGeneration, clientCapabilities) {
  if (hostGeneration !== clientGeneration) fail('meaning.version_mismatch')
  const common = hostCapabilities.filter((c) => clientCapabilities.includes(c))
  if (common.length === 0) fail('meaning.no_common_capability')
  return common
}

/** Deep equality of JSON values. */
export function jsonEqual(a, b) {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a)) return a.length === b.length && a.every((x, i) => jsonEqual(x, b[i]))
  const ka = Object.keys(a)
  return ka.length === Object.keys(b).length && ka.every((k) => Object.hasOwn(b, k) && jsonEqual(a[k], b[k]))
}

/**
 * Checks a verified decision against the held operation ({operation_id,
 * origin, class, epoch, ticket?}) and clock ({nowMs, consumed}).
 */
export function checkDecision(d, held, clock) {
  if (clock.nowMs >= d.expires_at_ms) fail('meaning.expired')
  if (d.operation_id !== held.operation_id || d.origin !== held.origin || d.class !== held.class) {
    fail('meaning.wrong_operation')
  }
  if (d.epoch !== held.epoch) fail('meaning.stale_epoch')
  if ((d.ticket ?? null) !== (held.ticket ?? null)) fail('meaning.stale_ticket')
  if (clock.consumed.includes(d.decision_id)) fail('meaning.replay')
}

/**
 * Checks a verified approval against the held operation (as for decisions,
 * plus request_id, decision_id and evidence) and clock.
 */
export function checkApproval(a, held, clock) {
  if (clock.nowMs >= a.expires_at_ms) fail('meaning.expired')
  if (
    a.operation_id !== held.operation_id ||
    a.origin !== held.origin ||
    a.request_id !== held.request_id ||
    a.decision_id !== held.decision_id ||
    !jsonEqual(a.evidence ?? null, held.evidence ?? null)
  ) {
    fail('meaning.wrong_operation')
  }
  if (a.epoch !== held.epoch) fail('meaning.stale_epoch')
  if (a.ticket !== (held.ticket ?? null)) fail('meaning.stale_ticket')
  if (clock.consumed.includes(a.approval_id)) fail('meaning.replay')
}
