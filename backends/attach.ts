// Attaches Relay to a browser it did not launch (PLAN R6), over a browser-level
// CDP WebSocket. It returns the same shape as launch() in pipe.ts, so the driver
// works on either, with three differences:
//
// - Relay works in a browser context of its own. `root` and `events` show only
//   that context, and refuse the commands that would reach beyond it. The
//   browser itself is never closed here.
// - A lost connection is not the end: Relay connects again to the same context.
//   Sessions do not survive that, and nothing sent before is sent again. Under
//   the action policy it is the end, as below.
// - What the browser cannot do is reported in `supports`. One that cannot
//   intercept requests, or whose tabs another client controls, is refused.
//
// While the connection is down nothing holds the page's requests, and what was
// held goes out. A page can bring that about, with a message too large to carry.
// So under the action policy the browser drops Relay's tabs with the connection.
// Without it they run on, and the caller hears how long the gap was.
//
// The connection URL is a bearer secret. It never appears in an error or a log.
import { EventEmitter } from 'node:events'
import { guard, sockets, type Owner, type Sockets } from '../fetch.js'
import { connect, webSocketTransport } from '../transport.js'

// Where the connection comes from, and what ends with it. A borrowed browser
// has a fixed URL and nothing to release; a provider's session has both.
export interface Source {
  // The URL to connect to, asked again for each reconnect.
  url(): Promise<string>
  // Called once, when Relay is done or could not attach.
  release(): Promise<void>
}

// The context's ID, kept so that a restart after a crash finds its tabs again.
// It is not a secret: without the URL it opens nothing.
export interface Memory {
  read(): string | undefined
  write(context: string | undefined): void
}

export interface Supports {
  // Live frames for a viewer. Without them a person can still take control, blind.
  viewer: boolean
  // Uploads name files on this machine, which a remote browser cannot read.
  files: false
  // Credentials Relay holds stay out of a browser someone else runs (SEAM C2).
  passwords: false
  jars: false
  passkeys: false
  proxy: false
  standby: false
}

// A browser that must not be used as it is; trying again will not help.
export class Refusal extends Error {}

type Client = ReturnType<typeof connect>
type Root = ReturnType<Client['session']>
type Info = { targetId: string; type: string; url: string; browserContextId?: string }
type Link = {
  cdp: Client
  // Set once the browser is ready for use; a loss before that fails the setup.
  live: boolean
  // Goes up each time the driver turns auto-attach on or off.
  turn: number
  // Every target it was told of.
  met: Set<string>
  // Those that are not Relay's, being let go.
  leaving: Set<Promise<void>>
  // The detaches from those, one after another in each.
  lanes: Promise<void>[]
  close(): void
}

type Attached = { sessionId: string; targetInfo: Info; waitingForDebugger: boolean }

const idleLink = () => ({ live: false, turn: 0, met: new Set<string>(), leaving: new Set<Promise<void>>(), lanes: Array<Promise<void>>(16).fill(Promise.resolve()) })
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
function within<T>(ms: number, work: Promise<T>) {
  let timer: NodeJS.Timeout
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Error('timed out')), ms)
  })
  return Promise.race([work, late]).finally(() => clearTimeout(timer))
}

// Which targets something is true of, for others to wait for.
function marks() {
  const set = new Set<string>()
  const waiting = new Map<string, (() => void)[]>()
  let over = false
  const tell = (target: string) => {
    for (const go of waiting.get(target) ?? []) go()
    waiting.delete(target)
  }
  return {
    set(target: string) {
      set.add(target)
      tell(target)
    },
    // It is gone, so what waits need not.
    delete(target: string) {
      set.delete(target)
      tell(target)
    },
    // What waits for it need not, held or not.
    free: tell,
    async wait(target: string) {
      if (over || set.has(target)) return
      await new Promise<void>((go) => waiting.set(target, [...(waiting.get(target) ?? []), go]))
    },
    waited: () => [...waiting.keys()],
    // Nobody waits any more.
    end() {
      over = true
      for (const target of [...waiting.keys()]) tell(target)
    },
  }
}

