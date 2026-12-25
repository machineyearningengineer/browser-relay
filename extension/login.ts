// Reads one site's login out of the person's own browser: the items its recipe
// names, never more (SEAM C2).
import type {
  JarContents,
  JarCookie,
  SiteRecipe,
} from '../seam/v1/ts/types.js'
import { checkLogin, readStorage, type Held } from '../storage.js'

export type Found =
  | { jar: JarContents }
  // Signed out, or nobody can say now.
  | { state: 'out' | 'unknown' }
  // Its storage can only be read in a tab of the site's, and none is open.
  | { state: 'needs_tab' }
  // It holds something that cannot be carried exactly.
  | { state: 'unsupported' }

/** The largest a sealed login may be before its 16-byte tag. */
export const JAR_BYTES = 512 * 1024 - 16

const SAME_SITE = {
  no_restriction: 'none',
  lax: 'lax',
  strict: 'strict',
  unspecified: 'unspecified',
} as const

function fromChrome(c: chrome.cookies.Cookie): JarCookie {
  const top = c.partitionKey?.topLevelSite
  return {
    name: c.name,
    value: c.value,
    domain: c.domain.replace(/^\./, ''),
    host_only: c.hostOnly,
    path: c.path,
    ...(top && {
      partition_key: {
        top_level_site: top,
        has_cross_site_ancestor: c.partitionKey!.hasCrossSiteAncestor ?? false,
      },
    }),
    ...(c.expirationDate !== undefined && {
      expires_at_ms: Math.floor(c.expirationDate * 1000),
    }),
    secure: c.secure,
    http_only: c.httpOnly,
    same_site: SAME_SITE[c.sameSite],
  }
}

/** Whether this is a cookie the recipe names. */
export const names = (recipe: SiteRecipe, cookie: chrome.cookies.Cookie) => {
  const c = fromChrome(cookie)
  return recipe.cookies.some(
    (s) =>
      s.name === c.name &&
      s.domain === c.domain &&
      s.host_only === c.host_only &&
      s.path === c.path &&
      s.partition_key?.top_level_site === c.partition_key?.top_level_site &&
      s.partition_key?.has_cross_site_ancestor ===
        c.partition_key?.has_cross_site_ancestor,
  )
}

async function cookies(recipe: SiteRecipe) {
  const found: JarCookie[] = []
  for (const name of new Set(recipe.cookies.map((c) => c.name)))
    for (const c of await chrome.cookies.getAll({ name, partitionKey: {} }))
      if (names(recipe, c)) found.push(fromChrome(c))
  return found
}

/** A tab that shows this origin, or a new one behind the others if allowed. */
async function tabAt(origin: string, open: boolean) {
  const { hostname } = new URL(origin)
  const showing = (t: chrome.tabs.Tab) =>
    t.status === 'complete' &&
    !t.discarded &&
    !t.frozen &&
    !!t.url &&
    new URL(t.url).origin === origin
  const tabs = await chrome.tabs.query({ url: `https://${hostname}/*` })
  const there = tabs.find(showing)
  if (there) return { id: there.id!, close: async () => {} }
  if (!open) return
  const { id } = await chrome.tabs.create({ url: origin + '/', active: false })
  const close = () => chrome.tabs.remove(id!).catch(() => {})
  for (let i = 0; i < 100; i++) {
    const tab = await chrome.tabs.get(id!).catch(() => undefined)
    if (!tab) return
    if (showing(tab)) return { id: id!, close }
    await new Promise((r) => setTimeout(r, 200))
  }
  await close()
}

/**
 * As the host asks (logins.ts), but Chrome hides where a redirect to another
 * site went and fails instead. One that fails so while the site itself does
 * answer with a redirect was sent away to sign in. A slow or broken page is not.
 */
async function signedIn(recipe: SiteRecipe) {
  const ask = () => checkLogin(recipe.logged_in)
  const state = await ask()
  if (state !== 'unknown') return state
  const sent = await fetch(recipe.logged_in.url, {
    credentials: 'include',
    cache: 'no-store',
    redirect: 'manual',
    signal: AbortSignal.timeout(6000),
  }).then(
    (r) => r.type === 'opaqueredirect',
    () => false,
  )
  const again = sent ? await ask() : state
  if (again !== 'unknown' || !sent) return again
  return fetch(recipe.logged_in.url, {
    credentials: 'include',
    cache: 'no-store',
    signal: AbortSignal.timeout(6000),
  }).then(
    () => 'unknown' as const,
    (e) => (e instanceof TypeError ? 'out' : 'unknown'),
  )
}

export async function readLogin(recipe: SiteRecipe, open: boolean): Promise<Found> {
  const jar: JarContents = {
    type: 'jar_contents',
    site: recipe.site,
    recipe_version: recipe.version,
    cookies: await cookies(recipe),
    local_storage: [],
    indexed_db: [],
    opfs: [],
  }
  let needsTab = false,
    bad: 'unsupported' | 'unknown' | undefined
  for (const origin of recipe.origins) {
    const at = <T extends { origin: string }>(items: T[]) =>
      items.filter((i) => i.origin === origin)
    const named = {
      local_storage: at(recipe.local_storage),
      indexed_db: at(recipe.indexed_db),
      opfs: at(recipe.opfs),
    }
    if (!Object.values(named).some((items) => items.length)) continue
    const tab = await tabAt(origin, open)
    if (!tab) {
      needsTab = true
      continue
    }
    try {
      // A tab that shows a dialog runs nothing until it is answered.
      const [ran] = await Promise.race([
        chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: readStorage,
          args: [named],
        }),
        new Promise<[]>((r) => setTimeout(() => r([]), 10000)),
      ])
      const held = ran?.result as Held | { code: string } | undefined
      if (!held || 'code' in held) {
        bad = held?.code === 'unsupported' ? 'unsupported' : 'unknown'
        continue
      }
      jar.local_storage.push(...held.local_storage)
      jar.indexed_db.push(...held.indexed_db)
      jar.opfs.push(...held.opfs)
    } catch {
      // The tab left or closed.
      bad = 'unknown'
    } finally {
      await tab.close()
    }
  }
  // Last, so what was read is a login that still worked after.
  const state = await signedIn(recipe)
  // A sign-out counts whatever could not be read.
  if (state === 'out') return { state }
  if (bad) return { state: bad }
  const empty = ![jar.cookies, jar.local_storage, jar.indexed_db, jar.opfs].some(
    (items) => items.length,
  )
  if (empty && !needsTab) return { state: 'out' }
  if (state === 'unknown') return { state }
  return needsTab ? { state: 'needs_tab' } : { jar }
}
