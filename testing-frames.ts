// Tests only, never packaged: a session over a site whose pages hold frames.
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import type { TestContext } from 'node:test'
import { chrome } from './probes.js'
import { serve } from './relay.js'
import { connect } from './sdk.js'
import { grantTestAgent } from './testing.js'
import type { Result } from './protocol.js'

// Content inside frames is read and acted on like the page's own. 127.0.0.1 and
// localhost are different sites, so Chromium runs a localhost frame in its own
// process with its own CDP session. Every page reports what reached it.
const report = `<script>
  // Sent also where its frame goes at once.
  const say = (m) => fetch('/said?' + encodeURIComponent(m), { keepalive: true })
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

export async function frameBench(t: TestContext) {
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
      '/hands-off': `<title>Top</title><input id=filter aria-label=Filter value=keep ${url.search === '?passive' ? 'onfocus="this.select()"' : ''}><div contenteditable role=textbox aria-label=Note style="height:20px" ${url.search ? '' : 'onbeforeinput="filter.select()"'}>Same</div><script>${url.search ? `${url.search === '?early' ? "addEventListener('beforeinput'" : "document.querySelector('div').addEventListener('textInput'"},e=>e.target===filter||filter.select(),${url.search === '?passive' ? '{passive:true}' : 'true'})` : ''}</script>`,
      // Pages that get around a check made apart from the typing. One hides the events
      // from it, one will not give the focus back, one moves it into a frame.
      '/hides': `<title>Top</title><input id=filter aria-label=Filter value=keep><script>for(const name of ['beforeinput','textInput'])addEventListener(name,e=>{e.stopImmediatePropagation();filter.select()},true)</script><div contenteditable role=textbox aria-label=Note style="height:20px">Same</div>`,
      '/clings': `<title>Top</title><input id=filter aria-label=Filter value=keep><div contenteditable role=textbox aria-label=Note style="height:20px">Same</div><script>addEventListener('focus',e=>e.stopImmediatePropagation(),true);document.querySelector('div').addEventListener('textInput',e=>filter.select(),{passive:true})</script>`,
      '/enters': `<title>Top</title><div contenteditable role=textbox aria-label=Note style="height:20px" onfocus="const end=performance.now()+${url.search.slice(1)},c=new MessageChannel;c.port1.onmessage=()=>{if(performance.now()<end)return c.port2.postMessage(1);const i=frames[0].document.querySelector('input');frames[0].focus();i.select()};c.port2.postMessage(1)">Same</div><iframe ${style} srcdoc="<input aria-label=Filter value=keep>"></iframe>`,
      // A block of a larger editor that can take focus. Selecting in it focuses the larger one.
      '/block': `<title>Top</title><div contenteditable role=textbox aria-label=Whole><p>First</p><p tabindex=0 role=textbox aria-label=Block>Old</p><p>Last</p></div>`,
      // Draws its own text, which it is sent through an EditContext.
      '/context': `<title>Top</title><div id=e contenteditable role=textbox aria-label=Note style="height:20px">Old</div><script>const c=e.editContext=new EditContext({text:'Old'});document.addEventListener('selectionchange',()=>{const s=getSelection();if(e.contains(s.anchorNode))c.updateSelection(0,s.isCollapsed?0:c.text.length)});c.addEventListener('textupdate',()=>{e.textContent=c.text})</script>`,
      // Each of these changes what was typed. Two keep it in a way that shows differently.
      '/loses': `<title>Top</title><style>.pre{white-space:pre-wrap}</style>${Object.entries({
        // Pastes are drawn by the page, so it can lose any part of them.
        Blank: "t.replace(/\\n+/g,'\\n')",
        Blanks: "t.replace(/\\n\\n+/g,'\\n\\n')",
        First: "t.replace(/^\\n+/,'')",
        Ends: "t.replace(/ +\\n/g,'\\n')",
        Shifts: "t.replace(/\\n( +)/g,'$1\\n')",
        Hard: "t.replace(/\\u00a0/g,' ')",
        Zero: "t.replace(/\\u200b/g,'')",
        Whole: 't',
      })
        .map(([name, change]) => `<div class=pre contenteditable role=textbox aria-label=${name} onpaste="event.preventDefault();const t=event.clipboardData.getData('text/plain');textContent=${change}">Old</div>`)
        .join('')}<div contenteditable role=textbox aria-label=Paragraphs onpaste="event.preventDefault();this.innerHTML=event.clipboardData.getData('text/plain').split(/\\n+/).map(t=>'<p>'+t+'</p>').join('')">Old</div><div contenteditable role=textbox aria-label=Row style="display:flex" oninput="this.innerHTML=textContent.replace('@Bob','<b>@Bob</b>')">Old</div>`,
      // Each hides or replaces the editor in a way that shows late, or only from outside it.
      '/vanishes': `<title>Top</title><div contenteditable role=textbox aria-label=Leaves oninput="this.style.cssText='position:absolute;left:-9999px'">Old</div><div contenteditable role=textbox aria-label=Later oninput="setTimeout(()=>{const n=this.cloneNode();n.textContent='Kept';this.replaceWith(n)},20)">Old</div><div id=wrap><div contenteditable role=textbox aria-label=Slotted oninput="wrap.shut()">Old</div></div><div contenteditable role=textbox aria-label=Fades oninput="this.style.opacity=0">Old</div><div contenteditable role=textbox aria-label=Shrinks oninput="this.style.cssText='height:0;overflow:hidden'">Old</div><script>const r=wrap.attachShadow({mode:'closed'});r.innerHTML='<div><slot></slot></div>';wrap.shut=()=>r.firstChild.style.cssText='height:0;overflow:hidden'</script><iframe ${style} srcdoc="<div contenteditable role=textbox aria-label=Framed oninput='frameElement.style.height=0;frameElement.style.border=0'>Old</div>"></iframe>`,
      // What is left has no text, but it is not nothing. The page keeps the last one.
      '/icons': `<title>Top</title><style>i::before{content:'*'}</style>${Object.entries({
        Icon: '<i></i>',
        Bullet: '<ul><li></li></ul>',
        Marked: '<h1><mark><br></mark></h1>',
      })
        .map(([name, html]) => `<div contenteditable role=textbox aria-label=${name}>${html}</div>`)
        .join('')}<div id=shade contenteditable role=textbox aria-label=Shadow><span></span></div><div contenteditable role=textbox aria-label=Keeps onbeforeinput="event.preventDefault();this.firstChild.data=''">Old<img alt=Pic width=9 height=9></div><p id=now>-</p><script>shade.firstChild.attachShadow({mode:'open'}).innerHTML='Shade';setInterval(()=>now.textContent='Left:'+['i','li','h1 mark','#shade span'].filter(s=>document.querySelector(s)).join('+')+'.',20)</script>`,
      '/empty': `<title>Top</title><div contenteditable role=textbox aria-label=Head onbeforeinput="this.dataset.sent=1;said.textContent='Sent'"><h1><br></h1></div><p id=said>Quiet</p><div contenteditable role=textbox aria-label=Holds oninput="left.textContent=this.querySelector('textarea')?'Still there':'All gone'"><textarea></textarea></div><p id=left>Waiting</p>`,
      '/drops': `<title>Top</title><div contenteditable role=textbox aria-label=Lines onpaste="event.preventDefault()">A B</div><div contenteditable role=textbox aria-label=Spaces>Old</div><div contenteditable role=textbox aria-label=Tidy oninput="textContent=textContent.replace(/\\s+/g,' ')">Old</div><div contenteditable role=textbox aria-label=Redrawn oninput="const n=this.cloneNode();n.textContent='Kept';this.replaceWith(n)">Kept</div>${['display:none', 'opacity:0', 'height:0;overflow:hidden'].map((css, i) => `<div contenteditable role=textbox aria-label=Hides${i} oninput="this.style.cssText='${css}'">Old</div>`).join('')}<section><div contenteditable role=textbox aria-label=Folds oninput="parentNode.style.cssText='height:0;overflow:hidden'">Old</div></section><p><span contenteditable role=textbox aria-label=Small>Bob</span></p>`,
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
  grantTestAgent(dirname(dir))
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
  async function on(op: string, what: string, more: object = {}, tries = 3): Promise<Result> {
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
  return { a, said, wait, see, open, ref, on, heard }
}
