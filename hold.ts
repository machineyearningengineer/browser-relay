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

type Browser = Pick<Awaited<ReturnType<typeof launch>>, 'root' | 'attach' | 'session' | 'events'>

// The key fixes the extension's ID. Its private half was never kept.
const KEY =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAslmfBbbYSr7tFDr9bbiKw7wR9dIwK17T77GYYFyI5Zlu5FInRNnEYV5rBHk9Bqhht/f+cwWuKKNgA3aP92lu6zpNhVkpIloFoxW32tNd9ALwDJM2+Wp5ii5HtfCUWKZ4+k51sbaKLkxkWSh5Pfq5ExOdBU3FlbXEOLsEw6dII5IyL/y5oAlB8y1QUtqln2ZznLPvsoWSAs01Xp0hb9qPPFwK0adnkxGab0i4cBjW30Kc6Xbq8eZ8SZG4X2xbqcqfvTzFlSlL3JZfARO+kdAmp+ddVvhrx4doN1IHFQd0hiC2hZtpQ5EOuyKtJOV7MGn6J7Gy1y/8KNbiACJH7X8B0wIDAQAB'
export const PAGE = 'chrome-extension://ldgbmjdkmnccpgbiaedcglcbkbnlkidj/page.html'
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
    declarative_net_request: {
      rule_resources: [{ id: 'hold', enabled: true, path: 'rules.json' }],
    },
    key: KEY,
  }),
  // The rules are switched from here. A worker would come and go as Chrome likes.
  'page.html': '<!doctype html><title>Browser Relay hold</title>',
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

const pause = (ms: number) => new Promise<void>((go) => void setTimeout(go, ms).unref())
const within = <T>(ms: number, work: Promise<T>) =>
  Promise.race([work, pause(ms).then(() => Promise.reject(Error('Too slow')))])

/**
 * Switches the rules of a browser launched with the extension, from a hidden page of
 * it. They are on as the browser starts, and stay as they are if that page goes.
 * `ready` says whether it answered in time and they are as they should be.
 */
export function hold({ root, attach, session, events }: Browser, patience = 10000) {
  let page: string | undefined
  let drop = () => {}
  let want = true
  // What the rules are, once known.
  let now: boolean | undefined
  // Whether the page ever answered, so that the rules can have been switched.
  let known = false
  events.on('Target.detachedFromTarget', ({ sessionId }) => {
    if (sessionId === page) page = undefined
  })
  // Its process ended. It stays attached, but never answers.
  events.on('Inspector.targetCrashed', (_, source) => {
    if (source === page) drop()
  })
  async function run(on: string, expression: string) {
    const { result, exceptionDetails } = await within(
      3000,
      session(on)('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }),
    )
    if (exceptionDetails) throw Error('The extension failed')
    return result.value
  }
  async function reach() {
    if (page) return page
    const { targetId } = await within(3000, root('Target.createTarget', { url: PAGE, hidden: true }))
    const close = () => {
      page = undefined
      root('Target.closeTarget', { targetId }).catch(() => {})
    }
    try {
      const mine = await within(3000, attach(targetId))
      // It answers before it has loaded, and with an error page if there is no such page.
      for (let tries = 40; ; tries--) {
        if (await run(mine, "typeof globalThis.chrome?.declarativeNetRequest?.updateEnabledRulesets === 'function'").catch(() => false))
          break
        if (!tries) throw Error('No page')
        await pause(25)
      }
      known = true
      drop = close
      return (page = mine)
    } catch (e) {
      close()
      throw e
    }
  }
  async function change() {
    const end = Date.now() + patience
    for (let wait = 50; now !== want; wait = Math.min(wait * 2, 5000)) {
      try {
        const mine = await reach()
        // Read only now: an agent may have come back while the page was opened.
        const on = want
        // Not known while it changes.
        now = undefined
        await run(mine, `chrome.declarativeNetRequest.updateEnabledRulesets({ ${on ? 'enable' : 'disable'}RulesetIds: ['hold'] })`)
        now = on
      } catch {
        // One that did not answer is not asked again.
        if (page) drop()
        // Off is tried until it works, however late, or a person could make no call.
        if (want && Date.now() > end) return
        await pause(want ? Math.min(wait, 500) : wait)
      }
    }
  }
  // One change at a time, always to what is wanted last.
  let changing: Promise<void> | undefined
  const settle = () => (changing ??= change().finally(() => (changing = undefined)))
  const right = () => now === want
  const ready = Promise.race([settle(), pause(patience)]).then(right)
  return {
    ready,
    /** Whether a page that loads now is kept from calls. Yes while that is not known. */
    on: () => now !== false,
    /**
     * Fails if they were switched off and cannot be put back in force. Off can come
     * later: left in force, they only stop too much.
     */
    async set(on: boolean) {
      want = on
      // What was going on may have ended just before it could see this, hence the loops.
      const off = async () => {
        while (!want && !right()) await settle()
      }
      if (!on) return void (await within(1000, off()).catch(() => {}))
      // Until the page has answered once, they are as the browser started: on.
      if (!known) return void settle()
      const end = Date.now() + patience
      while (want && !right()) {
        await settle()
        if (want && !right() && Date.now() > end) throw Error('WebRTC cannot be stopped')
      }
    },
  }
}
