// The person's side of login sync: `browser-relay sync`. The core
// (src/sync.rs) keeps the logins and the state, and does what is asked here;
// this only asks, on the browser's own host.
import { spawn, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { checkListens } from './devices.js'
import type { Person } from './policy.js'
import { executable } from './relay.js'

// src/sync.rs reads it: login sync is off for every session, and `locked` if
// nothing but deleting the file by hand turns it on again.
const EVERY = 'sync-off.json'

const NO_ANSWER = 'Browser Relay could not reach login sync in this session'

export interface Report {
  sync: 'on' | 'off' | 'locked'
  able?: boolean
  stopped?: true
  // Whether latch lets devices in. A core from before it does not say.
  latch?: boolean
  // `key` is the full key ID, which a core from before it does not say.
  devices: { id: string; key?: string; label: string; paired: number; member: boolean }[]
  removed?: { id: string; key: string; label: string; removed: number }[]
  sites: {
    site: string
    selected: boolean
    stored: boolean
    from?: string | null
    moving?: boolean
    deleting: boolean
    note?: string | null
  }[]
  problem?: string | null
}

/** Asks the core, and hears each line of its answer. The last one is returned. */
async function core(
  dir: string,
  request: object,
  hear: (line: any) => void = () => {},
): Promise<any> {
  const child = spawn(executable('browser-relay-core'), ['--sync', dir], {
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let why = '',
    last: any
  child.stderr.on('data', (d) => (why += d))
  child.stdin.on('error', () => {})
  // Its end is how a person who stops waiting is heard.
  child.stdin.write(JSON.stringify(request) + '\n')
  const ended = new Promise<number | null>((resolve, reject) => {
    child.on('error', reject)
    child.on('close', resolve)
  })
  for await (const line of createInterface({ input: child.stdout })) {
    if (last) hear(last)
    last = JSON.parse(line)
    if (last.code) {
      hear(last)
      last = undefined
    }
  }
  const code = await ended
  if (last?.error) throw Error(last.error)
  if (code !== 0 || !last)
    throw Error(
      why.replace(/^Error: /, '').trim().split('\n')[0] ||
        NO_ANSWER,
    )
  return last
}

const used = (dir: string) =>
  existsSync(join(dir, 'sync.json')) || existsSync(join(dirname(dir), EVERY))

/** What this session syncs, or nothing if it never did. */
export function syncReport(dir: string): Report | undefined {
  if (!used(dir)) return
  const r = spawnSync(executable('browser-relay-core'), ['--sync', dir], {
    input: JSON.stringify({ op: 'status' }) + '\n',
    encoding: 'utf8',
    timeout: 10000,
  })
  let said
  try {
    said = JSON.parse(r.stdout)
  } catch {
    throw Error(r.stderr?.replace(/^Error: /, '').trim().split('\n')[0] || NO_ANSWER)
  }
  if (said.error) throw Error(said.error)
  return said
}

const SWITCH = {
  on: 'login sync is on',
  off: 'login sync is off',
  locked: 'login sync is locked off',
}

export function syncLines(r: Report): string[] {
  const date = (ms: number) => new Date(ms).toISOString()
  return [
    SWITCH[r.sync],
    ...(r.able === false ? ['This session’s browser cannot take synced logins'] : []),
    ...(r.problem ? ['Stored logins cannot be opened: ' + r.problem] : []),
    ...r.devices.map(
      (d) =>
        `${d.id}  ${d.label}  paired ${date(d.paired)}  ${d.member ? 'allowed' : r.latch === false ? 'has to pair again' : 'waiting for latch to let it in'}${d.key ? '  key ID ' + d.key : ''}`,
    ),
    ...(r.removed ?? []).map(
      (d) => `${d.id}  ${d.label}  removed ${date(d.removed)}  key ID ${d.key}`,
    ),
    ...r.sites
      .filter((s) => s.selected || s.stored || s.deleting || s.note)
      .map(
        (s) =>
          `${s.site}  ` +
          (s.deleting
            ? 'being deleted from the browser'
            : s.moving
              ? 'being moved in'
              : s.stored
                ? `login stored${s.from ? ' from ' + s.from : ''}`
                : 'no login yet') +
          (s.note ? `. The last one was not kept: ${s.note}` : ''),
      ),
  ]
}

/** Removes the browsers `id` names, with every login they synced here. */
export async function removeSynced(
  dir: string,
  id: string,
  say: (line: string) => void,
): Promise<number> {
  if (!used(dir)) return 0
  const { removed, pending } = await core(dir, { op: 'remove', id })
  for (const d of removed)
    say(
      `Removed ${d.label} (${d.id}) from login sync, and deleted the logins it sent.`,
    )
  if (removed.length && pending)
    say(
      'They are still in the browser. It deletes them when this session next runs with it, before any agent can act.',
    )
  return removed.length
}

export async function sync(
  dir: string,
  name: string,
  what: string | undefined,
  {
    site,
    all,
    label,
    replaces,
    origin,
  }: {
    site?: string
    all?: boolean
    label?: string
    replaces?: string
    origin?: string
  },
  { ask, say }: Pick<Person, 'ask' | 'say'>,
) {
  if (existsSync(join(dir, 'duplex')))
    throw Error(`The browser of ${name} is on another host. Run this there`)
  if (!what) {
    const r = syncReport(dir)
    return r
      ? syncLines(r).forEach(say)
      : say(`${name}: no device syncs logins here. Pair one with browser-relay sync pair`)
  }
  if (!ask)
    throw Error(
      'Only a person can change login sync. Run this in a terminal on the browser host',
    )
  const yes = async (q: string) => /^y(es)?$/i.test((await ask(q + ' [y/N] ')).trim())
  const base = dirname(dir)
  const every = (locked: boolean) => {
    const tmp = join(base, `.${EVERY}.${process.pid}`)
    writeFileSync(tmp, JSON.stringify({ locked }) + '\n', { mode: 0o600 })
    renameSync(tmp, join(base, EVERY))
  }
  if (what === 'lock') {
    if (!(await yes('Lock login sync off for every session on this host? No command turns it on again.')))
      return say('Nothing changed.')
    mkdirSync(base, { recursive: true, mode: 0o700 })
    every(true)
    return say(
      `Locked. To undo it, a person deletes ${join(base, EVERY)} by hand.`,
    )
  }
  if ((what === 'on' || what === 'off') && all) {
    const file = join(base, EVERY)
    if (what === 'off') {
      if (!locked(file)) every(false)
      return say(
        'Login sync is off for every session on this host. What is stored stays: delete it for one session with browser-relay sync off',
      )
    }
    if (locked(file)) throw Error('Login sync is locked off on this host')
    rmSync(file, { force: true })
    return say('Each session follows its own switch again.')
  }
  if (!existsSync(dir)) throw Error(`No session ${name} on this host`)
  if (what === 'on') {
    await core(dir, { op: 'switch', on: true })
    return say(`${name}: ${SWITCH.on}.`)
  }
  if (what === 'off') {
    const { stored } = await core(dir, { op: 'switch', on: false })
    say(
      `${name}: ${SWITCH.off}. Every login sent here is refused, and none is loaded.`,
    )
    if (
      stored &&
      (await yes(
        `Also delete the ${stored} stored login${stored === 1 ? '' : 's'}? The browser stays signed in where it is.`,
      ))
    ) {
      await core(dir, { op: 'forget' })
      say('Deleted.')
    }
    return
  }
  if (what === 'delete') {
    if (!(await yes(`Delete ${site} from login sync, and sign the browser out where a synced login signed it in?`)))
      return say('Nothing changed.')
    const { pending } = await core(dir, { op: 'delete', site })
    return say(
      pending
        ? `Deleted. The browser signs out of ${site} when this session next runs with its own browser.`
        : `Deleted. A device has to choose ${site} again before it syncs.`,
    )
  }
  if (what === 'new-key') {
    await core(dir, { op: 'new-key' })
    return say('Devices encrypt to a new key now. The old one is gone.')
  }
  if (what !== 'pair') throw Error('Unknown command')
  const address = origin ?? servedAt(dir)
  await checkListens(dir, address)
  const done = await core(
    dir,
    { op: 'pair', label: label ?? 'Browser', ...(replaces && { after: replaces }) },
    ({ code, until }) =>
      say(
        `In the Browser Relay extension, enter\n  Address: ${address}\n  Code:    ${code}\nIt works once, until ${new Date(until).toLocaleTimeString()}. Anyone who has both can send logins to this browser, so show them to nobody.`,
      ),
  )
  say(
    `Paired ${label ?? 'Browser'} (${done.paired}).` +
      (done.member
        ? ' Choose the sites to sync in the extension.'
        : ' It can sync once you let it in, in latch.'),
  )
}

function locked(file: string) {
  if (!existsSync(file)) return false
  try {
    return JSON.parse(readFileSync(file, 'utf8')).locked !== false
  } catch {
    return true
  }
}

function servedAt(dir: string): string {
  try {
    const { origin } = JSON.parse(readFileSync(join(dir, 'view.json'), 'utf8'))
    if (origin) return origin
  } catch {}
  throw Error(
    'A device reaches this browser at the address of its viewer, and this session has none. Set up Tailscale and run browser-relay up, or serve it yourself and pass --pair-origin',
  )
}
