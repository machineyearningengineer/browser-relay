import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { chromium } from 'playwright'
import { serve } from './relay.js'
import { client } from './client.js'
import { viewer } from './view.js'

test(
  'real page, two viewers, handback, disconnect, restart and stdio MCP',
  { timeout: 45000 },
  async (t) => {
    const dir = mkdtempSync('/tmp/relay-test-')
    const agent = join(dir, 'agent.sock'),
      screen = join(dir, 'viewer.sock')
    let sends = 0
    const site = createServer((req, res) => {
      if (req.url === '/sent') sends++
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.end(readFileSync('examples/demo.html'))
    }).listen(0, '127.0.0.1')
    await once(site, 'listening')
    const url =
      'http://127.0.0.1:' +
      (site.address() as import('node:net').AddressInfo).port
    let stop, ui, browser, c, second
    t.after(async () => {
      c?.close()
      second?.close()
      ui?.close()
      await browser?.close()
      site.close()
      await stop?.()
      rmSync(dir, { recursive: true, force: true })
    })
    stop = await serve(dir)
    c = await client(agent)
    const { epoch } = await c.call({ op: 'status' })
    const call = (op, args = {}) => c.call({ op, epoch, ...args })
    await assert.rejects(call('goto', { url }), /Inspect/)
    const first = await call('inspect')
    const next = await call('goto', { url, ticket: first.last.next })
    await assert.rejects(
      call('goto', { url, ticket: first.last.next }),
      /Stale ticket/,
    )
    const snapshot = await call('inspect')
    const ref = snapshot.tree.match(/textbox .*?ref=([a-z0-9]+)/)[1]
    await call('fill', {
      selector: '@' + ref,
      text: 'Alex',
      ticket: snapshot.last.next,
    })
    second = await client(agent)
    await assert.rejects(second.call({ op: 'inspect', epoch }), /occupied/)
    ui = await viewer(screen)
    browser = await chromium.launch({ chromiumSandbox: true })
    const page = await browser.newPage({
      viewport: { width: 1000, height: 860 },
    })
    page.setDefaultTimeout(5000)
    const mobile = await browser.newPage({
      viewport: { width: 390, height: 844 },
    })
    mobile.setDefaultTimeout(5000)
    for (const p of [page, mobile]) {
      await p.goto('file://' + ui.file)
      await p.waitForSelector('#shade', { state: 'hidden' })
      assert.equal(
        await p.evaluate(() => document.body.scrollWidth <= innerWidth),
        true,
      )
    }
    const stage = await page.locator('canvas').boundingBox()
    assert.equal(
      await page.locator('header').evaluate((el) => el.offsetHeight),
      52,
    )
    await page.waitForTimeout(250)
    if (process.env.PROOF)
      await page.screenshot({ path: process.env.PROOF + '/watch.png' })
    await page
      .locator('canvas')
      .click({ position: { x: stage.width * 0.25, y: stage.height * 0.65 } })
    await page.getByText('You have control').waitFor()
    await page.waitForSelector('#shade', { state: 'hidden' })
    await mobile.getByText('Another viewer has control').waitFor()
    assert.deepEqual(await page.locator('canvas').boundingBox(), stage)
    assert.equal(stage.y, 52)
    assert.equal(await page.locator('#typing').isVisible(), false)
    await page.locator('#site').click()
    await page.getByRole('textbox', { name: 'Web address' }).waitFor()
    await page.keyboard.press('Escape')
    await assert.rejects(call('screenshot'))
    await assert.rejects(call('click', { selector: 'button' }))
    assert.equal(sends, 0)
    const rect = await page.locator('canvas').boundingBox()
    await page.mouse.click(
      rect.x + rect.width * 0.39,
      rect.y + rect.height * 0.55,
    )
    await page.keyboard.type(' Chen')
    await page.mouse.click(
      rect.x + rect.width * 0.25,
      rect.y + rect.height * 0.65,
    )
    await new Promise((r) => setTimeout(r, 500))
    assert.equal(sends, 1)
    if (process.env.PROOF)
      await page.screenshot({ path: process.env.PROOF + '/drive.png' })
    await page.close()
    await mobile.getByText('Paused', { exact: true }).waitFor()
    await assert.rejects(
      second.call({ op: 'inspect', epoch: (await call('status')).epoch }),
    )
    await mobile.getByText('Take control', { exact: true }).click()
    await mobile.getByText('You have control').waitFor()
    await mobile.locator('#keyboard').click()
    await mobile.locator('#typing input').fill('temporary')
    for (const width of [320, 390, 568, 768]) {
      await mobile.setViewportSize({ width, height: width === 568 ? 320 : 844 })
      assert.ok(
        await mobile.evaluate(
          () =>
            document.documentElement.scrollWidth <= innerWidth &&
            document.querySelector('#preferences')!.getBoundingClientRect()
              .right <= innerWidth,
        ),
      )
    }
    await mobile.keyboard.press('Escape')
    for (const width of [320, 390, 568, 768, 1000]) {
      await mobile.setViewportSize({ width, height: width === 568 ? 320 : 844 })
      await mobile.locator('#preferences').click()
      const box = async (selector) => mobile.locator(selector).boundingBox()
      const action = await box('#control'),
        trigger = await box('#preferences'),
        menu = await box('#modes'),
        icon = await box('#preferences svg')
      assert.equal(action.x + action.width, trigger.x)
      assert.equal(action.height, trigger.height)
      assert.ok(
        Math.abs(icon.x + icon.width / 2 - trigger.x - trigger.width / 2) <= 1,
      )
      assert.equal(menu.x + menu.width, trigger.x + trigger.width)
      assert.ok(menu.y >= trigger.y + trigger.height && menu.x >= 8)
      await mobile.keyboard.press('Escape')
    }
    await mobile.getByText('Hand back', { exact: true }).click()
    await mobile.getByText('Agent control').waitFor()
    await assert.rejects(call('click', { selector: 'button' }))
    const fresh = (await call('status')).epoch
    await assert.rejects(
      c.call({ op: 'click', epoch: fresh, selector: 'button' }),
    )
    const data = await second.call({ op: 'inspect', epoch: fresh })
    assert.match(data.tree, /Chen/)
    assert.match(data.tree, /Sent/)
    assert.equal(sends, 1)
    await second.call({ op: 'handoff', epoch: fresh })
    await mobile.getByText('Paused', { exact: true }).waitFor()
    await stop()
    stop = await serve(dir)
    const again = await client(agent)
    assert.equal((await again.call({ op: 'status' })).mode, 'paused')
    again.close()
    const proc = spawn(process.execPath, [
      '--input-type=module',
      '-e',
      'import {mcp} from "./client.js";await mcp(process.argv[1])',
      agent,
    ])
    const lines = createInterface({ input: proc.stdout })
    for (const [id, method] of [
      'initialize',
      'tools/list',
      'tools/call',
    ].entries()) {
      proc.stdin.write(
        JSON.stringify({ id, method, params: { name: 'browser_status' } }) +
          '\n',
      )
      const [line] = await once(lines, 'line')
      const { result } = JSON.parse(line)
      if (id === 0) assert.ok(result.serverInfo)
      if (id === 1)
        assert.ok(result.tools.some((x) => x.name === 'browser_inspect'))
      if (id === 2) assert.match(result.content[0].text, /paused/)
    }
    proc.stdin.end()
    assert.equal((await once(proc, 'exit'))[0], 0)
  },
)

