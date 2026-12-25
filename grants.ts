// The person's side of built-in grants (src/grants.rs): `browser-relay
// grant`, `revoke --agent` and `grants`. Each request runs
// `browser-relay-core --grants ACCOUNT_DIR`, which holds the lock and writes
// and syncs the account's grants.json. A grant covers every Identity on this
// host unless it names one.
import { spawnSync } from 'node:child_process'
import { routeNotices, type Route } from './layout.js'
import { executable } from './relay.js'

export type GrantSummary = {
  agent: string
  scopes: string[]
  identities: string[] | null
  expires_at_ms: number
  expiring: boolean
  state: 'live' | 'revoked' | 'expired'
  /** The command that renews it, keeping --observe and --session. */
  renew: string
}

/** Who connected lately without a grant covering them (src/grants.rs). */
export type Ungranted = {
  agents: {
    agent: string
    sessions: string[]
    more_sessions: number
    last_seen_ms: number
    grant:
      | 'none'
      | 'revoked'
      | 'expired'
      | 'not_yet_valid'
      | 'other_sessions'
      /** It acted on these sessions, but its grant only observes. */
      | 'observe_only'
    scopes: string[] | null
    identities: string[] | null
  }[]
  unnamed: { session: string; last_seen_ms: number }[]
  /** Sessions used lately whose names no lease can carry. */
  ineligible_used: string[]
  /** Every agent seen lately on each session, granted or not. */
  seen: Record<string, string[]>
  /** When recording began; null before anything was recorded. */
  since_ms: number | null
  /** When recording which agents act began; null if an older core dropped it. */
  acted_since_ms: number | null
  /** False when sightings were dropped or the history is damaged. */
  complete: boolean
  error?: string
}

/** An approval that stands for an agent's later actions (src/devices.rs). */
export type Approval = {
  agent: string
  site: string
  class: string
  expires_at_ms: number
  /** The paired device it was given on, `viewer` for a viewer that is none,
   * or null: given before Relay recorded it. */
  from: string | null
}

export type Listing = {
  grants: GrantSummary[]
  ungranted: Ungranted
  /** Existing sessions whose names grants cannot cover. */
  ineligible: string[]
}

/** How long a connection counts as lately, as src/grants.rs RECENT_MS. */
const RECENT_MS = 30 * 24 * 60 * 60 * 1000
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10)

/**
 * What a person should act on: grants about to expire or expired, agents
 * that connected without a grant, and connections that named no agent.
 * Grants are not enforced yet; these are what enforcing them would cut off.
 */
export function notices({ grants, ungranted, ineligible }: Listing): string[] {
  const out: string[] = []
  for (const g of grants) {
    if (g.state === 'expired')
      out.push(
        `${g.agent}'s grant expired on ${day(g.expires_at_ms)}. Renew it: ${g.renew}`,
      )
    else if (g.expiring)
      out.push(
        `${g.agent}'s grant expires on ${day(g.expires_at_ms)}. Renew it: ${g.renew}`,
      )
  }
  // One command per agent, so two notices never undo each other: it covers
  // every session if any was outside the grant, and lets the agent act if
  // it acted anywhere under an observe-only grant.
  const fix = (agent: string) => {
    const own = ungranted.agents.filter((a) => a.agent === agent)
    const act =
      own.some((a) => a.grant === 'observe_only') ||
      own.some((a) => a.scopes?.includes('act'))
    const every = own.some((a) => a.grant === 'other_sessions')
    const limit = own.find((a) => a.identities?.length === 1)?.identities
    return (
      `browser-relay grant --agent ${agent}` +
      (act ? '' : ' --observe') +
      (every || !limit ? '' : ' --session ' + limit[0])
    )
  }
  for (const a of ungranted.agents) {
    const where =
      a.sessions.join(', ') +
      (a.more_sessions ? ` and ${a.more_sessions} more` : '')
    const seen = `${a.agent} connected to ${where} (last ${day(a.last_seen_ms)})`
    // An expired grant is named above, with its renew command.
    if (a.grant === 'expired') continue
    if (a.grant === 'observe_only')
      out.push(
        `${a.agent} asked ${where} for operations that need act (last ${day(a.last_seen_ms)}), but its grant only observes, so it would lose them once grants are enforced. To let it act, run ${fix(a.agent)}; that replaces its grant, dropping --observe.`,
      )
    else if (a.grant === 'other_sessions')
      out.push(
        `${seen}, outside its grant, which covers only ${a.identities!.join(', ')}. To cover every session, run ${fix(a.agent)}; that replaces its grant.`,
      )
    else if (a.grant === 'not_yet_valid')
      out.push(
        `${seen}, but its grant starts later than this host's clock. Check the clock, then grant it again.`,
      )
    else
      out.push(
        `${seen} without a grant. Grant it: browser-relay grant --agent ${a.agent}, with --observe if it only reads.`,
      )
  }
  for (const name of ineligible)
    out.push(
      `Session ${name} has a name no grant can cover once grants are enforced. Use a session named with lower-case letters, digits and -, starting with a letter or digit; ${name}'s profile stays untouched.`,
    )
  for (const u of ungranted.unnamed)
    out.push(
      `A client on ${u.session} named no agent (last ${day(u.last_seen_ms)}). Set BROWSER_RELAY_AGENT in its launch config, then grant that name. Three hours after it last connected without a name, clear this entry: browser-relay grants --forget-unnamed ${u.session}. Otherwise it clears on ${day(u.last_seen_ms + RECENT_MS)} if no client connects there without a name again.`,
    )
  if (ungranted.error)
    out.push(
      `The record of connecting agents can't be read (${ungranted.error}), so this list may miss some.`,
    )
  else if (ungranted.since_ms && !ungranted.acted_since_ms)
    out.push(
      "The record doesn't yet say which agents act; it starts with the next connection.",
    )
  else if (!ungranted.complete)
    out.push(
      'More agents and sessions connected than the record keeps, so this list may miss some.',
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
        maxBuffer: 16 * 1024 * 1024,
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
    /** Forgets a session's unnamed client, once it has been gone a while. */
    forgetUnnamed: (session: string) => {
      ask({ op: 'forget_unnamed', session })
    },
    revoke: (agent: string): boolean => ask({ op: 'revoke', agent }).revoked,
    /** Sites a person allowed an agent on in a session; true if it changed. */
    allowSite: (agent: string, session: string, site: string): boolean =>
      ask({ op: 'allow_site', agent, session, site }).changed,
    disallowSite: (agent: string, session: string, site: string): boolean =>
      ask({ op: 'disallow_site', agent, session, site }).changed,
    sites: (session: string): { agent: string; site: string }[] =>
      ask({ op: 'sites', session }).sites,
    approvals: (session: string): Approval[] =>
      ask({ op: 'approvals', session }).approvals,
    list: (): Listing => {
      const { grants, ungranted, ineligible } = ask({ op: 'list' })
      return { grants, ungranted, ineligible }
    },
  }
}

