import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { dirname, join } from 'node:path'
import { chrome, until } from './probes.js'
import { serve } from './relay.js'
import { connect } from './sdk.js'
import type { Result } from './protocol.js'
import { grantTestAgent } from './testing.js'

// A PDF of one page that says "Offer letter".
function pdf() {
  const text = 'BT /F1 24 Tf 72 700 Td (Offer letter) Tj ET'
  const objects = [
    '<</Type/Catalog/Pages 2 0 R>>',
    '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    '<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>',
    `<</Length ${text.length}>>stream\n${text}\nendstream`,
    '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>',
  ]
  let out = '%PDF-1.4\n'
  const at = objects.map((o, i) => {
    const start = out.length
    out += `${i + 1} 0 obj${o}endobj\n`
    return start
  })
  const xref = out.length
  out += `xref\n0 6\n0000000000 65535 f \n${at.map((n) => String(n).padStart(10, '0') + ' 00000 n \n').join('')}`
  return out + `trailer<</Size 6/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF`
}

// What an application to a job goes through, which the limit to web pages must
// not break.
test('a PDF, a popup sign-in and an upload stay usable', { timeout: 90000 }, async (t) => {
  const home = mkdtempSync('/tmp/br-flows-'),
    dir = join(home, '.browser-relay', 'flows'),
    uploads = join(home, 'uploads')
  mkdirSync(dir, { recursive: true })
  mkdirSync(uploads)
  writeFileSync(join(uploads, 'cv.pdf'), pdf())
  let port = 0
  const site = createServer((req, res) => {
    if (req.url === '/offer.pdf') return res.writeHead(200, { 'Content-Type': 'application/pdf' }).end(pdf())
    const pages: Record<string, string> = {
      '/': `<title>Jobs</title><a href=/offer.pdf target=_blank>Offer</a>
<button onclick="window.open(window.URL.createObjectURL(new Blob([atob('${btoa(pdf())}')],{type:'application/pdf'})))">Preview</button>
<button onclick="const w=window.open('about:blank','signin','width=500,height=500');setTimeout(()=>w.location='http://localhost:${port}/signin',300)">Sign in</button>
<p id=who>Signed out</p><input type=file aria-label=CV onchange="cv.textContent='Attached '+files[0].name"><p id=cv></p>
<script>onmessage=(e)=>{if(e.origin==='http://localhost:${port}')who.textContent='Signed in as '+e.data}</script>`,
      '/signin': `<title>Sign in</title><input aria-label=Email><button onclick="opener.postMessage(document.querySelector('input').value,'*');window.close()">Continue</button>`,
    }
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(pages[req.url!] ?? '')
  }).listen(0)
  await once(site, 'listening')
  port = (site.address() as AddressInfo).port
  const old = process.env.HOME
  let stop: (() => Promise<unknown>) | undefined, a: Awaited<ReturnType<typeof connect>> | undefined
  t.after(async () => {
    a?.close()
    await stop?.()
    site.close()
    site.closeAllConnections()
    if (old === undefined) delete process.env.HOME
    else process.env.HOME = old
    rmSync(home, { recursive: true, force: true })
  })
  grantTestAgent(dirname(dir))
  stop = await serve(dir, { executablePath: chrome, uploads })
  process.env.HOME = home
  a = await connect('flows')
  // A tab that opens or closes refuses the call under way.
  const look = (what: (s: Result) => unknown) =>
    until(
      async () => {
        const s = await a!.inspect().catch(() => undefined)
        return s && what(s) ? s : undefined
      },
      String(what),
      15000,
    )
  const act = async (op: string, args: Record<string, unknown> = {}) =>
    a!.act(await look(() => true), op, args)
  const click = async (name: string) => {
    const s = await look((s) => s.tree!.includes(`"${name}"`))
    const selector = s.tree!.match(new RegExp(`(@e\\d+) \\w+ "${name}"`))![1]
    // Opening another tab may leave the outcome uncertain.
    await a!.act(s, 'click', { selector }).catch((e) => assert.match(e.message, /uncertain/))
  }
  const tab = async (host: string, count: number) => {
    const s = await look((s) => s.tabs!.length === count && s.tabs!.some((t) => t.host === host && !t.active))
    await a!.act(s, 'tab', { index: s.tabs!.findIndex((t) => t.host === host && !t.active) })
  }
  await act('goto', { url: `http://127.0.0.1:${port}/` })

  // The second is made by the page itself, at a blob: address.
  for (const name of ['Offer', 'Preview']) {
    await click(name)
    const two = await look((s) => s.tabs!.length === 2)
    await a.act(two, 'tab', { index: two.tabs!.findIndex((t) => !t.active) })
    // Chromium's viewer. The PDF's own text is not in the tree, only on screen.
    await look((s) => /textbox "Page number"/.test(s.tree!))
    for (const [op, args] of [
      ['screenshot', {}],
      ['key', { key: 'PageDown' }],
      ['point', { x: 600, y: 400 }],
      ['scroll', { dy: 100 }],
    ] as const)
      await act(op, args)
    const s = await look((s) => s.tabs!.length === 2)
    await a.act(s, 'close', { index: s.tabs!.findIndex((t) => t.active) })
    await look((s) => /Jobs/.test(s.tree!))
  }

  await click('Sign in')
  await tab('localhost', 2)
  const form = await look((s) => /"Email"/.test(s.tree!))
  await a.act(form, 'fill', { selector: form.tree!.match(/(@e\d+) textbox "Email"/)![1], text: 'alex@example.test' })
  await click('Continue')
  await look((s) => s.tabs!.length === 1 && /Signed in as alex@example\.test/.test(s.tree!))

  await act('upload', { selector: 'input[type=file]', file: 'cv.pdf' })
  await look((s) => /Attached cv\.pdf/.test(s.tree!))
})
