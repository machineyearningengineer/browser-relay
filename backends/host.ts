// Which browser an Identity uses (PLAN R6): one Relay starts (the default), one
// a person gives the address of, or one Relay creates at a provider.
//
// `backend.json` in the session directory says which, and `backend-state.json`
// what a restart must find again: Relay's own tabs, and the provider's sessions
// not yet known to be stopped. The address or the provider's key is a secret,
// kept in the password store under the backend it is for.
//
// A setting that cannot be read stops the start: the browser on this machine
// has other logins and another address than the one the person chose.
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { enforced } from '../policy.js'
import type { StoreReply } from '../passwords.js'
import { readProxy } from '../proxy.js'
import { attachBrowser, type Memory, type Source } from './attach.js'
import { PROVIDERS, provide, stopAll, type Ledger, type ProviderName } from './providers.js'

const FILE = 'backend.json'
const STATE = 'backend-state.json'
const SECRET = 'browser'
export const BACKENDS = ['cdp', ...PROVIDERS] as const
export type Backend = (typeof BACKENDS)[number]
const LABELS: Record<Backend, string> = {
  cdp: 'a browser at an address you gave',
  kernel: 'a browser at Kernel',
  browserbase: 'a browser at Browserbase',
  'browser-use': 'a browser at Browser Use',
}

type Ask = (dir: string, request: object) => Promise<StoreReply>
const store: Ask = async (dir, request) =>
  (await import('../passwords.js')).passwordStore(dir, request)
export const isBackend = (name: unknown): name is Backend => BACKENDS.includes(name as Backend)

function save(dir: string, file: string, value: object) {
  const path = join(dir, file)
  writeFileSync(path + '.tmp', JSON.stringify(value) + '\n', { mode: 0o600 })
  renameSync(path + '.tmp', path)
}
function load(dir: string, file: string): any {
  try {
    return JSON.parse(readFileSync(join(dir, file), 'utf8'))
  } catch (e) {
    if (/^(ENOENT|ENOTDIR)$/.test((e as NodeJS.ErrnoException).code ?? '')) return
    throw Error(`${file} cannot be read`)
  }
}

/** The backend a person chose, or none for the browser Relay starts. */
export function readBackend(dir: string): Backend | undefined {
  try {
    const set = load(dir, FILE)
    if (set === undefined) return
    if (isBackend(set?.backend)) return set.backend
  } catch {}
  throw Error(
    'The setting for which browser to use is damaged, so none was started. Set it again with browser-relay backend',
  )
}

/** What must not be combined with a browser Relay does not start. */
export function checkBackend(dir: string, window = false) {
  const backend = readBackend(dir)
  if (!backend) return
  if (readProxy(dir))
    throw Error(
      `This session has a proxy, which ${LABELS[backend]} would not use. Turn it off with browser-relay proxy off, or go back with browser-relay backend local`,
    )
  if (window)
    throw Error(
      `This session uses ${LABELS[backend]}, so --headed and --passkeys do not apply. Go back with browser-relay backend local`,
    )
  return backend
}

interface State {
  // The backend the rest is about. What another left means nothing to it.
  backend?: Backend
  context?: string
  tag?: string
  // Starts at a provider that failed in a row, and when the last one began.
  failed?: { count: number; at: number }
  sessions: string[]
}
function state(dir: string, backend: Backend) {
  const known = load(dir, STATE)
  const now: State =
    known?.backend === backend && Array.isArray(known.sessions)
      ? known
      : { backend, sessions: [] }
  const write = () => save(dir, STATE, now)
  const memory: Memory = {
    read: () => now.context,
    write(context) {
      now.context = context
      write()
    },
  }
  const ledger = (): Ledger => {
    if (!now.tag) {
      // Written before it is used, or a session could not be found by it.
      now.tag = randomBytes(16).toString('hex')
      write()
    }
    return {
      tag: now.tag,
      read: () => now.sessions,
      write(ids) {
        now.sessions = ids
        write()
      },
    }
  }
  // A service starts again at once, and each browser a provider makes is billed.
  const attempts = {
    // How long to leave it, in milliseconds: the first two failures cost nothing.
    wait() {
      const { count, at } = now.failed ?? { count: 0, at: 0 }
      if (count < 3) return 0
      const delay = Math.min(15000 * 2 ** (count - 3), 300000)
      return Math.min(Math.max(at + delay - Date.now(), 0), delay)
    },
    begin() {
      now.failed = { count: (now.failed?.count ?? 0) + 1, at: Date.now() }
      write()
    },
    succeeded() {
      delete now.failed
      write()
    },
  }
  return { memory, ledger, attempts }
}

