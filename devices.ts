// Paired viewer devices for one session, in <session dir>/devices.json (mode 0600).
// Only SHA-256 hashes of invites and device tokens are stored, so the file alone lets no
// one in. Every change takes a lock and replaces the file atomically, so the viewer and the
// CLI (pair, devices, revoke) can change it at the same time.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

export type Device = { id: string; label: string; paired: number }
type Store = {
  devices: Array<Device & { hash: string }>
  invites: Array<{ hash: string; expires: number }>
}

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

export function deviceStore(dir: string, now = () => Date.now()) {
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
    if (!Array.isArray(store.devices) || !Array.isArray(store.invites))
      throw Error(`${file} is damaged. Remove it, then pair your devices again`)
    return store
  }
  // A lock directory: mkdir is atomic. One left by a killed process is taken after 10 s.
  function change<T>(edit: (store: Store) => T): T {
    const lock = file + '.lock'
    const until = Date.now() + 5000
    for (;;) {
      try {
        mkdirSync(lock, { mode: 0o700 })
        break
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
        try {
          if (Date.now() - statSync(lock).mtimeMs > 10_000) rmdirSync(lock)
        } catch {}
        if (Date.now() > until) throw Error(`${lock} is held. Try again`)
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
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
      renameSync(tmp, file)
      return result
    } finally {
      rmdirSync(lock)
    }
  }
  return {
    // A new single-use invite. Returns the secret; only its hash is kept.
    invite(ttl: number) {
      const value = secret()
      change((s) => s.invites.push({ hash: hash(value), expires: now() + ttl }))
      return value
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
    // Revokes one device, or every device and invite when id is undefined.
    revoke(id?: string) {
      return change((s) => {
        const before = s.devices.length
        if (id === undefined) {
          s.devices = []
          s.invites = []
        } else s.devices = s.devices.filter((d) => d.id !== id)
        return before - s.devices.length
      })
    },
  }
}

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
    throw Error(
      'Use an exact HTTPS origin, such as https://host.example.ts.net',
    )
  return origin
}
