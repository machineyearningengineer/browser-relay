import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { once } from 'node:events'

const local = (name: string) => fileURLToPath(new URL(name, import.meta.url))
export function executable(name: string) {
  const path = ['../bin/', '../target/release/', '../target/debug/']
    .map((prefix) => local(prefix + name))
    .find(existsSync)
  if (!path)
    throw Error('Build Browser Relay with cargo build --release --locked first')
  return path
}

export async function serve(
  dir: string,
  {
    native = false,
    engine = process.env.BROWSER_RELAY_ENGINE || 'auto',
    uploads = '',
    executablePath = '',
    driver = process.env.BROWSER_RELAY_DRIVER || local('driver.js'),
  } = {},
) {
  if (
    !['shell', 'full', 'auto'].includes(engine) ||
    (engine !== 'auto' &&
      (native || executablePath || driver !== local('driver.js')))
  )
    throw Error(
      'Engine selection requires the bundled Playwright driver without overrides',
    )
  const binary = executable('browser-relay-core')
  const child = spawn(binary, [dir, driver, uploads, executablePath], {
    env: {
      ...process.env,
      BROWSER_RELAY_ENGINE: engine,
      BROWSER_RELAY_NATIVE: native ? '1' : '0',
    },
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
