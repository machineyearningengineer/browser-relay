import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { launchViewer, chrome, rect, visible, viewerClock, until } from './probes.js'
import { setTimeout as delay } from 'node:timers/promises'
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
    const ref = snapshot.tree.match(/@(e[0-9]+) textbox/)[1]
    await call('fill', {
      selector: '@' + ref,
      text: 'Alex',
      ticket: snapshot.last.next,
    })
    second = await client(agent)
    await assert.rejects(second.call({ op: 'inspect', epoch }), /occupied/)
    ui = await viewer(screen)
    browser = await launchViewer()
    const page = await browser.newPage()
    await page.setViewport({ width: 1000, height: 860 })
    page.setDefaultTimeout(5000)
    const mobile = await browser.newPage()
    await mobile.setViewport({ width: 390, height: 844 })
    mobile.setDefaultTimeout(5000)
    // This viewer claims the other platform, so Cmd and Ctrl must be translated.
    const viewerMac = process.platform !== 'darwin'
    await page.evaluateOnNewDocument((mac) => {
      Object.defineProperty(navigator, 'platform', {
        get: () => (mac ? 'MacIntel' : 'Win32'),
      })
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: async (t: string) => void ((window as any).copied = t) },
      })
    }, viewerMac)
    const primary = { modifiers: viewerMac ? 4 : 2 }
    for (const p of [page, mobile]) {
      await p.goto('file://' + ui.file)
      await p.waitForSelector('#shade', { hidden: true })
      assert.equal(
        await p.evaluate(() => document.body.scrollWidth <= innerWidth),
        true,
      )
    }
    const stage = await rect(page, 'canvas')
    assert.equal(
      await page.evaluate(() => document.querySelector('header')!.offsetHeight),
      52,
    )
    await delay(250)
    if (process.env.PROOF)
      await page.screenshot({ path: process.env.PROOF + '/watch.png' })
    await page.mouse.click(
      stage.x + stage.width * 0.25,
      stage.y + stage.height * 0.65,
    )
    await visible(page, 'You have control')
    // A touch double tap arrives as two single clicks; the second misses the page too.
    await page.mouse.click(
      stage.x + stage.width * 0.25,
      stage.y + stage.height * 0.65,
    )
    await page.waitForSelector('#shade', { hidden: true })
    await visible(mobile, 'Another viewer has control')
    assert.deepEqual(await rect(page, 'canvas'), stage)
    assert.equal(stage.y, 60)
    assert.equal(
      await page.evaluate(() =>
        document.querySelector('#typing')!.checkVisibility(),
      ),
      false,
    )
    await page.click('#site')
    await page.waitForSelector('#tools input', { visible: true })
    await page.keyboard.press('Escape')
    // Escape twice leaves the page for the controls under it.
    await page.evaluate(() => document.querySelector('canvas')!.focus())
    // Holding Escape repeats the key; that is still one press.
    await page.keyboard.press('Escape', { repeats: 3 })
    assert.equal(await page.evaluate(() => document.activeElement!.tagName), 'CANVAS')
    await delay(600)
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    assert.equal(await page.evaluate(() => document.activeElement!.id), 'control')
    await assert.rejects(call('screenshot'))
    await assert.rejects(call('click', { selector: 'button' }))
    assert.equal(sends, 0)
    await delay(500)
    const area = await rect(page, 'canvas')
    await page.mouse.click(
      area.x + area.width * 0.39,
      area.y + area.height * 0.55,
    )
    // Shortcuts reach the page: select all, type over it, then copy it back.
    await page.keyboard.press('a', primary)
    await page.keyboard.type('Sam')
    // AltGr (Ctrl+Alt) types a character on any host.
    await page.keyboard.press('@', { modifiers: 3 })
    await page.keyboard.type('Chen')
    await page.keyboard.press('a', primary)
    // Only the plain copy shortcut copies.
    await page.keyboard.press('c', { modifiers: primary.modifiers | 8 })
    await delay(300)
    assert.equal(await page.evaluate(() => (window as any).copied), undefined)
    await page.keyboard.press('c', primary)
    await until(
      () => page.evaluate(() => (window as any).copied === 'Sam@Chen'),
      'copied text',
      5000,
    )
    await page.mouse.click(
      area.x + area.width * 0.25,
      area.y + area.height * 0.65,
    )
    await new Promise((r) => setTimeout(r, 500))
    assert.equal(sends, 1)
    if (process.env.PROOF)
      await page.screenshot({ path: process.env.PROOF + '/drive.png' })
    await page.close()
    await visible(mobile, 'Paused')
    await assert.rejects(
      second.call({ op: 'inspect', epoch: (await call('status')).epoch }),
    )
    // A human's dropped session stays private, but the blank screen still takes a tap.
    await visible(mobile, 'Tap to take control')
    await delay(300)
    assert.equal(await mobile.evaluate(() => !document.querySelector<HTMLElement>('#shade')!.hidden), true)
    const blank = await rect(mobile, 'canvas')
    await mobile.mouse.click(blank.x + blank.width / 2, blank.y + blank.height / 2)
    await visible(mobile, 'You have control')
    await mobile.click('#keyboard')
    await mobile.click('#typing input')
    await mobile.keyboard.type('temporary')
    for (const width of [320, 390, 568, 768]) {
      await mobile.setViewport({ width, height: width === 568 ? 320 : 844 })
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
      await mobile.setViewport({ width, height: width === 568 ? 320 : 844 })
      // Let the resize event land first: it closes an open menu by design.
      await until(
        () => mobile.evaluate((w) => innerWidth === w, width),
        'viewport ' + width,
        5000,
      )
      await mobile.evaluate(
        () =>
          new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
      )
      await mobile.click('#preferences')
      assert.ok(await mobile.evaluate(() => document.querySelector('#modes')!.matches(':popover-open')))
      // Measure in one frame so a settling layout cannot skew the comparison.
      const [action, trigger, menu, icon] = await mobile.evaluate(() =>
        ['#control', '#preferences', '#modes', '#preferences svg'].map((s) => {
          const { x, y, width, height } = document
            .querySelector(s)!
            .getBoundingClientRect()
          return { x, y, width, height }
        }),
      )
      assert.equal(action.x + action.width, trigger.x)
      assert.equal(action.height, trigger.height)
      assert.ok(
        Math.abs(icon.x + icon.width / 2 - trigger.x - trigger.width / 2) <= 1,
      )
      assert.ok(Math.abs(menu.x + menu.width - trigger.x - trigger.width) <= 1)
      assert.ok(menu.y + menu.height <= trigger.y && menu.x >= 8)
      await mobile.keyboard.press('Escape')
    }
    await mobile.click('#control')
    await visible(mobile, 'Agent has control')
    await assert.rejects(call('click', { selector: 'button' }))
    const fresh = (await call('status')).epoch
    await assert.rejects(
      c.call({ op: 'click', epoch: fresh, selector: 'button' }),
    )
    const data = await second.call({ op: 'inspect', epoch: fresh })
    assert.match(data.tree, /Sam@Chen/)
    assert.doesNotMatch(data.tree, /Alex/)
    assert.match(data.tree, /Sent/)
    assert.equal(sends, 1)
    // Agents name keys; letters and inherited names are not keys.
    for (const key of ['a', 'constructor']) {
      const { last } = await second.call({ op: 'inspect', epoch: fresh })
      await assert.rejects(
        second.call({ op: 'key', epoch: fresh, key, ticket: last.next }),
        /Unknown key/,
      )
    }
    await second.call({ op: 'handoff', epoch: fresh })
    await visible(mobile, 'Paused')
    // An agent's handoff keeps the picture, and tapping it takes control.
    await mobile.waitForSelector('#shade', { hidden: true })
    if (process.env.PROOF)
      await mobile.screenshot({ path: process.env.PROOF + '/handoff.png' })
    const paused = await rect(mobile, 'canvas')
    await mobile.mouse.click(paused.x + paused.width / 2, paused.y + paused.height / 2)
    await visible(mobile, 'You have control')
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
    // A service restart costs one failed call at most, never the adapter.
    await stop()
    stop = await serve(dir)
    proc.stdin.write(
      JSON.stringify({
        id: 3,
        method: 'tools/call',
        params: { name: 'browser_status' },
      }) + '\n',
    )
    const [line] = await once(lines, 'line')
    assert.match(JSON.parse(line).result.content[0].text, /paused/)
    proc.stdin.end()
    assert.equal((await once(proc, 'exit'))[0], 0)
  },
)

