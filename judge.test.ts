// The enforced action policy end to end: an action waits for a person before
// its first input, and only what they were asked about goes ahead.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { chrome, launchViewer, visible } from './probes.js'
import { serve } from './relay.js'
import { connect } from './sdk.js'
import { socket } from './client.js'
import { viewer } from './view.js'
import { grantTestAgent, TEST_AGENT } from './testing.js'

const page = `<title>Shop</title><form onsubmit="hit('saved');return false"><button id=save>Save</button></form>
<button onclick="hit('mystery')">Mystery</button><a href="/next">Next page</a>
<script>const hit=(what)=>fetch('/hit?'+what)
setInterval(async()=>{const name=await(await fetch('/name')).text();if(name)save.textContent=name},50)</script>`

test('an enforced policy asks a person before acting', { skip: !chrome, timeout: 90000 }, async (t) => {
  const home = mkdtempSync('/tmp/br-judge-'),
    base = join(home, '.browser-relay'),
    dir = join(base, 'judge')
  mkdirSync(dir, { recursive: true })
  const enforce = (on: boolean, level = 'default') =>
    writeFileSync(join(dir, 'action-policy.json'), JSON.stringify({ enforced: on, level }))
  enforce(true)
  const old = process.env.HOME
  const hits: string[] = []
  let name = ''
  const site = createServer((req, res) => {
    if (req.url!.startsWith('/hit?')) hits.push(req.url!.slice(5))
    res.setHeader('content-type', 'text/html').end(req.url === '/name' ? name : page)
  }).listen(0, '127.0.0.1')
  await once(site, 'listening')
  grantTestAgent(base)
  let stop: (() => Promise<unknown>) | undefined
  let a!: Awaited<ReturnType<typeof connect>>
  let ws: ReturnType<typeof socket> | undefined
  let ui: Awaited<ReturnType<typeof viewer>> | undefined
  let browser: Awaited<ReturnType<typeof launchViewer>> | undefined
  t.after(async () => {
    await browser?.close()
    ui?.close()
    a?.close()
    ws?.terminate()
    await stop?.()
    site.close()
    site.closeAllConnections()
    if (old === undefined) delete process.env.HOME
    else process.env.HOME = old
    rmSync(home, { recursive: true, force: true })
  })
  stop = await serve(dir, { executablePath: chrome })
  process.env.HOME = home
  a = await connect('judge')
  assert.equal((await a.status()).policy, 'enforced')

  const said: any[] = []
  let frames = 0
  const watch = () => {
    ws?.terminate()
    said.length = frames = 0
    ws = socket(join(dir, 'viewer.sock'))
    ws.on('message', (data, binary) => (binary ? frames++ : said.push(JSON.parse(data.toString()))))
  }
  watch()
  const until = async (ok: () => unknown) => {
    for (let i = 0; i < 400; i++) {
      if (ok()) return
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.fail('timed out: ' + ok)
  }
  const now = () => said.findLast((m) => m.mode)
  let n = 0
  const send = (op: string, more = {}) => ws!.send(JSON.stringify({ id: ++n, op, epoch: now().epoch, ...more }))
  const answer = async (approve: boolean, step = now().asks.step) => {
    send('answer', { step, approve })
    const id = n
    await until(() => said.some((m) => m.id === id))
    return said.find((m) => m.id === id)
  }
  const asked = () => until(() => now()?.asks)
  await until(() => now())

  // A new site: the agent waits, and nothing is loaded until a person says so.
  const url = 'http://127.0.0.1:' + (site.address() as import('node:net').AddressInfo).port
  const going = a.act(await a.inspect(), 'goto', { url })
  await asked()
  const { until: end, step, ...shown } = now().asks
  assert.deepEqual(shown, { agent: TEST_AGENT, op: 'goto', class: 'navigate', site: url, stands: true })
  assert.ok(end > Date.now() && step)
  assert.equal(now().busy, false)
  assert.ok(!('asks' in (await a.status())), 'the agent does not see the question')
  const wrong = await answer(true, 'rq-other')
  assert.match(wrong.error, /no longer open/)
  assert.deepEqual((await answer(true)).result, { approved: true })
  await going
  const click = async (name: string) => {
    // A page just loaded renames its button a moment later.
    for (let i = 0; ; i++) {
      const s = await a.inspect()
      const selector = s.tree!.match(new RegExp(`(@e\\d+) \\w+ "${name}"`))?.[1]
      if (selector) return a.act(s, 'click', { selector })
      if (i === 40) throw Error('No ' + name)
      await new Promise((r) => setTimeout(r, 50))
    }
  }

  // A no reaches the agent as a refusal, and nothing reaches the page. A
  // viewer that opens while the action waits is shown the page.
  let act = assert.rejects(click('Save'), /Refused before acting: a person said no/)
  await asked()
  watch()
  await until(() => frames && now()?.asks)
  await answer(false)
  await act

  // The page changes while the person decides: their yes does not count.
  act = assert.rejects(click('Save'), /the page changed while a person was asked/)
  await asked()
  name = 'Save draft'
  await new Promise((r) => setTimeout(r, 500))
  await answer(true)
  await act
  // It stands for the next one all the same: they approved this kind of thing here.
  await click('Save draft')
  await until(() => hits.length)
  assert.deepEqual(hits, ['saved'])

  // What a button's name does not tell is a person's to do.
  await assert.rejects(click('Mystery'), /a person must do this step/)
  // The same site: nothing to ask. Looking around never needs asking.
  await click('Next page')
  await a.act(await a.inspect(), 'scroll', { dy: 5 })

  // Asked every time at the strictest level; a takeover ends the question.
  enforce(true, 'strict')
  act = assert.rejects(click('Save draft'), /Outcome uncertain|Refused before acting/)
  await asked()
  assert.equal(now().asks.stands, false)
  send('take')
  await act
  await until(() => now().mode === 'human' && !now().asks)
  send('release')
  await until(() => now().mode === 'agent')
  assert.deepEqual(hits, ['saved'])

  // The same from the viewer's page: what is asked, and the answer.
  ui = await viewer(join(dir, 'viewer.sock'))
  browser = await launchViewer()
  const person = await browser.newPage()
  person.setDefaultTimeout(6000)
  await person.goto('file://' + ui.file)
  await visible(person, 'Agent has control')
  for (const [button, outcome] of [
    ['#refuse', /a person said no/],
    ['#allow', undefined],
  ] as const) {
    const acted = click('Save draft').then(
      () => undefined,
      (e) => e as Error,
    )
    await visible(person, `${TEST_AGENT} wants to submit a form on ${url}`)
    await visible(person, 'Agent is waiting for you')
    if (process.env.JUDGE_SHOT) await person.screenshot({ path: process.env.JUDGE_SHOT })
    await person.waitForSelector(button + ':enabled', { visible: true })
    await person.click(button)
    const e = await acted
    if (outcome) assert.match(String(e), outcome)
    else assert.equal(e, undefined)
  }
  await until(() => hits.length === 2)
  await person.waitForSelector('#asks', { hidden: true })

  // Switched off, it takes effect at once.
  enforce(false)
  await click('Mystery')
  await until(() => hits.length === 3)

  const log = readFileSync(join(dir, 'operations.jsonl'), 'utf8')
  assert.match(log, /"awaiting"/)
  assert.ok(!log.includes('127.0.0.1'))
  const standing = JSON.parse(readFileSync(join(dir, 'standing.json'), 'utf8')).standing
  assert.deepEqual(standing.map((g: any) => [g.agent, g.class, g.origin]), [
    [TEST_AGENT, 'navigate', url],
    [TEST_AGENT, 'submit', url],
  ])
})
