// Local test fixtures only. No script or debugging handle crosses Relay's API.
import { mkdtempSync, rmSync, realpathSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { launch } from './pipe.js'
export const chrome = realpathSync(
  fileURLToPath(new URL('../bin/chrome', import.meta.url)),
)
type Browser = Awaited<ReturnType<typeof launch>>
type Send = ReturnType<Browser['session']>

export async function launchViewer() {
  const dir = mkdtempSync('/tmp/br-probe-')
  const b = await launch(chrome, dir, false)
  const attach = async (targetId: string) => {
    const id = await b.attach(targetId)
    const send = b.session(id)
    await send('Page.enable')
    return new Probe(send, targetId, b)
  }
  return {
    // A window each: a tab behind another is hidden, and gets no picture.
    async newPage({ tab = false } = {}) {
      return attach(
        (
          await b.root('Target.createTarget', {
            url: 'about:blank',
            newWindow: !tab,
          })
        ).targetId,
      )
    },
    async popup(opener: Probe) {
      const id = await until(
        async () =>
          (await b.root('Target.getTargets')).targetInfos.find(
            (t) => t.openerId === opener.targetId && t.type === 'page',
          )?.targetId,
        'popup',
        6000,
      )
      return attach(id)
    },
    async close() {
      try {
        await b.close()
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  }
}
export async function until<T>(
  check: () => Promise<T>,
  label: string,
  timeout: number,
) {
  const limit = Date.now() + timeout
  do {
    const result = await check()
    if (result) return result
    await delay(20)
  } while (Date.now() < limit)
  throw Error('Missing ' + label)
}
class Probe {
  send: Send
  targetId: string
  browser: Browser
  timeout = 6000
  constructor(send: Send, targetId: string, browser: Browser) {
    this.send = send
    this.targetId = targetId
    this.browser = browser
  }
  setDefaultTimeout(ms: number) {
    this.timeout = ms
  }
  setViewport(size: { width: number; height: number }) {
    return this.send('Emulation.setDeviceMetricsOverride', {
      ...size,
      mobile: false,
      deviceScaleFactor: 1,
    })
  }
  close() {
    return this.browser.root('Target.closeTarget', { targetId: this.targetId })
  }
  async goto(url: string) {
    await this.send('Page.navigate', { url })
    await until(
      async () =>
        this.evaluate(
          (u) =>
            (u.startsWith('file:')
              ? location.hostname === '127.0.0.1' &&
                Boolean(document.querySelector('canvas'))
              : location.href === u) && document.readyState === 'complete',
          url,
        ).catch(() => false),
      'load',
      this.timeout,
    )
  }
  async evaluate<T extends unknown[], R>(
    fn: (...args: T) => R,
    ...args: T
  ): Promise<Awaited<R>> {
    const { result, exceptionDetails } = await this.send('Runtime.evaluate', {
      expression: '(' + fn.toString() + ')(...' + JSON.stringify(args) + ')',
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    })
    if (exceptionDetails)
      throw Error(
        'Fixture evaluation failed: ' +
          (exceptionDetails.exception?.description ?? exceptionDetails.text),
      )
    return result.value
  }
  evaluateOnNewDocument<A extends unknown[]>(fn: (...a: A) => void, ...args: A) {
    return this.send('Page.addScriptToEvaluateOnNewDocument', {
      source: '(' + fn.toString() + ')(...' + JSON.stringify(args) + ')',
    })
  }
  async waitForSelector(
    selector: string,
    { hidden = false }: { hidden?: boolean; visible?: boolean } = {},
  ) {
    await until(
      () =>
        this.evaluate(
          (s, h) => Boolean(document.querySelector(s)?.checkVisibility()) !== h,
          selector,
          hidden,
        ),
      selector,
      this.timeout,
    )
  }
  async click(selector: string) {
    await this.waitForSelector(selector)
    // As a person would: scroll it into view first, such as a button low in a dialog.
    await this.evaluate(
      (s) => document.querySelector(s)!.scrollIntoView({ block: 'nearest' }),
      selector,
    )
    const box = await rect(this, selector)
    await this.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
  }
  mouse = {
    click: async (x: number, y: number) => {
      await this.send('Page.bringToFront')
      for (const type of ['mousePressed', 'mouseReleased'] as const)
        await this.send('Input.dispatchMouseEvent', {
          type,
          x,
          y,
          button: 'left',
          clickCount: 1,
        })
    },
  }
  keyboard = {
    // `repeats` holds the key down; modifiers use the CDP bits (Ctrl 2, Meta 4).
    press: async (key: string, { repeats = 0, modifiers = 0 } = {}) => {
      const code = key.length === 1 ? 'Key' + key.toUpperCase() : key,
        events = [
          { type: 'rawKeyDown', autoRepeat: false },
          ...Array(repeats).fill({ type: 'rawKeyDown', autoRepeat: true }),
          { type: 'keyUp', autoRepeat: false },
        ]
      for (const event of events)
        await this.send('Input.dispatchKeyEvent', {
          ...event,
          key,
          code,
          modifiers,
        })
    },
    type: async (text: string) => {
      for (const key of text)
        for (const type of ['keyDown', 'keyUp'] as const)
          await this.send('Input.dispatchKeyEvent', {
            type,
            key,
            text: type === 'keyDown' ? key : undefined,
          })
    },
  }
  async screenshot({
    path,
    type,
    quality,
  }: {
    path?: string
    type?: 'jpeg'
    quality?: number
  }) {
    const bytes = Buffer.from(
      (
        await this.send('Page.captureScreenshot', {
          format: type || 'png',
          quality,
        })
      ).data,
      'base64',
    )
    if (path) writeFileSync(path, bytes)
    return bytes
  }
}
export const visible = (page: Probe, text: string) =>
  until(
    () =>
      page.evaluate((s) => Boolean(document.body?.innerText.includes(s)), text),
    text,
    page.timeout,
  ).catch(async (error) => {
    const shown = await page
      .evaluate(() => document.body?.innerText.slice(0, 300))
      .catch(() => undefined)
    throw Error(`${error.message}; the page shows ${JSON.stringify(shown)}`)
  })
export const rect = (page: Probe, selector: string) =>
  page.evaluate((s) => {
    const { x, y, width, height } = document
      .querySelector(s)!
      .getBoundingClientRect()
    return { x, y, width, height }
  }, selector)
// Advance only the viewer timers. Keep the browser, socket and media clocks real.
export async function viewerClock(page: Probe) {
  await page.evaluateOnNewDocument(() => {
    let now = 0,
      id = 0
    const timers = new Map<number, { at: number; fn: () => void }>()
    Object.assign(window, {
      setTimeout(fn: () => void, ms: number) {
        timers.set(++id, { at: now + ms, fn })
        return id
      },
      clearTimeout(key: number) {
        timers.delete(key)
      },
      advance(ms: number) {
        const end = now + ms
        for (;;) {
          const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0]
          if (!next || next[1].at > end) break
          timers.delete(next[0])
          now = next[1].at
          next[1].fn()
        }
        now = end
      },
    })
  })
  return (ms: number) =>
    page.evaluate(
      (ms) =>
        (window as Window & { advance?: (ms: number) => void }).advance!(ms),
      ms,
    )
}
