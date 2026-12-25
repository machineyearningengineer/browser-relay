// The policy record end to end: what agents do is counted by class, with no
// page data, and no action waits for it or is changed by it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { WebSocketServer } from 'ws'
import { chrome } from './probes.js'
import { serve } from './relay.js'
import { connect } from './sdk.js'
import { socket } from './client.js'
import { grantStore } from './grants.js'
import { RECORDING, policyReport } from './policy.js'
import { TEST_AGENT, grantTestAgent } from './testing.js'

const page = `<title>Shop</title>
<form role=search onsubmit="return false"><input aria-label=Query><button>Search</button></form>
<form onsubmit="return false"><input type=password aria-label=Secret><button>Continue</button></form>
<form onsubmit="return false"><button>Place order</button></form>
<button>Mystery</button><textarea aria-label=Note></textarea><a href="/next">Next page</a>
<iframe srcdoc="<button>Framed</button>"></iframe>`

test('counts what agents do, by class', { skip: !chrome, timeout: 60000 }, async (t) => {
  const home = mkdtempSync('/tmp/br-record-'),
    base = join(home, '.browser-relay'),
    dir = join(base, 'record')
  mkdirSync(dir, { recursive: true })
  const old = process.env.HOME
  const site = createServer((_, res) => res.setHeader('content-type', 'text/html').end(page)).listen(0, '127.0.0.1')
  await once(site, 'listening')
  grantTestAgent(dirname(dir))
  let stop: (() => Promise<unknown>) | undefined
  let a!: Awaited<ReturnType<typeof connect>>
  t.after(async () => {
    a?.close()
    await stop?.()
    site.close()
    site.closeAllConnections()
    if (old === undefined) delete process.env.HOME
    else process.env.HOME = old
    rmSync(home, { recursive: true, force: true })
  })
  stop = await serve(dir, { executablePath: chrome })
  process.env.HOME = home
  a = await connect('record')
  assert.equal((await a.status()).policy, 'recording')
  const url = 'http://127.0.0.1:' + (site.address() as import('node:net').AddressInfo).port
  await a.act(await a.inspect(), 'goto', { url })
  const on = async (op: string, name: string, more = {}) => {
    const s = await a.inspect()
    const selector = s.tree!.match(new RegExp(`(@e\\d+) \\w+ "${name}"`))![1]
    return a.act(s, op, { selector, ...more })
  }
  await on('fill', 'Query', { text: 'socks' })
  await a.act(await a.inspect(), 'key', { key: 'Enter' })
  await on('click', 'Search')
  await on('fill', 'Secret', { text: 'hunter2-private' })
  await on('click', 'Continue')
  await on('click', 'Place order')
  await on('click', 'Mystery')
  await on('click', 'Note')
  await a.act(await a.inspect(), 'text', { text: 'private words' })
  await a.act(await a.inspect(), 'key', { key: 'Enter' })
  await on('click', 'Framed')
  await a.act(await a.inspect(), 'point', { x: 1, y: 790 })
  await a.act(await a.inspect(), 'scroll', { dy: 10 })
  await on('click', 'Next page')
  // Refused before acting, so it is no action.
  await assert.rejects(a.act(await a.inspect(), 'click', { selector: '#none' }), /Refused/)
  a.close()
  await stop()
  stop = undefined

  const raw = readFileSync(join(dir, 'policy-seen.json'), 'utf8')
  for (const secret of ['127.0.0.1', 'socks', 'hunter2', 'private', 'Mystery', 'Shop', 'Framed'])
    assert.ok(!raw.includes(secret), secret)
  const drove = JSON.parse(readFileSync(join(dir, 'drove.json'), 'utf8'))
  assert.deepEqual([drove.by, drove.lease.agent, drove.handoff], ['agent', TEST_AGENT, false])
  const seen = JSON.parse(raw)
  const day = Object.values(seen.days)[0] as any
  assert.deepEqual([seen.open, day.dropped, day.cut], [false, 0, 0])
  // The page's own requests are the next test's.
  const kinds = Object.fromEntries(
    Object.entries(day.agents[TEST_AGENT].kinds).filter(([k]) => !/^(page|caused) /.test(k)),
  ) as Record<string, any>
  // Clicks and fills are read while the click is still being checked. A key
  // or typed text goes at once, so its facts may come too late to count.
  const late = kinds['unknown unreadable']?.human_step ?? 0
  assert.ok(late <= 3, raw)
  const total = Object.values(kinds).flatMap((v: any) => Object.values(v)).reduce((x: any, y: any) => x + y, 0)
  assert.equal(total, 15, raw)
  const { input, submit, ...rest } = kinds
  delete rest['unknown unreadable']
  delete rest['unknown editor_enter']
  assert.deepEqual(rest, {
    navigate: { ask: 1, covered: 1 },
    'input password': { covered: 1 },
    'unknown password_form': { human_step: 1 },
    pay: { human_step: 1 },
    'unknown script_button': { human_step: 2 },
    'unknown point': { human_step: 1 },
    read: { allow: 1 },
  })
  assert.ok(submit.ask === 1 && input.covered >= 1 && !input.ask, raw)
  t.diagnostic(`${late} of 3 keys and texts went before their facts were read`)

  const report = policyReport(base).join('\n')
  assert.ok(report.startsWith(RECORDING))
  assert.match(report, new RegExp(`${TEST_AGENT}: questions at up to 1 site\\n +15 actions: `))
  assert.match(report, /unknown: password_form +1 human_step/)
  assert.doesNotMatch(report, /INCOMPLETE/)
})

