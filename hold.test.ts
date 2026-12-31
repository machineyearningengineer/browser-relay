// WebRTC and WebTransport under the enforced policy (hold.ts), against listeners that
// count what reaches them: a page's own word is not enough.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createSocket } from 'node:dgram'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createServer as listen, type AddressInfo } from 'node:net'
import { join } from 'node:path'
import { PAGE, extension, hold } from './hold.js'
import { launch } from './pipe.js'
import { chrome } from './probes.js'

type Test = import('node:test').TestContext
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function site(t: Test) {
  const got = { tcp: 0, udp: 0, transport: 0 }
  // What a TURN server over TCP is sent holds text that the page chose.
  const tcp = listen((s) => s.on('data', (d) => (got.tcp += d.length)).on('error', () => {})).listen(0, '127.0.0.1')
  const udp = createSocket('udp4').on('message', () => got.udp++).bind(0, '127.0.0.1')
  // A new one for each try, as the browser goes on for a while with an earlier page's.
  const tries: ReturnType<typeof createSocket>[] = []
  async function fresh() {
    const socket = createSocket('udp4').bind(0, '127.0.0.1')
    await once(socket, 'listening')
    socket.on('message', () => void (socket === tries[0] && got.transport++))
    tries.unshift(socket)
    Object.assign(got, { tcp: 0, udp: 0, transport: 0 })
  }
  await Promise.all([tcp, udp].map((s) => once(s, 'listening')))
  await fresh()
  const port = (s: { address(): unknown }) => (s.address() as AddressInfo).port
  const transport = () => `{const w=new WebTransport('https://127.0.0.1:${port(tries[0])}/');w.ready.catch(()=>{});w.closed.catch(()=>{})}`
  const peer = `{const c=new RTCPeerConnection({iceServers:[{urls:'turn:127.0.0.1:${port(tcp)}?transport=tcp',username:'text',credential:'x'},{urls:'stun:127.0.0.1:${port(udp)}'}]});c.createDataChannel('x');c.setLocalDescription()}`
  const web = createServer((req, res) => {
    const { pathname, search } = new URL(req.url!, 'http://x')
    if (pathname === '/worker.js')
      return res.writeHead(200, { 'content-type': 'text/javascript' }).end(transport())
    if (pathname === '/moved')
      return res.writeHead(307, { 'access-control-allow-origin': '*', location: '/plain' }).end()
    if (pathname === '/plain')
      return res.writeHead(200, { 'access-control-allow-origin': '*' }).end('plain')
    const inside = JSON.stringify(peer + transport())
    const run =
      {
        '/frame': `const f=document.createElement('iframe');document.body.append(f);f.contentWindow.eval(${inside})`,
        '/embed': `document.body.insertAdjacentHTML('beforeend','<embed src="/leaf">')`,
        '/object': `document.body.insertAdjacentHTML('beforeend','<object data="/leaf"></object>')`,
        '/popup': `globalThis.go=()=>open('about:blank').eval(${inside})`,
        '/workers': `new Worker('/worker.js');new SharedWorker('/worker.js')`,
      }[pathname] ?? peer + transport()
    res
      .writeHead(200, {
        'content-type': 'text/html',
        ...(search && { 'connection-allowlist': decodeURIComponent(search.slice(1)) }),
      })
      .end(`<title>Tries</title><body><p id=p>Waiting</p><script>${run};fetch('http://127.0.0.1:${port(web)}/moved').then(r=>r.text()).then(x=>p.textContent=x,()=>p.textContent='limited')</script>`)
  }).listen(0, '127.0.0.1')
  await once(web, 'listening')
  t.after(() => {
    for (const s of [tcp, udp, ...tries, web]) s.close()
    web.closeAllConnections()
  })
  return { got, fresh, url: `http://localhost:${port(web)}` }
}

test('no peer connection or WebTransport leaves a held browser', { skip: !chrome, timeout: 120000 }, async (t) => {
  const { got, fresh, url } = await site(t)
  const home = mkdtempSync('/tmp/br-hold-')
  const browser = await launch(chrome, join(home, 'held'), false, undefined, extension(home))
  t.after(async () => {
    await browser.close()
    rmSync(home, { recursive: true, force: true })
  })
  const held = hold(browser)
  assert.equal(await held.ready, true)
  // Counts what a page sends in a while, and says how its own fetch to another site went.
  async function sent(path: string) {
    const { targetId } = await browser.root('Target.createTarget', { url: 'about:blank' })
    const send = browser.session(await browser.attach(targetId))
    await fresh()
    await send('Page.navigate', { url: url + path })
    await wait(300)
    // As from a person's click, or the browser would stop a popup.
    await send('Runtime.evaluate', { expression: 'globalThis.go?.()', userGesture: true })
    await wait(1000)
    const { result } = await send('Runtime.evaluate', { expression: 'p.textContent' })
    // Its popup too, which would go on.
    const { targetInfos } = await browser.root('Target.getTargets')
    for (const t of targetInfos)
      if (t.targetId === targetId || t.openerId === targetId) await browser.root('Target.closeTarget', { targetId: t.targetId })
    return [got.tcp > 0, got.udp > 0, got.transport > 0, result.value]
  }
  const nothing = [false, false, false]
  // Pages that a page makes or holds.
  const within = ['/frame', '/popup', '/embed', '/object']
  for (const path of [
    '/',
    ...within,
    '/workers',
    // A site cannot ask for it back.
    '/?' + encodeURIComponent('("*://*:*/*");redirects=allow;webrtc=allow'),
    '/?' + encodeURIComponent('("*://*:*/*");redirects=allow;webrtc=any'),
  ])
    assert.deepEqual(await sent(path), [...nothing, 'plain'], path)
  // One that limits itself stays limited.
  assert.deepEqual(await sent('/?(response-origin)'), [...nothing, 'limited'])

  // A person drives: all of it goes out, which also shows that these tries would.
  await held.set(false)
  for (const path of ['/', ...within])
    assert.deepEqual(await sent(path), [true, true, true, 'plain'], path)
  assert.deepEqual((await sent('/workers'))[2], true)
  await held.set(true)
  assert.deepEqual(await sent('/'), [...nothing, 'plain'])
})

