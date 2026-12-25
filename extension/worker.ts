// Login sync on a person's own browser (SEAM C2, PLAN R5). It watches the sites
// they chose: a login goes to the browser host, encrypted to it, and signing
// out here signs out there. What it may do and when is in device.ts.
import { address } from './address.js'
import { type Identity, jarAad, sealJar, toB64, utf8 } from './crypto.js'
import * as device from './device.js'
import { JAR_BYTES, names, readLogin } from './login.js'
import { reach, recipes } from './recipes.js'
import type { Request, SiteStatus, Status } from './status.js'
import { type Kept, dropIdentity, identity, keepIdentity, load, save } from './store.js'
import type { SiteRecipe, SyncState } from '../seam/v1/ts/types.js'
import {
  connect,
  type Host,
  type Line,
  pair,
  readState,
  Refused,
  sendFrame,
} from './wire.js'

const CONTACT = 'contact',
  SOON = 'soon'
// How often the host hears from here, so its person's changes arrive.
const MINUTES = 15

let kept: Kept
const ready = load().then((k) => void (kept = k))
let problem = ''

/** Changes the state and saves it. What follows an `await` of this is on disk. */
const change = (f: (d: device.Device) => device.Device) => {
  kept.device = f(kept.device)
  return save(kept)
}
function note(site: string, text?: string) {
  if (text) kept.notes[site] = text
  else delete kept.notes[site]
  return save(kept)
}

// What was last queued or taken of each site, so an unchanged login is not sent
// again: `queued0`, `sent1` or `had`, with how often, and a hash. A hash of a
// login, so in memory only: chrome.storage.session.
const TOLD = 'told'
// How often one login is sent before the host's silence counts as its answer.
const TRIES = 3
// What says the login on the host came from here.
const NEWS = new Set(['import', 'synced'])
const told = async (): Promise<Record<string, string>> =>
  ((await chrome.storage.session.get(TOLD))[TOLD] as any) ?? {}
async function tell(site: string, mark?: string) {
  const all = await told()
  if (mark) all[site] = mark
  else delete all[site]
  await chrome.storage.session.set({ [TOLD]: all })
}

/**
 * Looks at one site here: queues its login if the host has not had this one,
 * or its sign-out. `person` is one who just asked, so a tab may open for it.
 */
async function look(site: string, { person = false, replace = false } = {}) {
  if (replace) kept.replace[site] = true
  const recipe = recipes.get(site)
  const before = kept.device
  // A sign-out counts even while sync is off: the host may still hold a login.
  const { live } = kept
  if (!recipe || !before.paired || !before.contacted) return
  if (!device.exports(before, site) && !live[site]) return
  if (!(await chrome.permissions.contains({ origins: reach(recipe) })))
    return note(site, 'no_permission')
  quiet[site] = Infinity
  const found = await readLogin(recipe, person).finally(() => (quiet[site] = Date.now() + 1000))
  if (!('jar' in found)) {
    if (found.state === 'out') {
      if (kept.live[site]) {
        delete kept.live[site]
        delete kept.replace[site]
        kept.owed[site] = kept.device.logouts + 1
        await change((d) => device.loggedOut(d, site))
        await chrome.storage.session.remove(TOLD)
      }
      return note(site, 'signed_out')
    }
    return found.state === 'unknown' ? undefined : note(site, found.state)
  }
  if (!device.exports(before, site)) return
  const { epoch, version } = before.sites[site]!
  if (version !== recipe.version) return note(site, 'unknown_recipe')
  // Order says nothing, and an expiry that moves by minutes is no new login.
  const canon = (items: object[]) =>
    items.map((i) => JSON.stringify(Object.entries(i).sort())).sort()
  const { jar } = found
  const content = JSON.stringify([
    canon(
      jar.cookies.map((c) =>
        c.expires_at_ms ? { ...c, expires_at_ms: Math.floor(c.expires_at_ms / 86400000) } : c,
      ),
    ),
    canon(jar.local_storage),
    canon(jar.indexed_db),
    canon(jar.opfs),
  ])
  const { sealingKey, logouts } = before
  const mark = toB64(
    new Uint8Array(
      await crypto.subtle.digest(
        'SHA-256',
        utf8([sealingKey, epoch, logouts, recipe.version, content].join('\n')),
      ),
    ),
  )
  // The host answers `import` when it starts one, and says no more if the site
  // then does not take it. So it is sent again, a few times, until the host
  // answers that it has a login.
  const was = (await told())[site]
  const sent = was?.endsWith(' ' + mark) && was.startsWith('sent') ? Number(was[4]) : 0
  const instead = !!kept.replace[site]
  if (
    was === `queued${sent} ${mark}` &&
    kept.device.queue.some((q) => q.kind === 'jar' && q.site === site && q.replace === instead)
  )
    return
  if (!instead && was === 'had ' + mark) return
  if (!instead && sent >= TRIES)
    return kept.notes[site] === 'import' ? note(site, 'not_taken') : undefined
  const plain = utf8(JSON.stringify(jar))
  if (plain.length > JAR_BYTES) return note(site, 'too_large')
  const me = await identity()
  if (!me) return
  const exported_at_ms = Date.now()
  const sealed = await sealJar(
    sealingKey,
    jarAad(me.kid, site, [epoch, recipe.version, logouts, exported_at_ms]),
    plain,
  )
  const item: device.Item = {
    kind: 'jar',
    site,
    epoch,
    logouts,
    recipe_version: recipe.version,
    sealing_key: sealingKey,
    exported_at_ms,
    replace: instead,
    sealed,
  }
  // Nothing is queued if the state moved on while this read and encrypted.
  if (device.exported(kept.device, item) === kept.device) return
  kept.live[site] = true
  if (!NEWS.has(kept.notes[site] ?? '')) delete kept.notes[site]
  await change((d) => device.exported(d, item))
  await tell(site, `queued${sent} ${mark}`)
}

