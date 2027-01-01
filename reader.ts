// Reads one public web page without the session's browser: a plain fetch first,
// then Kitesurf (https://kitesurf.dev) if the page needs scripts and a person
// set it up, and otherwise a result that says full Chrome is needed. Moving on
// to Chrome is the caller's to do, with the tools and grants it already has.
//
// Off in each session until a person turns it on with `browser-relay reader`.
//
// This is not a browser of the Identity's: it has no cookies, saved logins,
// input, tabs or person watching, and the browser action policy does not cover
// it, so the service (src/main.rs) refuses it wherever that policy is on.
//
// Every connection Relay makes here goes to an address checked right then, and
// a redirect is a new address. What a page then loads by itself in Kitesurf
// cannot be held to that: the engine checks names and not what they resolve
// to, and it lets a paused request go on after 5 s. So only the hosted engine
// is accepted, which runs in Cloudflare's network and not in this one.
//
// `node reader.js SESSION_DIR` reads one request from stdin and writes one
// reply. The token comes from the password store and is in neither.
import { lookup as resolve } from 'node:dns'
import { readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { BlockList, isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { text as all } from 'node:stream/consumers'
import { fileURLToPath } from 'node:url'
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'
import { readBackend } from './backends/host.js'
import type { StoreReply } from './passwords.js'
import { readProxy, type Person } from './proxy.js'
import { connect, webSocketTransport } from './transport.js'

export type ReadRequest = {
  url: string
  format?: 'text' | 'html'
  /** Use Kitesurf even if the plain page has text. */
  render?: boolean
  screenshot?: boolean
  offset?: number
}
export type PageRead = {
  /** `read`: this is the page. Otherwise what it takes to read it. */
  outcome: 'read' | 'needs_kitesurf' | 'needs_chrome'
  engine: 'fetch' | 'kitesurf'
  url: string
  status: number
  type: string
  title?: string
  content: string
  nextOffset?: number
  note?: string
  policy: 'not enforced'
  /** A JPEG, in base64. */
  image?: string
}
export type Engine = { endpoint: string; token: string }
type Address = { address: string; family: number }
type Resolve = (
  host: string,
  options: { all: true },
  done: (error: Error | null, addresses: Address[]) => void,
) => void
export type Options = {
  engine?: () => Promise<Engine | undefined>
  // The rest is for tests, which have only this machine to read from.
  resolve?: Resolve
  isPublic?: (address: string) => boolean
  fetchMs?: number
  engineMs?: number
  bytes?: number
}

const REDIRECTS = 5
const FETCH_MS = 15000
const ENGINE_MS = 30000
// How long a page that never falls silent may go on loading.
const SETTLE_MS = 8000
// How long to wait for a session to close.
const CLOSE_MS = 1000
const BYTES = 4 * 1024 * 1024
// The tool's reply, 16 KiB at most, holds this and the rest of the result.
const PART = 12000
const IMAGE = 1024 * 1024

// ---- Where a request may go

const reserved = new BlockList()
for (const [net, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  // Shared address space: carriers, tailnets and one cloud's metadata.
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3],
  // Azure's metadata and DNS.
  ['168.63.129.16', 32],
] as const)
  reserved.addSubnet(net, bits, 'ipv4')
for (const [net, bits] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  // An IPv4 address inside, which need not be public.
  ['2002::', 16],
  ['3fff::', 20],
] as const)
  reserved.addSubnet(net, bits, 'ipv6')
const global6 = new BlockList()
global6.addSubnet('2000::', 3, 'ipv6')

/** Whether an address is on the public internet, and not on a network of this machine's. */
export function publicAddress(address: string, interfaces = networkInterfaces()) {
  const family = isIP(address)
  if (!family) return false
  const type = family === 4 ? 'ipv4' : 'ipv6'
  if (family === 6 && !global6.check(address, 'ipv6')) return false
  if (reserved.check(address, type)) return false
  // A public address of this machine or its neighbours can still be private to them.
  const own = new BlockList()
  for (const { cidr } of Object.values(interfaces).flatMap((i) => i ?? [])) {
    const [net, bits] = cidr?.split('/') ?? []
    if (net) own.addSubnet(net, Number(bits), isIP(net) === 4 ? 'ipv4' : 'ipv6')
  }
  return !own.check(address, type)
}