test(
  'alternate Puppeteer executable shares the same owner checks, action contract and viewer',
  { timeout: 30000 },
  async (t) => {
    const dir = mkdtempSync('/tmp/relay-swap-')
    const stop = await serve(dir, {
      executablePath: chromium.executablePath(),
      driver: join(process.cwd(), 'examples/puppeteer.js'),
    })
    let c, ui, browser
    t.after(async () => {
      c?.close()
      ui?.close()
      await browser?.close()
      await stop()
      rmSync(dir, { recursive: true, force: true })
    })
    c = await client(join(dir, 'agent.sock'))
    ui = await viewer(join(dir, 'viewer.sock'))
    browser = await chromium.launch({ chromiumSandbox: true })
    const site = createServer((_, res) =>
      res.end('<button>Continue</button>'),
    ).listen(0, '127.0.0.1')
    t.after(() => site.close())
    const { epoch, operations } = await c.call({ op: 'status' })
    assert.ok(!operations.includes('upload'))
    const first = await c.call({ op: 'inspect', epoch })
    await c.call({
      op: 'goto',
      url:
        'http://127.0.0.1:' +
        (site.address() as import('node:net').AddressInfo).port,
      epoch,
      ticket: first.last.next,
    })
    assert.match((await c.call({ op: 'inspect', epoch })).tree, /Continue/)
    const page = await browser.newPage()
    page.setDefaultTimeout(5000)
    await page.goto('file://' + ui.file)
    await page.waitForSelector('#shade', { state: 'hidden' })
    await page.locator('#control').click()
    await page.getByText('You have control').waitFor()
    await assert.rejects(c.call({ op: 'inspect', epoch }))
    await page.locator('#control').click()
    await page.getByText('Agent control').waitFor()
    assert.match(
      (
        await c.call({
          op: 'inspect',
          epoch: (await c.call({ op: 'status' })).epoch,
        })
      ).tree,
      /Continue/,
    )
  },
)

