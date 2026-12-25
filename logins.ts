// Moves one site's login in and out of the host's browser (SEAM C2, PLAN R5):
// what the core asks for while it imports, rolls back or deletes a synced
// login (src/sync.rs). The core decides; this only drives the browser.
//
// Everything happens in a tab of its own that no agent or viewer sees. It shows
// an empty document this module answers itself, at the site's origin, so its
// storage is the site's while nothing of the site runs or hears of it. Values go
// to and from the core only. They never reach a log, an error or an agent.
import type { Protocol } from 'devtools-protocol'
import type { JarContents, JarCookie, SiteRecipe } from './seam/v1/ts/types.js'
import { randomUUID } from 'node:crypto'
import { checkLogin, readStorage, writeStorage, type Held, type Named } from './storage.js'
import type { launch } from './pipe.js'

type Browser = Awaited<ReturnType<typeof launch>>
export type Items = Pick<JarContents, 'cookies' | 'local_storage' | 'indexed_db' | 'opfs'>
export type State = 'in' | 'out' | 'unknown'
export interface Ask {
  id: number
  op: 'check' | 'read' | 'load'
  recipe: SiteRecipe
  // For `load`: what the browser is to hold of the recipe's items. Nothing
  // else of them stays.
  items?: Items
}
export type Told =
  | { id: number; state: State }
  | { id: number; items: Items }
  | { id: number; loaded: true }
  | { id: number; error: string }

// A code for the core. No browser or site text: that could quote a login.
class Failed extends Error {}

const SAME_SITE = { strict: 'Strict', lax: 'Lax', none: 'None' } as const

// The same cookie, by all a browser tells two apart by.
const cookieKey = (c: Pick<JarCookie, 'name' | 'domain' | 'host_only' | 'path' | 'partition_key'>) =>
  JSON.stringify([
    c.name,
    c.domain,
    c.host_only,
    c.path,
    c.partition_key?.top_level_site ?? null,
    c.partition_key?.has_cross_site_ancestor ?? null,
  ])

function fromBrowser(c: Protocol.Network.Cookie): JarCookie {
  const key = c.partitionKey as Protocol.Network.CookiePartitionKey | undefined
  return {
    name: c.name,
    value: c.value,
    domain: c.domain.replace(/^\./, ''),
    host_only: !c.domain.startsWith('.'),
    path: c.path,
    ...(key && {
      partition_key: {
        top_level_site: key.topLevelSite,
        has_cross_site_ancestor: key.hasCrossSiteAncestor,
      },
    }),
    ...(!c.session && { expires_at_ms: Math.floor(c.expires * 1000) }),
    secure: c.secure,
    http_only: c.httpOnly,
    same_site: c.sameSite
      ? (c.sameSite.toLowerCase() as JarCookie['same_site'])
      : 'unspecified',
  }
}

function toBrowser(c: JarCookie, expired = false): Protocol.Network.CookieParam {
  return {
    name: c.name,
    value: expired ? '' : c.value,
    // Named by its address alone, a cookie is that host's only.
    url: `${c.secure ? 'https' : 'http'}://${c.domain}${c.path}`,
    ...(!c.host_only && { domain: '.' + c.domain }),
    path: c.path,
    secure: c.secure,
    httpOnly: c.http_only,
    ...(c.same_site !== 'unspecified' && { sameSite: SAME_SITE[c.same_site] }),
    ...(expired ? { expires: 1 } : c.expires_at_ms !== undefined && { expires: c.expires_at_ms / 1000 }),
    ...(c.partition_key && {
      partitionKey: {
        topLevelSite: c.partition_key.top_level_site,
        hasCrossSiteAncestor: c.partition_key.has_cross_site_ancestor,
      },
    }),
  }
}

