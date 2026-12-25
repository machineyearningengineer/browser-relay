import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { chrome } from './probes.js'
import { frameBench } from './testing-frames.js'

test('frames are read and clicked', { timeout: 60000 }, async (t) => {
  const { a, said, wait, see, open, on, heard } = await frameBench(t)

  for (const [path, title] of [
    ['/same', 'Inner'],
    ['/cross', 'Inner'],
    ['/nested', 'Deep'],
  ])
    await t.test(path, async () => {
      await open(path)
      const s = await see(/button "Go"/)
      assert.match(s.tree!, new RegExp(`RootWebArea "${title}" .*frame=`))
      assert.equal((await on('click', 'button "Go"')).effect, undefined)
      await heard(title + ':go')
      await see(/button "Went"/)
      assert.equal((await on('click', 'button "Dead"')).effect, 'none')
      await heard(title + ':dead')
      await on('fill', 'textbox "Name"', { text: 'Ada' })
      await see(/textbox "Name" "Ada"/)
      await on('select', 'combobox "Size"', { text: 'M' })
      await see(/combobox "Size" "M"/)
      await on('fill', 'textbox "Note"', { text: 'Typed' })
      await see(/textbox "Note" "Typed"/)
      // A cell that opens an editor on a click is refused untouched. The way the
      // refusal names works.
      await assert.rejects(
        on('fill', 'textbox "Grid"', { text: 'Secret' }),
        /Refused before acting: Expected a text field/,
      )
      await wait(100)
      assert.deepEqual(said, [])
      await on('click', 'textbox "Grid"')
      await heard(title + ':cell')
      await see(/focused @e\d+ textbox "Cell"/)
      await on('fill', 'textbox "Cell"', { text: 'Edited\ntwice' })
      await see(/textbox "Cell" "Edited\\ntwice"/)
      await on('upload', 'button "File', { file: 'sample.txt' })
      await see(/sample\.txt/)
      said.length = 0
    })

  await t.test('a frame drawn at half size is clicked where it shows', async () => {
    await open('/scaled')
    await on('click', 'button "Dead"')
    await heard('Inner:dead')
  })

  await t.test('no click is sent when it cannot be shown to land', async () => {
    for (const [path, why] of [
      ['/covered', /Refused before acting: Covered/],
      ['/covered?cross', /Refused before acting: Covered/],
      ['/turned', /Refused before acting: Its frame is rotated/],
    ] as const) {
      await open(path)
      await assert.rejects(on('click', 'button "Go"'), why)
    }
    await wait(200)
    assert.deepEqual(said, [])
  })

  await t.test('a frame is followed by those inside it', async () => {
    await open('/family')
    const { tree } = await see(/Payment[^]*Support|Support[^]*Payment/)
    assert.match(tree!, /Booking[^]*Payment[^]*Support/)
  })

  await t.test('long framed pages are read whole, page first', async () => {
    await open('/dense')
    const first = await see(/Outer/)
    let tree = ''
    for (let at = 0, more = true; more; ) {
      const s = (await a.act(first, 'inspect', { offset: at })) as unknown as {
        tree: string
        truncated: boolean
      }
      tree += s.tree
      at += s.tree.split('\n').length - 1
      more = s.truncated
    }
    assert.equal(tree.match(/button "Outer"/g)!.length, 300)
    for (let i = 0; i < 700; i++)
      assert.equal(tree.split(`button "Row ${i}"\n`).length, 3)
    assert.ok(tree.lastIndexOf('"Outer"') < tree.indexOf('frame='))
  })

  await t.test('frames keep their order whichever answers first', async () => {
    await open('/order')
    await see(/One[^]*Two/)
    for (const i of [0, 1]) {
      await on('click', `button "Slow ${i}"`)
      const { tree } = await a.inspect()
      assert.match(tree!, /StaticText "One"[^]*StaticText "Two"/)
    }
  })

  await t.test('a click in a frame that changes only the page is an effect', async () => {
    await open('/tells')
    assert.equal((await on('click', 'button "Tell"')).effect, undefined)
    await see(/Told/)
  })

  await t.test('frames in shadow roots, open or closed', async () => {
    await open('/shadow')
    const { tree } = await see(/Dead[^]*Dead/)
    assert.equal(tree!.match(/button "Go"/g)!.length, 2)
    for (const index of [0, 1]) {
      const s = await a.inspect()
      const all = [...s.tree!.matchAll(/(@e\d+) button "Dead"/g)]
      const done = await a.act(s, 'click', { selector: all[index][1] })
      assert.equal(done.effect, 'none')
      await heard('Inner:dead')
    }
  })

  await t.test('hidden frames stay out', async () => {
    await open('/hidden')
    const s = await see(/Shown/)
    assert.ok(!s.tree!.includes('Inner'), s.tree)
  })

  await t.test('frames are found again after changing tabs', async () => {
    await open('/tabs')
    await on('click', 'link "Other"').catch(() => {})
    for (let i = 0; i < 40 && (await a.inspect()).tabs!.length < 2; i++)
      await wait(50)
    for (const index of [1, 0]) await a.act(await a.inspect(), 'tab', { index })
    said.length = 0
    await on('click', 'button "Go"')
    await heard('Inner:go')
    await a.act(await a.inspect(), 'close', { index: 1 })
    await on('click', 'button "Dead"')
    await heard('Inner:dead')
  })
})

// Request interception attaches to every frame on sessions of its own. They must
// not replace the driver's, or frames would vanish without a word.
test('frames are read while requests are intercepted', { timeout: 60000 }, async (t) => {
  const home = mkdtempSync('/tmp/br-frames-')
  const pages: Record<string, string> = {
    '/': '<iframe src="http://localhost:PORT/middle"></iframe>',
    '/middle': '<p>Middle</p><iframe src="http://127.0.0.1:PORT/deep"></iframe>',
    '/deep': '<p>Deep</p>',
  }
  const site = createServer((req, res) =>
    res
      .writeHead(200, { 'Content-Type': 'text/html' })
      .end((pages[req.url!] ?? '').replace('PORT', String(port))),
  ).listen(0, '127.0.0.1')
  await once(site, 'listening')
  const { port } = site.address() as import('node:net').AddressInfo
  const fetches = new URL('./fetch.js', import.meta.url).href
  const driver = spawn(
    process.execPath,
    [
      '--import',
      `data:text/javascript,import{register}from"${fetches}";register({name:"all",decide(){}})`,
      'cdp.js',
      home,
      '',
      chrome!,
    ],
    { env: { ...process.env, HOME: home }, stdio: ['pipe', 'pipe', 'inherit'] },
  )
  t.after(async () => {
    driver.stdin.end()
    if (driver.exitCode === null) await once(driver, 'close')
    site.close()
    rmSync(home, { recursive: true, force: true })
  })
  const lines = createInterface({ input: driver.stdout })[Symbol.asyncIterator]()
  async function act(action: object) {
    driver.stdin.write(JSON.stringify({ action, human: false }) + '\n')
    for (;;) {
      const { value, done } = await lines.next()
      assert.ok(!done, 'driver ended')
      const reply = JSON.parse(value)
      assert.ok(!reply.error, value)
      if (reply.result) return reply.result
    }
  }
  await act({ op: 'goto', url: `http://127.0.0.1:${port}/` })
  let tree = ''
  for (let i = 0; i < 60 && !/Middle[^]*Deep/.test(tree); i++) {
    tree = (await act({ op: 'inspect' })).tree
    await new Promise((r) => setTimeout(r, 50))
  }
  assert.match(tree, /Middle[^]*Deep/)
})
