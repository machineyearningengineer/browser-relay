#!/usr/bin/env node
import {
  realpathSync,
  statSync,
  readFileSync,
  writeFileSync,
  renameSync,
} from 'node:fs'
import { join, relative, isAbsolute, basename } from 'node:path'
import { createInterface } from 'node:readline'
import { chromium, type Page } from 'playwright'
import { discoverApproval } from './auth/approval.js'
import { media } from './media.js'

function requireThat(ok: unknown, message: string): asserts ok {
  if (!ok) throw Error(message)
}
function webURL(url: string) {
  requireThat(
    ['http:', 'https:'].includes(new URL(url).protocol),
    'Use HTTP or HTTPS',
  )
  return url
}
const emit = (msg: object) => process.stdout.write(JSON.stringify(msg) + '\n')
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
const native = process.env.BROWSER_RELAY_NATIVE === '1'
if (native && (autoURL || executablePath))
  throw Error('Native sessions require installed Chrome and explicit handback')
// Choose under the service lock. An automatic restart keeps the last successful build.
const headed = process.env.BROWSER_RELAY_HEADED === '1'
const marker = join(dir, 'engine')
let engine = process.env.BROWSER_RELAY_ENGINE || 'auto'
if (native) engine = 'chrome'
else if (executablePath) engine = 'custom'
else {
  let previous
  try {
    previous = readFileSync(marker, 'utf8').trim()
    requireThat(['shell', 'full'].includes(previous), 'Invalid saved engine')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  if (engine === 'auto')
    engine = headed
      ? 'full'
      : (previous ??
        (root || /^jobs(?:-|$)/.test(basename(dir)) ? 'full' : 'shell'))
  requireThat(
    ['full', 'shell'].includes(engine) && !(engine === 'shell' && headed),
    'Headed windows require full Chromium',
  )
  // On macOS shell and full Chromium cannot reliably read each other's cookies.
  if (process.platform === 'darwin' && previous && previous !== engine)
    throw Error(
      'Keep the same engine on macOS. Choose a new session name to change engines.',
    )
}
const context = await chromium.launchPersistentContext(
  join(dir, native ? 'native-profile' : 'profile'),
  {
    channel: native ? 'chrome' : engine === 'full' ? 'chromium' : undefined,
    headless: !native && !headed,
    executablePath: executablePath || undefined,
    viewport: { width, height },
    acceptDownloads: false,
    chromiumSandbox: true,
  },
)
if (engine === 'shell' || engine === 'full') {
  writeFileSync(marker + '.tmp', engine + '\n', { mode: 0o600 })
  renameSync(marker + '.tmp', marker)
}
context.setDefaultTimeout(4000)
let page: Page | undefined = context.pages()[0] || (await context.newPage())
const stream = media<Page>(context, tabs, emit)
function select(p: Page | undefined) {
  page = p
  emit({ changed: true })
}
function follow(p: Page) {
  p.on('close', () => {
    if (page === p) select(context.pages().at(-1))
  })
}
for (const p of context.pages()) follow(p)
context.on('page', (p) => {
  follow(p)
  select(p)
})
const closedExternally = () => process.exit(0)
context.once('close', closedExternally)
function tabs() {
  return context.pages().map((p) => ({
    host: new URL(p.url()).hostname || 'New tab',
    active: p === page,
  }))
}
async function operate(
  a: import('./protocol.js').DriverAction,
  human: boolean,
) {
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
  const p = page!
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
  if (human && a.op === 'device_approval') return discoverApproval(p)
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
  requireThat('selector' in a, 'Unknown operation')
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
  engine,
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
// Let Chromium finish flushing the profile before the service releases its lock.
context.off('close', closedExternally)
await context.close()
