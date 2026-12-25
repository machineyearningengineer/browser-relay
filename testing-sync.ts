// Tests only, never packaged: a person's browser with the login sync extension
// in it, and a host session's browser, for login sync end to end.
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
import { sync, syncReport } from './sync.js'
import { grantTestAgent } from './testing.js'
import { chrome } from './probes.js'
import { startSites, testBrowser, testLogin, testRecipe } from './testsites.js'
import { viewer } from './view.js'

export const until = async <T>(what: string, look: () => T | Promise<T>, ms = 20000): Promise<Exclude<NonNullable<T>, false>> => {
  for (const end = Date.now() + ms; ; ) {
    const got = await look()
    if (got) return got as any
    if (Date.now() > end) assert.fail('Never came: ' + what)
    await new Promise((r) => setTimeout(r, 100))
  }
}

/** Two browsers, not paired yet. `restart` puts the host in its own process, which can then be killed. */
export async function syncBench(t: TestContext) {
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
  let hostEnded: Promise<unknown> = Promise.resolve()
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
    const ended = (hostEnded = once(child, 'exit'))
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
  /** Sends this login over the host's. The button's name depends on whether the host said it kept its own. */
  const sendInstead = async () => (await press('Send this one instead')) || press('Replace it')
  const signIn = async (as: string) => {
    await shop(`location.href = '/enter?as=${as}'`)
    await until('signed in here', () => shop(`document.title === ${JSON.stringify(as)}`).catch(() => false))
  }
  const shop = await tab(site.origin)
  // Its other address keeps storage too, which only an open tab can read.
  await tab(site.origin.replace('shop.', 'app.shop.'))
  const stored = () => syncReport(dir)!.sites.find((s) => s.site === 'shop.test')

  /** Pairs the two, and returns what the host's person was told. */
  const pair = async () => {
    const said: string[] = []
    const paired = sync(dir, 'main', 'pair', { label: 'Laptop', origin: `http://127.0.0.1:${port}` }, { ask: async () => '', say: (line) => said.push(line) })
    const [, address, code] = await until('a code', () => /Address: (\S+)\n\s+Code:\s+(\d{6})/.exec(said.join('\n')))
    await page(`address.value = ${JSON.stringify(address)}; code.value = '${code}'; document.querySelector('#pair button').click()`)
    await paired
    return said
  }
  return {
    home, dir, port, site, recipe, mine, host, page, shop, status, press, sendInstead, signIn, stored, pair, restart,
    get agent() { return agent },
    /** Ends with the host, if it is in its own process. */
    get ended() { return hostEnded },
    /** Asks it to stop. `restart` starts it again. */
    stopHost: () => stopHost(),
    killHost: () => killHost(),
    /** The host was made to end, not asked. */
    wasKilled: () => (killed = true),
    away: () => ui.close(),
    async back() { ui = await viewer(join(dir, 'viewer.sock'), undefined, { devices: dir, port }) },
  }
}
