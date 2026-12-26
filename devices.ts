// Paired viewer devices for one session, in <session dir>/devices.json (mode 0600).
// Only SHA-256 hashes of invites and device tokens are stored, so the file alone lets no
// one in. Every change takes a lock and replaces the file atomically, so the viewer and the
// CLI (pair, devices, revoke) can change it at the same time.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  linkSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, join } from 'node:path'
import type { Approval } from './grants.js'
import { viewerDown, viewerListens } from './layout.js'

export type Device = { id: string; label: string; paired: number }
type Store = {
  devices: Array<Device & { hash: string }>
  invites: Array<{ hash: string; expires: number }>
  // Devices gone whose standing approvals still count (src/devices.rs). An
  // approval from an ID in neither list does not.
  removed?: Array<{ id: string; label: string; removed: number }>
}
// The longest an approval stands (src/provider.rs), and a day.
const STANDS = 91 * 24 * 60 * 60_000

const hash = (secret: string) =>
  createHash('sha256').update(secret).digest('hex')
const same = (a: string, b: string) =>
  timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'))
const secret = () => randomBytes(32).toString('hex')
const SECRET = /^[0-9a-f]{64}$/

// An invite made with the viewer's Pair button lasts a minute; one from the CLI lasts long
// enough to walk to the phone.
export const VIEWER_INVITE = 60_000
export const CLI_INVITE = 15 * 60_000

