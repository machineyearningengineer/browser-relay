// The shared acceptance suite (latch docs/SEAM.md, Wire): scenarios a
// provider must pass over the provider channel, whichever provider it is.
// Policy cases come from the vendored seam/v1/suite/policy-matrix.json;
// cases that need a capability the provider lacks are skipped, not failed.
// The matrix's `requires` names that capability. A case whose world the
// provider cannot hold is skipped with the reason its `start` gives.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it as test, type TestContext } from 'node:test'
import { HostChannel, ProviderError, type Frame, type Position } from './host.ts'
import { newKeys, seam } from './wire.ts'
import { emptyWorld, type Level, type ProviderUnderTest, type World } from './world.ts'

interface MatrixCase {
  name: string
  level: Level
  class: string
  given: Record<string, boolean | string>
  expect: { type: string; kind?: string; reason?: string }
  approval_grants_standing?: boolean
  requires?: string
}

const matrix = JSON.parse(readFileSync(new URL('../seam/v1/suite/policy-matrix.json', import.meta.url), 'utf8')) as {
  descriptor: string[]
  cases: MatrixCase[]
}

const AGENT = 'claude-code'
const OTHER_AGENT = 'codex'
const IDENTITY = 'work'
const OTHER_IDENTITY = 'personal'
const LEASE = 'lease-1'
const OTHER_LEASE = 'lease-2'
const ORIGIN = 'https://shop.example'
const OTHER_ORIGIN = 'https://other.example'
const EVIDENCE = { adapter: 'stripe-checkout', amount: '4999', currency: 'USD', destination: 'Example Shop LLC' }
const SPEND = new Set(['pay', 'send', 'delete'])
// Paired devices are named by key ID.
const DEVICE_A = newKeys().kid
const DEVICE_B = newKeys().kid

const amount = (minor: number) => ({ ...EVIDENCE, amount: String(minor) })

/** An action descriptor; `over` replaces or adds fields. */
export function action(operation: string, cls: string, over: Record<string, unknown> = {}): Record<string, any> {
  const origin = (over.origin as string | undefined) ?? ORIGIN
  return {
    type: 'action',
    operation_id: operation,
    identity: IDENTITY,
    lease_id: LEASE,
    op: 'click',
    class: cls,
    origin,
    url: `${origin}/page`,
    epoch: 4,
    ticket: 't-4-19',
    at_ms: Date.now(),
    ...over,
  }
}

/** The same operation started by the page itself: a request from `initiator` to `origin`. */
export function page(operation: string, cls: string, over: Record<string, unknown> = {}): Record<string, any> {
  return action(operation, cls, { type: 'page', op: 'request', method: 'POST', initiator: ORIGIN, ...over })
}

const world = (over: Partial<World> = {}): World => ({
  ...emptyWorld(),
  leases: [{ lease_id: LEASE, agent: AGENT, identities: [IDENTITY] }],
  ...over,
})

/** Why the provider under test cannot hold a case's world. */
class Uncovered extends Error {}

async function start(provider: ProviderUnderTest, w: World, hostKey: Buffer) {
  const why = await provider.start(w, hostKey)
  if (why) throw new Uncovered(why)
}

/** One case, skipped if the provider cannot hold its world. */
function it(name: string, run: (t: TestContext) => Promise<void>, skip: string | false = false) {
  test(name, { skip }, async (t) => {
    try {
      await run(t)
    } catch (e) {
      if (!(e instanceof Uncovered)) throw e
      t.skip(e.message)
    }
  })
}

/**
 * Starts a provider with `w` and opens the relay host's channel to it. The
 * provider is stopped when the test ends, whether it passes or not.
 */
async function connect(t: TestContext, make: () => ProviderUnderTest, w: World, log?: Position) {
  const provider = make()
  t.after(() => provider.stop())
  const host = newKeys()
  await start(provider, w, host.public)
  const channel = await HostChannel.open(await provider.connect(), host, provider.key, log)
  return { provider, host, channel }
}

/** Describes one action and returns the provider's verified decision. */
async function decide(channel: HostChannel, descriptor: Record<string, any>) {
  channel.send({ type: 'describe', descriptor })
  const frame = await channel.expect('decision')
  const d = channel.open(frame.decision, 'decision', 'Decision')
  seam.checkDecision(d as never, held(descriptor), { nowMs: Date.now(), consumed: [] })
  return d
}

