// Tests only, never packaged: made-up HTTPS sites that sign a person in every
// way a recipe can carry (SEAM C2), on one server. Any `*.test` name is a site.
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import type { JarContents, SiteRecipe } from './seam/v1/ts/types.js'
import { chrome } from './probes.js'

export interface Site {
  // Sessions the site knows: a login's value, and whose it is.
  sessions: Map<string, string>
  requests: { host: string; path: string; cookie: string }[]
  // 0: as normal. Else the status every page answers.
  broken: number
}

/** A browser that finds every `*.test` name on this machine and takes the test's certificate. */
export function testBrowser(dir: string, executable = chrome, extension?: string) {
  const file = join(dir, 'chrome-for-test')
  writeFileSync(
    file,
    `#!/bin/sh\nexec '${executable}' --ignore-certificate-errors --host-resolver-rules='MAP *.test 127.0.0.1'${extension ? ` --load-extension='${extension}'` : ''} "$@"\n`,
  )
  chmodSync(file, 0o700)
  return file
}

// Its page makes the database, as a real site's does, and says who is signed in
// by asking the server. It shows what each kind of storage holds.
const page = `<!doctype html><title>Shop</title><p id=who>...</p><p id=held></p><script>
const open = () => new Promise((ok, no) => {
  const r = indexedDB.open('auth', 3)
  r.onupgradeneeded = () => {
    r.result.createObjectStore('tokens')
    r.result.createObjectStore('users', { keyPath: 'user.id' })
  }
  r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error)
})
const get = (db, store, key) => new Promise((ok) => {
  const r = db.transaction(store).objectStore(store).get(key)
  r.onsuccess = () => ok(r.result)
})
const file = async () => {
  const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('keys')
  return btoa(String.fromCharCode(...new Uint8Array(await (await (await dir.getFileHandle('device')).getFile()).arrayBuffer())))
}
open().then(async (db) => {
  const held = [localStorage.token, await get(db, 'tokens', 'access'), await get(db, 'users', 7), await file().catch(() => null)]
  db.close()
  document.getElementById('held').textContent = 'Held ' + JSON.stringify(held)
})
fetch('/me', { cache: 'no-store' }).then(async (r) => { document.title = who.textContent = r.ok && !r.redirected ? await r.text() : 'Signed out' })
</script>`

// The same, asking who is signed in all the time and loading itself again.
const busy = page.replace('</script>', `setInterval(() => fetch('/me', { cache: 'no-store' }).then(async (r) => { who.textContent = r.ok && !r.redirected ? await r.text() : 'Signed out' }), 20)
setTimeout(() => location.reload(), 400)
</script>`)

// The same, asking before it is left once it has been used.
const asks = page + `<button>Use</button>
<button onclick="setInterval(() => navigator.sendBeacon(confirm('words of the page') ? '/yes' : '/no'), 50)">Keep asking</button>
<script>onbeforeunload = (e) => e.preventDefault()</script>`