test('counts what a page asks for by itself, and who drove last', { skip: !chrome, timeout: 60000 }, async (t) => {
  const home = mkdtempSync('/tmp/br-record-'),
    base = join(home, '.browser-relay'),
    dir = join(base, 'record')
  mkdirSync(dir, { recursive: true })
  const old = process.env.HOME
  const hits: string[] = []
  const site = createServer((req, res) => {
    hits.push(req.method + ' ' + req.url)
    if (req.url === '/start') return res.writeHead(302, { location: '/page' }).end()
    res.setHeader('content-type', 'text/html')
    if (req.url === '/frame') return res.end(`<script>fetch('/in-frame', { method: 'POST', body: 'secret' })</script>`)
    res.end(req.url !== '/page' ? 'ok' : `<title>Page</title><iframe src="http://localhost:${port}/frame"></iframe>
<button onclick="go()">Go</button><script>
const post = (to) => fetch(to, { method: 'POST', body: 'private' })
async function go() {
  await post('/write'); await fetch('/get'); navigator.sendBeacon('/beacon', 'x')
  new WebSocket('ws://' + location.host + '/socket')
  // A message over the largest Relay reads from the browser.
  const image = new Image(); image.src = 'data:image/png;base64,' + 'A'.repeat(40e6)
  await new Promise((r) => setTimeout(r, 300))
  document.title = 'Went'
}
setInterval(() => document.title === 'Went' && post('/planted'), 200)</script>`)
  }).listen(0)
  await once(site, 'listening')
  const { port } = site.address() as import('node:net').AddressInfo
  grantTestAgent(dirname(dir))
  let stop: (() => Promise<unknown>) | undefined
  let a!: Awaited<ReturnType<typeof connect>>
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
  stop = await serve(dir, { executablePath: chrome })
  process.env.HOME = home
  a = await connect('record')
  const until = async (what: () => boolean) => {
    for (let i = 0; !what(); i++) {
      assert.ok(i < 200, 'timed out')
      await new Promise((r) => setTimeout(r, 50))
    }
  }
  const planted = () => hits.filter((h) => h.endsWith('/planted')).length
  await a.act(await a.inspect(), 'goto', { url: `http://127.0.0.1:${port}/start` })
  await until(() => hits.includes('POST /in-frame'))
  const s = await a.inspect()
  await a.act(s, 'click', { selector: s.tree!.match(/(@e\d+) button/)![1] })
  await until(() => planted() > 1)
  // The switch stops it without a restart, and starts it again.
  const page = () => {
    const seen = JSON.parse(readFileSync(join(dir, 'policy-seen.json'), 'utf8'))
    const kinds = (Object.values(seen.days)[0] as any).agents[TEST_AGENT].kinds
    return kinds['page unknown page_write']?.human_step ?? 0
  }
  const settle = () => new Promise((r) => setTimeout(r, 11000))
  writeFileSync(join(base, 'page-requests-off'), '')
  assert.match(policyReport(base).join(), /Page requests are switched off, since 20/)
  await settle()
  const stopped = [page(), planted()]
  await settle()
  assert.equal(page(), stopped[0], 'switched off')
  assert.ok(planted() > stopped[1] + 10)
  rmSync(join(base, 'page-requests-off'))
  await settle()
  assert.ok(page() > stopped[0], 'on again')
  const left = planted()
  assert.match((await a.inspect()).tree!, /Went/, 'the oversized message changed nothing')
  // The agent goes, and the timer it left keeps posting. Its lease is still
  // good, so those are its own, until its grant is revoked.
  a.close()
  await until(() => planted() > left + 2)
  grantStore(base).revoke(TEST_AGENT)
  await new Promise((r) => setTimeout(r, 300))
  const revoked = planted()
  await until(() => planted() > revoked + 2)
  // A person takes over: from then on they are not the agent's.
  ws = socket(join(dir, 'viewer.sock'))
  const states: any[] = []
  ws.on('message', (data, binary) => !binary && states.push(JSON.parse(data.toString())))
  await until(() => states.some((m) => m.epoch))
  ws.send(JSON.stringify({ op: 'take', epoch: states.findLast((m) => m.epoch).epoch }))
  await until(() => states.some((m) => m.mode === 'human'))
  await new Promise((r) => setTimeout(r, 200))
  const held = planted()
  await until(() => planted() > held + 10)
  await stop()
  stop = undefined

  const raw = readFileSync(join(dir, 'policy-seen.json'), 'utf8')
  for (const secret of ['127.0.0.1', 'localhost', 'private', 'secret', 'planted'])
    assert.ok(!raw.includes(secret), secret)
  const day = Object.values(JSON.parse(raw).days)[0] as any
  assert.equal(day.dropped, 0, raw)
  const own = day.agents[TEST_AGENT].kinds
  // The goto is the agent's; the redirect it met is the page's.
  assert.deepEqual(own.navigate, { ask: 1 }, raw)
  // So is what it, and the click, made the page ask of the same site.
  assert.deepEqual(own['caused navigate'], { with_action: 1 }, raw)
  assert.deepEqual(own['caused unknown page_socket'], { with_action: 1 }, raw)
  assert.ok(own['caused read'].with_action >= 1, raw)
  // The write, the beacon and the timer's for 10 seconds.
  assert.ok(own['caused unknown page_write'].with_action >= 3, raw)
  // The other site's frame and its POST, then the timer's.
  assert.ok(own['page read'].allow >= 1, raw)
  assert.ok(own['page unknown page_write'].human_step >= 2, raw)
  const ended = own['ended unknown page_write']
  assert.deepEqual(Object.keys(ended), ['deny'], raw)
  // Not the ones after the person took over; a few either side are in flight.
  assert.ok(ended.deny >= 2 && ended.deny <= held - revoked + 4, `${ended.deny} of ${held - revoked}, ${planted()} in all`)
  assert.deepEqual(Object.keys(day.agents), [TEST_AGENT], 'nothing is counted once a person has driven')
  assert.equal(readFileSync(join(dir, 'drove.json'), 'utf8'), '{"by":"person"}')
  const report = policyReport(base).join('\n')
  assert.match(report, /\d+ page requests its actions caused: \d+ with_action\n/)
  assert.match(report, /\d+ other page requests: /)
  assert.doesNotMatch(report, /window was visible/)
  assert.match(report, /\d+ page requests after its lease or grant ended: \d+ deny/)
})

