// A viewer whose page is hidden: it is sent no pictures, and shown again it
// takes no input until a picture made since is on it.
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { PNG } from 'pngjs'
import { WebSocketServer, type WebSocket } from 'ws'
import { viewer } from './view.js'
import { client, socket } from './client.js'
import { ordered } from './media.js'
import { serve } from './relay.js'
import { chrome, launchViewer, until, viewerClock, visible } from './probes.js'

type Page = Awaited<ReturnType<Awaited<ReturnType<typeof launchViewer>>['newPage']>>
type Told = { op: string; id?: number; on?: boolean; [key: string]: unknown }
const LATE = 'The current picture has not arrived'

function picture(r: number, g: number, b: number) {
  const png = new PNG({ width: 1280, height: 800 })
  for (let i = 0; i < png.data.length; i += 4) png.data.set([r, g, b, 255], i)
  return PNG.sync.write(png)
}
const RED = picture(255, 0, 0),
  BLUE = picture(0, 0, 255)
/** The colour in the middle of the picture the viewer shows. */
const colour = (page: Page) =>
  page.evaluate(() => {
    const [r, g, b, a] = document.querySelector('canvas')!.getContext('2d')!.getImageData(640, 700, 1, 1).data
    if (!a) return 'none'
    return r > 200 && g < 80 ? 'red' : b > 200 && r < 80 ? 'blue' : g > 100 && r < 80 ? 'green' : 'other'
  })
const shows = (page: Page, want: string) => until(async () => (await colour(page)) === want, want + ' picture', 6000)
/** As a browser does when another tab covers this one, or a phone locks. */
const hide = (page: Page, hidden: boolean) =>
  page.evaluate((hidden) => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
    document.dispatchEvent(new Event('visibilitychange'))
  }, hidden)
/** Every way to act on the page from the viewer. */
async function tryAll(page: Page) {
  await page.click('canvas')
  await page.evaluate(() => document.querySelector('canvas')!.focus())
  await page.keyboard.press('a')
  await page.evaluate(() => {
    const canvas = document.querySelector('canvas')!
    canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: 40, cancelable: true }))
    const clipboardData = new DataTransfer()
    clipboardData.setData('text', 'pasted')
    canvas.dispatchEvent(new ClipboardEvent('paste', { clipboardData, cancelable: true }))
    document.querySelector<HTMLInputElement>('#typing input')!.value = 'typed'
    document.querySelector<HTMLFormElement>('#typing')!.requestSubmit()
    document.querySelector<HTMLElement>('#enter')!.click()
    document.querySelector<HTMLElement>('#back')!.click()
  })
}
const ALL = ['point', 'key', 'scroll', 'text', 'text', 'key', 'back']

