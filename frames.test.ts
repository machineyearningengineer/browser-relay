import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { chrome } from './probes.js'
import { serve } from './relay.js'
import { connect } from './sdk.js'

// Content inside frames is read and acted on like the page's own. 127.0.0.1 and
// localhost are different sites, so Chromium runs a localhost frame in its own
// process with its own CDP session. Every page reports what reached it.
const report = `<script>
  const say = (m) => fetch('/said?' + encodeURIComponent(m))
  addEventListener('click', (e) => say(document.title + ':' + (e.target.id || e.target.tagName)), true)
</script>`
const inner = (title: string, extra = '') =>
  `<title>${title}</title>${report}<button id=go onclick="this.textContent='Went'">Go</button>
   <button id=dead>Dead</button>
   <input id=name aria-label=Name><select aria-label=Size><option>S<option>M</select>
   <div id=note contenteditable role=textbox aria-label=Note style="height:20px"></div>
   <div id=cell role=textbox aria-label=Grid style="width:90px;height:20px" onclick="const i=document.createElement('textarea');i.setAttribute('aria-label','Cell');this.replaceChildren(i);i.focus()">cell</div>
   <input type=file aria-label=File>${extra}`
const style = 'style="border:7px solid;padding:5px;width:500px;height:300px"'

test('frames are read and acted on', { timeout: 120000 }, async (t) => {
  const home = mkdtempSync('/tmp/br-frames-'),
    dir = join(home, '.browser-relay', 'frames'),
    uploads = join(home, 'uploads')
  mkdirSync(dir, { recursive: true })
  mkdirSync(uploads)
  writeFileSync(join(uploads, 'sample.txt'), 'fixture')
  const said: string[] = []
  let port = 0
  const site = createServer((req, res) => {
    const url = new URL(req.url!, 'http://x')
    if (url.pathname === '/said') {
      said.push(decodeURIComponent(url.search.slice(1)))
      return res.end()
    }
    const other = `http://localhost:${port}`
    const pages: Record<string, string> = {
      '/same': `<title>Top</title>${report}<h1>Outside</h1><iframe ${style} src=/inner></iframe>`,
      '/cross': `<title>Top</title>${report}<h1>Outside</h1><iframe ${style} src="${other}/inner"></iframe>`,
      // Page, other site, first site again: three processes deep, each scrolled.
      '/nested': `<title>Top</title>${report}<div style="height:1500px"></div><iframe ${style} src="${other}/middle"></iframe><div style="height:1500px"></div>`,
      '/middle': `<title>Middle</title>${report}<div style="height:700px"></div><iframe ${style} src="http://127.0.0.1:${port}/deep"></iframe>`,
      '/deep': inner('Deep').replace('<button id=go', '<div style="height:900px"></div><button id=go'),
      '/inner': inner('Inner'),
      '/scaled': `<title>Top</title>${report}<iframe ${style.replace('border', 'transform-origin:0 0;transform:scale(.5);border')} src="${other}/inner"></iframe>`,
      '/turned': `<title>Top</title>${report}<iframe ${style.replace('border', 'margin:200px;transform:rotate(30deg);border')} src="${other}/inner"></iframe>`,
      '/covered': `<title>Top</title>${report}<iframe ${style} src="${url.search ? other : ''}/inner"></iframe><div id=cover style="position:fixed;inset:0;background:white"></div>`,
      '/hidden': `<title>Top</title><iframe style="display:none" src=/inner></iframe><p>Shown</p>`,
      '/leaves': `<title>Top</title>${report}<iframe ${style} src="${url.search ? other : ''}/form"></iframe>`,
      '/form': `<title>Form</title>${report}<button id=go>Go</button><input aria-label=Name onchange="location='/next'">`,
      '/next': `<title>Next</title>${report}<button id=go>Go</button><script>say('loaded')</script>`,
      '/tells': `<title>Top</title><p id=p>Waiting</p><iframe ${style} src="${other}/teller"></iframe><script>onmessage=()=>p.textContent='Told'</script>`,
      '/teller': '<button onclick="parent.postMessage(1,\'*\')">Tell</button>',
      '/dense': `<title>Top</title>${'<button>Outer</button>'.repeat(300)}<iframe ${style} src="${other}/rows"></iframe><iframe ${style} src="/rows"></iframe>`,
      '/rows': Array.from({ length: 700 }, (_, i) => `<button>Row ${i}</button>`).join(''),
    }
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(pages[url.pathname] ?? '')
  }).listen(0, '127.0.0.1')
  await once(site, 'listening')
  port = (site.address() as import('node:net').AddressInfo).port
  const old = process.env.HOME
  const stop = await serve(dir, { executablePath: chrome, uploads })
  process.env.HOME = home
  const a = await connect('frames')
  t.after(async () => {
    a.close()
    await stop()
    site.close()
    if (old === undefined) delete process.env.HOME
    else process.env.HOME = old
    rmSync(home, { recursive: true, force: true })
  })
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
  // Frames load after the page does, so look until the text appears.
  async function see(text: RegExp) {
    for (let i = 0; ; i++) {
      const s = await a.inspect()
      if (text.test(s.tree!)) return s
      assert.ok(i < 40, `${text} not in\n${s.tree}`)
      await wait(50)
    }
  }
  const open = async (path: string) => {
    await a.act(await a.inspect(), 'goto', { url: `http://127.0.0.1:${port}${path}` })
    said.length = 0
  }
  const ref = (tree: string, what: string) => {
    const found = tree.match(new RegExp(`(@e\\d+) ${what}`))
    assert.ok(found, `${what} not in\n${tree}`)
    return found[1]
  }
  async function on(op: string, what: string, more: object = {}) {
    const s = await see(new RegExp(what))
    return a.act(s, op as 'click', { selector: ref(s.tree!, what), ...more } as { selector: string })
  }
  // The page tells the server about a click just after it lands.
  async function heard(message: string) {
    for (let i = 0; i < 40 && !said.includes(message); i++) await wait(25)
    assert.deepEqual(said, [message])
    said.length = 0
  }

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
      // A cell that becomes an editor when clicked, found in its own frame.
      await on('fill', 'textbox "Grid"', { text: 'Edited' })
      await see(/textbox "Cell" "Edited"/)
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

  await t.test('a frame that navigates after inspection is refused', async () => {
    for (const path of ['/leaves', '/leaves?cross']) {
      await open(path)
      const s = await see(/button "Go"/)
      const go = ref(s.tree!, 'button "Go"')
      // Filling keeps refs, and here it makes the frame load a lookalike.
      const after = await a.act(s, 'fill', {
        selector: ref(s.tree!, 'textbox "Name"'),
        text: 'x',
      })
      for (let i = 0; i < 40 && !said.includes('loaded'); i++) await wait(25)
      said.length = 0
      await assert.rejects(
        a.act(after, 'click', { selector: go }),
        /Inspect again. Nothing reached/,
      )
      await wait(100)
      assert.deepEqual(said, [])
      await on('click', 'button "Go"')
      await heard('Next:go')
    }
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

  await t.test('a click in a frame that changes only the page is an effect', async () => {
    await open('/tells')
    assert.equal((await on('click', 'button "Tell"')).effect, undefined)
    await see(/Told/)
  })

  await t.test('hidden frames stay out', async () => {
    await open('/hidden')
    const s = await see(/Shown/)
    assert.ok(!s.tree!.includes('Inner'), s.tree)
  })
})
