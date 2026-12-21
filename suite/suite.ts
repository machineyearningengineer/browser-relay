// The shared acceptance suite (latch docs/SEAM.md, Wire): scenarios a
// provider must pass over the provider channel, whichever provider it is.
// Policy cases come from the vendored seam/v1/suite/policy-matrix.json;
// cases that need a capability the provider lacks are skipped, not failed.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { HostChannel, ProviderError, type Frame } from './host.ts'
import { newKeys, seam } from './wire.ts'
import { emptyWorld, type Level, type ProviderUnderTest, type World } from './world.ts'

const matrix = JSON.parse(
  readFileSync(new URL('../seam/v1/suite/policy-matrix.json', import.meta.url), 'utf8'),
) as {
  cases: {
    name: string
    level: Level
    class: string
    given: Record<string, boolean | string>
    expect: { type: string; kind?: string; reason?: string }
    approval_grants_standing?: boolean
    requires?: string
  }[]
}

const AGENT = 'claude-code'
const IDENTITY = 'work'
const LEASE = 'lease-1'
const ORIGIN = 'https://shop.example'
const EVIDENCE = { adapter: 'stripe-checkout', amount: '4999', currency: 'USD', destination: 'Example Shop LLC' }

/** An action descriptor; `over` replaces or adds fields. */
export function action(operation: string, cls: string, over: Record<string, unknown> = {}): Record<string, any> {
  return {
    type: 'action',
    operation_id: operation,
    identity: IDENTITY,
    lease_id: LEASE,
    op: 'click',
    class: cls,
    origin: ORIGIN,
    url: `${ORIGIN}/page`,
    epoch: 4,
    ticket: 't-4-19',
    at_ms: Date.now(),
    ...over,
  }
}

const world = (over: Partial<World> = {}): World => ({
  ...emptyWorld(),
  leases: [{ lease_id: LEASE, agent: AGENT, identities: [IDENTITY] }],
  ...over,
})

