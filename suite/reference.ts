// The reference provider: the provider side of the seam in plain
// TypeScript, for the shared suite only. It implements SEAM C3's policy
// matrix, the provider channel, dispatch intents against spend caps,
// receipts and the revocation log, with nothing persisted. It is not a
// product and not constant time.
import { randomBytes } from 'node:crypto'
import { duplexPair, type Duplex } from 'node:stream'
import type {
  AdapterEvidence,
  Descriptor,
  RefusalReason,
  RevokeTarget,
  Verdict,
} from '../seam/v1/ts/types.js'
import { Lines, envelope, newKeys, nonce, seam, signBytes, unb64, type Keys } from './wire.ts'
import type { Level, ProviderUnderTest, World } from './world.ts'

const TOOL = { name: 'reference-provider', version: '0.1.0' }
const DECISION_TTL_MS = 5 * 60_000
const PAGE = 256
const NEVER_STANDING = new Set(['pay', 'send', 'delete', 'unknown'])
const SPEND = new Set(['pay', 'send', 'delete'])
const ORDER = ['allow', 'ask', 'human_step', 'deny'] as const
type Rule = (typeof ORDER)[number]

const id = (prefix: string) => `${prefix}-${randomBytes(6).toString('base64url')}`

type Action = Extract<Descriptor, { type: 'action' }>

/** A gate the provider raised and a person has not answered yet. */
interface Gate {
  decision_id: string
  descriptor: Action
  agent: string
  standing: boolean
  capped: boolean
}

interface Channel {
  lines: Lines
  channel_id: string
  heartbeat_seq: number
}

/**
 * The C3 decision for one action, from the matrix's rules alone. Returns
 * the verdict and whether approving its gate leaves a standing grant.
 */
export function decide(
  level: Level,
  cls: string,
  facts: {
    site_granted: boolean
    standing_grant: boolean
    relaxed: boolean
    caps_lifted: boolean
    password_field: boolean
    type_switch: boolean
    login: 'restore' | 'credentials'
    adapter: boolean
    over_cap: boolean
    cap_currency_differs: boolean
  },
): { rule: Rule; reason?: 'policy' | 'cap_exceeded'; standing: boolean } {
  const rules: { rule: Rule; reason?: 'policy' | 'cap_exceeded'; standing?: boolean }[] = []
  const relaxed = level === 'trusted' && facts.relaxed
  // At trusted, an operation the relaxation does not name is decided as at default.
  const at: Level = level === 'trusted' && !relaxed ? 'default' : level
  if (cls === 'input' && facts.password_field && !facts.type_switch) rules.push({ rule: 'deny', reason: 'policy' })
  if (SPEND.has(cls) && facts.adapter && !(relaxed && facts.caps_lifted)) {
    if (facts.cap_currency_differs) rules.push({ rule: 'human_step' })
    else if (facts.over_cap) rules.push({ rule: 'deny', reason: 'cap_exceeded' })
  }
  if (relaxed) rules.push({ rule: 'allow' })
  else {
    const standing = facts.standing_grant && !NEVER_STANDING.has(cls)
    // Asks once, then a standing grant (default); every time (strict).
    const once = (): { rule: Rule; standing?: boolean } =>
      at === 'default' ? (standing ? { rule: 'allow' } : { rule: 'ask', standing: true }) : { rule: 'ask' }
    switch (cls) {
      case 'read':
        rules.push(at === 'strict' && !facts.site_granted ? { rule: 'ask' } : { rule: 'allow' })
        break
      case 'navigate':
      case 'input':
        rules.push(facts.site_granted ? { rule: 'allow' } : once())
        break
      case 'submit':
        rules.push(once())
        break
      case 'login':
        if (facts.login === 'restore') rules.push(at === 'strict' ? { rule: 'ask' } : { rule: 'allow' })
        else rules.push(at === 'strict' ? { rule: 'human_step' } : once())
        break
      case 'pay':
      case 'send':
      case 'delete':
        rules.push(facts.adapter ? { rule: 'ask' } : { rule: 'human_step' })
        break
      default:
        rules.push({ rule: 'human_step' })
    }
  }
  // Precedence: deny, then human step, then ask, then allow.
  const top = rules.reduce((a, b) => (ORDER.indexOf(b.rule) > ORDER.indexOf(a.rule) ? b : a))
  return { rule: top.rule, reason: top.reason, standing: top.rule === 'ask' && !!top.standing }
}

/** What a decision or approval let through, and what binds a dispatch to it. */
interface Clearance {
  identity: string
  lease_id: string
  epoch: number
  ticket: string
  approval_id?: string
  evidence?: AdapterEvidence
  /** Whether the spend cap applies: not when a relaxation lifts caps. */
  capped: boolean
}

