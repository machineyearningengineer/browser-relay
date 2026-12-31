import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { chrome } from './probes.js'
import { serve } from './relay.js'
import { connect } from './sdk.js'
import { grantTestAgent } from './testing.js'

// Long forms put Submit below the fold. Chrome's own hit test misread scrolled
// pages, so every such click failed before input and looked like a dead submit.
// Scroll both ways: down to Far, back up to Up, then down to a covered button.
// A click that changes nothing says so, so a dead Submit isn't taken as sent.
const page =
  '<button onclick="document.title=\'up\'">Up</button>' +
  '<button>Dead</button><input type="checkbox" aria-label="Tick">' +
  '<button onclick="setTimeout(()=>document.body.append(\'late\'),600)">Slow</button>' +
  '<div style="height:3000px">Top</div>' +
  '<button onclick="document.title=\'far\'">Far</button>' +
  '<div style="height:1500px"></div>' +
  '<div style="position:relative"><button onclick="document.title=\'covered\'">Hidden</button><div style="position:absolute;inset:0;background:white"></div></div>' +
  '<div style="height:1500px"></div>' +
  // A web component: what its button holds belongs to the page around it.
  '<form name=host></form><x-b><button onclick="document.title=\'inner\'">Slotted</button></x-b><script>document.querySelector("x-b").attachShadow({mode:"open"}).innerHTML="<button aria-label=Open onclick=\\"document.title=\'slotted\'\\"><slot></slot></button>"</script>' +
  // Its middle is clear, but the middle of its content is under something else.
  '<div style="position:relative;width:600px"><button style="width:600px;padding-left:400px" onclick="document.title=\'padded\'">Padded</button><div onclick="document.title=\'wrong\'" style="position:absolute;left:400px;right:0;top:0;bottom:0"></div></div>' +
  // A control of its own sits in the middle of the card, or fills it.
  '<div role=button aria-label=Card onclick="document.title=\'card\'" style="position:relative;width:200px;height:30px;padding-left:400px">Order<button onclick="event.stopPropagation();document.title=\'delete\'" style="position:absolute;left:250px;width:100px;top:0;height:30px">Delete</button></div>' +
  '<div role=button aria-label=Full style="width:60px"><button onclick="document.title=\'delete\'" style="width:60px">Delete</button></div>' +
  // The same in a web component, and with a label for a field elsewhere.
  '<x-c role=button aria-label=Kit onclick="document.title=\'kit\'" style="display:block;position:relative;width:200px;height:30px;padding-left:400px"></x-c><script>document.querySelector("x-c").attachShadow({mode:"open"}).innerHTML="Order<button onclick=\\"event.stopPropagation();document.title=\'delete\'\\" style=\\"position:absolute;left:250px;width:100px;top:0;height:30px\\">Delete</button>"</script>' +
  '<div role=button aria-label=Named style="width:60px"><label for=far style="display:block;width:60px">Far</label></div><input type=checkbox id=far onchange="document.title=\'far\'">' +
  '<div role=button aria-label=Tile style="width:60px" onclick="document.title=\'tile\'"><label style="display:block;width:60px">Tile</label></div>' +
  // A label that acts by itself, and a control no script can see.
  '<div role=button aria-label=Tagged style="width:60px"><label onclick="document.title=\'removed\'" style="display:block;width:60px">Remove</label></div>' +
  '<x-d role=button aria-label=Sealed style="display:block;width:60px;height:30px"></x-d><script>document.querySelector("x-d").attachShadow({mode:"closed"}).innerHTML="<button onclick=\\"document.title=\'delete\'\\" style=\\"width:60px;height:30px\\">Delete</button>"</script>' +
  // One closed root in another, one drawn around the page's own text, and one beside the point.
  '<x-r role=button aria-label=Nested style="display:block;width:60px;height:30px"></x-r><script>{const i=document.createElement("div");i.attachShadow({mode:"closed"}).innerHTML="<button onclick=\\"document.title=\'delete\'\\" style=\\"width:60px;height:30px\\">Delete</button>";document.querySelector("x-r").attachShadow({mode:"closed"}).append(i)}</script>' +
  '<div role=button aria-label=Wrapped style="width:60px"><x-s style="display:block;width:60px;height:30px"><b>Remove</b></x-s></div><script>document.querySelector("x-s").attachShadow({mode:"closed"}).innerHTML="<button onclick=\\"document.title=\'delete\'\\" style=\\"width:60px;height:30px\\"><slot></slot></button>"</script>' +
  '<div role=button aria-label=Aside style="position:relative;width:200px;height:30px">Aside<x-t style="position:absolute;right:0;top:0;width:20px;height:20px"></x-t></div><script>document.querySelector("x-t").attachShadow({mode:"closed"}).innerHTML="<button style=\\"width:20px;height:20px\\">x</button>"</script>' +
  // Text the page puts inside a component's button, and a control with a fallback role.
  '<x-e role=button aria-label=Slots style="display:block;width:60px;height:30px"><span>Remove</span></x-e><script>document.querySelector("x-e").attachShadow({mode:"open"}).innerHTML="<button onclick=\\"document.title=\'delete\'\\" style=\\"width:60px;height:30px\\"><slot></slot></button>"</script>' +
  '<x-l role=button aria-label=Bare style="display:block;width:60px;height:30px">Remove</x-l><script>document.querySelector("x-l").attachShadow({mode:"open"}).innerHTML="<button onclick=\\"document.title=\'delete\'\\" style=\\"width:60px;height:30px\\"><slot></slot></button>"</script>' +
  '<div role=button aria-label=Fallback style="width:60px"><span role="switch checkbox" style="display:block;width:60px">On</span></div>' +
  // More than one answer from the browser can carry, away from the point.
  '<div role=button aria-label=Heavy style="width:60px">Heavy<i></i></div><script>document.querySelector("[aria-label=Heavy] i").setAttribute("data-p","A".repeat(17e6))</script>' +
  // Reading a component's own properties runs the page's code.
  '<x-g role=button aria-label=Lazy style="display:block;width:60px;height:30px" onclick="document.title=window.ran||\'lazy\'">Lazy</x-g><script>for(const p of ["value","checked","open","control"])Object.defineProperty(document.querySelector("x-g"),p,{get(){window.ran="ran "+p}})</script>' +
  // A linked drawing, and a component with more in its closed root than one answer can carry.
  '<div role=button aria-label=Drawing style="width:60px"><svg width=60 height=30><a xlink:href="#gone"><rect width=60 height=30 /></a></svg></div>' +
  '<x-h role=button aria-label=Strip style="display:block;width:60px;height:30px"></x-h><script>{const i=document.createElement("i");i.setAttribute("data-p","A".repeat(17e6));document.querySelector("x-h").attachShadow({mode:"closed"}).append(i)}</script>' +
  // The page's own code behind a field's value and an icon's root.
  '<input readonly aria-label=Price onclick="document.title=window.ran||\'price\'"><script>Object.defineProperty(document.querySelector("[aria-label=Price]"),"value",{get(){window.ran="ran value"}})</script>' +
  '<div role=button aria-label=Parts style="width:200px" onclick="document.title=window.ran||\'parts\'">Parts<x-k></x-k></div><script>Object.defineProperty(document.querySelector("x-k"),"shadowRoot",{get(){window.ran="ran root";return null}})</script>' +
  // What changes is beside the button, inside the same component.
  '<x-o></x-o><script>document.querySelector("x-o").attachShadow({mode:"open"}).innerHTML="<button onclick=\\"this.nextSibling.textContent=\'Accepted\'\\">Send</button><b></b>"</script>' +
  '<x-p><button onclick="document.querySelector(\'x-p\').shadowRoot.querySelector(\'b\').textContent=\'Accepted\'">Post</button></x-p><script>document.querySelector("x-p").attachShadow({mode:"open"}).innerHTML="<slot></slot><b></b>"</script>' +
  // The same where no script can see: in the component, around the button, in a
  // component inside another, and elsewhere on the page, open too. And a dead one.
  '<x-u></x-u><x-v><button id=hail>Hail</button></x-v><x-w></x-w><button id=ping>Ping</button><x-y></x-y><button id=ring>Ring</button><script>{const root=(name,html)=>{const r=document.querySelector(name).attachShadow({mode:"closed"});r.innerHTML=html;return r};' +
  'const u=root("x-u","<button>Submit</button><button>Inert</button><b></b>");u.querySelector("button").onclick=()=>u.querySelector("b").textContent="Accepted";' +
  'const v=root("x-v","<slot></slot><b></b>");hail.onclick=()=>v.querySelector("b").textContent="Accepted";' +
  'const w=root("x-w","<div></div>").querySelector("div").attachShadow({mode:"closed"});w.innerHTML="<b></b>";ping.onclick=()=>w.querySelector("b").textContent="Accepted";' +
  'const y=document.querySelector("x-y").attachShadow({mode:"open"});y.innerHTML="<b></b>";ring.onclick=()=>y.querySelector("b").textContent="Accepted"}</script>' +
  // An open one in a closed one.
  '<x-z></x-z><button id=knock>Knock</button><script>{const z=document.querySelector("x-z").attachShadow({mode:"closed"});z.innerHTML="<x-i></x-i>";const i=z.firstChild.attachShadow({mode:"open"});i.innerHTML="<b></b>";knock.onclick=()=>i.querySelector("b").textContent="Accepted"}</script>' +
  // Fields named like the steps from a node to what holds it.
  '<form><button type=button onclick="document.title=\'form\'">Form</button><select name=assignedSlot></select><input name=parentElement></form>' +
  // Inside something with more in its attributes than one answer can carry.
  '<div id=viewer><button onclick="document.title=\'zoom\'">Zoom</button></div><script>viewer.setAttribute("data-p","A".repeat(17e6))</script>' +
  // An icon that is a component of its own is part of its button.
  '<button onclick="document.title=\'icon\'"><x-i aria-label=Icon style="display:block;width:40px;height:20px"></x-i></button><script>document.querySelector("x-i").attachShadow({mode:"open"}).innerHTML="<svg width=40 height=20></svg>"</script>' +
  // In the viewport, but scrolled out of the list that holds it.
  '<div style="height:60px;overflow:auto"><div style="height:400px"></div><button onclick="document.title=\'listed\'">Listed</button></div>'