test('the report says when it is incomplete or unreadable', (t) => {
  const base = mkdtempSync('/tmp/br-report-')
  t.after(() => rmSync(base, { recursive: true, force: true }))
  assert.match(policyReport(base).join('\n'), /No session has recorded anything yet/)
  mkdirSync(join(base, 'a'))
  mkdirSync(join(base, 'b'))
  writeFileSync(
    join(base, 'a', 'policy-seen.json'),
    JSON.stringify({
      since_ms: 1,
      open: true,
      days: {
        20000: { agents: { x: { kinds: {}, sites: 0, sockets: { 'https://a.example': 2 } } }, dropped: 3, cut: 1, visible: true },
        20001: {
          agents: { y: { kinds: {}, sites: 0, sockets: { 'https://a.example': 1, 'https://b.example': 9 } } },
          dropped: 0,
          cut: 0,
        },
      },
    }),
  )
  writeFileSync(join(base, 'b', 'policy-seen.json'), '{')
  const report = policyReport(base).join('\n')
  assert.match(report, /INCOMPLETE: 3 actions or page requests happened but could not be recorded/)
  assert.match(report, /INCOMPLETE: .* 1 time\./)
  assert.match(report, /The browser window was visible on 1 of these days/)
  assert.match(report, /New WebSockets enforcing would have stopped: 9 to https:\/\/b\.example, 3 to https:\/\/a\.example\./)
  assert.match(report, /Session b: its record cannot be read/)
})