const at = (recipe: SiteRecipe, origin: string): Named => ({
  local_storage: recipe.local_storage.filter((i) => i.origin === origin),
  indexed_db: recipe.indexed_db.filter((i) => i.origin === origin),
  opfs: recipe.opfs.filter((i) => i.origin === origin),
})
const some = (n: Named) => n.local_storage.length + n.indexed_db.length + n.opfs.length > 0
const ofOrigin = (items: Items, origin: string): Held => ({
  local_storage: items.local_storage.filter((i) => i.origin === origin),
  indexed_db: items.indexed_db.filter((i) => i.origin === origin),
  opfs: items.opfs.filter((i) => i.origin === origin),
})
// Order does not matter, nor how a record's JSON is spaced.
const canon = (h: Held) =>
  JSON.stringify([
    h.local_storage.map((i) => [i.key, i.value]).sort(),
    h.indexed_db.map((i) => [i.database, i.store, i.key, JSON.stringify(JSON.parse(i.value))]).sort(),
    h.opfs.map((i) => [i.path, i.content]).sort(),
  ])

/** What a page that runs answers at once. */
const soon = <T>(answer: Promise<T>): Promise<T> => {
  let timer: ReturnType<typeof setTimeout>
  const late = new Promise<never>((_, no) => (timer = setTimeout(() => no(new Failed('failed')), 3000)))
  return Promise.race([answer, late]).finally(() => clearTimeout(timer))
}