// Pages that grow large on a key press, after they were listed. More than one
// answer could carry if a click asked for all of it.
const large: Record<string, string> = {
  Log: '<div role=button aria-label=Log style="width:60px" onclick="p.remove();document.title=\'log\'">Log<pre hidden id=p></pre></div><script>onkeydown=()=>{for(let i=0;i<3e5;i++)p.append("x",document.createComment(""))}</script>',
  Shown:
    '<div id=q></div><script>q.attachShadow({mode:"open"}).innerHTML="<div role=button aria-label=Shown style=width:60px>Shown<span hidden><slot></slot></span></div>";q.onclick=()=>{q.textContent="";document.title="shown"};onkeydown=()=>{for(let i=0;i<6e5;i++)q.append("x")}</script>',
}

// More components than are watched, with the change in one of the last.
const crowd = (count: number) =>
  '<button id=far>Distant</button><button>Dead</button>' + '<x-many></x-many>'.repeat(count) +
  '<x-n></x-n><script>{const n=document.querySelector("x-n").attachShadow({mode:"closed"});n.innerHTML="<b></b>";far.onclick=()=>n.querySelector("b").textContent="Accepted"}</script>'
large.Few = crowd(90)
large.Many = crowd(120)

test('clicks after scrolling land; a covered button is refused', { timeout: 60000 }, async (t) => {
  const home = mkdtempSync('/tmp/br-click-'),
    dir = join(home, '.browser-relay', 'click')
  mkdirSync(dir, { recursive: true })
  const old = process.env.HOME
  const site = createServer((req, res) =>
    res
      .writeHead(200, { 'Content-Type': 'text/html' })
      .end(large[req.url!.slice(1)] ?? page),
  ).listen(0, '127.0.0.1')
  await once(site, 'listening')
  grantTestAgent(dirname(dir))
  const stop = await serve(dir, { executablePath: chrome })
  process.env.HOME = home
  const a = await connect('click')
  t.after(async () => {
    a.close()
    await stop()
    site.close()
    if (old === undefined) delete process.env.HOME
    else process.env.HOME = old
    rmSync(home, { recursive: true, force: true })
  })
  const url =
    'http://127.0.0.1:' + (site.address() as import('node:net').AddressInfo).port
  await a.act(await a.inspect(), 'goto', { url })
  const click = async (name: string) => {
    const s = await a.inspect()
    const selector = s.tree!.match(new RegExp(`(@e\\d+) (?:button|textbox) "${name}"`))![1]
    return a.act(s, 'click', { selector })
  }
  const title = async () => (await a.inspect()).tree!.match(/RootWebArea "([^"]*)"/)![1]
  assert.equal((await click('Far')).effect, undefined)
  assert.equal(await title(), 'far')
  // A dead button reports that nothing changed; a toggle or late change doesn't.
  assert.equal((await click('Dead')).effect, 'none')
  const s = await a.inspect()
  const tick = s.tree!.match(/(@e\d+) checkbox "Tick"/)![1]
  assert.equal((await a.act(s, 'click', { selector: tick })).effect, undefined)
  assert.equal((await click('Slow')).effect, undefined)
  await click('Up')
  assert.equal(await title(), 'up')
  await assert.rejects(click('Open'), /Outcome uncertain.*\(Covered/)
  assert.equal(await title(), 'up')
  await click('Padded')
  assert.equal(await title(), 'padded')
  await click('Card')
  assert.equal(await title(), 'card')
  await assert.rejects(click('Full'), /Refused before acting: Covered/)
  assert.equal(await title(), 'card')
  await click('Kit')
  assert.equal(await title(), 'kit')
  await assert.rejects(click('Named'), /Refused before acting: Covered/)
  await click('Tile')
  assert.equal(await title(), 'tile')
  for (const name of ['Tagged', 'Sealed', 'Slots', 'Bare', 'Fallback', 'Drawing', 'Nested', 'Wrapped'])
    await assert.rejects(click(name), /\(?Covered/)
  assert.equal(await title(), 'tile')
  for (const name of ['Heavy', 'Strip', 'Aside'])
    assert.equal((await click(name)).effect, 'none')
  for (const name of ['Price', 'Parts']) {
    await click(name)
    assert.equal(await title(), name.toLowerCase())
  }
  for (const name of ['Send', 'Post', 'Submit', 'Hail', 'Ping', 'Ring', 'Knock'])
    assert.equal((await click(name)).effect, undefined, name)
  assert.equal((await click('Inert')).effect, 'none')
  await click('Lazy')
  assert.equal(await title(), 'lazy')
  await click('Form')
  assert.equal(await title(), 'form')
  await click('Zoom')
  assert.equal(await title(), 'zoom')
  await click('Icon')
  assert.equal(await title(), 'icon')
  await click('Listed')
  assert.equal(await title(), 'listed')
  await click('Up')
  // Out of view, it is scrolled to only after dispatch, so the refusal comes
  // as an uncertain outcome that still says why.
  await assert.rejects(
    click('Hidden'),
    /Outcome uncertain or page changed \(Covered by another element/,
  )
  assert.equal(await title(), 'up')
  await t.test('a page with many components', async () => {
    await a.act(await a.inspect(), 'goto', { url: url + '/Few' })
    assert.equal((await click('Distant')).effect, undefined)
    assert.equal((await click('Dead')).effect, 'none')
    // Not all are watched, so nothing is said.
    await a.act(await a.inspect(), 'goto', { url: url + '/Many' })
    assert.equal((await click('Distant')).effect, undefined)
    assert.equal((await click('Dead')).effect, undefined)
  })
  for (const name of ['Log', 'Shown'])
    await t.test(name, async () => {
      await a.act(await a.inspect(), 'goto', { url: url + '/' + name })
      const s = await a.inspect()
      const selector = s.tree!.match(new RegExp(`(@e\\d+) button "${name}"`))![1]
      const { last } = await a.act(s, 'key', { key: 'F2' })
      await a.act({ ...s, last }, 'click', { selector })
      assert.equal(await title(), name.toLowerCase())
    })
})