/** How long the record must cover before a switch to enforcing grants. */
export const READY_RECORD_MS = 7 * 24 * 60 * 60 * 1000

/**
 * Whether this account can switch to a build that enforces grants without
 * cutting off an agent that connected lately. Not ready while any agent
 * seen lately lacks a grant covering where it went and what it did, a
 * client named no agent, a session used lately has a name no grant can
 * cover, a route from another machine leaves out an agent seen on its
 * session (`routes`, from layout.ts runningRoutes), or the record is incomplete or younger than
 * READY_RECORD_MS. An account with no `sessions` and no record is new:
 * nobody can be cut off. `lines` says what to run, ready or not.
 */
export function readiness(
  listing: Listing,
  routes: Route[],
  sessions: boolean,
  now = Date.now(),
): { ready: boolean; lines: string[] } {
  const u = listing.ungranted
  const left = routes.flatMap((r) => {
    const agents = (u.seen[r.session] ?? []).filter(
      (a) => !r.agents.includes(a),
    )
    return r.agents.length && agents.length ? [{ ...r, left: agents }] : []
  })
  const lines = [
    ...notices(listing),
    ...routeNotices(routes),
    ...left.map(
      (r) =>
        `${r.command} (pid ${r.pid}) names ${r.agents.join(', ')}, but ${r.left.join(', ')} also used ${r.session} lately. From the far machine, an agent it does not name gets no lease once grants are enforced. Restart it adding ${r.left.map((a) => '--agent ' + a).join(' ')}. If that agent only runs on this machine, naming it changes nothing here.`,
    ),
  ]
  // The record cannot tell which clients know the handshake.
  if (routes.length)
    lines.push(
      'Not checked: whether Browser Relay on the far machine of each route can prove a grant. Update it there first.',
    )
  for (const name of u.ineligible_used)
    lines.push(
      `Session ${name} was used lately, and no agent gets in there once grants are enforced. Move that work to a session named with lower-case letters, digits and -.`,
    )
  // The record must cover who acts too, which began later on some hosts.
  const since = u.since_ms === null ? null : (u.acted_since_ms ?? now)
  const fresh = since === null && !sessions && !u.error
  const young = !fresh && (since === null || now - since < READY_RECORD_MS)
  if (young)
    lines.push(
      since === null
        ? `Nothing has recorded which agents connect here yet, so whom enforcing grants would cut off is unknown. The record starts with the next agent to connect and must cover seven days: ${day(now + READY_RECORD_MS)} at the earliest.`
        : `The record of which agents connect here must cover seven days, which it does on ${day(since + READY_RECORD_MS)}. Install again then.`,
    )
  const ready =
    fresh ||
    (!young &&
      !u.agents.length &&
      !u.unnamed.length &&
      !u.ineligible_used.length &&
      u.complete &&
      !u.error)
  const routed = routes.every((r) => r.agents.length) && !left.length
  return { ready: ready && routed, lines }
}
