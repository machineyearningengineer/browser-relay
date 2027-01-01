// The enforced action policy end to end: an action waits for a person before
// its first input, and only what they were asked about goes ahead.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createServer, type IncomingMessage } from 'node:http'
import { createServer as listen } from 'node:net'
import { once } from 'node:events'
import { spawnSync } from 'node:child_process'
import { chrome, launchViewer, visible } from './probes.js'
import { serve } from './relay.js'
import { connect } from './sdk.js'
import { client, socket } from './client.js'
import { grantStore } from './grants.js'
import { enforced, enforcing, policyReport, setPolicy, setSite } from './policy.js'
import { viewer } from './view.js'
import { grantTestAgent, TEST_AGENT } from './testing.js'

const page = `<title>Shop</title><form onsubmit="hit('saved');return false"><button id=save>Save</button></form>
<button onclick="hit('mystery')">Mystery</button><a href="/next">Next page</a>
<script>const hit=(what)=>fetch('/hit?'+what)
setInterval(async()=>{const name=await(await fetch('/name')).text();if(name)save.textContent=name},50)</script>`

type Test = import('node:test').TestContext
// A session that enforces the policy, an agent, a viewer's socket and a site.
async function bench(t: Test, level: string, answer: (req: IncomingMessage) => string | undefined, browser = chrome) {
  const home = mkdtempSync('/tmp/br-judge-'),
    base = join(home, '.browser-relay'),
    dir = join(base, 'judge')
  mkdirSync(dir, { recursive: true })
  const enforce = (on: boolean, level = 'default') =>
    writeFileSync(join(dir, 'action-policy.json'), JSON.stringify({ enforced: on, level }))
  enforce(true, level)
  const old = process.env.HOME
  const site = createServer((req, res) => {
    const body = answer(req)
    if (body === undefined) return
    res.setHeader('content-type', req.url!.endsWith('.js') ? 'text/javascript' : 'text/html').end(body)
  }).listen(0, '127.0.0.1')
  await once(site, 'listening')
  grantTestAgent(base)
  let stop: (() => Promise<unknown>) | undefined
  let a: Awaited<ReturnType<typeof connect>> | undefined
  let ws: ReturnType<typeof socket> | undefined
  t.after(async () => {
    a?.close()
    ws?.terminate()
    await stop?.()
    site.close()
    site.closeAllConnections()
    if (old === undefined) delete process.env.HOME
    else process.env.HOME = old
    rmSync(home, { recursive: true, force: true })
  })
  stop = await serve(dir, { executablePath: browser })
  process.env.HOME = home
  a = await connect('judge')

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
      if (await ok()) return
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.fail('timed out: ' + ok)
  }
  const now = () => said.findLast((m) => m.mode)
  let n = 0
  const send = (op: string, more = {}) => ws!.send(JSON.stringify({ id: ++n, op, epoch: now().epoch, ...more }))
  const answered = async (approve: boolean, step = now().asks.step) => {
    send('answer', { step, approve })
    const id = n
    await until(() => said.some((m) => m.id === id))
    return said.find((m) => m.id === id)
  }
  const asked = () => until(() => now()?.asks)
  await until(() => now())
  // Where every read is asked about, the person says yes to each.
  const inspect = async () => {
    for (;;)
      try {
        return await a!.inspect()
      } catch (e) {
        if (!/has been asked whether you may read/.test(String(e))) throw e
        await until(() => now()?.asks?.class === 'read')
        await answered(true)
      }
  }
  const port = (site.address() as import('node:net').AddressInfo).port
  return { a, dir, site, port, enforce, said, until, now, send, answer: answered, asked, watch, inspect, frames: () => frames }
}

