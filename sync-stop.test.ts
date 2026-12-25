// The core takes a changed login for written to disk only if the browser ended
// well (src/main.rs), however fast the stop is.
import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { socket } from './client.js'
import { chrome } from './probes.js'
import { syncBench, until } from './testing-sync.js'

const moving = `<canvas id=c width=1200 height=800></canvas><script>
const x = c.getContext('2d')
;(function draw() {
  for (let i = 0; i < 400; i++) {
    x.fillStyle = 'hsl(' + Math.random() * 360 + ' 90% 50%)'
    x.fillRect(Math.random() * 1200, Math.random() * 800, 40, 40)
  }
  requestAnimationFrame(draw)
})()</script>`

test('a stop keeps a changed login only if the browser ended well', { timeout: 90000 }, async (t) => {
  const b = await syncBench(t)
  const marked = () => /"unwritten": true/.test(readFileSync(join(b.dir, 'sync.json'), 'utf8'))
  // What `restart` starts as the browser.
  const browser = (script: string) => writeFileSync(join(b.home, 'chrome'), `#!/bin/bash\n${script}\n`)
  const arrives = async (who: string) => {
    await b.signIn(who)
    await b.status('sync')
    await b.page('location.reload()')
    await until(who + ' there', async () => {
      await b.press('Sync this login').catch(() => false)
      await b.sendInstead().catch(() => false)
      return (await b.host()).includes(who)
    })
    assert.ok(marked(), 'the change was not marked')
  }
  const stop = async () => {
    const from = Date.now()
    await b.stopHost()
    const ms = Date.now() - from
    assert.ok(ms < 5000, `stopping took ${ms} ms`)
  }
  await b.pair()
  await until('the host’s word', async () => (await b.status()).contacted)

  await t.test('with a viewer watching a page that moves', async (t) => {
    const site = createServer((_, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end(moving)).listen(0, '127.0.0.1')
    t.after(() => {
      site.close()
      site.closeAllConnections()
    })
    await once(site, 'listening')
    await arrives('ann')
    await b.agent.act(await b.agent.inspect(), 'goto', { url: 'http://127.0.0.1:' + (site.address() as AddressInfo).port })
    let frames = 0
    const ws = socket(join(b.dir, 'viewer.sock'))
    t.after(() => ws.terminate())
    ws.on('error', () => {})
    ws.on('message', (_, binary) => {
      if (!binary) return
      frames++
      ws.send(JSON.stringify({ op: 'ack' }))
    })
    await until('its frames', () => frames > 10)
    await stop()
    assert.ok(!marked(), 'the login is still taken for unwritten')
  })

  await t.test('with a process the browser left behind', async () => {
    // As in close.test.ts.
    browser(`exec 3< <(exec tee <&3)\nexec '${chrome}' "$@"`)
    await b.restart()
    assert.match(await b.host(), /ann/)
    await arrives('bob')
    await stop()
    assert.ok(!marked(), 'the login is still taken for unwritten')
  })

  await t.test('not with a browser that had to be killed', async () => {
    // It never hears that it should close.
    browser(`exec 3< <(exec grep -z --line-buffered -v Browser.close <&3)\nexec '${chrome}' "$@"`)
    await b.restart()
    assert.match(await b.host(), /bob/)
    await arrives('dee')
    await stop()
    b.wasKilled()
    assert.ok(marked(), 'the login was taken for written')
  })

  await t.test('not with a browser that failed as it closed', async () => {
    browser(`'${chrome}' "$@"\nexit 1`)
    await b.restart()
    assert.match(await b.host(), /dee/)
    await arrives('cid')
    await stop()
    assert.ok(marked(), 'the login was taken for written')
  })
})