async function secretOf(dir: string, backend: Backend, ask: Ask): Promise<string> {
  const { secret, error } = await ask(dir, { op: 'read', backend: SECRET })
  try {
    const saved = JSON.parse(Buffer.from(secret!, 'base64url').toString())
    if (saved.backend === backend && typeof saved.value === 'string') return saved.value
  } catch {}
  throw Error(
    `The ${backend === 'cdp' ? 'address' : 'key'} for ${LABELS[backend]} could not be read${error ? ': ' + error : ''}. Set it again with browser-relay backend ${backend}`,
  )
}

// In the clear, the address and everything on the connection could be read.
function address(value: string) {
  const url = URL.parse(value)
  const local = /^(127\.0\.0\.1|localhost|\[::1\])$/.test(url?.hostname ?? '')
  if (url?.protocol !== 'wss:' && !(url?.protocol === 'ws:' && local))
    throw Error('Give the browser’s own CDP address, as wss://…, or ws:// for one on this machine')
  return value
}

/** Attaches to the chosen browser, for the driver (cdp.ts). */
export async function borrow(
  dir: string,
  backend: Backend,
  log: (line: string) => void,
  {
    // For tests: a store, and a provider's API, of their own.
    ask = store,
    base = process.env.BROWSER_RELAY_TEST_PROVIDER,
    // How much of a wait to sit out here, within the time a start may take.
    patience = 20000,
    // Aborted if the session is stopped meanwhile.
    halt = undefined as AbortSignal | undefined,
  } = {},
) {
  const { memory, ledger, attempts } = state(dir, backend)
  const wait = backend === 'cdp' ? 0 : attempts.wait()
  if (wait) {
    log(`backend: ${LABELS[backend]} failed to start several times; trying again in ${Math.ceil(wait / 1000)} s. To try now, set it again with browser-relay backend ${backend}\n`)
    await pause(Math.min(wait, patience), undefined, { signal: halt })
    if (wait > patience) throw Error('Waiting before trying the provider again')
  }
  const secret = await secretOf(dir, backend, ask)
  let source: Source
  if (backend === 'cdp') {
    const url = address(secret)
    source = { url: async () => url, release: async () => {} }
  } else {
    halt?.throwIfAborted()
    attempts.begin()
    source = await provide(backend, secret, ledger(), { ...(base && { base: mock(base) }), log, halt })
    // A new session has none of the tabs an earlier one had.
    memory.write(undefined)
  }
  const level = enforced(dir)
  // Someone can use a window directly, which Relay does not see. A provider's
  // is shown only to who holds the account.
  const windowed = (userAgent: string) => backend === 'cdp' && !/Headless/.test(userAgent)
  const browser = await attachBrowser(source, memory, {
    policed: !!level,
    log,
    // The core refuses this too, once there are tabs.
    accept(userAgent) {
      if (level && windowed(userAgent))
        throw Error(
          'This session’s action policy is on, and the browser at the address you gave has a visible window, which cannot be held to it. Run that browser headless, choose another with browser-relay backend, or run browser-relay policy off first',
        )
    },
  })
  // A tab was opened there, so what it says of itself is Chrome's.
  try {
    const { userAgent } = await browser.root('Browser.getVersion')
    return Object.assign(browser, {
      visible: windowed(userAgent),
      // Whether its tabs go with the connection, which is settled as they are made.
      policed: !!level,
      mac: /Mac OS X/.test(userAgent),
      // Called once the session has stayed up for a while.
      steady() {
        if (backend !== 'cdp') attempts.succeeded()
      },
    })
  } catch (error) {
    await browser.close().catch(() => {})
    throw error
  }
}
// A key is never sent anywhere but to its provider, or to this machine in tests.
function mock(base: string) {
  const { protocol, hostname } = new URL(base)
  if (protocol !== 'http:' || hostname !== '127.0.0.1')
    throw Error('BROWSER_RELAY_TEST_PROVIDER must be on this machine')
  return base
}

