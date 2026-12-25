// Login sync end to end: a person's browser with the extension in it, and a
// host session's browser. A login goes from one to the other in every kind of
// storage, follows a sign-out, waits for a host that is away and leaves when
// its device is removed.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer, type AddressInfo } from 'node:net'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Status } from './extension/status.js'
import { logins } from './logins.js'
import { launch } from './pipe.js'
import { serve } from './relay.js'
import { connect } from './sdk.js'
import { removeSynced, sync, syncReport } from './sync.js'
import { grantTestAgent } from './testing.js'
import { chrome } from './probes.js'
import { startSites, testBrowser, testLogin, testRecipe } from './testsites.js'
import { viewer } from './view.js'

const until = async <T>(what: string, look: () => T | Promise<T>, ms = 20000): Promise<Exclude<NonNullable<T>, false>> => {
  for (const end = Date.now() + ms; ; ) {
    const got = await look()
    if (got) return got as any
    if (Date.now() > end) assert.fail('Never came: ' + what)
    await new Promise((r) => setTimeout(r, 100))
  }
}
// Every file below, but the browser's own profile, which holds its cookies.
function* files(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    const s = statSync(path)
    if (s.isDirectory()) {
      if (name !== 'profile') yield* files(path)
    } else if (s.isFile()) yield path
  }
}

