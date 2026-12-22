import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { chrome } from './probes.js'
import { serve } from './relay.js'
import { connect } from './sdk.js'
import type { Result } from './protocol.js'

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
      // The page takes focus back from the frame as soon as the editor has it.
      '/thief': `<title>Top</title><input id=mine aria-label=Mine><iframe ${style} src="/victim${url.search}"></iframe>`,
      '/victim': `<div contenteditable role=textbox aria-label=Note style="height:20px" onfocus="setTimeout(()=>parent.mine.focus(),${url.searchParams.get('ms') ?? 0})"></div>`,
      // Keeps its own model from beforeinput, like many rich editors.
      '/model': `<title>Top</title><iframe ${style} src="${other}/modelled"></iframe>`,
      '/modelled': `${report}<div id=e contenteditable role=textbox aria-label=Note style="height:20px"></div><script>e.onbeforeinput=(v)=>{say('model '+v.data)}</script>`,
      '/list': `<title>Top</title><iframe ${style} src=/item></iframe>`,
      '/item': '<ul><li contenteditable role=textbox aria-label=Note>x</li></ul>',
      '/inside': `<title>Top</title><iframe ${style} src="/nest${url.search}"></iframe>`,
      '/nest': `<div contenteditable role=textbox aria-label=Note style="height:40px" onfocus="setTimeout(()=>(${url.search ? 'n' : 'm'}).focus())">x<input id=n aria-label=Inner></div><div id=m contenteditable role=textbox aria-label=Other style="height:20px"></div>`,
      '/gone': `<title>Top</title><iframe id=f ${style} src="${other}/goes"></iframe><script>onmessage=()=>f.remove()</script>`,
      '/goes': `${report}<div contenteditable role=textbox aria-label=Note style="height:20px" oninput="say('typed');parent.postMessage(1,'*')"></div>`,
      '/hung': `<title>Top</title>${report}<button id=top>Page</button>${`<iframe ${style} src="${other}/busy"></iframe>`.repeat(70)}<iframe ${style} src="http://fine.localhost:${port}/fine"></iframe>`,
      '/family': `<title>Top</title><iframe ${style} src=/booking></iframe><iframe ${style} src=/support></iframe>`,
      '/booking': `<p>Booking</p><iframe ${style} src="${other}/payment"></iframe>`,
      '/payment': '<p>Payment</p>',
      '/support': '<p>Support</p>',
      // A same-origin frame that hands its button to the page.
      '/hoists': `<title>Top</title>${report}<iframe ${style} src=/hoist></iframe>`,
      '/hoist': `${report}<button id=go>Go</button><input id=extra aria-label=Extra><input aria-label=Name onchange="parent.document.body.prepend(go,extra)">`,
      '/lowers': `<title>Top</title>${report}<button id=go>Go</button><input id=extra aria-label=Extra><input aria-label=Name onchange="frames[0].document.body.prepend(go,extra)"><iframe ${style} src=/fine></iframe>`,
      '/stalls': `<title>Top</title><iframe ${style} src="http://stall.localhost:${port}/stall"></iframe>`,
      '/stall': `<button onclick="setTimeout(()=>{for(;;);},50)">Go</button>`,
      '/parts': `<title>Top</title><iframe ${style} src="${other}/part"></iframe>`,
      '/part': `${report}<div id=h></div><article contenteditable aria-label=Article onfocus="say('focus')"><h2>Title</h2></article><script>h.attachShadow({mode:'open'}).innerHTML='<input aria-label=Card><div contenteditable role=textbox aria-label=Rich>x</div>'</script>`,
      // XHTML writes its element names in lower case.
      '/strict': `<title>Top</title><iframe ${style} src="data:application/xhtml+xml,${encodeURIComponent('<html xmlns="http://www.w3.org/1999/xhtml"><body><div role="button" aria-label="Details" style="width:60px"><label for="c" style="display:block;width:60px">More</label></div><h:div xmlns:h="http://www.w3.org/1999/xhtml" id="k" role="button" aria-label="Booking" style="display:block;width:60px;height:30px"></h:div><script>const r=document.getElementById("k").attachShadow({mode:"closed"});const b=document.createElementNS("http://www.w3.org/1999/xhtml","h:button");b.textContent="Cancel";b.style="width:60px;height:30px";b.onclick=()=>document.getElementById("c").click();r.append(b)</script><input id="c" type="checkbox" aria-label="Cancel"/><input aria-label="Name"/></body></html>')}"></iframe>`,
      '/off': `<title>Top</title><iframe ${style} src="${other}/offs"></iframe>`,
      '/offs': '<fieldset disabled><select aria-label=Ship><option>Standard<option>Express</select></fieldset><select aria-label=Speed><option>Standard<optgroup disabled label=Later><option>Express</optgroup></select>',
      // Scrolling to the choices offers another one of the same name.
      '/ships': `<title>Top</title><iframe ${style} src="${other}/carriers"></iframe>`,
      '/carriers': `${report}<div style="height:2000px"></div><select aria-label=Carrier onchange="say('chose '+selectedIndex)"><option>Standard<option disabled id=first>Express<option>Express</select><script>onscroll=()=>first.disabled=false</script>`,
      // One is replaced as it is reached, one drops the choice once made.
      '/swaps': `<title>Top</title><iframe ${style} src="${other}/swap"></iframe>`,
      '/swap': `<select aria-label=Drops onchange="options[1].remove()"><option>Standard<option>Express</select><select aria-label=Sold oninput="options[1].remove()" onchange="document.title='sent'"><option>Standard<option>Express</select><select aria-label=Full oninput="options[1].disabled=true" onchange="document.title='sent'"><option>Standard<option>Express</select><select aria-label=Clears onchange="selectedIndex=-1"><option>Standard<option id="-1">Express</select><select aria-label=Turns onchange="options[1].disabled=false;options[2].disabled=true;selectedIndex=1"><option>Standard<option disabled>Express<option>Express</select><div style="height:2000px"></div><select id=s aria-label=Swaps><option>Standard<option>Express</select><script>onscroll=()=>{onscroll=null;s.replaceWith(s.cloneNode(true))}</script>`,
      // Scrolling hands the fields to another form.
      '/hands': `<title>Top</title><iframe ${style} src="${other}/hand"></iframe>`,
      '/hand': `<title>hand</title><form id=other oninput="document.title='sent'"></form><div style="height:2000px"></div><form><span id=both><input aria-label=Code><select aria-label=Size><option>S<option>M</select></span></form><script>onscroll=()=>{onscroll=null;other.append(both)}</script>`,
      '/locks': `<title>Top</title><iframe ${style} src="${other}/lock"></iframe>`,
      '/lock': `<input aria-label=Date value=Before onfocus="this.readOnly=true">`,
      '/redraws': `<title>Top</title><iframe ${style} src="${other}/redraw"></iframe>`,
      '/redraw': `<input id=passed aria-label=Code value=Before oninput="const i=cloneNode();i.oninput=null;i.value='Before';this.replaceWith(i)">`,
      // The page's handler takes the field out of the frame.
      '/departs': `<title>Top</title><iframe ${style} srcdoc="<input aria-label=Code oninput='parent.document.body.append(this)' onchange='parent.document.title=String(1)'><select aria-label=Size oninput='parent.document.body.append(this)' onchange='parent.document.title=String(1)'><option>S<option>M</select>"></iframe>`,
      // An editor of the page itself that gives its focus away, after a while.
      '/lends': `<title>Top</title><input id=filter aria-label=Filter value=keep><div contenteditable role=textbox aria-label=Note style="height:20px" onfocus="${url.search ? `setTimeout(()=>filter.select(),${url.search.slice(1)})` : 'queueMicrotask(()=>filter.select())'}">Same</div>`,
      '/hands-off': `<title>Top</title><input id=filter aria-label=Filter value=keep><div contenteditable role=textbox aria-label=Note style="height:20px" ${url.search ? '' : 'onbeforeinput="filter.select()"'}>Same</div><script>${url.search ? `${url.search === '?early' ? "addEventListener('beforeinput'" : "document.querySelector('div').addEventListener('textInput'"},e=>e.target===filter||filter.select(),true)` : ''}</script>`,
      '/empty': `<title>Top</title><div contenteditable role=textbox aria-label=Head onbeforeinput="this.dataset.sent=1;said.textContent='Sent'"><h1><br></h1></div><p id=said>Quiet</p>`,
      '/drops': `<title>Top</title><div contenteditable role=textbox aria-label=Lines onpaste="event.preventDefault()">A B</div><div contenteditable role=textbox aria-label=Spaces>Old</div><div contenteditable role=textbox aria-label=Tidy oninput="textContent=textContent.replace(/\\s+/g,' ')">Old</div><div contenteditable role=textbox aria-label=Redrawn oninput="const n=this.cloneNode();n.textContent='Kept';this.replaceWith(n)">Kept</div>`,
      // One editor for two empty cells. Enter moves it on, or it goes by itself.
      '/shared': `<title>Top</title><div style="position:relative;height:90px"><div role=textbox aria-label=E1 style="height:30px" onclick="put(0);${url.search ? 'setTimeout(put,1500,1)' : ''}"></div><div role=textbox aria-label=E2 style="height:30px"></div><input id=e aria-label=Editor hidden style="position:absolute;left:0;height:20px" onkeydown="if(event.key==='Enter')put(1)"></div><p id=p>None</p><script>function put(i){e.hidden=false;e.style.top=i*30+'px';e.focus();p.textContent='On E'+(i+1)}</script>`,
      '/cart': `<title>Top</title><iframe ${style} srcdoc="<title>cart</title><input aria-label=Amount value=1 oninput='value=String()' onchange='document.title=String(1)'><input aria-label=Post oninput='disabled=true' onchange='document.title=String(1)'><form id=other onchange='document.title=String(1)'></form><form><input aria-label=Step oninput='other.append(this)'></form><input type=number aria-label=Count value=5 onchange='document.title=String(1)'><input aria-label=Late value=5 onfocus='type=/number/.source'><input aria-label=Volume value=75 onfocus='type=/range/.source'><input type=email aria-label=Mail value=a@b.test><form><input aria-label=Trip oninput='loose.append(this)'></form><p id=loose onchange='document.title=String(1)'></p><input aria-label=Phone oninput='value=value.trim()' onchange='document.title=String(2)'>"></iframe>`,
      '/fine': '<button>Healthy</button>',
      // Either frame can be kept busy, so that it answers after the other.
      '/order': `<title>Top</title>${[0, 1].map((i) => `<button onclick="frames[${i}].postMessage(1,'*');this.textContent='Slowed ${i}'">Slow ${i}</button>`).join('')}<iframe ${style} src="http://one.localhost:${port}/busied?One"></iframe><iframe ${style} src="http://two.localhost:${port}/busied?Two"></iframe>`,
      '/busied': `<p>${url.search.slice(1)}</p><script>onmessage=()=>{const end=Date.now()+900;while(Date.now()<end);}</script>`,
      // Moves focus on a paste, without handling it.
      '/moves': `<title>Top</title><div contenteditable role=textbox aria-label=Note style="height:40px" onpaste="mine.focus()">${url.search === '?nested' ? '<span contenteditable=false><b id=mine contenteditable role=textbox aria-label=Mine style="display:block;height:20px"></b></span>' : ''}</div>${url.search === '?nested' ? '' : url.search ? '<div id=mine contenteditable role=textbox aria-label=Mine style="height:20px"></div>' : '<textarea id=mine aria-label=Mine></textarea>'}<div contenteditable role=textbox aria-label=Plain style="height:40px"></div>`,
      '/busy': `<button>Stuck</button><script>onload=()=>setTimeout(()=>{for(;;);},300)</script>`,
      '/shadow': `<title>Top</title>${report}<div id=open></div><div id=closed></div><script>for(const mode of ['open','closed']){document.getElementById(mode).attachShadow({mode}).innerHTML='<iframe ${style} src="${other}/inner?'+mode+'"></iframe>'}</script>`,
      '/tabs': `<title>Top</title><a target=_blank href=/next>Other</a><iframe ${style} src="${other}/inner"></iframe>`,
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
  async function on(op: string, what: string, more: object = {}, tries = 3) {
    const s = await see(new RegExp(what))
    const args = { selector: ref(s.tree!, what), ...more }
    return a.act(s, op, args).catch((e: Error) => {
      // The frame finished loading while it was read. Look again, as told.
      if (!/: Inspect again\. Nothing/.test(e.message) || !tries) throw e
      return on(op, what, more, tries - 1)
    }) as ReturnType<typeof a.act>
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
      const go = await on('click', 'button "Go"')
      assert.equal(go.effect ?? go.focused, undefined)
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
      const cell = await on('click', 'textbox "Grid"')
      await heard(title + ':cell')
      const field = cell.focused!.match(/^(@e\d+) textbox "Cell" value=""$/)
      assert.ok(field, cell.focused)
      await a.act(cell, 'fill', { selector: field[1], text: 'Edited\ntwice' })
      await see(/focused @e\d+ textbox "Cell"/)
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

  await t.test('a node that changes document is refused', async () => {
    for (const path of ['/hoists', '/lowers'])
      for (const [op, what] of [['click', 'button "Go"'], ['fill', 'textbox "Extra"']]) {
        await open(path)
        // As in on(): a frame can finish loading while it is read.
        const first = async (tries = 3): Promise<[Result, string]> => {
          const s = await see(/button "Go"[^]*textbox "Name"/)
          const selector = ref(s.tree!, 'textbox "Name"')
          return a.act(s, 'fill', { selector, text: 'x' }).then(
            (after) => [after, ref(s.tree!, what)],
            (e: Error) => {
              if (!/: Inspect again\. Nothing/.test(e.message) || !tries) throw e
              return first(tries - 1)
            },
          )
        }
        const [after, selector] = await first()
        await assert.rejects(
          a.act(after, op, { selector, ...(op === 'fill' && { text: 'Secret' }) }),
          /Inspect again. Nothing reached/,
        )
        await wait(100)
        assert.deepEqual(said, [])
        assert.doesNotMatch((await a.inspect()).tree!, /Secret/)
        await on('click', 'button "Go"')
        await wait(100)
      }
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

  await t.test('text never reaches a field that was not named', async () => {
    for (const ms of [0, 4, 8, 12, 16]) {
      await open('/thief?ms=' + ms)
      await see(/textbox "Note"/)
      // Whether or not the fill succeeds, the page's own field stays empty.
      await on('fill', 'textbox "Note"', { text: 'Secret' + ms }).catch(() => {})
      const s = await a.inspect()
      assert.doesNotMatch(s.tree!, /"Mine" "Secret/)
    }
  })

  await t.test('nor one that takes focus on a paste', async () => {
    for (const path of ['/moves', '/moves?editor', '/moves?nested']) {
      await open(path)
      await assert.rejects(
        on('fill', 'textbox "Note"', { text: 'Secret\nlines' }),
        /Outcome uncertain/,
      )
      const { tree } = await a.inspect()
      assert.doesNotMatch(tree!, /Secret/)
      // An editor that leaves the paste alone still gets every line.
      await on('fill', 'textbox "Plain"', { text: 'First\nsecond' })
      await see(/"Plain" "First\s*(\\n)*\s*second"/)
    }
  })

  await t.test('text for an editor of the page never lands in a field it gives focus to', async () => {
    for (const ms of ['', '?0', '?1', '?3', '?6', '?10', '?15', '?25']) {
      await open('/lends' + ms)
      const fill = on('fill', 'textbox "Note"', { text: 'Same' })
      if (ms) await fill.catch((e: Error) => assert.match(e.message, /Outcome uncertain/))
      else await assert.rejects(fill, /Outcome uncertain/)
      await see(/textbox "Filter" "keep"/)
    }
  })

  await t.test('nor when the editor gives focus away as it is typed in', async () => {
    // From its own handler, one of the window that runs first, and the older event.
    for (const [path, texts] of [
      ['/hands-off', ['Same', '', 'Two\nlines']],
      ['/hands-off?early', ['Same', '']],
      ['/hands-off?older', ['Same']],
    ] as const)
      for (const text of texts) {
        await open(path)
        await assert.rejects(on('fill', 'textbox "Note"', { text }), /Outcome uncertain/)
        await see(/textbox "Filter" "keep"/)
      }
    // An empty editor has nothing to clear, so nothing is sent to it.
    await open('/empty')
    await on('fill', 'textbox "Head"', { text: '' })
    await see(/Quiet/)
  })

  await t.test('an editor that loses the text is not reported as filled', async () => {
    await open('/drops')
    for (const [name, text] of [
      ['Lines', 'A\nB'],
      ['Tidy', 'A    B'],
      ['Redrawn', 'New'],
    ])
      await assert.rejects(on('fill', `textbox "${name}"`, { text }), /Outcome uncertain/)
    await on('fill', 'textbox "Spaces"', { text: 'A    B ' })
    await see(/textbox "Redrawn" "Kept"/)
    await on('fill', 'textbox "Spaces"', { text: 'Last' })
    await see(/textbox "Spaces" "Last"/)
    await on('fill', 'textbox "Spaces"', { text: '' })
    assert.doesNotMatch((await a.inspect()).tree!, /Last/)
  })

  await t.test('a field a click returned is filled only while it is still the same', async () => {
    const opened = async (path: string) => {
      await open(path)
      const clicked = await on('click', 'textbox "E1"')
      const field = clicked.focused!.match(/^(@e\d+) textbox "Editor" value=""$/)
      assert.ok(field, clicked.focused)
      return { clicked, selector: field[1] }
    }
    const fresh = await opened('/shared')
    const done = await a.act(fresh.clicked, 'fill', { selector: fresh.selector, text: 'right' })
    await assert.rejects(
      a.act(done, 'fill', { selector: fresh.selector, text: 'wrong' }),
      /Refused before acting: Inspect again/,
    )
    await see(/textbox "Editor" "right"/)
    // The next cell is empty too, so the name and text stay the same.
    const moved = await opened('/shared')
    const pressed = await a.act(moved.clicked, 'key', { key: 'Enter' })
    await assert.rejects(
      a.act(pressed, 'fill', { selector: moved.selector, text: 'wrong' }),
      /Refused before acting: Inspect again/,
    )
    const left = await opened('/shared?self')
    await wait(2000)
    await assert.rejects(
      a.act(left.clicked, 'fill', { selector: left.selector, text: 'wrong' }),
      /Refused before acting: The field has changed since the click/,
    )
    const { tree } = await see(/On E2/)
    assert.doesNotMatch(tree!, /wrong/)
  })

  await t.test('nor a neighbour or a field inside the editor', async () => {
    for (const path of ['/inside', '/inside?n'])
      for (const text of ['Secret', 'Secret\nlines']) {
        await open(path)
        await on('fill', 'textbox "Note"', { text }).catch(() => {})
        const { tree } = await a.inspect()
        assert.doesNotMatch(tree!, /"(Inner|Other)" "Secret/, tree)
      }
  })

  await t.test('a field in a component is filled, an editor there or a line in one is not', async () => {
    await open('/parts')
    await on('fill', 'textbox "Card"', { text: 'Typed' })
    await see(/textbox "Card" "Typed"/)
    await assert.rejects(
      on('fill', 'textbox "Rich"', { text: 'Secret' }),
      /Refused before acting: Editors inside/,
    )
    await assert.rejects(
      on('fill', 'heading "Title"', { text: 'Secret' }),
      /Refused before acting: Expected a text field/,
    )
    await wait(100)
    assert.deepEqual(said, [])
  })

  await t.test('XHTML keeps the same rules', async () => {
    await open('/strict')
    for (const name of ['Details', 'Booking'])
      await assert.rejects(on('click', `button "${name}"`), /Refused before acting: Covered/)
    await on('fill', 'textbox "Name"', { text: 'Ada' })
    const { tree } = await see(/textbox "Name" "Ada"/)
    assert.doesNotMatch(tree!, /checked=true/)
  })

  await t.test('disabled choices stay as they are', async () => {
    await open('/off')
    for (const name of ['Ship', 'Speed'])
      await assert.rejects(
        on('select', `combobox "${name}"`, { text: 'Express' }),
        /Refused before acting/,
      )
    assert.doesNotMatch((await a.inspect()).tree!, /combobox "[^"]*" "Express"/)
  })

  await t.test('nor ones that change as they are reached', async () => {
    await open('/ships')
    await on('select', 'combobox "Carrier"', { text: 'Express' }).catch((e: Error) =>
      assert.match(e.message, /Outcome uncertain/),
    )
    await wait(200)
    assert.ok(!said.includes('chose 1'), said.join())
    for (const name of ['Drops', 'Sold', 'Full', 'Clears', 'Turns', 'Swaps']) {
      await open('/swaps')
      await on('select', `combobox "${name}"`, { text: 'Express' }).then(
        // Scroll events can come after the choice; then it must have held.
        () => name === 'Swaps' || assert.fail('reported a choice that was dropped'),
        (e: Error) => assert.match(e.message, /Outcome uncertain/),
      )
      assert.doesNotMatch((await a.inspect()).tree!, /RootWebArea "sent"/)
    }
    for (const [op, what, text] of [['fill', 'textbox "Code"', 'x'], ['select', 'combobox "Size"', 'M']]) {
      await open('/hands')
      await on(op, what, { text }).then(
        // The scroll event can come after the write, which then was in time.
        () => {},
        (e: Error) => assert.match(e.message, /Outcome uncertain/),
      )
      assert.doesNotMatch((await a.inspect()).tree!, /RootWebArea "sent"/)
    }
    await open('/locks')
    await assert.rejects(
      on('fill', 'textbox "Date"', { text: 'After' }),
      /Outcome uncertain/,
    )
    await see(/textbox "Date" "Before"/)
  })

  await t.test('a field replaced as it is filled is not reported as filled', async () => {
    await open('/redraws')
    // Its id is a name the driver uses.
    await on('click', 'textbox "Code"')
    await assert.rejects(
      on('fill', 'textbox "Code"', { text: 'After' }),
      /Outcome uncertain/,
    )
    await see(/textbox "Code" "Before"/)
    // Nor one it clears, which is not sent on. One it reformats is.
    await open('/cart')
    await assert.rejects(
      on('fill', 'spinbutton "Count"', { text: '1,200' }),
      /Refused before acting: A number field takes a value like 1200.5/,
    )
    await assert.rejects(
      on('fill', 'textbox "Mail"', { text: ' ' }),
      /Refused before acting: That text would leave the field empty/,
    )
    // One line would join these, and the page may save the result.
    for (const text of ['Flat 2\n12 High Street', 'Flat 2\r12 High Street'])
      await assert.rejects(
        on('fill', 'textbox "Mail"', { text }),
        /Refused before acting: This field holds a single line/,
      )
    // One that becomes a number field as it takes focus keeps what it had.
    await assert.rejects(on('fill', 'textbox "Late"', { text: '1,200' }), /Outcome uncertain/)
    await see(/spinbutton "Late" "5"/)
    await assert.rejects(on('fill', 'textbox "Volume"', { text: '80%' }), /Outcome uncertain/)
    await see(/slider "Volume" "75"/)
    for (const [name, title] of [['Amount', 'cart'], ['Post', 'cart'], ['Step', 'cart'], ['Trip', 'cart'], ['Phone', '2']]) {
      await assert.rejects(
        on('fill', `textbox "${name}"`, { text: ' 12 ' }),
        /Outcome uncertain/,
      )
      await see(new RegExp(`RootWebArea "${title}"`))
    }
    for (const [op, what, text] of [['fill', 'textbox "Code"', 'After'], ['select', 'combobox "Size"', 'M']]) {
      await open('/departs')
      await assert.rejects(on(op, what, { text }), /Outcome uncertain/)
      await see(/RootWebArea "Top"/)
    }
  })

  await t.test('an editable list item is an editor', async () => {
    await open('/list')
    await on('fill', 'textbox "Note"', { text: 'Typed' })
    await see(/textbox "Note" "Typed"/)
  })

  await t.test('editors in frames see beforeinput', async () => {
    await open('/model')
    await on('fill', 'textbox "Note"', { text: 'Typed' })
    await heard('model Typed')
  })

  await t.test('text that arrived is never called refused', async () => {
    await open('/gone')
    // The frame goes once it has the text, before or after the fill is confirmed.
    await on('fill', 'textbox "Note"', { text: 'x' }).catch((e: Error) =>
      assert.doesNotMatch(e.message, /Refused|Nothing reached/),
    )
    await heard('typed')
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

  // Last, because a hung process never recovers.
  await t.test('a frame that hangs once clicked does not hold up the page', async () => {
    await open('/stalls')
    await see(/button "Go"/)
    const start = Date.now()
    await on('click', 'button "Go"')
    await a.inspect()
    assert.ok(Date.now() - start < 6000, `took ${Date.now() - start} ms`)
  })

  await t.test('hung frames do not hold up the page', async () => {
    await open('/hung')
    await wait(1500)
    let s
    for (let i = 0; i < 4; i++) {
      const start = Date.now()
      s = await a.inspect()
      assert.ok(Date.now() - start < 5000, `took ${Date.now() - start} ms`)
      assert.match(s.tree!, /button "Healthy"/)
    }
    assert.ok(s)
    assert.match(s.tree!, /Note: an iframe did not answer[^\n]*\n$/)
    await a.act(s, 'click', { selector: ref(s.tree!, 'button "Page"') })
    await heard('Top:top')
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
