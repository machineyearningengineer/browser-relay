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
  if (message === 'JarContents' && bytes.length > JAR_PLAINTEXT_LIMIT) fail('parse.too_large')
  const value = parse(bytes)
  if (!check(value)) fail('schema.invalid')
  // A describe message carries a descriptor, checked as one.
  const checked = ORIGIN_MESSAGES.has(message) ? value : message === 'HostToProvider' && value.type === 'describe' ? value.descriptor : null
  if (checked && !([checked.origin, checked.initiator].every((o) => typeof o !== 'string' || canonicalOrigin(o)) && urlAtOrigin(checked) && reportedWell(checked))) {
    fail('schema.invalid')
  }
  const ceremony = message === 'PasskeyApproval' || (message === 'HostToProvider' && value.type === 'passkey_request') ? value.ceremony : null
  if (ceremony && !originInRp(ceremony)) fail('schema.invalid')
  if (message === 'SessionLease' && !parentOutlives(value)) fail('schema.invalid')
  if (message === 'SyncReply' && !syncStateConsistent(value.state)) fail('schema.invalid')
  if ((message === 'SiteRecipe' || message === 'JarContents') && !(recipeOriginsCanonical(value) && recipeWellFormed(message, value))) {
    fail('schema.invalid')
  }
  return value
}

/**
 * Whether a schema-valid ceremony's origin may use its RP ID: canonical, its
 * host is the RP ID or below it, and its scheme is https, or http on
 * localhost. The browser applies the whole WebAuthn rule first.
 */
function originInRp({ origin, rp_id: rpId }) {
  const [scheme, authority] = origin.split('://')
  const host = authority.split(':')[0]
  const below = (parent) => host === parent || host.endsWith(`.${parent}`)
  return canonicalOrigin(origin) && below(rpId) && (scheme === 'https' || below('localhost'))
}

/** A session lease that gives its parent's expiry names that parent and does not outlive it. */
const parentOutlives = (lease) =>
  lease.parent_expires_at_ms === undefined || (lease.parent_lease_id !== undefined && lease.expires_at_ms <= lease.parent_expires_at_ms)

/** A sync state a relay host can hold: a locked switch is off, and each site appears once. */
function syncStateConsistent(state) {
  if (state.locked && state.sync !== 'off') return false
  const sites = state.sites.map((s) => s.site)
  return new Set(sites).size === sites.length
}

/** Only a WebSocket is reported_only, and the field is absent or true. */
const reportedWell = (d) => d.reported_only === undefined || (d.reported_only === true && d.op === 'websocket')

const ORIGIN_MESSAGES = new Set(['Decision', 'Approval', 'Descriptor'])

/**
 * Every origin in a site recipe or jar (`origins`, and each `origin` and
 * partition `top_level_site` at any depth) is canonical.
 */
function recipeOriginsCanonical(value) {
  if (Array.isArray(value)) return value.every(recipeOriginsCanonical)
  if (value === null || typeof value !== 'object') return true
  return Object.entries(value).every(([key, v]) => {
    if ((key === 'origin' || key === 'top_level_site') && typeof v === 'string') return canonicalOrigin(v)
    if (key === 'origins' && Array.isArray(v)) return v.every((o) => typeof o === 'string' && canonicalOrigin(o))
    return recipeOriginsCanonical(v)
  })
}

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
  checkBindingLength(ctx.binding, ctx.bindingValue)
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

function checkBindingLength(binding, value) {
  if (value.length !== BINDING_LENGTH[binding]) fail('auth.bad_signature')
}

const PROVIDER_CONTEXT = Buffer.from('latch-seam/v1/provider\0')

/**
 * The bytes a provider-channel proof signs. `role` is 'host' (auth) or
 * 'provider' (welcome); `welcome` is {channelId, revocationSeq} for the
 * provider's proof and absent for the host's. `t` holds generation,
 * providerNonce, hostNonce, binding, bindingValue, helloCapabilities,
 * authCapabilities and hostKid.
 */