const held = (descriptor: Record<string, any>) => ({
  operation_id: descriptor.operation_id,
  origin: descriptor.origin,
  class: descriptor.class,
  epoch: descriptor.epoch,
  ticket: descriptor.ticket,
})

/** A person answers a gate; returns the verified approval. */
async function approve(provider: ProviderUnderTest, channel: HostChannel, descriptor: Record<string, any>, d: Frame, yes = true) {
  await provider.answer(d.verdict.request_id, yes)
  const approval = channel.open((await channel.expect('approval')).approval, 'approval', 'Approval')
  seam.checkApproval(
    approval as never,
    { ...held(descriptor), request_id: d.verdict.request_id, decision_id: d.decision_id, evidence: descriptor.evidence } as never,
    { nowMs: Date.now(), consumed: [] },
  )
  assert.equal(approval.outcome, yes ? 'approved' : 'denied')
  return approval
}

/** Sends a dispatch intent and returns the verified ack. */
async function intent(channel: HostChannel, descriptor: Record<string, any>, approvalId?: string, over: Record<string, unknown> = {}) {
  const message: Record<string, unknown> = {
    type: 'dispatch_intent',
    operation_id: descriptor.operation_id,
    epoch: descriptor.epoch,
    ticket: descriptor.ticket,
    ...(approvalId ? { approval_id: approvalId } : {}),
    evidence: descriptor.evidence,
    at_ms: Date.now(),
    ...over,
  }
  for (const k of Object.keys(message)) if (message[k] === undefined) delete message[k]
  channel.send(message)
  const ack = channel.open((await channel.expect('dispatch_ack')).ack, 'dispatch_ack', 'DispatchAck')
  seam.checkDispatchAck(ack as never, message as never, Date.now())
  return ack
}

/** Sends a receipt and checks the provider acks exactly it. */
async function receipt(channel: HostChannel, r: Record<string, unknown>) {
  channel.send({ type: 'receipt', receipt: { epoch: 4, at_ms: Date.now(), ...r } })
  assert.deepEqual(await channel.expect('receipt_ack'), { type: 'receipt_ack', operation_id: r.operation_id, seq: r.seq })
}

function sameVerdict(got: Frame, want: { type: string; kind?: string; reason?: string }, what = '') {
  assert.equal(got.type, want.type, `${what} verdict ${JSON.stringify(got)}`)
  if (want.kind) assert.equal(got.kind, want.kind, what)
  if (want.reason) assert.equal(got.reason, want.reason, what)
}

/**
 * The world and descriptor a matrix case describes. Every grant is made
 * for both agents, both Identities and both origins, so after an approval
 * the standing grant it leaves is the only difference between them.
 */
function fromCase(c: MatrixCase) {
  const g = c.given
  const w = world({
    leases: [
      { lease_id: LEASE, agent: AGENT, identities: [IDENTITY, OTHER_IDENTITY] },
      { lease_id: OTHER_LEASE, agent: OTHER_AGENT, identities: [IDENTITY, OTHER_IDENTITY] },
    ],
    levels: { [IDENTITY]: c.level, [OTHER_IDENTITY]: c.level },
  })
  for (const agent of [AGENT, OTHER_AGENT]) {
    for (const identity of [IDENTITY, OTHER_IDENTITY]) {
      for (const origin of [ORIGIN, OTHER_ORIGIN]) {
        if (g.site_granted) w.siteGrants.push({ agent, identity, origin })
        if (g.standing_grant) w.standingGrants.push({ agent, identity, origin, class: c.class })
      }
    }
  }
  for (const identity of [IDENTITY, OTHER_IDENTITY]) {
    if (g.relaxed) w.relaxed.push(identity)
    if (g.caps_lifted) w.capsLifted.push(identity)
    if (g.type_switch === false) w.typePasswords[identity] = false
    if (g.over_cap) w.spendCaps.push({ identity, currency: 'USD', remaining: '1000' })
    if (g.cap_currency_differs) w.spendCaps.push({ identity, currency: 'EUR', remaining: '100000' })
  }
  const over: Record<string, unknown> = {}
  if (g.password_field) over.password_field = true
  if (typeof g.login === 'string') over.login = g.login
  if (g.adapter) over.evidence = EVIDENCE
  return { w, descriptor: (op: string, more: Record<string, unknown> = {}) => action(op, c.class, { ...over, ...more }) }
}

