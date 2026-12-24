// What a page asks the network for by itself, watched for the policy record
// (src/record.rs) and never held up: this listens to CDP's Network domain,
// where fetch.ts pauses requests to decide them.
//
// It listens only on the sessions the driver already has, the active tab's and
// its cross-site frames'. A session on a service worker would keep the worker
// running, so its own requests are not seen, nor those of dedicated and shared
// workers, other tabs, or a new tab or frame before the driver is on it.
import type { EventEmitter } from 'node:events'
import { access } from 'node:fs/promises'
import { classifyRequest, type Classified } from './classify.js'

type Send = (method: any, ...params: any[]) => Promise<any>
export type Seen = Classified & { site: string; count: number }

// How long requests gather before they are sent on as one line.
export const GATHER = 100
// How often the switch is looked at.
const CHECK = 5000
const KINDS = 100
const RECENT = 1000

/**
 * `target` is the page a session of the driver's shows (a frame's session has
 * none), or undefined for any other session. `agent` says, once, whether a
 * main-frame document is the agent's own goto. `emit` gets the counts, and
 * how many requests are missing from them. While a file is at `off`, nothing
 * is watched.
 */
export function watch(
  events: EventEmitter,
  target: (session: string) => { page?: string } | undefined,
  agent: (target: string, url: string, method: string) => boolean,
  emit: (seen: Seen[], missed: number) => void,
  off: string,
) {
  let kinds = new Map<string, Seen>(),
    missed = 0,
    timer: NodeJS.Timeout | undefined
  // Two sessions can report one request while a frame changes process.
  const recent = new Set<string>()
  const flush = () => {
    timer = undefined
    const seen = [...kinds.values()]
    kinds = new Map()
    emit(seen, missed)
    missed = 0
  }
  const later = () => (timer ??= setTimeout(flush, GATHER).unref())
  const count = (said: Classified, site: string) => {
    const key = [said.class, said.why, site].join(' ')
    const kind = kinds.get(key)
    if (kind) kind.count++
    else if (kinds.size < KINDS) kinds.set(key, { ...said, site, count: 1 })
    else missed++
    later()
  }
  // WebSockets that are open, by request, and the tab each was seen in.
  const open = new Map<string, { page?: string; site: string }>()
  const once = (key: string) => {
    if (recent.has(key)) return false
    recent.add(key)
    if (recent.size > RECENT) recent.delete(recent.values().next().value!)
    return true
  }
  events.on('Network.requestWillBeSent', (e, session: string) => {
    const own = target(session)
    // A preflight belongs to the request it is for.
    if (!own || e.type === 'Preflight') return
    const { url, method } = e.request
    const to = URL.parse(url)
    // data: and blob: never leave the browser.
    if (!to || !/^https?:$/.test(to.protocol)) return
    if (
      !once(`${e.requestId} ${method} ${to.origin}${to.pathname}${to.search}`)
    )
      return
    const navigation = e.type === 'Document' && e.frameId === own.page
    if (navigation && !e.redirectResponse && agent(own.page!, url, method))
      return
    count(classifyRequest({ method, navigation }), to.origin)
  })
  events.on('Network.webSocketCreated', (e, session: string) => {
    const to = URL.parse(e.url)
    const own = target(session)
    if (!own || !to || !once(e.requestId)) return
    const site = to.origin.replace(/^ws/, 'http')
    if (open.size < RECENT) open.set(e.requestId, { page: own.page, site })
    count({ class: 'unknown', why: 'page_socket' }, site)
  })
  events.on('Network.webSocketClosed', (e) => open.delete(e.requestId))
  // The driver's sessions, and whether a person has switched this off.
  const sessions = new Map<string, Send>()
  let on = false
  const enable = (send: Send, session: string) =>
    // Response bodies are not kept, and request bodies are not sent here.
    send('Network.enable', {
      maxTotalBufferSize: 0,
      maxResourceBufferSize: 0,
    }).catch(() => {
      if (!target(session)) return
      missed++
      later()
    })
  const check = async () => {
    const wanted = await access(off).then(
      () => false,
      () => true,
    )
    if (wanted === on) return
    on = wanted
    for (const [session, send] of sessions)
      if (!target(session)) sessions.delete(session)
      else if (on) void enable(send, session)
      else send('Network.disable').catch(() => {})
  }
  void check()
  setInterval(check, CHECK).unref()
  return {
    /**
     * An agent begins to use this tab: counts the WebSockets already open in
     * it, which nothing can stop now. A frame's are counted with any tab's.
     */
    used(page: string) {
      for (const [id, socket] of open) {
        if (socket.page && socket.page !== page) continue
        open.delete(id)
        count({ class: 'unknown', why: 'open_socket' }, socket.site)
      }
    },
    /** Starts watching one of the driver's sessions. Nothing waits for it. */
    start(send: Send, session: string) {
      for (const old of sessions.keys()) if (!target(old)) sessions.delete(old)
      sessions.set(session, send)
      if (on) void enable(send, session)
    },
  }
}