export class ReferenceProvider implements ProviderUnderTest {
  name = 'reference'
  readonly capabilities: readonly string[]
  private readonly keys: Keys = newKeys()
  private hostKey: Buffer = Buffer.alloc(0)
  private world!: World
  private channels = new Set<Channel>()
  private streams = new Set<Duplex>()
  private log: ReturnType<typeof envelope>[] = []
  private revoked: RevokeTarget[] = []
  private gates = new Map<string, Gate>()
  private cleared = new Map<string, Clearance>()
  /** The first reserving intent per operation, which a repeat must match. */
  private intents = new Map<string, string>()
  private approvals: [string, string][] = []
  private holds = new Map<string, { hold_id: string; identity: string; amount: bigint; capped: boolean }>()
  private receipts = new Map<string, number>()

  constructor(capabilities: readonly string[] = ['seam.core', 'seam.money', 'seam.provider']) {
    this.capabilities = capabilities
  }

  get key() {
    return this.keys.public
  }

  async start(world: World, hostKey: Buffer) {
    this.world = structuredClone(world)
    this.hostKey = hostKey
  }

  async connect(): Promise<Duplex> {
    const [host, provider] = duplexPair()
    this.streams.add(host).add(provider)
    void this.serve(provider)
    return host
  }

  /** An answer to a gate that no longer exists, for example after a revoke, changes nothing. */
  async answer(requestId: string, yes: boolean) {
    const gate = this.gates.get(requestId)
    if (!gate) return
    this.gates.delete(requestId)
    const d = gate.descriptor
    const now = Date.now()
    const approval = {
      type: 'approval',
      approval_id: id('ap'),
      request_id: requestId,
      decision_id: gate.decision_id,
      operation_id: d.operation_id,
      origin: d.origin,
      epoch: d.epoch,
      ticket: d.ticket,
      outcome: yes ? 'approved' : 'denied',
      ...(d.evidence ? { evidence: d.evidence } : {}),
      issued_at_ms: now,
      expires_at_ms: now + DECISION_TTL_MS,
    }
    if (yes) {
      this.approvals.push([approval.approval_id, d.operation_id])
      this.cleared.set(d.operation_id, { ...this.clearance(d, gate.capped), approval_id: approval.approval_id })
      if (gate.standing) {
        this.world.standingGrants.push({ agent: gate.agent, identity: d.identity, origin: d.origin, class: d.class })
      }
    }
    this.broadcast({ type: 'approval', approval: envelope(this.keys, 'approval', approval) })
  }

  /**
   * Logs a revoke and pushes it, then drops every gate and clearance it
   * covers, so a later answer or dispatch intent finds nothing to act on.
   */
  async revoke(target: RevokeTarget) {
    const entry = envelope(this.keys, 'revoke', { type: 'revoke', seq: this.log.length + 1, target, issued_at_ms: Date.now() })
    this.log.push(entry)
    this.revoked.push(target)
    for (const [request, gate] of this.gates) {
      if (this.dead(gate.descriptor.lease_id, gate.descriptor.identity)) this.gates.delete(request)
    }
    for (const [operation, c] of this.cleared) if (this.dead(c.lease_id, c.identity)) this.cleared.delete(operation)
    this.broadcast({ type: 'revoke', revoke: entry })
  }

  async heartbeat() {
    for (const c of this.channels) {
      c.heartbeat_seq += 1
      c.lines.send({
        type: 'heartbeat',
        heartbeat: envelope(this.keys, 'heartbeat', {
          type: 'heartbeat',
          channel_id: c.channel_id,
          seq: c.heartbeat_seq,
          revocation_seq: this.log.length,
          issued_at_ms: Date.now(),
        }),
      })
    }
  }

  async stop() {
    for (const s of this.streams) s.destroy()
    this.streams.clear()
    this.channels.clear()
  }

  /**
   * Whether a revoke covers this lease and Identity: the lease itself, a
   * parent lease, its agent, its device, or the Identity.
   */
  private dead(leaseId: string, identity: string): boolean {
    const covers = (lease: World['leases'][number] | undefined): boolean => {
      if (!lease) return true
      for (const t of this.revoked) {
        if (t.type === 'lease' && t.lease_id === lease.lease_id) return true
        if (t.type === 'agent' && t.agent === lease.agent) return true
        if (t.type === 'device' && lease.device !== undefined && t.kid === lease.device) return true
      }
      return lease.parent_lease_id !== undefined && covers(this.world.leases.find((l) => l.lease_id === lease.parent_lease_id))
    }
    if (this.revoked.some((t) => t.type === 'identity' && t.identity === identity)) return true
    return covers(this.world.leases.find((l) => l.lease_id === leaseId))
  }

  private broadcast(message: object) {
    for (const c of this.channels) c.lines.send(message)
  }

