// Runs every fixture in ../fixtures through decode.mjs and checks the result
// against its `expect`. The Rust runner (../rust/tests/fixtures.rs) runs the
// same files with the same rules. Usage: node check-fixtures.mjs [fixtures-dir]

import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as seam from './decode.mjs'
import * as pairing from './pairing.mjs'

const dir = process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures')
const keysJson = JSON.parse(readFileSync(join(dir, 'keys.json'), 'utf8'))
const keys = Object.fromEntries(Object.entries(keysJson.keys).map(([label, k]) => [label, seam.b64urlDecode(k.public_key)]))

/**
 * What the receiver is left with after a reject, from its situation: a
 * handshake or lease-channel reject closes the connection; a pairing reject aborts the
 * pairing; a reject for an operation it holds, or one waiting on a dispatch
 * ack, refuses that operation; a provider message showing the host missed
 * revocation entries makes it sync first; anything else refuses the message
 * alone.
 */
const disposition = (f, tag) =>
  ['Handshake', 'ProviderHandshake', 'LeaseRequest', 'LeaseReply'].includes(f.message)
    ? 'connection_closed_no_operation'
    : f.message === 'Pairing'
      ? 'pairing_aborted'
      : f.message === 'ProviderToHost' && tag === 'meaning.sequence_gap'
        ? 'revocation_sync_required'
        : f.context?.held || f.context?.intent
          ? 'operation_refused'
          : 'message_refused'

function inputBytes(f) {
  if (typeof f.input === 'string') return Buffer.from(f.input, 'utf8')
  if (typeof f.input_b64 === 'string') return seam.b64urlDecode(f.input_b64)
  const bytes = Buffer.alloc(f.input_oversize, 'a')
  bytes[0] = 0x22
  bytes[bytes.length - 1] = 0x22
  return bytes
}

const NOW_MS = 1_800_000_000_000
const b64 = seam.b64urlDecode

function run(f) {
  const value = seam.decodeBytes(f.message, inputBytes(f))
  const ctx = f.context
  if (!ctx) return
  const trusted = (ctx.keys ?? []).map((label) => keys[label])
  const nowMs = ctx.now_ms ?? NOW_MS
  if (f.message === 'Handshake' && value.type === 'auth') {
    const hello = ctx.hello
    seam.verifyAuth(
      {
        providerKeys: trusted,
        nonce: b64(hello.nonce),
        binding: hello.binding,
        bindingValue: b64(hello.binding_value),
        helloCapabilities: hello.capabilities,
        nowMs,
      },
      value,
    )
    seam.negotiate(hello.generation, hello.capabilities, value.generation, value.capabilities)
  } else if (f.message === 'ProviderHandshake') {
    runProviderHandshake(value, ctx, trusted)
  } else if (f.message === 'Envelope') {
    runEnvelope(value, ctx.payload_type, ctx, trusted, nowMs)
  } else if (f.message === 'ProviderToHost') {
    runProviderToHost(value, ctx, trusted, nowMs)
  } else if (f.message === 'HostToProvider') {
    if (value.type === 'receipt') seam.checkReceipt(value.receipt, ctx.approvals)
    else if (value.type === 'receipt_answer') seam.checkReceiptAnswer(value, ctx.query, ctx.approvals)
  } else if (f.message === 'Pairing') {
    runPairing(value, ctx)
  } else if (f.message === 'LeaseRequest') {
    seam.checkLeaseRequest(value, ctx.latch.generation, ctx.latch.capabilities)
    if (ctx.lease_state) {
      const st = ctx.lease_state
      const refusal = seam.leaseRefusal(value, { channel: st.channel, channelAgent: st.channel_agent, grant: st.grant, unavailable: st.unavailable })
      if (refusal !== (ctx.refusal ?? null)) throw new Error(`lease refusal: got ${refusal}, expected ${ctx.refusal ?? null}`)
    }
  } else if (f.message === 'Descriptor' && ctx.page_host) {
    const outcome = seam.pageOutcome(value, ctx.page_source, ctx.page_host, nowMs)
    if (outcome !== ctx.outcome) throw new Error(`page outcome: got ${outcome}, expected ${ctx.outcome}`)
  } else if (f.message === 'Descriptor' && ctx.read_approval) {
    const approved = seam.readApproved(value, ctx.read_approval, nowMs)
    if (approved !== ctx.approved) throw new Error(`read approved: got ${approved}, expected ${ctx.approved}`)
  } else if (f.message === 'Descriptor') {
    const deny = seam.leaseDenies(value, ctx.issued_leases[value.lease_id], nowMs)
    if (deny !== (ctx.deny ?? null)) throw new Error(`lease denies: got ${deny}, expected ${ctx.deny ?? null}`)
  } else if (f.message === 'Revoke') {
    const cuts = seam.revokeCuts(value, ctx.lease)
    if (cuts !== ctx.cuts) throw new Error(`revoke cuts: got ${cuts}, expected ${ctx.cuts}`)
  } else if (f.message === 'LeaseReply') {
    seam.checkLeaseReply(value, ctx.request_id, ctx.offered)
  } else if (f.message === 'SyncToHost' && value.type === 'frame') {
    const frame = seam.openAs(value.frame, trusted, 'sync', 'SyncFrame')
    const outcome = seam.decideSync(frame, { ...ctx.sync_host, now_ms: nowMs })
    if (outcome !== ctx.outcome) throw new Error(`sync outcome: got ${outcome}, expected ${ctx.outcome}`)
  } else if (f.message === 'SiteRecipe') {
    seam.checkRecipe(value)
  } else if (f.message === 'JarContents') {
    seam.checkJarContents(value, ctx.recipe)
  } else if (f.message === 'SyncToExtension' && value.type === 'reply') {
    seam.checkSyncReply(seam.openAs(value.reply, trusted, 'sync_reply', 'SyncReply'), ctx.open)
  }
}