test('a login follows its person to the host and back out', { timeout: 120000 }, async (t) => {
  const home = mkdtempSync('/tmp/br-sync-'),
    dir = join(home, '.browser-relay', 'main'),
    recipes = join(home, 'recipes'),
    built = join(home, 'extension')
  mkdirSync(dir, { recursive: true })
  mkdirSync(recipes)
  const site = await startSites(join(home, 'sites'))
  // It sends whoever is signed out to another site, where the extension may not
  // follow.
  const recipe = testRecipe(site.port)
  recipe.logged_in = { type: 'fetch', url: `${site.origin}/away`, status: [200] }
  writeFileSync(join(recipes, 'shop.json'), JSON.stringify(recipe))
  const old = { HOME: process.env.HOME, BROWSER_RELAY_RECIPES: process.env.BROWSER_RELAY_RECIPES, CREDENTIALS_DIRECTORY: process.env.CREDENTIALS_DIRECTORY }
  const stops: (() => unknown)[] = [() => site.close()]
  t.after(async () => {
    for (const stop of stops.reverse()) await stop()
    for (const [k, v] of Object.entries(old))
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    rmSync(home, { recursive: true, force: true })
  })
  const { extension } = await import(pathToFileURL(join(process.cwd(), '../scripts/extension.mjs')).href)
  await extension(built, { recipes, grant: true })

  // The host.
  process.env.BROWSER_RELAY_RECIPES = recipes
  // The key the service manager hands the service.
  process.env.CREDENTIALS_DIRECTORY = join(home, 'creds')
  mkdirSync(join(home, 'creds'))
  writeFileSync(join(home, 'creds', 'browser-relay-passwords'), 'k'.repeat(32), { mode: 0o600 })
  grantTestAgent(dirname(dir))
  mkdirSync(join(home, 'host'))
  let stopHost = await serve(dir, { executablePath: testBrowser(join(home, 'host')) })
  stops.push(() => stopHost())
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address() as AddressInfo
  await new Promise((r) => probe.close(r))
  let ui = await viewer(join(dir, 'viewer.sock'), undefined, { devices: dir, port })
  stops.push(() => ui.close())
  process.env.HOME = home
  let agent = await connect('main')
  stops.push(() => agent.close())
  const host = async (path = '/') => {
    // An agent waits while a login moves.
    const later = (e: Error) => {
      if (!/is being moved|still being deleted|Control changed|page changed/.test(e.message)) throw e
      return undefined
    }
    await until('the host’s browser', async () => {
      const seen = await agent.inspect().catch(later)
      return seen && agent.act(seen, 'goto', { url: site.origin + path }).then(() => true, later)
    })
    return until('the host’s page', async () => {
      const seen = await agent.inspect().catch(later)
      return seen && /Held/.test(seen.tree!) && !/"\.\.\."/.test(seen.tree!) && seen.tree
    })
  }

  // The host in a process of its own, as it ends with its browser.
  const pid = join(home, 'pid')
  const known = join(home, 'chrome')
  writeFileSync(known, `#!/bin/sh\necho $$ > '${pid}'\nexec '${chrome}' "$@"\n`, { mode: 0o700 })
  let killHost = async () => {}
  let killed = false
  const restart = async () => {
    ui.close()
    agent.close()
    await stopHost()
    // One that closed has written every change, so none is undone.
    if (!killed) assert.doesNotMatch(readFileSync(join(dir, 'sync.json'), 'utf8'), /"unwritten": true/)
    killed = false
    const options = JSON.stringify({ executablePath: testBrowser(join(home, 'host'), known) })
    const run = `import { serve } from './relay.js'
      const stop = await serve(${JSON.stringify(dir)}, ${options})
      process.stdin.on('end', () => stop().then(() => process.exit())).resume()
      console.log('up')`
    const child = spawn(process.execPath, ['--input-type=module', '-e', run], { stdio: ['pipe', 'pipe', 'inherit'] })
    const ended = once(child, 'exit')
    stopHost = async () => {
      child.stdin.end()
      await ended
    }
    killHost = async () => {
      process.kill(Number(readFileSync(pid, 'utf8')), 'SIGKILL')
      await ended
      killed = true
      assert.match(readFileSync(join(dir, 'sync.json'), 'utf8'), /"unwritten": true/)
    }
    await Promise.race([once(child.stdout, 'data'), ended.then(() => assert.fail('The host did not start'))])
    ui = await viewer(join(dir, 'viewer.sock'), undefined, { devices: dir, port })
    agent = await connect('main')
  }

  // The person's own browser.
  mkdirSync(join(home, 'device'))
  const mine = await launch(testBrowser(join(home, 'device'), undefined, built), join(home, 'device', 'profile'), false)
  stops.push(() => mine.close())
  const tab = async (url: string) => {
    const { targetId } = await mine.root('Target.createTarget', { url })
    const send = mine.session(await mine.attach(targetId))
    return async (expression: string) => {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true })
      if (r.exceptionDetails) assert.fail(r.exceptionDetails.exception?.description ?? 'The page threw')
      return r.result.value
    }
  }
  const worker = await until('the extension', async () =>
    (await mine.root('Target.getTargets')).targetInfos.find((x) => x.type === 'service_worker' && x.url.endsWith('/worker.js')),
  )
  const page = await tab(new URL('page.html', worker.url).href)
  await until('its page', () => page(`document.readyState === 'complete' && document.getElementById('state').textContent.length > 1`).catch(() => false))
  const status = (op = 'status'): Promise<Status> =>
    page(`chrome.runtime.sendMessage({ op: '${op}' }).then((r) => { if (r.error) throw Error(r.error); return r.ok })`)
  const press = (label: string) =>
    page(`(() => { const b = [...document.querySelectorAll('button')].find((b) => b.textContent === ${JSON.stringify(label)} && !b.disabled); b?.click(); return !!b })()`)
  const signIn = async (as: string) => {
    await shop(`location.href = '/enter?as=${as}'`)
    await until('signed in here', () => shop(`document.title === ${JSON.stringify(as)}`).catch(() => false))
  }
  const shop = await tab(site.origin)
  // Its other address keeps storage too, which only an open tab can read.
  await tab(site.origin.replace('shop.', 'app.shop.'))
  const stored = () => syncReport(dir)!.sites.find((s) => s.site === 'shop.test')

  await t.test('pairing takes the code the host shows', async () => {
    const said: string[] = []
    const paired = sync(dir, 'main', 'pair', { label: 'Laptop', origin: `http://127.0.0.1:${port}` }, { ask: async () => '', say: (line) => said.push(line) })
    const [, address, code] = await until('a code', () => /Address: (\S+)\n\s+Code:\s+(\d{6})/.exec(said.join('\n')))
    await page(`address.value = ${JSON.stringify(address)}; code.value = '${code}'; document.querySelector('#pair button').click()`)
    await paired
    assert.match(said.at(-1)!, /^Paired Laptop \([0-9a-f]{8}\)\. Choose the sites/)
    const s = await until('the host’s word', async () => {
      const s = await status()
      return s.contacted && s
    })
    assert.deepEqual([s.paired, s.member, s.on, s.sites.map((x) => [x.site, x.selected])], [true, true, true, [['shop.test', false]]])
  })

  const ann = testLogin(recipe, 'ann')
  await t.test('a login the person chooses signs the host in, by every kind of storage', async () => {
    assert.match(await host(), /Signed out/)
    await until('the site’s database', () => shop(`indexedDB.databases().then((d) => d.length > 0)`).catch(() => false))
    site.sessions.set('ann', 'Ann')
    const { cookies, local_storage, indexed_db, opfs } = ann
    assert.ok('loaded' in (await logins(mine).run({ id: 1, op: 'load', recipe, items: { cookies, local_storage, indexed_db, opfs } })))
    assert.equal(stored(), undefined)
    await until('its button', () => press('Sync this login'))
    await until('the login on the host', () => stored()?.stored && !stored()?.moving)
    const tree = await host()
    assert.match(tree, /Ann/)
    for (const held of ['ann-local', 'ann-idb', 'ann-user', Buffer.from('ann-opfs\0\xff', 'latin1').toString('base64')])
      assert.ok(tree.includes(held), held)
    const from = site.requests.length
    await agent.act(await agent.inspect(), 'goto', { url: site.origin + '/nest' })
    const echo = await until('the nested page', () => site.requests.slice(from).find((r) => r.path === '/echo'))
    assert.match(echo.cookie, /part=ann-third/)
    const nest = site.requests.slice(from).find((r) => r.path === '/nest')!
    assert.match(nest.cookie, /wide=ann-wide/)
    assert.match(nest.cookie, /part=ann-first/)
    // The host's word that it has it, not only that it began.
    await until('it says so', async () => (await status('sync')).sites[0]!.note === 'synced')
  })

  await t.test('no file of either side holds it in the clear', () => {
    for (const root of [dir, join(home, 'device', 'profile', 'Default', 'Local Extension Settings')])
      for (const file of files(root)) assert.ok(!readFileSync(file).includes('ann-'), file)
  })

  await t.test('signing out here signs out there', async () => {
    await shop(`location.href = '/leave'`)
    await until('no login on the host', () => !stored()?.stored && !stored()?.deleting)
    // The site's own word would do for that, so it says ann is signed in still.
    site.sessions.set('ann', 'Ann')
    assert.match(await host(), /Signed out/)
  })

  await t.test('a login waits for a host that is away', async () => {
    ui.close()
    await signIn('bob')
    await until('it waits', async () => (await status()).sites[0]!.waits)
    await until('it says why', async () => /does not answer/.test((await status()).problem))
    ui = await viewer(join(dir, 'viewer.sock'), undefined, { devices: dir, port })
    await status('sync')
    await until('the login on the host', () => stored()?.stored && !stored()?.moving)
    assert.match(await host(), /bob/)
  })

  await t.test('the host’s own sign-in stays unless the person says so', async () => {
    await host('/enter?as=dora')
    await signIn('carol')
    await status('sync')
    assert.match(await host(), /dora/)
    await page('location.reload()')
    await until('the question', () => press('Send this one instead').catch(() => false))
    await until('carol there', async () => /carol/.test(await host()))
  })

  await t.test('signing out here signs out there while sync is off too', async () => {
    const turn = (what: string) => sync(dir, 'main', what, {}, { ask: async () => '', say: () => {} })
    await turn('off')
    assert.equal((await status('sync')).on, false)
    assert.match(await host(), /carol/)
    await shop(`location.href = '/leave'`)
    await until('no login on the host', () => !stored()?.stored && !stored()?.deleting)
    site.sessions.set('carol', 'carol')
    assert.match(await host(), /Signed out/)
    await turn('on')
    await signIn('erin')
    assert.equal((await status('sync')).on, true)
    await page('location.reload()')
    await until('its button', () => press('Sync this login').catch(() => false))
    await until('erin there', async () => /erin/.test(await host()))
  })

  // Chrome writes to disk late, local storage above all, so one that is killed
  // comes back with some of the login from before.
  const replace = async (who: string) => {
    site.sessions.set(who, who)
    const { cookies, local_storage, indexed_db, opfs } = testLogin(recipe, who)
    assert.ok('loaded' in (await logins(mine).run({ id: 1, op: 'load', recipe, items: { cookies, local_storage, indexed_db, opfs } })))
    await status('sync')
    await page('location.reload()')
    await until('the question', () => press('Send this one instead').catch(() => false))
    await until(who + ' there', async () => (await host()).includes(who + '-local'))
  }
  await t.test('a login that was replaced stays so when the browser is killed at once', async () => {
    await replace('gwen')
    // Closing writes gwen's to disk.
    await restart()
    assert.match(await host(), /gwen-local/)
    await replace('fay')
    await killHost()
    const from = site.requests.length
    await restart()
    assert.doesNotMatch(await until('fay again', async () => {
      const tree = await host()
      return /fay-local/.test(tree) && tree
    }), /gwen/)
    assert.ok(site.requests.slice(from).every((r) => !r.cookie.includes('gwen')))
  })

  await t.test('removing the device signs the host out, and it is told', async () => {
    await restart()
    assert.match(await host(), /fay-local/)
    const said: string[] = []
    assert.equal(await removeSynced(dir, 'all', (line) => said.push(line)), 1)
    assert.match(said[0]!, /Removed Laptop/)
    assert.match(await host(), /Signed out/)
    const s = await status('sync')
    assert.deepEqual([s.removed, s.paired], [true, false])
    await page('location.reload()')
    await until('its page says so', () => page(`/was removed on the browser host/.test(document.body.textContent)`).catch(() => false))
  })

  await t.test('a login that was deleted stays so when the browser is killed at once', async () => {
    await killHost()
    const from = site.requests.length
    await restart()
    const tree = await host()
    assert.match(tree, /Signed out/)
    assert.doesNotMatch(tree, /fay/)
    assert.ok(site.requests.slice(from).every((r) => !r.cookie.includes('fay')))
  })
})