test('an enforced policy asks a person before acting', { skip: !chrome, timeout: 90000 }, async (t) => {
  const hits: string[] = []
  let name = ''
  const { a, dir, port, enforce, until, now, send, answer, asked, watch, inspect, frames } = await bench(
    t,
    'default',
    (req) => {
      if (req.url!.startsWith('/hit?')) hits.push(req.url!.slice(5))
      return req.url === '/name' ? name : page
    },
  )
  assert.equal((await a.status()).policy, 'enforced')

  // A new site: the agent waits, and nothing is loaded until a person says so.
  const url = 'http://127.0.0.1:' + port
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
      const s = await inspect()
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
  await until(() => frames() && now()?.asks)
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

  // At `strict` the new page could no longer ask for its button's name.
  await until(async () => /Save draft/.test((await a.inspect()).tree!))

  // Asked every time at the strictest level; a takeover ends the question.
  enforce(true, 'strict')
  act = assert.rejects(click('Save draft'), /Outcome uncertain|Refused before acting/)
  await until(() => now()?.asks?.class === 'submit')
  assert.equal(now().asks.stands, false)
  send('take')
  await act
  await until(() => now().mode === 'human' && !now().asks)
  send('release')
  await until(() => now().mode === 'agent')
  assert.deepEqual(hits, ['saved'])

  // The same from the viewer's page: what is asked, and the answer.
  const ui = await viewer(join(dir, 'viewer.sock'))
  t.after(() => ui.close())
  const browser = await launchViewer()
  t.after(() => browser.close())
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
  // What is left is the page's own question: at `strict` even its polling asks.
  await until(() => now().asks?.op === 'request')

  // Switched off, it takes effect at once, and nothing is asked any more.
  enforce(false)
  await person.waitForSelector('#asks', { hidden: true })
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

test('content is returned only where a person lets the agent read', { skip: !chrome, timeout: 90000 }, async (t) => {
  const { a, port, enforce, until, now, answer, asked } = await bench(t, 'default', (req) =>
    req.url === '/framed'
      ? '<p>Framed secret</p>'
      : `<title>Private title</title><p>Own words</p><select aria-label=Size><option>Tiny<option>Huge</select>
         <iframe srcdoc="<p>Inline words</p>"></iframe><iframe src="http://localhost:${port}/framed"></iframe>`,
  )
  const url = `http://127.0.0.1:${port}`
  // A blank tab has nothing to ask about.
  const going = a.act(await a.inspect(), 'goto', { url })
  await asked()
  await answer(true)
  await going
  await until(async () => /Framed secret/.test((await a.inspect()).tree!))
  enforce(true, 'strict')

  const refused = /Refused before acting: a person has been asked whether you may read this site/
  const read = async (op: 'inspect' | 'screenshot') => {
    const state = await a.status()
    // No ticket: a read never needs one.
    return op === 'inspect' ? a.inspect() : a.act({ epoch: state.epoch } as typeof state, op)
  }
  const e = await a.inspect().catch((e) => e)
  assert.match(String(e), refused)
  assert.ok(!/Private|words|secret/.test(String(e)))
  await asked()
  assert.deepEqual([now().asks.class, now().asks.site, now().asks.op], ['read', url, 'inspect'])
  await answer(true)
  const s = await a.inspect()
  assert.match(s.tree!, /Own words/)
  assert.match(s.tree!, /Inline words/)
  assert.ok(!s.tree!.includes('Framed secret') && !s.tree!.includes('localhost'), s.tree)
  assert.match(s.tree!, /an iframe from another site is left out/)
  assert.deepEqual(s.tabs, [{ host: '127.0.0.1', active: true }])
  // Used up: the next one is asked about again.
  await assert.rejects(read('inspect'), refused)

  await asked()
  await answer(false)
  await until(() => !now().asks)
  await assert.rejects(a.inspect(), refused)
  await asked()
  await answer(true)
  await a.inspect()

  // A picture shows every frame, so each site in it is asked about.
  await assert.rejects(read('screenshot'), refused)
  const sites = new Set<string>()
  for (let i = 0; i < 2; i++) {
    await asked()
    sites.add(now().asks.site)
    const step = now().asks.step
    await answer(true)
    await until(() => now().asks?.step !== step)
  }
  assert.deepEqual(sites, new Set([url, `http://localhost:${port}`]))
  assert.ok(((await read('screenshot')) as any).image)

  // The default level lets an agent read what it reached.
  enforce(true, 'default')
  const all = await a.inspect()
  assert.match(all.tree!, /Framed secret/)
  // An error that quotes the page is a read of it too.
  const size = all.tree!.match(/(@e\d+) combobox "Size"/)![1]
  await assert.rejects(a.act(all, 'select', { selector: size, text: 'Middling' }), /Options: \["Tiny","Huge"\]/)
  const again = await a.inspect()
  enforce(true, 'strict')
  const same = again.tree!.match(/(@e\d+) combobox "Size"/)![1]
  await assert.rejects(a.act(again, 'select', { selector: same, text: 'Middling' }), (e) => {
    assert.match(String(e), /The page did not accept that/)
    assert.ok(!String(e).includes('Tiny'))
    return true
  })
})

test('what a page sends by itself goes by who drove last', { skip: !chrome, timeout: 90000 }, async (t) => {
  const hits: string[] = []
  const planted = `<title>Planted</title><button>Plain</button><button onclick="window.open('/popup')">Open</button><p id=log></p>
<script>
const say = (word) => (log.textContent += word + ' ')
const post = () => fetch('/post', { method: 'POST' }).then(() => say('posted'), () => say('stopped'))
const socket = () => { const s = new WebSocket('ws://' + location.host + '/socket'); s.onopen = () => say('joined'); s.onerror = () => say('barred') }
setInterval(async () => { const word = await (await fetch('/word')).text(); if (word) eval(word) }, 50)
</script>`
  let word = ''
  const { a, site, port, enforce, until, now, send, answer, asked, inspect } = await bench(t, 'default', (req) => {
    const path = req.url!
    if (path.startsWith('/slow?')) {
      hits.push(`${req.method} 127.0.0.1/slow`)
      return
    }
    if (path === '/word') {
      const say = word
      word = ''
      return say
    }
    hits.push(`${req.method} ${req.headers.host!.split(':')[0]}${path}`)
    if (path === '/worker.js') return `new WebSocket('ws://' + location.host + '/worker-socket').onerror = () => fetch('/worker-barred')`
    // Chrome now and then never starts one that a frame asks for as it loads, also without Relay.
    if (path === '/framed') return `<script>onload=()=>setTimeout(()=>new Worker('/worker.js'),500)</script>`
    return planted
  })
  // Answers with a redirect, to this site or the other, once let to.
  const held: (() => void)[] = []
  site.prependListener('request', (req, res) => {
    const to = /^\/slow\?(.+)/.exec(req.url!)?.[1]
    if (to) held.push(() => res.writeHead(307, { location: decodeURIComponent(to), 'access-control-allow-origin': '*' }).end())
  })
  site.on('upgrade', (req, socket) => {
    hits.push('socket ' + req.url)
    socket.destroy()
  })
  const url = `http://127.0.0.1:${port}`
  const other = `http://localhost:${port}`
  // Has the page do something, once what an action covers has run out.
  const plant = async (code: string) => {
    word = code
    await until(() => !word)
  }
  const says = async (want: RegExp) => {
    for (let all = ''; ; ) {
      const { tree } = await inspect()
      all += tree
      if (want.test(tree!)) return all
      await new Promise((r) => setTimeout(r, 100))
    }
  }
  const going = a.act(await inspect(), 'goto', { url })
  await asked()
  await answer(true)
  await going

  // What the page does at once on the site of an allowed action is part of it.
  await plant('post(); socket()')
  await says(/posted/)
  const sockets = () => hits.filter((h) => h === 'socket /socket').length
  await until(() => sockets() === 1)
  // A redirect of it is too, even one that comes once that has ended, but not
  // to another site.
  await plant(`for (const to of ['/moved', '${other}/moved']) void fetch('/slow?' + encodeURIComponent(to), { method: 'POST' })`)
  await until(() => hits.filter((h) => h.startsWith('POST 127.0.0.1/slow')).length === 2)
  // The agent's next action ends that; a scroll covers nothing.
  await a.act(await inspect(), 'scroll', { dy: 1 })
  assert.equal(held.length, 2)
  for (const go of held) go()
  await until(() => hits.includes('POST 127.0.0.1/moved'))
  await new Promise((r) => setTimeout(r, 300))
  assert.ok(!hits.some((h) => h.includes('localhost/moved')))
  const sent = hits.filter((h) => h.startsWith('POST')).length
  await plant('post()')
  const tree = await says(/stopped/)
  assert.match(tree, /Note: this page was stopped from sending a request: only a person may do that/)
  assert.equal(hits.filter((h) => h.startsWith('POST')).length, sent)

  // A new site is asked about, once, and a yes lets the page try again.
  await plant(`location = '${other}/away'`)
  await asked()
  assert.deepEqual([now().asks.op, now().asks.class, now().asks.site], ['request', 'navigate', other])
  assert.ok(!hits.includes('GET localhost/away'))
  await until(async () => /has been asked whether it may/.test((await inspect()).tree!))
  const step = now().asks.step
  await plant(`location = '${other}/away'`)
  await new Promise((r) => setTimeout(r, 300))
  assert.equal(now().asks.step, step)
  await answer(true)
  await plant(`location = '${other}/away'`)
  await until(() => hits.includes('GET localhost/away'))

  // Nor does a WebSocket no action covers, from the page or from a worker.
  await says(/Plain/)
  await plant('socket(); new Worker("/worker.js"); new SharedWorker("/worker.js")')
  await says(/barred/)
  const barred = () => hits.filter((h) => h.includes('worker-barred')).length
  await until(() => barred() === 2)
  // Nor from a worker in a frame that the page adds later.
  const framed = `document.body.append(Object.assign(document.createElement('iframe'), { src: '/framed' }))`
  for (let i = 0; i < 5; i++) await plant(framed)
  await until(() => barred() === 7)
  assert.equal(sockets(), 1)

  // Once a person drives, the page is theirs, until an agent drives again.
  send('take')
  await until(() => now().mode !== 'agent')
  await plant('post(); socket()')
  await until(() => hits.filter((h) => h.startsWith('POST')).length > sent)
  await until(() => sockets() === 2)
  assert.ok(!hits.includes('socket /worker-socket'))
  await plant(framed)
  await until(() => hits.includes('socket /worker-socket'))
  send('release')
  await until(() => now().mode === 'agent')
  await a.inspect()

  // Off: nothing is held.
  enforce(false)
  await new Promise((r) => setTimeout(r, 1500))
  const before = hits.filter((h) => h.startsWith('POST')).length
  await plant('post()')
  await until(() => hits.filter((h) => h.startsWith('POST')).length > before)
  assert.equal((await a.status()).policy, 'recording')
})

// What each rule stops, and how a page tries to get around it, is in hold.test.ts.
test('what Fetch does not see stays in while an agent drives, and goes out for a person', { skip: !chrome, timeout: 60000 }, async (t) => {
  let sent = 0
  const peer = listen((s) => s.on('data', () => sent++).on('error', () => {})).listen(0, '127.0.0.1')
  await once(peer, 'listening')
  t.after(() => void peer.close())
  const { port: to } = peer.address() as import('node:net').AddressInfo
  const { a, dir, port, until, answer, asked, inspect } = await bench(t, 'default', () =>
    `<title>Call</title><p id=p>Waiting</p><script>const c=new RTCPeerConnection({iceServers:[{urls:'turn:127.0.0.1:${to}?transport=tcp',username:'text',credential:'x'}]});c.createDataChannel('x');c.setLocalDescription();setTimeout(()=>p.textContent='Tried',1500)</script>`,
  )
  const going = a.act(await inspect(), 'goto', { url: 'http://127.0.0.1:' + port })
  await asked()
  await answer(true)
  await going
  await until(async () => /Tried/.test((await inspect()).tree!))
  assert.equal(sent, 0)
  // A person takes over. They are told why the call goes nowhere, and what to do.
  const ui = await viewer(join(dir, 'viewer.sock'))
  t.after(() => ui.close())
  const browser = await launchViewer()
  t.after(() => browser.close())
  const person = await browser.newPage()
  person.setDefaultTimeout(8000)
  await person.goto('file://' + ui.file)
  await visible(person, 'Agent has control')
  const told = () => person.evaluate(() => document.body.innerText.includes('open its address again'))
  await new Promise((r) => setTimeout(r, 1500))
  assert.equal(await told(), false)
  await person.click('#control')
  await visible(person, 'it cannot make a call yet. To call, open its address again')
  // They load it again: the call goes out, and there is nothing left to tell.
  await person.evaluate((url) => {
    document.querySelector<HTMLInputElement>('#tools input')!.value = url
    document.querySelector<HTMLFormElement>('#tools')!.requestSubmit()
  }, 'http://127.0.0.1:' + port)
  await until(() => sent)
  await until(async () => !(await told()))
  await new Promise((r) => setTimeout(r, 2500))
  assert.equal(await told(), false)
})

test('a slow start of what stops WebRTC does not keep a person from a call', { skip: !chrome, timeout: 90000 }, async (t) => {
  // One for each visit, as a call from an earlier one goes on trying.
  const sent = { first: 0, person: 0, again: 0 }
  const ports: Record<string, number> = {}
  for (const visit of Object.keys(sent) as (keyof typeof sent)[]) {
    const peer = listen((s) => s.on('data', () => sent[visit]++).on('error', () => {})).listen(0, '127.0.0.1')
    await once(peer, 'listening')
    t.after(() => void peer.close())
    ports[visit] = (peer.address() as import('node:net').AddressInfo).port
  }
  // The extension's page is away as the browser starts, so Relay gives up waiting.
  const own = mkdtempSync('/tmp/br-slow-')
  t.after(() => rmSync(own, { recursive: true, force: true }))
  const slow = join(own, 'chrome')
  writeFileSync(
    slow,
    `#!/bin/sh
for a; do case "$a" in --load-extension=*) e="\${a#*=}"; mv "$e/page.html" "$e/later.html"; echo "$e" > '${own}/where' ;; esac; done
exec '${chrome}' "$@"
`,
    { mode: 0o755 },
  )
  const { a, port, until, now, send, answer, asked, inspect } = await bench(t, 'default', (req) =>
    `<title>Call</title><p id=p>Waiting</p><script>const c=new RTCPeerConnection({iceServers:[{urls:'turn:127.0.0.1:${ports[req.url!.slice(1)]}?transport=tcp',username:'text',credential:'x'}]});c.createDataChannel('x');c.setLocalDescription();setTimeout(()=>p.textContent='Tried',1500)</script>`,
    slow,
  )
  const url = `http://127.0.0.1:${port}/`
  const visit = async (name: string, asks: boolean) => {
    const going = a.act(await inspect(), 'goto', { url: url + name })
    if (asks) {
      await asked()
      await answer(true)
    }
    await going
    await until(async () => /Tried/.test((await inspect()).tree!))
  }
  await visit('first', true)
  assert.equal(sent.first, 0)
  // It comes only once a person drives.
  send('take')
  await until(() => now().mode === 'human')
  const where = readFileSync(join(own, 'where'), 'utf8').trim()
  renameSync(join(where, 'later.html'), join(where, 'page.html'))
  for (let i = 0; !sent.person; i++) {
    assert.ok(i < 8, 'a person can make a call')
    send('goto', { url: url + 'person' })
    await new Promise((r) => setTimeout(r, 1500))
  }
  // Back with the agent, they are on again.
  send('release')
  await until(() => now().mode === 'agent')
  await visit('again', false)
  assert.equal(sent.again, 0)
})

test('only a person at the browser host switches the policy', { skip: !chrome, timeout: 90000 }, async (t) => {
  const { a, dir, port, enforce, said: heard, until, now, send, asked, answer, inspect } = await bench(t, 'default', () => '<p>Shop</p>')
  const url = `http://127.0.0.1:${port}`
  const going = a.act(await inspect(), 'goto', { url })
  await asked()
  await answer(true)
  await going
  rmSync(join(dir, 'action-policy.json'))
  const status = async () => {
    const c = await client(join(dir, 'approval.sock'))
    try {
      return await c.call({ op: 'status' })
    } finally {
      c.close()
    }
  }
  assert.equal((await status()).policy, 'recording')

  // Nothing an agent, a viewer or an approving device can send does it.
  const ops = ['policy', 'enforce', 'guard']
  const asks = { on: true, enforced: true, level: 'default' }
  // The viewer's socket also carries frames, which client() cannot read.
  const refused = () => heard.filter((m) => m.error).length
  const before = refused()
  for (const op of ops) send(op, asks)
  await until(() => refused() === before + ops.length)
  for (const name of ['agent', 'approval']) {
    const c = await client(join(dir, name + '.sock')).catch(() => undefined)
    if (!c) continue
    const { epoch } = await c.call({ op: 'status' })
    for (const op of ops) await assert.rejects(c.call({ op, epoch, ...asks } as any), name)
    c.close()
  }
  // Nor the command, for an agent's shell or for any without a terminal.
  for (const [agent, on] of [['', 'on'], ['', 'off'], [TEST_AGENT, 'on']]) {
    const ran = spawnSync(process.execPath, ['cli.js', 'policy', on, '--session', 'judge'], {
      env: { ...process.env, BROWSER_RELAY_AGENT: agent },
      encoding: 'utf8',
    })
    assert.equal(ran.status, 1)
    assert.match(ran.stderr, /Only a person can switch the action policy/)
  }
  assert.equal(enforced(dir), undefined)

  // A person: told what it does and does not stop, then asked.
  let said = ''
  let reply = 'n'
  const person = { ask: async () => reply, say: (line: string) => void (said += line + '\n'), status }
  assert.equal(await setPolicy(dir, 'judge', 'default', person), false)
  assert.equal(enforced(dir), undefined)
  assert.match(said, /One already open is not stopped\. WebRTC and WebTransport are stopped only in full Chromium/)
  reply = 'y'
  assert.equal(await setPolicy(dir, 'judge', 'default', person), true)
  assert.match(said, /already running, restart it/)
  assert.doesNotMatch(said, /Relay did not start/)
  assert.equal((await a.status()).policy, 'enforced')
  assert.ok(!('cannot_enforce' in (await a.status())))
  assert.ok(policyReport(join(dir, '..'))[0].startsWith('Session judge: ' + enforcing('default')))
  // What was approved before stays approved.
  await a.act(await a.inspect(), 'goto', { url })
  assert.equal(now().asks ?? null, null)
  await setPolicy(dir, 'judge', undefined, person)
  await until(async () => (await a.status()).policy === 'recording')

  // At `strict` an agent has only the sites a person allowed it.
  const store = grantStore(join(dir, '..'))
  await setPolicy(dir, 'judge', 'strict', person)
  assert.match(said, /only on the sites you allowed them/)
  await until(async () => (await a.status()).policy === 'enforced')
  await assert.rejects(a.inspect(), /a person has been asked whether you may read this site/)
  const site = { agent: TEST_AGENT, address: url + '/some/page?q=1', allow: true }
  await assert.rejects(setSite(dir, 'judge', site, { say: person.say }, store), /Only a person can allow a site/)
  await assert.rejects(setSite(dir, 'judge', { ...site, address: 'shop' }, person, store), /Name a site by its address/)
  await assert.rejects(setSite(dir, 'judge', { ...site, agent: 'stranger' }, person, store), /stranger has no grant for judge/)
  for (const agent of ['', TEST_AGENT]) {
    const ran = spawnSync(process.execPath, ['cli.js', 'policy', 'allow', url, '--agent', TEST_AGENT, '--session', 'judge'], {
      env: { ...process.env, BROWSER_RELAY_AGENT: agent },
      encoding: 'utf8',
    })
    assert.equal(ran.status, 1)
    assert.match(ran.stderr, /Only a person can allow a site/)
  }
  reply = 'n'
  assert.equal(await setSite(dir, 'judge', site, person, store), false)
  assert.deepEqual(store.sites('judge'), [])
  reply = 'y'
  assert.equal(await setSite(dir, 'judge', site, person, store), true)
  assert.deepEqual(store.sites('judge'), [{ agent: TEST_AGENT, site: url }])
  assert.ok(policyReport(join(dir, '..'), store.sites).includes(`In judge, you allowed ${TEST_AGENT} on: ${url}.`))
  assert.match((await a.inspect()).tree!, /Shop/)
  await a.act(await a.inspect(), 'goto', { url })
  assert.match((await a.inspect()).tree!, /Shop/)
  // Another site still waits for a yes, and what is taken back ends at once.
  const away = assert.rejects(a.act(await a.inspect(), 'goto', { url: `http://localhost:${port}` }), /a person said no/)
  await until(() => now().asks?.op === 'goto')
  await answer(false)
  await away
  await setSite(dir, 'judge', { ...site, allow: false }, person, store)
  await assert.rejects(a.inspect(), /a person has been asked whether you may read this site/)
  await setPolicy(dir, 'judge', undefined, person)
  await until(async () => (await a.status()).policy === 'recording')

  // Where it could not be kept to, it is refused, and says why.
  enforce(false)
  const base = await status()
  for (const [why, says] of [
    ['window', /visible browser window/],
    ['driver', /does not ask before it acts/],
  ] as const)
    await assert.rejects(
      setPolicy(dir, 'judge', 'default', { ...person, status: async () => ({ ...base, cannot_enforce: why }) as any }),
      says,
    )
  await assert.rejects(setPolicy(join(dir, 'none'), 'none', 'default', { ...person, status: async () => undefined }), /No session none/)
  assert.equal(enforced(dir), undefined)

  // Once on, damage never means off: nothing is allowed, and both hear why.
  await setPolicy(dir, 'judge', 'default', person)
  for (const text of ['', '{', '{}', '{"enforced":"no","level":"default"}', '{"enforced":true,"level":"lax"}']) {
    writeFileSync(join(dir, 'action-policy.json'), text)
    assert.equal(enforced(dir), 'damaged', text)
    await assert.rejects(a.inspect(), /action policy setting cannot be read, so nothing is allowed/, text)
    const seen = await status()
    assert.deepEqual([seen.policy, seen.policy_damaged], ['enforced', true])
  }
  assert.match(policyReport(join(dir, '..'))[0], /^Session judge: its action policy setting cannot be read/)
  // Switching it again mends it.
  await setPolicy(dir, 'judge', 'default', person)
  await a.inspect()
  assert.equal((await status()).policy_damaged, undefined)
})

test('a visible window does not start while the policy is on', { timeout: 30000 }, async (t) => {
  const dir = mkdtempSync('/tmp/br-window-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const driver = join(dir, 'driver')
  writeFileSync(
    driver,
    `#!/usr/bin/env node
process.stdin.on('end', () => process.exit()).resume()
console.log('{"protocol":1,"dispatch":true,"guard":true,"visible":true,"operations":["inspect"]}')`,
    { mode: 0o700 },
  )
  const start = () => serve(dir, { driver })
  const status = async () => {
    const c = await client(join(dir, 'approval.sock'))
    const s = await c.call({ op: 'status' })
    c.close()
    return s
  }
  const stop = await start()
  assert.equal((await status()).cannot_enforce, 'window')
  await stop()
  writeFileSync(join(dir, 'action-policy.json'), '{"enforced":true,"level":"default"}')
  await assert.rejects(start(), /failed to start/)
})
