// The viewer opened from latch's inbox at one step (latch #143), with a
// stand-in browser host behind it.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { WebSocketServer } from 'ws'
import { viewer } from './view.js'
import { chrome, launchViewer, visible } from './probes.js'

test('a link to a step shows that step, and does nothing else', { skip: !chrome, timeout: 60000 }, async (t) => {
  const dir = mkdtempSync('/tmp/br-step-')
  const relay = createServer().listen(join(dir, 'viewer.sock'))
  const wss = new WebSocketServer({ server: relay })
  const got: Record<string, unknown>[] = []
  const about = { until: 0, agent: 'claude-code', op: 'click', site: 'https://shop.example', stands: false, latch: true, identity: 'work' }
  const steps: Record<string, object> = {
    'r-pay': { ...about, step: 'r-pay', class: 'pay', person: true },
    'r-ask': { ...about, step: 'r-ask', class: 'submit' },
  }
  wss.on('connection', (ws) => {
    ws.on('message', (data) => {
      const m = JSON.parse(data.toString())
      got.push(m)
      if (m.op === 'step') ws.send(JSON.stringify({ id: m.id, result: { step: steps[m.step] ?? null } }))
    })
    ws.send(JSON.stringify({ mode: 'agent', epoch: 'e', operations: [], busy: false, mine: false, asks: null }))
  })
  await once(relay, 'listening')
  const ui = await viewer(join(dir, 'viewer.sock'))
  const browser = await launchViewer()
  t.after(async () => {
    await browser.close()
    ui.close()
    wss.close()
    relay.close()
    rmSync(dir, { recursive: true, force: true })
  })
  let page = await browser.newPage()
  page.setDefaultTimeout(6000)
  const shown = () => page.evaluate(() => !document.querySelector<HTMLElement>('#step')!.hidden)
  // Signed in as usual, with no step in the link: nothing to show.
  await page.goto('file://' + ui.file)
  await visible(page, 'Agent has control')
  assert.equal(await shown(), false)
  const { origin } = new URL(/http:[^"]+/.exec(readFileSync(ui.file, 'utf8'))![0])

  // The link is no pairing token: the one a paired device keeps signs it in.
  await page.evaluate(() => void (localStorage.relay = sessionStorage.relay))
  for (const [step, text] of [
    ['r-pay', 'work: claude-code needs you to pay on https://shop.example'],
    ['r-ask', 'work: claude-code wants to submit a form on https://shop.example'],
  ]) {
    page = await browser.newPage()
    // Not `goto`: the page takes the fragment off its address.
    await page.send('Page.navigate', { url: `${origin}/#step=${step}` })
    await visible(page, 'Agent has control')
    await visible(page, text)
    if (process.env.STEP_SHOT) await page.screenshot({ path: process.env.STEP_SHOT })
    assert.equal(await page.evaluate(() => location.hash), '')
  }
  // Given in a page already open; one that waits no longer just opens it.
  await page.evaluate(() => void (location.hash = 'step=gone'))
  await page.waitForSelector('#step', { hidden: true })
  await page.evaluate(() => void (location.hash = 'step=r-pay'))
  await visible(page, 'needs you to pay')
  await page.click('#close')
  assert.equal(await shown(), false)
  // No step can replace the token, whatever stands where its ID should.
  const token = () => page.evaluate(() => [localStorage.relay, sessionStorage.relay])
  const [kept] = await token()
  assert.match(kept, /^[\w-]{20,}$/)
  for (const bad of ['', '<b>x</b>', 'a b']) {
    page = await browser.newPage()
    await page.send('Page.navigate', { url: `${origin}/#step=${encodeURI(bad)}` })
    await visible(page, 'Agent has control')
    assert.equal(await shown(), false)
    assert.deepEqual(await token(), [kept, kept])
  }
  // A browser with no token gets no further than it did. On a paired phone's
  // address it is told to pair (view.test.ts).
  await page.evaluate(() => localStorage.clear())
  page = await browser.newPage()
  await page.send('Page.navigate', { url: `${origin}/#step=r-pay` })
  await visible(page, 'Connection lost')
  assert.equal(await shown(), false)
  assert.deepEqual(await token(), [null, null])
  assert.deepEqual(got.filter((m) => m.op !== 'ack'), ['r-pay', 'r-ask', 'gone', 'r-pay'].map((step) => ({ op: 'step', id: 'step', step })))
})
