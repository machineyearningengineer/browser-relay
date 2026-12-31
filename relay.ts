import { spawn } from 'node:child_process'
import { dirname, delimiter } from 'node:path'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { once } from 'node:events'
import { readProxy } from './proxy.js'
import { checkBackend } from './backends/host.js'

const local = (name: string) => fileURLToPath(new URL(name, import.meta.url))
export function executable(name: string) {
  const path = ['../bin/', '../target/release/', '../target/debug/']
    .map((prefix) => local(prefix + name))
    .find(existsSync)
  if (!path)
    throw Error('Build Browser Relay with cargo build --release --locked first')
  return path
}

// Whether a service manager started this process and will start it again. A
// systemd unit's shells inherit INVOCATION_ID, so its SYSTEMD_EXEC_PID, which
// systemd sets from version 248, must name this process.
export function supervised(
  env: NodeJS.ProcessEnv,
  pid: number,
  ppid: number,
  platform: NodeJS.Platform,
) {
  if (env.SYSTEMD_EXEC_PID !== undefined)
    return env.SYSTEMD_EXEC_PID === String(pid)
  return !!env.INVOCATION_ID || (platform === 'darwin' && ppid === 1)
}

export async function serve(
  dir: string,
  {
    native = false,
    engine = process.env.BROWSER_RELAY_ENGINE || 'auto',
    uploads = '',
    executablePath = process.env.BROWSER_RELAY_CHROMIUM || '',
    driver = process.env.BROWSER_RELAY_DRIVER || 'auto',
    // Given the way to stop a browser elsewhere as soon as one may be starting.
    // One on this machine ends with the service.
    onStart = (_: () => Promise<void>) => {},
    // Called before this process ends because the browser service did.
    onEnd = () => {},
  } = {},
) {
  if (driver === 'auto' || driver === 'cdp') driver = local('cdp.js')
  if (
    !['auto', 'shell', 'full'].includes(engine) ||
    (engine !== 'auto' &&
      (native || executablePath || driver !== local('cdp.js')))
  )
    throw Error('Invalid engine or driver combination')
  if (driver !== local('cdp.js') && readProxy(dir))
    throw Error(
      'This session has a proxy, which only the default driver uses. Turn it off with browser-relay proxy off, or use the default driver',
    )
  // Said here, as the driver's own errors are not a person's to read.
  const backend = checkBackend(dir, native || process.env.BROWSER_RELAY_HEADED === '1')
  if (backend && driver !== local('cdp.js'))
    throw Error('Only the default driver uses the browser chosen for this session')
  const binary = executable('browser-relay-core')
  const child = spawn(binary, [dir, driver, uploads, executablePath], {
    env: {
      ...process.env,
      // The driver starts with `#!/usr/bin/env node`: find this Node, bundled or not.
      PATH: [dirname(process.execPath), process.env.PATH]
        .filter(Boolean)
        .join(delimiter),
      BROWSER_RELAY_ENGINE: engine,
      BROWSER_RELAY_NATIVE: native ? '1' : '0',
      // The sites whose logins may sync (src/sync.rs).
      BROWSER_RELAY_RECIPES:
        process.env.BROWSER_RELAY_RECIPES || local('../recipes'),
      // Reads public pages without the browser (reader.ts).
      BROWSER_RELAY_READER: local('reader.js'),
      // systemd or launchd starts it again, so it may stop for a newer install.
      ...(supervised(
        process.env,
        process.pid,
        process.ppid,
        process.platform,
      ) && { BROWSER_RELAY_SWITCH: '1' }),
    },
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  const done = once(child, 'exit')
  let ready = false
  let stopping = false
  const exited = done.then(([code]) => {
    // Whoever stopped it goes on, not whoever waits for it to start.
    if (stopping && !ready) return new Promise<never>(() => {})
    if (!ready) throw Error('Browser service failed to start')
    if (stopping) return
    // 75: a new build is installed and the service was idle; its supervisor starts it.
    if (code !== 75) console.error('Browser service stopped')
    onEnd()
    process.exit(code === 75 ? 75 : 1)
  })
  const stop = async () => {
    stopping = true
    child.stdin.end()
    await done
  }
  if (backend) onStart(stop)
  await Promise.race([once(child.stdout, 'data'), exited])
  ready = true
  return stop
}