// Those to look at: chosen ones, and any the host may still hold a login of.
const watched = () => [
  ...new Set([
    ...Object.keys(kept.device.sites).filter((s) => device.exports(kept.device, s)),
    ...(kept.device.paired && kept.device.contacted ? Object.keys(kept.live) : []),
  ]),
]

/** What may go now. A sign-out goes even from a browser nobody let in yet. */
const next = () =>
  kept.device.queue.find((q) => q.kind === 'logout') ??
  (kept.device.member ? kept.device.queue[0] : undefined)

const hears = (state: SyncState) => {
  kept.there = state.sites.filter((s) => s.selected).map((s) => s.site)
}

/** Empties the queue. Says whether something has to wait for another time. */
async function flush(line: Line, host: Host, me: Identity) {
  let later = false
  // A delete the host has no time for goes back to the queue: one turn each.
  for (let turns = kept.device.queue.length; turns > 0; turns--) {
    const marks = await told()
    const item = next()
    if (!item || !kept.device.paired) break
    let seq = 0
    // Its number is on disk before it goes, so none is ever used twice.
    await change((d) => {
      const [after, number] = device.send(d, item)
      seq = number
      return after
    })
    const { kind, site, ...rest } = item
    // Until the host has answered, nothing says it has this login.
    if (kind === 'jar') await tell(site)
    let answer
    try {
      answer = await sendFrame(line, host, me, { type: kind, seq, site, ...rest } as any)
    } catch (e) {
      if (!(e instanceof Refused)) throw e
      if (kind === 'jar') await note(site, 'refused')
      continue
    }
    if (!kept.device.paired) break
    const { outcome, state } = answer
    if (kind === 'logout' && kept.owed[site] === item.logouts) delete kept.owed[site]
    if (kind === 'delete' && outcome !== 'busy' && outcome !== 'unavailable') {
      delete kept.deletes[site]
      if (outcome === 'delete') delete kept.live[site]
    }
    hears(state)
    await change((d) => device.answered(d, item, outcome, state))
    if (outcome === 'busy' || outcome === 'unavailable') later = true
    if (kind !== 'jar') continue
    // These change by themselves: the login is exported afresh.
    if (/^(stale_host_key|stale_epoch|replay|expired)$/.test(outcome)) later = true
    else if (outcome !== 'kept' || !NEWS.has(kept.notes[site] ?? '')) await note(site, outcome)
    const mark = marks[site]?.split(' ')
    if (outcome === 'import') {
      delete kept.replace[site]
      if (mark) await tell(site, `sent${Number(mark[0]!.slice(6)) + 1} ${mark[1]}`)
      later = true
    }
    if (outcome === 'kept') {
      if (NEWS.has(kept.notes[site] ?? '')) await note(site, 'synced')
      if (mark) await tell(site, 'had ' + mark[1])
    }
  }
  return later
}

