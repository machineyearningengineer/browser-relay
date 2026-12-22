// Request interception through CDP's Fetch domain (PLAN R4): every request a
// page makes, including navigations, redirects and subresources, pauses until
// a handler decides. This module owns the Fetch domain; other code adds
// decisions only through `register`, from fetch-handlers.ts, never by
// calling Fetch.* itself.
//
// Handlers run in registration order. The first verdict wins; a request no
// handler decides continues. A handler that throws or takes longer than
// DEADLINE fails the request: interception fails closed. With no handler
// registered the domain is never enabled, so requests are not paused at all.
//
// Interception lives on a session of its own for each target's whole life:
// pages, out-of-process frames and every kind of worker. New targets start
// paused (auto-attach with waitForDebuggerOnStart) and run only once Fetch is
// on, so a popup or service worker never makes a request unseen; a target
// that cannot be intercepted is closed. Logs carry fixed codes, never URLs.
import type { EventEmitter } from 'node:events'

export interface PausedRequest {
  url: string
  method: string
  // CDP's resource type: Document, Script, XHR, Fetch, Image and so on.
  resourceType: string
  frameId: string
  // A main-frame document: a navigation of the page itself.
  navigation: boolean
  // Caused by a redirect response, not by the page or the agent directly.
  redirect: boolean
  // The agent's own goto (the first request of it), or anything else.
  initiator: 'agent' | 'page'
}

export type Verdict =
  | { continue: true }
  // Never reaches the network; the page sees a blocked request.
  | { block: string }

export interface FetchHandler {
  name: string
  decide(
    request: PausedRequest,
  ): Verdict | undefined | Promise<Verdict | undefined>
}

export const DEADLINE = 5000
const handlers: FetchHandler[] = []

export function register(handler: FetchHandler) {
  if (handlers.some((h) => h.name === handler.name))
    throw Error('A Fetch handler is already registered as ' + handler.name)
  handlers.push(handler)
}

// For tests: drop every registered handler.
export function reset() {
  handlers.length = 0
}

// Any CDP session's send: the driver's is typed by method.
type Send = (method: any, ...params: any[]) => Promise<any>

export interface Browser {
  root: Send
  session(sessionId: string): Send
  events: EventEmitter
}

// The verdict for one request, failing closed. The deadline counts from the
// call, so slow synchronous work in a handler blocks too.
export async function decide(request: PausedRequest): Promise<Verdict> {
  for (const handler of handlers) {
    let timer: NodeJS.Timeout | undefined
    const start = Date.now()
    try {
      const verdict = await Promise.race([
        Promise.resolve().then(() => handler.decide(request)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(Error('timed out')), DEADLINE)
        }),
      ])
      if (Date.now() - start > DEADLINE)
        return { block: `${handler.name} timed out` }
      if (verdict === undefined || verdict === null) continue
      // Anything but a verdict is a broken handler: blocked.
      if (
        typeof verdict === 'object' &&
        typeof (verdict as any).block === 'string'
      )
        return { block: (verdict as any).block }
      if (typeof verdict === 'object' && (verdict as any).continue === true)
        return { continue: true }
      return { block: `${handler.name} failed` }
    } catch {
      return { block: `${handler.name} failed` }
    } finally {
      clearTimeout(timer)
    }
  }
  return { continue: true }
}

const INTERCEPTED = ['page', 'iframe', 'service_worker', 'shared_worker']
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

