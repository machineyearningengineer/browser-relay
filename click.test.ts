import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { chrome } from './probes.js'
import { serve } from './relay.js'
import { connect } from './sdk.js'

// Long forms put Submit below the fold. Chrome's own hit test misread scrolled
// pages, so every such click failed before input and looked like a dead submit.
// Scroll both ways: down to Far, back up to Up, then down to a covered button.
const page =
  '<button onclick="document.title=\'up\'">Up</button>' +
  '<div style="height:3000px">Top</div>' +
  '<button onclick="document.title=\'far\'">Far</button>' +
  '<div style="height:1500px"></div>' +
  '<div style="position:relative"><button onclick="document.title=\'covered\'">Hidden</button><div style="position:absolute;inset:0;background:white"></div></div>' +
  '<div style="height:1500px"></div>'

test('clicks after scrolling land; a covered button is refused', { timeout: 30000 }, async (t) => {
  const home = mkdtempSync('/tmp/br-click-'),
    dir = join(home, '.browser-relay', 'click')
  mkdirSync(dir, { recursive: true })
  const old = process.env.HOME
  const site = createServer((_, res) =>
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(page),
  ).listen(0, '127.0.0.1')
  await once(site, 'listening')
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
    const selector = s.tree!.match(new RegExp(`(@e\\d+) button "${name}"`))![1]
    return a.act(s, 'click', { selector })
  }
  const title = async () => (await a.inspect()).tree!.match(/RootWebArea "([^"]*)"/)![1]
  await click('Far')
  assert.equal(await title(), 'far')
  await click('Up')
  assert.equal(await title(), 'up')
  await assert.rejects(click('Hidden'), /Refused before acting: Covered/)
  assert.equal(await title(), 'up')
})