/** Hears what the host decided, and sends it what waits. */
async function contact(): Promise<boolean> {
  const { host } = kept
  const me = await identity()
  if (!host || !me || !kept.device.paired) return false
  const line = await connect(host.address, 'sync')
  try {
    let state
    try {
      state = await readState(line, host, me)
    } catch (e) {
      if (e instanceof Refused && e.tag === 'auth.unknown_key')
        throw Error('The browser host does not know this browser. Pair it again')
      throw e
    }
    hears(state)
    const was = kept.device
    await change((d) => {
      const waiting = new Set(d.queue.map((q) => q.kind + q.site))
      const lost = Object.entries(kept.owed)
        .filter(([site]) => !waiting.has('logout' + site))
        .map(([site, logouts]) => ({ kind: 'logout' as const, site, logouts }))
      // A delete whose answer was lost, if the host is still where it was.
      const undone = Object.entries(kept.deletes)
        .filter(
          ([site, epoch]) =>
            !waiting.has('delete' + site) &&
            state.sites.some((s) => s.site === site && s.epoch === epoch),
        )
        .map(([site, epoch]) => ({ kind: 'delete' as const, site, epoch, logouts: d.logouts }))
      for (const site of Object.keys(kept.deletes))
        if (state.sites.some((s) => s.site === site && s.epoch !== kept.deletes[site])) {
          delete kept.deletes[site]
          delete kept.live[site]
        }
      return device.learn({ ...d, queue: [...lost, ...undone, ...device.lostSelects(d, state), ...d.queue] }, state)
    })
    if (kept.device.removed) {
      await forget()
      return false
    }
    // What was looked at under another key or before the host's word.
    const now = kept.device
    for (const site of watched())
      if (!device.exports(was, site) || was.sealingKey !== now.sealingKey) await look(site)
    return await flush(line, host, me)
  } finally {
    line.close()
  }
}

async function forget() {
  kept.host = undefined
  kept.live = {}
  kept.owed = {}
  kept.deletes = {}
  kept.replace = {}
  kept.there = []
  kept.notes = {}
  await dropIdentity()
  await chrome.storage.session.remove(TOLD)
  await save(kept)
}

// One look or contact at a time. Another asked for meanwhile runs after it.
let running: Promise<void> | undefined,
  again = false
// Until when what a site's cookies do is our own reading of it.
const quiet: Record<string, number> = {}
function run(): Promise<void> {
  if (running) {
    again = true
    return running
  }
  running = (async () => {
    // Chrome ends a worker that calls nothing for 30 seconds, and the host may
    // take longer to answer.
    const awake = setInterval(() => void chrome.runtime.getPlatformInfo(), 20000)
    try {
      await runs()
    } finally {
      clearInterval(awake)
    }
  })().finally(() => {
    running = undefined
  })
  return running
}
async function runs() {
  do {
    again = false
    await ready
    if (!kept.device.paired) break
    let later = true
    try {
      await change((d) => device.dropOld(d, Date.now()))
      // First, as this also works while the host cannot be reached.
      for (const site of watched()) await look(site)
      later = await contact()
      problem = ''
    } catch (e) {
      // Its text is ours or the browser's, and never about a login.
      problem = (e as Error).message
    }
    if (later) await chrome.alarms.create(SOON, { delayInMinutes: 1 })
  } while (again)
}

/** What the page shows. No key, queue content or login. */
async function status(): Promise<Status> {
  const { device: d, host, notes, there } = kept
  const all = [...new Set([...recipes.keys(), ...there])].sort()
  const sites: SiteStatus[] = []
  for (const site of all) {
    const recipe = recipes.get(site)
    sites.push({
      site,
      known: !!recipe,
      origins: recipe ? reach(recipe) : [],
      selected: !!d.sites[site]?.selected,
      there: there.includes(site),
      waits: d.queue.some((q) => q.site === site),
      note: notes[site],
    })
  }
  return {
    paired: d.paired,
    removed: d.removed,
    contacted: d.contacted,
    member: d.member,
    on: d.on,
    locked: d.locked,
    address: host?.address.replace(/^ws/, 'http'),
    problem,
    sites,
  }
}

