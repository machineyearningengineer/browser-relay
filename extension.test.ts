import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { dirname, join } from 'node:path'
import { socket } from './client.js'
import { setTimeout as delay } from 'node:timers/promises'
import { chrome, until } from './probes.js'
import type { Status } from './protocol.js'
import { serve } from './relay.js'
import { connect } from './sdk.js'
import { grantTestAgent } from './testing.js'

// An extension's window and the browser's own pages are a person's. An agent
// can count such tabs, and nothing else.
test('an agent uses only web pages', { timeout: 60000 }, async (t) => {
  const home = mkdtempSync('/tmp/br-ext-'),
    dir = join(home, '.browser-relay', 'ext'),
    extension = join(home, 'extension'),
    browser = join(home, 'browser')
  mkdirSync(dir, { recursive: true })
  mkdirSync(extension)
  writeFileSync(
    join(extension, 'manifest.json'),
    JSON.stringify({
      manifest_version: 3,
      name: 'Vault',
      version: '1',
      background: { service_worker: 'worker.js' },
      content_scripts: [{ matches: ['http://*/*'], js: ['menu.js'] }],
      web_accessible_resources: [{ resources: ['vault.html'], matches: ['http://*/*'] }],
    }),
  )
  writeFileSync(
    join(extension, 'worker.js'),
    `chrome.runtime.onInstalled.addListener(() => { for (const url of ['vault.html', 'chrome://version/']) chrome.tabs.create({ url, active: false }) })`,
  )
  writeFileSync(
    join(extension, 'vault.html'),
    '<title>Vault</title><button style="position:fixed;inset:0">Unlock the vault</button><script src="vault.js"></script>',
  )
  // Every click and key that reaches the extension shows.
  writeFileSync(
    join(extension, 'vault.js'),
    `for (const type of ['click', 'keydown', 'input']) addEventListener(type, () => top.postMessage('reached', '*'), true)`,
  )
  // Its menu, in a closed shadow root as password managers do, over the page.
  writeFileSync(
    join(extension, 'menu.js'),
    `const host = document.createElement('div')
host.attachShadow({ mode: 'closed' }).innerHTML = '<iframe style="position:fixed;left:200px;top:200px;width:200px;height:100px" src="' + chrome.runtime.getURL('vault.html') + '"></iframe>'
document.body.append(host)
addEventListener('focus-menu', () => chrome.dom.openOrClosedShadowRoot(host).querySelector('iframe').focus())`,
  )
  writeFileSync(
    browser,
    `#!/bin/sh\nexec '${chrome}' --disable-features=DisableLoadExtensionCommandLineSwitch --load-extension='${extension}' "$@"\n`,
  )
  chmodSync(browser, 0o700)
  const site = createServer((_, res) =>
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<body style="height:3000px"><button onclick="window.dispatchEvent(new Event('focus-menu'))">On the web</button><p id=said>Untouched</p><input aria-label=Name><script>
onmessage = (e) => e.data === 'reached' && (said.textContent = 'Reached')
</script>`),
  ).listen(0, '127.0.0.1')
  await once(site, 'listening')
  const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`
  const old = process.env.HOME
  let stop: (() => Promise<unknown>) | undefined, a: Awaited<ReturnType<typeof connect>> | undefined
  t.after(async () => {
    a?.close()
    await stop?.()
    site.close()
    if (old === undefined) delete process.env.HOME
    else process.env.HOME = old
    rmSync(home, { recursive: true, force: true })
  })
  grantTestAgent(dirname(dir))
  stop = await serve(dir, { executablePath: browser })
  process.env.HOME = home
  a = await connect('ext')
  // The extension opens both tabs a moment after the browser starts.
  // Each change of tabs refuses the inspect under way.
  let seen = await until(
    async () => {
      const now = await a!.inspect().catch(() => undefined)
      return now && now.tabs!.length === 3 ? now : undefined
    },
    'three tabs',
    10000,
  )
  assert.deepEqual(seen.tabs!.map((tab) => tab.host).sort(), [
    'New tab',
    'Not a web page',
    'Not a web page',
  ])
  const blank = seen.tabs!.findIndex((tab) => tab.host === 'New tab')
  if (!seen.tabs![blank].active) {
    await a.act(seen, 'tab', { index: blank })
    seen = await a.inspect()
  }
  await a.act(seen, 'goto', { url })
  seen = await a.inspect()
  assert.match(seen.tree!, /On the web/)
  // Its menu inside the page is a person's too, and the rest still works.
  const look = async () => (seen = await a!.inspect())
  const ref = (name: string) => seen.tree!.match(new RegExp(`(@e\\d+) \\w+ "${name}"`))![1]
  await until(async () => /Iframe/.test((await look()).tree!), 'menu', 10000)
  await delay(1000)
  await look()
  assert.doesNotMatch(seen.tree!, /vault/i)
  const theirs = /belongs to a browser extension/
  await assert.rejects(a.act(await look(), 'point', { x: 300, y: 250 }), theirs)
  await a.act(await look(), 'scroll', { dy: 50 })
  await assert.rejects(a.act(await look(), 'point', { x: 300, y: 250 }), theirs)
  await a.act(await look(), 'point', { x: 600, y: 600 })
  await a.act(await look(), 'scroll', { dy: -50 })
  await a.act(await look(), 'fill', { selector: ref('Name'), text: 'Alex' })
  await a.act(await look(), 'key', { key: 'End' })
  // The button moves the focus into the menu.
  await a.act(await look(), 'click', { selector: ref('On the web') })
  await assert.rejects(a.act(await look(), 'key', { key: 'Enter' }), theirs)
  await assert.rejects(a.act(await look(), 'text', { text: 'x' }), theirs)
  await look()
  assert.match(seen.tree!, /Untouched/)
  assert.match(seen.tree!, /Alex/)
  const refused = /only a person can use it/
  const closed = seen.tabs!.flatMap((tab, i) => (tab.host === 'Not a web page' ? [i] : []))
  assert.equal(closed.length, 2)
  for (const index of closed)
    for (const op of ['tab', 'close'])
      await assert.rejects(a.act(await a.inspect(), op, { index }), refused)

  // A person can switch to one, and it stays theirs after they hand back.
  const ws = socket(join(dir, 'viewer.sock'))
  t.after(() => ws.terminate())
  let latest: Status | undefined
  ws.on('message', (raw: Buffer, binary: boolean) => {
    if (binary) return void ws.send('{"op":"ack"}')
    const message = JSON.parse(raw.toString())
    if (message.mode) latest = message
  })
  const status = (mode: string, after?: string) =>
    until(async () => (latest?.mode === mode && latest.epoch !== after ? latest : undefined), mode, 5000)
  for (const index of closed) {
    ws.send(JSON.stringify({ op: 'take', epoch: (await status('agent')).epoch }))
    const { epoch } = await status('human')
    ws.send(JSON.stringify({ op: 'tab', index, epoch }))
    // The switch itself starts a new epoch.
    ws.send(JSON.stringify({ op: 'release', epoch: (await status('human', epoch)).epoch }))
    await status('agent')
    const { tree, tabs } = await a.inspect()
    assert.match(tree!, refused)
    assert.doesNotMatch(tree!, /vault|version/i)
    assert.ok(tabs![index].active)
    await assert.rejects(a.act(await a.inspect(), 'screenshot'), refused)
    for (const [op, args] of Object.entries({
      click: { selector: 'button' },
      key: { key: 'Enter' },
      text: { text: 'x' },
      scroll: { dy: 10 },
      goto: { url },
      back: {},
    }))
      await assert.rejects(a.act(await a.inspect(), op, args), refused, op)
    // The agent can still go back to its own tab.
    const web = tabs!.findIndex((tab) => tab.host === '127.0.0.1')
    await a.act(await a.inspect(), 'tab', { index: web })
    assert.match((await a.inspect()).tree!, /On the web/)
  }
})
