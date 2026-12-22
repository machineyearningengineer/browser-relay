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

// The verdict for one request, failing closed.
export async function decide(request: PausedRequest): Promise<Verdict> {
  for (const handler of handlers) {
    let timer: NodeJS.Timeout | undefined
    try {
      const verdict = await Promise.race([
        Promise.resolve(handler.decide(request)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(Error('timed out')), DEADLINE)
        }),
      ])
      if (verdict) return verdict
    } catch (e) {
      return { block: `${handler.name} failed: ${(e as Error).message}` }
    } finally {
      clearTimeout(timer)
    }
  }
  return { continue: true }
}

// Intercepts one attached page. Returns a function that stops it. A page
// target's main frame has the target's ID; asking the page instead would wait
// behind the very navigation that is paused. `agent` reports, once, whether a
// main-frame document URL is the agent's own goto.
export async function intercept(
  events: EventEmitter,
  send: Send,
  sessionId: string,
  targetId: string,
  agent: (url: string) => boolean = () => false,
  log: (line: string) => void = () => {},
) {
  if (!handlers.length) return () => {}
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
    if (source !== sessionId) return
    const redirect = !!event.redirectedRequestId
    const main = event.resourceType === 'Document' && event.frameId === targetId
    const request: PausedRequest = {
      url: event.request.url,
      method: event.request.method,
      resourceType: event.resourceType,
      frameId: event.frameId,
      navigation: main,
      redirect,
      initiator:
        main && !redirect && agent(event.request.url) ? 'agent' : 'page',
    }
    const verdict = await decide(request)
    try {
      if ('block' in verdict) {
        // Only the handler's name and reason; never the URL's query or body.
        log(`Blocked a ${request.resourceType} request: ${verdict.block}\n`)
        await send('Fetch.failRequest', {
          requestId: event.requestId,
          errorReason: 'BlockedByClient',
        })
      } else await send('Fetch.continueRequest', { requestId: event.requestId })
    } catch {
      // The target or request is gone: nothing left to decide.
    }
  }
  events.on('Fetch.requestPaused', paused)
  await send('Fetch.enable', {
    patterns: [{ urlPattern: '*', requestStage: 'Request' }],
  })
  return () => {
    events.off('Fetch.requestPaused', paused)
  }
}
