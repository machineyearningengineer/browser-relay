// What a page can tell about a browser Relay drives (PLAN R9), scored on our
// own page through the whole driver. The page reports each sign it looks for;
// detection.json lists the ones known to show. A new one fails this test, and
// so does one that no longer shows, until the list says so.
//
//   DETECTION_OUT=FILE   also writes the score there, as one JSON object
//
// No public detection page is opened here.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { chrome, until } from './probes.js'
import { serve } from './relay.js'
import { connect } from './sdk.js'
import { grantTestAgent } from './testing.js'

// Runs in the page. Each answers whether the sign is absent.
const page = `<title>Checks</title><button>Buy</button><input aria-label=Name><script>
const signs = {}, tell = () => fetch('/result', { method: 'POST', body: JSON.stringify(signs) })
const report = (name, ok) => { signs[name] = !!ok; tell() }
const before = new Set(Object.getOwnPropertyNames(window))
signs['no webdriver flag'] = navigator.webdriver === false
signs['user agent is not headless'] = !/headless/i.test(navigator.userAgent)
signs['brands match the user agent'] = !navigator.userAgentData || (navigator.userAgentData.brands.length > 1 && !navigator.userAgentData.brands.some((b) => /headless/i.test(b.brand)))
signs['has plugins'] = navigator.plugins.length > 0
signs['has languages'] = navigator.languages.length > 0 && navigator.languages[0] === navigator.language
signs['has window.chrome'] = typeof window.chrome === 'object'
signs['window is as large as the page'] = outerWidth >= innerWidth && outerHeight >= innerHeight
signs['screen is as large as the window'] = screen.width >= outerWidth && screen.height >= outerHeight
signs['no automation globals'] = !Object.getOwnPropertyNames(window).concat(Object.getOwnPropertyNames(document)).some((n) => /^(\\$?cdc_|__(playwright|puppeteer|pw|webdriver|selenium|driver)|callPhantom|_phantom|domAutomation)/i.test(n))
navigator.permissions.query({ name: 'notifications' }).then((p) => report('permissions agree', (p.state === 'prompt') === (Notification.permission === 'default')), () => {})
// Read by a debugger that has Runtime.enable on, and by nobody else.
let read = false
const trap = new Error('x')
Object.defineProperty(trap, 'stack', { get() { read = true; return '' } })
console.debug(trap)
setInterval(() => { console.debug(trap); report('no debugger reads the console', !read) }, 250)
// Our own script in the page's world would go through these.
let called = false
for (const [on, name] of [[Document.prototype, 'querySelector'], [Document.prototype, 'querySelectorAll'], [Element.prototype, 'getBoundingClientRect'], [Element.prototype, 'getAttribute'], [Document.prototype, 'elementFromPoint']]) {
  const real = on[name]
  on[name] = function (...args) { called = true; return real.apply(this, args) }
}
let moved = false
addEventListener('mousemove', (e) => { moved ||= e.isTrusted }, true)
addEventListener('click', (e) => {
  report('clicks are real input', e.isTrusted && e.detail === 1 && e.pointerType === 'mouse')
  report('the pointer moves before a click', moved)
  report('a click has a place on the screen', e.screenX !== e.clientX || e.screenY !== e.clientY)
}, true)
addEventListener('input', (e) => {
  report('typing is real input', e.isTrusted)
  report('no script runs in the page', !called)
  report('nothing is left in the page', Object.getOwnPropertyNames(window).every((n) => before.has(n) || ['tell'].includes(n)))
}, true)
</script>`

const COUNT = 17

test('a page sees no more signs of automation than are known', { skip: !chrome, timeout: 60000 }, async (t) => {
  const home = mkdtempSync('/tmp/br-detect-')
  const base = join(home, '.browser-relay')
  const dir = join(base, 'detect')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  let signs: Record<string, boolean> = {}
  const site = createServer(async (req, res) => {
    if (req.url !== '/result') return void res.setHeader('content-type', 'text/html').end(page)
    let text = ''
    for await (const chunk of req) text += chunk
    signs = { ...signs, ...JSON.parse(text) }
    res.end()
  }).listen(0, '127.0.0.1')
  await once(site, 'listening')
  const before = process.env.HOME
  let stop: (() => Promise<unknown>) | undefined
  let a: Awaited<ReturnType<typeof connect>> | undefined
  t.after(async () => {
    a?.close()
    await stop?.()
    site.closeAllConnections()
    site.close()
    if (before === undefined) delete process.env.HOME
    else process.env.HOME = before
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  grantTestAgent(base)
  stop = await serve(dir, { executablePath: chrome })
  process.env.HOME = home
  a = await connect('detect')
  await a.act(await a.inspect(), 'goto', { url: `http://127.0.0.1:${(site.address() as AddressInfo).port}/` })
  const on = async (op: string, name: string, more = {}) => {
    const s = await a!.inspect()
    return a!.act(s, op, { selector: s.tree!.match(new RegExp(`(@e\\d+) \\w+ "${name}"`))![1], ...more })
  }
  await on('click', 'Buy')
  await on('fill', 'Name', { text: 'Ada' })
  await a.inspect()
  await until(async () => Object.keys(signs).length >= COUNT, 'every check', 8000).catch(() => {})
  assert.equal(Object.keys(signs).length, COUNT, JSON.stringify(signs))

  const showing = Object.keys(signs).filter((name) => !signs[name]).sort()
  const score = { passed: COUNT - showing.length, of: COUNT, showing }
  t.diagnostic(`detection score: ${score.passed} of ${COUNT}`)
  if (process.env.DETECTION_OUT) writeFileSync(process.env.DETECTION_OUT, JSON.stringify(score) + '\n')
  // Beside the source, one level above dist.
  const known = JSON.parse(readFileSync(fileURLToPath(new URL('../detection.json', import.meta.url)), 'utf8'))
  assert.deepEqual(showing, known.showing)
})
