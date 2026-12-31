// The report on what the browser action policy would have stopped. The core
// counts it (src/record.rs); nothing is blocked while the policy is recording.
import {
  existsSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { isBackend, readBackend } from './backends/host.js'
import { latchDecides } from './latch.js'
import type { Status } from './protocol.js'

export const RECORDING =
  'browser action policy: recording only, nothing is blocked'

// What a person set for a session; src/host.rs reads it. Without the file
// nothing is enforced, and while one cannot be read nothing is allowed.
const FILE = 'action-policy.json'
export type Level = 'default' | 'strict'

/** What a session enforces, or none where it only records. */
export function enforced(dir: string): Level | 'damaged' | undefined {
  const path = join(dir, FILE)
  try {
    const set = JSON.parse(readFileSync(path, 'utf8'))
    if (set?.enforced === false) return
    if (set?.enforced === true && /^(default|strict)$/.test(set.level))
      return set.level
    return 'damaged'
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT'
      ? undefined
      : 'damaged'
  }
}

const SOCKETS =
  'In tabs an agent used, a new WebSocket connects only to the site of an action it was just allowed. One already open is not stopped. WebRTC and WebTransport are stopped only in full Chromium that Relay started with the policy on, and not in the headless shell, Google Chrome or a browser elsewhere.'
export const DAMAGED =
  'its action policy setting cannot be read, so agents are allowed nothing. Run browser-relay policy on, or policy off, for it'

// One of Chrome's settings that the policy needs is only read as the browser starts.
const RESTART = (name: string) =>
  `If ${name} is already running, restart it: until then, what a sandboxed frame sends first can go without being asked about.`
// What is not Relay's own in such a browser is not Relay's to hold.
const ELSEWHERE =
  'This session uses a browser that Relay did not start, so it cannot hold everything there: it does not check the tabs and workers that are not its own. It has not been tried with a real provider yet. For strict work, use a browser that Relay starts.'
function borrows(dir: string) {
  try {
    return !!readBackend(dir)
  } catch {
    return false
  }
}

/** `at`: the session's directory, or what it says it runs on. */
export const enforcing = (level?: Level, at?: { dir: string } | { engine?: string }) =>
  `browser action policy: enforced${level ? ` (${level})` : ''}. ${SOCKETS}${at && ('dir' in at ? borrows(at.dir) : isBackend(at.engine)) ? ' ' + ELSEWHERE : ''}`

/** The person at the browser host's side of the switch. */
export type Person = {
  /** Asks them a question; missing when no person is at a terminal. */
  ask?: (question: string) => Promise<string>
  say: (line: string) => void
  /** The running session's status, or none if it is not running. */
  status: () => Promise<Status | undefined>
}

/** Refuses a running session where being on would not hold, or stop the wrong things. */
export function checkEnforceable(name: string, now: Status | undefined) {
  if (now?.cannot_enforce)
    throw Error(
      now.cannot_enforce === 'window'
        ? `${name} has a visible browser window. A person can use it directly, and Relay cannot tell that from an agent, so it would stop or allow the wrong requests. ${now.engine === 'cdp' ? 'Run that browser headless, or choose another with browser-relay backend' : 'Start the session without --headed or --passkeys'}, then switch the policy on`
        : `The browser driver of ${name} does not ask before it acts, so the policy cannot be enforced there`,
    )
}

/**
 * Whether a running session has to start again to keep to the policy. With a
 * browser elsewhere, whether its tabs go when the connection does is settled
 * as it starts.
 */
export const enforcesOnlyFromStart = (now: Status) =>
  !now.policy || (now.policy === 'recording' && isBackend(now.engine))

const DEFAULT_MEANS = (name: string) =>
  `In ${name}, agents will need your yes in the viewer to open or type on a new site, or to submit a form there. What pays, sends, deletes or is unclear will be yours to do. What a page does by itself is held to the same.`

function save(dir: string, level: Level) {
  const path = join(dir, FILE)
  const tmp = path + '.tmp'
  writeFileSync(tmp, JSON.stringify({ enforced: true, level }) + '\n', {
    mode: 0o600,
  })
  renameSync(tmp, path)
}

/**
 * For `up --latch`, where the command was the person's yes: switches it on at
 * `default`, whatever a running session has to do to take it.
 */
export function enforceDefault(dir: string, name: string, say: Person['say']) {
  save(dir, 'default')
  say(`${DEFAULT_MEANS(name)} ${SOCKETS} ${RESTART(name)} Switch it off with: browser-relay policy off --session ${name}`)
  if (borrows(dir)) say(ELSEWHERE)
}

/**
 * Switches enforcement on or off for one session. No socket offers this: it
 * takes someone at a terminal on the browser host. What was approved before
 * stays approved.
 */
export async function setPolicy(
  dir: string,
  name: string,
  level: Level | undefined,
  { ask, say, status }: Person,
) {
  if (!ask)
    throw Error(
      'Only a person can switch the action policy. Run this in a terminal on the browser host',
    )
  elsewhere(dir, name)
  if (!existsSync(dir)) throw Error(`No session ${name} on this host`)
  const before = await status()
  if (level) checkEnforceable(name, before)
  if (level && before && !before.policy)
    throw Error(`${name} runs an older Browser Relay. Restart it first`)
  if (level && before && enforcesOnlyFromStart(before))
    throw Error(`${name} uses a browser elsewhere, where the policy has to be on from the start. Stop ${name} first, then switch it on`)
  say(
    level === 'strict'
      ? `In ${name}, agents will open, read and type only on the sites you allowed them (browser-relay policy allow). Anywhere else, and to submit any form, they will need your yes each time. What pays, sends, deletes or is unclear will be yours to do. What a page does by itself is held to the same, so a page that uses other sites asks about those too.`
      : level
        ? DEFAULT_MEANS(name)
        : `In ${name}, the policy will only count what agents do and stop none of it. Grants and the password rules still hold.`,
  )
  if (level) say(SOCKETS)
  if (level && borrows(dir)) say(ELSEWHERE)
  const answer = await ask(
    `Switch it ${level ? 'on' : 'off'} for ${name}? [y/N] `,
  )
  if (!/^y(es)?$/i.test(answer.trim())) {
    say('Nothing changed.')
    return false
  }
  if (level) save(dir, level)
  else rmSync(join(dir, FILE), { force: true })
  const after = await status()
  if (after && after.policy !== (level ? 'enforced' : 'recording'))
    throw Error(
      `Saved, but the running ${name} did not take it. Restart the session`,
    )
  say(
    level
      ? `On (${level})${after ? '' : ', from when the session starts'}. Switch it off with: browser-relay policy off --session ${name}`
      : 'Off.',
  )
  if (level && before?.policy === 'recording') say(RESTART(name))
  return true
}

function elsewhere(dir: string, name: string) {
  if (existsSync(join(dir, 'duplex')))
    throw Error(
      `The browser of ${name} is on another host. Switch its policy there`,
    )
}

/** The part of the grant store that keeps the sites a person allowed. */
export type Sites = {
  allowSite: (agent: string, session: string, site: string) => boolean
  disallowSite: (agent: string, session: string, site: string) => boolean
}

/**
 * Lets an agent open, read and type on a site without asking, or takes that
 * back. A person's to do, as the switch is, and it counts at once.
 */
export async function setSite(
  dir: string,
  name: string,
  { agent, address, allow }: { agent: string; address: string; allow: boolean },
  { ask, say }: Pick<Person, 'ask' | 'say'>,
  store: Sites,
) {
  if (!ask)
    throw Error(
      'Only a person can allow a site or take it back. Run this in a terminal on the browser host',
    )
  elsewhere(dir, name)
  if (latchDecides(dir))
    throw Error(
      `latch decides in ${name}, so sites allowed here would not count. Allow ${agent} on the site in latch`,
    )
  const url = URL.parse(address)
  if (!url || !/^https?:$/.test(url.protocol))
    throw Error('Name a site by its address, such as https://shop.example')
  const site = url.origin
  if (!allow) {
    say(
      store.disallowSite(agent, name, site)
        ? `${agent} is no longer allowed on ${site} in ${name}. What you approved there one at a time still stands.`
        : `${agent} was not allowed on ${site} in ${name}.`,
    )
    return true
  }
  say(
    `In ${name}, ${agent} will open, read and type on all of ${site} without asking you, until its grant ends. That counts only while the action policy is on.`,
  )
  if (!/^y(es)?$/i.test((await ask(`Allow it? [y/N] `)).trim())) {
    say('Nothing changed.')
    return false
  }
  say(
    store.allowSite(agent, name, site)
      ? `Allowed. Take it back with: browser-relay policy disallow ${site} --agent ${agent} --session ${name}`
      : 'It was allowed already.',
  )
  return true
}

// While this file is in the account directory, page requests are not watched.
export const PAGE_REQUESTS_OFF = 'page-requests-off'

type Day = {
  agents: Record<
    string,
    {
      kinds: Record<string, Record<string, number>>
      sites: number
      sockets?: Record<string, number>
    }
  >
  dropped: number
  cut: number
  visible?: boolean
}
type Seen = { since_ms: number; days: Record<string, Day> }

const DAY = 24 * 60 * 60 * 1000
const VERDICTS = [
  'allow',
  'ask',
  'covered',
  'human_step',
  'deny',
  'with_action',
  'cannot_tell',
]
// How a page's own requests are marked, before their class.
const PAGE = /^(caused|page|handoff|ended) /
const date = (ms: number) => new Date(ms).toISOString().slice(0, 10)
const some = (n: number, one: string, many = one + 's') =>
  `${n} ${n === 1 ? one : many}`

/** The report on every session in `base`, as lines to print. */
export function policyReport(
  base: string,
  sites: (session: string) => { agent: string; site: string }[] = () => [],
): string[] {
  const names = existsSync(base)
    ? readdirSync(base, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort()
    : []
  const held = names.flatMap((name) => {
    const latch = latchDecides(join(base, name))
    const level = enforced(join(base, name))
    return [
      ...(latch ? [`Session ${name}: ${latch.text}.`] : []),
      ...(level === 'damaged' ? [`Session ${name}: ${DAMAGED}.`] : []),
      ...(level && level !== 'damaged'
        ? [`Session ${name}: ${enforcing(level, { dir: join(base, name) })}`]
        : []),
    ]
  })
  const out = [
    ...held,
    (held.length ? 'Other sessions: ' : '') + RECORDING,
    'Counts are of actions agents sent to a page, and requests the page made by itself, judged as at the default level with nothing granted yet.',
    'ask: a person would be asked. covered: approving the earlier questions would have covered it. human_step: a person would have to do it.',
    "with_action: the page asked it of the action's own site within 10 seconds and before the next action, so the action's decision covers it. It needs none of its own.",
    "Page requests go by who drove last. Once an agent's lease or grant ends they would be refused. cannot_tell: no record says who drove last, so they may be an agent's from before.",
    'Not counted: any after a person drove or before anyone has, which would be let through, and requests from other tabs, from workers, or from a new tab or frame before Relay is on it.',
  ]
  for (const name of names) {
    if (!existsSync(join(base, name, 'sites.json'))) continue
    // Where latch decides, they do not count (src/host.rs).
    if (latchDecides(join(base, name))) continue
    let known: { agent: string; site: string }[]
    try {
      known = sites(name)
    } catch {
      out.push(
        `Session ${name}: ${join(base, name, 'sites.json')} cannot be read, so while the policy is on agents are allowed nothing there. Move it away and allow the sites again.`,
      )
      continue
    }
    const allowed = Map.groupBy(known, (s) => s.agent)
    for (const [agent, on] of [...allowed].sort())
      out.push(
        `In ${name}, you allowed ${agent} on: ${on.map((s) => s.site).join(', ')}.`,
      )
  }
  const off = statSync(join(base, PAGE_REQUESTS_OFF), {
    throwIfNoEntry: false,
  })
  if (off)
    out.push(
      `Page requests are switched off, since ${date(off.mtimeMs)}. To count them again, remove ${join(base, PAGE_REQUESTS_OFF)}.`,
    )
  let any = false
  for (const name of names) {
    const path = join(base, name, 'policy-seen.json')
    if (!existsSync(path)) continue
    any = true
    let seen: Seen
    try {
      seen = JSON.parse(readFileSync(path, 'utf8'))
      out.push('', ...session(name, seen))
    } catch {
      out.push(
        '',
        `Session ${name}: its record cannot be read, so what would have stopped there is not known. Move ${path} away and restart the session to start a new one.`,
      )
    }
  }
  if (!any) out.push('', 'No session has recorded anything yet.')
  return out
}

function session(name: string, seen: Seen): string[] {
  const days = Object.entries(seen.days).sort(([a], [b]) => +a - +b)
  const oldest = +(days[0]?.[0] ?? 0) * DAY
  const out = [
    `Session ${name}, since ${date(Math.max(seen.since_ms, oldest))}, ${some(days.length, 'day')} with a record:`,
  ]
  const sum = (key: 'dropped' | 'cut') =>
    days.reduce((n, [, day]) => n + day[key], 0)
  if (sum('dropped'))
    out.push(
      `  INCOMPLETE: ${some(sum('dropped'), 'action or page request', 'actions or page requests')} happened but could not be recorded.`,
    )
  if (sum('cut'))
    out.push(
      `  INCOMPLETE: the service stopped without closing the record ${some(sum('cut'), 'time')}. Each may have lost its last 5 seconds or so.`,
    )
  const visible = days.filter(([, day]) => day.visible).length
  if (visible)
    out.push(
      `  The browser window was visible on ${some(visible, 'of these days', 'of these days')}. Relay cannot see a person use it directly, so what they did there is counted as the agent's that drove last.`,
    )
  const sites = new Map<string, number>()
  const classes = new Map<string, Map<string, number[]>>()
  const sockets = new Map<string, number>()
  for (const [, day] of days)
    for (const [agent, counted] of Object.entries(day.agents)) {
      sites.set(agent, (sites.get(agent) ?? 0) + counted.sites)
      for (const [site, n] of Object.entries(counted.sockets ?? {}))
        sockets.set(site, (sockets.get(site) ?? 0) + n)
      const rows = classes.get(agent) ?? new Map<string, number[]>()
      classes.set(agent, rows)
      for (const [kind, verdicts] of Object.entries(counted.kinds)) {
        const row = rows.get(kind) ?? VERDICTS.map(() => 0)
        rows.set(kind, row)
        VERDICTS.forEach((v, i) => (row[i] += verdicts[v] ?? 0))
      }
    }
  if (sockets.size)
    out.push(
      `  New WebSockets enforcing would have stopped: ${[...sockets]
        .sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1))
        .map(([site, n]) => `${n} to ${site}`)
        .join(', ')}.`,
    )
  if (!classes.size) out.push('  No agent has acted.')
  for (const [agent, rows] of [...classes].sort()) {
    out.push(
      `  ${agent}: questions at up to ${some(sites.get(agent)!, 'site')}`,
    )
    // What a page did by itself is kept apart from what the agent did.
    for (const [what, page] of [
      ['action', ''],
      ['page request its actions caused', 'caused '],
      ['other page request', 'page '],
      ['page request while its handoff waited', 'handoff '],
      ['page request after its lease or grant ended', 'ended '],
    ] as const) {
      const own = [...rows].filter(([k]) => (PAGE.exec(k)?.[0] ?? '') === page)
      if (!own.length) continue
      const totals = VERDICTS.map((_, i) =>
        own.reduce((n, [, row]) => n + row[i], 0),
      )
      const shown = (row: number[]) =>
        VERDICTS.flatMap((v, i) => (row[i] ? [`${row[i]} ${v}`] : [])).join(
          ', ',
        )
      const total = (row: number[]) => row.reduce((a, b) => a + b, 0)
      out.push(
        `    ${some(total(totals), what, what.replace(/^((other )?page )?(action|request)/, '$&s'))}: ${shown(totals)}`,
      )
      for (const [kind, row] of own.sort(
        ([a, x], [b, y]) => total(y) - total(x) || (a < b ? -1 : 1),
      ))
        out.push(
          `      ${kind.replace(PAGE, '').replace(' ', ': ').padEnd(28)} ${shown(row)}`,
        )
    }
  }
  return out
}
