import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { form } from './client.js'
import { lines as read } from './lines.js'
import { chrome } from './probes.js'
import { startSites, testBrowser, testLogin, testRecipe } from './testsites.js'

// In every dialog below, and never in an answer.
const TEXT = 'words of the page'
const pages: Record<string, string> = {
  '/': `<title>Start</title>
    <button style="position:fixed;left:0;top:0;width:200px;height:40px" onclick="document.title=confirm('${TEXT}')?'Deleted':'Kept'">Delete</button>
    <p style="height:60px"></p>
    <button onclick="alert('${TEXT}');document.title='Alerted'">Alert</button>
    <button onclick="document.title='Got '+prompt('${TEXT}','${TEXT}')">Prompt</button>
    <button onclick="setTimeout(()=>alert('${TEXT}'),3000)">Later</button>
    <button onclick="window.open('/tab')">Open late</button>
    <button onclick="window.open('/quiet','_blank','noopener')">Open</button>`,
  '/quiet': '<title>Quiet</title>',
  // Asks before it is left, once it has been used.
  '/form': `<title>Form</title><button>Use</button><a href="/">Leave</a>
    <button onclick="setTimeout(()=>location.href='/',3000)">Go soon</button>
    <script>onbeforeunload=(e)=>{e.preventDefault();return '${TEXT}'}</script>`,
  '/loading': `<title>Loading</title><script>alert('${TEXT}')</script><p>Loaded`,
  '/tab': `<title>Tab</title><script>setTimeout(()=>alert('${TEXT}'),3000)</script>`,
}
async function start(t: TestContext, env = {}, executable = chrome!) {
  const home = mkdtempSync('/tmp/br-dialog-')
  const site = createServer((req, res) =>
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(pages[req.url!] ?? ''),
  ).listen(0, '127.0.0.1')
  await once(site, 'listening')
  const { port } = site.address() as import('node:net').AddressInfo
  const driver = spawn(process.execPath, ['cdp.js', home, '', executable], {
    env: { ...process.env, HOME: home, ...env },
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  t.after(async () => {
    driver.stdin.end()
    if (driver.exitCode === null) await once(driver, 'exit')
    site.close()
    rmSync(home, { recursive: true, force: true })
  })
  const lines = read(driver.stdout)[Symbol.asyncIterator]()
  const say = (o: object) => driver.stdin.write(JSON.stringify(o) + '\n')
  // `decide` is the core's answer when an agent's action asks to go ahead.
  async function act(action: object, { human = false, decide = async () => ({ ok: true } as object) } = {}) {
    say({ action, human, judged: !human, operation: human ? undefined : 'op' })
    for (;;) {
      const { value, done } = await lines.next()
      assert.ok(!done, 'driver ended')
      assert.ok(!value.includes(TEXT), value)
      const v = JSON.parse(value)
      if (v.read) say({ read: v.read.map(() => true) })
      else if (v.dispatch) say({ dispatch: 'op', ...(await decide()) })
      else if (v.result || v.error) return v
    }
  }
  async function login(ask: object) {
    say({ login: ask })
    for (;;) {
      const { value, done } = await lines.next()
      assert.ok(!done, 'driver ended')
      const v = JSON.parse(value)
      if (v.login) return v.login
    }
  }
  const tree = async () => {
    const seen = await act({ op: 'inspect' })
    assert.ok(seen.result, JSON.stringify(seen))
    return seen.result.tree as string
  }
  const click = async (name: string) => {
    const selector = new RegExp(`(@e\\d+) (?:button|link) "${name}"`).exec(await tree())?.[1]
    assert.ok(selector, name)
    return act({ op: 'click', selector })
  }
  const goto = (path: string, options = {}) =>
    act({ op: 'goto', url: `http://127.0.0.1:${port}${path}` }, options)
  return { act, tree, click, goto, login }
}
const browser = { skip: !chrome, timeout: 60000 }

test('a dialog is closed and the agent hears which', browser, async (t) => {
  const { act, tree, click, goto } = await start(t)
  assert.ok((await goto('/')).result)
  for (const [name, effect, title] of [
    ['Delete', 'The page asked for confirmation. The answer was Cancel', 'Kept'],
    ['Alert', 'The page showed an alert, which was closed', 'Alerted'],
    ['Prompt', 'The page asked for text. The answer was Cancel', 'Got null'],
  ] as const) {
    const done = await click(name)
    assert.deepEqual(done, { result: { effect } })
    assert.match(await tree(), new RegExp(`RootWebArea "${title}"`))
  }
  // One that opens after its action has ended.
  assert.equal((await click('Later')).result?.effect, 'none')
  await delay(1500)
  assert.match(await tree(), /\nNote: The page showed an alert, which was closed\.\n$/)
  assert.doesNotMatch(await tree(), /Note:/)
  // While a page loads.
  const loaded = await goto('/loading')
  assert.equal(loaded.result?.effect, 'The page showed an alert, which was closed')
  // A person's click is not held up either, and is no news for the agent.
  assert.ok((await goto('/')).result)
  const point = await act({ op: 'point', x: 20, y: 20 }, { human: true })
  assert.deepEqual(point, { result: {} })
  const after = await tree()
  assert.match(after, /RootWebArea "Kept"/)
  assert.doesNotMatch(after, /Note:/)
})

test('a page that asks before it is left is left only by goto and back', browser, async (t) => {
  const { act, tree, click, goto } = await start(t)
  const used = async () => {
    assert.ok((await goto('/form')).result)
    assert.ok((await click('Use')).result)
  }
  const stayed = 'The page asked before leaving it. The answer was to stay'
  const left =
    'The page asked before leaving it. The answer was to leave, so unsaved changes may be lost'
  assert.ok((await goto('/')).result)
  await used()
  assert.equal((await click('Leave')).result?.effect, stayed)
  assert.match(await tree(), /RootWebArea "Form"/)
  assert.equal((await goto('/')).result?.effect, left)
  assert.match(await tree(), /RootWebArea "Start"/)
  await used()
  assert.equal((await act({ op: 'back' })).result?.effect, left)
  await delay(200)
  assert.match(await tree(), /RootWebArea "Start"/)
  // The page leaves by itself while the agent's goto waits to be allowed.
  await used()
  assert.ok((await click('Go soon')).result)
  const no = await goto('/loading', {
    decide: async () => {
      await delay(2000)
      return { ok: false, why: 'not now' }
    },
  })
  assert.equal(no.refused, 'not now')
  const after = await tree()
  assert.match(after, /RootWebArea "Form"/)
  assert.ok(after.endsWith(`Note: ${stayed}.\n`), after)
})

test('a dialog in a tab the agent changed to is closed too', browser, async (t) => {
  const { act, tree, click, goto } = await start(t)
  assert.ok((await goto('/')).result)
  assert.ok((await click('Open late')).result)
  assert.ok((await act({ op: 'tab', index: 1 })).result)
  await delay(3500)
  assert.match(await tree(), /RootWebArea "Tab"[^]*\nNote: The page showed an alert, which was closed\.\n$/)
  assert.ok((await act({ op: 'close', index: 1 })).result)
  assert.match(await tree(), /RootWebArea "Start"/)
})

test('fill_form keeps what each field was told', async () => {
  const effects = ['first', undefined, 'first', 'last']
  const fields = effects.map(() => ({ selector: 'input', text: '' }))
  let i = 0
  const call = async () => ({ mode: 'agent', effect: effects[i++] }) as never
  assert.equal((await form(call, 'e', 't', fields)).effect, 'first. last')
})

// Never opens a window on a desktop.
const window = { skip: !chrome || process.platform !== 'linux' || !process.env.DISPLAY, timeout: 60000 }
test('in a window a dialog is left open, and the agent hears why it cannot go on', window, async (t) => {
  const open = /^The page has a dialog open in the browser window\. A person must answer it there first\n?$/
  for (const from of ['click', 'load'])
    await t.test(from, async (t) => {
      const { act, click, goto } = await start(t, { BROWSER_RELAY_HEADED: '1' })
      if (from === 'click') assert.ok((await goto('/')).result)
      const began = Date.now()
      const stopped = await (from === 'click' ? click('Delete') : goto('/loading'))
      assert.match(stopped.reason, open)
      assert.match((await act({ op: 'back' })).refused, open)
      const seen = (await act({ op: 'inspect' })).result
      assert.match(seen.tree, open)
      assert.equal(seen.tabs.length, 1)
      assert.ok(Date.now() - began < 5000)
    })
  await t.test('person', async (t) => {
    const { act, tree, goto } = await start(t, { BROWSER_RELAY_HEADED: '1' })
    assert.ok((await goto('/')).result)
    // A page not drawn yet misses the click.
    await tree()
    await delay(500)
    // The click has landed, so it is not one that was refused.
    const point = () => act({ op: 'point', x: 20, y: 20 }, { human: true })
    assert.match((await point()).reason, open)
    assert.match((await point()).refused, open)
  })
  // Other tabs can be used and closed meanwhile.
  await t.test('tabs', async (t) => {
    const { act, tree, click, goto } = await start(t, { BROWSER_RELAY_HEADED: '1' })
    assert.ok((await goto('/')).result)
    for (const _ of [1, 2]) assert.ok((await click('Open')).result)
    assert.match((await click('Delete')).reason, open)
    assert.deepEqual(await act({ op: 'close', index: 2 }), { result: {} })
    assert.match(await tree(), open)
    assert.deepEqual(await act({ op: 'tab', index: 1 }), { result: {} })
    assert.match(await tree(), /RootWebArea "Quiet"/)
  })
  // It opens while the agent's action waits to be allowed: nothing is sent.
  await t.test('asked', async (t) => {
    const { act, click, goto } = await start(t, { BROWSER_RELAY_HEADED: '1' })
    assert.ok((await goto('/')).result)
    assert.equal((await click('Later')).result?.effect, 'none')
    const decide = async () => {
      await delay(1500)
      return { ok: true }
    }
    assert.match((await act({ op: 'scroll', dy: 10 }, { decide })).refused, open)
  })
})

for (const headed of [false, true])
  test(`a login that changes waits for no dialog${headed ? ' in a window' : ''}`, headed ? window : browser, async (t) => {
    const dir = mkdtempSync('/tmp/br-dialog-site-')
    const site = await startSites(dir)
    t.after(() => {
      site.close()
      rmSync(dir, { recursive: true, force: true })
    })
    const { act, tree, click, login } = await start(t, headed ? { BROWSER_RELAY_HEADED: '1' } : {}, testBrowser(dir))
    const recipe = testRecipe(site.port)
    site.sessions.set('ann', 'Ann').set('bob', 'Bob')
    const none = { cookies: [], local_storage: [], indexed_db: [], opfs: [] }
    const of = (who: string) => {
      const { cookies, local_storage, indexed_db, opfs } = testLogin(recipe, who)
      return { cookies, local_storage, indexed_db, opfs }
    }
    const load = async (items: object) =>
      assert.deepEqual(await login({ id: 1, op: 'load', recipe, items }), { id: 1, loaded: true })
    const shows = async (who: string) => {
      for (const end = Date.now() + 5000; ; await delay(50)) {
        const seen = (await act({ op: 'inspect' })).result
        if (seen?.tree.includes(`RootWebArea "${who}"`)) return seen
        assert.ok(Date.now() < end, JSON.stringify(seen))
      }
    }
    const asks = async (who: string) => {
      assert.ok((await act({ op: 'goto', url: site.origin + '/asks' })).result)
      await shows(who)
    }
    await load(of('ann'))
    for (const [before, after, items] of [
      ['Ann', 'Bob', of('bob')],
      ['Bob', 'Signed out', none],
    ] as const) {
      await asks(before)
      assert.ok((await click('Use')).result)
      await load(items)
      // The same tab, on the site again.
      assert.equal((await shows(after)).tabs.length, 1)
    }
    // The page's other dialogs get no yes, and none is left for a person.
    await load(of('ann'))
    await asks('Ann')
    await click('Keep asking')
    await delay(200)
    await load(of('bob'))
    assert.ok(!site.requests.some((r) => r.path === '/yes'))
    const { items } = await login({ id: 2, op: 'read', recipe })
    assert.ok(!JSON.stringify(items).includes('ann'))
    await asks('Bob')
    assert.doesNotMatch(await tree(), /dialog open/)
  })
