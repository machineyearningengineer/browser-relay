// "Are you human" checks, on pages of our own under the providers' addresses:
// a proxy of this test's answers for every site, so nothing leaves the machine
// and no provider's code runs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createServer as createSecureServer } from 'node:https'
import { connect as connectTo } from 'node:net'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { chrome } from './probes.js'
import { serve } from './relay.js'
import { connect } from './sdk.js'
import { saveProxy } from './proxy.js'
import { grantTestAgent, TEST_AGENT } from './testing.js'
import { grantStore } from './grants.js'
import { client, socket } from './client.js'
import { CLICKS, INPUTS, challengeOf, tries } from './challenge.js'

test('knows whose check a frame is by its address', () => {
  const of = (url: string) => {
    const c = challengeOf(url)
    return c && [c.provider, c.puzzle]
  }
  assert.deepEqual(of('https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/x'), ['Cloudflare Turnstile', false])
  assert.deepEqual(of('https://www.google.com/recaptcha/api2/anchor?k=1'), ['reCAPTCHA', false])
  assert.deepEqual(of('https://www.recaptcha.net/recaptcha/enterprise/bframe?k=1'), ['reCAPTCHA', true])
  assert.deepEqual(of('https://newassets.hcaptcha.com/captcha/v1/x/static/hcaptcha.html'), ['hCaptcha', true])
  for (const url of ['', 'https://www.google.com/maps', 'https://hcaptcha.com.evil.test/', 'https://evilhcaptcha.com/', 'data:text/html,challenges.cloudflare.com'])
    assert.equal(of(url), undefined, url)
})

test('tries are few, by site and kind, and forgotten after a while', () => {
  let now = 0
  const t = tries(() => now)
  for (let i = 0; i < CLICKS; i++) t.count('a', 'checkbox')
  assert.equal(t.left('a', 'checkbox'), 0)
  assert.equal(t.left('a', 'puzzle'), INPUTS)
  assert.equal(t.left('b', 'checkbox'), CLICKS)
  now += 9 * 60_000
  assert.equal(t.left('a', 'checkbox'), 0)
  now += 2 * 60_000
  assert.equal(t.left('a', 'checkbox'), CLICKS)
  t.count('a', 'puzzle')
  t.passed('a')
  assert.equal(t.left('a', 'puzzle'), INPUTS)
})

const box = (script: string) => `<title>check</title><div id=host></div><script>
  // Closed, as Turnstile's is.
  const root = document.getElementById('host').attachShadow({ mode: 'closed' })
  root.innerHTML = '<div role=checkbox aria-checked=false aria-label="Verify you are human" tabindex=0 style="width:28px;height:28px;border:2px solid"></div>'
  const box = root.firstChild
  box.onclick = (e) => { fetch('/said?box ' + e.isTrusted); ${script} }
</script>`
const frame = (src: string, size = 'width:300px;height:90px') => `<iframe src="${src}" style="${size};border:0"></iframe>`
const pages: Record<string, string> = {
  'shop.test/turnstile': '<title>Shop</title><h1>Shop</h1>' + frame('https://challenges.cloudflare.com/cdn-cgi/challenge-platform/passes'),
  'stubborn.test/turnstile': '<title>Shop</title>' + frame('https://challenges.cloudflare.com/cdn-cgi/challenge-platform/fails'),
  'challenges.cloudflare.com/cdn-cgi/challenge-platform/passes': box(`box.setAttribute('aria-checked','true')`),
  'challenges.cloudflare.com/cdn-cgi/challenge-platform/fails': box(''),
  'shop.test/recaptcha':
    '<title>Shop</title><style>body{margin:0}</style>' +
    frame('https://www.google.com/recaptcha/api2/anchor') +
    `<div>${frame('https://www.google.com/recaptcha/api2/bframe', 'position:absolute;left:100px;top:200px;width:400px;height:300px')}</div>`,
  // The puzzle over its checkbox, as the providers place it, and a menu of the page's.
  'shop.test/over':
    '<title>Shop</title><style>body{margin:0}</style>' +
    frame('https://www.google.com/recaptcha/api2/anchor') +
    `<div>${frame('https://www.google.com/recaptcha/api2/bframe', 'position:absolute;left:100px;top:0;width:400px;height:300px')}</div>` +
    `<button style="position:absolute;left:400px;top:200px;width:100px;height:50px" onclick="fetch('https://shop.test/said?menu')">Menu</button>`,
  // A badge the site hides, under a button of its own.
  'shop.test/hidden':
    '<title>Shop</title><style>body{margin:0}</style>' +
    frame('https://www.google.com/recaptcha/api2/anchor?badge', 'position:fixed;right:0;bottom:0;width:256px;height:60px;visibility:hidden') +
    `<button style="position:fixed;right:0;bottom:0;width:100px;height:60px" onclick="fetch('/said?chat')">Chat</button>`,
  'shop.test/badge': '<title>Shop</title>' + frame('https://www.google.com/recaptcha/api2/anchor?badge') + '<p>Ready</p>',
  'www.google.com/recaptcha/api2/anchor': box(''),
  'www.google.com/recaptcha/api2/anchor?badge': '<p>protected by reCAPTCHA</p>',
  'www.google.com/recaptcha/api2/bframe': `<p>Select all squares with buses</p><button>Verify</button><script>onclick=(e)=>fetch('/said?puzzle '+e.isTrusted+' '+e.clientX+','+e.clientY)</script>`,
  'shop.test/both': '<title>Shop</title>' + frame('https://challenges.cloudflare.com/cdn-cgi/challenge-platform/passes') + frame('https://challenges.cloudflare.com/cdn-cgi/challenge-platform/fails'),
  // A puzzle in another site's frame, half size and scrolled into place.
  'deep.test/': '<title>Deep</title><style>body{margin:0;height:3000px}</style><script>onload=()=>scrollTo(0,100)</script>' +
    frame('https://holder.test/', 'position:absolute;left:50px;top:150px;width:800px;height:600px;transform:scale(.5);transform-origin:0 0'),
  'holder.test/': '<style>body{margin:0}</style>' + frame('https://newassets.hcaptcha.com/captcha/v1/x/static/hcaptcha.html', 'position:absolute;left:200px;top:100px;width:400px;height:300px'),
  'newassets.hcaptcha.com/captcha/v1/x/static/hcaptcha.html': `<p>Pick the cat</p><button>Skip</button><script>onclick=(e)=>fetch('/said?deep '+Math.round(e.clientX)+','+Math.round(e.clientY))</script>`,
  'hopeful.test/': '<title>Hopeful</title>' + frame('https://newassets.hcaptcha.com/captcha/v1/y/static/hcaptcha.html'),
  'newassets.hcaptcha.com/captcha/v1/y/static/hcaptcha.html': box(''),
  'plain.test/': '<title>Plain</title><p>Nothing here</p>',
}