async function answer(m: Request): Promise<Status> {
  await ready
  if (m.op === 'pair') {
    const code = m.code.replace(/\s/g, '')
    if (!/^\d{6}$/.test(code)) throw Error('The code has 6 digits')
    const { host, me } = await pair(
      address(m.address),
      code,
      chrome.runtime.getManifest().version,
    )
    await running
    // A sign-out this same host never heard of is still owed to it.
    const owed = kept.host?.key === host.key ? kept.owed : {}
    kept.device = device.fresh(kept.device.logouts)
    await forget()
    await keepIdentity(me)
    Object.assign(kept, { host, owed })
    problem = ''
    await change(device.pair)
    await run()
  } else if (m.op === 'unpair') {
    // The host keeps what it has until its person removes this browser there.
    await change((d) => device.fresh(d.logouts))
    await forget()
  } else if (m.op === 'sync') await run()
  else if (m.op === 'select') {
    // It starts afresh: what was said about it before no longer holds.
    if (!kept.device.sites[m.site]?.selected) delete kept.notes[m.site]
    delete kept.replace[m.site]
    delete kept.deletes[m.site]
    await change((d) =>
      device.select(
        { ...d, queue: d.queue.filter((q) => q.kind !== 'delete' || q.site !== m.site) },
        m.site,
      ),
    )
    await running
    await tell(m.site)
    await look(m.site, { person: true })
    await run()
  } else if (m.op === 'remove') {
    // One this browser no longer counts as chosen is chosen first: a delete
    // is only ever of a chosen site.
    const epoch = kept.device.sites[m.site]?.epoch
    if (epoch !== undefined && kept.device.on) kept.deletes[m.site] = epoch
    delete kept.replace[m.site]
    await change((d) => device.remove(device.select(d, m.site), m.site))
    await note(m.site)
    await run()
  } else if (m.op === 'export' || m.op === 'replace') {
    await running
    await look(m.site, { person: true, replace: m.op === 'replace' })
    await run()
  }
  return status()
}

chrome.runtime.onMessage.addListener((m: Request, sender, reply) => {
  if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL('')))
    return
  answer(m).then(
    (ok) => reply({ ok }),
    (e) => reply({ error: (e as Error).message }),
  )
  return true
})
chrome.action.onClicked.addListener(() => void chrome.runtime.openOptionsPage())
chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === 'install') void chrome.runtime.openOptionsPage()
})
chrome.alarms.get(CONTACT).then((a) => {
  if (!a) void chrome.alarms.create(CONTACT, { periodInMinutes: MINUTES })
})
chrome.alarms.onAlarm.addListener(() => void run())
chrome.runtime.onStartup.addListener(() => void run())

// A cookie or page of a chosen site's changed: it may have signed in or out.
let settling: ReturnType<typeof setTimeout> | undefined,
  hurried = 0
async function changed(is: (recipe: SiteRecipe) => boolean, by: 'cookie' | 'gone' | 'page') {
  await ready
  const sites = watched().filter((s) => recipes.has(s) && is(recipes.get(s)!))
  if (!sites.length) return
  // Asking a site whether it is signed in may renew its cookies. That is not
  // news, or this would never stop. One deleted meanwhile may be: looked at
  // soon once a minute, else by the alarm. A page that loads always is.
  if (by !== 'page' && sites.every((s) => Date.now() < (quiet[s] ?? 0))) {
    if (by === 'cookie') return
    if (Date.now() - hurried < 60000)
      return void chrome.alarms.create(SOON, { delayInMinutes: 1 })
    hurried = Date.now()
  }
  // A sign-in sets several. The worker lives for longer than this.
  clearTimeout(settling)
  settling = setTimeout(() => void run(), 1500)
}
chrome.cookies.onChanged.addListener(
  ({ cookie, removed, cause }) =>
    void changed((r) => names(r, cookie), removed && cause !== 'overwrite' ? 'gone' : 'cookie'),
)
chrome.tabs.onUpdated.addListener((_, { status }, tab) => {
  if (status !== 'complete' || !tab.url) return
  const { origin } = new URL(tab.url)
  void changed(
    (r) =>
      r.origins.includes(origin) &&
      r.local_storage.length + r.indexed_db.length + r.opfs.length > 0,
    'page',
  )
})
