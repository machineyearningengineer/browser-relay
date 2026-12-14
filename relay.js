import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { once } from 'node:events'

const local = (name) => fileURLToPath(new URL(name, import.meta.url))
export async function serve(
  dir,
  {
    uploads = '',
    executablePath = '',
    driver = process.env.BROWSER_RELAY_DRIVER || local('driver.js'),
  } = {},
) {
  const binary = [
    local('bin/browser-relay-core'),
    local('target/release/browser-relay-core'),
    local('target/debug/browser-relay-core'),
  ].find(existsSync)
  if (!binary)
    throw Error('Build Browser Relay with cargo build --release --locked first')
  const child = spawn(binary, [dir, driver, uploads, executablePath], {
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  const done = once(child, 'exit')
  await Promise.race([
    once(child.stdout, 'data'),
    done.then(() => {
      throw Error('Browser service failed to start')
    }),
  ])
  return async () => {
    child.stdin.end()
    await done
  }
}
