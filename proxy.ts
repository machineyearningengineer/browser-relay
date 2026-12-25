// A proxy for one Identity (PLAN R9). The person brings their own; Relay sells
// and suggests none. What is not secret is in `proxy.json` in the session
// directory: the proxy's address, and the time zone and language that fit
// where it comes out. Its login, if it has one, is in the password store.
//
// Chrome is told the address when it starts. The login is given only when the
// proxy itself asks (fetch.ts), never to a site, and never in argv or a log.
//
// A setting that cannot be read stops the start: going out directly would show
// the address the person wanted hidden.
import { existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readBackend } from './backends/host.js'
import type { Challenge, Login } from './fetch.js'
import type { StoreReply } from './passwords.js'

const FILE = 'proxy.json'
export interface Proxy {
  // scheme://host:port, with no login in it.
  server: string
  login: boolean
  // An IANA name, such as Europe/Berlin.
  timezone?: string
  // Languages for the browser and Accept-Language, best first: de-DE,de.
  languages?: string
}

const PORTS: Record<string, string> = { 'http:': '80', 'https:': '443', 'socks5:': '1080' }

/** The address as Relay keeps it. Refuses a login in it, without repeating it. */
export function proxyServer(value: unknown) {
  const url = typeof value === 'string' ? URL.parse(value) : null
  if (url?.username || url?.password)
    throw Error('Leave the login out of the proxy address. Relay asks for it and keeps it in the password store.')
  if (
    !url ||
    !PORTS[url.protocol] ||
    !url.hostname ||
    // Chrome reads , ; and = here as more proxies.
    !/^(\[[0-9a-f:.]+\]|[a-z0-9._-]+)$/i.test(url.hostname) ||
    !/^\/?$/.test(url.pathname) ||
    url.search ||
    url.hash
  )
    throw Error('Name the proxy as http://HOST:PORT, https://HOST:PORT or socks5://HOST:PORT')
  return `${url.protocol}//${url.hostname}:${url.port || PORTS[url.protocol]}`
}

/** Settings that can be used, or an error that says what is wrong. */
export function checkProxy(value: any): Proxy {
  const server = proxyServer(value?.server)
  const { login = false, languages } = value
  let { timezone } = value
  if (typeof login !== 'boolean') throw Error('Invalid proxy login setting')
  // Chrome ignores a login for these, and would go on asking.
  if (login && server.startsWith('socks5:'))
    throw Error('Chrome cannot log in to a SOCKS proxy. Use its HTTP address.')
  if (timezone !== undefined)
    try {
      if (typeof timezone !== 'string') throw 0
      // Its proper name: Chrome is told by TZ, which takes no other spelling.
      timezone = new Intl.DateTimeFormat('en', { timeZone: timezone }).resolvedOptions().timeZone
      if (/^[+-]/.test(timezone)) throw 0
    } catch {
      throw Error('Name the time zone as in Europe/Berlin')
    }
  if (languages !== undefined)
    try {
      if (typeof languages !== 'string' || !/^[A-Za-z0-9-]+(,[A-Za-z0-9-]+)*$/.test(languages)) throw 0
      Intl.getCanonicalLocales(languages.split(','))
    } catch {
      throw Error('Name languages as in de-DE,de')
    }
  return { server, login, timezone, languages }
}

/** This session's proxy, if it has one. */
export function readProxy(dir: string): Proxy | undefined {
  let text: string
  try {
    text = readFileSync(join(dir, FILE), 'utf8')
  } catch (e) {
    if (/^(ENOENT|ENOTDIR)$/.test((e as NodeJS.ErrnoException).code ?? '')) return
    throw Error('The proxy setting cannot be read, so the browser was not started')
  }
  try {
    return checkProxy(JSON.parse(text))
  } catch {
    throw Error('The proxy setting is damaged, so the browser was not started. Set the proxy again, or turn it off.')
  }
}

export function launchOptions(proxy: Proxy | undefined): { args: string[]; env?: Record<string, string> } {
  if (!proxy) return { args: [] }
  const { server, timezone, languages } = proxy
  return {
    args: [
      '--proxy-server=' + server,
      // Media would otherwise go around the proxy and show the real address.
      // Chrome and its headless shell have different names for this.
      '--webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      ...(languages ? ['--lang=' + languages.split(',')[0], '--accept-lang=' + languages] : []),
    ],
    ...(timezone && { env: { TZ: timezone } }),
  }
}

type Ask = (dir: string, request: object) => Promise<StoreReply>
const store: Ask = async (dir, request) =>
  (await import('./passwords.js')).passwordStore(dir, request)
const SECRET = 'proxy'

/**
 * Answers the proxy's challenge with its login, read once and kept in memory.
 * The login is stored with the address it is for, so one saved for an earlier
 * proxy is never sent to a later one.
 */
