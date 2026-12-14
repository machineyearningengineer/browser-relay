#!/usr/bin/env node
import {
  existsSync,
  realpathSync,
  statSync,
  readFileSync,
  writeFileSync,
  renameSync,
} from 'node:fs'
import { join, relative, isAbsolute, basename } from 'node:path'
import { createInterface } from 'node:readline'

import { fileURLToPath } from 'node:url'
import type { DriverAction } from './protocol.js'
import { launch, navigate } from './pipe.js'
import { approvalURL } from './auth/approval.js'
import { media } from './media.js'

function requireThat(ok: unknown, message: string): asserts ok {
  if (!ok) throw Error(message)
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
const full =
  process.env.BROWSER_RELAY_FULL ||
  [
    fileURLToPath(new URL('../bin/chrome', import.meta.url)),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ].find(existsSync)
const shell =
  process.env.BROWSER_RELAY_SHELL ||
  [
    fileURLToPath(new URL('../bin/chrome-headless-shell', import.meta.url)),
    '/usr/bin/chrome-headless-shell',
    '/usr/bin/chromium-headless-shell',
  ].find(existsSync)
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
        (!shell || root || /^jobs(?:-|$)/.test(basename(dir))
          ? 'full'
          : 'shell'))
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

const binary = native
  ? [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
    ].find(existsSync)
  : executablePath || (engine === 'shell' ? shell : full)
requireThat(
  binary,
  engine === 'shell'
    ? 'Set BROWSER_RELAY_SHELL to the headless shell'
    : 'Install Chrome or Chromium, or set BROWSER_RELAY_FULL',
)
const browser = await launch(
  realpathSync(binary),
  join(dir, native ? 'native-profile' : 'profile'),
  native || headed,
)
if (engine === 'shell' || engine === 'full') {
  writeFileSync(marker + '.tmp', engine + '\n', { mode: 0o600 })
  renameSync(marker + '.tmp', marker)
}

const { events } = browser
const pages = new Map<string, string>()
let ref = 0
const refs = new Map<string, number>()
const list = () =>
  [...pages].map(([key, url]) => ({
    host: URL.parse(url)?.hostname || 'New tab',
    active: key === page.targetId,
  }))
function tab(targetId: string) {
  return { targetId, isClosed: () => !pages.has(targetId) }
}
const stream = media<ReturnType<typeof tab>>(browser, list, emit)
let page!: ReturnType<typeof tab>, id: string

