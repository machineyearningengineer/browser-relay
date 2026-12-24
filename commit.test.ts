import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import { chrome } from './probes.js'

// latch decides in milliseconds, where a person takes seconds: the host's next
// answer can be there before the driver has looked at the page again.
test('an answer that comes right behind wait is not lost', { skip: !chrome, timeout: 60000 }, async (t) => {
  const home = mkdtempSync('/tmp/br-commit-')
  const site = createServer((_, res) =>
    res
      .writeHead(200, { 'Content-Type': 'text/html' })
      .end('<title>Page</title><button onclick="document.title=\'Clicked\'">Go</button>'),
  ).listen(0, '127.0.0.1')
  await once(site, 'listening')
  const { port } = site.address() as import('node:net').AddressInfo
  const driver = spawn(process.execPath, ['cdp.js', home, '', chrome!], {
    env: { ...process.env, HOME: home },
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  t.after(async () => {
    driver.stdin.end()
    if (driver.exitCode === null) await once(driver, 'close')
    site.close()
    rmSync(home, { recursive: true, force: true })
  })
  const lines = createInterface({ input: driver.stdout })[Symbol.asyncIterator]()
  const say = (...all: object[]) => driver.stdin.write(all.map((o) => JSON.stringify(o) + '\n').join(''))
  // `then` is what follows `wait` at once.
  async function act(action: object, then?: object) {
    say({ action, human: false, judged: true, operation: 'op' })
    let asked = 0
    for (;;) {
      const { value, done } = await lines.next()
      assert.ok(!done, 'driver ended')
      const v = JSON.parse(value)
      if (v.read) say({ read: v.read.map(() => true) })
      else if (v.dispatch && then && asked++ === 0) say({ dispatch: 'op', wait: true }, { dispatch: 'op', ...then })
      else if (v.dispatch) say({ dispatch: 'op', ok: true })
      else if (v.result || v.error) return v
    }
  }
  const url = `http://127.0.0.1:${port}/`
  assert.ok((await act({ op: 'goto', url })).result)
  const { tree } = (await act({ op: 'inspect' })).result
  const selector = /(@e\d+) button/.exec(tree)?.[1]
  assert.ok(selector, tree)
  const no = await act({ op: 'click', selector }, { ok: false, why: 'latch says no' })
  assert.equal(no.refused, 'latch says no')
  const again = /(@e\d+) button/.exec((await act({ op: 'inspect' })).result.tree)?.[1]
  assert.ok((await act({ op: 'click', selector: again }, { again: true })).result)
  assert.match((await act({ op: 'inspect' })).result.tree, /Clicked/)
})