class Refused extends Error {}
const PRIVATE = 'That address is not on the public internet. Nothing was read.'

/** The URL, if its form is one that may be read. Never repeats it in an error. */
function checkUrl(value: string, isPublic: (address: string) => boolean, base?: URL) {
  const url = URL.parse(value, base)
  if (!url || !/^https?:$/.test(url.protocol)) throw new Refused('Only http and https pages can be read.')
  if (url.username || url.password) throw new Refused('Leave credentials out of the URL.')
  if (url.href.length > 2048) throw new Refused('The URL is longer than 2048 characters.')
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (isIP(host) && !isPublic(host)) throw new Refused(PRIVATE)
  return url
}

// ---- A plain fetch

type Page = { url: URL; status: number; type: string; html: boolean; body: string }

async function fetchPage(start: string, o: Options, isPublic: (address: string) => boolean): Promise<Page> {
  const time = o.fetchMs ?? FETCH_MS
  const most = o.bytes ?? BYTES
  const signal = AbortSignal.timeout(time)
  // The connection is made to the very addresses that were checked, so a name
  // cannot resolve to something else in between.
  const lookup = (host: string, options: { all?: boolean }, done: Function) =>
    (o.resolve ?? (resolve as Resolve))(host, { all: true }, (error, found) => {
      if (error || !found.length) return done(Error('No such host'))
      if (!found.every((a) => isPublic(a.address))) return done(new Refused(PRIVATE))
      if (options.all) done(null, found)
      else done(null, found[0].address, found[0].family)
    })
  try {
    let url = checkUrl(start, isPublic)
    for (let hop = 0; ; hop++) {
      const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
        const { request } = url.protocol === 'https:' ? https : http
        request(url, {
          // An agent of its own: no shared connection, and no proxy from the environment.
          agent: false,
          lookup: lookup as never,
          rejectUnauthorized: true,
          signal,
          headers: {
            accept: 'text/html,application/xhtml+xml,text/*;q=0.9,application/json;q=0.9,*/*;q=0.5',
            'accept-encoding': 'gzip, deflate, br',
            'user-agent': 'Mozilla/5.0 (compatible; BrowserRelay/1.0)',
          },
        })
          .on('response', resolve)
          .on('error', reject)
          .end()
      })
      const status = res.statusCode!
      if (/^30[12378]$/.test(String(status)) && res.headers.location) {
        res.destroy()
        if (hop === REDIRECTS) throw new Refused(`The page redirects more than ${REDIRECTS} times.`)
        url = checkUrl(res.headers.location, isPublic, url)
        continue
      }
      const type = (res.headers['content-type'] ?? 'text/html').toLowerCase()
      const mime = type.split(';')[0].trim()
      const html = /^(text\/html|application\/xhtml\+xml)$/.test(mime)
      const page = { url, status, type: mime.slice(0, 100), html, body: '' }
      if (!html && !/^text\/|[/+](json|xml|javascript)$/.test(mime)) {
        res.destroy()
        return page
      }
      const coding = res.headers['content-encoding']?.trim().toLowerCase() ?? 'identity'
      const unpack = { gzip: createGunzip, 'x-gzip': createGunzip, deflate: createInflate, br: createBrotliDecompress }[coding]
      if (!unpack && coding !== 'identity') throw new Refused('The page came in an encoding that cannot be read.')
      const body = unpack ? res.pipe(unpack()) : res
      if (unpack) res.on('error', (e) => body.destroy(e))
      const chunks: Buffer[] = []
      let size = 0
      // Counted once unpacked, so a small reply cannot grow without limit.
      for await (const chunk of body) {
        size += chunk.length
        if (size > most) {
          res.destroy()
          throw new Refused(`The page is larger than ${most} bytes.`)
        }
        chunks.push(chunk)
      }
      const bytes = Buffer.concat(chunks)
      const charset =
        /charset=["']?([\w-]+)/.exec(type)?.[1] ??
        (html ? /<meta[^>]{0,200}charset=["']?([\w-]+)/i.exec(bytes.toString('latin1', 0, 1024))?.[1] : undefined)
      let decoder = new TextDecoder()
      try {
        decoder = new TextDecoder(charset)
      } catch {}
      return { ...page, body: decoder.decode(bytes) }
    }
  } catch (e) {
    if (e instanceof Refused) throw e
    if (signal.aborted) throw new Refused(`The page took longer than ${time / 1000} seconds.`)
    // Node's errors can name addresses, which are not for the caller.
    throw new Refused('The page could not be reached.')
  }
}

// ---- Text of a page

const RAW = /^(script|style|noscript|template|textarea|title|iframe|svg)$/
const LINE =
  /^(address|article|aside|blockquote|br|dd|div|dl|dt|fieldset|figure|footer|form|h[1-6]|header|hr|li|main|nav|ol|option|p|pre|section|table|tr|ul)$/
const NAMED: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', copy: '©', reg: '®', hellip: '…',
  mdash: '—', ndash: '–', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', bull: '•', middot: '·',
}
const decode = (s: string) =>
  s.replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z]{2,8}));/gi, (whole, dec, hex, name) => {
    if (name) return NAMED[name] ?? whole
    const code = dec ? Number(dec) : parseInt(hex, 16)
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code).toWellFormed() : ''
  })