export function providerTranscriptBytes(t, role, welcome) {
  const capabilities = (list) => Buffer.concat(list.map((c) => field(Buffer.from(c))))
  return Buffer.concat([
    PROVIDER_CONTEXT,
    ...[
      Buffer.from(role),
      Buffer.from(t.generation),
      t.providerNonce,
      t.hostNonce,
      Buffer.from(t.binding),
      t.bindingValue,
      capabilities(t.helloCapabilities),
      capabilities(t.authCapabilities),
      Buffer.from(t.hostKid),
      Buffer.from(welcome ? welcome.channelId : ''),
      Buffer.from(welcome ? String(welcome.revocationSeq) : ''),
    ].map(field),
  ])
}

/**
 * The provider's check of a host's `auth`: auth.unknown_key, then the
 * binding length and proof (auth.bad_signature). Returns the host's key.
 */
export function verifyProviderAuth(hostKeys, t, proof) {
  const key = hostKeys.find((k) => keyId(k) === t.hostKid)
  if (!key) fail('auth.unknown_key')
  checkBindingLength(t.binding, t.bindingValue)
  if (!ed25519Verify(key, providerTranscriptBytes(t, 'host'), b64urlDecode(proof))) fail('auth.bad_signature')
  return key
}

/** The host's check of the provider's `welcome` (auth.bad_signature). */
export function verifyProviderWelcome(providerKey, t, channelId, revocationSeq, proof) {
  checkBindingLength(t.binding, t.bindingValue)
  const bytes = providerTranscriptBytes(t, 'provider', { channelId, revocationSeq })
  if (!ed25519Verify(providerKey, bytes, b64urlDecode(proof))) fail('auth.bad_signature')
}

// ---- meaning -------------------------------------------------------------

/** Generation and capability negotiation; returns the capabilities in use. */
export function negotiate(hostGeneration, hostCapabilities, clientGeneration, clientCapabilities) {
  if (hostGeneration !== clientGeneration) fail('meaning.version_mismatch')
  const common = hostCapabilities.filter((c) => clientCapabilities.includes(c))
  if (common.length === 0) fail('meaning.no_common_capability')
  return common
}

