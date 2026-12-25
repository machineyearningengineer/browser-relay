import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { once } from 'node:events'
import { WebSocket } from 'ws'
import { socket } from './client.js'
import { executable } from './relay.js'

// A service whose driver dies must exit so its supervisor restarts it. It used
// to hang with dead sockets until its parent closed stdin.
test('the core exits when its driver dies, with stdin still open', async (t) => {
  const dir = mkdtempSync('/tmp/br-core-')
  const driver = join(dir, 'driver.mjs')
  writeFileSync(
    driver,
    `#!/usr/bin/env node
console.log(JSON.stringify({ protocol: 1, engine: 'fake', operations: ['inspect'] }))
setTimeout(() => process.exit(0), 300)
`,
  )
  chmodSync(driver, 0o755)
  const core = spawn(executable('browser-relay-core'), [dir, driver, '', ''], {
    stdio: ['pipe', 'ignore', 'pipe'],
  })
  let stderr = ''
  core.stderr.on('data', (d) => (stderr += d))
  const exited = once(core, 'exit')
  t.after(async () => {
    core.kill('SIGKILL')
    await exited
    rmSync(dir, { recursive: true, force: true })
  })
  const timer = setTimeout(() => core.kill('SIGKILL'), 5000)
  const [code, signal] = await exited
  clearTimeout(timer)
  assert.equal(signal, null, 'hung until killed')
  assert.notEqual(code, 0)
  assert.match(stderr, /Browser driver exited/)
})

// A core with a fake driver: `script` runs after the driver says hello.
async function start(t: test.TestContext, script: string, install = false) {
  // Resolved: macOS links /tmp, and the core compares real paths.
  const dir = realpathSync(mkdtempSync('/tmp/br-core-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const driver = join(dir, 'driver.mjs')
  writeFileSync(
    driver,
    `#!/usr/bin/env node
import { existsSync, writeSync } from 'node:fs'
const flood = (bytes) => {
  for (let sent = 0; sent < bytes.length; )
    try { sent += writeSync(1, bytes, sent) } catch (e) { if (e.code !== 'EAGAIN') throw e }
}
writeSync(1, JSON.stringify({ protocol: 1, engine: 'fake', operations: ['inspect'], keys: [] }) + '\\n')
${script}
`,
  )
  chmodSync(driver, 0o755)
  let binary = executable('browser-relay-core')
  if (install) {
    for (const version of ['1', '2']) mkdirSync(join(dir, 'versions', version, 'bin'), { recursive: true })
    copyFileSync(binary, join(dir, 'versions/1/bin/core'))
    binary = join(dir, 'versions/1/bin/core')
    symlinkSync('versions/1', join(dir, 'current'))
  }
  const core = spawn(binary, [dir, driver, '', ''], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, ...(install && { BROWSER_RELAY_SWITCH: '1', BROWSER_RELAY_IDLE_SECONDS: '1' }) },
  })
  t.after(() => core.kill('SIGKILL'))
  const exited = once(core, 'exit')
  await Promise.race([once(core.stdout, 'data'), exited])
  // How it ended, and how long after `from`.
  const ended = async (from: number) => {
    const [code] = await exited
    return { code, ms: Date.now() - from }
  }
  return { dir, core, ended }
}

// One command larger than a pipe holds, so the core is still writing it.
async function fill(t: test.TestContext, dir: string) {
  const ws = socket(join(dir, 'agent.sock'))
  t.after(() => ws.terminate())
  const next = async () => JSON.parse(String((await once(ws, 'message'))[0]))
  await once(ws, 'open')
  ws.send(JSON.stringify({ id: 1, op: 'status' }))
  let status
  do status = await next()
  while (status.id !== 1)
  ws.send(JSON.stringify({ id: 2, op: 'inspect', epoch: status.result.epoch, pad: 'x'.repeat(120000) }))
  ws.send(JSON.stringify({ id: 3, op: 'status' }))
  do status = await next()
  while (status.id !== 3)
  assert.equal(ws.readyState, WebSocket.OPEN)
}

const LATE = {
  lines: `Buffer.from(('x'.repeat(99) + '\\n').repeat(10000))`,
  'one long line': `Buffer.alloc(1000000, 'x')`,
  'bytes that are not text': `Buffer.alloc(1000000, Buffer.from([255, 10]))`,
}
for (const [what, bytes] of Object.entries(LATE))
  test(`stopping does not wait on a driver with output left: ${what}`, async (t) => {
    const { core, ended } = await start(t, `process.stdin.resume().on('end', () => flood(${bytes}))`)
    const from = Date.now()
    core.stdin!.end()
    const { code, ms } = await ended(from)
    assert.equal(code, 0)
    assert.ok(ms < 2000, `took ${ms} ms`)
  })

test('an idle switch still asks for a restart when the driver has output left', async (t) => {
  const { dir, ended } = await start(t, `process.stdin.resume().on('end', () => flood(${LATE.lines}))`, true)
  unlinkSync(join(dir, 'current'))
  symlinkSync('versions/2', join(dir, 'current'))
  const { code, ms } = await ended(Date.now())
  assert.equal(code, 75)
  assert.ok(ms < 5000, `took ${ms} ms`)
})

test('stopping reads a driver that must finish writing before it reads', { timeout: 25000 }, async (t) => {
  const { dir, core, ended } = await start(
    t,
    `const wait = setInterval(() => {
  if (!existsSync(process.argv[2] + '/go')) return
  clearInterval(wait)
  flood(${LATE.lines})
  process.stdin.resume()
}, 20)`,
  )
  await fill(t, dir)
  const from = Date.now()
  core.stdin!.end()
  await new Promise((r) => setTimeout(r, 200))
  writeFileSync(join(dir, 'go'), '')
  const { code, ms } = await ended(from)
  assert.equal(code, 0)
  assert.ok(ms < 2000, `took ${ms} ms`)
})

test('stopping gives up on a driver that never reads', { timeout: 25000 }, async (t) => {
  const { dir, core, ended } = await start(t, 'setInterval(() => {}, 1000)')
  await fill(t, dir)
  const from = Date.now()
  core.stdin!.end()
  const { code, ms } = await ended(from)
  assert.notEqual(code, 0)
  // One limit covers the unread command and the driver's exit (src/main.rs).
  assert.ok(ms > 17000 && ms < 20000, `took ${ms} ms`)
})
