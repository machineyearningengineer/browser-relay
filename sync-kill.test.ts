// A host whose browser dies, whole or in part, soon after a login changed
// (written.ts, `Logins::reopen`): the login from before never comes back.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { logins } from './logins.js'
import { removeSynced } from './sync.js'
import { syncBench, until } from './testing-sync.js'
import { testLogin } from './testsites.js'

test('no browser that dies brings an old login back', { timeout: 90000 }, async (t) => {
  const b = await syncBench(t)
  const { dir, site, recipe, mine, host, page, shop, status, press, stored, restart, killHost } = b
  await b.pair()
  await until('the host’s word', async () => (await status()).contacted)

  // Chrome writes to disk late, local storage above all, so one that is killed
  // comes back with some of the login from before.
  const replace = async (who: string) => {
    site.sessions.set(who, who)
    const { cookies, local_storage, indexed_db, opfs } = testLogin(recipe, who)
    assert.ok('loaded' in (await logins(mine).run({ id: 1, op: 'load', recipe, items: { cookies, local_storage, indexed_db, opfs } })))
    await status('sync')
    await page('location.reload()')
    await until(who + ' there', async () => {
      // The first is chosen by hand, and it asks only if the host is signed in.
      await press('Sync this login').catch(() => false)
      await press('Send this one instead').catch(() => false)
      return (await host()).includes(who + '-local')
    })
  }
  // Starts the host again: only `now` may be there, or nobody.
  const comesBack = async (now: string, old: string) => {
    const from = site.requests.length
    await restart()
    const tree = await until('the host as it was', async () => {
      const tree = await host()
      return (now ? tree.includes(now + '-local') : /Signed out/.test(tree)) && tree
    })
    assert.ok(!tree.includes(old), tree)
    assert.ok(site.requests.slice(from).every((r) => !r.cookie.includes(old)))
  }
  // Chrome keeps cookies and local storage in a process each, and starts one
  // that dies again with what is on disk, while it goes on itself.
  for (const [part, before, after] of [
    ['network.mojom.NetworkService', 'hal', 'ivy'],
    ['storage.mojom.StorageService', 'jon', 'kim'],
  ] as const) {
    const killPart = async (old: string) => {
      const pids = execFileSync('ps', ['-ww', '-eo', 'pid,args'], { encoding: 'utf8' })
        .split('\n')
        .filter((l) => l.includes(part) && l.includes(dir))
        .map((l) => parseInt(l))
      assert.equal(pids.length, 1)
      // A page that would show the old login as soon as it is back.
      await b.agent.act(await b.agent.inspect(), 'goto', { url: site.origin + '/busy' })
      let over = false
      const ended = b.ended.then(() => (over = true))
      const from = site.requests.length
      process.kill(pids[0]!, 'SIGKILL')
      // An agent looks all the time until the session ends.
      let looks = 0
      for (const end = Date.now() + 8000; !over; ) {
        assert.ok(Date.now() < end, 'The host went on without it')
        const look = await b.agent.inspect().catch(() => undefined)
        if (look?.tree) {
          looks++
          assert.ok(!look.tree.includes(old), look.tree)
        }
        await new Promise((r) => setTimeout(r, 5))
      }
      await ended
      b.wasKilled()
      t.diagnostic(`${part}: the agent looked ${looks} times, and the site heard of ${old} ${site.requests.slice(from).filter((r) => r.cookie.includes(old)).length} times`)
      assert.match(readFileSync(join(dir, 'sync.json'), 'utf8'), /"unwritten": true/)
    }
    await t.test(`a login that was replaced stays so when only ${part} dies`, async () => {
      await replace(before)
      await restart()
      assert.ok((await host()).includes(before + '-local'))
      await replace(after)
      await killPart(before)
      await comesBack(after, before)
    })
    await t.test(`a login that was deleted stays so when only ${part} dies`, async () => {
      await restart()
      assert.ok((await host()).includes(after + '-local'))
      await shop(`location.href = '/leave'`)
      await until('no login on the host', () => !stored()?.stored && !stored()?.deleting)
      // The site's own word would do for that, so it says they are signed in still.
      site.sessions.set(after, after)
      await killPart(after)
      await comesBack('', after)
    })
  }

  await t.test('a login that was replaced stays so when the browser is killed at once', async () => {
    await replace('gwen')
    // Closing writes gwen's to disk.
    await restart()
    assert.match(await host(), /gwen-local/)
    await replace('fay')
    await killHost()
    await comesBack('fay', 'gwen')
  })

  await t.test('a login that was deleted stays so when the browser is killed at once', async () => {
    await restart()
    assert.ok((await host()).includes('fay-local'))
    assert.equal(await removeSynced(dir, 'all', () => {}), 1)
    assert.match(await host(), /Signed out/)
    await killHost()
    await comesBack('', 'fay')
  })
})