test('with no action-policy.json no request is paused and no socket rule is set', { skip: !chrome, timeout: 90000 }, async (t) => {
  const site = createServer((_, res) =>
    res.setHeader('content-type', 'text/html').end(`<button>Waiting</button><script>
      const ws=new WebSocket('ws://'+location.host)
      ws.onopen=async()=>{await fetch('/data');document.querySelector('button').textContent='Connected'}</script>`),
  ).listen(0, '127.0.0.1')
  await once(site, 'listening')
  const sockets = new WebSocketServer({ server: site })
  const url = 'http://127.0.0.1:' + (site.address() as import('node:net').AddressInfo).port
  const old = process.env.HOME
  t.after(() => {
    for (const s of sockets.clients) s.terminate()
    sockets.close()
    site.close()
    site.closeAllConnections()
  })
  // Every command the browser was sent while an agent opened the site.
  const commands = async (enforced: boolean) => {
    const home = mkdtempSync('/tmp/br-off-'),
      base = join(home, '.browser-relay'),
      dir = join(base, 'off'),
      log = join(home, 'commands'),
      pid = join(home, 'pid'),
      tap = join(home, 'chrome')
    mkdirSync(dir, { recursive: true })
    const setting = join(dir, 'action-policy.json')
    if (enforced) writeFileSync(setting, '{"enforced":true,"level":"default"}')
    // The browser itself, with a copy kept of what arrives on its pipe. `exec`
    // keeps the driver's signals going to the browser. `tee` holds the pipes
    // open, so it is stopped once the browser is gone.
    writeFileSync(
      tap,
      `#!/bin/bash
echo $$ >'${pid}'
exec 3< <(exec tee '${log}' <&3)
tee=$!
(while kill -0 $$; do sleep 0.1; done; kill $tee) 2>/dev/null 3<&- 4>&- &
exec '${chrome}' "$@"
`,
      { mode: 0o755 },
    )
    grantTestAgent(base)
    let stop: (() => Promise<unknown>) | undefined
    let a: Awaited<ReturnType<typeof connect>> | undefined
    try {
      stop = await serve(dir, { executablePath: tap })
      process.env.HOME = home
      a = await connect('off')
      if (!enforced) {
        await a.act(await a.inspect(), 'goto', { url })
        for (let i = 0; !(await a.inspect()).tree!.includes('Connected'); i++) {
          assert.ok(i < 200, 'the page never connected')
          await new Promise((r) => setTimeout(r, 25))
        }
        await a.act(await a.inspect(), 'scroll', { dy: 10 })
        assert.ok(!existsSync(setting))
      }
      const methods = readFileSync(log, 'utf8').split('\0').filter(Boolean).map((line) => JSON.parse(line).method as string)
      a.close()
      a = undefined
      const stopping = Date.now()
      await stop()
      stop = undefined
      // The service gives a driver that hangs 18 seconds.
      assert.ok(Date.now() - stopping < 10000, `stopping took ${Date.now() - stopping} ms`)
      const browser = Number(readFileSync(pid, 'utf8'))
      assert.throws(() => process.kill(browser, 0), { code: 'ESRCH' }, 'the browser is gone')
      return methods
    } finally {
      a?.close()
      await stop?.()
      if (old === undefined) delete process.env.HOME
      else process.env.HOME = old
      rmSync(home, { recursive: true, force: true })
    }
  }
  const held = (methods: string[]) =>
    [...new Set(methods)].filter((m) => /^Fetch\.|^Network\.(emulate|setBlocked|setRequestInterception)/.test(m)).sort()
  const off = await commands(false)
  assert.ok(off.includes('Page.navigate'), 'the tap saw the browser driven')
  assert.deepEqual(held(off), [])
  // The same tap does see both where the policy is on.
  assert.deepEqual(held(await commands(true)), ['Fetch.enable', 'Network.emulateNetworkConditionsByRule'])
})
