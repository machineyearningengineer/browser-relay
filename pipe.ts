// Only the Chromium child inherits these two pipes. No debugging port or public evaluate API.
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { once, type EventEmitter } from 'node:events'
import type { Readable, Writable } from 'node:stream'
import { basename, dirname, join } from 'node:path'
import { answerProxy } from './fetch.js'
import { launchOptions, proxyLogin, readProxy } from './proxy.js'
import { connect, pipeTransport } from './transport.js'

// Tests and disposable profiles: never touch the OS keychain or keyring,
// which would prompt on a desktop and fail on a fresh VM.
function mockKeychain() {
  if (process.env.BROWSER_RELAY_MOCK_KEYCHAIN !== '1') return []
  return process.platform === 'darwin'
    ? ['--use-mock-keychain']
    : ['--password-store=basic']
}

// Chrome does not pause a sandboxed frame that has a process of its own, so its first
// requests could go before Relay holds them. Under the policy it shares the process of
// the page around it, which is held already. Chrome uses the last such list it is given,
// so a script that starts it with one of its own loses that.
const together = () =>
  process.env.BROWSER_RELAY_GUARD === '1' ? ['--disable-features=IsolateSandboxedIframes'] : []

// What a page asks Chrome to load ahead of a visit is fetched by the browser itself, where
// no request can be held. Chrome's own setting for it is off in every profile Relay starts,
// so that a policy switched on later finds it off too. The rest of the file stays as Chrome
// wrote it, as it checks some of what is in there.
function visitsOnly(profile: string) {
  const file = join(profile, 'Default', 'Preferences')
  let text = '{}'
  try {
    // Chrome skips a byte order mark, which JSON.parse refuses.
    text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trimEnd()
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  let all: { net?: { network_prediction_options?: number } } | undefined
  try {
    const read = JSON.parse(text)
    if (read && typeof read === 'object' && !Array.isArray(read)) all = read
  } catch {}
  // Chrome would start afresh in place of one it cannot read, and load ahead. It does read
  // some that JSON.parse refuses, such as one with comments: those are set aside as well.
  const damaged = !all
  if (!all) {
    text = '{}'
    all = {}
  }
  if (all.net?.network_prediction_options === 2) return
  const net = JSON.stringify({ ...all.net, network_prediction_options: 2 })
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  // Of two with one name, the last counts.
  const more = Object.keys(all).length ? ',' : ''
  writeFileSync(file + '.relay', `${text.slice(0, -1)}${more}"net":${net}}`, { mode: 0o600 })
  if (damaged) {
    const aside = `${file}.damaged-${Date.now()}`
    renameSync(file, aside)
    process.stderr.write(`Chrome's settings were damaged, so it starts with new ones. The old file is kept as ${basename(aside)} beside them\n`)
  }
  renameSync(file + '.relay', file)
}

// Launches Chromium as a child over inherited pipes (transport.ts) and owns
// its lifetime: an unexpected exit or loss of the pipe ends Relay.
export async function launch(
  executable: string,
  profile: string,
  headed: boolean,
  // For tests: a password store of their own.
  store?: Parameters<typeof proxyLogin>[2],
  // Directories to load as extensions, with commas between (passkeys.ts, hold.ts).
  extension?: string,
) {
  // Only an Identity's own profile sits in a session directory (layout.ts).
  const dir = basename(profile) === 'profile' ? dirname(profile) : undefined
  const proxy = dir ? readProxy(dir) : undefined
  if (dir && proxy?.login) answerProxy(proxyLogin(dir, proxy, store))
  const { args, env } = launchOptions(proxy)
  visitsOnly(profile)
  const child = spawn(
    executable,
    [
      '--remote-debugging-pipe',
      ...(headed ? [] : ['--headless']),
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-sync',
      '--disable-blink-features=AutomationControlled',
      // A page kept for Back would hold a login that has since been deleted.
      '--disable-back-forward-cache',
      ...mockKeychain(),
      ...together(),
      ...(extension ? ['--load-extension=' + extension] : []),
      ...args,
      '--user-data-dir=' + profile,
      'about:blank',
    ],
    {
      stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
      ...(env && { env: { ...process.env, ...env } }),
    },
  )
  const exited = once(child, 'exit')
  const cdp = connect(
    pipeTransport(child.stdio[3] as Writable, child.stdio[4] as Readable),
    lost,
  )
  const { session, events } = cdp
  function lost() {
    if (!cdp.closing) process.exit(1)
  }
  function stop() {
    cdp.drop()
    lost()
  }
  exited.then(stop, stop)
  const root = session()
  await root('Browser.setDownloadBehavior', { behavior: 'deny' })
  const attach = async (targetId: string) =>
    (await root('Target.attachToTarget', { targetId, flatten: true })).sessionId
  return {
    alone: true,
    root,
    session,
    events,
    gone: cdp.gone,
    unblock: cdp.gone,
    attach,
    ready() {
      cdp.timeout(8000)
    },
    async newCDPSession(page: { targetId: string }) {
      const other = await attach(page.targetId)
      let receive: (data: { sessionId: number; data: string }) => void
      const frame = (
        data: { sessionId: number; data: string },
        source: string,
      ) => {
        if (source === other) receive(data)
      }
      return {
        send: session(other),
        on(_: string, callback: typeof receive) {
          receive = callback
          events.on('Page.screencastFrame', frame)
        },
        async detach() {
          events.off('Page.screencastFrame', frame)
          await root('Target.detachFromTarget', { sessionId: other })
        },
      }
    },
    /** Says whether it ended by itself, so what it held is on disk. */
    async close(): Promise<boolean | void> {
      const request = root('Browser.close')
      cdp.close()
      // Whoever starts next needs the profile, so one that hangs is killed
      // rather than left behind. The core waits a little longer than this.
      const timers = [
        setTimeout(() => child.kill(), 3000),
        setTimeout(() => child.kill('SIGKILL'), 15000),
      ]
      try {
        await request.catch(() => {})
        const [code] = await exited
        // A process the browser left behind can hold its ends of the pipes
        // open, which would keep this one from exiting.
        child.stdio[3]!.destroy()
        child.stdio[4]!.destroy()
        // Chromium exits 0 on a kill it can catch, with less written.
        return code === 0 && !child.killed
      } finally {
        for (const timer of timers) clearTimeout(timer)
      }
    },
  }
}

// Subscribe before navigating so even a cached document cannot outrun its reply.
export async function navigate(
  events: EventEmitter,
  send: ReturnType<Awaited<ReturnType<typeof launch>>['session']>,
  sessionId: string,
  url: string,
) {
  if (!['https:', 'http:'].includes(new URL(url).protocol))
    throw Error('Invalid URL')
  const loaded = new Set<string>()
  let expected: string | undefined,
    finish: (() => void) | undefined,
    timer: NodeJS.Timeout | undefined
  function ready(event: { name: string; loaderId: string }, source: string) {
    if (source !== sessionId || event.name !== 'DOMContentLoaded') return
    if (event.loaderId === expected) finish?.()
    else if (!expected && loaded.size < 128) loaded.add(event.loaderId)
  }
  events.on('Page.lifecycleEvent', ready)
  try {
    const result = await send('Page.navigate', { url })
    if (result.errorText || result.isDownload) throw Error('Navigation failed')
    expected = result.loaderId
    if (expected && !loaded.has(expected))
      await new Promise<void>((resolve, reject) => {
        finish = resolve
        timer = setTimeout(() => reject(Error('Navigation timed out')), 8000)
      })
  } finally {
    clearTimeout(timer)
    events.off('Page.lifecycleEvent', ready)
  }
}