  private async serve(stream: Duplex) {
    const lines = new Lines(stream)
    const hello = {
      type: 'hello',
      generation: seam.GENERATION,
      tool: TOOL,
      capabilities: [...this.capabilities],
      nonce: nonce(),
      binding: 'unix' as const,
    }
    lines.send(hello)
    const fail = (tag: string) => {
      lines.send({ type: 'error', tag })
      stream.end()
    }
    const raw = await lines.next(10_000).catch(() => null)
    if (!raw) return stream.end()
    let t
    try {
      const auth = seam.decodeBytes('ProviderHandshake', raw) as Record<string, any>
      if (auth.type !== 'auth') return fail('schema.invalid')
      t = {
        generation: auth.generation,
        providerNonce: unb64(hello.nonce),
        hostNonce: unb64(auth.nonce),
        binding: hello.binding,
        bindingValue: Buffer.alloc(0),
        helloCapabilities: hello.capabilities,
        authCapabilities: auth.capabilities,
        hostKid: auth.host_kid,
      }
      seam.verifyProviderAuth([this.hostKey], t, auth.proof)
      seam.negotiateFor('seam.provider', hello.generation, hello.capabilities, auth.generation, auth.capabilities)
    } catch (e) {
      return fail(e instanceof seam.SeamError ? e.tag : 'parse.malformed')
    }
    const channel: Channel = { lines, channel_id: id('ch'), heartbeat_seq: 0 }
    const revocationSeq = this.log.length
    const proof = signBytes(this.keys, seam.providerTranscriptBytes(t, 'provider', { channelId: channel.channel_id, revocationSeq }))
    lines.send({ type: 'welcome', channel_id: channel.channel_id, revocation_seq: revocationSeq, proof })
    this.channels.add(channel)
    stream.on('close', () => this.channels.delete(channel))
    for (;;) {
      const line = await lines.next(0)
      if (!line) return
      let operation: string | undefined
      try {
        const message = seam.decodeBytes('HostToProvider', line) as Record<string, any>
        operation = message.operation_id ?? message.receipt?.operation_id
        this.handle(channel, message)
      } catch (e) {
        if (!(e instanceof seam.SeamError)) throw e
        lines.send({ type: 'error', tag: e.tag, ...(operation ? { operation_id: operation } : {}) })
      }
    }
  }

  private handle(c: Channel, m: Record<string, any>) {
    switch (m.type) {
      case 'describe':
        // A page descriptor is decided like an action that carries no
        // password_field, login or evidence: its schema has none of them.
        if (m.descriptor.type === 'action' || m.descriptor.type === 'page') c.lines.send({ type: 'decision', decision: this.decision(m.descriptor) })
        return
      case 'dispatch_intent':
        c.lines.send({ type: 'dispatch_ack', ack: this.dispatchAck(m) })
        return
      case 'receipt': {
        const r = m.receipt
        seam.checkReceipt(r, this.approvals)
        // The first receipt for an operation is the one latch records.
        if (!this.receipts.has(r.operation_id)) {
          this.receipts.set(r.operation_id, r.seq)
          // A refused operation never reached the browser: release its hold.
          if (r.outcome.type === 'refused') this.holds.delete(r.operation_id)
        }
        c.lines.send({ type: 'receipt_ack', operation_id: r.operation_id, seq: r.seq })
        return
      }
      case 'revocation_sync': {
        const page = this.log.slice(m.after_seq, m.after_seq + PAGE)
        c.lines.send({ type: 'revocations', revokes: page, latest_seq: this.log.length })
        return
      }
      default:
        return
    }
  }

  private clearance(d: Action, capped: boolean): Clearance {
    return {
      identity: d.identity,
      lease_id: d.lease_id,
      epoch: d.epoch,
      ticket: d.ticket,
      ...(d.evidence ? { evidence: d.evidence } : {}),
      capped,
    }
  }