const MESSAGE_OF = {
  decision: 'Decision',
  approval: 'Approval',
  session_lease: 'SessionLease',
  dispatch_ack: 'DispatchAck',
  heartbeat: 'Heartbeat',
  revoke: 'Revoke',
  sync: 'SyncFrame',
  sync_reply: 'SyncReply',
  member: 'Member',
  passkey_approval: 'PasskeyApproval',
}

function runEnvelope(envelope, want, ctx, trusted, nowMs) {
  const payload = seam.openAs(envelope, trusted, want, MESSAGE_OF[want])
  const clock = { nowMs, consumed: ctx.consumed }
  if (want === 'decision') seam.checkDecision(payload, ctx.held, clock)
  else if (want === 'approval') seam.checkApproval(payload, ctx.held, clock)
  else if (want === 'passkey_approval') seam.checkPasskeyApproval(payload, ctx.held, clock)
  else if (want === 'dispatch_ack') seam.checkDispatchAck(payload, ctx.intent, nowMs)
  else if (want === 'heartbeat') gapPosition(() => seam.checkHeartbeat(payload, ctx.channel, ctx.revocation), payload.revocation_seq, ctx)
  else if (want === 'revoke') gapPosition(() => seam.checkRevoke(payload, ctx.revocation.applied), payload.seq, ctx)
}

/** After a sequence gap the host raises head to the position named; `after` pins it. */
function gapPosition(check, seq, ctx) {
  try {
    check()
  } catch (e) {
    if (e?.tag === 'meaning.sequence_gap' && ctx.after) samePosition(seam.namedLog(ctx.revocation, seq), ctx.after, 'a gap')
    throw e
  }
}

function samePosition(log, after, what) {
  if (log.applied !== after.applied || log.head !== after.head) {
    throw new Error(`position after ${what}: got ${JSON.stringify(log)}, expected ${JSON.stringify(after)}`)
  }
}

function runProviderHandshake(value, ctx, trusted) {
  const hello = ctx.hello
  const t = {
    providerNonce: b64(hello.nonce),
    binding: hello.binding,
    bindingValue: b64(hello.binding_value),
    helloCapabilities: hello.capabilities,
  }
  if (value.type === 'auth') {
    Object.assign(t, { generation: value.generation, hostNonce: b64(value.nonce), authCapabilities: value.capabilities, hostKid: value.host_kid })
    seam.verifyProviderAuth(trusted, t, value.proof)
    seam.negotiateFor('seam.provider', hello.generation, hello.capabilities, value.generation, value.capabilities)
  } else if (value.type === 'welcome') {
    const auth = ctx.auth
    Object.assign(t, { generation: auth.generation, hostNonce: b64(auth.nonce), authCapabilities: auth.capabilities, hostKid: auth.host_kid })
    seam.verifyProviderWelcome(trusted[0], t, value.channel_id, value.revocation_seq, value.proof)
    const log = seam.checkWelcome(value.revocation_seq, ctx.revocation ?? { applied: 0, head: 0 })
    if (ctx.after) samePosition(log, ctx.after, 'welcome')
  }
}