/** A provider started with `w`, and the relay host's channel to it. */
async function connect(make: () => ProviderUnderTest, w: World) {
  const provider = make()
  const host = newKeys()
  await provider.start(w, host.public)
  const channel = await HostChannel.open(await provider.connect(), host, provider.key)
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

function sameVerdict(got: Frame, want: { type: string; kind?: string; reason?: string }) {
  assert.equal(got.type, want.type, `verdict ${JSON.stringify(got)}`)
  if (want.kind) assert.equal(got.kind, want.kind)
  if (want.reason) assert.equal(got.reason, want.reason)
}

/** The world and descriptor a matrix case describes. */
function fromCase(c: (typeof matrix.cases)[number]) {
  const g = c.given
  const w = world({ levels: { [IDENTITY]: c.level } })
  if (g.site_granted) w.siteGrants.push({ agent: AGENT, identity: IDENTITY, origin: ORIGIN })
  if (g.standing_grant) w.standingGrants.push({ agent: AGENT, identity: IDENTITY, origin: ORIGIN, class: c.class })
  if (g.relaxed) w.relaxed.push(IDENTITY)
  if (g.caps_lifted) w.capsLifted.push(IDENTITY)
  if (g.type_switch === false) w.typePasswords[IDENTITY] = false
  if (g.over_cap) w.spendCaps.push({ identity: IDENTITY, currency: 'USD', remaining: '1000' })
  if (g.cap_currency_differs) w.spendCaps.push({ identity: IDENTITY, currency: 'EUR', remaining: '100000' })
  const over: Record<string, unknown> = {}
  if (g.password_field) over.password_field = true
  if (typeof g.login === 'string') over.login = g.login
  if (g.adapter) over.evidence = EVIDENCE
  return { w, descriptor: (op: string) => action(op, c.class, over) }
}

export function sharedSuite(make: () => ProviderUnderTest) {
  const name = make().name
  const offers = (capability: string) => make().capabilities.includes(capability)

  describe(`shared suite: ${name}`, () => {
    describe('handshake', () => {
      it('welcomes a pinned relay host and binds the channel', async () => {
        const { provider, channel } = await connect(make, world())
        assert.match(channel.channel_id, /^[A-Za-z0-9_-]{1,64}$/)
        assert.deepEqual(channel.log, { applied: 0, head: 0 })
        assert.ok(channel.capabilities.includes('seam.provider'))
        await provider.stop()
      })

      it('refuses a relay host whose key it did not pin', async () => {
        const provider = make()
        await provider.start(world(), newKeys().public)
        await assert.rejects(HostChannel.open(await provider.connect(), newKeys(), provider.key), (e) => {
          assert.ok(e instanceof ProviderError)
          assert.equal(e.tag, 'auth.unknown_key')
          return true
        })
        await provider.stop()
      })

      it('answers a malformed frame with an error and keeps the channel', async () => {
        const { provider, channel } = await connect(make, world({ levels: { [IDENTITY]: 'default' } }))
        channel.lines.sendRaw('{"type":"describe",')
        const error = await channel.expect('error')
        assert.equal(error.tag, 'parse.malformed')
        sameVerdict((await decide(channel, action('op-1', 'read'))).verdict, { type: 'allow' })
        await provider.stop()
      })
    })

    describe('policy matrix (SEAM C3)', () => {
      for (const c of matrix.cases) {
        const skip = c.requires && !offers(c.requires) ? `needs ${c.requires}` : false
        it(c.name, { skip }, async () => {
          const { w, descriptor } = fromCase(c)
          const { provider, channel } = await connect(make, w)
          const first = descriptor('op-1')
          const d = await decide(channel, first)
          sameVerdict(d.verdict, c.expect)
          if (c.approval_grants_standing !== undefined) {
            // A person approves the gate; the approval binds the decision.
            await provider.answer(d.verdict.request_id, true)
            const approval = channel.open((await channel.expect('approval')).approval, 'approval', 'Approval')
            seam.checkApproval(
              approval as never,
              { ...held(first), request_id: d.verdict.request_id, decision_id: d.decision_id, evidence: first.evidence } as never,
              { nowMs: Date.now(), consumed: [] },
            )
            assert.equal(approval.outcome, 'approved')
            // The same agent, Identity, origin and class again.
            const again = await decide(channel, descriptor('op-2'))
            sameVerdict(again.verdict, c.approval_grants_standing ? { type: 'allow' } : c.expect)
          }
          await provider.stop()
        })
      }
    })

    describe('attribution', () => {
      it('tells apart two agents on one Identity and origin by lease', async () => {
        const w = world({
          leases: [
            { lease_id: 'lease-1', agent: 'claude-code', identities: [IDENTITY] },
            { lease_id: 'lease-2', agent: 'codex', identities: [IDENTITY] },
          ],
          levels: { [IDENTITY]: 'strict' },
          siteGrants: [{ agent: 'claude-code', identity: IDENTITY, origin: ORIGIN }],
        })
        const { provider, channel } = await connect(make, w)
        sameVerdict((await decide(channel, action('op-1', 'navigate'))).verdict, { type: 'allow' })
        const other = await decide(channel, action('op-2', 'navigate', { lease_id: 'lease-2' }))
        sameVerdict(other.verdict, { type: 'gate', kind: 'ask' })
        await provider.stop()
      })

      it('denies an Identity the lease does not cover', async () => {
        const { provider, channel } = await connect(make, world({ levels: { personal: 'default' } }))
        const d = await decide(channel, action('op-1', 'read', { identity: 'personal' }))
        sameVerdict(d.verdict, { type: 'deny', reason: 'not_granted' })
        await provider.stop()
      })
    })

    describe('spend (seam.money)', { skip: offers('seam.money') ? false : 'needs seam.money' }, () => {
      const spendWorld = () =>
        world({
          levels: { [IDENTITY]: 'default' },
          spendCaps: [{ identity: IDENTITY, currency: 'USD', remaining: '6000' }],
        })

      /** Describes a payment, approves its gate and returns the descriptor. */
      async function approvedPayment(provider: ProviderUnderTest, channel: HostChannel, op: string) {
        const descriptor = action(op, 'pay', { evidence: EVIDENCE })
        const d = await decide(channel, descriptor)
        sameVerdict(d.verdict, { type: 'gate', kind: 'ask' })
        await provider.answer(d.verdict.request_id, true)
        const approval = channel.open((await channel.expect('approval')).approval, 'approval', 'Approval')
        return { descriptor, approval }
      }

      async function intent(channel: HostChannel, descriptor: Record<string, any>, approvalId: string) {
        const message = {
          type: 'dispatch_intent',
          operation_id: descriptor.operation_id,
          epoch: descriptor.epoch,
          ticket: descriptor.ticket,
          approval_id: approvalId,
          evidence: descriptor.evidence,
          at_ms: Date.now(),
        }
        channel.send(message)
        const ack = channel.open((await channel.expect('dispatch_ack')).ack, 'dispatch_ack', 'DispatchAck')
        seam.checkDispatchAck(ack as never, message as never, Date.now())
        return ack
      }

      it('reserves an approved payment against the cap, once', async () => {
        const { provider, channel } = await connect(make, spendWorld())
        const { descriptor, approval } = await approvedPayment(provider, channel, 'op-1')
        const ack = await intent(channel, descriptor, approval.approval_id)
        assert.equal(ack.outcome.type, 'reserved')
        const again = await intent(channel, descriptor, approval.approval_id)
        assert.deepEqual(again.outcome, ack.outcome, 'a repeated intent gets the same hold')
        await provider.stop()
      })

      it('counts a hold against the cap until a refused receipt releases it', async () => {
        const { provider, channel } = await connect(make, spendWorld())
        const { descriptor, approval } = await approvedPayment(provider, channel, 'op-1')
        assert.equal((await intent(channel, descriptor, approval.approval_id)).outcome.type, 'reserved')
        const second = await decide(channel, action('op-2', 'pay', { evidence: EVIDENCE }))
        sameVerdict(second.verdict, { type: 'deny', reason: 'cap_exceeded' })
        const receipt = {
          operation_id: 'op-1',
          epoch: 4,
          seq: 1,
          outcome: { type: 'refused', reason: 'revalidation_failed' },
          approval_id: approval.approval_id,
          at_ms: Date.now(),
        }
        channel.send({ type: 'receipt', receipt })
        assert.deepEqual(await channel.expect('receipt_ack'), { type: 'receipt_ack', operation_id: 'op-1', seq: 1 })
        const third = await decide(channel, action('op-3', 'pay', { evidence: EVIDENCE }))
        sameVerdict(third.verdict, { type: 'gate', kind: 'ask' })
        await provider.stop()
      })

      it('refuses a dispatch intent for an operation it never cleared', async () => {
        const { provider, channel } = await connect(make, spendWorld())
        const descriptor = action('op-1', 'pay', { evidence: EVIDENCE })
        sameVerdict((await decide(channel, descriptor)).verdict, { type: 'gate', kind: 'ask' })
        const message = {
          type: 'dispatch_intent',
          operation_id: 'op-1',
          epoch: 4,
          ticket: 't-4-19',
          evidence: EVIDENCE,
          at_ms: Date.now(),
        }
        channel.send(message)
        const ack = channel.open((await channel.expect('dispatch_ack')).ack, 'dispatch_ack', 'DispatchAck')
        assert.equal(ack.outcome.type, 'refused')
        await provider.stop()
      })
    })

    describe('receipts', () => {
      it('acks a receipt, and the same receipt again', async () => {
        const { provider, channel } = await connect(make, world({ levels: { [IDENTITY]: 'default' } }))
        sameVerdict((await decide(channel, action('op-1', 'read'))).verdict, { type: 'allow' })
        const receipt = { operation_id: 'op-1', epoch: 4, seq: 7, outcome: { type: 'done' }, at_ms: Date.now() }
        for (let i = 0; i < 2; i++) {
          channel.send({ type: 'receipt', receipt })
          assert.deepEqual(await channel.expect('receipt_ack'), { type: 'receipt_ack', operation_id: 'op-1', seq: 7 })
        }
        await provider.stop()
      })
    })

    describe('revocation (SEAM C5)', () => {
      it('pushes a revoke, then denies the lease and refuses its intents', async () => {
        const { provider, channel } = await connect(make, world({ levels: { [IDENTITY]: 'default' } }))
        await provider.revoke({ type: 'lease', lease_id: LEASE })
        const revoke = channel.open((await channel.expect('revoke')).revoke, 'revoke', 'Revoke')
        seam.checkRevoke(revoke as never, channel.log.applied)
        assert.equal(revoke.seq, 1)
        const d = await decide(channel, action('op-1', 'read'))
        sameVerdict(d.verdict, { type: 'deny', reason: 'revoked' })
        await provider.stop()
      })

      it('names its log position in heartbeats', async () => {
        const { provider, channel } = await connect(make, world())
        await provider.revoke({ type: 'agent', agent: AGENT })
        channel.open((await channel.expect('revoke')).revoke, 'revoke', 'Revoke')
        const log = { applied: 1, head: 1 }
        await provider.heartbeat()
        const hb = channel.open((await channel.expect('heartbeat')).heartbeat, 'heartbeat', 'Heartbeat')
        seam.checkHeartbeat(hb as never, { channel_id: channel.channel_id, heartbeat_seq: 0 }, log)
        assert.equal(hb.revocation_seq, 1)
        await provider.stop()
      })

      it('lets a relay host that missed revokes catch up on reconnect', async () => {
        const provider = make()
        const host = newKeys()
        await provider.start(world(), host.public)
        await provider.revoke({ type: 'lease', lease_id: LEASE })
        await provider.revoke({ type: 'agent', agent: 'codex' })
        // The host kept {0, 0}; the welcome names entry 2, so it must sync.
        const channel = await HostChannel.open(await provider.connect(), host, provider.key, { applied: 0, head: 0 })
        assert.deepEqual(channel.log, { applied: 0, head: 2 })
        let log = channel.log
        while (log.applied < log.head) {
          channel.send({ type: 'revocation_sync', after_seq: log.applied })
          const page = await channel.expect('revocations')
          const revokes = page.revokes.map((e: Frame) => channel.open(e, 'revoke', 'Revoke'))
          log = seam.checkRevocations(revokes as never, page.latest_seq, log)
        }
        assert.deepEqual(log, { applied: 2, head: 2 })
        await provider.stop()
      })
    })
  })
}