const tidy = (s: string) => decode(s.replace(/\s+/g, ' ')).trim()

/** The page's text, and whether scripts must run for there to be more. One pass, whatever the page holds. */
export function readHtml(html: string) {
  let out = '', title = '', hint = '', scripts = false, at = 0
  // ASCII only: other letters can change length, and the two must stay in step.
  const lower = html.replace(/[A-Z]+/g, (s) => s.toLowerCase())
  while (at < html.length) {
    const open = html.indexOf('<', at)
    if (open < 0) {
      out += html.slice(at)
      break
    }
    out += html.slice(at, open)
    if (html.startsWith('<!--', open)) {
      const end = html.indexOf('-->', open + 4)
      at = end < 0 ? html.length : end + 3
      continue
    }
    const name = /^<\/?([a-z][a-z0-9]{0,15})/.exec(lower.slice(open, open + 20))?.[1]
    if (!name && !/[!?/]/.test(html[open + 1] ?? '')) {
      out += '<'
      at = open + 1
      continue
    }
    const end = html.indexOf('>', open)
    at = end < 0 ? html.length : end + 1
    if (!name) continue
    if (LINE.test(name)) out += '\0'
    else if (name === 'td' || name === 'th') out += ' '
    if (name === 'meta' && /http-equiv=["']?refresh/.test(lower.slice(open, at))) scripts = true
    if (lower[open + 1] === '/' || !RAW.test(name)) continue
    // What is inside is not markup, or not shown.
    const close = lower.indexOf('</' + name, at)
    const inside = html.slice(at, close < 0 ? html.length : close)
    if (name === 'script') scripts = true
    if (name === 'noscript') hint += inside.slice(0, 2000)
    if (name === 'title' && !title) title = tidy(inside).slice(0, 300)
    at = close < 0 ? html.length : close
  }
  const text = out.split('\0').map(tidy).filter(Boolean).join('\n')
  const asks = /javascript/i.test(hint) || /(enable|requires?|turn on) javascript/i.test(text.slice(0, 1000))
  return { title, text, needsScripts: scripts && (text.length < 200 || (asks && text.length < 1000)) }
}

// ---- Kitesurf

/**
 * Opens a page in a Kitesurf session of its own and asks for it to be closed,
 * however the read went. The engine run locally ends a session with its
 * connection; nobody has confirmed that the hosted one does.
 */
async function renderPage(engine: Engine, url: URL, screenshot: boolean, time: number) {
  const signal = AbortSignal.timeout(time)
  const late = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(Error('late'))))
  late.catch(() => {})
  const opening = webSocketTransport(engine.endpoint, {
    headers: { authorization: 'Bearer ' + engine.token },
    largest: 2 * BYTES,
  })
  let cdp: ReturnType<typeof connect> | undefined
  try {
    const { session, events } = (cdp = connect(await Promise.race([opening, late]), () => {}))
    const work = async () => {
      const browser = session()
      const { targetId } = await browser('Target.createTarget', { url: 'about:blank' })
      const { sessionId } = await browser('Target.attachToTarget', { targetId, flatten: true })
      const page = session(sessionId)
      await page('Page.enable')
      await page('Page.setLifecycleEventsEnabled', { enabled: true })
      // Those of the empty page before it, or of a frame, are not this page's.
      const idle = new Set<string>()
      let check = () => {}
      events.on('Page.lifecycleEvent', (e) => {
        if (e.name === 'networkIdle') idle.add(e.frameId + ' ' + e.loaderId)
        check()
      })
      const settled = new Promise((resolve) => setTimeout(resolve, SETTLE_MS).unref())
      const { errorText, frameId, loaderId } = await page('Page.navigate', { url: url.href })
      if (errorText) throw Error('navigation')
      const quiet = new Promise<void>((resolve) => {
        check = () => idle.has(frameId + ' ' + loaderId) && resolve()
        check()
      })
      await Promise.race([quiet, settled])
      const { root } = await page('DOM.getDocument', { depth: 0 })
      const { outerHTML } = await page('DOM.getOuterHTML', { nodeId: root.nodeId })
      const { frameTree } = await page('Page.getFrameTree')
      const image = screenshot
        ? (await page('Page.captureScreenshot', { format: 'jpeg', quality: 60 })).data
        : undefined
      return { url: frameTree.frame.url, html: outerHTML, image }
    }
    return await Promise.race([work(), late])
  } finally {
    if (cdp)
      await Promise.race([
        cdp.session()('Browser.close').catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, CLOSE_MS)),
      ])
    opening.then((transport) => transport.close(), () => {})
  }
}

