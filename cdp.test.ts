import test from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  symlinkSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { chrome } from './probes.js'
import { serve } from './relay.js'
import { socket } from './client.js'
import { connect, sessions } from './sdk.js'
import { input, pixels } from './terminal.js'
import type { Status } from './protocol.js'
import type { WebSocket } from 'ws'
import { grantTestAgent } from './testing.js'

// ws emits the messages of one read synchronously, so a listener added
// between awaits misses some. Each viewer socket queues from the start.
type Inbox = { queue: [Buffer, boolean][]; error?: Error; wake?: () => void }
const inboxes = new WeakMap<WebSocket, Inbox>()
function viewer(path: string) {
  const ws = socket(path)
  const inbox: Inbox = { queue: [] }
  ws.on('message', (raw: Buffer, binary: boolean) => {
    inbox.queue.push([raw, binary])
    inbox.wake?.()
  })
  // A failed connection rejects the waiting reader instead of crashing.
  ws.on('error', (error) => {
    inbox.error = error
    inbox.wake?.()
  })
  inboxes.set(ws, inbox)
  return ws
}
// Skips earlier messages. Every frame is acked, or the core sends no more.
async function next(
  ws: WebSocket,
  want: (raw: Buffer, binary: boolean) => boolean,
  ms: number,
  missing: string,
) {
  const inbox = inboxes.get(ws)!
  const deadline = Date.now() + ms
  for (;;) {
    for (let item; (item = inbox.queue.shift()); ) {
      const [raw, binary] = item
      if (binary) ws.send('{"op":"ack"}')
      if (want(raw, binary)) return raw
    }
    if (inbox.error) throw inbox.error
    const left = deadline - Date.now()
    if (left <= 0) throw Error(missing)
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, left)
      inbox.wake = () => (clearTimeout(timer), resolve())
    })
    inbox.wake = undefined
  }
}
async function state(ws: WebSocket, mode: string) {
  const raw = await next(
    ws,
    (raw, binary) => !binary && JSON.parse(raw.toString()).mode === mode,
    3500,
    'Missing ' + mode + ' status',
  )
  return JSON.parse(raw.toString())
}
const frame = (ws: WebSocket) =>
  next(ws, (_, binary) => binary, 4000, 'Missing frame')
