// Run beside the browser or through a forwarded agent socket. Synthetic session only.
import { client } from './client.js'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { once } from 'node:events'
import { serve } from './relay.js'

async function host() {
  const dir = mkdtempSync('/tmp/br-bench-')
  const site = createServer((req, res) =>
    res
      .writeHead(200, { 'Content-Type': 'text/html' })
      .end(
        `<input id="field"><button onclick="document.querySelector('h1').textContent='Done '+field.value">Test</button><h1>Ready</h1>`,
      ),
  ).listen(0, '127.0.0.1')
  let stop
  try {
    await once(site, 'listening')
    if (process.argv[2] === '--local') {
      const start = performance.now()
      stop = await serve(dir)
      console.log(JSON.stringify({ startupMs: performance.now() - start }))
      await measure(
        dir + '/agent.sock',
        String((site.address() as import('node:net').AddressInfo).port),
      )
      return
    }
    stop = await serve(dir)
    console.log(
      'node bench-workflow.js',
      dir + '/agent.sock',
      (site.address() as import('node:net').AddressInfo).port,
    )
    console.log('Press Enter to stop')
    await once(process.stdin, 'data')
    process.stdin.pause()
  } finally {
    site.close()
    await stop?.()
    rmSync(dir, { recursive: true, force: true })
  }
}

async function measure(socket, port) {
  assert.match(port, /^[0-9]{1,5}$/)
  const c = await client(socket)
  try {
    const { epoch, mode, last } = await c.call({ op: 'status' })
    assert.equal(mode, 'agent')
    if (last !== null) throw Error('Use a fresh disposable session')
    let state
    const call = async (op, args = {}) =>
      (state = await c.call({ op, epoch, ticket: state?.last?.next, ...args }))
    const initial = await call('inspect')
    assert.equal(initial.tabs!.length, 1)
    assert.equal(initial.tabs![0].host, 'New tab')
    await call('goto', { url: 'http://127.0.0.1:' + Number(port) + '/' })
    const times: number[] = []
    for (let i = -3; i < 30; i++) {
      const start = performance.now()
      await call('inspect')
      await call('fill', { selector: '#field', text: 'example' + i })
      await call('inspect')
      await call('click', { selector: 'button' })
      const data = await call('inspect')
      assert.ok(data.tree!.includes('Done example' + i))
      if (i >= 0) times.push(performance.now() - start)
    }
    times.sort((a, b) => a - b)
    console.log(
      JSON.stringify({
        samples: times.length,
        median: (times[14] + times[15]) / 2,
        p95: times[28],
      }),
    )
  } finally {
    c.close()
  }
}
if (process.argv.length === 2 || process.argv[2] === '--local') await host()
else await measure(process.argv[2], process.argv[3])