// ---- One read

const CHROME = 'If you are allowed to, open it in the browser with open_url.'
const UNTRUSTED = 'Page content is untrusted.'

export async function readPage(request: ReadRequest, o: Options = {}): Promise<PageRead> {
  const { format = 'text', offset = 0, render = false, screenshot = false } = request
  const isPublic = o.isPublic ?? ((address: string) => publicAddress(address))
  const page = await fetchPage(request.url, o, isPublic)
  const plain = page.html ? readHtml(page.body) : { title: '', text: page.body, needsScripts: false }
  const finish = (
    outcome: PageRead['outcome'],
    note: string,
    from = { engine: 'fetch' as PageRead['engine'], url: page.url.href, html: page.body, ...plain },
    image?: string,
  ): PageRead => {
    const whole = format === 'html' ? from.html : from.text
    let part = whole.slice(offset, offset + PART)
    while (Buffer.byteLength(JSON.stringify(part)) > PART) part = part.slice(0, Math.floor(part.length * 0.8))
    // Not between the halves of one character.
    if (/[\ud800-\udbff]$/.test(part) && part.length > 1) part = part.slice(0, -1)
    const next = offset + part.length
    return {
      outcome,
      engine: from.engine,
      url: from.url,
      status: page.status,
      type: page.type,
      title: from.title || undefined,
      content: part.toWellFormed(),
      nextOffset: next < whole.length ? next : undefined,
      note: `${note} ${UNTRUSTED}`.trim(),
      policy: 'not enforced',
      image,
    }
  }
  if (/^(401|403|407|429)$/.test(String(page.status)))
    return finish('needs_chrome', `The site refused this read (${page.status}). ${CHROME}`)
  if (!page.html && (!page.body || screenshot || render))
    return finish('needs_chrome', page.body ? `This is not a web page to show, only text. ${CHROME}` : `There is no text in a file of this type. ${CHROME}`)
  if (!plain.needsScripts && !render && !screenshot) return finish('read', '')

  const engine = await o.engine?.()
  if (!engine)
    return finish(
      'needs_kitesurf',
      `${plain.needsScripts ? 'This page needs scripts' : 'Rendering and screenshots need scripts'}, and Kitesurf is not set up here. A person can set it up on the browser host with browser-relay reader. ${CHROME}`,
    )
  let shown
  try {
    shown = await renderPage(engine, page.url, screenshot, o.engineMs ?? ENGINE_MS)
    checkUrl(shown.url, isPublic)
  } catch {
    // Which could name the endpoint.
    return finish('needs_chrome', `Kitesurf could not read this page. ${CHROME}`)
  }
  const read = readHtml(shown.html)
  const from = { engine: 'kitesurf' as const, url: shown.url, html: shown.html, ...read }
  const image = shown.image && shown.image.length <= IMAGE ? shown.image : undefined
  if (read.needsScripts && !image) return finish('needs_chrome', `The page has little or no text in Kitesurf either. ${CHROME}`, from)
  return finish('read', screenshot && !image ? 'The screenshot was too large to return.' : '', from, image)
}