test(
  'CDP session reconnects, validates targets and keeps one human owner',
  { timeout: 20000 },
  async (t) => {
    const home = mkdtempSync('/tmp/br-cdp-'),
      dir = join(home, '.browser-relay', 'demo')
    mkdirSync(dir, { recursive: true })
    const old = process.env.HOME
    const site = createServer((req, res) =>
      res
        .writeHead(200, { 'Content-Type': 'text/html' })
        .end(
          '<input id="name" aria-label="Name"><div contenteditable role=textbox aria-label="Bio"><p><br></p></div><div role=textbox aria-label="Cell" tabindex=0 style="min-height:20px" onclick="if(!this.firstChild){const e=document.createElement(\'div\');e.contentEditable=true;this.append(e);e.focus()}"></div><button onclick="document.querySelector(\'h1\').textContent=++count"><span>Save</span></button><h1>Ready</h1><script>let count=0</script><input type=file onchange="document.title=this.files[0].name"><select onchange="document.title=this.value"><option>One</option><option>Two</option></select><a target=_blank href="/other">Other</a>',
        ),
    ).listen(0, '127.0.0.1')
    await once(site, 'listening')
    t.after(() => {
      site.close()
      if (old === undefined) delete process.env.HOME
      else process.env.HOME = old
      rmSync(home, { recursive: true, force: true })
    })
    const uploads = join(home, 'uploads')
    mkdirSync(uploads)
    writeFileSync(join(uploads, 'demo.txt'), 'fixture')
    writeFileSync(join(home, 'outside.txt'), 'out of scope')
    symlinkSync('../outside.txt', join(uploads, 'link.txt'))
    symlinkSync('..', join(uploads, 'up'))
    grantTestAgent(dirname(dir))
    const stop = await serve(dir, { executablePath: chrome, uploads })
    process.env.HOME = home
    const a = await connect('demo')
    let b: typeof a | undefined
    let ws: WebSocket | undefined
    try {
      const first = await a.inspect()
      assert.deepEqual(await sessions(), [
        { name: 'demo', engine: 'custom', busy: false, mode: 'agent' },
      ])
      const url =
        'http://127.0.0.1:' +
        (site.address() as import('node:net').AddressInfo).port
      await a.act(first, 'goto', { url })
      const form = await a.inspect()
      const selector = form.tree!.match(/(@e\d+) textbox/)![1]
      await a.act(form, 'fill', { selector, text: 'Alex' })
      await assert.rejects(
        a.act(form, 'fill', { selector, text: 'Wrong' }),
        /Stale/,
      )
      const after = await a.inspect()
      assert.match(after.tree!, /Alex/)
      await assert.rejects(
        a.act(after, 'fill', { selector, text: 'Wrong' }),
        /Refused before acting: Inspect again/,
      )
      const failed = await a.resume(after.last!.next)
      assert.equal(failed.receipt, 'refused')
      // Rich-text editors take typed text; a refused action leaves the page untouched.
      const rich = failed.snapshot!
      const bio = rich.tree!.match(/(@e\d+) textbox "Bio"/)![1]
      // Field edits keep refs, so a second field needs no fresh inspect.
      const name = rich.tree!.match(/(@e\d+) textbox "Name"/)![1]
      const next = await a.act(rich, 'fill', {
        selector: bio,
        text: 'Go and\nPostgres',
      })
      await a.act(next, 'fill', { selector: name, text: 'Alex' })
      // A click-to-edit cell (Coda, Airtable) mounts its editor on click. The
      // agent opens it and names the editor, which has no role or name here.
      const grid = await a.inspect()
      const cell = grid.tree!.match(/(@e\d+) textbox "Cell"/)![1]
      await assert.rejects(
        a.act(grid, 'fill', { selector: cell, text: 'Remote OK' }),
        /Refused before acting: Expected a text field. If this is a cell/,
      )
      const untouched = (await a.resume(grid.last!.next)).snapshot!
      assert.doesNotMatch(untouched.tree!, /focused @e\d+ generic|Remote OK/)
      await a.act(untouched, 'click', {
        selector: untouched.tree!.match(/(@e\d+) textbox "Cell"/)![1],
      })
      const opened = await a.inspect()
      const editor = opened.tree!.match(/focused (@e\d+) generic/)
      assert.ok(editor, opened.tree)
      await a.act(opened, 'fill', { selector: editor[1], text: 'Remote OK' })
      const typed = await a.inspect()
      assert.match(typed.tree!, /Remote OK/)
      assert.match(typed.tree!, /Go and/)
      assert.match(typed.tree!, /Postgres/)
      const button = typed.tree!.match(/(@e\d+) button/)![1]
      await assert.rejects(
        a.act(typed, 'fill', { selector: button, text: 'No' }),
        /Refused before acting: Expected a text field/,
      )
      const refused = await a.resume(typed.last!.next)
      assert.equal(refused.receipt, 'refused')
      assert.doesNotMatch(refused.snapshot!.tree!, /heading "1"/)
      const saved = refused.snapshot!
      const save = saved.tree!.match(/(@e\d+) button/)![1]
      await a.act(saved, 'click', { selector: save })
      a.close()
      b = await connect('demo')
      const resumed = await b.resume(saved.last!.next)
      assert.equal(resumed.receipt, 'completed')
      assert.match(resumed.snapshot!.tree!, /heading "1"/)
      assert.equal((await b.resume('missing')).receipt, 'unknown')
      const path = join(dir, 'viewer.sock')
      ws = viewer(path)
      const watching = await state(ws, 'agent')
      const jpeg = await frame(ws)
      assert.match(pixels(jpeg, 80, 25, true), /a=T,f=24/)
      assert.match(pixels(jpeg, 80, 25, false), /1337;File=inline=1/)
      ws.send(JSON.stringify({ op: 'take', epoch: watching.epoch }))
      const mine = await state(ws, 'human')
      assert.ok(mine.mine)
      await frame(ws)
      await assert.rejects(b.inspect(), /paused/)
      assert.equal((await b.resume()).snapshot, undefined)
      ws.terminate()
      await once(ws, 'close')
      ws = viewer(path)
      const paused = await state(ws, 'paused')
      ws.send(JSON.stringify({ op: 'take', epoch: paused.epoch }))
      const again = await state(ws, 'human')
      ws.send(JSON.stringify({ op: 'release', epoch: again.epoch }))
      await state(ws, 'agent')
      await assert.rejects(
        b.act(resumed.snapshot!, 'click', { selector: 'button' }),
        /Control changed/,
      )
      const current = await b.resume()
      assert.match(current.snapshot!.tree!, /heading "1"/)
      assert.match(current.snapshot!.tree!, /Alex/)
      await assert.rejects(
        b.act(current.snapshot!, 'select', {
          selector: 'select',
          text: 'Three',
        }),
        /Refused before acting: No single option labelled "Three". Options: \["One","Two"\]/,
      )
      await b.act(await b.inspect(), 'select', {
        selector: 'select',
        text: 'Two',
      })
      assert.match((await b.inspect()).tree!, /RootWebArea "Two"/)
      const started = Date.now()
      for (const file of [
        '../outside.txt',
        'link.txt',
        '../missing.txt',
        'up/missing.txt',
        'demo.txt/child',
      ]) {
        await assert.rejects(
          b.act(await b.inspect(), 'upload', {
            selector: 'input[type=file]',
            file,
          }),
          /Refused before acting: Invalid upload/,
        )
      }
      assert.ok(Date.now() - started < 2000, 'out-of-root paths refuse at once')
      await b.act(await b.inspect(), 'upload', {
        selector: 'input[type=file]',
        file: 'demo.txt',
      })
      assert.match((await b.inspect()).tree!, /RootWebArea "demo.txt"/)
      // A file still syncing into the root is waited for.
      const seen = await b.inspect()
      const late = setTimeout(
        () => writeFileSync(join(uploads, 'late.txt'), 'late'),
        300,
      )
      await b.act(seen, 'upload', {
        selector: 'input[type=file]',
        file: 'late.txt',
      })
      clearTimeout(late)
      assert.match((await b.inspect()).tree!, /RootWebArea "late.txt"/)
      // Opening another target may invalidate the in-flight observation.
      await b
        .act(await b.inspect(), 'click', { selector: 'a' })
        .catch((error) => assert.match(error.message, /uncertain/))
      let tabs = await b.inspect()
      for (let i = 0; i < 40 && tabs.tabs?.length !== 2; i++) {
        await new Promise((r) => setTimeout(r, 25))
        tabs = await b.inspect()
      }
      assert.equal(tabs.tabs?.length, 2)
      const switched = await b.act(tabs, 'tab', { index: 1 })
      assert.notEqual(switched.epoch, tabs.epoch)
      const other = await b.inspect()
      assert.ok(other.tabs?.[1].active)
      assert.doesNotMatch(other.tree!, /Alex/)
      await b.act(other, 'tab', { index: 0 })
      const back = await b.inspect()
      assert.match(back.tree!, /Alex/)
      // Closing the site-opened tab keeps the agent on its page.
      const closed = await b.act(back, 'close', { index: 1 })
      assert.notEqual(closed.epoch, back.epoch)
      const one = await b.inspect()
      assert.equal(one.tabs?.length, 1)
      assert.match(one.tree!, /Alex/)
      await assert.rejects(b.act(one, 'close', { index: 0 }), /Keep one tab/)
    } finally {
      a.close()
      b?.close()
      ws?.terminate()
      await stop()
    }
  },
)

test('terminal requires a takeover and a fresh frame before typing or clicking', () => {
  const s = { mode: 'agent', mine: false } as Status & { mine: boolean }
  const action = (key: string, seen = true) => input(key, s, seen, 80, 25)
  assert.equal(action('x'), undefined)
  assert.deepEqual(action('\x14'), { op: 'take' })
  s.mode = 'human'
  assert.equal(action('\x14'), undefined)
  s.mine = true
  assert.equal(action('x', false), undefined)
  assert.deepEqual(action('x'), { op: 'text', text: 'x' })
  assert.deepEqual(action('\x1b[<0;1;2M'), { op: 'point', x: 8, y: 16 })
  assert.equal(action('\x1b[<0;1;1M'), undefined)
  assert.equal(action('\x1b[<0;1;2m'), undefined)
  assert.deepEqual(action('\x07'), { op: 'release' })
})