export function logins(browser: Browser) {
  // Our tabs, and those reported while one is being made, which could be it.
  const own = new Set<string>()
  // Tabs being taken off a site. Their dialogs are answered here, not in cdp.ts.
  const leaving = new Set<string>()
  let making: { targetId: string; keep: () => void }[] | undefined

  async function open() {
    const held: NonNullable<typeof making> = (making = [])
    let targetId: string
    try {
      ;({ targetId } = await browser.root('Target.createTarget', {
        url: 'about:blank',
        background: true,
      }))
      own.add(targetId)
    } finally {
      making = undefined
      for (const t of held) if (!own.has(t.targetId)) t.keep()
    }
    const session = await browser.attach(targetId)
    const send = browser.session(session)
    // The document to answer, and what else may reach the network.
    let blank: string | undefined
    let pass: 'none' | 'check' | 'site' = 'none'
    let left = false
    const origins = new Set<string>()
    let signIn: string | undefined
    const paused = (e: Protocol.Fetch.RequestPausedEvent, source: string) => {
      if (source !== session) return
      const url = URL.parse(e.request.url)
      if (e.request.url === blank)
        return void send('Fetch.fulfillRequest', {
          requestId: e.requestId,
          responseCode: 200,
          responseHeaders: [
            { name: 'Content-Type', value: 'text/html' },
            { name: 'Cache-Control', value: 'no-store' },
          ],
          body: Buffer.from('<!doctype html><link rel=icon href=data:,>').toString('base64'),
        }).catch(() => {})
      const may =
        pass === 'site' || (pass === 'check' && !!url && origins.has(url.origin))
      // The check was sent on to a site that is not the recipe's, as to a
      // sign-in page elsewhere. Of its own, the page's script cannot always
      // read which it was.
      if (pass === 'check' && e.redirectedRequestId && (!may || url?.pathname === signIn))
        left = true
      void send(
        may ? 'Fetch.continueRequest' : 'Fetch.failRequest',
        may
          ? { requestId: e.requestId }
          : ({ requestId: e.requestId, errorReason: 'BlockedByClient' } as any),
      ).catch(() => {})
    }
    browser.events.on('Fetch.requestPaused', paused)
    const close = async () => {
      browser.events.off('Fetch.requestPaused', paused)
      await browser.root('Target.closeTarget', { targetId }).catch(() => {})
    }
    try {
      // This is the one place besides fetch.ts that uses Fetch: on its own tab,
      // which must stay off the network even where nothing intercepts pages.
      await send('Fetch.enable', { patterns: [{ urlPattern: '*' }] })
      await send('Network.enable', { maxTotalBufferSize: 0, maxResourceBufferSize: 0 })
      // A worker of the site's would answer before the request gets here.
      await send('Network.setBypassServiceWorker', { bypass: true })
      await send('Page.enable')
    } catch (e) {
      await close()
      throw e
    }
    // Runs one of storage.ts's functions in the empty document.
    async function run(fn: (...args: any[]) => Promise<unknown>, ...args: unknown[]) {
      const { frameTree } = await send('Page.getFrameTree')
      const { executionContextId } = await send('Page.createIsolatedWorld', {
        frameId: frameTree.frame.id,
        worldName: 'browser-relay',
      })
      const { result, exceptionDetails } = await send('Runtime.callFunctionOn', {
        executionContextId,
        functionDeclaration: fn.toString(),
        arguments: args.map((value) => ({ value })),
        awaitPromise: true,
        returnByValue: true,
      })
      if (exceptionDetails) throw new Failed('failed')
      return result.value
    }
    async function visit(origin: string) {
      pass = 'none'
      blank = `${origin}/${randomUUID()}`
      const { errorText, loaderId } = await send('Page.navigate', { url: blank })
      if (errorText) throw new Failed('failed')
      for (let i = 0; ; i++) {
        const { frame } = (await send('Page.getFrameTree')).frameTree
        if (frame.loaderId === loaderId) {
          // Its storage is this origin's, or nothing is touched.
          if (frame.securityOrigin !== origin || frame.url !== blank) throw new Failed('failed')
          return
        }
        if (i > 200) throw new Failed('failed')
        await new Promise((r) => setTimeout(r, 10))
      }
    }
    // Lets the site's own page load once, so that it makes its database.
    async function prime(origin: string, made: () => Promise<boolean>) {
      pass = 'site'
      blank = undefined
      await send('Page.navigate', { url: origin + '/' })
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 200))
        if (await made().catch(() => false)) return true
      }
      return false
    }
    return {
      close,
      run,
      visit,
      prime,
      async check(recipe: SiteRecipe): Promise<State> {
        const { type: _, ...check } = recipe.logged_in
        await visit(new URL(check.url).origin)
        for (const o of recipe.origins) origins.add(o)
        left = false
        signIn = check.signed_out_path
        pass = 'check'
        const state = (await run(checkLogin, check)) as State
        pass = 'none'
        return state === 'unknown' && left ? 'out' : state
      },
    }
  }

  /**
   * Takes every open tab that shows the site, in any frame, off it and stops
   * its workers, so nothing of the site runs that still holds the login before
   * or writes it back. Returns what opens those tabs again: at the `front` of
   * the site where a login came in, as an address may end one.
   */
  async function leave(recipe: SiteRecipe, front: boolean): Promise<() => Promise<void>> {
    // A page at any host of the site may set its cookies.
    const ours = (url?: string) => {
      const host = URL.parse(url ?? '')?.hostname
      return !!host && (host === recipe.site || host.endsWith('.' + recipe.site))
    }
    const { targetInfos } = await browser.root('Target.getTargets')
    // A frame with a process of its own is a target, named by its frame ID.
    const holder = new Map<string, string | undefined>()
    const within = new Set<string>()
    for (const t of targetInfos)
      if (t.type === 'iframe') {
        holder.set(t.targetId, t.parentFrameId)
        if (ours(t.url)) within.add(t.targetId)
      }
    const tabs: { targetId: string; url: string; session: string; frames: Set<string>; ours: boolean; stuck: boolean }[] = []
    const close = (targetId: string) =>
      browser.root('Target.closeTarget', { targetId }).then(
        () => {},
        () => {},
      )
    for (const t of targetInfos) {
      if (t.type !== 'page' || own.has(t.targetId)) continue
      const session = await browser.attach(t.targetId).catch(() => undefined)
      if (!session) continue
      const frames = new Set([t.targetId])
      let found = ours(t.url),
        stuck = false
      try {
        const walk = (n: Protocol.Page.FrameTree) => {
          frames.add(n.frame.id)
          // An empty page a site opened runs as that site's.
          if (ours(n.frame.url) || ours(n.frame.securityOrigin)) found = true
          n.childFrames?.forEach(walk)
        }
        const send = browser.session(session)
        // One on its way to the site has not got there yet.
        await soon(send('Page.stopLoading'))
        walk((await soon(send('Page.getFrameTree'))).frameTree)
      } catch {
        // It loops or shows a dialog. Its address says enough.
        stuck = true
      }
      tabs.push({ targetId: t.targetId, url: t.url, session, frames, ours: found, stuck })
    }
    for (const frame of within) {
      const passed = new Set<string>()
      for (let at: string | undefined = frame; at && !passed.has(at); at = holder.get(at)) {
        passed.add(at)
        for (const t of tabs) if (t.frames.has(at)) t.ours = true
      }
      // Its place is not known, so no tab can be shown to be without it.
      if (!tabs.some((t) => [...passed].some((f) => t.frames.has(f)))) await close(frame)
    }
    const left: typeof tabs = []
    const open = new Set(tabs.map((t) => t.targetId))
    for (const t of tabs) {
      const send = browser.session(t.session)
      const detach = () =>
        browser.root('Target.detachFromTarget', { sessionId: t.session }).catch(() => {})
      if (!t.ours) {
        await detach()
        continue
      }
      // A page may ask whether to leave. The answer is yes, and to all else no.
      const answer = (e: Protocol.Page.JavascriptDialogOpeningEvent, source: string) => {
        if (source === t.session)
          void send('Page.handleJavaScriptDialog', { accept: e.type === 'beforeunload' }).catch(() => {})
      }
      browser.events.on('Page.javascriptDialogOpening', answer)
      try {
        if (t.stuck) throw new Failed('failed')
        await soon(send('Page.enable'))
        leaving.add(t.targetId)
        const { errorText, loaderId } = await soon(send('Page.navigate', { url: 'about:blank' }))
        if (errorText) throw new Failed('failed')
        for (let i = 0; ; i++) {
          const { frame } = (await send('Page.getFrameTree')).frameTree
          if (frame.loaderId === loaderId) break
          if (i > 300) throw new Failed('failed')
          await new Promise((r) => setTimeout(r, 10))
        }
        // Back would show the page as it was, with what it held.
        await send('Page.resetNavigationHistory')
        left.push(t)
      } catch {
        // One that does not go is closed. With no tab the browser ends.
        if (open.size === 1) {
          const { targetId } = await browser.root('Target.createTarget', { url: 'about:blank' })
          open.add(targetId)
        }
        await close(t.targetId)
        open.delete(t.targetId)
        for (let i = 0; ; i++) {
          const { targetInfos } = await browser.root('Target.getTargets')
          if (!targetInfos.some((x) => x.targetId === t.targetId)) break
          if (i > 100) throw new Failed('failed')
          await new Promise((r) => setTimeout(r, 50))
        }
      } finally {
        browser.events.off('Page.javascriptDialogOpening', answer)
        leaving.delete(t.targetId)
      }
    }
    for (const t of targetInfos)
      if (/worker$/.test(t.type) && ours(t.url)) await close(t.targetId)
    return async () => {
      for (const t of left) {
        if (/^https?:/.test(t.url))
          await browser.session(t.session)('Page.navigate', {
            url: front ? new URL('/', t.url).href : t.url,
          }).catch(() => {})
        await browser.root('Target.detachFromTarget', { sessionId: t.session }).catch(() => {})
      }
    }
  }

  async function cookies(recipe: SiteRecipe) {
    const named = new Set(recipe.cookies.map(cookieKey))
    const { cookies } = await browser.root('Storage.getCookies')
    return cookies.map(fromBrowser).filter((c) => named.has(cookieKey(c)))
  }

  async function read(tab: Awaited<ReturnType<typeof open>>, recipe: SiteRecipe) {
    const items: Items = {
      cookies: await cookies(recipe),
      local_storage: [],
      indexed_db: [],
      opfs: [],
    }
    for (const origin of recipe.origins) {
      const named = at(recipe, origin)
      if (!some(named)) continue
      await tab.visit(origin)
      const held = (await tab.run(readStorage, named)) as Held | { code: string }
      if ('code' in held) throw new Failed(held.code)
      items.local_storage.push(...held.local_storage)
      items.indexed_db.push(...held.indexed_db)
      items.opfs.push(...held.opfs)
    }
    return items
  }

  async function load(tab: Awaited<ReturnType<typeof open>>, recipe: SiteRecipe, items: Items) {
    const now = Date.now()
    const live = (c: JarCookie) => c.expires_at_ms === undefined || c.expires_at_ms > now
    const wanted = new Map(items.cookies.filter(live).map((c) => [cookieKey(c), c]))
    const stale = (await cookies(recipe)).filter((c) => !wanted.has(cookieKey(c)))
    if (stale.length)
      await browser.root('Storage.setCookies', { cookies: stale.map((c) => toBrowser(c, true)) })
    if (wanted.size)
      await browser.root('Storage.setCookies', {
        cookies: [...wanted.values()].map((c) => toBrowser(c)),
      })
    // The browser drops a cookie it does not like and says nothing.
    const got = new Map((await cookies(recipe)).map((c) => [cookieKey(c), c]))
    const like = (c?: JarCookie) =>
      c && JSON.stringify([c.value, c.secure, c.http_only, c.same_site, c.expires_at_ms === undefined])
    if (got.size !== wanted.size || [...wanted].some(([k, c]) => like(got.get(k)) !== like(c)))
      throw new Failed('mismatch')
    for (const origin of recipe.origins) {
      const named = at(recipe, origin)
      if (!some(named)) continue
      const held = ofOrigin(items, origin)
      await tab.visit(origin)
      let said = (await tab.run(writeStorage, named, held)) as { code?: string }
      if (said.code === 'no_store') {
        const stores = held.indexed_db.map(({ database, store }) => ({ database, store }))
        if (!(await tab.prime(origin, async () => (await tab.run(hasStores, stores)) === true)))
          throw new Failed('no_store')
        await tab.visit(origin)
        said = (await tab.run(writeStorage, named, held)) as { code?: string }
      }
      if (said.code) throw new Failed(said.code)
      const back = (await tab.run(readStorage, named)) as Held | { code: string }
      if ('code' in back || canon(back) !== canon(held)) throw new Failed('mismatch')
    }
  }

  return {
    // For cdp.ts's list of tabs: true if this target is ours. One that might be
    // is held until that is known, then given to `keep` if it is not.
    owns(targetId: string, opener: string | undefined, keep: () => void) {
      if (own.has(targetId)) return true
      if (!making || opener) return false
      making.push({ targetId, keep })
      return true
    },
    has: (targetId: string) => own.has(targetId),
    leaving: (targetId?: string) => leaving.has(targetId!),
    gone: (targetId: string) => own.delete(targetId),
    async run(ask: Ask): Promise<Told> {
      const { id, op, recipe } = ask
      let tab: Awaited<ReturnType<typeof open>> | undefined
      try {
        tab = await open()
        if (op === 'check') return { id, state: await tab.check(recipe) }
        if (op === 'read') return { id, items: await read(tab, recipe) }
        if (op === 'load' && ask.items) {
          const back = await leave(recipe, Object.values(ask.items).some((held) => held.length))
          try {
            await load(tab, recipe, ask.items)
          } finally {
            await back()
          }
          return { id, loaded: true }
        }
        return { id, error: 'failed' }
      } catch (e) {
        return { id, error: e instanceof Failed ? e.message : 'failed' }
      } finally {
        await tab?.close()
      }
    },
  }
}

async function hasStores(stores: { database: string; store: string }[]) {
  const names = new Set((await indexedDB.databases()).map((d) => d.name))
  for (const { database, store } of stores) {
    if (!names.has(database)) return false
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open(database)
      r.onsuccess = () => resolve(r.result)
      r.onerror = r.onblocked = () => reject(r.error)
    })
    const has = db.objectStoreNames.contains(store)
    db.close()
    if (!has) return false
  }
  return true
}
