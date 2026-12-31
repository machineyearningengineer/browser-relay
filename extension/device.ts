// What this browser knows about login sync, and every way that changes (latch
// docs/SEAM.md C2, P5's extension rules). Only state: no clock, network,
// storage or Chrome here, so spec/p5's traces replay against it. A login is in
// here only once it is encrypted to the host.
import type {
  SealedJar,
  SyncOutcome,
  SyncState,
} from '../seam/v1/ts/types.js'

/** A frame that waits to be sent. It gets its number when it goes. */
export type Item =
  | {
      kind: 'jar'
      site: string
      epoch: number
      logouts: number
      recipe_version: number
      sealing_key: string
      exported_at_ms: number
      replace: boolean
      sealed: SealedJar
    }
  | { kind: 'logout'; site: string; logouts: number }
  | { kind: 'select' | 'delete'; site: string; epoch: number; logouts: number }

export interface SiteState {
  epoch: number
  // The person chose it here, and the host has not said otherwise.
  selected: boolean
  // The number of the last select sent, 0 for none.
  asked: number
  // The recipe version the host has, 0 if it has none.
  version: number
}

export interface Device {
  paired: boolean
  // The host said a person removed this browser.
  removed: boolean
  // It has read the host's state, so it knows the switch, key and epochs.
  contacted: boolean
  member: boolean
  on: boolean
  locked: boolean
  sealingKey: string
  stateSeq: number
  seq: number
  // How often its person signed out of a synced site. Outlives a pairing: the
  // host must be able to tell a login from before the last one.
  logouts: number
  sites: Record<string, SiteState>
  queue: Item[]
}

/** An encrypted login waits for its host for at most a day (SEAM C2). */
export const QUEUE_MS = 24 * 60 * 60 * 1000

export const fresh = (logouts = 0): Device => ({
  paired: false,
  removed: false,
  contacted: false,
  member: false,
  on: false,
  locked: false,
  sealingKey: '',
  stateSeq: 0,
  seq: 0,
  logouts,
  sites: {},
  queue: [],
})

export const pair = (d: Device): Device => ({ ...fresh(d.logouts), paired: true })

const site = (d: Device, name: string): SiteState =>
  d.sites[name] ?? { epoch: 0, selected: false, asked: 0, version: 0 }
const set = (d: Device, name: string, change: Partial<SiteState>): Device => ({
  ...d,
  sites: { ...d.sites, [name]: { ...site(d, name), ...change } },
})

/** The queue with this too, once: the same choice twice says nothing new. */
const add = (queue: Item[], item: Exclude<Item, { kind: 'jar' }>): Item[] =>
  queue.some((q) => q.kind === item.kind && q.site === item.site && q.logouts === item.logouts && (q.kind === 'logout' || item.kind === 'logout' || q.epoch === item.epoch))
    ? queue
    : [...queue, item]

/** Whether a login for this site may be exported now. */
export const exports = (d: Device, name: string) =>
  d.paired && d.contacted && d.on && site(d, name).selected

/** Queues an encrypted login. The newest replaces one still waiting. */
export function exported(d: Device, item: Extract<Item, { kind: 'jar' }>): Device {
  const s = site(d, item.site)
  if (
    !exports(d, item.site) ||
    item.epoch !== s.epoch ||
    item.logouts !== d.logouts ||
    item.sealing_key !== d.sealingKey
  )
    return d
  return {
    ...d,
    queue: [
      ...d.queue.filter((q) => q.kind !== 'jar' || q.site !== item.site),
      item,
    ],
  }
}

/**
 * The person signed out of a site here. Every login that waits was exported
 * before that, so none is sent: the host would refuse those of other sites,
 * which are exported again.
 */
export function loggedOut(d: Device, name: string): Device {
  const logouts = d.logouts + 1
  return {
    ...d,
    logouts,
    queue:
      d.paired && d.contacted
        ? add(d.queue.filter((q) => q.kind !== 'jar'), { kind: 'logout', site: name, logouts })
        : d.queue,
  }
}

export function select(d: Device, name: string): Device {
  const s = site(d, name)
  if (!d.paired || !d.contacted || !d.on || s.selected) return d
  return {
    ...set(d, name, { selected: true }),
    queue: add(d.queue, { kind: 'select', site: name, epoch: s.epoch, logouts: d.logouts }),
  }
}