export function proxyLogin(dir: string, { server }: Proxy, ask = store) {
  let found: Promise<Login | undefined> | undefined
  const read = async () => {
    const { secret } = await ask(dir, { op: 'read', backend: SECRET })
    const saved = secret && JSON.parse(Buffer.from(secret, 'base64url').toString())
    if (saved?.server === server) return { username: saved.username, password: saved.password }
  }
  return async (challenge: Challenge) => {
    if (challenge.source !== 'Proxy' || !same(challenge.origin, server)) return
    // Asked again after a failure: the store may have been locked.
    found ??= read().catch(() => undefined).then((login) => (login || (found = undefined), login))
    return found
  }
}
const same = (origin: string, server: string) => {
  try {
    return proxyServer(origin) === server
  } catch {
    return false
  }
}

/** Saves the proxy, its login first, for the next start. */
export async function saveProxy(dir: string, value: object, login?: Login, ask = store) {
  const proxy = checkProxy({ ...value, login: !!login })
  const old = !login && hadLogin(dir)
  if (login) {
    const { username, password } = login
    if (!username || username.includes(':')) throw Error('Invalid proxy user name')
    const reply = await ask(dir, {
      op: 'put',
      backend: SECRET,
      // The store takes printable ASCII only.
      secret: Buffer.from(JSON.stringify({ server: proxy.server, username, password })).toString('base64url'),
    })
    if (!reply.stored) throw Error(reply.error ?? 'The proxy login could not be saved')
  }
  writeFileSync(join(dir, FILE + '.tmp'), JSON.stringify(proxy) + '\n', { mode: 0o600 })
  renameSync(join(dir, FILE + '.tmp'), join(dir, FILE))
  if (old) await forget(dir, 'The proxy is set, but the login of the last one is still saved: ', ask)
  return proxy
}
// A setting that cannot be read may have had one.
function hadLogin(dir: string) {
  try {
    return !!readProxy(dir)?.login
  } catch {
    return true
  }
}
async function forget(dir: string, message: string, ask: Ask) {
  const { error } = await ask(dir, { op: 'delete', backend: SECRET })
  if (error) throw Error(message + error)
}

/** Goes out directly from the next start, and forgets the login. */
export async function clearProxy(dir: string, ask = store) {
  // With no setting left, this may be another go at a login that stayed.
  const old = !existsSync(join(dir, FILE)) || hadLogin(dir)
  rmSync(join(dir, FILE), { force: true })
  if (old) await forget(dir, 'The proxy is off, but a login for it may still be saved: ', ask)
}

/** What the person at the browser host is asked and told. */
export type Person = {
  /** Asks a question, unseen as it is typed if secret, and throws if it is not answered; missing without a person at a terminal. */
  ask?: (question: string, secret?: boolean) => Promise<string>
  say: (line: string) => void
}

/** `browser-relay proxy ADDRESS|off`: only for a person, like the policy switch. */
export async function setProxy(
  dir: string,
  name: string,
  address: string,
  more: { timezone?: string; languages?: string },
  { ask, say }: Person,
  store?: Ask,
) {
  if (!ask) throw Error('Only a person can change the proxy. Run this in a terminal on the browser host')
  if (existsSync(join(dir, 'duplex')))
    throw Error(`The browser of ${name} is on another host. Set its proxy there`)
  if (!existsSync(dir)) throw Error(`No session ${name} on this host`)
  const after = 'Restart the session for this to take effect.'
  if (address === 'off') {
    await clearProxy(dir, store)
    return say(`${name} goes out directly. ${after}`)
  }
  if (readBackend(dir))
    throw Error(`${name} uses a browser elsewhere, which a proxy here does not reach. Go back first: browser-relay backend local --session ${name}`)
  const checked = checkProxy({ server: address, ...more })
  const username = checked.server.startsWith('socks5:')
    ? ''
    : (await ask('Proxy user name (empty for none): ')).trim()
  const login = username ? { username, password: await ask('Proxy password: ', true) } : undefined
  const { server } = await saveProxy(dir, checked, login, store)
  say(`${name} goes out through ${server}. ${after}`)
}

/** One line for each session under `base` with a proxy, for `proxy` and doctor. */
export function proxies(base: string) {
  if (!existsSync(base)) return []
  return readdirSync(base).sort().flatMap((name) => {
    try {
      const proxy = readProxy(join(base, name))
      if (!proxy) return []
      const { server, login, timezone, languages } = proxy
      const more = [login && 'with a login', timezone, languages].filter(Boolean)
      return [{ ok: true, text: `Session ${name}: goes out through ${[server, ...more].join(', ')}` }]
    } catch (e) {
      return [{ ok: false, text: `Session ${name}: ${(e as Error).message}` }]
    }
  })
}
