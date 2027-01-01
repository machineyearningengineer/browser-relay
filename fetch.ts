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
  // Tells this request from every other, and the one that redirected to it.
  id?: string
  redirectOf?: string
  // The agent's own goto (the first request of it), or anything else.
  initiator: 'agent' | 'page'
  // The tab it came from, or none for a worker that no one tab owns.
  page?: string
  // A browser extension's own page or worker made it.
  extension?: boolean
  // The site that made it, where the browser says.
  from?: string
}

export type Verdict =
  | { continue: true }
  // Never reaches the network; the page sees a blocked request.
  | { block: string }

export interface FetchHandler {
  name: string
  // Whether it has anything to decide now; always, without this.
  active?(): boolean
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

// A login the browser was asked for, by a proxy or by a site.
export interface Challenge {
  source: string
  origin: string
}
export type Login = { username: string; password: string }
// Gives the proxy's login (proxy.ts), and nothing for any other challenge.
let login: ((challenge: Challenge) => Promise<Login | undefined>) | undefined
export function answerProxy(answer: typeof login) {
  login = answer
}

// Whether anything needs requests to pause.
export const wanted = () => !!login || handlers.some((h) => h.active?.() ?? true)

// For tests: drop every registered handler.
export function reset() {
  handlers.length = 0
  login = undefined
}

// Any CDP session's send: the driver's is typed by method.
type Send = (method: any, ...params: any[]) => Promise<any>

export interface Browser {
  root: Send
  session(sessionId: string): Send
  events: EventEmitter
  // Relay started it, so everything in it is Relay's to hold.
  alone?: boolean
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

// A target of the browser's, and what is known of whose it is.
export type Owner = Pick<PausedRequest, 'page' | 'extension'>
// Which of its WebSockets to stop: all but those to these sites, or none.
export type Sockets = { except: string[] } | undefined

// Fetch does not see WebSockets. This rule takes them offline before they
// connect, all but those to the sites given. It works only with the Network
// domain on, and it leaves a socket that is already open alone.
export function sockets(stop: Sockets) {
  const rule = (urlPattern: string, offline: boolean) => ({
    urlPattern,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1,
    offline,
  })
  if (!stop) return { matchedNetworkConditions: [] }
  return {
    // The first that matches decides.
    matchedNetworkConditions: [
      ...stop.except
        // A pattern cannot name an IPv6 address, so sockets there stay stopped.
        .filter((site) => !site.includes('['))
        .map((site) => rule(site.replace(/^http/, 'ws') + '/*', false)),
      rule('ws://*:*/*', true),
      rule('wss://*:*/*', true),
    ],
  }
}

// Runs in a worker before its own script, for one Chrome's rule cannot reach (adopt).
// Its WebSockets go by what the function this returns was last given, as `sockets`
// has it. The worker's script shares these objects, so nothing here goes by what it
// could have changed since (not even to take an array apart), and only the gates lead
// to the real constructors. It is Relay's code beside the page's, not a rule Chrome
// enforces, and so weaker than one.
function gate() {
  const { apply, construct, defineProperty, getOwnPropertyDescriptor } = Reflect
  const Address = URL
  const scope = globalThis as any
  const read = (type: { prototype: object }, name: string) =>
    getOwnPropertyDescriptor(type.prototype, name)!.get!
  const origin = read(Address, 'origin')
  const href = read(Address, 'href')
  const protocol = read(Address, 'protocol')
  // Not read yet: a worker without its script has no address, and waits for one.
  const place = read(scope.WorkerGlobalScope, 'location')
  const base = read(scope.WorkerLocation, 'href')
  let only: string[] | undefined
  const handler = {
    __proto__: null,
    construct(real: Function, args: any[], made: Function) {
      if (!only || !args.length) return construct(real, args, made)
      const given = `${args[0]}`
      let url: URL | undefined
      try {
        url = new Address(given, apply(base, apply(place, scope, []), []))
      } catch {}
      const kind = url && apply(protocol, url, [])
      if (kind !== 'ws:' && kind !== 'wss:' && kind !== 'http:' && kind !== 'https:') {
        // The browser's own error for one it cannot read.
        args[0] = 'ws://:'
        return construct(real, args, made)
      }
      const site = apply(origin, url, [])
      const whole = apply(href, url, [])
      for (let i = 0; i < only.length; i++)
        if (only[i] === site) {
          args[0] = whole
          return construct(real, args, made)
        }
      // Chrome refuses this port before it looks up the name, so the socket fails as
      // one that is offline does.
      args[0] = 'wss://blocked.invalid:1/'
      const socket = construct(real, args, made)
      defineProperty(socket, 'url', { __proto__: null, value: whole } as object)
      return socket
    },
  }
  for (const name of ['WebSocket', 'WebSocketStream']) {
    const real = scope[name]
    if (!real) continue
    const value = new Proxy(real, handler as object)
    defineProperty(scope, name, { value })
    defineProperty(real.prototype, 'constructor', { value })
  }
  return (sites?: string[]) => {
    only = sites
  }
}

// The site a request says made it. The browser writes both headers.
function maker(headers: Record<string, string> = {}) {
  for (const name of ['origin', 'referer'])
    for (const [key, value] of Object.entries(headers)) {
      const from = key.toLowerCase() === name && URL.parse(value)?.origin
      if (from && from !== 'null') return from
    }
}

// A request that Chrome holds for us.
interface Paused {
  requestId: string
  request: { url: string; method: string; headers?: Record<string, string> }
  frameId: string
  resourceType: string
  redirectedRequestId?: string
}

// Aborted, a tab or frame keeps the page it has.
const refusal = (event: Paused) =>
  event.resourceType === 'Document' ? 'Aborted' : 'BlockedByClient'

const INTERCEPTED = ['page', 'iframe', 'service_worker', 'shared_worker']
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

// Starts interception for every target, present and future. `agent` reports,
// once, whether a main-frame GET document is the agent's own goto in that
// target; anything uncertain is the page's. `stops` says which of a
// target's WebSockets are to be stopped. Returns a function that ends interception,
// with `refresh`, which asks `stops` again for every target.
export async function guard(
  browser: Browser,
  agent: (target: string, url: string, method: string) => boolean = () => false,
  log: (line: string) => void = () => {},
  stops?: (owner: Owner) => Sockets,
  // What says whether a request goes on, if not the handlers.
  verdict = decide,
) {
  if (verdict === decide && !handlers.length && !login)
    return Object.assign(async () => {}, { refresh: async () => {} })
  // A page can try the same thing many times a second.
  const told = new Map<string, number>()
  const say = (line: string) => {
    if (Date.now() - (told.get(line) ?? 0) < 60_000) return
    told.set(line, Date.now())
    try {
      log(line)
    } catch {}
  }
  // Our sessions, by session ID, with their target.
  const sessions = new Map<
    string,
    {
      target: string
      type: string
      send: Send
      owner: Owner
      stopped: string
      // What that key is of.
      stop?: Sockets
      // Paused at its start, still.
      starting: boolean
      // Its process ended, or Chrome stopped it, and it is not back yet. `died` settles
      // as it goes, as it answers nothing from then on.
      dead: boolean
      died: PromiseWithResolvers<void>
      // Settles once what `stopped` says is in force.
      applying?: Promise<void>
      // The gate in it (gate), where it has one, once that is there.
      gate?: Promise<string>
    }
  >()
  const targets = new Set<string>()
  // Further sessions on those, which take over where the first goes without the target:
  // one that came through a tab goes with it, and a service worker stays.
  const others = new Map<string, { info: Parameters<typeof adopt>[1]; dead: boolean }>()
  // Answers one paused request. A full transport is retried until the session
  // goes; any other error means the request or the target is already gone.
  async function answer(sessionId: string, method: string, params: object) {
    await insist(() => sessions.get(sessionId)!.send(method, params), () => sessions.has(sessionId))
  }
  async function insist(send: () => Promise<unknown>, wanted: () => boolean) {
    for (let wait = 10; wanted(); wait = Math.min(wait * 2, 500))
      try {
        await send()
        return
      } catch (e) {
        if ((e as Error)?.message !== 'Unavailable') return
        await pause(wait)
      }
  }
  // For the browser's own session, whose queue all targets share.
  const root = ((method: any, params: any) => {
    const end = Date.now() + 5000
    return insist(() => browser.root(method, params), () => Date.now() < end)
  }) as (...sent: Parameters<typeof browser.root>) => Promise<void>
  // Chrome lets go of what a session holds when its target ends, decided or not. The
  // browser's own session outlasts them all and sees each request after them, so where
  // everything is Relay's that one holds them too. It goes by what was decided before,
  // so nobody is asked twice, and decides what no other session saw.
  const whole = !!browser.alone && (verdict !== decide || handlers.length > 0)
  type Seen = { said: Promise<Verdict>; now?: Verdict }
  const seen = new Map<string, Set<Seen>>()
  const name = ({ frameId, request }: Paused) =>
    `${frameId} ${request.method} ${request.url}`
  const forget = (key: string, one: Seen) => {
    const all = seen.get(key)
    if (all?.delete(one) && !all.size) seen.delete(key)
  }
  // Notes a request being decided. Returns what to call with the verdict.
  function note(event: Paused) {
    if (!whole) return () => {}
    const { promise, resolve } = Promise.withResolvers<Verdict>()
    const one: Seen = { said: promise }
    const key = name(event)
    if (!seen.has(key)) seen.set(key, new Set())
    seen.get(key)!.add(one)
    return (verdict: Verdict) => {
      resolve((one.now = verdict))
      // One that was refused, or given up, may never come.
      setTimeout(forget, 10_000, key, one).unref()
    }
  }
  function decided(event: Paused) {
    const key = name(event)
    const all = [...(seen.get(key) ?? [])]
    const one =
      all.find((s) => s.now && 'continue' in s.now) ??
      all.find((s) => !s.now) ??
      all[0]
    if (one) forget(key, one)
    return one?.said
  }
  let over = false
  const last = async (event: Paused, source?: string) => {
    if (source) return
    const { requestId, request, frameId, resourceType } = event
    let said: Verdict = { block: 'interception failed' }
    try {
      const before = decided(event)
      if (before) said = await before
      else {
        const own = [...sessions.values()].find((s) => s.target === frameId)
        const found = own
          ? undefined
          : await browser
              .root('Target.getTargetInfo', { targetId: frameId })
              .catch(() => undefined)
        const redirectOf = event.redirectedRequestId
        said = await verdict({
          url: request.url,
          method: request.method,
          resourceType,
          frameId,
          navigation: resourceType === 'Document' && own?.type === 'page',
          redirect: !!redirectOf,
          id: `browser ${requestId}`,
          ...(redirectOf && { redirectOf: `browser ${redirectOf}` }),
          initiator: 'page',
          extension: !!found?.targetInfo.url.startsWith('chrome-extension://'),
          ...own?.owner,
          from: maker(request.headers),
        })
        if ('block' in said) say(`fetch: blocked a ${resourceType}\n`)
      }
    } catch {}
    const [method, more] =
      'block' in said
        ? ['Fetch.failRequest', { errorReason: refusal(event) }]
        : ['Fetch.continueRequest', {}]
    await insist(() => browser.root(method, { requestId, ...more }), () => !over)
  }
  const paused = async (event: Paused, source: string) => {
    const own = sessions.get(source)
    if (!own) return
    const settle = note(event)
    let said: Verdict = { block: 'interception failed' }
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
        id: `${source} ${event.requestId}`,
        ...(redirect && {
          redirectOf: `${source} ${event.redirectedRequestId}`,
        }),
        initiator:
          main &&
          !redirect &&
          agent(own.target, event.request.url, event.request.method)
            ? 'agent'
            : 'page',
        ...own.owner,
        from: maker(event.request.headers),
      }
      said = await verdict(request)
    } catch {}
    settle(said)
    if ('block' in said) {
      say(`fetch: blocked a ${request?.resourceType ?? 'request'}\n`)
      await answer(source, 'Fetch.failRequest', {
        requestId: event.requestId,
        errorReason: refusal(event),
      })
    } else
      await answer(source, 'Fetch.continueRequest', {
        requestId: event.requestId,
      })
  }
  // Requests whose proxy was given its login. One it refuses is not tried again.
  const given = new Set<string>()
  const challenged = async (
    event: { requestId: string; authChallenge: Challenge },
    source: string,
  ) => {
    if (!sessions.has(source)) return
    const { requestId, authChallenge } = event
    const key = source + requestId
    // A site's own challenge goes on as if Relay were not here.
    let response: object = { response: 'Default' }
    if (authChallenge.source === 'Proxy') {
      const found = given.has(key) ? undefined : await login?.(authChallenge).catch(() => undefined)
      if (!found) {
        say('fetch: the proxy did not accept a login\n')
        response = { response: 'CancelAuth' }
      } else {
        if (given.size >= 1000) given.clear()
        given.add(key)
        response = { response: 'ProvideCredentials', ...found }
      }
    }
    await answer(source, 'Fetch.continueWithAuth', {
      requestId,
      authChallengeResponse: response,
    })
  }
  // Tells the gate in a worker which of its WebSockets to stop: none, once this is over.
  let ended = false
  async function tell(own: { send: Send; gate?: Promise<string> }, stop: Sockets) {
    if (!own.gate) return
    const { exceptionDetails } = await own.send('Runtime.callFunctionOn', {
      objectId: await own.gate,
      functionDeclaration: 'function (sites) { this(sites) }',
      // The page may write either.
      arguments: [
        { value: ended ? undefined : stop?.except.flatMap((site) => [site, site.replace(/^http/, 'ws')]) },
      ],
    })
    if (exceptionDetails) throw Error('The gate failed')
  }
  // Stops one target's WebSockets, or lets them connect again.
  async function apply(sessionId: string) {
    const own = sessions.get(sessionId)
    const stop = own && stops?.(own.owner)
    const key = stop ? JSON.stringify(stop) : ''
    // Someone else may have asked for the same a moment ago.
    if (!own || own.stopped === key) return own?.applying
    own.stopped = key
    own.stop = stop
    const applying = (own.applying = Promise.race([enforce(own), own.died.promise]))
    return applying.catch((e) => {
      // Tried again the next time.
      if (own.applying === applying) {
        own.applying = undefined
        own.stopped = 'failed'
      }
      throw e
    })
  }
  async function enforce(
    own: { type: string; send: Send; starting: boolean; dead: boolean; stop?: Sockets; gate?: Promise<string> },
  ) {
    const { starting } = own
    // What holds as it is sent, which may be newer than what this was called for.
    const rule = () =>
      own.send('Network.emulateNetworkConditionsByRule', sockets(own.stop))
    // Nothing is kept for reading back.
    const on = own.send('Network.enable', {
      maxTotalBufferSize: 0,
      maxResourceBufferSize: 0,
    })
    if (own.dead || (starting && own.type === 'service_worker')) {
      // Paused at its start, one answers only once it runs, so the rule is
      // sent now and again when it has answered. So with one that ended: Chrome
      // keeps what it is sent until it is back.
      const both = [rule(), on.then(rule)]
      for (const sent of both) sent.catch(() => {})
      return
    }
    if (starting && own.type === 'page') {
      // Nor does a tab that cannot reach its opener, as most links to a new tab
      // make. The rule does answer, and holds without it.
      on.then(rule).catch(() => {})
      return void (await rule())
    }
    await on
    await rule()
    await tell(own, own.stop)
  }
  // Adopts one session: Fetch on, children paused at start, then it runs.
  async function adopt(
    sessionId: string,
    info: { targetId: string; type: string; url?: string; parentFrameId?: string },
    waiting: boolean,
    parent?: string,
    dead = false,
  ) {
    const send = browser.session(sessionId)
    let runs = true
    try {
      // A dedicated worker's requests are seen by its frame's interception,
      // but its WebSockets are its own.
      const worker = info.type === 'worker'
      // A second session on a target has nothing left to do.
      if (targets.has(info.targetId)) return void others.set(sessionId, { info, dead })
      if (worker ? !stops : !INTERCEPTED.includes(info.type)) return
      // Who sees a shared worker's requests is settled once its script is there, and
      // this one's is there at once, perhaps before Fetch is on. Not run if not closed.
      if (
        info.type === 'shared_worker' &&
        /^(data:|blob:(?!chrome-extension:))/.test(info.url ?? '') &&
        handlers.some((h) => h.active?.() ?? true)
      ) {
        runs = false
        say('fetch: closed a shared worker made from a blob or data URL\n')
        // Closed while paused, it can still run for a moment first. Once it has answered
        // this, it has nothing left to run.
        await send('Runtime.evaluate', { expression: 'self.close()' }).catch(() => {})
        await root('Target.closeTarget', { targetId: info.targetId })
        return
      }
      targets.add(info.targetId)
      const holder = parent ? sessions.get(parent)?.owner : undefined
      sessions.set(sessionId, {
        target: info.targetId,
        type: info.type,
        send,
        stopped: '',
        starting: waiting,
        dead,
        died: Promise.withResolvers<void>(),
        owner: {
          page:
            info.type === 'page'
              ? info.targetId
              : worker || info.type === 'iframe'
                ? holder?.page
                : undefined,
          extension:
            info.type !== 'page' &&
            (!!info.url?.startsWith('chrome-extension://') ||
              (worker && !!holder?.extension)),
        },
      })
      try {
        if (!worker)
          await send('Fetch.enable', {
            patterns: [{ urlPattern: '*', requestStage: 'Request' }],
            ...(login && { handleAuthRequests: true }),
          })
        // Chrome holds a dedicated worker's WebSockets to the rule of what started it,
        // not its own. A frame in the process of the page around it has no session, so
        // no rule either. Relay's own code holds them there.
        const starter = parent && sessions.get(parent)
        const own = sessions.get(sessionId)!
        if (
          worker &&
          // One that runs already may have changed what the gate would go by.
          waiting &&
          browser.alone &&
          starter &&
          starter.type !== 'worker' &&
          info.parentFrameId !== starter.target
        )
          // Set at once, so that whoever applies the policy meanwhile waits for it.
          own.gate = send('Runtime.evaluate', {
            expression: `'use strict'; (${gate})()`,
          }).then(({ result, exceptionDetails }) => {
            if (exceptionDetails || !result.objectId) throw Error('No gate')
            return result.objectId
          })
        await own.gate
        await apply(sessionId)
        if (
          info.type !== 'service_worker' &&
          (stops || !/worker/.test(info.type))
        )
          await send('Target.setAutoAttach', {
            autoAttach: true,
            waitForDebuggerOnStart: true,
            flatten: true,
            // Here one connection holds service workers, through the browser's own session.
            // In a borrowed browser two do, and each has to hold them through the page too.
            ...(browser.alone && {
              filter: [
                ...['browser', 'tab', 'service_worker'].map((type) => ({ type, exclude: true })),
                {},
              ],
            }),
          })
        // What is allowed may have changed since, and telling it may have failed.
        if (worker && browser.alone) await apply(sessionId)
      } catch {
        if (!sessions.has(sessionId)) return
        // It stays paused at its start: no other command can end one. One in a browser
        // Relay did not start may be a person's own, and always runs.
        if (worker) return void (runs = !browser.alone)
        // Unseen requests would fail open: the target goes instead, and never runs.
        runs = false
        // A frame goes with its page, which is what a borrowed browser lets Relay close.
        say(`fetch: closed a ${info.type} that could not be intercepted\n`)
        // What it was loading ends first.
        const { page } = sessions.get(sessionId)!.owner
        const holder = [...sessions.values()].find((s) => s.target === page)
        holder?.send('Page.stopLoading').catch(() => {})
        await root('Target.closeTarget', { targetId: page ?? info.targetId })
      }
    } finally {
      const own = sessions.get(sessionId)
      // One that is still paused answers no more than it did.
      if (own && runs) own.starting = false
      if (waiting && runs)
        await send('Runtime.runIfWaitingForDebugger').catch(() => {})
    }
  }
  // Adoptions under way of targets that already ran, which startup waits for: one
  // counts as covered from the moment adoption starts, before Fetch is on. A new one
  // is paused until then, and a page can start those without end.
  const adopting = new Set<Promise<void>>()
  const attached = (
    event: {
      sessionId: string
      targetInfo: { targetId: string; type: string; url?: string; parentFrameId?: string }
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
      source,
    )
    if (event.waitingForDebugger) return
    adopting.add(adoption)
    void adoption.finally(() => adopting.delete(adoption))
  }
  const detached = (event: { sessionId: string; targetId?: string }) => {
    others.delete(event.sessionId)
    const own = sessions.get(event.sessionId)
    if (!own) return
    sessions.delete(event.sessionId)
    targets.delete(own.target)
    if (ended) return
    for (const [sessionId, { info, dead }] of others)
      if (info.targetId === own.target) {
        others.delete(sessionId)
        return void adopt(sessionId, info, false, undefined, dead)
      }
  }
  // A tab whose process ended keeps its session and what that holds, and so does a
  // service worker that Chrome stopped. The worker is paused again as it starts again.
  const died = (_: unknown, source: string) => {
    const own = sessions.get(source)
    const other = others.get(source)
    if (other) other.dead = true
    if (!own) return
    own.dead = true
    own.died.resolve()
    if (ended) return
    // What was on its way is lost with it, and a tab is not paused as it comes back.
    own.stopped = 'failed'
    apply(source).catch(() => {})
  }
  const again = (_: unknown, source: string) => {
    const own = sessions.get(source)
    const other = others.get(source)
    if (other) other.dead = false
    if (!own) return
    const worker = own.type === 'service_worker'
    own.dead = false
    own.died = Promise.withResolvers<void>()
    own.starting = worker
    own.stopped = 'failed'
    // Sent before it is let go, and not answered until then.
    apply(source).catch(() => {})
    own.starting = false
    if (worker) own.send('Runtime.runIfWaitingForDebugger').catch(() => {})
  }
  browser.events.on('Inspector.targetCrashed', died)
  browser.events.on('Inspector.targetReloadedAfterCrash', again)
  browser.events.on('Fetch.requestPaused', paused)
  if (whole) browser.events.on('Fetch.requestPaused', last)
  browser.events.on('Fetch.authRequired', challenged)
  browser.events.on('Target.attachedToTarget', attached)
  browser.events.on('Target.detachedFromTarget', detached)
  const ignore = () => {
    over = true
    browser.events.off('Inspector.targetCrashed', died)
    browser.events.off('Inspector.targetReloadedAfterCrash', again)
    browser.events.off('Fetch.requestPaused', paused)
    browser.events.off('Fetch.requestPaused', last)
    browser.events.off('Fetch.authRequired', challenged)
    browser.events.off('Target.attachedToTarget', attached)
    browser.events.off('Target.detachedFromTarget', detached)
  }
  try {
    if (whole)
      await browser.root('Fetch.enable', {
        patterns: [{ urlPattern: '*', requestStage: 'Request' }],
      })
    await browser.root('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
    })
    // Targets already running get a session of their own.
    const { targetInfos } = await browser.root('Target.getTargets')
    const running = targetInfos as { targetId: string; type: string }[]
    // Tabs first, as what is in one is then found through it.
    const pages = running.filter((t) => t.type === 'page')
    const others = running.filter((t) => t.type !== 'page')
    for (const t of [...pages, undefined, ...others]) {
      if (!t) {
        while (adopting.size) await Promise.all(adopting)
        continue
      }
      if (!INTERCEPTED.includes(t.type) || targets.has(t.targetId)) continue
      const attached = await browser
        .root('Target.attachToTarget', { targetId: t.targetId, flatten: true })
        .catch(async (error) => {
          // One that ended since it was listed has nothing left to hold.
          const { targetInfos } = await browser.root('Target.getTargets')
          if (targetInfos.some((left: typeof t) => left.targetId === t.targetId)) throw error
        })
      if (attached) await adopt(attached.sessionId, t, false)
    }
    while (adopting.size) await Promise.all(adopting)
  } catch (error) {
    // The caller may try again, and two would each answer for a request.
    ignore()
    if (whole) await root('Fetch.disable')
    throw error
  }
  const stop = async () => {
    browser.events.off('Target.attachedToTarget', attached)
    // First, as a worker's session goes with that of its page. One too busy to answer
    // is not waited for.
    ended = true
    await Promise.race([
      Promise.allSettled([...sessions.values()].map((own) => tell(own, undefined))),
      pause(500),
    ])
    // What is paused then goes on, and so does a target paused at its start.
    await Promise.allSettled(
      [...sessions].map(async ([sessionId, own]) => {
        if (own.stopped && !own.dead)
          await Promise.race([
            own.send('Network.emulateNetworkConditionsByRule', sockets(undefined)),
            own.died.promise,
          ])
        await root('Target.detachFromTarget', { sessionId })
      }),
    )
    await root('Target.setAutoAttach', {
      autoAttach: false,
      waitForDebuggerOnStart: false,
      flatten: true,
    })
    ignore()
    if (whole) await root('Fetch.disable')
  }
  return Object.assign(stop, {
    async refresh() {
      await Promise.all(
        [...sessions.keys()].map((sessionId) =>
          apply(sessionId).catch((e) => {
            // One that went away has no sockets to stop.
            if (sessions.has(sessionId)) throw e
          }),
        ),
      )
    },
  })
}