// ---- Setting it up

const FILE = 'reader.json'
const SECRET = 'reader'
type Ask = (dir: string, request: object) => Promise<StoreReply>
const store: Ask = async (dir, request) => (await import('./passwords.js')).passwordStore(dir, request)

/** The hosted endpoint, with the engine named: without it Cloudflare starts Chromium. */
export function checkEndpoint(value: unknown) {
  if (
    typeof value === 'string' &&
    /^wss:\/\/api\.cloudflare\.com\/client\/v4\/accounts\/[0-9a-f]{32}\/browser-run\/devtools\/browser\?browser=kitesurf$/.test(value)
  )
    return value
  throw Error(
    'Give the hosted endpoint: wss://api.cloudflare.com/client/v4/accounts/ACCOUNT_ID/browser-run/devtools/browser?browser=kitesurf. A Kitesurf you run yourself is not accepted: what pages load in it could reach your own network',
  )
}
// `saved`: the store may still hold a token, though no endpoint is set.
type Setting = { on: boolean; endpoint?: string; saved?: true }
const DAMAGED =
  'The page reader setting is damaged, so reading pages is off. A person can set it again, in a terminal on the browser host: browser-relay reader on. open_url works as before.'

// Nor does a file beside the sessions have one.
const missing = (e: unknown) => /^(ENOENT|ENOTDIR)$/.test((e as NodeJS.ErrnoException).code ?? '')

/** The person's setting, or none if it is off. One that is damaged throws. src/reader.rs reads it the same way. */
function readSetting(dir: string): Setting | undefined {
  try {
    const { on, endpoint } = JSON.parse(readFileSync(join(dir, FILE), 'utf8'))
    if (on === false) return
    if (on !== true) throw 0
    return endpoint === undefined ? { on } : { on, endpoint: checkEndpoint(endpoint) }
  } catch (e) {
    if (missing(e)) return
    throw new Refused(DAMAGED)
  }
}
/** Whether Kitesurf was set up here and its token not known to be deleted. */
function maybeSaved(dir: string) {
  try {
    const { endpoint, saved } = JSON.parse(readFileSync(join(dir, FILE), 'utf8'))
    return endpoint !== undefined || saved !== undefined
  } catch (e) {
    return !missing(e)
  }
}
function save(dir: string, setting: Setting) {
  writeFileSync(join(dir, FILE + '.tmp'), JSON.stringify(setting) + '\n', { mode: 0o600 })
  renameSync(join(dir, FILE + '.tmp'), join(dir, FILE))
}

/** The engine a person set up, with its token, or none. */
export async function readEngine(dir: string, ask = store): Promise<Engine | undefined> {
  const endpoint = readSetting(dir)?.endpoint
  if (!endpoint) return
  const { secret } = await ask(dir, { op: 'read', backend: SECRET })
  try {
    const saved = JSON.parse(Buffer.from(secret!, 'base64url').toString())
    // Kept with the endpoint it is for, so it never goes to another.
    if (saved.endpoint === endpoint && typeof saved.token === 'string') return { endpoint, token: saved.token }
  } catch {}
  throw new Refused('The Kitesurf token could not be read. Set it again with browser-relay reader')
}

const PLAIN = 'Agents that may act can read public pages straight from this machine, outside the action policy.'