type Send = ReturnType<typeof browser.session>
let active: Send
async function activate(targetId: string, notify = true) {
  const previous = id
  const next = await browser.attach(targetId)
  const nextSend = browser.session(next)
  await nextSend('Page.enable')
  await Promise.all([
    nextSend('Page.setLifecycleEventsEnabled', { enabled: true }),
    nextSend('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    }),
    nextSend('Page.bringToFront'),
  ])
  page = tab(targetId)
  active = nextSend
  id = next
  refs.clear()

  if (previous) {
    if (notify) emit({ changed: true })
    await browser
      .root('Target.detachFromTarget', { sessionId: previous })
      .catch(() => {})
  }
}
events.on('Target.targetInfoChanged', ({ targetInfo: t }) => {
  if (pages.has(t.targetId)) pages.set(t.targetId, t.url)
})
events.on('Target.targetCreated', ({ targetInfo: t }) => {
  if (t.type !== 'page') return
  pages.set(t.targetId, t.url)
  if (page) emit({ changed: true })
})
events.on('Target.targetDestroyed', ({ targetId }) => {
  if (!pages.delete(targetId) || !page) return
  if (targetId === page.targetId) {
    const last = [...pages.keys()].at(-1)
    if (last) void activate(last)
    else void browser.close().finally(() => process.exit())
  } else emit({ changed: true })
})
await browser.root('Target.setDiscoverTargets', {
  discover: true,
  filter: [{ type: 'page' }],
})
const initial = [...pages.keys()][0]
requireThat(initial, 'No browser page')
await activate(initial)
events.on('Page.frameNavigated', ({ frame }, source) => {
  if (source !== id || frame.parentId) return
  refs.clear()
  pages.set(page.targetId, frame.url)
})
async function documentCheck(
  send: Send,
  op: 'device_approval' | 'check_resume',
  final = false,
) {
  const current = page.targetId
  const tree = (await send('Page.getFrameTree')).frameTree
  const before = tree.frame
  const { root } = await send('DOM.getDocument', { depth: 0 })
  const approval = op === 'device_approval'
  const selector = approval
    ? 'head > link[rel="browser-relay-approval"]'
    : 'form,input,textarea,select,button,[contenteditable],[role=textbox],iframe,object,embed,canvas,script,meta[http-equiv],link[rel=browser-relay-approval]'
  const { nodeIds } = await send('DOM.querySelectorAll', {
    nodeId: root.nodeId,
    selector,
  })
  let href
  if (approval && nodeIds.length === 1) {
    const { attributes } = await send('DOM.getAttributes', {
      nodeId: nodeIds[0],
    })
    for (let i = 0; i < attributes.length; i += 2)
      if (attributes[i] === 'href') href = attributes[i + 1]
  }
  const after = (await send('Page.getFrameTree')).frameTree
  const stable =
    current === page.targetId &&
    before.loaderId === after.frame.loaderId &&
    before.url === after.frame.url &&
    before.urlFragment === after.frame.urlFragment
  const url = before.url + (before.urlFragment ?? '')
  if (approval)
    return (
      (stable &&
        approvalURL(url, href, process.env.BROWSER_RELAY_TEST_ORIGIN)) || {
        unavailable: true,
      }
    )
  return {
    canResume:
      stable &&
      pages.size === 1 &&
      !tree.childFrames?.length &&
      !after.childFrames?.length &&
      autoURL === url &&
      !nodeIds.length,
    final,
  }
}
async function inspect(send: Send) {
  refs.clear()
  const { nodes } = await send('Accessibility.getFullAXTree')
  let tree = ''
  for (const n of nodes) {
    if (n.ignored) continue
    const role = String(n.role?.value ?? ''),
      name = String(n.name?.value ?? ''),
      value = String(n.value?.value ?? '')
    const flags =
      n.properties
        ?.filter(
          (p) =>
            [
              'required',
              'disabled',
              'checked',
              'expanded',
              'selected',
            ].includes(p.name) && p.value.value !== false,
        )
        .map((p) => p.name + '=' + p.value.value) ?? []
    if (
      ['InlineTextBox', 'none', 'LineBreak'].includes(role) ||
      (!name && !value && ['generic', 'group', 'paragraph'].includes(role))
    )
      continue
    let key = ''
    if (n.backendDOMNodeId && role !== 'StaticText' && role !== 'RootWebArea') {
      key = '@e' + ++ref
      refs.set(key, n.backendDOMNodeId)
    }
    tree +=
      [
        key,
        role,
        name && JSON.stringify(name),
        value && JSON.stringify(value),
        ...flags,
      ]
        .filter(Boolean)
        .join(' ') + '\n'
    if (tree.length >= 30000) break
  }
  return { tree: tree.slice(0, 30000), tabs: list() }
}
async function target(send: Send, selector: string) {
  if (selector.startsWith('@')) {
    const backendNodeId = refs.get(selector)
    if (!backendNodeId) throw Error('Inspect again')
    return backendNodeId
  }
  const { root } = await send('DOM.getDocument', { depth: 0 })
  const { nodeIds } = await send('DOM.querySelectorAll', {
    nodeId: root.nodeId,
    selector,
  })
  if (nodeIds.length !== 1) throw Error('Need one match')
  return (await send('DOM.describeNode', { nodeId: nodeIds[0] })).node
    .backendNodeId
}
async function point(send: Send, x: number, y: number) {
  if (!(x >= 0 && x < width && y >= 0 && y < height)) throw Error('Bounds')
  for (const type of ['mousePressed', 'mouseReleased'] as const)
    await send('Input.dispatchMouseEvent', {
      type,
      x,
      y,
      button: 'left',
      clickCount: 1,
    })
}
async function operate(a: DriverAction, human: boolean) {
  if (a.op === 'tab') {
    const key = [...pages.keys()][a.index]
    requireThat(key, 'Unknown tab')
    if (key !== page.targetId) await activate(key, false)
    return
  }
  // Pin every step to the same CDP session even if a tab closes mid-action.
  const send = active
  if (human && a.op === 'device_approval') return documentCheck(send, a.op)
  if (human && a.op === 'check_resume' && autoURL)
    return documentCheck(send, a.op, a.final === true)
  if (
    human &&
    !['point', 'key', 'text', 'scroll', 'goto', 'back'].includes(a.op)
  )
    throw Error('Viewer operation')
  if (a.op === 'inspect') return inspect(send)
  if (a.op === 'screenshot')
    return {
      image: (
        await send('Page.captureScreenshot', { format: 'jpeg', quality: 72 })
      ).data,
    }
  if (a.op === 'goto') return navigate(events, send, id, a.url)
  if (a.op === 'back') {
    const { currentIndex, entries } = await send('Page.getNavigationHistory')
    if (currentIndex > 0)
      await send('Page.navigateToHistoryEntry', {
        entryId: entries[currentIndex - 1].id,
      })
    return
  }
  if (a.op === 'key') {
    const codes: Record<string, number> = {
      Enter: 13,
      Tab: 9,
      Escape: 27,
      Backspace: 8,
      Delete: 46,
      ArrowUp: 38,
      ArrowDown: 40,
      ArrowRight: 39,
      ArrowLeft: 37,
      Home: 36,
      End: 35,
    }
    if (!Object.hasOwn(codes, a.key)) throw Error('Unknown key')
    for (const type of ['keyDown', 'keyUp'] as const)
      await send('Input.dispatchKeyEvent', {
        type,
        key: a.key,
        code: a.key,
        windowsVirtualKeyCode: codes[a.key],
        text: a.key === 'Enter' && type === 'keyDown' ? '\r' : undefined,
      })
    return
  }
  if (a.op === 'text') {
    await send('Input.insertText', { text: a.text })
    return
  }
  if (a.op === 'point') return point(send, a.x, a.y)
  if (a.op === 'scroll') {
    await send('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: 640,
      y: 400,
      deltaX: a.dx ?? 0,
      deltaY: a.dy,
    })
    return
  }
  if (!('selector' in a)) throw Error('Unsupported')
  const backendNodeId = await target(send, a.selector)
  if (a.op === 'upload') {
    requireThat(root && !isAbsolute(a.file), 'Invalid upload')
    const path = realpathSync(join(root, a.file))
    const rel = relative(root, path)
    requireThat(
      !rel.startsWith('..') && !isAbsolute(rel) && statSync(path).isFile(),
      'Invalid upload',
    )
    await send('DOM.setFileInputFiles', { backendNodeId, files: [path] })
    return
  }
  await send('DOM.scrollIntoViewIfNeeded', { backendNodeId })
  if (a.op === 'fill' || a.op === 'select') {
    const { node } = await send('DOM.describeNode', { backendNodeId })
    if (
      !(a.op === 'select'
        ? node.nodeName === 'SELECT'
        : ['INPUT', 'TEXTAREA'].includes(node.nodeName))
    )
      throw Error('Expected a text field')
    // Keep validation, focus, selection and input on the same element. No caller-provided code.
    const { object } = await send('DOM.resolveNode', { backendNodeId })
    if (!object.objectId) throw Error('Detached')
    const objectId = object.objectId
    try {
      const { result } = await send('Runtime.callFunctionOn', {
        objectId,
        arguments: [{ value: a.text }],
        functionDeclaration:
          a.op === 'select'
            ? `function(label){
       const matches=Array.from(this.options).filter(o=>o.label===label)
       if(!this.isConnected||this.disabled||matches.length!==1||matches[0].disabled)return false
       this.selectedIndex=matches[0].index
       this.dispatchEvent(new Event('input',{bubbles:true}))
       this.dispatchEvent(new Event('change',{bubbles:true}))
       return this.selectedIndex===matches[0].index
     }`
            : `function(value){
       if(!this.isConnected||this.disabled||this.readOnly||!['text','textarea','email','tel','search','url','password','number'].includes(this.type)||!this.getClientRects().length)return false
       this.focus()
       if(document.activeElement!==this)return false
       const proto=this.tagName==='INPUT'?HTMLInputElement.prototype:HTMLTextAreaElement.prototype
       Object.getOwnPropertyDescriptor(proto,'value').set.call(this,value)
       this.dispatchEvent(new Event('input',{bubbles:true}))
       this.dispatchEvent(new Event('change',{bubbles:true}))
       return this.value===value
     }`,
      })
      if (result.value !== true) throw Error('Fill failed')
    } finally {
      await send('Runtime.releaseObject', { objectId }).catch(() => {})
    }
    return
  }
  const {
    model: { content: q },
  } = await send('DOM.getBoxModel', { backendNodeId })
  const x = Math.floor((q[0] + q[4]) / 2),
    y = Math.floor((q[1] + q[5]) / 2)
  const hit = await send('DOM.getNodeForLocation', { x, y })
  if (hit.backendNodeId !== backendNodeId) {
    // A label or icon inside a button is a valid hit. An overlapping sibling isn't.
    await send('DOM.getDocument', { depth: 0 })
    const {
      nodeIds: [parent, child],
    } = await send('DOM.pushNodesByBackendIdsToFrontend', {
      backendNodeIds: [backendNodeId, hit.backendNodeId],
    })
    if (
      !parent ||
      !child ||
      !(
        await send('DOM.querySelectorAll', { nodeId: parent, selector: '*' })
      ).nodeIds.includes(child)
    )
      throw Error('Obscured target')
  }
  await point(send, x, y)
}
emit({
  protocol: 1,
  engine,
  operations: [
    'tab',
    'select',
    'device_approval',
    ...(autoURL ? ['check_resume'] : []),
    ...(root ? ['upload'] : []),
    'inspect',
    'screenshot',
    'click',
    'fill',
    'goto',
    'back',
    'point',
    'scroll',
    'text',
    'key',
  ],
})
for await (const line of createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line)
  if (msg.stream !== undefined) {
    void stream(msg.stream ? page : null, msg.epoch)
    continue
  }
  try {
    const result = await operate(msg.action, msg.human)
    emit({ result: result ?? {} })
  } catch {
    emit({ error: true })
  } finally {
    if (!['inspect', 'screenshot'].includes(msg.action.op)) refs.clear()
  }
}
await browser.close()
