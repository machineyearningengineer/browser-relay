// What a provider under test must offer the shared suite. G's built-in
// provider, this directory's reference provider and latch (through D2) each
// implement ProviderUnderTest; the scenarios in suite.ts drive all of them
// the same way, over the provider channel.
import type { Duplex } from 'node:stream'
import type { RevokeTarget } from '../seam/v1/ts/types.js'

export type Level = 'strict' | 'default' | 'trusted'

/**
 * The provider's state, stated declaratively. Each provider maps it onto
 * its own records before the scenario starts.
 */
export interface World {
  /**
   * Session leases the provider issued: the agent each one speaks for, the
   * lease or grant it was delegated from and the paired device (key ID) it
   * belongs to, if any. A parent not listed here is a grant, which exists
   * only to be revoked. A revoke of a parent, agent or device covers the
   * lease, and so does one of any Identity it covers, on all of them.
   */
  leases: { lease_id: string; agent: string; identities: string[]; parent_lease_id?: string; device?: string }[]
  /** Each Identity's policy level (D7). */
  levels: Record<string, Level>
  /** Identities a person's `trusted` relaxation names. */
  relaxed: string[]
  /** Identities whose relaxation also lifts spend caps. */
  capsLifted: string[]
  /** The type-passwords switch per Identity; absent means on. */
  typePasswords: Record<string, boolean>
  /** Standing grants for a site: agent, Identity and origin. */
  siteGrants: { agent: string; identity: string; origin: string }[]
  /** Standing grants that also cover one consequence class. */
  standingGrants: { agent: string; identity: string; origin: string; class: string }[]
  /** Spend caps (seam.money): what remains, in minor units, per Identity. */
  spendCaps: { identity: string; currency: string; remaining: string }[]
}

export const emptyWorld = (): World => ({
  leases: [],
  levels: {},
  relaxed: [],
  capsLifted: [],
  typePasswords: {},
  siteGrants: [],
  standingGrants: [],
  spendCaps: [],
})

export interface ProviderUnderTest {
  readonly name: string
  /** The capabilities the provider offers in `hello`. */
  readonly capabilities: readonly string[]
  /** The provider's raw Ed25519 public key, which the relay host pins. */
  readonly key: Buffer
  /**
   * Sets up the provider's state and pins the relay host's key, as pairing
   * would. A provider whose records cannot hold this world returns why, and
   * the case is skipped with that reason.
   */
  start(world: World, hostKey: Buffer): Promise<string | void>
  /** Opens a provider channel. The provider speaks first (`hello`). */
  connect(): Promise<Duplex>
  /**
   * A person answers a gate the provider raised. An answer to a gate a
   * revoke has since covered changes nothing and sends nothing.
   */
  answer(requestId: string, yes: boolean): Promise<void>
  /** A person revokes; the provider logs it and pushes it to the host. */
  revoke(target: RevokeTarget): Promise<void>
  /** Sends a heartbeat now, instead of waiting for the timer. */
  heartbeat(): Promise<void>
  stop(): Promise<void>
}