// Starts interception for every target, present and future. `agent` reports,
// once, whether a main-frame GET document is the agent's own goto in that
// target; anything uncertain is the page's. Returns a function that stops
// listening (the sessions stay until their targets go).
export async function guard(
  browser: Browser,
  agent: (target: string, url: string, method: string) => boolean = () => false,
  log: (line: string) => void = () => {},
) {
  if (!handlers.length) return () => {}
  const say = (line: string) => {
    try {
      log(line)
    } catch {}
  }
  // Our sessions, by session ID, with their target.
  const sessions = new Map<string, { target: string; send: Send }>()
  const targets = new Set<string>()
  // Answers one paused request. A full transport is retried until the session
  // goes; any other error means the request or the target is already gone.
  async function answer(sessionId: string, method: string, params: object) {
    for (let wait = 10; sessions.has(sessionId); wait = Math.min(wait * 2, 500))
      try {
        await sessions.get(sessionId)!.send(method, params)
        return
      } catch (e) {
        if ((e as Error)?.message !== 'Unavailable') return
        await pause(wait)
      }
  }
  const paused = async (
    event: {
      requestId: string
      request: { url: string; method: string }
      frameId: string
      resourceType: string
      redirectedRequestId?: string
    },
    source: string,
  ) => {
    const own = sessions.get(source)
    if (!own) return
    let verdict: Verdict = { block: 'interception failed' }
    let request: PausedRequest | undefined
    try {
      const redirect = !!event.redirectedRequestId
      const main =
        event.resourceType === 'Document' && event.frameId === own.target
      request = {
        url: event.request.url,
        method: event.request.method,
        resourceType: event.resourceType,
        frameId: event.frameId,
        navigation: main,
        redirect,
        initiator:
          main &&
          !redirect &&
          agent(own.target, event.request.url, event.request.method)
            ? 'agent'
            : 'page',
      }
      verdict = await decide(request)
    } catch {}
    if ('block' in verdict) {
      say(`fetch: blocked a ${request?.resourceType ?? 'request'}\n`)
      await answer(source, 'Fetch.failRequest', {
        requestId: event.requestId,
        errorReason: 'BlockedByClient',
      })
    } else
      await answer(source, 'Fetch.continueRequest', {
        requestId: event.requestId,
      })
  }
  // Adopts one session: Fetch on, children paused at start, then it runs.
  async function adopt(
    sessionId: string,
    info: { targetId: string; type: string },
    waiting: boolean,
  ) {
    const send = browser.session(sessionId)
    try {
      if (targets.has(info.targetId) || info.type === 'worker') {
        // A second session on a target, or a dedicated worker, whose
        // requests its frame's interception already sees.
        return
      }
      if (!INTERCEPTED.includes(info.type)) return
      targets.add(info.targetId)
      sessions.set(sessionId, { target: info.targetId, send })
      try {
        await send('Fetch.enable', {
          patterns: [{ urlPattern: '*', requestStage: 'Request' }],
        })
        if (info.type === 'page' || info.type === 'iframe')
          await send('Target.setAutoAttach', {
            autoAttach: true,
            waitForDebuggerOnStart: true,
            flatten: true,
          })
      } catch {
        // Unseen requests would fail open: the target goes instead.
        say(`fetch: closed a ${info.type} that could not be intercepted\n`)
        await browser
          .root('Target.closeTarget', { targetId: info.targetId })
          .catch(() => {})
      }
    } finally {
      if (waiting) await send('Runtime.runIfWaitingForDebugger').catch(() => {})
    }
  }
  // Adoptions under way, which startup waits for: a target counts as
  // covered from the moment adoption starts, before Fetch is on.
  const adopting = new Set<Promise<void>>()
  const attached = (
    event: {
      sessionId: string
      targetInfo: { targetId: string; type: string }
      waitingForDebugger: boolean
    },
    source?: string,
  ) => {
    // From the root, a new target paused at start by auto-attach; under a
    // session, only a child of one of ours. Sessions the driver opens, and
    // children of them, are never adopted, even when they wait.
    if (source ? !sessions.has(source) : !event.waitingForDebugger) return
    const adoption = adopt(
      event.sessionId,
      event.targetInfo,
      event.waitingForDebugger,
    )
    adopting.add(adoption)
    void adoption.finally(() => adopting.delete(adoption))
  }
  const detached = (event: { sessionId: string; targetId?: string }) => {
    const own = sessions.get(event.sessionId)
    if (!own) return
    sessions.delete(event.sessionId)
    targets.delete(own.target)
  }
  browser.events.on('Fetch.requestPaused', paused)
  browser.events.on('Target.attachedToTarget', attached)
  browser.events.on('Target.detachedFromTarget', detached)
  await browser.root('Target.setAutoAttach', {
    autoAttach: true,
    waitForDebuggerOnStart: true,
    flatten: true,
  })
  // Targets already running get a session of their own.
  const { targetInfos } = await browser.root('Target.getTargets')
  for (const t of targetInfos as { targetId: string; type: string }[]) {
    if (!INTERCEPTED.includes(t.type) || targets.has(t.targetId)) continue
    const { sessionId } = await browser.root('Target.attachToTarget', {
      targetId: t.targetId,
      flatten: true,
    })
    await adopt(sessionId, t, false)
  }
  while (adopting.size) await Promise.all(adopting)
  return () => {
    browser.events.off('Fetch.requestPaused', paused)
    browser.events.off('Target.attachedToTarget', attached)
    browser.events.off('Target.detachedFromTarget', detached)
  }
}