export async function attachBrowser(
  source: Source,
  memory: Memory,
  {
    // How long to keep trying after a loss before giving up.
    patience = 60000,
    // How often to check that a quiet connection still answers.
    heartbeat = 15000,
    // The action policy is on: the browser drops Relay's tabs, with their
    // logins, as soon as the connection goes, so none runs unchecked.
    policed = false,
    // Told what the browser says it is before anything is done in it; throws to refuse it.
    accept = (_userAgent: string) => {},
    log = (_: string) => {},
  } = {},
) {
  const events = new EventEmitter()
  let link: Link | undefined
  let context = ''
  // Whether this start made the context, rather than finding it again.
  let made = false
  let limit = 25000
  let closing = false
  let onLost: (back: Promise<number>) => void = () => {}
  // The last Target.setDiscoverTargets, repeated on each new connection.
  let discover: object | undefined
  // Targets of Relay's context, and those discovery reported to the driver.
  const own = new Set<string>()
  const known = new Set<string>()
  let seen = new Set<string>()
  // Sessions on the current connection, with their target. An ID from an earlier
  // one is in here no longer, so nothing meant for it can go out.
  const sessions = new Map<string, string>()
  // The target that started each, a page or frame or worker, where one did.
  const starters = new Map<string, string>()
  // Says whether it was there. The second connection may have heard that a target is
  // gone before anything here waited for it to hold that one, and says it only once.
  function drop(sessionId: string) {
    const target = sessions.get(sessionId)
    if (target === undefined) return false
    sessions.delete(sessionId)
    if (![...sessions.values()].includes(target)) {
      second?.free(target)
      starters.delete(target)
    }
    return true
  }

  function report(l: Link, method: string, params: any, source?: string) {
    // A connection given up as lost can still deliver what was on its way.
    if (l.live && l !== link) return
    if (source) {
      if (!sessions.has(source)) return
      if (method === 'Target.attachedToTarget') {
        sessions.set(params.sessionId, params.targetInfo.targetId)
        starters.set(params.targetInfo.targetId, sessions.get(source)!)
      }
      if (method === 'Target.detachedFromTarget') drop(params.sessionId)
      events.emit(method, params, source)
      return
    }
    const info: Info | undefined = params?.targetInfo
    const mine = info?.browserContextId === context
    if (method === 'Target.attachedToTarget') {
      if (mine) {
        // Once its context has gone, nothing says that it was Relay's.
        l.met.add(info!.targetId)
        own.add(info!.targetId)
        sessions.set(params.sessionId, info!.targetId)
        events.emit(method, params)
      } else leave(l, params)
    } else if (method === 'Target.detachedFromTarget') {
      if (drop(params.sessionId)) events.emit(method, params)
    } else if (method === 'Target.targetCreated') {
      if (!mine) return
      own.add(info!.targetId)
      seen.add(info!.targetId)
      // After a reconnect the browser lists every target again.
      const again = known.has(info!.targetId)
      known.add(info!.targetId)
      events.emit(again ? 'Target.targetInfoChanged' : method, params)
    } else if (method === 'Target.targetInfoChanged') {
      if (mine) events.emit(method, params)
    } else if (method === 'Target.targetDestroyed') {
      own.delete(params.targetId)
      if (known.delete(params.targetId)) events.emit(method, params)
    }
  }
  // Auto-attach covers the whole browser, and only it stops a popup before its
  // first request. Someone else's target is let go at once, untouched.
  function leave(l: Link, { sessionId, targetInfo: { targetId, type }, waitingForDebugger }: Attached) {
    // A worker may be paused for another connection, which could be lost before it lets
    // it go, or already have been. Nothing says so here.
    const may = type !== 'page' && !l.met.has(targetId)
    l.met.add(targetId)
    const left = (waitingForDebugger || may ? letGo(l, sessionId) : detach(l, sessionId)).finally(() => l.leaving.delete(left))
    l.leaving.add(left)
  }
  // Detached before the browser has answered, one can stay paused for good, and it
  // answers only once the script has loaded.
  async function letGo(l: Link, sessionId: string) {
    const { cdp } = l
    while (links.has(l))
      try {
        await cdp.session(sessionId)('Runtime.runIfWaitingForDebugger')
        break
      } catch (error) {
        const { message } = error as Error
        if (message === 'Unavailable') await pause(50)
        // It ended, or the connection did.
        else if (!message.startsWith('CDP timeout')) break
      }
    await detach(l, sessionId)
  }
  // A person can have more workers and tabs than a connection takes commands. So only a
  // few go at a time, and the rest of what it has to say is not refused meanwhile.
  function detach(l: Link, sessionId: string) {
    const lane = l.lanes.shift()!.then(() =>
      sure(l, () => l.cdp.session()('Target.detachFromTarget', { sessionId })).then(() => {}, () => {}),
    )
    l.lanes.push(lane)
    return lane
  }
  // Sends again what a full queue refused, for as long as it still holds.
  async function sure<T>(l: Link, send: () => Promise<T>, holds = () => true): Promise<T> {
    for (;;)
      try {
        return await send()
      } catch (error) {
        if ((error as Error).message !== 'Unavailable' || l.cdp.closing) throw error
        await pause(50)
        if (!holds()) throw error
      }
  }
  // The connections that attach to what starts, while they do or still let something go.
  const links = new Set<Link>()
  function automatic(l: Link, params: any) {
    l.turn++
    links.add(l)
    return l.cdp.session()('Target.setAutoAttach', params)
  }
  // Nothing that starts is paused from here on, for any of these. Says whether the
  // browser answered. Before one ends, so that none is left with what only it knew of.
  async function ease() {
    const all = [...links]
    // Not sent late, when the policy may be on again.
    const turns = all.map((l) => l.turn)
    const each = (work: (l: Link) => Promise<unknown>) =>
      Promise.allSettled(all.map((l, i) => sure(l, () => work(l), () => l.turn === turns[i]))).then((done) => done.every((d, i) => d.status === 'fulfilled' || !links.has(all[i])))
    const eased = await each((l) =>
      l.cdp.session()('Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
        // A change attaches to all that is open again. A paused tab needs no word:
        // the browser lets it go with the session.
        filter: [...['browser', 'tab', 'page'].map((type) => ({ type, exclude: true })), {}],
      }),
    )
    // By the first answer each has heard of all that was paused for another, and by the
    // second the browser has what each said to that.
    const ask = () => each((l) => l.cdp.session()('Browser.getVersion'))
    return (await ask()) && (await ask()) && eased
  }
  // Settles once all that is paused now has been let go.
  const idle = () => Promise.all([...links].flatMap((l) => [...l.leaving]))

  // A channel to the browser, not yet in use.
  async function dial(): Promise<Link> {
    const transport = await webSocketTransport(await source.url())
    const l: Link = { ...idleLink(), cdp: undefined!, close: transport.close }
    l.cdp = connect(transport, () => lost(l))
    l.cdp.timeout(limit)
    // Everything the browser says passes through report(), in order.
    l.cdp.events.emit = (method, params, sessionId) => {
      report(l, String(method), params, sessionId)
      return true
    }
    return l
  }
  const deny = (cdp: Client) =>
    cdp.session()('Browser.setDownloadBehavior', {
      behavior: 'deny',
      browserContextId: context,
    })

  // The remembered context if this browser still has it, else a new one.
  async function enter({ cdp }: Link) {
    const root = cdp.session()
    const saved = memory.read()
    if (saved) {
      const { browserContextIds } = await root('Target.getBrowserContexts')
      const found = browserContextIds.includes(saved)
      if (found && !policed) context = saved
      // Made without the policy, it would outlive the connection.
      else if (found)
        await root('Target.disposeBrowserContext', { browserContextId: saved })
      memory.write(context || undefined)
    }
    if (!context) {
      const { browserContextId } = await root('Target.createBrowserContext', {
        disposeOnDetach: policed,
      })
      context = browserContextId
      made = true
      if (!policed) memory.write(context)
    }
    await deny(cdp)
    const { targetInfos } = await root('Target.getTargets')
    if (
      !targetInfos.some(
        (t) => t.browserContextId === context && t.type === 'page',
      )
    )
      await root('Target.createTarget', {
        url: 'about:blank',
        browserContextId: context,
      })
  }

  // The policy cannot be guaranteed with the back/forward cache on. Goes to a page and
  // back to see, with both answered here, so that nothing reaches the network. Chrome
  // can also load one again for a reason of the moment, so only its word that the cache
  // is off counts.
  async function keeps(cdp: Client, sessionId: string) {
    const send = cdp.session(sessionId)
    let loaded = () => {}
    let back: (type?: string) => void = () => {}
    let off = false
    let unclear = false
    const seen = (method: string, work: (params: any) => void) => {
      const listen = (params: any, source?: string) => {
        if (source !== sessionId) return
        try {
          work(params)
        } catch {
          // Not as Chrome says it, so nothing it says counts.
          unclear = true
        }
      }
      events.on(method, listen)
      return () => void events.off(method, listen)
    }
    const ends = [
      seen('Fetch.requestPaused', ({ requestId }) =>
        void send('Fetch.fulfillRequest', {
          requestId,
          responseCode: 200,
          responseHeaders: [{ name: 'content-type', value: 'text/html' }],
          // Its icon too, or Chrome would ask the site for one.
          body: btoa('<link rel=icon href="data:,">'),
        }).catch(() => {}),
      ),
      seen('Page.loadEventFired', () => loaded()),
      seen('Page.frameNavigated', ({ type }) => back(type)),
      seen('Page.backForwardCacheNotUsed', ({ notRestoredExplanations }) => {
        off = notRestoredExplanations.some((x: { reason: string }) => x.reason === 'BackForwardCacheDisabled')
      }),
    ]
    let kept: boolean | undefined
    try {
      await send('Page.enable')
      await send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] })
      for (const url of ['http://one.localhost:1/', 'http://two.localhost:1/']) {
        const done = new Promise<void>((resolve) => (loaded = resolve))
        await send('Page.navigate', { url })
        await within(5000, done)
      }
      const { entries, currentIndex } = await send('Page.getNavigationHistory')
      const again = new Promise<void>((resolve) => (loaded = resolve))
      const type = new Promise<string | undefined>((resolve) => (back = resolve))
      await send('Page.navigateToHistoryEntry', { entryId: entries[currentIndex - 1].id })
      if ((await within(5000, type)) === 'BackForwardCacheRestore') kept = true
      else {
        // The reason can come after the page.
        await within(5000, again)
        for (let i = 0; i < 40 && !off; i++) await pause(25)
        if (off && !unclear) kept = false
      }
      await send('Fetch.disable')
      await send('Page.disable')
    } catch {
      kept = undefined
    } finally {
      for (const end of ends) end()
    }
    if (kept === false) return
    // No flag helps with a connection that went meanwhile.
    if (kept === undefined)
      await within(5000, cdp.session()('Browser.getVersion')).catch(() => {
        throw Error('The connection to this browser was lost while Relay checked it.')
      })
    throw new Refusal(
      (kept ? 'The back/forward cache of this browser is on' : 'Relay could not tell whether the back/forward cache of this browser is off') +
        ', and this session’s action policy needs it off. Start that browser with --disable-back-forward-cache, choose another with browser-relay backend, or run browser-relay policy off first. A provider that cannot do that cannot be used with the policy on.',
    )
  }

  // Finds out what this browser allows, on a blank tab of its own. Nothing here
  // reaches the network.
  async function probe({ cdp }: Link): Promise<Supports> {
    const root = cdp.session()
    const { targetId } = await root('Target.createTarget', {
      url: 'about:blank',
      browserContextId: context,
    })
    try {
      // Relay has not attached to this tab. If someone has, a client that
      // attaches to every tab could type into Relay's too.
      const { targetInfo } = await root('Target.getTargetInfo', { targetId })
      if (targetInfo.attached)
        throw new Refusal(
          'Another program controls the tabs of this browser. Give Relay one that nothing else drives.',
        )
      const { sessionId } = await root('Target.attachToTarget', {
        targetId,
        flatten: true,
      })
      const send = cdp.session(sessionId)
      const run = (expression: string) =>
        send('Runtime.evaluate', {
          expression,
          awaitPromise: true,
          returnByValue: true,
        })
      try {
        // Policy needs both: hold a request, and hold a new tab before it runs.
        await root('Target.setAutoAttach', {
          autoAttach: false,
          waitForDebuggerOnStart: false,
          flatten: true,
        })
        await send('Fetch.enable', {
          patterns: [{ urlPattern: '*', requestStage: 'Request' }],
        })
        const held = new Promise<string>((resolve) =>
          events.on('Fetch.requestPaused', function paused(event, source) {
            if (source !== sessionId) return
            events.off('Fetch.requestPaused', paused)
            resolve(event.requestId)
          }),
        )
        const fetched = run(
          `fetch('http://relay.invalid/').then(()=>true,()=>false)`,
        )
        fetched.catch(() => {})
        await send('Fetch.failRequest', {
          requestId: await within(5000, held),
          errorReason: 'BlockedByClient',
        })
        if ((await within(5000, fetched)).result.value !== false) throw Error()
        await send('Fetch.disable')
        // Fetch does not see WebSockets: fetch.ts stops them with this rule.
        await send('Network.enable')
        const rules = sockets({ except: [] })
        const { ruleIds } = await send(
          'Network.emulateNetworkConditionsByRule',
          rules,
        )
        // One that answers without knowing the command names no rules.
        if (ruleIds?.length !== rules.matchedNetworkConditions.length)
          throw Error()
        await send('Network.emulateNetworkConditionsByRule', sockets(undefined))
        await send('Network.disable')
      } catch {
        throw new Refusal(
          'This browser cannot hold requests for Relay to check, so its policy could not be enforced.',
        )
      }
      if (policed) await keeps(cdp, sessionId)
      try {
        await send('Page.bringToFront')
        await run(
          `globalThis.pressed=new Promise(r=>addEventListener('mousedown',e=>r(e.isTrusted)));0`,
        )
        for (const type of ['mousePressed', 'mouseReleased'] as const)
          await within(
            5000,
            send('Input.dispatchMouseEvent', {
              type,
              x: 5,
              y: 5,
              button: 'left',
              clickCount: 1,
            }),
          )
        const { result } = await within(5000, run('pressed'))
        if (result.value !== true) throw Error()
      } catch {
        throw new Refusal('This browser does not accept input from Relay.')
      }
      const viewer = await within(
        5000,
        send('Page.startScreencast', { format: 'jpeg', quality: 1 }),
      ).then(
        () => true,
        () => false,
      )
      return {
        viewer,
        files: false,
        passwords: false,
        jars: false,
        passkeys: false,
        proxy: false,
        standby: false,
      }
    } finally {
      await root('Target.closeTarget', { targetId }).catch(() => {})
      // Gone before the driver lists its tabs.
      for (let i = 0; i < 80; i++) {
        const listed = await root('Target.getTargets').catch(() => undefined)
        if (!listed?.targetInfos.some((t) => t.targetId === targetId)) break
        await pause(25)
      }
    }
  }

  function lost(l: Link) {
    links.delete(l)
    if (closing || !l.live || l !== link) return
    link = undefined
    l.close()
    // A dead network does not say so itself for a while.
    l.cdp.drop()
    // The driver and interception drop what they knew about each session.
    for (const sessionId of [...sessions.keys()]) {
      drop(sessionId)
      events.emit('Target.detachedFromTarget', { sessionId })
    }
    log('backend: connection lost\n')
    const back = restore()
    // Nothing is left to close, but a provider's session is still billed.
    back.catch(() => finish(undefined, false).catch(unreleased))
    onLost(back)
  }
  // Resolves with how long the connection was away, in milliseconds. Only without
  // the policy, so nothing checked the requests before or after it either.
  async function restore(): Promise<number> {
    const start = Date.now()
    const deadline = start + patience
    for (let wait = 250; !closing; wait = Math.min(wait * 2, 5000)) {
      let next: Link | undefined
      try {
        next = await dial()
        const root = next.cdp.session()
        const { browserContextIds } = await root('Target.getBrowserContexts')
        const kept = browserContextIds.includes(context)
        // The browser may not have noticed the loss yet.
        if (kept && policed)
          await root('Target.disposeBrowserContext', { browserContextId: context })
        if (!kept || policed) {
          memory.write(undefined)
          throw new Refusal('The browser no longer has the tabs Relay used.')
        }
        await deny(next.cdp)
        if (discover) {
          seen = new Set()
          await root('Target.setDiscoverTargets', discover as any)
          for (const targetId of [...known])
            if (!seen.has(targetId))
              report(next, 'Target.targetDestroyed', { targetId })
        }
        if (closing) throw Error('Closing')
        use(next)
        const gap = Date.now() - start
        log(`backend: connected again after ${gap} ms\n`)
        return gap
      } catch (error) {
        next?.close()
        if (closing || error instanceof Refusal) throw error
        if (Date.now() + wait > deadline)
          throw Error('The browser did not come back')
        await pause(wait)
      }
    }
    throw Error('Closing')
  }
  let beat: NodeJS.Timeout | undefined
  // Asks whether the connection still answers; if not, it is lost.
  async function check(l = link) {
    try {
      await l?.cdp.session()('Browser.getVersion')
    } catch (error) {
      // A full queue is still a connection.
      if ((error as Error).message !== 'Unavailable') lost(l!)
    }
  }
  function use(l: Link) {
    l.live = true
    link = l
    clearInterval(beat)
    // A network that goes away says nothing; without this a dead connection
    // would look like a slow page.
    let asked = false
    beat = setInterval(() => {
      if (asked) return
      asked = true
      void check(l).then(() => (asked = false))
    }, heartbeat)
    beat.unref()
  }

  // Chrome with a window ends once its last one closes. If that would be
  // Relay's, it leaves an empty one of the browser's own.
  async function occupy(root: Root) {
    const { userAgent } = await root('Browser.getVersion')
    if (/Headless/.test(userAgent)) return
    const { targetInfos } = await root('Target.getTargets')
    if (!targetInfos.some((t) => t.type === 'page' && t.browserContextId !== context))
      await root('Target.createTarget', { url: 'about:blank' })
  }
  const unreleased = () => log('backend: could not stop the browser session\n')
  let finished: Promise<void> | undefined
  const finish = (l: Link | undefined, dispose: boolean) =>
    (finished ??= end(l, dispose))
  async function end(l: Link | undefined, dispose: boolean) {
    closing = true
    clearInterval(beat)
    try {
      if (l && context && dispose) {
        await within(3000, occupy(l.cdp.session())).catch(() => {})
        await within(
          3000,
          l.cdp.session()('Target.disposeBrowserContext', {
            browserContextId: context,
          }),
        )
        memory.write(undefined)
      }
    } catch {
      // Its ID stays saved, so the next start finds the context.
    } finally {
      // The browser drops Relay's tabs with the connection that made them, and here
      // they have to be gone before anything starts without a pause.
      if (!l && second && context && policed)
        await within(3000, second.l.cdp.session()('Target.disposeBrowserContext', { browserContextId: context })).catch(() => {})
      // What is billed ends even if this process is ended meanwhile.
      const released = source.release()
      released.catch(() => {})
      // A browser that answers gets a little longer for what is slow to start. All of
      // this has to fit in what the core allows (src/main.rs).
      if (await within(2000, ease()).catch(() => false)) await within(4000, idle()).catch(() => {})
      const left = [...links]
      links.clear()
      for (const other of left) other.close()
      l?.cdp.close()
      l?.close()
      await released
    }
  }

  // The second connection of spare(). It needs only the tabs of Relay's context.
  let second:
    | {
        l: Link
        refresh(): Promise<void>
        // Settles once it holds this target.
        holds(target: string): Promise<void>
        // Ends that wait for a target that is gone.
        free(target: string): void
      }
    | undefined
  // Once the policy is off, or this could not be set up. The first has told all that is
  // paused to run by the time this goes, so a slow one keeps only that waiting.
  async function unspare() {
    const l = second?.l
    second = undefined
    if (!l) return
    if (link) links.add(link)
    // Not before the first has answered. With that lost, this is the last, and waits for
    // what is slow as an end does. Only the caller goes on.
    const last = ease().then(() => (link ? undefined : within(4000, idle())))
    await within(2000, last.finally(l.close)).catch(() => {})
  }
  // Whether the first connection still answers. Requests held before a question
  // is sent share it, as a page can make more than the browser takes questions.
  const asking = new Set<Promise<boolean>>()
  let next: Promise<boolean> | undefined
  const answers = () =>
    (next ??= new Promise(setImmediate).then(async () => {
      while (asking.size >= 8) await Promise.race(asking)
      // One held from here on needs a later question.
      next = undefined
      const asked = ask()
      asking.add(asked)
      return asked.finally(() => asking.delete(asked))
    }))
  async function ask() {
    for (const l = link; l && l === link && !closing; await pause(10))
      try {
        await l.cdp.session()('Browser.getVersion')
        return l === link
      } catch (error) {
        // A full queue is still a connection.
        if ((error as Error).message !== 'Unavailable') lost(l)
      }
    return false
  }
  async function hold(gone: () => void, stops?: (owner: Owner) => Sockets) {
    // As much as the browser itself will send, or a page that breaks one connection
    // with a large request would break both.
    const transport = await webSocketTransport(await source.url(), { largest: 256 * 1024 * 1024 })
    const events = new EventEmitter()
    let ready = false
    let over = false
    const held = marks()
    const targets = new Map<string, string>()
    // Those it holds what they start of, and those it could not set up. It never hears
    // of what one of the second kind starts, so the first does not wait for that.
    const set = new Set<string>()
    const unset = new Set<string>()
    const unheard = (target?: string) => {
      while (target && !unset.has(target)) target = set.has(target) ? undefined : starters.get(target)
      return !!target
    }
    const end = () => {
      if (over) return
      over = true
      clearInterval(beat)
      links.delete(l)
      transport.close()
      cdp.drop()
      held.end()
      if (!ready || second?.l !== l) return
      // Both may be gone, and then the first is what counts.
      void check().then(() => {
        if (!link || closing) return
        log('backend: the second connection was lost\n')
        gone()
      })
    }
    const cdp = connect(transport, end)
    // As for the first, so that a worker too busy to answer holds up neither for longer.
    cdp.timeout(limit)
    let refresh = async () => {}
    const l: Link = {
      ...idleLink(),
      cdp,
      close() {
        ready = false
        end()
      },
    }
    second = {
      l,
      refresh: () => refresh(),
      holds: async (target) => (unheard(target) ? undefined : held.wait(target)),
      free: held.free,
    }
    const root = cdp.session() as Root
    cdp.events.emit = (method, params, sessionId) => {
      const info: Info | undefined = params?.targetInfo
      if (method === 'Target.attachedToTarget' && !sessionId && info!.browserContextId !== context) {
        leave(l, params)
        return true
      }
      if (method === 'Target.attachedToTarget') {
        targets.set(params.sessionId, info!.targetId)
        l.met.add(info!.targetId)
      }
      const gone = method === 'Target.detachedFromTarget' && targets.get(params.sessionId)
      if (gone) {
        targets.delete(params.sessionId)
        held.delete(gone)
        set.delete(gone)
        unset.delete(gone)
      }
      events.emit(method, params, sessionId)
      return true
    }
    // Kept in use, or something on the way may close it.
    const beat = setInterval(() => root('Browser.getVersion').catch(end), heartbeat).unref()
    const guarding = await guard(
      {
        root: (async (method: string, params: any = {}) => {
          const reply = await (method === 'Target.setAutoAttach' && params.autoAttach ? automatic(l, params) : (root as any)(method, params))
          if (method === 'Target.getTargets')
            reply.targetInfos = reply.targetInfos.filter((t: Info) => t.browserContextId === context)
          return reply
        }) as Root,
        session: (sessionId) => async (method: any, ...params: any[]) => {
          const send = cdp.session(sessionId) as any
          const target = targets.get(sessionId)
          if (!target) throw Error('Target detached')
          // The last it does with a target.
          if (method === 'Runtime.runIfWaitingForDebugger') held.set(target)
          try {
            const reply = await send(method, ...params)
            if (method === 'Target.setAutoAttach') {
              set.add(target)
              unset.delete(target)
              held.set(target)
            }
            return reply
          } catch (error) {
            if (/^(Fetch\.enable|Network\..+|Target\.setAutoAttach)$/.test(method) && !set.has(target) && targets.has(sessionId)) {
              unset.add(target)
              for (const waited of held.waited()) if (unheard(waited)) held.free(waited)
            }
            throw error
          }
        },
        events,
      },
      undefined,
      log,
      stops,
      // Refused, not left waiting: the browser lets go of what waits as a tab goes.
      async () => ((await answers()) ? { continue: true } : { block: 'connection lost' }),
    )
    if (over) throw Error('Lost')
    refresh = guarding.refresh
    // As for the first (ready), so that one gone silent is missed as soon.
    cdp.timeout(8000)
    ready = true
  }

  // From here on a failure releases what was made.
  let first: Link | undefined
  let supports: Supports
  try {
    first = await dial()
    accept((await first.cdp.session()('Browser.getVersion')).userAgent)
    await enter(first)
    supports = await probe(first)
    use(first)
  } catch (error) {
    // Tabs from an earlier run stay, for a start that does succeed.
    await finish(first, made).catch(unreleased)
    throw error
  }

  // Its end, as an end of the policy. What is paused stays so if this goes first.
  async function manual(l: Link) {
    const turn = ++l.turn
    const eased = ease()
    void eased
      .then(idle)
      .then(async () => {
        // Switched on again meanwhile.
        if (l.turn !== turn || !links.has(l)) return
        links.delete(l)
        await sure(
          l,
          () => l.cdp.session()('Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }),
          () => l.turn === turn,
        )
      })
      .catch(() => {})
    // The caller is not kept for what is slow.
    await within(2000, eased).catch(() => {})
    return {}
  }
  const current = () => {
    if (!link) throw Error('Chromium disconnected')
    return link.cdp.session()
  }
  // The driver's view of the browser: this context and nothing else.
  const root = (async (method: string, params: any = {}) => {
    const send = current() as (method: string, params: object) => Promise<any>
    switch (method) {
      case 'Target.setAutoAttach':
        return params.autoAttach ? automatic(link!, params) : manual(link!)
      case 'Browser.getVersion':
        return send(method, params)
      case 'Target.setDiscoverTargets':
        discover = params
        return send(method, params)
      case 'Browser.setDownloadBehavior':
        return send(method, { ...params, browserContextId: context })
      case 'Target.getTargets': {
        const { targetInfos } = await send(method, params)
        const mine = (targetInfos as Info[]).filter(
          (t) => t.browserContextId === context,
        )
        for (const t of mine) own.add(t.targetId)
        return { targetInfos: mine }
      }
      case 'Target.attachToTarget':
      case 'Target.closeTarget':
        if (own.has(params.targetId)) return send(method, params)
        break
      case 'Target.detachFromTarget':
        if (sessions.has(params.sessionId)) return send(method, params)
        break
    }
    throw Error('Not available on this browser: ' + method)
  }) as Root
  const session = (sessionId?: string) =>
    sessionId === undefined
      ? root
      : ((async (method: any, ...params: any[]) => {
          const target = sessions.get(sessionId)
          if (!link || !target) throw Error('Target detached')
          // fetch.ts goes on to a new target's children, and lets it run. The second
          // connection goes before, so that the browser asks this one first there too.
          if (
            method === 'Runtime.runIfWaitingForDebugger' ||
            (method === 'Target.setAutoAttach' && params[0].waitForDebuggerOnStart)
          ) {
            await second?.holds(target)
            if (!link || !sessions.has(sessionId)) throw Error('Target detached')
          }
          return (link.cdp.session(sessionId) as any)(method, ...params)
        }) as Root)
  const attach = async (targetId: string) =>
    (await root('Target.attachToTarget', { targetId, flatten: true })).sessionId

  return {
    // Its owner's tabs are in it too.
    alone: false,
    root,
    session,
    events,
    supports,
    attach,
    // A session of its own for the viewer's frames, as launch() gives media.ts.
    async newCDPSession(page: { targetId: string }) {
      const other = await attach(page.targetId)
      let frame: ((data: any, source?: string) => void) | undefined
      return {
        send: session(other),
        on(
          _: string,
          receive: (data: { sessionId: number; data: string }) => void,
        ) {
          frame = (data, source) => {
            if (source === other) receive(data)
          }
          events.on('Page.screencastFrame', frame)
        },
        async detach() {
          if (frame) events.off('Page.screencastFrame', frame)
          // One lost with its connection has nothing left to detach.
          if (sessions.has(other))
            await root('Target.detachFromTarget', { sessionId: other })
        },
      }
    },
    // For a session that ended without its own event, as in transport.ts.
    gone(sessionId: string) {
      drop(sessionId)
      link?.cdp.gone(sessionId)
    },
    // Fails what waits for a session that goes on, as one with a dialog open.
    unblock(sessionId: string) {
      link?.cdp.gone(sessionId)
    },
    ready() {
      limit = 8000
      link?.cdp.timeout(limit)
    },
    // Called when the connection is lost, with a promise for its return that
    // gives how long it was away, in milliseconds. If it fails, the
    // source is released and this browser is of no more use. By
    // then every session is gone and what was in flight has failed.
    onLost(handler: typeof onLost) {
      onLost = handler
    },
    // Settles once it is known whether the connection still answers.
    check: () => check(),
    /**
     * Holds the tabs' requests on a second connection as well, for the instant after
     * this one is lost: the browser then lets go of what it held here before it
     * removes the tabs. The second lets a request go on only once this one has
     * answered since. `gone` is called if it is lost itself, while this one still
     * holds everything. It is no help if both are lost at the same moment, as when this
     * process is killed, or where a provider allows only one connection. `stops` is
     * what this connection's guard has: a socket goes by the rule of one of the two.
     */
    async spare(gone: () => void, stops?: (owner: Owner) => Sockets) {
      if (!policed || second) return
      try {
        await hold(gone, stops)
      } catch {
        // The first goes on as it was.
        await unspare()
        log(
          'backend: no second connection to this browser, so if this one is lost, a request made in the same instant may go out unchecked\n',
        )
      }
    },
    // Asks `stops` again, as the guard's own refresh does.
    refresh: async () => second?.refresh(),
    // Ends what spare() began.
    unspare,
    // Closes Relay's own tabs and leaves the browser running.
    close: () => finish(link, true),
  }
}