// Whether a process still runs. EPERM means it runs as someone else.
function alive(pid: number) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export function deviceStore(
  dir: string,
  now = () => Date.now(),
  patience = 5000,
) {
  const file = join(dir, 'devices.json')
  const read = (): Store => {
    let text: string
    try {
      text = readFileSync(file, 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT')
        return { devices: [], invites: [] }
      throw e
    }
    const store = JSON.parse(text) as Store
    if (
      !Array.isArray(store.devices) ||
      !Array.isArray(store.invites) ||
      !Array.isArray(store.removed ?? [])
    )
      throw Error(`${file} is damaged. Remove it, then pair your devices again`)
    return store
  }
  // A lock file made with O_EXCL holds the pid of its owner and a nonce. A lock is taken
  // over only when its owner has died, never because it is slow, and the owner checks
  // that it still holds the lock just before it replaces the store.
  function change<T>(edit: (store: Store) => T): T {
    const lock = file + '.lock'
    const mine = process.pid + ' ' + randomBytes(8).toString('hex')
    const until = Date.now() + patience
    for (;;) {
      try {
        writeFileSync(lock, mine, { flag: 'wx', mode: 0o600 })
        break
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      }
      let holder = ''
      let age = 0
      try {
        holder = readFileSync(lock, 'utf8')
        age = Date.now() - statSync(lock).mtimeMs
      } catch {
        continue
      }
      // An empty lock is one being written, unless its writer died long ago.
      if (holder ? !alive(Number(holder.split(' ')[0])) : age > 10_000) {
        const stale = lock + '.' + mine.split(' ')[1]
        try {
          renameSync(lock, stale)
          // Another process may have taken it over first: put a live lock back.
          if (readFileSync(stale, 'utf8') !== holder)
            try {
              linkSync(stale, lock)
            } catch {}
          unlinkSync(stale)
        } catch {}
        continue
      }
      if (Date.now() > until)
        throw Error(
          `${lock} is held by process ${holder.split(' ')[0]}. Try again`,
        )
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
    }
    const held = () => {
      try {
        return readFileSync(lock, 'utf8') === mine
      } catch {
        return false
      }
    }
    try {
      const store = read()
      store.invites = store.invites.filter((i) => i.expires > now())
      const result = edit(store)
      const tmp = `${file}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify(store, null, 1) + '\n', {
        mode: 0o600,
      })
      if (!held()) {
        unlinkSync(tmp)
        throw Error(`${lock} was taken over; nothing changed. Try again`)
      }
      renameSync(tmp, file)
      return result
    } finally {
      if (held()) unlinkSync(lock)
    }
  }
  return {
    // A new single-use invite. Returns the secret; only its hash is kept.
    invite(ttl: number) {
      const value = secret()
      change((s) => s.invites.push({ hash: hash(value), expires: now() + ttl }))
      return value
    },
    // Drops every invite not used yet. Paired devices stay.
    dropInvites() {
      if (read().invites.length) change((s) => (s.invites = []))
    },
    // Spends a live invite on a new device. Returns its id and token, or undefined.
    redeem(value: string, label = 'Device') {
      if (!SECRET.test(value)) return
      const h = hash(value)
      return change((s) => {
        const at = s.invites.findIndex((i) => same(i.hash, h))
        if (at < 0) return
        s.invites.splice(at, 1)
        const token = secret()
        const id = randomBytes(4).toString('hex')
        s.devices.push({
          id,
          label: label.slice(0, 64),
          paired: now(),
          hash: hash(token),
        })
        return { id, token }
      })
    },
    // The id of the device this token belongs to, or undefined once it is revoked.
    check(token: string) {
      if (!SECRET.test(token)) return
      const h = hash(token)
      return read().devices.find((d) => same(d.hash, h))?.id
    },
    has(id: string) {
      return read().devices.some((d) => d.id === id)
    },
    list(): Device[] {
      return read().devices.map(({ id, label, paired }) => ({
        id,
        label,
        paired,
      }))
    },
    // Whether this device was removed and what it approved still stands.
    gone(id: string) {
      return (read().removed ?? []).some((d) => d.id === id)
    },
    // Revokes one device, or every device and invite when id is undefined. What
    // it approved for later stands, unless its approvals end with it. They can
    // also be ended once it is gone.
    revoke(id?: string, approvals = false) {
      return change((s) => {
        const before = s.devices.length
        const one = (d: { id: string }) => id === undefined || d.id === id
        const gone = s.devices.filter(one)
        s.removed = (s.removed ?? []).filter(
          (d) => now() - d.removed < STANDS && !(approvals && one(d)),
        )
        if (!approvals)
          for (const { id, label } of gone)
            s.removed.push({ id, label, removed: now() })
        if (id === undefined) {
          s.devices = []
          s.invites = []
        } else s.devices = s.devices.filter((d) => d.id !== id)
        return before - s.devices.length
      })
    },
  }
}

// Removes a device, or every device for `all`, and says what a person approved
// on it that still stands, or with `approvals` ends that too. A device removed
// before can be named again for either.
export function removeDevice(
  store: ReturnType<typeof deviceStore>,
  id: string,
  approvals: boolean,
  {
    session,
    standing,
    latch,
    browsers = 0,
    say,
  }: {
    session: string
    standing: () => Approval[]
    // Whether latch decides in this session.
    latch: boolean
    // How many browsers that sync logins here it just removed (sync.ts).
    browsers?: number
    say: (l: string) => void
  },
) {
  const all = id === 'all'
  const known = all || store.gone(id)
  // Read before they end, and never in the way of removing the device.
  const read = () => {
    try {
      return standing()
    } catch (e) {
      say('Could not read the approvals: ' + (e as Error).message)
    }
  }
  const before = approvals ? read() : undefined
  const n = store.revoke(all ? undefined : id, approvals)
  // It syncs logins and views nothing, so no approval was given on it.
  if (!n && !known && browsers) return
  if (!n && !known) throw Error('No device ' + id)
  say(
    n || all
      ? `Revoked ${n} device${n === 1 ? '' : 's'}. Open viewers close within seconds. Pair again with browser-relay pair`
      : `Device ${id} was removed before.`,
  )
  if (latch)
    say(
      `latch decides in session ${session} and keeps what people approve there. Removing a device here does not end that. Look under Standing grants in latch's inbox, and revoke what should end.`,
    )
  const found = approvals ? before : read()
  // With latch, what Relay kept from before counts only once latch is off.
  const stand = latch
    ? 'would stand again after browser-relay latch off'
    : 'still stand'
  const line = (a: Approval) =>
    `  ${a.agent}  ${a.class}  ${a.site}  until ${new Date(a.expires_at_ms).toISOString()}`
  const its = (found ?? []).filter((a) =>
    all ? a.from !== null && a.from !== 'viewer' : a.from === id,
  )
  const where = all ? 'a paired device' : 'this device'
  if (approvals) {
    say(`No approval recorded from ${where} counts any more.`)
    if (its.length) say('Ended:\n' + its.map(line).join('\n'))
  } else if (its.length)
    say(
      `Approvals given on ${where} that ${stand}:\n${its.map(line).join('\n')}\n` +
        `End them: browser-relay revoke --device ${id} --approvals` +
        (session === 'default' ? '' : ' --session ' + session),
    )
  const unknown = (found ?? []).filter((a) => a.from === null)
  if (unknown.length)
    say(
      `Approvals that ${stand}, device not recorded:\n${unknown.map(line).join('\n')}\n` +
        "Only ending the agent's access ends these. Grant it again after:\n" +
        [...new Set(unknown.map((a) => a.agent))]
          .map((a) => '  browser-relay revoke --agent ' + a)
          .join('\n'),
    )
}

const EXACT = 'Use an exact HTTPS origin, such as https://host.example.ts.net'

// The phone origin for pair: the one given, or the one browser-relay up set for this session.
export function pairOrigin(dir: string, given?: string) {
  let origin = given
  if (!origin)
    try {
      origin = JSON.parse(readFileSync(join(dir, 'view.json'), 'utf8')).origin
    } catch {}
  if (!origin)
    throw Error(
      'This session has no phone address. Run browser-relay up on a host with Tailscale, or pass --pair-origin HTTPS_ORIGIN',
    )
  if (!origin.startsWith('https://') || new URL(origin).origin !== origin)
    throw Error(EXACT)
  return origin
}

// What up and pair say instead of offering to pair.
export function notListening(why?: string) {
  return why
    ? `Phone viewer is not listening: ${why}. To start it, run browser-relay down, then up (closes open tabs)`
    : 'Phone viewer is not listening yet. Run browser-relay up again in a moment. If it stays so, run browser-relay down, then up (closes open tabs)'
}

// What they say once up gave the viewer of a person's own address a new port.
export const newPort = (origin: string, port: number, again: string) =>
  `The phone viewer has a new port. Forward ${origin} to http://127.0.0.1:${port}, then run ${again} again to pair a device`

// Why a service from before an upgrade does not say that its viewer listens.
export const OLD_SERVICE =
  'the service still runs the version from before an upgrade. It starts the new one by itself once no agent or person has used the session for ten minutes'

/** Whether the session's running service is from before an upgrade. */
export async function oldService(dir: string) {
  const { client } = await import('./client.js')
  const signal = AbortSignal.timeout(1200)
  const c = await client(join(dir, 'approval.sock'), undefined, signal).catch(
    () => undefined,
  )
  try {
    return !!(await c?.call({ op: 'status' }))?.new_build
  } catch {
    return false
  } finally {
    c?.close()
  }
}

/**
 * Throws unless the viewer browser-relay up set up for `origin` listens. An
 * address up did not record is the person's own, and nothing here can check it.
 */
export async function checkListens(dir: string, origin: string) {
  if (!URL.canParse(origin)) throw Error(EXACT)
  let view
  try {
    view = JSON.parse(readFileSync(join(dir, 'view.json'), 'utf8'))
  } catch {}
  if (!view?.origin || new URL(origin).origin !== view.origin) return
  const name = basename(dir)
  if (view.moved)
    throw Error(
      newPort(
        view.origin,
        view.port,
        'browser-relay up' + (name === 'default' ? '' : ' --session ' + name),
      ),
    )
  // A service that has just started opens its viewer after its browser.
  if (!(await viewerListens(dir, view, 5000)))
    throw Error(
      notListening(
        viewerDown(dir) ?? ((await oldService(dir)) ? OLD_SERVICE : undefined),
      ),
    )
}
