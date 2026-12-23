// The report on what the browser action policy would have stopped. The core
// counts it (src/record.rs); nothing is blocked while the policy is recording.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

export const RECORDING =
  'browser action policy: recording only, nothing is blocked'

// While this file is in the account directory, page requests are not watched.
export const PAGE_REQUESTS_OFF = 'page-requests-off'

type Day = {
  agents: Record<
    string,
    { kinds: Record<string, Record<string, number>>; sites: number }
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
export function policyReport(base: string): string[] {
  const out = [
    RECORDING,
    'Counts are of actions agents sent to a page, and requests the page made by itself, judged as at the default level with nothing granted yet.',
    'ask: a person would be asked. covered: approving the earlier questions would have covered it. human_step: a person would have to do it.',
    "with_action: the page asked it of the action's own site within 10 seconds and before the next action, so the action's decision covers it. It needs none of its own.",
    "Page requests go by who drove last. Once an agent's lease or grant ends they would be refused. cannot_tell: no record says who drove last, so they may be an agent's from before.",
    'Not counted: any after a person drove or before anyone has, which would be let through, and requests from other tabs, from workers, or from a new tab or frame before Relay is on it.',
  ]
  const off = statSync(join(base, PAGE_REQUESTS_OFF), {
    throwIfNoEntry: false,
  })
  if (off)
    out.push(
      `Page requests are switched off, since ${date(off.mtimeMs)}. To count them again, remove ${join(base, PAGE_REQUESTS_OFF)}.`,
    )
  const names = existsSync(base)
    ? readdirSync(base, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort()
    : []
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
  for (const [, day] of days)
    for (const [agent, counted] of Object.entries(day.agents)) {
      sites.set(agent, (sites.get(agent) ?? 0) + counted.sites)
      const rows = classes.get(agent) ?? new Map<string, number[]>()
      classes.set(agent, rows)
      for (const [kind, verdicts] of Object.entries(counted.kinds)) {
        const row = rows.get(kind) ?? VERDICTS.map(() => 0)
        rows.set(kind, row)
        VERDICTS.forEach((v, i) => (row[i] += verdicts[v] ?? 0))
      }
    }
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