/** As negotiate, and the capabilities in common must include `required`. */
export function negotiateFor(required, hostGeneration, hostCapabilities, clientGeneration, clientCapabilities) {
  const common = negotiate(hostGeneration, hostCapabilities, clientGeneration, clientCapabilities)
  if (!common.includes(required)) fail('meaning.no_common_capability')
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
 * Whether an answer's epoch is stale. An action's must be the current one. A
 * page request's may be older, back to driver_since: the first epoch since
 * which no other agent or person took control and the lease was not revoked.
 */
function staleEpoch(epoch, held) {
  if (held.driver_since === undefined) return epoch !== held.epoch
  return epoch < held.driver_since || epoch > held.epoch
}

/**
 * Checks a verified decision against the held operation ({operation_id,
 * origin, class, epoch, driver_since?, ticket?}) and clock ({nowMs,
 * consumed}).
 */
export function checkDecision(d, held, clock) {
  if (clock.nowMs >= d.expires_at_ms) fail('meaning.expired')
  if (d.operation_id !== held.operation_id || d.origin !== held.origin || d.class !== held.class) {
    fail('meaning.wrong_operation')
  }
  if (staleEpoch(d.epoch, held)) fail('meaning.stale_epoch')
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
  if (staleEpoch(a.epoch, held)) fail('meaning.stale_epoch')
  if (a.ticket !== (held.ticket ?? null)) fail('meaning.stale_ticket')
  if (clock.consumed.includes(a.approval_id)) fail('meaning.replay')
}

/**
 * Checks a verified dispatch ack against the intent the host sent
 * ({operation_id, epoch, evidence}).
 */
export function checkDispatchAck(ack, intent, nowMs) {
  if (nowMs >= ack.expires_at_ms) fail('meaning.expired')
  if (ack.operation_id !== intent.operation_id || !jsonEqual(ack.evidence, intent.evidence)) fail('meaning.wrong_operation')
  if (ack.epoch !== intent.epoch) fail('meaning.stale_epoch')
}

/**
 * Checks a verified heartbeat against the channel ({channel_id,
 * heartbeat_seq}) and the host's revocation log position ({applied, head}):
 * a revocation_seq below head is stale (the log never shrinks); one above
 * applied means the host missed revokes and must sync.
 */
export function checkHeartbeat(hb, channel, log) {
  if (hb.channel_id !== channel.channel_id) fail('meaning.wrong_channel')
  if (hb.seq <= channel.heartbeat_seq) fail('meaning.stale_sequence')
  if (hb.revocation_seq < log.head) fail('meaning.stale_sequence')
  if (hb.revocation_seq > log.applied) fail('meaning.sequence_gap')
}

/** Checks a verified revoke is exactly the next after `lastSeq`. */
export function checkRevoke(revoke, lastSeq) {
  if (revoke.seq <= lastSeq) fail('meaning.stale_sequence')
  if (revoke.seq !== lastSeq + 1) fail('meaning.sequence_gap')
}

/**
 * Checks one page of a revocation sync answer against the host's position
 * ({applied, head}); returns the new position. Entries must be in order
 * with no gaps; those at or below applied answered an older request and
 * are skipped, and the host applies only the ones above it. When
 * applied < head after it, the page was partial and the host asks again
 * after applied.
 */
export function checkRevocations(revokes, latestSeq, log) {
  let last = log.applied
  let previous
  for (const r of revokes) {
    // The log starts at 1; nothing is ever applied at 0.
    if (r.seq === 0) fail('meaning.stale_sequence')
    if (previous !== undefined) checkRevoke(r, previous)
    previous = r.seq
    if (r.seq <= log.applied) continue
    checkRevoke(r, last)
    last = r.seq
  }
  if (latestSeq < last || latestSeq < log.head) fail('meaning.stale_sequence')
  if (revokes.length === 0 && latestSeq > log.applied) fail('meaning.sequence_gap')
  return { applied: last, head: latestSeq }
}

/**
 * The position after a provider message named `seq`: head only rises. The
 * host records it even when it refuses the message with
 * meaning.sequence_gap.
 */
export function namedLog(log, seq) {
  return { applied: log.applied, head: Math.max(log.head, seq) }
}

/**
 * Checks a verified welcome's revocation position against the one the host
 * kept from earlier connections ({applied: 0, head: 0} the first time).
 * Below head is meaning.stale_sequence. Returns the new position.
 */
export function checkWelcome(revocationSeq, log) {
  if (revocationSeq < log.head) fail('meaning.stale_sequence')
  return namedLog(log, revocationSeq)
}

/**
 * The provider's check of a receipt against its approval ledger: an
 * approval_id must name an approval the provider issued for this same
 * operation. `approvals` is a list of [approval_id, operation_id].
 */
export function checkReceipt(receipt, approvals) {
  if (receipt.approval_id === undefined) return
  const bound = approvals.find(([id]) => id === receipt.approval_id)
  if (!bound || bound[1] !== receipt.operation_id) fail('meaning.approval_consumed')
}

/**
 * Checks a receipt_answer against the open query ({query_id,
 * operation_ids}): the query ID, then that the receipts, pending and
 * missing name exactly the operations asked about, each once, then each
 * receipt. A pending operation keeps its hold; only a missing one waits
 * for a person.
 */
export function checkReceiptAnswer(answer, query, approvals) {
  if (answer.query_id !== query.query_id) fail('meaning.unknown_operation')
  const seen = new Set()
  for (const op of [...answer.receipts.map((r) => r.operation_id), ...answer.pending, ...answer.missing]) {
    if (!query.operation_ids.includes(op) || seen.has(op)) fail('meaning.wrong_operation')
    seen.add(op)
  }
  if (seen.size !== query.operation_ids.length) fail('meaning.wrong_operation')
  for (const r of answer.receipts) checkReceipt(r, approvals)
}

/** Checks a receipt ack names a receipt still pending ([operation_id, seq]). */
export function checkReceiptAck(operationId, seq, pending) {
  if (!pending.some(([op, s]) => op === operationId && s === seq)) fail('meaning.unknown_operation')
}

/**
 * Latch's check of a lease_request against its own generation and
 * capabilities: they must negotiate and include seam.lease. Returns the
 * capabilities in use, in latch's order.
 */
export function checkLeaseRequest(request, generation, capabilities) {
  return negotiateFor('seam.lease', generation, capabilities, request.generation, request.capabilities)
}

/**
 * Latch's decision on a negotiated lease_request: the LeaseRefusal, in the
 * order the schema lists, or null to issue. `state` is {channel: 'fronted'
 * | 'direct', channelAgent (fronted), grant ({agent, identities, scopes,
 * direct, revoked, expired}) or undefined, unavailable}. The direct path
 * answers only unavailable or not_granted.
 */
export function leaseRefusal(request, state) {
  if (state.unavailable) return 'unavailable'
  let grant
  if (state.channel === 'fronted') {
    if (request.agent !== undefined && request.agent !== state.channelAgent) return 'wrong_agent'
    grant = state.grant?.agent === state.channelAgent ? state.grant : undefined
    if (!grant) return 'not_granted'
    if (grant.revoked) return 'revoked'
  } else {
    grant = state.grant
    if (!grant || grant.agent !== request.agent || !grant.direct || grant.revoked) return 'not_granted'
  }
  const identitiesCovered = (request.identities ?? []).every((id) => grant.identities.includes(id))
  const scopesCovered = request.scopes.every((sc) => grant.scopes.includes(sc))
  if (grant.expired || !identitiesCovered || !scopesCovered) return 'not_granted'
  return null
}

/**
 * Why the provider denies a descriptor before any policy, or null. `lease`
 * is its record of the lease the descriptor names ({identities, revoked,
 * expires_at_ms, parent_expires_at_ms}) or undefined. No lease or a revoked
 * one is `revoked`; an expired one, or an Identity it does not cover, is
 * `not_granted`. For a page descriptor alone the lease counts until its
 * parent expires: the relay host asks past expiry only while the agent's
 * handoff waits, which the provider cannot see.
 */
export function leaseDenies(descriptor, lease, nowMs) {
  if (descriptor.type !== 'action' && descriptor.type !== 'page') return null
  if (!lease || lease.revoked) return 'revoked'
  const ends = (descriptor.type === 'page' ? lease.parent_expires_at_ms : undefined) ?? lease.expires_at_ms
  return nowMs >= ends || !lease.identities.includes(descriptor.identity) ? 'not_granted' : null
}

/** How long after its dispatch an action covers the requests it causes. */
export const ACTION_WINDOW_MS = 10_000

/**
 * What the relay host does with a request a page makes by itself (SEAM C3),
 * in the order written here; null for any descriptor but a page's.
 * `let_through` and `refuse` do not ask the provider, `use_approval` uses up
 * the approval that matches, and `ask` sends the descriptor. If the answer to
 * that is a gate, the request fails at once.
 */
export function pageOutcome(descriptor, source, host, nowMs) {
  if (descriptor.type !== 'page') return null
  if (!source.touched) return 'let_through'
  const { driver } = host
  if (driver.type === 'person' || driver.type === 'nobody') return 'let_through'
  if (descriptor.reported_only) return 'report'
  if (driver.type !== 'agent' || driver.revoked) return 'refuse'
  const ends = (driver.handoff_unresolved ? driver.parent_expires_at_ms : undefined) ?? driver.expires_at_ms
  if (nowMs >= ends || !host.provider_current) return 'refuse'
  const action = host.last_action
  const inWindow =
    action !== undefined &&
    source.tab === action.tab &&
    action.class !== 'read' &&
    action.origin === descriptor.origin &&
    nowMs < action.dispatched_at_ms + ACTION_WINDOW_MS
  if (inWindow || source.redirect_covered_by === descriptor.origin) return 'let_through'
  const same = (a, keys) => keys.every((k) => a[k] === descriptor[k])
  const allowed = host.allows.some(
    (a) =>
      nowMs < a.expires_at_ms &&
      a.lease_id === driver.lease_id &&
      same(a, ['identity', 'op', 'class', 'origin', 'initiator']),
  )
  if (allowed) return 'let_through'
  const approved = host.approvals.some(
    (a) =>
      nowMs < a.expires_at_ms &&
      a.lease_id === driver.lease_id &&
      same(a, ['identity', 'op', 'class', 'origin', 'url', 'method']),
  )
  if (approved) return 'use_approval'
  const waiting = host.open_gates.some((g) => g.agent === driver.agent && same(g, ['identity', 'origin', 'class']))
  return waiting ? 'refuse' : 'ask'
}

/**
 * Whether an unused approval of a read covers one origin of this read, so the
 * relay host uses it up instead of asking again: the same op, lease, Identity
 * and origin. False for every other descriptor, scroll and tab included.
 */
export function readApproved(descriptor, approval, nowMs) {
  return (
    descriptor.type === 'action' &&
    ['read', 'snapshot', 'screenshot'].includes(descriptor.op) &&
    nowMs < approval.expires_at_ms &&
    ['lease_id', 'identity', 'op', 'origin'].every((k) => approval[k] === descriptor[k])
  )
}

/**
 * The adapter's check of a lease reply against its open request: lease and
 * refused must name it (meaning.unknown_operation); a lease's capabilities
 * must include seam.lease and name only capabilities the request offered
 * (meaning.no_common_capability).
 */
export function checkLeaseReply(reply, openRequestId, offered) {
  if (reply.type === 'error') return
  if (reply.request_id !== openRequestId) fail('meaning.unknown_operation')
  if (reply.type === 'lease' && (!reply.capabilities.includes('seam.lease') || !reply.capabilities.every((c) => offered.includes(c)))) {
    fail('meaning.no_common_capability')
  }
}

/** The offline queue limit for a login jar: 24 hours (SEAM C2, P5's QMAX). */
export const SYNC_QUEUE_LIMIT_MS = 24 * 60 * 60 * 1000

/**
 * The relay host's decision on a sync frame from a paired key, in the order
 * SyncOutcome lists (P5's receive); null for a state read. A logout needs
 * only a paired key; a delete applies by its epoch, whatever its sequence
 * number, the switch and whether the host still has a recipe for the site. `host` mirrors the Rust SyncHost: member,
 * last_seq, logouts, sync_on, current, checking, sealing_key, recipe_versions,
 * epoch, selected, valid_session, now_ms.
 */
export function decideSync(frame, host) {
  if (frame.type === 'state') return null
  if (frame.type === 'logout') return 'logout'
  const del = frame.type === 'delete'
  const select = frame.type === 'select'
  const jar = frame.type === 'jar'
  const recipeKnown = jar
    ? host.recipe_versions.includes(frame.recipe_version)
    : !select || host.recipe_versions.length > 0
  if (!host.member) return 'not_member'
  if ((!del && frame.seq <= host.last_seq) || (jar && frame.logouts < host.logouts)) return 'replay'
  if (!del && !host.sync_on) return 'sync_off'
  if (!host.current) return 'unavailable'
  if (host.checking && !select) return 'busy'
  if (jar && frame.sealing_key !== host.sealing_key) return 'stale_host_key'
  if (!recipeKnown) return 'unknown_recipe'
  if (frame.epoch !== host.epoch) return 'stale_epoch'
  if (select) return 'select'
  if (del) return 'delete'
  if (!host.selected) return 'not_selected'
  if (host.now_ms - frame.exported_at_ms > SYNC_QUEUE_LIMIT_MS) return 'expired'
  if (host.valid_session && !frame.replace) return 'kept'
  return 'import'
}

/**
 * The extension's check of a host's sync reply: it must answer one of this
 * key's open frames or reads (meaning.unknown_operation), and its state must
 * not be older than the newest applied (meaning.stale_sequence). `open` is
 * { key_id, seqs, nonces, state_seq }.
 */
export function checkSyncReply(reply, open) {
  const answers = reply.type === 'outcome' ? open.seqs.includes(reply.seq) : open.nonces.includes(reply.nonce)
  if (reply.key_id !== open.key_id || !answers) fail('meaning.unknown_operation')
  if (reply.state.state_seq < open.state_seq) fail('meaning.stale_sequence')
}

/**
 * Whether a revoke, an entry in the provider's log, cuts this lease payload. An
 * agent or identity target cuts the leases issued before it was logged, by log
 * position and never by clock; a lease without one is cut.
 */
export function revokeCuts(revoke, lease) {
  const { target } = revoke
  const before = lease.revocation_seq === undefined || lease.revocation_seq < revoke.seq
  if (target.type === 'lease') return lease.lease_id === target.lease_id || lease.parent_lease_id === target.lease_id
  if (target.type === 'agent') return before && lease.agent === target.agent
  if (target.type === 'identity') return before && lease.identities.includes(target.identity)
  return false
}

/**
 * The relay host's check of a verified passkey_approval against the ceremony
 * it would sign now ({agent, ceremony}), immediately before it signs. If it
 * passes and the outcome is approved, the host durably marks approval_id used
 * and reserves the next counter value in one write, then signs once.
 */
export function checkPasskeyApproval(a, held, clock) {
  if (clock.nowMs >= a.expires_at_ms) fail('meaning.expired')
  const sameButEpoch = { ...a.ceremony, epoch: held.ceremony.epoch }
  const unverified = a.outcome === 'approved' && held.ceremony.verification_required && !a.user_verified
  if (a.agent !== held.agent || !jsonEqual(sameButEpoch, held.ceremony) || unverified) fail('meaning.wrong_operation')
  if (a.ceremony.epoch !== held.ceremony.epoch) fail('meaning.stale_epoch')
  if (clock.consumed.includes(a.approval_id)) fail('meaning.replay')
}

/** The relay host's check of a member grant: it names a key it asked about. */
export function checkMember(member, requested) {
  if (!requested.includes(member.key_id)) fail('meaning.unknown_operation')
}

/** The largest JarContents plaintext, in bytes: the 512 KiB ciphertext limit less the 16-byte tag. */
export const JAR_PLAINTEXT_LIMIT = 512 * 1024 - 16
/** The largest cookie name and value together, in bytes. */
export const COOKIE_SIZE_LIMIT = 4096

const utf8Encode = new TextEncoder()

/**
 * The schema-stage rules for a site recipe or jar that the schema cannot
 * state (../rust/src/recipe.rs, well_formed): each item once, canonical
 * IndexedDB keys, JSON IndexedDB values, no . or .. path segments (OPFS,
 * cookie and signed-out paths), cookie prefix rules (__Secure-, __Host-,
 * __Http-, __Host-Http-), and in a jar secure partitioned and SameSite=None cookies
 * and a 4096-byte name and value.
 */
function recipeWellFormed(message, value) {
  const jar = message === 'JarContents'
  const items = (field) => value[field] ?? []
  const unique = (list, fields) => {
    const ids = list.map((item) => JSON.stringify(fields.map((f) => identity(item[f]))))
    return new Set(ids).size === ids.length
  }
  const jsonOk = (text) => {
    try {
      parse(utf8Encode.encode(text))
      return true
    } catch {
      return false
    }
  }
  const empty = ['cookies', 'local_storage', 'indexed_db', 'opfs'].every((f) => items(f).length === 0)
  return (
    !(jar && empty) &&
    unique(items('cookies'), ['name', 'domain', 'host_only', 'path', 'partition_key']) &&
    unique(items('local_storage'), ['origin', 'key']) &&
    unique(items('indexed_db'), ['origin', 'database', 'store', 'key']) &&
    unique(items('opfs'), ['origin', 'path']) &&
    items('cookies').every((c) => cookieOk(c, jar)) &&
    items('indexed_db').every((i) => idbKeyCanonical(i.key) && (!jar || jsonOk(i.value))) &&
    items('opfs').every((f) => noDotSegments(f.path)) &&
    (value.logged_in?.signed_out_path === undefined || noDotSegments(value.logged_in.signed_out_path))
  )
}

/** A field's value as part of an identity; a partition by its two fields. */
function identity(v) {
  if (v === undefined) return ''
  if (v !== null && typeof v === 'object') return `${JSON.stringify(v.top_level_site)}\u0000${JSON.stringify(v.has_cross_site_ancestor)}`
  return typeof v === 'string' ? v : JSON.stringify(v)
}

function cookieOk(c, jar) {
  const name = c.name.toLowerCase()
  const hostPrefix = name.startsWith('__host-')
  const httpPrefix = name.startsWith('__http-') || name.startsWith('__host-http-')
  const prefixed = hostPrefix || httpPrefix || name.startsWith('__secure-')
  if (hostPrefix && !(c.host_only === true && c.path === '/')) return false
  if (!noDotSegments(c.path)) return false
  if (!jar) return true
  if (httpPrefix && c.http_only !== true) return false
  const needsSecure = prefixed || c.partition_key !== undefined || c.same_site === 'none'
  return (c.secure || !needsSecure) && c.name.length + c.value.length <= COOKIE_SIZE_LIMIT
}

/** An IndexedDB key as canonical JSON: a string, an integer or an array of those. */
function idbKeyCanonical(text) {
  let v
  try {
    v = parse(utf8Encode.encode(text))
  } catch {
    return false
  }
  const key = (x) => typeof x === 'string' || typeof x === 'number' || (Array.isArray(x) && x.every(key))
  return key(v) && JSON.stringify(v) === text
}

/** A path with no . or .. segment. */
function noDotSegments(path) {
  return path.split('/').slice(1).every((s) => s !== '.' && s !== '..')
}

/** A domain at or below the recipe's site. */
function within(domain, site) {
  return domain === site || domain.endsWith(`.${site}`)
}

/** The host of a canonical origin: no scheme, no port. */
function originHost(origin) {
  const authority = origin.slice(origin.indexOf('://') + 3)
  const i = authority.lastIndexOf(':')
  return i !== -1 && !authority.slice(i).includes(']') ? authority.slice(0, i) : authority
}

/**
 * A site recipe's own rules (SEAM C2; ../rust/src/recipe.rs, check_recipe):
 * every origin https at or below the site; every storage item at one of
 * them; a host-only cookie's domain an origin's host, any other cookie's
 * that host or a parent domain of it, at or below the site and not an IPv4
 * address; a partitioned cookie partitioned under the site; the logged-in
 * check's URL at one of the origins (meaning.not_in_recipe).
 */
export function checkRecipe(recipe) {
  const site = recipe.site
  const origins = recipe.origins
  const listed = (o) => origins.includes(o)
  const originsOk = origins.every((o) => o.startsWith('https://') && within(originHost(o), site))
  const cookies = recipe.cookies.every(
    (c) =>
      (c.partition_key === undefined || c.partition_key.top_level_site === `https://${site}`) &&
      (c.host_only || (!/^[0-9.]+$/.test(c.domain) && within(c.domain, site))) &&
      origins.some((o) => {
        const host = originHost(o)
        return host === c.domain || (!c.host_only && within(host, c.domain))
      }),
  )
  const storage = [...recipe.local_storage, ...recipe.indexed_db, ...recipe.opfs].every((i) => listed(i.origin))
  const url = recipe.logged_in.url
  const checkAt = origins.some((o) => url.startsWith(o) && (url.length === o.length || url[o.length] === '/'))
  if (!(originsOk && cookies && storage && checkAt)) fail('meaning.not_in_recipe')
}

/**
 * The relay host's check of an opened jar against the recipe it holds for
 * the jar's site: same site and version, and every item one the recipe
 * names (meaning.not_in_recipe).
 */
export function checkJarContents(jar, recipe) {
  const same = (a, b, keys) => keys.every((k) => a[k] === b[k])
  const named = (items, specs, keys) => items.every((i) => specs.some((s) => same(i, s, keys)))
  const ok =
    jar.site === recipe.site &&
    jar.recipe_version === recipe.version &&
    jar.cookies.every((c) =>
      recipe.cookies.some((s) => same(c, s, ['name', 'domain', 'host_only', 'path']) && identity(c.partition_key) === identity(s.partition_key)),
    ) &&
    named(jar.local_storage, recipe.local_storage, ['origin', 'key']) &&
    named(jar.indexed_db, recipe.indexed_db, ['origin', 'database', 'store', 'key']) &&
    named(jar.opfs, recipe.opfs, ['origin', 'path'])
  if (!ok) fail('meaning.not_in_recipe')
}