/** Takes a site out of sync, here and on the host. */
export function remove(d: Device, name: string): Device {
  const s = site(d, name)
  if (!d.paired || !d.contacted || !d.on || !s.selected) return d
  return {
    ...set(d, name, { selected: false }),
    queue: add(
      d.queue.filter((q) => q.kind !== 'jar' || q.site !== name),
      { kind: 'delete', site: name, epoch: s.epoch, logouts: d.logouts },
    ),
  }
}

/** Drops each login that waited longer than a day. */
export const dropOld = (d: Device, now: number): Device => ({
  ...d,
  queue: d.queue.filter(
    (q) => q.kind !== 'jar' || now - q.exported_at_ms <= QUEUE_MS,
  ),
})

/** Takes a frame off the queue, with its number. It is never sent again. */
export function send(d: Device, item: Item): [Device, number] {
  const seq = d.seq + 1
  const next = { ...d, seq, queue: d.queue.filter((q) => q !== item) }
  return [item.kind === 'select' ? set(next, item.site, { asked: seq }) : next, seq]
}

/**
 * The choices the host never got, to be sent again: it counts fewer frames
 * than the select had. Only for a state read while none is on its way.
 */
export const lostSelects = (d: Device, state: SyncState): Item[] =>
  Object.entries(d.sites)
    .filter(
      ([name, s]) =>
        s.selected &&
        s.asked > state.last_seq &&
        !d.queue.some((q) => q.kind === 'select' && q.site === name),
    )
    .map(([site, { epoch }]) => ({ kind: 'select', site, epoch, logouts: d.logouts }))

/**
 * Applies the host's signed state, from a state read or with any answer. One
 * older than the last is ignored. A removed browser forgets what it queued.
 * One that waits to be let in is told of no site, so it keeps what it knew.
 */
export function learn(d: Device, state: SyncState): Device {
  if (!d.paired || (d.contacted && state.state_seq < d.stateSeq)) return d
  if (state.membership === 'removed')
    return { ...fresh(d.logouts), removed: true, stateSeq: state.state_seq }
  const on = state.sync === 'on',
    member = state.membership === 'member'
  const told = new Map(state.sites.map((s) => [s.site as string, s]))
  const deleted = new Set<string>()
  const sites: Record<string, SiteState> = {}
  for (const name of new Set([...Object.keys(d.sites), ...told.keys()])) {
    const was = site(d, name),
      now = told.get(name)
    const epoch = now?.epoch ?? was.epoch
    // The site was taken out of sync since: whoever wants it chooses it again.
    const gone = d.contacted && epoch !== was.epoch
    if (gone) deleted.add(name)
    // Its select is on its way. Otherwise the host's word counts: a select
    // that did not take shows the site as not chosen.
    const asking =
      was.asked > state.last_seq ||
      d.queue.some((q) => q.kind === 'select' && q.site === name)
    sites[name] = {
      epoch,
      version: now?.recipe_version ?? (member ? 0 : was.version),
      asked: was.asked,
      selected: was.selected && !gone && on && ((now ? now.selected : !member) || asking),
    }
  }
  return {
    ...d,
    contacted: true,
    member,
    on,
    locked: state.locked,
    sealingKey: state.sealing_key,
    stateSeq: state.state_seq,
    sites,
    queue: d.queue.filter((q) => {
      if (q.kind === 'logout') return true
      if (deleted.has(q.site)) return false
      if (q.kind === 'delete') return true
      if (!on) return false
      if (q.kind !== 'jar') return true
      return q.sealing_key === state.sealing_key && q.epoch === sites[q.site]!.epoch
    }),
  }
}

/**
 * Applies the host's answer to a frame. A refused login or choice is not sent
 * again: the caller exports afresh, or the person chooses again. A delete
 * refused for a reason that passes waits for its next turn.
 */
export function answered(
  d: Device,
  item: Item,
  outcome: SyncOutcome,
  state: SyncState,
): Device {
  const again =
    item.kind === 'delete' &&
    (outcome === 'busy' || outcome === 'unavailable') &&
    d.paired &&
    site(d, item.site).epoch === item.epoch
  return learn(again ? { ...d, queue: add(d.queue, item) } : d, state)
}