test('paired device must present a one-use invitation and loses control on revocation', async (t) => {
  const { WebSocket } = await import('ws')
  const { PNG } = await import('pngjs')
  const { default: decode } = (await import('jsqr')) as unknown as {
    default: (
      pixels: Uint8ClampedArray,
      w: number,
      h: number,
    ) => { data: string }
  }
  const dir = mkdtempSync('/tmp/br-pair-')
  const stop = await serve(dir)
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = (server.address() as import('node:net').AddressInfo).port
  await new Promise((r) => server.close(r))
  const origin = 'https://viewer.invalid'
  let ui, b
  t.after(async () => {
    ui?.close()
    await b?.close()
    await stop()
    rmSync(dir, { recursive: true, force: true })
  })
  ui = await viewer(join(dir, 'viewer.sock'), undefined, { origin, port })
  b = await chromium.launch({ chromiumSandbox: true })
  const desktop = await b.newPage()
  desktop.setDefaultTimeout(6000)
  await desktop.goto('file://' + ui.file)
  await desktop.locator('#pair').click()
  await desktop.locator('dialog img').waitFor()
  const png = PNG.sync.read(
    Buffer.from(
      (await desktop.locator('dialog img').getAttribute('src')).split(',')[1],
      'base64',
    ),
  )
  const url = new URL(
    decode(new Uint8ClampedArray(png.data), png.width, png.height).data,
  )
  assert.equal(url.origin, origin)
  const pair = () =>
    new WebSocket('ws://127.0.0.1:' + port, {
      headers: { Host: 'viewer.invalid', Origin: origin },
    })
  const mobile = pair()
  let resume, epoch
  mobile.on('message', (data, binary) => {
    if (binary) return
    const msg = JSON.parse(data.toString())
    if (msg.paired) resume = msg.paired
    if (msg.mode === 'agent' && !epoch) {
      epoch = msg.epoch
      mobile.send(JSON.stringify({ op: 'take', epoch }))
    }
  })
  await once(mobile, 'open')
  mobile.send(url.hash.slice(1))
  await desktop.getByText('Another viewer has control').waitFor()
  assert.ok(resume)
  const replay = pair()
  await once(replay, 'open')
  replay.send(url.hash.slice(1))
  assert.equal((await once(replay, 'close'))[0], 4003)
  await desktop.locator('#revoke').click()
  await desktop.getByText('Paused', { exact: true }).waitFor()
  const revoked = pair()
  await once(revoked, 'open')
  revoked.send(resume)
  assert.equal((await once(revoked, 'close'))[0], 4003)
})