/** A provider-to-host frame checked against the host's state. */
function runProviderToHost(value, ctx, trusted, nowMs) {
  const signed = { decision: 'decision', approval: 'approval', passkey_approval: 'approval', dispatch_ack: 'ack', heartbeat: 'heartbeat', revoke: 'revoke' }
  if (Object.hasOwn(signed, value.type)) {
    runEnvelope(value[signed[value.type]], value.type, ctx, trusted, nowMs)
  } else if (value.type === 'revocations') {
    const revokes = value.revokes.map((e) => seam.openAs(e, trusted, 'revoke', 'Revoke'))
    samePosition(seam.checkRevocations(revokes, value.latest_seq, ctx.revocation), ctx.after, 'this page')
  } else if (value.type === 'receipt_ack') {
    seam.checkReceiptAck(value.operation_id, value.seq, ctx.pending)
  } else if (value.type === 'member') {
    seam.checkMember(seam.openAs(value.member, trusted, 'member', 'Member'), ctx.requested)
  }
}

/**
 * The pairing check order on each side: the share is a point on P-256 and
 * neither Z nor V is the identity (auth.bad_share); the confirmation
 * verifies (auth.bad_confirmation); then negotiation; then the pairing ID.
 */
function runPairing(value, ctx) {
  const hello = ctx.hello
  const samePairing = (v) => {
    if (v.pairing_id !== hello.pairing_id) throw new seam.SeamError('meaning.wrong_operation')
  }
  const verifierKeys = (share) => {
    const state = ctx.verifier
    const shareP = pairing.shareFromWire(share.share)
    const y = b64(state.y)
    const w0 = b64(state.w0)
    const shareV = pairing.verifierShare(y, w0)
    const parties = {
      context: pairing.context(hello.generation, hello.pairing_id, hello.capabilities, share.capabilities),
      proverKey: b64(share.key),
      verifierKey: keys[state.key],
      shareP,
      shareV,
    }
    return [pairing.verifierFinish(y, w0, b64(state.registration), parties), shareV]
  }
  if (value.type === 'pair_share') {
    verifierKeys(value)
    seam.negotiateFor('seam.pairing', hello.generation, hello.capabilities, value.generation, value.capabilities)
    samePairing(value)
  } else if (value.type === 'pair_reply') {
    const sent = ctx.sent
    const state = ctx.prover
    const shareV = pairing.shareFromWire(value.share)
    const shareP = pairing.shareFromWire(sent.share)
    const parties = {
      context: pairing.context(hello.generation, hello.pairing_id, hello.capabilities, sent.capabilities),
      proverKey: b64(sent.key),
      verifierKey: b64(value.key),
      shareP,
      shareV,
    }
    const found = pairing.proverFinish(b64(state.x), { w0: b64(state.w0), w1: b64(state.w1) }, parties)
    pairing.checkConfirmation(found.kConfirmV, shareP, value.confirm)
    samePairing(value)
  } else if (value.type === 'pair_confirm') {
    const [found, shareV] = verifierKeys(ctx.received)
    pairing.checkConfirmation(found.kConfirmP, shareV, value.confirm)
    samePairing(value)
  }
}

/** Recomputes every value in pairing.json from the code and the scalars. */
function checkPairingVector(v) {
  const hex = (b) => Buffer.from(b).toString('hex')
  const unhex = (s) => Buffer.from(s, 'hex')
  const problems = []
  const same = (name, got) => {
    if (hex(got) !== v[name]) problems.push(`pairing.json ${name}: got ${hex(got)}`)
  }
  if (v.scrypt_log_n !== pairing.SCRYPT_LOG_N) problems.push('pairing.json scrypt_log_n')
  const { w0, w1 } = pairing.derive(v.code, v.pairing_id)
  same('w0', w0)
  same('w1', w1)
  same('registration', pairing.registration(w1))
  const shareP = pairing.proverShare(unhex(v.x), w0)
  const shareV = pairing.verifierShare(unhex(v.y), w0)
  same('share_p', shareP)
  same('share_v', shareV)
  const [hello, share] = v.messages
  const ctx = pairing.context(hello.generation, v.pairing_id, hello.capabilities, share.capabilities)
  same('context', ctx)
  const parties = { context: ctx, proverKey: keys[v.prover_key], verifierKey: keys[v.verifier_key], shareP, shareV }
  const prover = pairing.proverFinish(unhex(v.x), { w0, w1 }, parties)
  const verifier = pairing.verifierFinish(unhex(v.y), w0, pairing.registration(w1), parties)
  for (const [name, key] of [
    ['transcript', 'transcript'],
    ['k_main', 'kMain'],
    ['k_confirm_p', 'kConfirmP'],
    ['k_confirm_v', 'kConfirmV'],
    ['k_shared', 'kShared'],
    ['confirm_p', 'confirmP'],
    ['confirm_v', 'confirmV'],
  ]) {
    same(name, prover[key])
    same(name, verifier[key])
  }
  return problems
}