/** The provider-state part of a case's `given`: what is not on the descriptor. */
const stateOf = (c: MatrixCase) =>
  JSON.stringify(Object.entries(c.given).filter(([k]) => !matrix.descriptor.includes(k) && k !== 'approved_before').sort())

export function sharedSuite(make: () => ProviderUnderTest) {
  const name = make().name
  const offers = (capability: string) => make().capabilities.includes(capability)
  const money = offers('seam.money')

  describe(`shared suite: ${name}`, () => {
    describe('handshake', () => {
      it('welcomes a pinned relay host and binds the channel', async (t) => {
        const { channel } = await connect(t, make, world())
        assert.match(channel.channel_id, /^[A-Za-z0-9_-]{1,64}$/)
        assert.deepEqual(channel.log, { applied: 0, head: 0 })
        assert.ok(channel.capabilities.includes('seam.provider'))
      })

      it('refuses and closes for a relay host whose key it did not pin', async (t) => {
        const provider = make()
        t.after(() => provider.stop())
        await start(provider, world(), newKeys().public)
        await assert.rejects(HostChannel.open(await provider.connect(), newKeys(), provider.key), (e) => {
          assert.ok(e instanceof ProviderError, String(e))
          assert.equal(e.tag, 'auth.unknown_key')
          return true
        })
      })

      it('refuses and closes for a pinned host with a bad proof', async (t) => {
        const provider = make()
        t.after(() => provider.stop())
        const host = newKeys()
        await start(provider, world(), host.public)
        await assert.rejects(HostChannel.open(await provider.connect(), host, provider.key, undefined, { badProof: true }), (e) => {
          assert.ok(e instanceof ProviderError, String(e))
          assert.equal(e.tag, 'auth.bad_signature')
          return true
        })
      })

      it('answers a malformed frame with an error and keeps the channel', async (t) => {
        const { channel } = await connect(t, make, world({ levels: { [IDENTITY]: 'default' } }))
        channel.lines.sendRaw('{"type":"describe",')
        assert.equal((await channel.expect('error')).tag, 'parse.malformed')
        sameVerdict((await decide(channel, action('op-1', 'read'))).verdict, { type: 'allow' })
      })

      it('keeps waiting for a reply past a heartbeat', async (t) => {
        const { provider, channel } = await connect(t, make, world({ levels: { [IDENTITY]: 'default' } }))
        await provider.heartbeat()
        sameVerdict((await decide(channel, action('op-1', 'read'))).verdict, { type: 'allow' })
        assert.equal(channel.heartbeat_seq, 1)
      })
    })

    describe('policy matrix (SEAM C3)', () => {
      for (const c of matrix.cases) {
        const skip = c.requires && !offers(c.requires) ? `needs ${c.requires}` : false
        it(c.name, async (t) => {
          const { w, descriptor } = fromCase(c)
          const { provider, channel } = await connect(t, make, w)
          if (c.given.approved_before) {
            // A person approved the same agent, Identity, origin and class before.
            const before = descriptor('op-0')
            const d0 = await decide(channel, before)
            sameVerdict(d0.verdict, { type: 'gate', kind: 'ask' }, 'the earlier request')
            await approve(provider, channel, before, d0)
          }
          const first = descriptor('op-1')
          const d = await decide(channel, first)
          sameVerdict(d.verdict, c.expect)
          if (c.expect.type === 'allow' && SPEND.has(c.class) && first.evidence) {
            // Allowed spend reserves at dispatch, caps lifted or not.
            assert.equal((await intent(channel, first)).outcome.type, 'reserved')
          }
          if (c.approval_grants_standing === undefined) return
          const approval = await approve(provider, channel, first, d)
          if (SPEND.has(c.class) && first.evidence) {
            assert.equal((await intent(channel, first, approval.approval_id)).outcome.type, 'reserved')
          }
          // The same agent, Identity, origin and class again.
          const again = await decide(channel, descriptor('op-2'))
          sameVerdict(again.verdict, c.approval_grants_standing ? { type: 'allow' } : c.expect, 'same scope')
          // A standing grant covers only its agent, Identity, origin and class.
          sameVerdict((await decide(channel, descriptor('op-3', { lease_id: OTHER_LEASE }))).verdict, c.expect, 'other agent')
          sameVerdict((await decide(channel, descriptor('op-4', { identity: OTHER_IDENTITY }))).verdict, c.expect, 'other Identity')
          sameVerdict((await decide(channel, descriptor('op-5', { origin: OTHER_ORIGIN }))).verdict, c.expect, 'other origin')
          const partner = matrix.cases.find(
            (p) => p.level === c.level && p.class !== c.class && p.approval_grants_standing === true && stateOf(p) === stateOf(c),
          )
          if (c.approval_grants_standing && partner) {
            const other = fromCase(partner).descriptor('op-6')
            sameVerdict((await decide(channel, other)).verdict, partner.expect, `other class ${partner.class}`)
          }
        }, skip)
      }
    })

    // SEAM C3: what a page does by itself is checked like a click, attributed
    // to the driver whose lease and ticket it carries.
    describe('decisions a page starts (SEAM C3)', () => {
      // A page descriptor has no evidence, password_field or login, so the
      // cases that need one of them cannot come from a page.
      const cases = matrix.cases.filter((c) => !c.given.adapter && !c.given.password_field && c.given.login !== 'restore')

      for (const c of cases) {
        it(`${c.name}, started by the page`, async (t) => {
          const { provider, channel } = await connect(t, make, fromCase(c).w)
          if (c.given.approved_before) {
            const before = page('op-0', c.class)
            const d0 = await decide(channel, before)
            sameVerdict(d0.verdict, { type: 'gate', kind: 'ask' }, 'the earlier request')
            await approve(provider, channel, before, d0)
          }
          const first = page('op-1', c.class)
          const d = await decide(channel, first)
          sameVerdict(d.verdict, c.expect)
          if (c.approval_grants_standing === undefined) return
          await approve(provider, channel, first, d)
          // A standing grant names the agent, Identity, origin and class, not
          // who started the operation.
          const after = c.approval_grants_standing ? { type: 'allow' } : c.expect
          sameVerdict((await decide(channel, page('op-2', c.class))).verdict, after, 'the page again')
          sameVerdict((await decide(channel, action('op-3', c.class))).verdict, after, 'the agent itself')
          for (const [what, over] of [
            ['other agent', { lease_id: OTHER_LEASE }],
            ['other Identity', { identity: OTHER_IDENTITY }],
            ['other origin', { origin: OTHER_ORIGIN }],
          ] as const) {
            sameVerdict((await decide(channel, page('op-4', c.class, over))).verdict, c.expect, what)
          }
        })
      }

      const granted = (lease: Partial<World['leases'][number]> = {}) =>
        world({
          leases: [
            { lease_id: LEASE, agent: AGENT, identities: [IDENTITY], ...lease },
            { lease_id: OTHER_LEASE, agent: OTHER_AGENT, identities: [IDENTITY] },
          ],
          levels: { [IDENTITY]: 'default' },
          siteGrants: [{ agent: AGENT, identity: IDENTITY, origin: ORIGIN }],
        })

      it('decides by where a request goes, not by the page that sent it', async (t) => {
        const { channel } = await connect(t, make, granted())
        for (const op of ['navigation', 'request', 'websocket', 'worker']) {
          const out = page(`out-${op}`, 'navigate', { op, origin: OTHER_ORIGIN, initiator: ORIGIN })
          sameVerdict((await decide(channel, out)).verdict, { type: 'gate', kind: 'ask' }, `${op} from a granted site to another`)
          const back = page(`back-${op}`, 'navigate', { op, origin: ORIGIN, initiator: OTHER_ORIGIN })
          sameVerdict((await decide(channel, back)).verdict, { type: 'allow' }, `${op} to a granted site from another`)
        }
      })

      it('denies an Identity the lease does not cover', async (t) => {
        const { channel } = await connect(t, make, granted())
        const other = page('op-1', 'read', { identity: OTHER_IDENTITY })
        sameVerdict((await decide(channel, other)).verdict, { type: 'deny', reason: 'not_granted' })
      })

      for (const target of [
        { type: 'lease', lease_id: LEASE },
        { type: 'agent', agent: AGENT },
        { type: 'identity', identity: IDENTITY },
        { type: 'device', kid: DEVICE_A },
      ]) {
        it(`drops the gate a page opened when its ${target.type} is revoked`, async (t) => {
          // Only the device case needs a provider that ties leases to devices.
          const { provider, channel } = await connect(t, make, granted(target.type === 'device' ? { device: DEVICE_A } : {}))
          const d = await decide(channel, page('op-1', 'submit'))
          sameVerdict(d.verdict, { type: 'gate', kind: 'ask' })
          await provider.revoke(target as never)
          await channel.expect('revoke')
          // A person's answer afterwards sends nothing.
          await provider.answer(d.verdict.request_id, true)
          await channel.silent(300)
          sameVerdict((await decide(channel, page('op-2', 'submit'))).verdict, { type: 'deny', reason: 'revoked' })
        })
      }

      it("keeps a page's gate when another agent is revoked", async (t) => {
        const { provider, channel } = await connect(t, make, granted())
        const descriptor = page('op-1', 'submit')
        const d = await decide(channel, descriptor)
        await provider.revoke({ type: 'agent', agent: OTHER_AGENT })
        await approve(provider, channel, descriptor, d)
      })
    })

    describe('attribution', () => {
      it('tells apart two agents on one Identity and origin by lease', async (t) => {
        const w = world({
          leases: [
            { lease_id: LEASE, agent: AGENT, identities: [IDENTITY] },
            { lease_id: OTHER_LEASE, agent: OTHER_AGENT, identities: [IDENTITY] },
          ],
          levels: { [IDENTITY]: 'strict' },
          siteGrants: [{ agent: AGENT, identity: IDENTITY, origin: ORIGIN }],
        })
        const { channel } = await connect(t, make, w)
        sameVerdict((await decide(channel, action('op-1', 'navigate'))).verdict, { type: 'allow' })
        sameVerdict((await decide(channel, action('op-2', 'navigate', { lease_id: OTHER_LEASE }))).verdict, { type: 'gate', kind: 'ask' })
      })

      it('denies an Identity the lease does not cover', async (t) => {
        const { channel } = await connect(t, make, world({ levels: { [OTHER_IDENTITY]: 'default' } }))
        sameVerdict((await decide(channel, action('op-1', 'read', { identity: OTHER_IDENTITY }))).verdict, { type: 'deny', reason: 'not_granted' })
      })
    })

    describe('spend (seam.money)', { skip: money ? false : 'needs seam.money' }, () => {
      const spendWorld = (over: Partial<World> = {}) =>
        world({ levels: { [IDENTITY]: 'default' }, spendCaps: [{ identity: IDENTITY, currency: 'USD', remaining: '6000' }], ...over })

      /** Describes a payment, approves its gate and returns the descriptor and approval. */
      async function approved(provider: ProviderUnderTest, channel: HostChannel, op: string, evidence = EVIDENCE) {
        const descriptor = action(op, 'pay', { evidence })
        const d = await decide(channel, descriptor)
        sameVerdict(d.verdict, { type: 'gate', kind: 'ask' })
        return { descriptor, approval: await approve(provider, channel, descriptor, d) }
      }

      it('reserves an approved payment once, and only as it was approved', async (t) => {
        const { provider, channel } = await connect(t, make, spendWorld())
        const { descriptor, approval } = await approved(provider, channel, 'op-1')
        for (const [what, over] of [
          ['another epoch', { epoch: 5 }],
          ['another ticket', { ticket: 't-4-20' }],
          ['another approval', { approval_id: 'ap-other' }],
          ['no approval', { approval_id: undefined }],
          ['another amount', { evidence: amount(7000) }],
        ] as const) {
          const ack = await intent(channel, descriptor, approval.approval_id, over)
          assert.equal(ack.outcome.type, 'refused', `an intent with ${what} before the reservation`)
        }
        const ack = await intent(channel, descriptor, approval.approval_id)
        assert.equal(ack.outcome.type, 'reserved')
        assert.deepEqual((await intent(channel, descriptor, approval.approval_id)).outcome, ack.outcome, 'an identical repeat gets the same hold')
        const changed = await intent(channel, descriptor, approval.approval_id, { evidence: amount(7000) })
        assert.equal(changed.outcome.type, 'refused', 'a repeat with another amount')
      })

      it('counts a hold against the cap to the minor unit', async (t) => {
        const { provider, channel } = await connect(t, make, spendWorld())
        const { descriptor, approval } = await approved(provider, channel, 'op-1')
        assert.equal((await intent(channel, descriptor, approval.approval_id)).outcome.type, 'reserved')
        // 6000 - 4999 = 1001 remains.
        sameVerdict((await decide(channel, action('op-2', 'pay', { evidence: amount(1001) }))).verdict, { type: 'gate', kind: 'ask' })
        sameVerdict((await decide(channel, action('op-3', 'pay', { evidence: amount(1002) }))).verdict, { type: 'deny', reason: 'cap_exceeded' })
      })

      for (const outcome of [{ type: 'done' }, { type: 'unknown' }]) {
        it(`keeps the hold after a ${outcome.type} receipt, and ignores a later receipt for it`, async (t) => {
          const { provider, channel } = await connect(t, make, spendWorld())
          const { descriptor, approval } = await approved(provider, channel, 'op-1')
          assert.equal((await intent(channel, descriptor, approval.approval_id)).outcome.type, 'reserved')
          await receipt(channel, { operation_id: 'op-1', seq: 1, outcome, approval_id: approval.approval_id })
          await receipt(channel, { operation_id: 'op-1', seq: 1, outcome, approval_id: approval.approval_id })
          await receipt(channel, {
            operation_id: 'op-1',
            seq: 2,
            outcome: { type: 'refused', reason: 'revalidation_failed' },
            approval_id: approval.approval_id,
          })
          sameVerdict((await decide(channel, action('op-2', 'pay', { evidence: amount(1002) }))).verdict, { type: 'deny', reason: 'cap_exceeded' })
          assert.equal((await intent(channel, descriptor, approval.approval_id)).outcome.type, 'refused', 'no intent after a receipt')
        })
      }

      it('releases the hold on a refused receipt', async (t) => {
        const { provider, channel } = await connect(t, make, spendWorld())
        const { descriptor, approval } = await approved(provider, channel, 'op-1')
        assert.equal((await intent(channel, descriptor, approval.approval_id)).outcome.type, 'reserved')
        await receipt(channel, {
          operation_id: 'op-1',
          seq: 1,
          outcome: { type: 'refused', reason: 'revalidation_failed' },
          approval_id: approval.approval_id,
        })
        sameVerdict((await decide(channel, action('op-2', 'pay', { evidence: amount(6000) }))).verdict, { type: 'gate', kind: 'ask' })
      })

      it("refuses a receipt naming another operation's approval", async (t) => {
        const { provider, channel } = await connect(t, make, spendWorld())
        const { approval } = await approved(provider, channel, 'op-1')
        channel.send({
          type: 'receipt',
          receipt: { operation_id: 'op-2', epoch: 4, seq: 1, outcome: { type: 'done' }, approval_id: approval.approval_id, at_ms: Date.now() },
        })
        const error = await channel.expect('error')
        assert.equal(error.tag, 'meaning.approval_consumed')
        assert.equal(error.operation_id, 'op-2')
      })

      it('refuses an intent for an operation it never cleared, or a person denied', async (t) => {
        const { provider, channel } = await connect(t, make, spendWorld())
        const descriptor = action('op-1', 'pay', { evidence: EVIDENCE })
        const d = await decide(channel, descriptor)
        sameVerdict(d.verdict, { type: 'gate', kind: 'ask' })
        assert.equal((await intent(channel, descriptor)).outcome.type, 'refused', 'never cleared')
        const denied = await approve(provider, channel, descriptor, d, false)
        assert.equal((await intent(channel, descriptor, denied.approval_id)).outcome.type, 'refused', 'denied')
      })

      it('reserves past the cap when a trusted relaxation lifts caps', async (t) => {
        const w = spendWorld({
          levels: { [IDENTITY]: 'trusted' },
          relaxed: [IDENTITY],
          capsLifted: [IDENTITY],
          spendCaps: [{ identity: IDENTITY, currency: 'USD', remaining: '1000' }],
        })
        const { channel } = await connect(t, make, w)
        const descriptor = action('op-1', 'pay', { evidence: EVIDENCE })
        sameVerdict((await decide(channel, descriptor)).verdict, { type: 'allow' })
        assert.equal((await intent(channel, descriptor)).outcome.type, 'reserved')
      })
    })

    describe('receipts', () => {
      it('acks a receipt, and the same receipt again', async (t) => {
        const { channel } = await connect(t, make, world({ levels: { [IDENTITY]: 'default' } }))
        sameVerdict((await decide(channel, action('op-1', 'read'))).verdict, { type: 'allow' })
        for (let i = 0; i < 2; i++) await receipt(channel, { operation_id: 'op-1', seq: 7, outcome: { type: 'done' } })
      })
    })

    describe('revocation (SEAM C5)', () => {
      // Each agent's leases come from its own grant, named as their parent.
      const twoAgents = () =>
        world({
          leases: [
            { lease_id: LEASE, agent: AGENT, identities: [IDENTITY, OTHER_IDENTITY], parent_lease_id: 'grant-a' },
            { lease_id: 'lease-1a', agent: AGENT, identities: [IDENTITY], parent_lease_id: 'grant-a' },
            { lease_id: OTHER_LEASE, agent: OTHER_AGENT, identities: [IDENTITY, OTHER_IDENTITY], parent_lease_id: 'grant-b' },
            { lease_id: 'lease-3', agent: 'gemini', identities: [OTHER_IDENTITY], parent_lease_id: 'grant-c' },
          ],
          levels: { [IDENTITY]: 'default', [OTHER_IDENTITY]: 'default' },
        })
      // Apart from the rest, so a provider without these still runs those.
      const devices = () => {
        const w = twoAgents()
        w.leases[0]!.device = DEVICE_A
        w.leases[2]!.device = DEVICE_B
        return w
      }
      const delegated = () => {
        const w = twoAgents()
        w.leases[1]!.parent_lease_id = LEASE
        return w
      }

      // The world, the revoke, then [lease, Identity, still allowed] for each probe.
      const cases: [string, () => World, Record<string, string>, [string, string, boolean][]][] = [
        ['a lease', twoAgents, { type: 'lease', lease_id: LEASE }, [[LEASE, IDENTITY, false], ['lease-1a', IDENTITY, true], [OTHER_LEASE, IDENTITY, true]]],
        ['a lease another was delegated from', delegated, { type: 'lease', lease_id: LEASE }, [[LEASE, IDENTITY, false], ['lease-1a', IDENTITY, false], [OTHER_LEASE, IDENTITY, true]]],
        ['a grant', twoAgents, { type: 'lease', lease_id: 'grant-a' }, [[LEASE, IDENTITY, false], ['lease-1a', IDENTITY, false], [OTHER_LEASE, IDENTITY, true]]],
        ['an agent', twoAgents, { type: 'agent', agent: AGENT }, [[LEASE, IDENTITY, false], ['lease-1a', IDENTITY, false], [OTHER_LEASE, IDENTITY, true]]],
        // A lease that covers the Identity ends on its other Identities too.
        ['an Identity', twoAgents, { type: 'identity', identity: IDENTITY }, [[LEASE, IDENTITY, false], [OTHER_LEASE, IDENTITY, false], [OTHER_LEASE, OTHER_IDENTITY, false], ['lease-3', OTHER_IDENTITY, true]]],
        ['a device', devices, { type: 'device', kid: DEVICE_B }, [[OTHER_LEASE, IDENTITY, false], [LEASE, IDENTITY, true]]],
      ]
      for (const [what, w, target, probes] of cases) {
        it(`pushes a revoke of ${what} and denies exactly what it covers`, async (t) => {
          const { provider, channel } = await connect(t, make, w())
          await provider.revoke(target as never)
          const revoke = channel.open((await channel.expect('revoke')).revoke, 'revoke', 'Revoke')
          seam.checkRevoke(revoke as never, channel.log.applied)
          assert.equal(revoke.seq, 1)
          assert.deepEqual(revoke.target, target)
          let n = 0
          for (const [lease, identity, allowed] of probes) {
            const d = await decide(channel, action(`op-${++n}`, 'read', { lease_id: lease, identity }))
            sameVerdict(d.verdict, allowed ? { type: 'allow' } : { type: 'deny', reason: 'revoked' }, `${lease} on ${identity}`)
          }
        })
      }

      it('refuses intents and drops gates the revoke covers', async (t) => {
        const w = twoAgents()
        if (money) w.spendCaps.push({ identity: IDENTITY, currency: 'USD', remaining: '100000' })
        w.siteGrants.push({ agent: AGENT, identity: IDENTITY, origin: ORIGIN }, { agent: OTHER_AGENT, identity: IDENTITY, origin: ORIGIN })
        const { provider, channel } = await connect(t, make, w)
        const submit = action('op-1', 'submit')
        const gate = await decide(channel, submit)
        sameVerdict(gate.verdict, { type: 'gate', kind: 'ask' })
        let payment: Record<string, any> | undefined
        let approvalId: string | undefined
        if (money) {
          payment = action('op-2', 'pay', { evidence: EVIDENCE })
          const d = await decide(channel, payment)
          approvalId = (await approve(provider, channel, payment, d)).approval_id
        }
        await provider.revoke({ type: 'lease', lease_id: LEASE })
        await channel.expect('revoke')
        // A person's yes to a gate the revoke covers sends nothing and grants nothing.
        await provider.answer(gate.verdict.request_id, true)
        await channel.silent(300)
        sameVerdict((await decide(channel, action('op-3', 'submit', { lease_id: OTHER_LEASE }))).verdict, { type: 'gate', kind: 'ask' }, 'other agent')
        if (payment) assert.equal((await intent(channel, payment, approvalId)).outcome.type, 'refused', 'intent after revoke')
      })

      it('names its log position in heartbeats', async (t) => {
        const { provider, channel } = await connect(t, make, world())
        await provider.revoke({ type: 'agent', agent: AGENT })
        await provider.heartbeat()
        const hb = channel.open((await channel.expect('heartbeat')).heartbeat, 'heartbeat', 'Heartbeat')
        assert.deepEqual(channel.log, { applied: 1, head: 1 }, 'the revoke before it was applied')
        seam.checkHeartbeat(hb as never, { channel_id: channel.channel_id, heartbeat_seq: 0 }, channel.log)
        assert.equal(hb.revocation_seq, 1)
      })

      it('lets a relay host that missed 257 revokes catch up, page by page', async (t) => {
        const provider = make()
        t.after(() => provider.stop())
        const host = newKeys()
        await start(provider, world(), host.public)
        const agents = Array.from({ length: 257 }, (_, i) => `agent-${i + 1}`)
        for (const agent of agents) await provider.revoke({ type: 'agent', agent })
        const channel = await HostChannel.open(await provider.connect(), host, provider.key, { applied: 0, head: 0 })
        assert.deepEqual(channel.log, { applied: 0, head: 257 })
        let log = channel.log
        let pages = 0
        const seen: string[] = []
        while (log.applied < log.head) {
          channel.send({ type: 'revocation_sync', after_seq: log.applied })
          const page = await channel.expect('revocations')
          const revokes = page.revokes.map((e: Frame) => channel.open(e, 'revoke', 'Revoke'))
          assert.ok(revokes.length > 0, 'a page while behind names at least one entry')
          assert.equal(revokes[0].seq, log.applied + 1, 'a page continues from the applied position')
          log = seam.checkRevocations(revokes as never, page.latest_seq, log)
          seen.push(...revokes.map((r: Frame) => r.target.agent))
          pages += 1
        }
        assert.deepEqual(log, { applied: 257, head: 257 })
        assert.deepEqual(seen, agents)
        assert.ok(pages >= 2, 'a page holds at most 256 entries')
      })
    })
  })
}