/** A viewer in control of a stand-in browser host, which the test plays. */
async function standIn(t: TestContext, { looking = true, clock = false } = {}) {
  const dir = mkdtempSync('/tmp/br-hidden-')
  const relay = createServer().listen(join(dir, 'viewer.sock'))
  const wss = new WebSocketServer({ server: relay })
  const got: Told[] = []
  let ws: WebSocket | undefined
  let joined = 0,
    marks = 0,
    epoch = ''
  const status = (more: { epoch?: string; [key: string]: unknown } = {}) => {
    epoch = more.epoch ?? 'e' + joined
    ws!.send(
      JSON.stringify({ mode: 'human', epoch, operations: [], busy: false, mine: true, asks: null, ...(looking ? { looking: true } : {}), ...more }),
    )
  }
  wss.on('connection', (now) => {
    ws = now
    joined++
    now.on('message', (data) => got.push(JSON.parse(data.toString())))
    status()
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
  const page = await browser.newPage()
  const advance = clock ? await viewerClock(page) : undefined
  await page.goto('file://' + ui.file)
  await visible(page, 'You have control')
  const count = (op: string) => got.filter((m) => m.op === op).length
  return {
    page,
    got,
    status,
    advance: advance!,
    joined: () => joined,
    drop: () => ws!.terminate(),
    /** Sends a picture and waits until the page has dealt with it. */
    async send(image: Buffer) {
      const before = count('ack')
      ws!.send(image)
      await until(async () => count('ack') > before, 'ack', 6000)
    },
    /** The next `looking` the page sends, which is `on`. */
    async told(on: boolean) {
      const said = await until(
        async () => {
          const last = got.filter((m) => m.op === 'looking').at(-1)
          return last?.on === on ? last : undefined
        },
        'looking ' + on,
        6000,
      )
      return said!
    },
    say: (msg: object) => ws!.send(JSON.stringify(msg)),
    tabs: () => ws!.send(JSON.stringify({ epoch, tabs: [{ host: 'one', active: true }, { host: 'two', active: false }] })),
    answer: (m: Told) => ws!.send(JSON.stringify({ id: m.id, result: { looking: m.on } })),
    /** What reached the host for the page, once all sent so far has. */
    async acted() {
      // A link to a step is looked up at once, after all that went before.
      const step = 's' + ++marks
      await page.evaluate((step) => void (location.hash = 'step=' + step), step)
      await until(async () => got.some((m) => m.step === step), 'all that was sent', 6000)
      return got.filter((m) => !['ack', 'looking', 'step'].includes(m.op)).map((m) => m.op)
    },
    /** Waits until the page has dealt with all it was sent so far. */
    async heard() {
      const host = 'mark' + ++marks
      ws!.send(JSON.stringify({ epoch, tabs: [{ host, active: true }] }))
      await until(() => page.evaluate((host) => document.querySelector('#host')!.textContent === host, host), host, 6000)
    },
  }
}

test('shown again, a viewer passes nothing on until the current picture shows', { skip: !chrome, timeout: 60000 }, async (t) => {
  const v = await standIn(t)
  await v.send(RED)
  await shows(v.page, 'red')
  await tryAll(v.page)
  assert.deepEqual(await v.acted(), ALL, 'a page never hidden passes on everything')
  v.got.length = 0

  await hide(v.page, true)
  v.answer(await v.told(false))
  await hide(v.page, false)
  const asked = await v.told(true)
  await tryAll(v.page)
  // Sent before the host heard the page is shown: it may be as old as the last.
  await v.send(BLUE)
  await tryAll(v.page)
  assert.deepEqual(await v.acted(), [])
  assert.equal(await v.page.evaluate(() => document.querySelector<HTMLInputElement>('#typing input')!.value), 'typed', 'text not sent is not lost')

  v.answer(asked)
  await v.send(BLUE)
  await shows(v.page, 'blue')
  assert.deepEqual(await v.acted(), [], 'nothing is kept to be sent later')
  await tryAll(v.page)
  assert.deepEqual(await v.acted(), ALL)
  v.got.length = 0

  // Hidden and shown again before the first answer: only the last one counts.
  await hide(v.page, true)
  const first = await v.told(false)
  await hide(v.page, false)
  const last = await v.told(true)
  v.answer(first)
  await v.send(RED)
  await tryAll(v.page)
  assert.deepEqual(await v.acted(), [])
  v.answer(last)
  await v.send(RED)
  await shows(v.page, 'red')

  // One still being decoded as the page is hidden is no current one either.
  await v.page.evaluate(() => {
    const decode = window.createImageBitmap
    window.createImageBitmap = async (...a: [ImageBitmapSource]) => {
      await new Promise((r) => document.addEventListener('decode', r, { once: true }))
      return decode(...a)
    }
  })
  const decoded = v.send(BLUE)
  await v.heard()
  await hide(v.page, true)
  v.answer(await v.told(false))
  await hide(v.page, false)
  v.answer(await v.told(true))
  await v.heard()
  await v.page.evaluate(() => document.dispatchEvent(new Event('decode')))
  await decoded
  await tryAll(v.page)
  assert.deepEqual(await v.acted(), [])
  // Control can still be returned.
  await v.page.click('#control')
  assert.deepEqual(await v.acted(), ['release'])
})

test('a viewer says so when the current picture does not arrive', { skip: !chrome, timeout: 60000 }, async (t) => {
  const v = await standIn(t, { clock: true })
  await v.send(RED)
  const said = () => v.page.evaluate(() => document.querySelector('#feedback')!.textContent)
  await hide(v.page, true)
  v.answer(await v.told(false))
  await v.advance(60000)
  assert.equal(await said(), '', 'nobody is there to read it')
  await hide(v.page, false)
  const asked = await v.told(true)
  await v.advance(2900)
  assert.equal(await said(), '')
  await v.advance(200)
  await visible(v.page, LATE)
  assert.match((await said())!, /scrolling and Back do not reach the page\. You can still change tab or open an address/)
  await tryAll(v.page)
  assert.deepEqual(await v.acted(), [])
  v.answer(asked)
  await v.send(BLUE)
  await shows(v.page, 'blue')
  assert.equal(await said(), '')
  await v.page.click('canvas')
  assert.deepEqual(await v.acted(), ['point'])

  // No picture is due while another viewer has control.
  await hide(v.page, true)
  await v.told(false)
  await hide(v.page, false)
  await v.told(true)
  v.status({ mine: false, epoch: 'other' })
  await visible(v.page, 'Another viewer has control')
  await v.advance(10000)
  assert.equal(await said(), '')

  // Somebody only watching is told that what they see may be old.
  v.status({ mode: 'agent', mine: false, epoch: 'agent' })
  await visible(v.page, 'Agent has control')
  v.answer(v.got.filter((m) => m.op === 'looking').at(-1)!)
  await v.send(RED)
  await shows(v.page, 'red')
  await hide(v.page, true)
  v.answer(await v.told(false))
  await hide(v.page, false)
  v.answer(await v.told(true))
  await v.advance(3100)
  await visible(v.page, 'This one may be old')
  await v.send(BLUE)
  await shows(v.page, 'blue')
  assert.equal(await said(), '')
})

test('a person can leave a tab that gives no picture', { skip: !chrome, timeout: 60000 }, async (t) => {
  const v = await standIn(t)
  const back = async () => {
    await hide(v.page, true)
    v.answer(await v.told(false))
    await hide(v.page, false)
    v.answer(await v.told(true))
    await v.heard()
    v.tabs()
    await until(() => v.page.evaluate(() => document.querySelectorAll('nav button').length === 2), 'two tabs', 6000)
    v.got.length = 0
  }
  await v.send(RED)
  await back()
  await tryAll(v.page)
  await v.page.evaluate(() => document.querySelectorAll<HTMLElement>('nav button')[1]!.click())
  // A picture of the tab being left does not count.
  await v.send(BLUE)
  await tryAll(v.page)
  assert.deepEqual(await v.acted(), ['tab'])
  v.status({ epoch: 'two' })
  v.say({ id: v.got.find((m) => m.op === 'tab')!.id, result: {} })
  await v.heard()
  await tryAll(v.page)
  assert.deepEqual(await v.acted(), ['tab'], 'the new tab has not been seen')
  await v.send(BLUE)
  await shows(v.page, 'blue')
  await tryAll(v.page)
  assert.deepEqual(await v.acted(), ['tab', ...ALL])

  for (const reply of [{ result: {} }, { error: 'Refused before acting: no.' }]) {
    await back()
    await v.page.evaluate(() => {
      document.querySelector<HTMLInputElement>('#tools input')!.value = 'https://three.example/'
      document.querySelector<HTMLFormElement>('#tools')!.requestSubmit()
    })
    // The page being left can still be drawn while the address loads.
    await v.send(RED)
    await tryAll(v.page)
    assert.deepEqual(await v.acted(), ['goto'])
    const { id } = v.got.find((m) => m.op === 'goto')!
    v.got.length = 0
    v.say({ id, ...reply })
    const asked = await v.told(true)
    assert.deepEqual(v.got.filter((m) => m.op === 'looking').map((m) => m.on), [false, true], 'filmed afresh')
    await v.send(RED)
    await tryAll(v.page)
    assert.deepEqual(await v.acted(), [])
    v.answer(asked)
    await v.send(RED)
    await shows(v.page, 'red')
    await v.page.click('canvas')
    assert.deepEqual(await v.acted(), ['point'])
  }
})

test('a stream change goes after those still held for an action', () => {
  const made: string[] = []
  const changes = ordered<{ epoch: string; name: string }>((msg) => made.push(msg.name))
  const first = changes.add({ epoch: 'a', name: 'on' }, false)!
  const off = changes.add({ epoch: 'a', name: 'off' }, false)!
  assert.deepEqual(made, [], 'a new epoch waits')
  first()
  assert.equal(changes.add({ epoch: 'a', name: 'on again' }, false), undefined)
  off()
  assert.deepEqual(made, ['on', 'off', 'on again'])
  assert.ok(changes.add({ epoch: 'b', name: 'next' }, false))
  changes.flush()
  assert.equal(made.at(-1), 'next')
})

test('a viewer of an older host works as it did', { skip: !chrome, timeout: 60000 }, async (t) => {
  const v = await standIn(t, { looking: false })
  await v.send(RED)
  await hide(v.page, true)
  await hide(v.page, false)
  await tryAll(v.page)
  assert.deepEqual(await v.acted(), ALL)
  assert.equal(v.got.filter((m) => m.op === 'looking').length, 0)
  await hide(v.page, true)
  await v.send(BLUE)
  await shows(v.page, 'blue')
})

test('a hidden viewer that loses its connection says it is hidden on the next', { skip: !chrome, timeout: 60000 }, async (t) => {
  const v = await standIn(t)
  await v.send(RED)
  await hide(v.page, true)
  await v.told(false)
  v.got.length = 0
  v.drop()
  await until(async () => v.joined() === 2, 'reconnect', 8000)
  v.answer(await v.told(false))
  await hide(v.page, false)
  v.answer(await v.told(true))
  await tryAll(v.page)
  assert.deepEqual(await v.acted(), [])
  await v.send(BLUE)
  await v.page.click('canvas')
  assert.deepEqual(await v.acted(), ['point'])

  // Shown before it is back: the next connection takes it for shown.
  await hide(v.page, true)
  v.answer(await v.told(false))
  v.drop()
  await visible(v.page, 'Disconnected')
  await hide(v.page, false)
  v.got.length = 0
  await until(async () => v.joined() === 3, 'reconnect', 8000)
  await visible(v.page, 'You have control')
  await tryAll(v.page)
  assert.deepEqual(await v.acted(), [])
  await v.send(RED)
  await v.page.click('canvas')
  assert.deepEqual(await v.acted(), ['point'])
  assert.equal(v.got.filter((m) => m.op === 'looking').length, 0)
})

/** A real browser host, its agent, and a site of coloured pages. */
async function real(t: TestContext) {
  const dir = mkdtempSync('/tmp/br-hidden-')
  const clicked: string[] = []
  const site = createServer((req, res) => {
    const url = new URL(req.url!, 'http://site')
    if (url.pathname === '/clicked') clicked.push(url.search)
    res.setHeader('content-type', 'text/html')
    const page = `<title>${url.pathname}</title><body onclick="fetch('/clicked?${url.pathname.slice(1)}')" style="margin:0;background:${url.pathname.slice(1)}"><button>Go</button> <a target=_blank href="http://localhost:${port}/blue">Open</a>`
    setTimeout(() => res.end(page), Number(url.searchParams.get('wait')))
  }).listen(0, '127.0.0.1')
  await once(site, 'listening')
  const { port } = site.address() as AddressInfo
  const stop = await serve(dir)
  const agent = await client(join(dir, 'agent.sock'))
  t.after(async () => {
    agent.close()
    await stop()
    site.closeAllConnections()
    site.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const act = async (op: string, params = {}) => {
    const { epoch } = await agent.call({ op: 'status' })
    const { last } = await agent.call({ op: 'inspect', epoch })
    return agent.call({ op, epoch, ticket: last!.next, ...params })
  }
  return {
    dir,
    port,
    agent,
    act,
    /** Clicks the site was told of, on every page or one of them. */
    clicks: (on = '') => clicked.filter((page) => page.endsWith(on)).length,
    open: (path: string) => act('goto', { url: `http://127.0.0.1:${port}/${path}` }),
  }
}

test('viewers in covered tabs get no pictures, and the agent works on', { skip: !chrome, timeout: 90000 }, async (t) => {
  const { dir, port, agent, act, open, clicks } = await real(t)
  const ui = await viewer(join(dir, 'viewer.sock'))
  const browser = await launchViewer()
  t.after(async () => {
    await browser.close()
    ui.close()
  })
  await open('red')
  const first = await browser.newPage()
  await first.goto('file://' + ui.file)
  await shows(first, 'red')
  const cover = await browser.newPage({ tab: true })
  const covered = () => first.evaluate(() => document.hidden)
  await cover.send('Page.bringToFront')
  await until(covered, 'covered tab', 6000)

  // Nobody looks. The agent's own reads, screenshots and actions go on.
  await open('blue')
  const { epoch } = await agent.call({ op: 'status' })
  assert.match((await agent.call({ op: 'inspect', epoch })).tree!, /Go/)
  assert.ok((await agent.call({ op: 'screenshot', epoch })).image)
  await act('click', { selector: 'button' })
  await until(async () => clicks() === 1, 'click', 6000)
  assert.equal(await colour(first), 'red')
  await first.send('Page.bringToFront')
  await shows(first, 'blue')

  // Another viewer, in a window of its own, is not held up by a covered one.
  await cover.send('Page.bringToFront')
  await until(covered, 'covered tab', 6000)
  const second = await browser.newPage()
  await second.goto('file://' + ui.file)
  await shows(second, 'blue')
  await open('green')
  await shows(second, 'green')
  assert.equal(await colour(first), 'blue')
  // The page is still. The picture on hand is sent to the one that returns.
  await first.send('Page.bringToFront')
  await shows(first, 'green')
  assert.equal(await second.evaluate(() => document.hidden), false)

  // Covered while in control: control is kept, and works on return.
  await first.click('#control')
  await visible(first, 'You have control')
  await shows(first, 'green')
  await cover.send('Page.bringToFront')
  await until(covered, 'covered tab', 6000)
  assert.equal((await agent.call({ op: 'status' })).mode, 'human')
  await first.send('Page.bringToFront')
  await shows(first, 'green')
  await until(
    async () => {
      await first.click('canvas')
      return clicks() > 1
    },
    'click by the person',
    6000,
  )

  // An address opened at the instant of return: no click lands until it shows.
  await cover.send('Page.bringToFront')
  await until(covered, 'covered tab', 6000)
  await first.evaluate((url) => {
    const open = () => {
      document.querySelector<HTMLInputElement>('#tools input')!.value = url
      document.querySelector<HTMLFormElement>('#tools')!.requestSubmit()
    }
    document.addEventListener('visibilitychange', open, { once: true })
  }, `http://127.0.0.1:${port}/red?wait=1000`)
  await first.send('Page.bringToFront')
  await until(async () => !(await covered()), 'uncovered tab', 6000)
  await first.click('canvas')
  await shows(first, 'red')
  assert.equal(clicks('red'), 0)
  await until(
    async () => {
      await first.click('canvas')
      return clicks('red') > 0
    },
    'click on the new page',
    6000,
  )
})

test('a viewer shown again during an action does not wait for it', { skip: !chrome, timeout: 60000 }, async (t) => {
  const { dir, agent, act, open } = await real(t)
  await open('red')
  const ws = socket(join(dir, 'viewer.sock'))
  t.after(() => ws.terminate())
  let shown = '',
    looks = 0,
    answered = 0,
    pictures = 0
  ws.on('message', (data, binary) => {
    if (binary) {
      // As in the viewer, only one after the last answer is current.
      if (answered === looks) pictures++
      return ws.send('{"op":"ack"}')
    }
    const { id, result, tabs } = JSON.parse(data.toString())
    if (result?.looking !== undefined) answered = id
    if (tabs) shown = tabs.find((tab: { active: boolean }) => tab.active).host
  })
  const look = (on: boolean) => {
    pictures = 0
    ws.send(JSON.stringify({ op: 'looking', id: ++looks, on }))
  }
  const connected = () => assert.equal(ws.readyState, ws.OPEN, 'the host closed the connection')
  await until(async () => pictures, 'picture', 6000)
  let done = false
  const loading = open('green?wait=3000').then(() => (done = true))
  await new Promise((r) => setTimeout(r, 500))
  look(false)
  await new Promise((r) => setTimeout(r, 200))
  look(true)
  await until(async () => pictures, 'picture during the action', 1500)
  assert.equal(done, false)
  await loading

  // An action that leaves the tab: whatever is asked meanwhile, the new one shows.
  await act('click', { selector: 'a' }).catch((e) => assert.match(e.message, /uncertain/))
  const tabs = async () => (await agent.call({ op: 'inspect', epoch: (await agent.call({ op: 'status' })).epoch })).tabs
  await until(async () => (await tabs())?.length === 2, 'second tab', 6000)
  for (const [index, host] of [[1, 'localhost'], [0, '127.0.0.1'], [1, 'localhost']] as const) {
    const moving = act('tab', { index })
    // Each once the last is answered: the host cuts off whoever lets answers pile up.
    const flap = setInterval(() => answered === looks && (look(false), look(true)), 5)
    try {
      await moving
    } finally {
      clearInterval(flap)
    }
    await until(async () => (connected(), shown.startsWith(host)), host, 6000)
    look(false)
    look(true)
    await until(async () => (connected(), pictures), 'picture of ' + host, 3000)
    assert.ok(shown.startsWith(host), shown)
  }
})
