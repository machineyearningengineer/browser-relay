// The person's side of built-in grants (src/grants.rs): `browser-relay
// grant`, `revoke --agent` and `grants`. Each request runs
// `browser-relay-core --grants ACCOUNT_DIR`, which holds the lock and writes
// and syncs the account's grants.json. A grant covers every Identity on this
// host unless it names one.
import { spawnSync } from 'node:child_process'
import { executable } from './relay.js'

export type GrantSummary = {
  agent: string
  scopes: string[]
  identities: string[] | null
  expires_at_ms: number
  expiring: boolean
  state: 'live' | 'revoked' | 'expired'
}

/** Who connected lately without a grant covering them (src/grants.rs). */
export type Ungranted = {
  agents: {
    agent: string
    sessions: string[]
    last_seen_ms: number
    grant: 'none' | 'revoked' | 'expired' | 'other_sessions'
  }[]
  unnamed: { session: string; last_seen_ms: number }[]
}

export type Listing = {
  grants: GrantSummary[]
  ungranted: Ungranted
  /** Existing sessions whose names grants cannot cover. */
  ineligible: string[]
}

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10)

/**
 * What a person should act on: grants about to expire or expired, agents
 * that connected without a grant, and connections that named no agent.
 * Grants are not enforced yet; these are what enforcing them would cut off.
 */
export function notices({ grants, ungranted, ineligible }: Listing): string[] {
  const renew = (agent: string, scopes: string[]) =>
    `browser-relay grant --agent ${agent}${scopes.includes('act') ? '' : ' --observe'}`
  const out: string[] = []
  for (const g of grants) {
    if (g.state === 'expired')
      out.push(
        `${g.agent}'s grant expired on ${day(g.expires_at_ms)}. Renew it: ${renew(g.agent, g.scopes)}`,
      )
    else if (g.expiring)
      out.push(
        `${g.agent}'s grant expires on ${day(g.expires_at_ms)}. Renew it: ${renew(g.agent, g.scopes)}`,
      )
  }
  for (const a of ungranted.agents)
    if (a.grant !== 'expired')
      out.push(
        `${a.agent} connected to ${a.sessions.join(', ')} without a grant covering it (last ${day(a.last_seen_ms)}). Grant it: browser-relay grant --agent ${a.agent}`,
      )
  for (const name of ineligible)
    out.push(
      `Session ${name} has capitals or _ in its name, so no grant can cover it once grants are enforced. Use a session named with lower-case letters, digits and - instead; ${name}'s profile stays untouched.`,
    )
  for (const u of ungranted.unnamed)
    out.push(
      `A client on ${u.session} named no agent (last ${day(u.last_seen_ms)}). Set BROWSER_RELAY_AGENT in its launch config, then grant that name.`,
    )
  return out
}

export function grantStore(account: string) {
  const ask = (request: object) => {
    const r = spawnSync(
      executable('browser-relay-core'),
      ['--grants', account],
      {
        input: JSON.stringify(request),
        encoding: 'utf8',
        timeout: 20000,
        stdio: ['pipe', 'pipe', 'ignore'],
      },
    )
    let reply
    try {
      reply = JSON.parse(r.stdout)
    } catch {
      throw Error('The grant store did not answer')
    }
    if (r.status !== 0 || reply.error)
      throw Error(reply.error ?? 'The grant store failed')
    return reply
  }
  return {
    grant: (
      agent: string,
      scopes: string[],
      { days, identity }: { days?: number; identity?: string } = {},
    ): GrantSummary =>
      ask({
        op: 'grant',
        agent,
        scopes,
        ...(days === undefined ? {} : { days }),
        ...(identity === undefined ? {} : { identity }),
      }).granted,
    revoke: (agent: string): boolean => ask({ op: 'revoke', agent }).revoked,
    list: (): Listing => {
      const { grants, ungranted, ineligible } = ask({ op: 'list' })
      return { grants, ungranted, ineligible }
    },
  }
}