async function bench(t: import('node:test').TestContext) {
  const home = mkdtempSync('/tmp/br-challenge-')
  const base = join(home, '.browser-relay')
  const dir = join(base, 'checks')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const said: string[] = []
  // Chrome insists on HTTPS for the providers' addresses, so this answers for
  // every site with a certificate of its own that the browser is told to accept.
  const [keyFile, certFile] = ['key.pem', 'cert.pem'].map((name) => join(home, name))
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', '/CN=stand-in', '-keyout', keyFile!, '-out', certFile!], { stdio: 'ignore' })
  const browser = join(home, 'chrome')
  writeFileSync(browser, `#!/bin/sh\nexec '${chrome}' --ignore-certificate-errors "$@"\n`, { mode: 0o700 })
  const sites = createSecureServer({ key: readFileSync(keyFile!), cert: readFileSync(certFile!) }, (req, res) => {
    const { host, pathname, search } = new URL(req.url!, 'https://' + req.headers.host)
    if (pathname === '/said') return said.push(decodeURIComponent(search.slice(1))), void res.end()
    const body = pages[host + pathname + search]
    res.writeHead(body ? 200 : 404, { 'content-type': 'text/html' }).end(body)
  }).listen(0, '127.0.0.1')
  await once(sites, 'listening')
  const proxy = createServer((_, res) => void res.writeHead(502).end())
    .on('connect', (_, near, head) => {
      const far = connectTo((sites.address() as AddressInfo).port, '127.0.0.1')
      near.write('HTTP/1.1 200 Connection established\r\n\r\n')
      far.write(head)
      near.pipe(far).pipe(near)
      for (const socket of [near, far]) socket.on('error', () => (near.destroy(), far.destroy()))
    })
    .listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  const before = process.env.HOME
  let stop: (() => Promise<unknown>) | undefined
  let a!: Awaited<ReturnType<typeof connect>>
  t.after(async () => {
    a?.close()
    await stop?.()
    proxy.closeAllConnections()
    proxy.close()
    sites.closeAllConnections()
    sites.close()
    if (before === undefined) delete process.env.HOME
    else process.env.HOME = before
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  grantTestAgent(base)
  await saveProxy(dir, { server: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}` })
  stop = await serve(dir, { executablePath: browser })
  process.env.HOME = home
  a = await connect('checks')
  // Until the page says so: a frame can come a moment after it.
  const see = async (want: RegExp) => {
    for (let i = 0; ; i++) {
      const s = await a.inspect()
      if (want.test(s.tree!)) return s
      if (i === 40) assert.fail(`never ${want}:\n${s.tree}`)
      await new Promise((r) => setTimeout(r, 100))
    }
  }
  const open = async (url: string) => a.act(await a.inspect(), 'goto', { url })
  const heard = async (n: number) => {
    for (let i = 0; said.length < n && i < 100; i++) await new Promise((r) => setTimeout(r, 20))
    return said.splice(0)
  }
  return { a, base, dir, see, open, heard }
}
const refOf = (s: { tree?: string }, line: RegExp) => new RegExp('(@e\\d+) ' + line.source).exec(s.tree!)![1]

test('an agent is told of a check, may try it a little, and then hands off', { skip: !chrome, timeout: 90000 }, async (t) => {
  const { a, see, open, heard } = await bench(t)
  await open('https://shop.test/turnstile')
  let s = await see(/Cloudflare Turnstile asks for a person here\. Click @e\d+, .*Clicks left: 2/)
  const key = () => /Click (@e\d+),/.exec(s.tree!)![1]
  await a.act(s, 'click', { selector: key() })
  assert.deepEqual(await heard(1), ['box true'])
  s = await see(/checkbox .*checked=true/)
  assert.doesNotMatch(s.tree!, /Note:/)

  // One that never passes: two clicks, then a person.
  await open('https://stubborn.test/turnstile')
  for (const left of [2, 1]) {
    s = await see(new RegExp(`Clicks left: ${left}`))
    await a.act(s, 'click', { selector: key() })
  }
  s = await see(/still asks for a person\. .*Hand off/)
  const selector = /(@e\d+) checkbox/.exec(s.tree!)![1]
  await assert.rejects(a.act(s, 'click', { selector }), /Refused before acting: .*Hand off/)
  assert.deepEqual(await heard(2), ['box true', 'box true'])
  // Nor by its place, or by the frame it is in.
  await assert.rejects(a.act(await a.inspect(), 'point', { x: 20, y: 20 }), /Refused before acting: .*Hand off/)
  s = await a.inspect()
  await assert.rejects(a.act(s, 'click', { selector: refOf(s, /Iframe/) }), /Refused before acting/)
  await assert.rejects(a.act(await a.inspect(), 'click', { selector: 'iframe' }), /Refused before acting/)
  assert.deepEqual(await heard(0), [])

  // A puzzle says where it is, and takes ordinary clicks, up to a point.
  await open('https://shop.test/recaptcha')
  s = await see(/reCAPTCHA shows a puzzle at 100,200, 400 by 300 pixels\. .*Clicks left in it: 24/)
  assert.match(s.tree!, /reCAPTCHA asks for a person here/)
  // As the note says. Until a frame is drawn, a click there goes nowhere.
  await a.act(s, 'screenshot')
  s = await a.inspect()
  await a.act(s, 'point', { x: 300, y: 400 })
  assert.deepEqual(await heard(1), ['puzzle true 200,200'])
  for (let i = 1; i < INPUTS; i++) await a.act(await a.inspect(), 'point', { x: 300, y: 400 })
  s = await see(/reCAPTCHA still asks for a person/)
  await assert.rejects(a.act(s, 'point', { x: 300, y: 400 }), /Hand off/)
  s = await a.inspect()
  await assert.rejects(a.act(s, 'click', { selector: /(@e\d+) button "Verify"/.exec(s.tree!)![1] }), /Hand off/)
  // The keyboard would press it too. The last click left the focus in there.
  await assert.rejects(a.act(await a.inspect(), 'key', { key: 'Enter' }), /Hand off/)
  await assert.rejects(a.act(await a.inspect(), 'text', { text: 'bus' }), /Hand off/)
  await a.act(await a.inspect(), 'key', { key: 'Tab' })
  assert.equal((await heard(INPUTS - 1)).length, INPUTS - 1)
  // Elsewhere on the page nothing is counted.
  await a.act(await a.inspect(), 'point', { x: 800, y: 700 })

  // A badge asks nothing of anyone.
  await open('https://shop.test/badge')
  s = await see(/protected by reCAPTCHA/)
  assert.doesNotMatch(s.tree!, /Note:/)
  await open('https://plain.test/')
  assert.doesNotMatch((await see(/Nothing here/)).tree!, /Note:/)
})

test('every way into a check counts, wherever it is', { skip: !chrome, timeout: 90000 }, async (t) => {
  const { a, dir, see, open, heard } = await bench(t)
  // In a frame in a frame, at half size: 50 + 200 / 2, 150 - 100 + 100 / 2.
  await open('https://deep.test/')
  let s = await see(/hCaptcha shows a puzzle at 150,100, 200 by 150 pixels\. .*Clicks left in it: 24/)
  await a.act(s, 'screenshot')
  await a.act(await a.inspect(), 'point', { x: 250, y: 200 })
  assert.deepEqual(await heard(1), ['deep 200,200'])
  await see(/Clicks left in it: 23/)
  await a.act(await a.inspect(), 'point', { x: 100, y: 90 })
  await see(/Clicks left in it: 23/)

  // What covers a check, or lies where a hidden one is, is not the check.
  await open('https://shop.test/hidden')
  for (let i = 0; i < 4; i++) {
    s = await see(/button "Chat"/)
    await (i % 2 ? a.act(s, 'point', { x: 1240, y: 770 }) : a.act(s, 'click', { selector: refOf(s, /button "Chat"/) }))
    assert.deepEqual(await heard(1), ['chat'])
  }
  await open('https://shop.test/over')
  await a.act(await see(/asks for a person here[^]*Clicks left in it: 24/), 'screenshot')
  for (let i = 0; i < 3; i++) await a.act(await a.inspect(), 'point', { x: 200, y: 40 })
  assert.deepEqual(await heard(3), Array(3).fill('puzzle true 100,40'))
  s = await see(/Clicks left: 2[^]*Clicks left in it: 21/)
  await a.act(s, 'click', { selector: refOf(s, /button "Menu"/) })
  assert.deepEqual(await heard(1), ['menu'])
  await see(/Clicks left: 2[^]*Clicks left in it: 21/)

  // One that passed does not excuse the one next to it.
  await open('https://shop.test/both')
  s = await see(/asks for a person here[^]*asks for a person here/)
  await a.act(s, 'click', { selector: refOf(s, /checkbox/) })
  await heard(1)
  for (const left of [2, 1]) {
    s = await see(new RegExp(`checked=true[^]*Clicks left: ${left}`))
    // The place of the second, in which nothing was named.
    await a.act(s, 'point', { x: 330, y: 20 })
  }
  await see(/still asks for a person/)

  // A part that starts after the checkbox still knows it for one.
  await open('https://hopeful.test/')
  const { tree } = await see(/Clicks left: 2/)
  // One agent at a time.
  a.close()
  const c = await client(join(dir, 'agent.sock'))
  t.after(() => c.close())
  const { epoch } = await c.call({ op: 'status' })
  const part = await c.call({ op: 'inspect', epoch, offset: tree!.trim().split('\n').length - 1 })
  assert.match(part.tree!, /^Note: hCaptcha asks for a person here\. Click its checkbox, .*Clicks left: 2\.\n$/)
})

test('a person may always try, and at strict only a person', { skip: !chrome, timeout: 90000 }, async (t) => {
  const { a, base, dir, see, open, heard } = await bench(t)
  await open('https://stubborn.test/turnstile')
  for (const left of [2, 1]) {
    const s = await see(new RegExp(`Clicks left: ${left}`))
    await a.act(s, 'click', { selector: refOf(s, /checkbox/) })
  }
  await see(/still asks/)
  await heard(2)
  const person = socket(join(dir, 'viewer.sock'))
  t.after(() => person.terminate())
  let now: any
  person.on('message', (data, binary) => {
    const m = binary ? {} : JSON.parse(data.toString())
    if (m.mode) now = m
  })
  const until = async (ok: () => unknown) => {
    for (let i = 0; !ok(); i++) {
      if (i === 200) assert.fail('timed out: ' + ok)
      await new Promise((r) => setTimeout(r, 25))
    }
  }
  await until(() => now)
  person.send(JSON.stringify({ op: 'take', epoch: now.epoch }))
  await until(() => now.mode === 'human')
  person.send(JSON.stringify({ op: 'point', x: 20, y: 20, epoch: now.epoch }))
  assert.deepEqual(await heard(1), ['box true'])
  await until(() => !now.busy)
  person.send(JSON.stringify({ op: 'release', epoch: now.epoch }))
  await until(() => now.mode === 'agent')
  await see(/Clicks left: 2/)

  // Allowed to act on both sites, so only this rule stands in the way.
  const { allowSite } = grantStore(base)
  allowSite(TEST_AGENT, 'checks', 'https://stubborn.test')
  const strict = () => writeFileSync(join(dir, 'action-policy.json'), JSON.stringify({ enforced: true, level: 'strict' }))
  strict()
  // The frame is not the agent's to read, but it is still a check.
  let s = await see(/iframe from another site is left out/)
  assert.doesNotMatch(s.tree!, /Turnstile/)
  await assert.rejects(a.act(s, 'point', { x: 20, y: 20 }), /leaves checks for a person to a person\. Hand off/)
  allowSite(TEST_AGENT, 'checks', 'https://challenges.cloudflare.com')
  s = await see(/Turnstile asks for a person\. This browser's policy leaves/)
  await assert.rejects(a.act(s, 'click', { selector: refOf(s, /checkbox/) }), /leaves checks for a person to a person/)
  assert.deepEqual(await heard(0), [])
})