// decode.d.mts is written by hand: every message decodeBytes accepts must
// be in its Message union, or TypeScript consumers cannot decode it.
{
  const dts = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'decode.d.mts'), 'utf8')
  const union = dts.slice(dts.indexOf('export type Message ='), dts.indexOf('\n\n', dts.indexOf('export type Message =')))
  const missing = seam.MESSAGES.filter((m) => !union.includes(`'${m}'`))
  if (missing.length) {
    console.error(`decode.d.mts: Message lacks ${missing.join(', ')}`)
    process.exit(1)
  }
}

const failures = []
let count = 0
for (const sub of ['accept', 'reject']) {
  for (const name of readdirSync(join(dir, sub)).filter((n) => n.endsWith('.json')).sort()) {
    count++
    const f = JSON.parse(readFileSync(join(dir, sub, name), 'utf8'))
    let got = 'accept'
    try {
      run(f)
    } catch (e) {
      if (!(e instanceof seam.SeamError)) throw e
      got = e.tag
    }
    const want = f.expect.accept
      ? 'accept'
      : f.expect.error
    const ok = f.expect.accept
      ? got === 'accept'
      : got === f.expect.error && seam.stageOf(got) === f.expect.stage && disposition(f, got) === f.expect.state
    if (!ok) failures.push(`${sub}/${name}: got ${got}, expected ${want}`)
  }
}
const vectors = JSON.parse(readFileSync(join(dir, 'ed25519.json'), 'utf8')).vectors
for (const v of vectors) {
  const hex = (text) => Buffer.from(text, 'hex')
  const got = seam.ed25519Verify(hex(v.key), hex(v.msg), hex(v.sig))
  if (got !== v.valid) failures.push(`ed25519.json ${v.name}: verified ${got}`)
}
if (vectors.length === 0) failures.push('ed25519.json: no vectors')

// C2SP edge cases: under the strict rule a vector verifies exactly when its
// only flags are mixed-order components.
// Upstream ed25519vectors.json, split on line boundaries into four parts.
const c2spBytes = Buffer.concat([1, 2, 3, 4].map((n) => readFileSync(join(dir, 'c2sp-ed25519', `ed25519vectors.json.part${n}`))))
const C2SP_SHA256 = 'b38e84caf3e7e89170ff520292dbeae421b0a794c27408ce5ce973018fe3d7f9'
if (createHash('sha256').update(c2spBytes).digest('hex') !== C2SP_SHA256) failures.push('c2sp-ed25519: parts differ from upstream')
const c2sp = JSON.parse(c2spBytes.toString('utf8'))
const MIXED = ['low_order_component_A', 'low_order_component_R']
for (const v of c2sp) {
  const want = (v.flags ?? []).every((flag) => MIXED.includes(flag))
  const got = seam.ed25519Verify(Buffer.from(v.key, 'hex'), Buffer.from(v.msg, 'utf8'), Buffer.from(v.sig, 'hex'))
  if (got !== want) failures.push(`c2sp-ed25519 ${v.number}: verified ${got}, flags ${JSON.stringify(v.flags)}`)
}
if (c2sp.length === 0) failures.push('c2sp-ed25519: no vectors')

failures.push(...checkPairingVector(JSON.parse(readFileSync(join(dir, 'pairing.json'), 'utf8'))))

if (failures.length > 0) {
  console.error(failures.join('\n'))
  process.exit(1)
}
if (count === 0) {
  console.error('no fixtures found')
  process.exit(1)
}
console.log(`seam fixtures: ${count} passed; ed25519 vectors: ${vectors.length} passed; C2SP vectors: ${c2sp.length} passed; pairing.json matches`)