test(
  'takeover consumes the first click and idle release needs an approved read-only page',
  { timeout: 30000 },
  async (t) => {
    const dir = mkdtempSync('/tmp/relay-modes-')
    let sensitive = false,
      hold
    const site = createServer(async (req, res) => {
      if (hold) await hold.promise
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.end(
        sensitive
          ? '<form><input type="password"></form>'
          : `<body style="margin:12%;background:#f8f5ef;color:#193d34;font:24px system-ui">
      <strong>Forma Studio</strong><hr style="margin:36px 0;border:0;border-top:1px solid #c9d7cf">
      <h1 style="font:64px Georgia">Open studio hours</h1>
      <p>Saturday, 10:30 am – 4:00 pm</p><p>Studio 3 · Printmaking and paper sculpture</p>`,
      )
    }).listen(0, '127.0.0.1')
    await once(site, 'listening')
    const url =
      'http://127.0.0.1:' +
      (site.address() as import('node:net').AddressInfo).port +
      '/'
    let stop, ui, b, c
    t.after(async () => {
      c?.close()
      ui?.close()
      await b?.close()
      await stop?.()
      site.close()
      rmSync(dir, { recursive: true, force: true })
    })
    const old = process.env.BROWSER_RELAY_AUTO_URL
    try {
      process.env.BROWSER_RELAY_AUTO_URL = url
      stop = await serve(dir)
    } finally {
      if (old === undefined) delete process.env.BROWSER_RELAY_AUTO_URL
      else process.env.BROWSER_RELAY_AUTO_URL = old
    }
    c = await client(join(dir, 'agent.sock'))
    const status = () => c.call({ op: 'status' })
    async function navigate() {
      const { epoch } = await status()
      const { last } = await c.call({ op: 'inspect', epoch })
      await c.call({ op: 'goto', url, epoch, ticket: last.next })
      await c.call({ op: 'inspect', epoch })
    }
    await navigate()
    ui = await viewer(join(dir, 'viewer.sock'))
    b = await chromium.launch({ chromiumSandbox: true })
    const p = await b.newPage({
      viewport: { width: 920, height: 627 },
      ...(process.env.RECORD
        ? {
            recordVideo: {
              dir: process.env.RECORD,
              size: { width: 920, height: 628 },
            },
          }
        : {}),
    })
    const show = async () => {
      if (process.env.RECORD) await p.waitForTimeout(850)
    }
    p.setDefaultTimeout(3000)
    const now = new Date('2026-01-01T01:00:00Z')
    await p.clock.install({ time: now })
    await p.clock.pauseAt(new Date(+now + 10000))
    await p.goto('file://' + ui.file)
    const ready = () => p.locator('#shade').waitFor({ state: 'hidden' })
    const mode = async (name) => {
      await ready()
      await p.locator('#preferences').click()
      if (process.env.PROOF && name === 'automatic')
        await p.screenshot({ path: process.env.PROOF + '/modes.png' })
      await show()
      await p.locator('input[value=' + name + ']').check()
    }
    const take = async () => {
      await ready()
      await p.locator('canvas').click()
      await p.getByText('You have control', { exact: true }).waitFor()
      await ready()
    }
    await ready()
    await show()
    hold = Promise.withResolvers()
    const loading = navigate()
    try {
      await p.locator('#stage[data-agent=busy]').waitFor()
      assert.equal(
        await p
          .locator('#stage')
          .evaluate((el) => getComputedStyle(el, '::after').opacity),
        '1',
      )
      await show()
    } finally {
      hold.resolve()
      await loading
    }
    await p.locator('#stage[data-agent=idle]').waitFor()
    await show()
    await mode('manual')
    await p.locator('canvas').click()
    await p.locator('#control').click()
    await p.getByText('You have control', { exact: true }).waitFor()
    assert.equal(await p.locator('#stage').getAttribute('data-agent'), null)
    await p.clock.fastForward(50000)
    assert.equal(await p.locator('#idle').isVisible(), false)
    await p.locator('#control').click()
    await p.getByText('Agent control', { exact: true }).waitFor()
    await mode('assisted')
    await show()
    await take()
    await p.clock.fastForward(29000)
    await p.locator('canvas').dispatchEvent('wheel', { deltaY: 8 })
    await p.clock.fastForward(29000)
    assert.equal(await p.locator('#idle').isVisible(), false)
    await p.clock.fastForward(1100)
    await p.getByText('Still working?').waitFor()
    if (process.env.PROOF)
      await p.screenshot({ path: process.env.PROOF + '/reminder.png' })
    await show()
    await p.locator('#stay').click()
    assert.equal((await status()).mode, 'human')
    await p.locator('#control').click()
    await p.getByText('Agent control', { exact: true }).waitFor()
    await mode('automatic')
    await show()
    await take()
    await p.clock.fastForward(30001)
    await p.getByText('Handing back in 10s').waitFor()
    await p.locator('canvas').dispatchEvent('wheel', { deltaY: 9 })
    await p.clock.fastForward(11000)
    assert.equal((await status()).mode, 'human')
    await p.clock.fastForward(20000)
    await p.getByText('Handing back in 10s').waitFor()
    for (let i = 0; i < 10; i++) {
      if (process.env.RECORD) await p.waitForTimeout(240)
      await p.clock.runFor(1000)
    }
    await p.getByText('Agent control', { exact: true }).waitFor()
    await assert.rejects(
      c.call({ op: 'back', epoch: (await status()).epoch }),
      /Inspect/,
    )
    await show()
    sensitive = true
    await navigate()
    await take()
    await p.clock.fastForward(30001)
    await p.getByText('Hand back manually when ready.').waitFor()
    await show()
    await p.clock.fastForward(60000)
    assert.equal((await status()).mode, 'human')
  },
)