export async function startSites(dir: string) {
  mkdirSync(dir, { recursive: true })
  const keyFile = join(dir, 'key.pem'),
    certFile = join(dir, 'cert.pem')
  execFileSync(
    'openssl',
    ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', '/CN=shop.test', '-keyout', keyFile, '-out', certFile],
    { stdio: 'ignore' },
  )
  const site: Site = { sessions: new Map(), requests: [], broken: 0 }
  const server = createServer(
    { key: readFileSync(keyFile), cert: readFileSync(certFile) },
    (req, res) => {
      const url = new URL(req.url!, 'https://x')
      const cookie = req.headers.cookie ?? ''
      site.requests.push({ host: req.headers.host!, path: url.pathname, cookie })
      if (site.broken) return void res.writeHead(site.broken).end()
      const sid = /(?:^|; )__Host-sid=([^;]*)/.exec(cookie)?.[1]
      const who = sid && site.sessions.get(sid)
      if (url.pathname === '/me')
        return void (who
          ? res.writeHead(200, { 'Content-Type': 'text/plain' }).end(who)
          : res.writeHead(302, { Location: '/login' }).end())
      if (url.pathname === '/away')
        return void (who
          ? res.writeHead(200).end(who)
          : res.writeHead(302, { Location: `https://sign-in.test:${port}/` }).end())
      if (url.pathname === '/leave') {
        site.sessions.delete(sid ?? '')
        return void res
          .writeHead(302, { 'Set-Cookie': '__Host-sid=; Path=/; Secure; HttpOnly; Max-Age=0', Location: '/' })
          .end()
      }
      // The site inside another site inside itself, for a third-party cookie.
      const inner = { '/nest': `https://other.test:${port}/nest2`, '/nest2': `https://shop.test:${port}/echo` }[url.pathname]
      if (inner)
        return void res
          .writeHead(200, { 'Content-Type': 'text/html' })
          .end(`<title>Nest</title><iframe src="${inner}"></iframe>`)
      // As a real sign-in would, for a person's own browser.
      if (url.pathname === '/enter') {
        const value = url.searchParams.get('as')!
        site.sessions.set(value, value)
        return void res
          .writeHead(302, { 'Set-Cookie': `__Host-sid=${value}; Path=/; Secure; HttpOnly; Max-Age=86400`, Location: '/' })
          .end()
      }
      res.writeHead(200, { 'Content-Type': 'text/html' }).end(url.pathname === '/busy' ? busy : url.pathname === '/asks' ? asks : page)
    },
  ).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = (server.address() as AddressInfo).port
  return Object.assign(site, {
    port,
    origin: `https://shop.test:${port}`,
    close: () => {
      server.closeAllConnections()
      server.close()
    },
  })
}

/** What a test's site is signed in by: one of each kind a recipe can name. */
export function testRecipe(port: number, site = 'shop.test'): SiteRecipe {
  const origin = `https://${site}:${port}`,
    app = `https://app.${site}:${port}`
  return {
    type: 'site_recipe',
    site,
    version: 1,
    origins: [origin, app],
    cookies: [
      { name: '__Host-sid', domain: site, host_only: true, path: '/' },
      { name: 'wide', domain: site, host_only: false, path: '/' },
      { name: 'part', domain: site, host_only: true, path: '/', partition_key: { top_level_site: `https://${site}`, has_cross_site_ancestor: false } },
      { name: 'part', domain: site, host_only: true, path: '/', partition_key: { top_level_site: `https://${site}`, has_cross_site_ancestor: true } },
    ],
    local_storage: [
      { origin, key: 'token' },
      { origin: app, key: 'token' },
    ],
    indexed_db: [
      { origin, database: 'auth', store: 'tokens', key: '"access"' },
      { origin, database: 'auth', store: 'users', key: '7' },
    ],
    opfs: [{ origin, path: '/keys/device' }],
    logged_in: { type: 'fetch', url: `${origin}/me`, status: [200], signed_out_path: '/login' },
  } as unknown as SiteRecipe
}

/** A login the test's site takes, with every value marked by `as` so a test can tell whose is where. */
export function testLogin(recipe: SiteRecipe, as: string) {
  const [origin, app] = recipe.origins as string[]
  const year = Math.floor(Date.now() / 1000) * 1000 + 30 * 86400_000
  const [sid, wide, first, third] = recipe.cookies
  return {
    type: 'jar_contents',
    site: recipe.site,
    recipe_version: recipe.version,
    cookies: [
      { ...sid, value: as, expires_at_ms: year, secure: true, http_only: true, same_site: 'lax' },
      { ...wide, value: `${as}-wide`, secure: false, http_only: false, same_site: 'unspecified' },
      { ...first, value: `${as}-first`, expires_at_ms: year, secure: true, http_only: true, same_site: 'none' },
      { ...third, value: `${as}-third`, expires_at_ms: year, secure: true, http_only: true, same_site: 'none' },
    ],
    local_storage: [
      { origin, key: 'token', value: `${as}-local "é\u2028` },
      { origin: app, key: 'token', value: `${as}-app` },
    ],
    indexed_db: [
      { origin, database: 'auth', store: 'tokens', key: '"access"', value: JSON.stringify({ token: `${as}-idb`, n: [1, -2, null, true] }) },
      { origin, database: 'auth', store: 'users', key: '7', value: JSON.stringify({ user: { id: 7, name: `${as}-user` } }) },
    ],
    opfs: [{ origin, path: '/keys/device', content: Buffer.from(`${as}-opfs\0\xff`, 'latin1').toString('base64url') }],
  } as unknown as JarContents
}
