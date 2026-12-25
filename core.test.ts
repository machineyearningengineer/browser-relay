import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { once } from 'node:events'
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