/** What the person at the browser host is asked and told. */
export type Person = {
  /** Asks a question, unseen if secret, and throws if it is not answered; missing without a person at a terminal. */
  ask?: (question: string, secret?: boolean) => Promise<string>
  say: (line: string) => void
  /** Whether the session is running. */
  running: () => Promise<boolean>
}

/** `browser-relay backend local|cdp|PROVIDER`: only for a person. */
export async function setBackend(
  dir: string,
  name: string,
  choice: string,
  { ask, say, running }: Person,
  keep = store,
  base = process.env.BROWSER_RELAY_TEST_PROVIDER,
) {
  if (!ask)
    throw Error('Only a person can change which browser is used. Run this in a terminal on the browser host')
  if (choice !== 'local' && !isBackend(choice))
    throw Error('Choose local, ' + BACKENDS.join(', '))
  if (existsSync(join(dir, 'duplex')))
    throw Error(`The browser of ${name} is on another host. Choose it there`)
  if (!existsSync(dir)) throw Error(`No session ${name} on this host`)
  if (choice !== 'local' && readProxy(dir))
    throw Error(`${name} has a proxy, which only the browser on this machine uses. Turn it off first: browser-relay proxy off --session ${name}`)
  // Its driver holds the old choice, and may have a session at a provider.
  const stopped = async () => {
    if (await running()) throw Error(`Stop ${name} first, then choose its browser`)
  }
  await stopped()

  let value = ''
  if (choice === 'cdp') {
    say('Whoever runs that browser can see and do all that Relay does in it, logins included. Relay opens a separate set of tabs there and never closes the browser.')
    value = address((await ask('CDP address of the browser: ', true)).trim())
  } else if (choice !== 'local') {
    say(`Relay will create ${LABELS[choice]} each time ${name} starts and stop it when ${name} stops. They bill your account for it, and can see all that is done in it, logins included.`)
    value = (await ask('API key: ', true)).trim()
    if (!/^[\x21-\x7e]{1,2048}$/.test(value)) throw Error('That is not a usable key')
  }

  // It may have been started while the question stood.
  await stopped()
  await settle(dir, keep, base)
  if (choice === 'local') {
    rmSync(join(dir, FILE), { force: true })
    const { error } = await keep(dir, { op: 'delete', backend: SECRET })
    if (error)
      throw Error(`${name} uses the browser on this machine again, but the address or key may still be saved: ${error}`)
    return say(`${name} uses the browser on this machine, with the logins it had there.`)
  }
  const reply = await keep(dir, {
    op: 'put',
    backend: SECRET,
    secret: Buffer.from(JSON.stringify({ backend: choice, value })).toString('base64url'),
  })
  if (!reply.stored) throw Error(reply.error ?? 'It could not be saved')
  save(dir, FILE, { backend: choice })
  say(`${name} uses ${LABELS[choice]} from when it next starts. Saved passwords, uploads, passkeys and the proxy stay with the browser on this machine.`)
}

// Stops what the provider used until now may still be running, while its key is
// still here. A context left in a borrowed browser goes with that browser.
async function settle(dir: string, keep: Ask, base?: string) {
  let known: State | undefined
  try {
    known = load(dir, STATE)
  } catch {}
  const old = known?.backend
  if (old && old !== 'cdp' && isBackend(old) && known!.tag) {
    const { ledger } = state(dir, old)
    try {
      const key = await secretOf(dir, old, keep)
      await stopAll(old, key, ledger(), base ? { base: mock(base) } : {})
    } catch (e) {
      throw Error(
        `Nothing was changed, as a browser may still be running at your provider: ${(e as Error).message}. Stop it on their site, delete ${join(dir, STATE)} and try again`,
      )
    }
  }
  rmSync(join(dir, STATE), { force: true })
}

/** One line for each session under `home` that uses another browser, for `backend` and doctor. */
export function backends(home: string) {
  if (!existsSync(home)) return []
  return readdirSync(home).sort().flatMap((name) => {
    try {
      const backend = readBackend(join(home, name))
      return backend ? [{ ok: true, text: `Session ${name}: uses ${LABELS[backend]}` }] : []
    } catch (e) {
      return [{ ok: false, text: `Session ${name}: ${(e as Error).message}` }]
    }
  })
}
