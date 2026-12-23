// The policy record end to end: what agents do is counted by class, with no
// page data, and no action waits for it or is changed by it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { chrome } from './probes.js'
import { serve } from './relay.js'
import { connect } from './sdk.js'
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
  let stop: (() => Promise<unknown>) | undefined = await serve(dir, { executablePath: chrome })
  process.env.HOME = home
  const a = await connect('record')
  t.after(async () => {
    a.close()
    await stop?.()
    site.close()
    if (old === undefined) delete process.env.HOME
    else process.env.HOME = old
    rmSync(home, { recursive: true, force: true })
  })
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
  const seen = JSON.parse(raw)
  const day = Object.values(seen.days)[0] as any
  assert.deepEqual([seen.open, day.dropped, day.cut], [false, 0, 0])
  const kinds = day.agents[TEST_AGENT].kinds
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
  assert.ok(submit.ask === 1 && input.ask === 1, raw)
  t.diagnostic(`${late} of 3 keys and texts went before their facts were read`)

  const report = policyReport(base).join('\n')
  assert.ok(report.startsWith(RECORDING))
  assert.match(report, new RegExp(`${TEST_AGENT}: 15 actions, .*questions at up to 1 site`))
  assert.match(report, /unknown: password_form +1 human_step/)
  assert.doesNotMatch(report, /INCOMPLETE/)
})

test('the report says when it is incomplete or unreadable', (t) => {
  const base = mkdtempSync('/tmp/br-report-')
  t.after(() => rmSync(base, { recursive: true, force: true }))
  assert.match(policyReport(base).join('\n'), /No session has recorded anything yet/)
  mkdirSync(join(base, 'a'))
  mkdirSync(join(base, 'b'))
  writeFileSync(
    join(base, 'a', 'policy-seen.json'),
    JSON.stringify({ since_ms: 1, open: true, days: { 20000: { agents: {}, dropped: 3, cut: 1 } } }),
  )
  writeFileSync(join(base, 'b', 'policy-seen.json'), '{')
  const report = policyReport(base).join('\n')
  assert.match(report, /INCOMPLETE: 3 actions happened but could not be recorded/)
  assert.match(report, /INCOMPLETE: .* 1 time\./)
  assert.match(report, /Session b: its record cannot be read/)
})