test(
  'alternate driver executable shares the same owner checks, action contract and viewer',
  { timeout: 30000 },
  async (t) => {
    const dir = mkdtempSync('/tmp/relay-swap-')
    const stop = await serve(dir, {
      executablePath: chrome,
      driver: join(process.cwd(), 'examples/reader.js'),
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
    browser = await launchViewer()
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
    await page.waitForSelector('#shade', { hidden: true })
    await page.click('#control')
    await visible(page, 'You have control')
    await assert.rejects(c.call({ op: 'inspect', epoch }))
    await page.click('#control')
    await visible(page, 'Agent has control')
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
  ui = await viewer(join(dir, 'viewer.sock'), undefined, {
    origin,
    port,
    devices: dir,
  })
  b = await launchViewer()
  const desktop = await b.newPage()
  desktop.setDefaultTimeout(6000)
  await desktop.goto('file://' + ui.file)
  await desktop.click('#pair')
  await desktop.waitForSelector('dialog img', { visible: true })
  const png = PNG.sync.read(
    Buffer.from(
      (
        await desktop.evaluate(() =>
          document.querySelector('dialog img')!.getAttribute('src'),
        )
      ).split(',')[1],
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
  await visible(desktop, 'Another viewer has control')
  assert.ok(resume)
  const replay = pair()
  await once(replay, 'open')
  replay.send(url.hash.slice(1))
  assert.equal((await once(replay, 'close'))[0], 4003)
  await desktop.click('#revoke')
  await visible(desktop, 'Paused')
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
    b = await launchViewer()
    const p = await b.newPage()
    await p.setViewport({ width: 920, height: 627 })
    const show = async () => {}
    p.setDefaultTimeout(3000)
    const advance = await viewerClock(p)
    await p.goto('file://' + ui.file)
    const ready = () => p.waitForSelector('#shade', { hidden: true })
    const mode = async (name) => {
      await ready()
      await p.click('#preferences')
      if (process.env.PROOF && name === 'automatic')
        await p.screenshot({ path: process.env.PROOF + '/modes.png' })
      await show()
      await p.click('input[value=' + name + ']')
    }
    const take = async () => {
      await ready()
      await p.click('canvas')
      await visible(p, 'You have control')
      await ready()
    }
    await ready()
    await show()
    hold = Promise.withResolvers()
    const loading = navigate()
    try {
      await p.waitForSelector('#stage[data-agent=busy]', { visible: true })
      assert.equal(
        await p.evaluate(
          () =>
            getComputedStyle(document.querySelector('#stage')!, '::after')
              .opacity,
        ),
        '1',
      )
      await show()
    } finally {
      hold.resolve()
      await loading
    }
    await p.waitForSelector('#stage[data-agent=idle]', { visible: true })
    await show()
    await mode('manual')
    await p.click('canvas')
    await p.click('#control')
    await visible(p, 'You have control')
    assert.equal(
      await p.evaluate(() =>
        document.querySelector('#stage')!.getAttribute('data-agent'),
      ),
      null,
    )
    await advance(50000)
    assert.equal(
      await p.evaluate(() =>
        document.querySelector('#idle')!.checkVisibility(),
      ),
      false,
    )
    await p.click('#control')
    await visible(p, 'Agent has control')
    await mode('assisted')
    await show()
    await take()
    await advance(29000)
    await p.evaluate(() =>
      document
        .querySelector('canvas')!
        .dispatchEvent(new WheelEvent('wheel', { deltaY: 8 })),
    )
    await advance(29000)
    assert.equal(
      await p.evaluate(() =>
        document.querySelector('#idle')!.checkVisibility(),
      ),
      false,
    )
    await advance(1100)
    await visible(p, 'Still working?')
    if (process.env.PROOF)
      await p.screenshot({ path: process.env.PROOF + '/reminder.png' })
    await show()
    await p.click('#stay')
    assert.equal((await status()).mode, 'human')
    await p.click('#control')
    await visible(p, 'Agent has control')
    await mode('automatic')
    await show()
    await take()
    await advance(30001)
    await visible(p, 'Handing back in 10s')
    await p.evaluate(() =>
      document
        .querySelector('canvas')!
        .dispatchEvent(new WheelEvent('wheel', { deltaY: 9 })),
    )
    await advance(11000)
    assert.equal((await status()).mode, 'human')
    await advance(20000)
    await visible(p, 'Handing back in 10s')
    for (let i = 0; i < 10; i++) {
      await advance(1000)
    }
    await visible(p, 'Agent has control')
    await assert.rejects(
      c.call({ op: 'back', epoch: (await status()).epoch }),
      /Inspect/,
    )
    await show()
    sensitive = true
    await navigate()
    await take()
    await advance(30001)
    await visible(p, 'Hand back manually when ready.')
    await show()
    await advance(60000)
    assert.equal((await status()).mode, 'human')
  },
)
