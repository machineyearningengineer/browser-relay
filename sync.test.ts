// Login sync end to end: a person's browser with the extension in it, and a
// host session's browser. A login goes from one to the other in every kind of
// storage, follows a sign-out, waits for a host that is away and leaves when
// its device is removed.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { logins } from './logins.js'
import { removeSynced, sync, syncLines, syncReport } from './sync.js'
import { syncBench, until } from './testing-sync.js'
import { testLogin } from './testsites.js'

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

test('a login follows its person to the host and back out', { timeout: 60000 }, async (t) => {
  const b = await syncBench(t)
  const { home, dir, site, recipe, mine, host, page, shop, status, press, sendInstead, signIn, stored } = b

  let key: RegExp | undefined
  await t.test('pairing takes the code the host shows', async () => {
    const said = await b.pair()
    assert.match(said.at(-1)!, /^Paired Laptop \([0-9a-f]{8}\)\. Choose the sites/)
    // Its full key ID is there to copy, for latch.
    const [laptop] = syncReport(dir)!.devices
    assert.match(laptop!.key!, /^[\w-]{43}$/)
    assert.equal(Buffer.from(laptop!.key!, 'base64url').toString('hex').slice(0, 8), laptop!.id)
    const line = (state: string) => new RegExp(`^${laptop!.id}  Laptop  ${state} .*  key ID ${laptop!.key}$`)
    assert.ok(syncLines(syncReport(dir)!).some((l) => line('paired').test(l) && l.includes('  allowed  ')))
    key = line('removed')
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
    await b.agent.act(await b.agent.inspect(), 'goto', { url: site.origin + '/nest' })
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
    b.away()
    await signIn('bob')
    await until('it waits', async () => (await status()).sites[0]!.waits)
    await until('it says why', async () => /does not answer/.test((await status()).problem))
    await b.back()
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
    await until('the question', () => sendInstead().catch(() => false))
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

  await t.test('removing the device signs the host out, and it is told', async () => {
    const said: string[] = []
    assert.equal(await removeSynced(dir, 'all', (line) => said.push(line)), 1)
    assert.match(said[0]!, /Removed Laptop/)
    assert.deepEqual(syncReport(dir)!.devices, [])
    assert.ok(syncLines(syncReport(dir)!).some((l) => key!.test(l)))
    assert.match(await host(), /Signed out/)
    const s = await status('sync')
    assert.deepEqual([s.removed, s.paired], [true, false])
    await page('location.reload()')
    await until('its page says so', () => page(`/was removed on the browser host/.test(document.body.textContent)`).catch(() => false))
  })
})

test('with latch gone, a device sees no site until it pairs again (#169)', { timeout: 60000 }, async (t) => {
  const b = await syncBench(t)
  await b.pair()
  await until('its button', () => b.press('Sync this login'))
  await until('the choice on the host', () => b.stored()?.selected)
  // As if latch had let it in, and was switched off while the host was off.
  await b.stopHost()
  const file = join(b.dir, 'sync.json')
  const kept = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(kept.provider, '')
  writeFileSync(file, JSON.stringify({ ...kept, provider: 'latch-key', host: 'host-key' }))
  await b.restart()
  const s = await b.status('sync')
  assert.deepEqual([s.paired, s.contacted, s.member], [true, true, false])
  assert.ok(s.sites.every((x) => !x.there), 'the host named no site')
  assert.match(syncLines(syncReport(b.dir)!).join('\n'), /Laptop .* has to pair again/)
  const seen = () => b.page(`[document.getElementById('state').textContent, document.getElementById('sites').childElementCount]`)
  await b.page('location.reload()')
  await until('its page to say so', async () => {
    const [said, rows] = await seen().catch(() => ['', -1])
    return /pair again/.test(said) && rows === 0
  })
  await b.status('unpair')
  await b.page('location.reload()')
  await until('the form', () => b.page(`document.readyState === 'complete' && !document.getElementById('pair').hidden`).catch(() => false))
  await b.pair()
  await until('its sites', async () => (await b.status()).member && (await seen())[1] === 1)
})
