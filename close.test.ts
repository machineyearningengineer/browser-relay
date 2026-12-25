import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { serve } from './relay.js'
import { connect } from './sdk.js'
import { grantTestAgent } from './testing.js'

const chrome = fileURLToPath(new URL('../bin/chrome', import.meta.url))

// #76: with several tabs open, the driver took them closing for a failure and
// left before the browser did. The next start then met a profile in use.
test('stopping waits for a browser with several tabs, so the same profile starts again at once', { timeout: 50000 }, async (t) => {
  const home = mkdtempSync('/tmp/br-close-')
  const base = join(home, '.browser-relay')
  const dir = join(base, 'work')
  const gone = join(home, 'gone')
  const slow = join(home, 'chrome.mjs')
  mkdirSync(dir, { recursive: true })
  // The browser itself, made to close as #76 saw it on a Mac: its tabs go one
  // by one while it is asked to close, and it takes a second more to exit.
  writeFileSync(
    slow,
    `#!${process.execPath}
import { spawn } from 'node:child_process'
import { createReadStream, createWriteStream, writeFileSync } from 'node:fs'
const child = spawn(${JSON.stringify(chrome)}, process.argv.slice(2), {
  stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
})
const out = createWriteStream(null, { fd: 4 })
out.on('error', () => {})
child.stdio[3].on('error', () => {})
let ids = 1e9
const send = (method, params) => child.stdio[3].write(JSON.stringify({ id: ++ids, method, params }) + '\\0')
const each = (stream, use) => {
  let held = ''
  stream.setEncoding('utf8').on('data', (chunk) => {
    const parts = (held + chunk).split('\\0')
    held = parts.pop()
    parts.forEach(use)
  })
}
let asked
each(child.stdio[4], (line) => {
  const message = JSON.parse(line)
  if (!(message.id > 1e9)) return out.write(line + '\\0')
  if (!message.result?.targetInfos) return
  for (const t of message.result.targetInfos)
    if (t.type === 'page') send('Target.closeTarget', { targetId: t.targetId })
  setTimeout(() => child.stdio[3].write(asked + '\\0'), 500)
})
each(createReadStream(null, { fd: 3 }), (line) => {
  if (JSON.parse(line).method !== 'Browser.close') return child.stdio[3].write(line + '\\0')
  asked = line
  send('Target.getTargets')
})
child.on('exit', () =>
  setTimeout(() => {
    writeFileSync(${JSON.stringify(gone)}, '')
    process.exit()
  }, 1000),
)
`,
    { mode: 0o755 },
  )
  const site = createServer((_, res) =>
    res.writeHead(200, {
      'Content-Type': 'text/html',
      'Set-Cookie': 'kept=yes; Max-Age=1800; Path=/',
    }).end('<a href="/other" target=_blank>Other</a>'),
  ).listen(0, '127.0.0.1')
  await once(site, 'listening')
  const url = 'http://127.0.0.1:' + (site.address() as import('node:net').AddressInfo).port
  const old = process.env.HOME
  grantTestAgent(base)
  process.env.HOME = home
  let stop: (() => Promise<unknown>) | undefined
  t.after(async () => {
    await stop?.()
    if (old === undefined) delete process.env.HOME
    else process.env.HOME = old
    site.close()
    site.closeAllConnections()
    rmSync(home, { recursive: true, force: true })
  })
  for (let round = 0; round < 3; round++) {
    rmSync(gone, { force: true })
    stop = await serve(dir, { executablePath: slow })
    const a = await connect('work')
    await a.act(await a.inspect(), 'goto', { url })
    for (let tabs = 1; tabs < 3; tabs++) {
      const page = await a.inspect()
      if (page.tabs!.length > tabs) continue
      const selector = page.tree!.match(/(@e\d+) link "Other"/)![1]
      // The new tab changes the page, which can overtake the click's answer.
      await a.act(page, 'click', { selector }).catch(() => {})
      for (let i = 0; ((await a.inspect().catch(() => null))?.tabs?.length ?? 0) <= tabs; i++) {
        assert.ok(i < 100, 'the link opened no tab')
        await new Promise((r) => setTimeout(r, 50))
      }
    }
    a.close()
    const stopping = stop
    stop = undefined
    await stopping()
    assert.ok(existsSync(gone), 'Relay stopped before its browser had exited')
  }
})

// The profile must be free when Relay has stopped, even from a browser that
// ignores being asked to leave.
test('stopping ends a browser that hangs', { timeout: 40000 }, async (t) => {
  const home = mkdtempSync('/tmp/br-hang-')
  const pid = join(home, 'pid')
  const stuck = join(home, 'chrome')
  writeFileSync(stuck, `#!/bin/bash\ntrap '' TERM\necho $$ > '${pid}'\n'${chrome}' "$@"\nexec 3<&- 4>&-\nwhile :; do sleep 1; done\n`, { mode: 0o755 })
  const alive = () => {
    try {
      return process.kill(Number(readFileSync(pid, 'utf8')), 0)
    } catch {
      return false
    }
  }
  t.after(() => {
    if (alive()) process.kill(Number(readFileSync(pid, 'utf8')), 'SIGKILL')
    rmSync(home, { recursive: true, force: true })
  })
  const dir = join(home, 'work')
  mkdirSync(dir)
  const stop = await serve(dir, { executablePath: stuck })
  assert.ok(alive())
  await stop()
  assert.ok(!alive(), 'the browser outlived Relay')
})

test('stopping does not wait for a process the browser left behind', { timeout: 40000 }, async (t) => {
  const home = mkdtempSync('/tmp/br-left-')
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const wrapper = join(home, 'chrome')
  // `tee` passes the commands on. It keeps the driver's own pipes open, and
  // ends only once the driver has closed them.
  writeFileSync(wrapper, `#!/bin/bash\nexec 3< <(exec tee <&3)\nexec '${chrome}' "$@"\n`, { mode: 0o755 })
  const dir = join(home, 'work')
  mkdirSync(dir)
  const stop = await serve(dir, { executablePath: wrapper })
  const started = Date.now()
  await stop()
  const took = Date.now() - started
  assert.ok(took < 10000, `stopping took ${took} ms`)
})