// Whether they are in force, asked of the browser and not of hold().
const rules = async (browser: Awaited<ReturnType<typeof launch>>) => {
  const { targetId } = await browser.root('Target.createTarget', { url: PAGE, hidden: true })
  const send = browser.session(await browser.attach(targetId))
  try {
    for (let i = 0; i < 100; i++) {
      const { result } = await send('Runtime.evaluate', {
        expression: 'chrome.declarativeNetRequest.getEnabledRulesets().then((all) => all.length === 1)',
        awaitPromise: true,
        returnByValue: true,
      })
      if (typeof result.value === 'boolean') return result.value
      await wait(25)
    }
    assert.fail('no page of the extension')
  } finally {
    await browser.root('Target.closeTarget', { targetId })
  }
}

test('the rules follow who drives, however the extension comes and goes', { skip: !chrome, timeout: 60000 }, async (t) => {
  const home = mkdtempSync('/tmp/br-hold-')
  t.after(() => rmSync(home, { recursive: true, force: true }))
  // Without its page it cannot be reached, as when it is slow to start.
  const page = join(extension(home), 'page.html')
  const text = readFileSync(page)
  const start = async (n: string) => {
    const browser = await launch(chrome, join(home, n), false, undefined, extension(home))
    t.after(() => browser.close().catch(() => {}))
    return browser
  }
  const until = async (ok: () => Promise<boolean>, what: string) => {
    for (const end = Date.now() + 8000; !(await ok()); await wait(50)) assert.ok(Date.now() < end, what)
  }

  await t.test('late, while an agent drives or a person does', async () => {
    const browser = await start('late')
    rmSync(page)
    const held = hold(browser, 500)
    assert.equal(await held.ready, false)
    // Nobody waits for it, and nothing fails: the rules are on from the start.
    const at = Date.now()
    await held.set(true)
    assert.ok(Date.now() - at < 500)
    await held.set(false)
    await held.set(true)
    await held.set(false)
    writeFileSync(page, text)
    await until(async () => !(await rules(browser)), 'off once it is there')
    await held.set(true)
    assert.equal(await rules(browser), true)
    await browser.close()
  })
  await t.test('switched off while it starts', async () => {
    const browser = await start('off')
    const held = hold(browser)
    const off = held.set(false)
    assert.equal(await held.ready, true)
    await off
    assert.equal(await rules(browser), false)
    // The last word counts.
    await Promise.all([held.set(true), held.set(false), held.set(true)])
    assert.equal(await rules(browser), true)
    await held.set(false)
    // Control passed to and fro at any moment of a change.
    for (let i = 0; i < 40; i++) {
      void held.set(i % 2 === 0)
      await wait(i % 7)
    }
    await held.set(true)
    assert.equal(await rules(browser), true)
    await held.set(false)
    assert.equal(await rules(browser), false)
    await browser.close()
    // Relay went while a person drove. The next session starts with them on.
    const next = await start('off')
    assert.equal(await rules(next), true)
    await next.close()
  })
  await t.test('its process ends', { skip: process.platform !== 'linux' }, async () => {
    const browser = await start('ends')
    const held = hold(browser, 1500)
    assert.equal(await held.ready, true)
    const end = async () => {
      const { processInfo } = await browser.root('SystemInfo.getProcessInfo')
      for (const { id } of processInfo)
        if (/extension-process/.test(readFileSync(`/proc/${id}/cmdline`, 'utf8'))) process.kill(id, 'SIGKILL')
      await wait(100)
    }
    await end()
    assert.equal(await rules(browser), true)
    await held.set(false)
    assert.equal(await rules(browser), false)
    await end()
    assert.equal(await rules(browser), false)
    await held.set(true)
    assert.equal(await rules(browser), true)
    // Off, and then not to be reached: an agent may not go on.
    await held.set(false)
    await end()
    rmSync(page)
    await assert.rejects(held.set(true), /cannot be stopped/)
    writeFileSync(page, text)
    await held.set(true)
    assert.equal(await rules(browser), true)
    await browser.close()
  })
})