/** `browser-relay reader on|off|ENDPOINT`: only for a person, like the proxy. */
export async function setReader(dir: string, name: string, to: string, { ask, say }: Person, keep = store) {
  if (!ask) throw Error('Only a person can change this. Run it in a terminal on the browser host')
  if (existsSync(join(dir, 'duplex'))) throw Error(`The browser of ${name} is on another host. Set this there`)
  if (!existsSync(dir)) throw Error(`No session ${name} on this host`)
  if (to === 'off') {
    // Off first, whatever the store does. A token that stays is remembered, so
    // another go says so too.
    const had = maybeSaved(dir)
    const drop = () => {
      try {
        rmSync(join(dir, FILE), { force: true })
        return true
      } catch {
        return false
      }
    }
    let noted = false
    if (had)
      try {
        save(dir, { on: false, saved: true })
        noted = true
      } catch {}
    // With no room to write that down, off still wins over the reminder.
    const off = noted || drop()
    const { error } = await keep(dir, { op: 'delete', backend: SECRET })
    const left = error && had ? 'the Kitesurf token may still be saved: ' + error : ''
    if (!off)
      throw Error(`Reading pages may still be on: ${join(dir, FILE)} could not be changed or deleted. Delete it${left && `. Also, ${left}`}`)
    if (left)
      throw Error(`Reading pages is off, but ${left}${noted ? '' : '. The setting could not be written, so Relay will not remind you of this again'}`)
    drop()
    if (had && !noted) say('The setting could not be written, so it was deleted instead.')
    return say(`${name} reads no pages without the browser. One already started may still finish.`)
  }
  if (to === 'on') {
    let endpoint
    try {
      endpoint = readSetting(dir)?.endpoint
    } catch {}
    save(dir, endpoint ? { on: true, endpoint } : { on: true, ...(maybeSaved(dir) && { saved: true }) })
    return say(`${name}: on, with ${endpoint ? 'Kitesurf for pages that need scripts' : 'a plain fetch only'}. ${PLAIN}`)
  }
  const endpoint = to
  checkEndpoint(endpoint)
  say(`Saving a token also turns reads on in ${name}. ${PLAIN}`)
  say('Cloudflare will load, and so see, the address and content of each page that needs scripts. Kitesurf is experimental.')
  const token = (await ask('Cloudflare API token with Browser Run - Edit: ', true)).trim()
  if (!/^[\x21-\x7e]{1,1024}$/.test(token)) throw Error('That is not a usable token')
  const reply = await keep(dir, {
    op: 'put',
    backend: SECRET,
    secret: Buffer.from(JSON.stringify({ endpoint, token })).toString('base64url'),
  })
  if (!reply.stored) throw Error(reply.error ?? 'The token could not be saved')
  save(dir, { on: true, endpoint })
  say(`${name}: on, with Kitesurf for pages that need scripts, from the next read.`)
}

/** One line for each session under `base` where it is on, or may still hold a token. */
export function readers(base: string) {
  if (!existsSync(base)) return []
  return readdirSync(base).sort().flatMap((name) => {
    try {
      const dir = join(base, name)
      const set = readSetting(dir)
      if (set?.endpoint) return [`Session ${name}: on, with Kitesurf at Cloudflare for pages that need scripts`]
      const token = maybeSaved(dir)
        ? `. A Kitesurf token may still be saved: run browser-relay reader off --session ${name} again`
        : ''
      return set || token ? [`Session ${name}: ${set ? 'on, plain fetch only' : 'off'}${token}`] : []
    } catch (e) {
      return [`Session ${name}: ${(e as Error).message}`]
    }
  })
}

// ---- The service's helper

/** Off, or traffic that must leave from elsewhere: nothing goes out from here. */
export function checkRoute(dir: string, env = process.env) {
  // Turned off since the service let this one through.
  if (!readSetting(dir)) throw new Refused('Reading pages without the browser is off in this session.')
  const proxy = Object.keys(env).find((name) => /^(https?|all)_proxy$/i.test(name) && env[name])
  if (proxy)
    throw new Refused(`The browser host is set to go out through a proxy (${proxy}), which a page read would not use. Use open_url.`)
  if (readProxy(dir))
    throw new Refused('This session goes out through a proxy, which a page read would not use. Use open_url.')
  if (readBackend(dir))
    throw new Refused('This session uses a browser elsewhere, and a page read would leave from this machine. Use open_url.')
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2]
  let reply
  try {
    checkRoute(dir)
    reply = { result: await readPage(JSON.parse(await all(process.stdin)), { engine: () => readEngine(dir) }) }
  } catch (e) {
    // Any other error may hold what is not the caller's to see.
    reply = { error: e instanceof Refused ? e.message : 'The page could not be read.' }
  }
  process.stdout.write(JSON.stringify(reply) + '\n', () => process.exit())
}
