// A site's login goes into the host's browser and comes out of it whole, for
// every kind of storage a recipe can name.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { logins, type Items, type Told } from './logins.js'
import { launch } from './pipe.js'
import { startSites, testBrowser, testLogin, testRecipe } from './testsites.js'

const items = ({ cookies, local_storage, indexed_db, opfs }: any): Items => ({ cookies, local_storage, indexed_db, opfs })
const sorted = (i: Items) =>
  Object.fromEntries(
    Object.entries(i).map(([k, v]) => [k, (v as object[]).map((x) => JSON.stringify(Object.entries(x).sort())).sort()]),
  )
const none = items({ cookies: [], local_storage: [], indexed_db: [], opfs: [] })

test('a login moves in and out by every kind of storage', { timeout: 60000 }, async (t) => {
  const dir = mkdtempSync('/tmp/br-logins-')
  const site = await startSites(dir)
  const browser = await launch(testBrowser(dir), join(dir, 'browser'), false)
  t.after(async () => {
    await browser.close()
    site.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const hidden = logins(browser)
  let id = 0
  const ask = (op: 'check' | 'read' | 'load', recipe: any, held?: Items): Promise<Told> =>
    hidden.run({ id: ++id, op, recipe, ...(held && { items: held }) })
  const recipe = testRecipe(site.port)
  const ann = items(testLogin(recipe, 'ann')),
    bob = items(testLogin(recipe, 'bob'))
  site.sessions.set('ann', 'Ann').set('bob', 'Bob')

  await t.test('nothing is there at first', async () => {
    assert.deepEqual(await ask('read', recipe), { id, items: none })
    assert.deepEqual(await ask('check', recipe), { id, state: 'out' })
    // Reading ran nothing of the site's: only the check reached it.
    assert.deepEqual([...new Set(site.requests.map((r) => r.path))], ['/me', '/login'])
  })
  await t.test('every item reads back as it was sent', async () => {
    assert.deepEqual(await ask('load', recipe, ann), { id, loaded: true })
    const read = await ask('read', recipe)
    assert.ok('items' in read)
    assert.deepEqual(sorted(read.items), sorted(ann))
    assert.deepEqual(await ask('check', recipe), { id, state: 'in' })
  })
  await t.test('another login replaces it whole', async () => {
    assert.deepEqual(await ask('load', recipe, { ...bob, opfs: [], local_storage: bob.local_storage.slice(1) }), { id, loaded: true })
    const read = await ask('read', recipe)
    assert.ok('items' in read)
    assert.ok(!JSON.stringify(read.items).includes('ann'))
    assert.deepEqual([read.items.opfs.length, read.items.local_storage.length], [0, 1])
  })
  await t.test('what the recipe does not name stays', async () => {
    await browser.root('Storage.setCookies', { cookies: [{ name: 'basket', value: '3', url: site.origin }] })
    assert.deepEqual(await ask('load', recipe, none), { id, loaded: true })
    assert.deepEqual(await ask('read', recipe), { id, items: none })
    assert.deepEqual((await browser.root('Storage.getCookies')).cookies.map((c) => c.name), ['basket'])
  })
  await t.test('a site that does not answer says nothing about the login', async () => {
    await ask('load', recipe, ann)
    for (const status of [500, 503, 429]) {
      site.broken = status
      assert.deepEqual(await ask('check', recipe), { id, state: 'unknown' })
    }
    site.broken = 0
    assert.deepEqual(await ask('check', recipe), { id, state: 'in' })
  })
  await t.test('being sent to a sign-in page elsewhere is signed out', async () => {
    const away = { ...recipe, logged_in: { type: 'fetch', url: `${site.origin}/away`, status: [200] } }
    assert.deepEqual(await ask('check', away), { id, state: 'in' })
    site.sessions.clear()
    const before = site.requests.length
    assert.deepEqual(await ask('check', away), { id, state: 'out' })
    assert.ok(site.requests.slice(before).every((r) => r.host === `shop.test:${site.port}`))
  })
  await t.test('a record under another key is refused', async () => {
    const wrong = { ...ann, indexed_db: ann.indexed_db.map((r) => (r.store === 'users' ? { ...r, value: '{"user":{"id":8}}' } : r)) }
    assert.deepEqual(await ask('load', recipe, wrong as Items), { id, error: 'bad_key' })
  })
  await t.test('no page that is open keeps the login before', async () => {
    site.sessions.set('ann', 'Ann').set('bob', 'Bob')
    assert.ok('loaded' in (await ask('load', recipe, ann)))
    const { targetId } = await browser.root('Target.createTarget', { url: site.origin })
    const send = browser.session(await browser.attach(targetId))
    const run = async (expression: string) =>
      (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result.value
    const shows = async (who: string) => {
      for (let i = 0; (await run('document.title').catch(() => '')) !== who; i++) {
        assert.ok(i < 100, 'Never showed ' + who)
        await new Promise((r) => setTimeout(r, 50))
      }
    }
    await shows('Ann')
    // Held in memory, and written back all the time.
    await run(`history.pushState(0, '', '/app'); window.mine = localStorage.token; setInterval(() => (localStorage.token = mine), 1); onbeforeunload = (e) => e.preventDefault()`)
    assert.ok('loaded' in (await ask('load', recipe, bob)))
    assert.deepEqual(await ask('read', recipe), { id, items: bob })
    await shows('Bob')
    // At its front, as the address it was at may be one that signs out.
    assert.equal(await run('location.pathname + typeof mine'), '/undefined')
    // The page before this one is empty, so going back shows nothing of Ann's.
    const { entries } = await send('Page.getNavigationHistory')
    assert.deepEqual(entries.map((e) => new URL(e.url).pathname), ['blank', '/'])
    await browser.root('Target.closeTarget', { targetId })
  })
  await t.test('a page that does not let go does not keep the login', async () => {
    for (const stuck of ['alert(1)', 'for (;;);']) {
      assert.ok('loaded' in (await ask('load', recipe, ann)))
      const { targetId } = await browser.root('Target.createTarget', { url: site.origin })
      const send = browser.session(await browser.attach(targetId))
      const title = async () =>
        (await send('Runtime.evaluate', { expression: 'document.title', returnByValue: true }).catch(() => undefined))?.result.value
      while ((await title()) !== 'Ann') await new Promise((r) => setTimeout(r, 50))
      // It is the only tab.
      for (const t of (await browser.root('Target.getTargets')).targetInfos)
        if (t.type === 'page' && t.targetId !== targetId) await browser.root('Target.closeTarget', { targetId: t.targetId })
      await send('Runtime.evaluate', { expression: `setTimeout(() => { ${stuck} })` })
      await new Promise((r) => setTimeout(r, 200))
      assert.deepEqual(await ask('load', recipe, none), { id, loaded: true })
      assert.deepEqual(await ask('read', recipe), { id, items: none })
    }
  })
  await t.test('its tab is gone and was never a page of an agent’s', async () => {
    const pages = async () =>
      (await browser.root('Target.getTargets')).targetInfos.filter((x) => x.type === 'page').map((x) => x.url)
    // Chrome answers a close before the tab is off its list.
    for (let i = 0; i < 100 && (await pages()).length > 1; i++) await new Promise((r) => setTimeout(r, 50))
    assert.deepEqual(await pages(), ['about:blank'])
  })
})
