#!/usr/bin/env node
import { realpathSync, statSync } from 'node:fs'
import { join, relative, isAbsolute } from 'node:path'
import { createInterface } from 'node:readline'
import { chromium } from 'playwright'
import { media } from './media.js'

function requireThat(ok, message) {
  if (!ok) throw Error(message)
}
function webURL(url) {
  requireThat(
    ['http:', 'https:'].includes(new URL(url).protocol),
    'Use HTTP or HTTPS',
  )
  return url
}
const emit = (msg) => process.stdout.write(JSON.stringify(msg) + '\n')
const [dir, uploads, executablePath] = process.argv.slice(2)
const root = uploads && realpathSync(uploads)
// Host opt-in for one known public, read-only document. Never infer trust from the page.
const autoURL = process.env.BROWSER_RELAY_AUTO_URL
if (autoURL) {
  const url = new URL(autoURL)
  requireThat(
    (url.protocol === 'https:' ||
      (url.protocol === 'http:' && url.hostname === '127.0.0.1')) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.href === autoURL,
    'Expected an exact public HTTPS URL',
  )
}
const width = 1280,
  height = 800
const context = await chromium.launchPersistentContext(join(dir, 'profile'), {
  headless: process.env.BROWSER_RELAY_HEADED !== '1',
  executablePath: executablePath || undefined,
  viewport: { width, height },
  acceptDownloads: false,
  chromiumSandbox: process.platform === 'linux',
})
context.setDefaultTimeout(4000)
let page = context.pages()[0] || (await context.newPage())
const stream = media(context, tabs, emit)
function select(p) {
  page = p
  emit({ changed: true })
}
function follow(p) {
  p.on('close', () => {
    if (page === p) select(context.pages().at(-1))
  })
}
for (const p of context.pages()) follow(p)
context.on('page', (p) => {
  follow(p)
  select(p)
})
context.on('close', () => process.exit(0))
function tabs() {
  return context.pages().map((p) => ({
    host: new URL(p.url()).hostname || 'New tab',
    active: p === page,
  }))
}
async function operate(a, human) {
  if (a.op === 'tab') {
    const target = context.pages()[a.index]
    requireThat(target, 'Unknown tab')
    await target.bringToFront()
    select(target)
    return
  }
  if (!page || page.isClosed()) {
    requireThat(a.op === 'goto', 'No page. Navigate first.')
    await context.newPage()
  }
  const p = page
  if (human && a.op === 'check_resume' && autoURL) {
    const eligible = () =>
      context.pages().length === 1 &&
      page === p &&
      p.url() === autoURL &&
      p.frames().length === 1
    const canResume =
      eligible() &&
      (await p
        .locator(
          'form,input,textarea,select,button,[contenteditable],[role=textbox],iframe,object,embed,canvas,script,meta[http-equiv],link[rel=browser-relay-approval]',
        )
        .count()) === 0 &&
      eligible()
    return { canResume, final: a.final === true }
  }
  if (human && a.op === 'device_approval') {
    const origin = new URL(p.url())
    const links = p.locator('head > link[rel="browser-relay-approval"]')
    if ((await links.count()) !== 1) return { unavailable: true }
    const href = await links.getAttribute('href')
    const target = new URL(href, origin)
    const secure =
      origin.protocol === 'https:' ||
      (origin.protocol === 'http:' &&
        origin.hostname === 'localhost' &&
        process.env.BROWSER_RELAY_TEST_ORIGIN === origin.origin)
    if (
      !secure ||
      !href ||
      target.origin !== origin.origin ||
      target.username ||
      target.password ||
      target.href.length > 4096 ||
      p.url() !== origin.href
    )
      return { unavailable: true }
    return { approval: target.href, site: origin.origin }
  }
  if (a.op === 'goto') {
    await p.goto(webURL(a.url), { waitUntil: 'commit', timeout: 8000 })
    return
  }
  if (a.op === 'back') {
    await p.goBack({ waitUntil: 'commit' })
    return
  }
  if (a.op === 'key') {
    await p.keyboard.press(a.key)
    return
  }
  if (a.op === 'text') {
    await p.keyboard.insertText(a.text)
    return
  }
  if (a.op === 'scroll') {
    await p.mouse.wheel(a.dx || 0, a.dy)
    return
  }
  if (a.op === 'point') {
    requireThat(
      a.x >= 0 && a.x < width && a.y >= 0 && a.y < height,
      'Out of bounds',
    )
    await p.mouse.click(a.x, a.y)
    return
  }
  requireThat(!human, 'Unsupported viewer command')
  if (a.op === 'inspect')
    return {
      tabs: tabs(),
      tree: (await p.ariaSnapshot({ mode: 'ai' })).slice(0, 30000),
    }
  if (a.op === 'screenshot')
    return {
      image: (await p.screenshot({ type: 'jpeg', quality: 72 })).toString(
        'base64',
      ),
    }
  const el = p.locator(
    a.selector.startsWith('@') ? 'aria-ref=' + a.selector.slice(1) : a.selector,
  )
  if (a.op === 'click') await el.click()
  else if (a.op === 'fill') await el.fill(a.text)
  else if (a.op === 'select') await el.selectOption({ label: a.text })
  else if (a.op === 'upload') {
    requireThat(
      root && !isAbsolute(a.file),
      'Uploads need a configured directory and relative file',
    )
    const path = realpathSync(join(root, a.file))
    const rel = relative(root, path)
    requireThat(
      !rel.startsWith('..') && !isAbsolute(rel) && statSync(path).isFile(),
      'Invalid upload',
    )
    await el.setInputFiles(path)
  } else throw Error('Unknown operation')
}

emit({
  protocol: 1,
  operations: [
    ...(autoURL ? ['check_resume'] : []),
    'device_approval',
    'inspect',
    'screenshot',
    'tab',
    'goto',
    'back',
    'key',
    'text',
    'scroll',
    'point',
    'click',
    'fill',
    'select',
    'upload',
  ],
})
for await (const line of createInterface({ input: process.stdin })) {
  const cmd = JSON.parse(line)
  if (cmd.stream !== undefined) {
    stream(cmd.stream ? page : null, cmd.epoch)
    continue
  }
  try {
    const result = await operate(cmd.action, cmd.human)
    emit({ result: result || {} })
  } catch {
    emit({
      error:
        'Browser action failed or outcome unclear. Inspect the page. Never repeat an uncertain submission.',
    })
  }
}
await context.close()