  private decision(d: Action) {
    const now = Date.now()
    const lease = this.world.leases.find((l) => l.lease_id === d.lease_id)
    let verdict: Verdict
    let gate: Omit<Gate, 'decision_id'> | undefined
    let capped = true
    if (!lease || this.dead(d.lease_id, d.identity)) {
      verdict = { type: 'deny', reason: 'revoked' }
    } else if (!lease.identities.includes(d.identity)) {
      verdict = { type: 'deny', reason: 'not_granted' }
    } else {
      const agent = lease.agent
      const w = this.world
      const money = this.capabilities.includes('seam.money')
      const cap = money ? w.spendCaps.find((s) => s.identity === d.identity) : undefined
      const relaxed = w.levels[d.identity] === 'trusted' && w.relaxed.includes(d.identity)
      capped = !(relaxed && w.capsLifted.includes(d.identity))
      const out = decide(w.levels[d.identity] ?? 'default', d.class, {
        site_granted: w.siteGrants.some((g) => g.agent === agent && g.identity === d.identity && g.origin === d.origin),
        standing_grant: w.standingGrants.some(
          (g) => g.agent === agent && g.identity === d.identity && g.origin === d.origin && g.class === d.class,
        ),
        relaxed: w.relaxed.includes(d.identity),
        caps_lifted: w.capsLifted.includes(d.identity),
        password_field: d.password_field === true,
        type_switch: w.typePasswords[d.identity] ?? true,
        login: d.login ?? 'credentials',
        adapter: d.evidence !== undefined,
        over_cap: !!cap && !!d.evidence && BigInt(d.evidence.amount) > this.remaining(d.identity),
        cap_currency_differs: !!cap && !!d.evidence && d.evidence.currency !== cap.currency,
      })
      if (out.rule === 'allow') verdict = { type: 'allow' }
      else if (out.rule === 'deny') verdict = { type: 'deny', reason: out.reason ?? 'policy' }
      else {
        verdict = { type: 'gate', request_id: id('rq'), kind: out.rule }
        gate = { descriptor: d, agent, standing: out.standing, capped }
      }
    }
    const decision = {
      type: 'decision',
      decision_id: id('dc'),
      operation_id: d.operation_id,
      origin: d.origin,
      class: d.class,
      epoch: d.epoch,
      ticket: d.ticket,
      verdict,
      issued_at_ms: now,
      expires_at_ms: now + DECISION_TTL_MS,
    }
    if (verdict.type === 'allow') this.cleared.set(d.operation_id, this.clearance(d, capped))
    if (verdict.type === 'gate' && gate) this.gates.set(verdict.request_id, { ...gate, decision_id: decision.decision_id })
    return envelope(this.keys, 'decision', decision)
  }

  /** The cap left for an Identity once its counted holds are taken off. */
  private remaining(identity: string): bigint {
    const cap = this.world.spendCaps.find((s) => s.identity === identity)
    if (!cap) return 0n
    let held = 0n
    for (const h of this.holds.values()) if (h.identity === identity && h.capped) held += h.amount
    return BigInt(cap.remaining) - held
  }

  /**
   * A dispatch intent: reserve and ack, or refuse. Only an operation the
   * provider cleared, with the epoch, ticket, approval and evidence it was
   * cleared with, is reserved; an identical repeat gets the same hold, and
   * any other repeat, a revoked lease or an operation with a receipt gets
   * none.
   */
  private dispatchAck(m: Record<string, any>) {
    const now = Date.now()
    const operation = m.operation_id as string
    const evidence = m.evidence as AdapterEvidence
    const c = this.cleared.get(operation)
    const key = JSON.stringify([m.epoch, m.ticket, m.approval_id ?? null, evidence])
    const hold = this.holds.get(operation)
    let outcome: { type: 'reserved'; hold_id: string } | { type: 'refused'; reason: RefusalReason }
    if (!c) outcome = { type: 'refused', reason: 'denied' }
    else if (this.dead(c.lease_id, c.identity)) outcome = { type: 'refused', reason: 'revoked' }
    else if (this.receipts.has(operation)) outcome = { type: 'refused', reason: 'denied' }
    else if (hold) {
      outcome = this.intents.get(operation) === key ? { type: 'reserved', hold_id: hold.hold_id } : { type: 'refused', reason: 'denied' }
    } else if (m.epoch !== c.epoch) outcome = { type: 'refused', reason: 'epoch_changed' }
    else if (m.ticket !== c.ticket || !seam.jsonEqual(evidence, c.evidence ?? null)) {
      outcome = { type: 'refused', reason: 'revalidation_failed' }
    } else if ((m.approval_id ?? null) !== (c.approval_id ?? null)) outcome = { type: 'refused', reason: 'denied' }
    else {
      const cap = this.world.spendCaps.find((s) => s.identity === c.identity)
      const amount = BigInt(evidence.amount)
      if (c.capped && cap && (cap.currency !== evidence.currency || amount > this.remaining(c.identity))) {
        outcome = { type: 'refused', reason: 'cap_exceeded' }
      } else {
        const hold_id = id('hd')
        this.holds.set(operation, { hold_id, identity: c.identity, amount, capped: c.capped })
        this.intents.set(operation, key)
        outcome = { type: 'reserved', hold_id }
      }
    }
    return envelope(this.keys, 'dispatch_ack', {
      type: 'dispatch_ack',
      operation_id: operation,
      epoch: m.epoch,
      evidence,
      outcome,
      issued_at_ms: now,
      expires_at_ms: now + DECISION_TTL_MS,
    })
  }
}
