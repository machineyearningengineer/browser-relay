// The report on what the browser action policy would have stopped. The core
// counts it (src/record.rs); nothing is blocked while the policy is recording.
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

export const RECORDING =
  'browser action policy: recording only, nothing is blocked'

type Day = {
  agents: Record<
    string,
    { kinds: Record<string, Record<string, number>>; sites: number }
  >
  dropped: number
  cut: number
}
type Seen = { since_ms: number; days: Record<string, Day> }

const DAY = 24 * 60 * 60 * 1000
const VERDICTS = ['allow', 'ask', 'covered', 'human_step', 'deny']
const date = (ms: number) => new Date(ms).toISOString().slice(0, 10)
const some = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`

/** The report on every session in `base`, as lines to print. */
export function policyReport(base: string): string[] {
  const out = [
    RECORDING,
    'Counts are of actions agents sent to a page, judged as at the default level with nothing granted yet.',
    'ask: a person would be asked. covered: one approval of an earlier question would have covered it. human_step: a person would have to do it.',
    'Not counted yet: requests a page makes by itself.',
  ]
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
      `  INCOMPLETE: ${some(sum('dropped'), 'action')} happened but could not be recorded.`,
    )
  if (sum('cut'))
    out.push(
      `  INCOMPLETE: the service stopped without closing the record ${some(sum('cut'), 'time')}. Each may have lost its last 5 seconds or so.`,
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
    const totals = VERDICTS.map((_, i) =>
      [...rows.values()].reduce((n, row) => n + row[i], 0),
    )
    const all = totals.reduce((a, b) => a + b, 0)
    out.push(
      `  ${agent}: ${some(all, 'action')}, ${VERDICTS.map((v, i) => `${totals[i]} ${v}`).join(', ')}; questions at up to ${some(sites.get(agent)!, 'site')}`,
    )
    const total = (row: number[]) => row.reduce((a, b) => a + b, 0)
    for (const [kind, row] of [...rows].sort(
      ([a, x], [b, y]) => total(y) - total(x) || (a < b ? -1 : 1),
    ))
      out.push(
        `    ${kind.replace(' ', ': ').padEnd(28)} ${VERDICTS.flatMap((v, i) => (row[i] ? [`${row[i]} ${v}`] : [])).join(', ')}`,
      )
  }
  return out
}
