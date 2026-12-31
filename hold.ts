// What a page can send that Fetch does not see, where the action policy is enforced:
// WebRTC and WebTransport. Chrome lets only an extension stop these, by its rules for
// requests. So a session that starts with the policy on loads this one, which has two:
// - WebTransport is a kind of request there, and is blocked, from workers too.
// - WebRTC is not. But a page whose response has a Connection-Allowlist header gets no
//   peer connections, whatever addresses the header allows. So one that allows all is
//   added. Frames and tabs that a page writes itself take it over from the page.
// The rules hold in every tab while an agent drives, and are off while a person does.
// A page keeps what it was loaded with, either way.
import { mkdirSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { launch } from './pipe.js'

type Browser = Pick<Awaited<ReturnType<typeof launch>>, 'attach' | 'session' | 'events'>

// The key fixes the extension's ID. Its private half was never kept.
const KEY =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAslmfBbbYSr7tFDr9bbiKw7wR9dIwK17T77GYYFyI5Zlu5FInRNnEYV5rBHk9Bqhht/f+cwWuKKNgA3aP92lu6zpNhVkpIloFoxW32tNd9ALwDJM2+Wp5ii5HtfCUWKZ4+k51sbaKLkxkWSh5Pfq5ExOdBU3FlbXEOLsEw6dII5IyL/y5oAlB8y1QUtqln2ZznLPvsoWSAs01Xp0hb9qPPFwK0adnkxGab0i4cBjW30Kc6Xbq8eZ8SZG4X2xbqcqfvTzFlSlL3JZfARO+kdAmp+ddVvhrx4doN1IHFQd0hiC2hZtpQ5EOuyKtJOV7MGn6J7Gy1y/8KNbiACJH7X8B0wIDAQAB'
const WORKER = 'chrome-extension://ldgbmjdkmnccpgbiaedcglcbkbnlkidj/background.js'
const HEADER = 'connection-allowlist'
// Without the option it stops redirects as well.
const ALL = '("*://*:*/*");redirects=allow'
// Chrome calls a page in an <object> or <embed> an `object`.
const PAGES = ['main_frame', 'sub_frame', 'object']

const FILES = {
  'manifest.json': JSON.stringify({
    manifest_version: 3,
    name: 'Browser Relay hold',
    description: 'Stops WebRTC and WebTransport while an agent drives.',
    version: '1',
    minimum_chrome_version: '128',
    permissions: ['declarativeNetRequest'],
    // Without these, a rule cannot change a header.
    host_permissions: ['<all_urls>'],
    background: { service_worker: 'background.js' },
    declarative_net_request: {
      rule_resources: [{ id: 'hold', enabled: true, path: 'rules.json' }],
    },
    key: KEY,
  }),
  'background.js': `const HOLD = (on) => chrome.declarativeNetRequest.updateEnabledRulesets(
  { [on ? 'enableRulesetIds' : 'disableRulesetIds']: ['hold'] })
`,
  'rules.json': JSON.stringify([
    { id: 1, action: { type: 'block' }, condition: { resourceTypes: ['webtransport'] } },
    // The first of several lists counts, so a site keeps a stricter one of its own.
    {
      id: 2,
      action: {
        type: 'modifyHeaders',
        responseHeaders: [{ header: HEADER, operation: 'append', value: ALL }],
      },
      condition: { resourceTypes: PAGES },
    },
    // But not one that names WebRTC, as nearly any value there asks for it. Its other
    // limits go too: Relay still sees each request the page makes.
    {
      id: 3,
      priority: 2,
      action: {
        type: 'modifyHeaders',
        responseHeaders: [{ header: HEADER, operation: 'set', value: ALL }],
      },
      condition: {
        resourceTypes: PAGES,
        responseHeaders: [{ header: HEADER, values: ['*webrtc*'] }],
      },
    },
  ]),
}

/** Whether this is the headless shell, which has no extensions. */
export const headlessShell = (binary: string) => /headless[-_]shell/.test(basename(binary))

/** Writes the extension for one session's browser and says where it is. */
export function extension(dir: string) {
  const path = join(dir, 'hold-extension')
  mkdirSync(path, { recursive: true, mode: 0o700 })
  for (const [name, text] of Object.entries(FILES))
    writeFileSync(join(path, name), text, { mode: 0o600 })
  return path
}

/**
 * Switches the rules of a browser launched with the extension. Listens from now on, for
 * a worker that the browser has yet to report; `ready` settles once they are in force.
 */
export function hold({ attach, session, events }: Browser) {
  let worker: string | undefined
  let want = true
  // What the rules are, once known. They stay so without the worker.
  let now: boolean | undefined
  let up!: () => void
  const ready = new Promise<void>((resolve) => (up = resolve))
  const run = async (expression: string) => {
    const { result, exceptionDetails } = await session(worker!)('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })
    if (exceptionDetails) throw Error('The extension failed')
    return result.value
  }
  async function apply() {
    const on = want
    if (on === now) return
    // Not known while it changes.
    now = undefined
    await run(`HOLD(${on})`)
    now = on
  }
  events.on('Target.targetCreated', ({ targetInfo: t }) => {
    if (t.type === 'service_worker' && t.url === WORKER) void hook(t.targetId)
  })
  events.on('Target.detachedFromTarget', ({ sessionId }) => {
    if (sessionId === worker) worker = undefined
  })
  async function hook(targetId: string) {
    try {
      const mine = (worker = await attach(targetId))
      // The browser reports a worker before its script has run.
      for (let tries = 200; !(await run("typeof HOLD === 'function'")); tries--) {
        if (!tries) throw Error('No script')
        await new Promise((resolve) => setTimeout(resolve, 25))
        if (worker !== mine) return
      }
      await apply()
      up()
    } catch {
      process.stderr.write('policy: the browser did not take the extension that stops WebRTC\n')
    }
  }
  return {
    ready,
    /** Fails if they cannot be put in force. Left in force, they only stop too much. */
    async set(on: boolean) {
      want = on
      if (worker) await apply()
      else if (on && now === false) throw Error('WebRTC cannot be stopped')
    },
  }
}
