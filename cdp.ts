#!/usr/bin/env node
import {
  existsSync,
  lstatSync,
  realpathSync,
  statSync,
  readFileSync,
  writeFileSync,
  renameSync,
} from 'node:fs'
import { join, relative, isAbsolute, basename, dirname } from 'node:path'
import { createInterface } from 'node:readline'
import { randomInt } from 'node:crypto'

import type { DriverAction } from './protocol.js'
import { launch, navigate } from './pipe.js'
import { approvalURL } from './auth/approval.js'
import { media } from './media.js'
import { browsers, profile } from './layout.js'
import { passwordStore } from './passwords.js'
import { guard } from './fetch.js'
import './fetch-handlers.js'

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
const { full, shell } = browsers()
const marker = join(dir, 'engine')
// One profile per Identity; refuses a browser that does not own it.
const profileDir = profile(dir, native)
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
  profileDir,
  native || headed,
)
if (engine === 'shell' || engine === 'full') {
  writeFileSync(marker + '.tmp', engine + '\n', { mode: 0o600 })
  renameSync(marker + '.tmp', marker)
}

const { events } = browser
const pages = new Map<string, string>()
// A tab the agent asked to close: its destruction is expected, not a page change.
let closing: string | undefined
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
// The agent's goto in flight, by URL without its fragment (which never
// reaches the network). Its first GET document request in the active tab's
// main frame is the agent's; anything else, a POST, another tab, a redirect
// or a viewer's goto, is the page's.
let goto: string | undefined
const bare = (url: string) => url.split('#')[0]
function agentGoto(target: string, url: string, method: string) {
  if (goto === undefined || target !== page?.targetId) return false
  if (method !== 'GET' || bare(url) !== goto) return false
  goto = undefined
  return true
}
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
  // Its destruction may have been handled while it was not yet the page.
  if (!pages.has(targetId)) throw Error('Tab closed')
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
  if (targetId === closing) closing = undefined
  else if (targetId === page.targetId) {
    if (pages.size) void fallback(new Set())
    else void browser.close().finally(() => process.exit())
  } else emit({ changed: true })
})
// Missing, under a directory that really is inside the uploads root: wait.
// Never wait outside it, so timing reveals nothing about other files.
function syncing(file: string) {
  try {
    if (lstatSync(file, { throwIfNoEntry: false })) return false
    let dir = dirname(file)
    while (!lstatSync(dir, { throwIfNoEntry: false })) dir = dirname(dir)
    const rel = relative(root, realpathSync(dir))
    return !rel.startsWith('..') && !isAbsolute(rel)
  } catch {
    return false
  }
}
// The active tab closed: attach to the newest remaining tab, trying each once.
async function fallback(tried: Set<string>) {
  const next = [...pages.keys()].findLast((k) => !tried.has(k))
  if (!next) {
    process.stderr.write('No remaining tab could be attached\n')
    process.exit(1)
  }
  tried.add(next)
  await activate(next).catch(() => fallback(tried))
}
// Every target's requests pause for the Fetch handlers (fetch.ts), from
// before any page runs.
await guard(browser, agentGoto, (line) => process.stderr.write(line))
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
// Passwords this driver filled in this session (#33). No agent-visible output
// carries one: page trees mask it, and a screenshot that would show it fails.
const secrets = new Set<string>()
function mask(text: string) {
  for (const secret of secrets) text = text.replaceAll(secret, '[password]')
  return text
}
async function inspect(send: Send, offset = 0) {
  refs.clear()
  const { nodes } = await send('Accessibility.getFullAXTree')
  let tree = ''
  let line = 0
  const names = new Map<string, string>()
  for (const n of nodes) {
    const outer = names.get(n.parentId ?? '')
    if (n.ignored) {
      if (outer) names.set(n.nodeId, outer)
      continue
    }
    const role = String(n.role?.value ?? ''),
      name = mask(String(n.name?.value ?? '')),
      value = mask(String(n.value?.value ?? ''))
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
    ) {
      // Unprinted wrappers pass the name down to the text they hold.
      if (outer) names.set(n.nodeId, outer)
      continue
    }
    // These roles take their name from the text inside them, so it is a repeat.
    // Anywhere else, such as a labelled list, matching text is its own fact.
    if (role === 'StaticText' && outer === name) continue
    if (['link', 'button', 'heading', 'option', 'tab'].includes(role))
      names.set(n.nodeId, name)
    if (line++ < offset) continue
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
  // Say when the tree was cut. A later offset, counted in lines, reads the rest.
  const truncated = tree.length >= 30000
  // Cut between lines: half of @e123 is a different element.
  if (tree.length > 30000)
    tree = tree.slice(0, tree.lastIndexOf('\n', 29999) + 1 || 30000)
  return { tree, tabs: list(), truncated, offset }
}
// Thrown only before any input reaches the page, so the agent may correct and act again.
class Refused extends Error {}
// The core writes `dispatching` only when asked, right before the first input
// reaches the page, and answers no if control or the epoch moved since the
// action was admitted (SEAM, P6). Human actions and reads have no operation.
let operation: string | undefined
let committed = false
// Set when stdin closes: no answer can come, so every ask is a no.
let closed = false
const answers = new Map<string, (ok: boolean) => void>()
async function commit() {
  if (!operation || committed) return
  const asked = operation
  const ok =
    !closed &&
    (await new Promise<boolean>((resolve) => {
      answers.set(asked, resolve)
      emit({ dispatch: asked })
    }))
  answers.delete(asked)
  if (!ok) throw new Refused('Control changed before acting')
  committed = true
}
async function target(send: Send, selector: string) {
  if (selector.startsWith('@')) {
    const backendNodeId = refs.get(selector)
    if (!backendNodeId) throw new Refused('Inspect again')
    return backendNodeId
  }
  const { root } = await send('DOM.getDocument', { depth: 0 })
  const { nodeIds } = await send('DOM.querySelectorAll', {
    nodeId: root.nodeId,
    selector,
  }).catch(() => {
    throw new Refused('Invalid selector')
  })
  if (nodeIds.length !== 1) throw new Refused('Need one match')
  return (await send('DOM.describeNode', { nodeId: nodeIds[0] })).node
    .backendNodeId
}
async function point(send: Send, x: number, y: number) {
  if (!(x >= 0 && x < width && y >= 0 && y < height))
    throw new Refused('Bounds')
  await commit()
  for (const type of ['mousePressed', 'mouseReleased'] as const)
    await send('Input.dispatchMouseEvent', {
      type,
      x,
      y,
      button: 'left',
      clickCount: 1,
    })
}
const HIT = `function () {
  const r = this.getBoundingClientRect()
  const x = r.left + r.width / 2, y = r.top + r.height / 2
  let h = document.elementFromPoint(x, y)
  while (h && h.shadowRoot) {
    const d = h.shadowRoot.elementFromPoint(x, y)
    if (!d || d === h) break
    h = d
  }
  for (let n = h; n; n = n.parentNode || n.host) if (n === this) return true
  return false
}`
async function onNode<T>(
  send: Send,
  backendNodeId: number,
  fn: string,
  args: unknown[] = [],
) {
  const { object } = await send('DOM.resolveNode', { backendNodeId }).catch(
    () => ({ object: {} as { objectId?: string } }),
  )
  if (!object.objectId) throw new Refused('Inspect again')
  try {
    const { result } = await send('Runtime.callFunctionOn', {
      objectId: object.objectId,
      arguments: args.map((value) => ({ value })),
      functionDeclaration: fn,
      returnByValue: true,
    })
    return result.value as T
  } finally {
    await send('Runtime.releaseObject', { objectId: object.objectId }).catch(
      () => {},
    )
  }
}
// Generated and saved passwords (#33). The value is made here, saved through
// browser-relay-core's password store helper on a pipe, typed through CDP and
// never returned: the agent gets only the account, the origin and a count.
const PASSWORD_SETS = [
  'abcdefghijkmnopqrstuvwxyz',
  'ABCDEFGHJKLMNPQRSTUVWXYZ',
  '23456789',
  '-_.!@#%+=',
]
function generate(length: number) {
  const all = PASSWORD_SETS.join('')
  // Rejection sampling keeps every accepted password uniformly random.
  for (;;) {
    let secret = ''
    for (let i = 0; i < length; i++) secret += all[randomInt(all.length)]
    if (PASSWORD_SETS.every((set) => [...secret].some((c) => set.includes(c))))
      return secret
  }
}
const loopback = ['127.0.0.1', 'localhost', '[::1]']
async function password(
  send: Send,
  backendNodeId: number,
  a: { account: string; new?: boolean; length?: number },
) {
  const length = a.length ?? 20
  if (!Number.isSafeInteger(length) || length < 12 || length > 64)
    throw new Refused('Length must be 12 to 64')
  if (
    typeof a.account !== 'string' ||
    !a.account ||
    a.account.length > 200 ||
    /\p{Cc}/u.test(a.account)
  )
    throw new Refused('Name the account, such as the sign-up email')
  // The password belongs to the page's own origin, read from the browser, so a
  // password saved for one site is never typed into another.
  const { frame } = (await send('Page.getFrameTree')).frameTree
  const origin = frame.securityOrigin
  const url = URL.parse(origin)
  if (
    !url ||
    url.origin !== origin ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && loopback.includes(url.hostname))
    )
  )
    throw new Refused('Passwords are only for HTTPS pages')
  const problem = await onNode<string>(
    send,
    backendNodeId,
    `function(){
    // Runs in the field's own realm: window and top are unforgeable, so a
    // field inside any frame, same-origin or not, is refused here.
    if(window!==window.top||this.ownerDocument!==document)return 'Expected a password field in the page itself, not a frame'
    if(this.tagName!=='INPUT'||this.type!=='password')return 'Expected a password field'
    if(!this.isConnected||this.matches(':disabled')||this.readOnly||!this.checkVisibility({visibilityProperty:true}))return 'Field is disabled, read-only or hidden'
    return ''
  }`,
  )
  if (problem) throw new Refused(problem)
  const entry = { origin, account: a.account }
  let secret: string, created: boolean
  // Saved and read back before anything is typed: a store that is missing,
  // locked or unreachable refuses with the page untouched.
  if (a.new) {
    // Checked before dispatch; created after it, so a denied dispatch leaves
    // nothing saved. A store that fails after dispatch is uncertain.
    const found = await passwordStore(dir, { op: 'read', ...entry })
    if (typeof found.secret === 'string')
      throw new Refused(
        'A password is already saved for this account on this site. Fill it with new set to false.',
      )
    if (!found.missing)
      throw new Refused(found.error || 'The password store failed')
    await commit()
    secret = generate(length)
    const saved = await passwordStore(dir, { op: 'create', ...entry, secret })
    if (!saved.stored) throw Error('The password store failed')
    created = true
  } else {
    const found = await passwordStore(dir, { op: 'read', ...entry })
    if (found.missing)
      throw new Refused('No saved password for this account on this site')
    if (typeof found.secret !== 'string')
      throw new Refused(found.error || 'The password store failed')
    secret = found.secret
    created = false
  }
  secrets.add(secret)
  await commit()
  await send('DOM.scrollIntoViewIfNeeded', { backendNodeId })
  // A new password also goes into the form's empty confirm field. Focus leaves
  // the fields afterwards, so no caret differs between two screenshots.
  const filled = await onNode<number>(
    send,
    backendNodeId,
    `function(value,confirm){
    const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set
    // Checked again right before each write: the page's own handlers may
    // hide or disable a field after the one before it is filled.
    const usable=f=>f.isConnected&&f.type==='password'&&!f.matches(':disabled')&&!f.readOnly&&f.checkVisibility({visibilityProperty:true})
    const fields=[this]
    // Only fields with the same form owner: a formless field pairs only with
    // other formless fields, never with another form's.
    if(confirm)for(const f of document.querySelectorAll('input'))
      if(f!==this&&f.form===this.form&&!f.value&&usable(f))fields.push(f)
    const done=[]
    for(const f of fields){
      f.focus()
      // After focus, which may run the page's handlers, and before the write.
      if(!usable(f)||(f!==this&&(f.value||f.form!==this.form))){if(f===this)break;continue}
      set.call(f,value)
      f.dispatchEvent(new Event('input',{bubbles:true}))
      f.dispatchEvent(new Event('change',{bubbles:true}))
      done.push(f)
    }
    document.activeElement?.blur()
    // Counted only if every written field still holds it and is still usable.
    return done.length&&done.every(f=>f.value===value&&usable(f))?done.length:0
  }`,
    [secret, a.new === true],
  )
  if (!filled) throw Error('Fill failed')
  return { password: { ...entry, created, filled } }
}
// A screenshot is refused while a password this driver filled is anywhere in
// the page, masked or not: in a field, its text or an attribute. Chromium can
// paint a field's value without it reaching the accessibility tree, so this
// reads the page itself, in an isolated world, so page script sees nothing and
// cannot change the answer. It covers open shadow roots and same-origin
// frames; other frames are checked once the page tree reads frames (#69).
async function exposed(send: Send) {
  if (!secrets.size) return false
  const { frameTree } = await send('Page.getFrameTree')
  const { executionContextId } = await send('Page.createIsolatedWorld', {
    frameId: frameTree.frame.id,
    worldName: 'browser-relay-passwords',
  })
  const { result } = await send('Runtime.evaluate', {
    contextId: executionContextId,
    returnByValue: true,
    expression: `(()=>{const out=[];const walk=root=>{out.push((root.documentElement||root).textContent||'');for(const e of root.querySelectorAll('*')){if(typeof e.value==='string')out.push(e.value);for(const a of e.attributes)out.push(a.value);if(e.shadowRoot)walk(e.shadowRoot);let d=null;try{d=e.contentDocument}catch{}if(d)walk(d)}};walk(document);return out})()`,
  })
  const values: unknown = result?.value
  // An answer that is not a list of strings refuses.
  if (!Array.isArray(values)) return true
  return values.some(
    (v) => typeof v !== 'string' || [...secrets].some((s) => v.includes(s)),
  )
}
// Rich-text editors (contenteditable) ignore value setters; they take typed text.
const editable = (send: Send, backendNodeId: number) =>
  onNode<boolean>(
    send,
    backendNodeId,
    `function(){
    return this.isConnected&&this.isContentEditable&&this.getAttribute('aria-disabled')!=='true'&&this.getClientRects().length>0
  }`,
  )
async function fillEditor(send: Send, backendNodeId: number, text: string) {
  await commit()
  await send('DOM.scrollIntoViewIfNeeded', { backendNodeId })
  // Focus and select the editor's own contents so typing replaces only this field.
  const ready = await onNode<boolean>(
    send,
    backendNodeId,
    `function(){
    this.focus()
    const active=document.activeElement
    if(!active||!(active===this||this.contains(active)))return false
    const range=document.createRange()
    range.selectNodeContents(this)
    const sel=getSelection()
    sel.removeAllRanges()
    sel.addRange(range)
    return true
  }`,
  )
  if (!ready) throw new Refused('Editor did not take focus')
  // Rich editors split typed newlines unpredictably; they all handle a paste.
  const pasted =
    text.includes('\n') &&
    (await onNode<boolean>(
      send,
      backendNodeId,
      `function(text){
    const data=new DataTransfer()
    data.setData('text/plain',text)
    const event=new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true})
    ;(document.activeElement||this).dispatchEvent(event)
    return event.defaultPrevented
  }`,
      [text],
    ))
  if (!pasted) await send('Input.insertText', { text })
  const typed = await onNode<string>(
    send,
    backendNodeId,
    `function(){return this.innerText}`,
  )
  const plain = (s: string) =>
    s
      .replace(/[\u200b\ufeff]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
  if (plain(typed) !== plain(text)) throw Error('Fill failed')
}
// Watch the node's document so a click that changes nothing (a dead Submit)
// is told apart from one that worked. Focus moving onto the clicked element
// doesn't count; navigation, a new tab or any page error counts as a change.
const WATCH = `function () {
  const d = this.ownerDocument
  const s = { n: 0, t: this, f: d.activeElement, u: d.location.href }
  s.c = this.checked; s.v = this.value; s.o = this.open
  s.m = new MutationObserver((r) => { s.n += r.length })
  s.m.observe(d, { subtree: true, childList: true, attributes: true, characterData: true })
  return s
}`
const SEEN = `function () {
  const t = this.t, d = t.ownerDocument, a = d.activeElement
  const moved = a !== this.f && !t.contains(a) && !(a && a.contains(t))
  return this.n > 0 || moved || d.location.href !== this.u || !t.isConnected ||
    t.checked !== this.c || t.value !== this.v || t.open !== this.o
}`
async function watch(send: Send, backendNodeId: number) {
  const start = { target: page.targetId, tabs: pages.size }
  const objectId = await send('DOM.resolveNode', { backendNodeId })
    .then(({ object }) =>
      send('Runtime.callFunctionOn', {
        objectId: object.objectId,
        functionDeclaration: WATCH,
      }),
    )
    .then(({ result }) => result.objectId as string | undefined)
    .catch(() => undefined)
  if (!objectId) return
  // Poll for up to 2 s; a change ends the wait at once.
  return async (polls = 20) => {
    try {
      for (let i = 0; i < polls; i++) {
        if (page.targetId !== start.target || pages.size !== start.tabs)
          return true
        const { result } = await send('Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: SEEN,
          returnByValue: true,
        })
        if (result.value !== false) return true
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      return false
    } catch {
      return true
    } finally {
      await send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: 'function(){this.m.disconnect()}',
      })
        .then(() => send('Runtime.releaseObject', { objectId }))
        .catch(() => {})
    }
  }
}
// Click the centre of a node, refusing before input if something else covers it.
// A node already in view is checked untouched, so a failure before point() is
// Refused; one outside it is scrolled to after dispatch.
async function click(send: Send, backendNodeId: number) {
  const box = () =>
    send('DOM.getBoxModel', { backendNodeId }).then(
      ({ model }) => model.content as number[],
      () => {
        throw new Refused('Not visible')
      },
    )
  let q = await box()
  // Scrolling runs the page's handlers, so a node outside the viewport is
  // scrolled to only after dispatch; a later refusal is then uncertain.
  const cx = (q[0] + q[4]) / 2,
    cy = (q[1] + q[5]) / 2
  if (!(cx >= 0 && cx < width && cy >= 0 && cy < height)) {
    await commit()
    await send('DOM.scrollIntoViewIfNeeded', { backendNodeId })
    q = await box()
  }
  const x = Math.floor((q[0] + q[4]) / 2),
    y = Math.floor((q[1] + q[5]) / 2)
  // Hit-test in the node's own frame and viewport, the space input lands in.
  // A label or icon inside a button is a valid hit. An overlapping sibling isn't.
  const hit = await onNode<boolean>(send, backendNodeId, HIT).catch((e) => {
    throw e instanceof Refused
      ? e
      : new Refused('Could not check what is under it')
  })
  if (!hit) throw new Refused('Covered by another element; close it or scroll')
  await point(send, x, y)
  return { left: q[0], top: q[1], right: q[4], bottom: q[5] }
}
async function fillField(
  send: Send,
  backendNodeId: number,
  a: { op: 'fill' | 'select'; text: string },
) {
  // Check first, without side effects, so a mismatch is refused rather than uncertain.
  const problem = await onNode<string>(
    send,
    backendNodeId,
    a.op === 'select'
      ? `function(label){
     if(!this.isConnected||this.disabled)return 'Field is disabled'
     const matches=Array.from(this.options).filter(o=>o.label===label&&!o.disabled)
     if(matches.length!==1)return 'No single option labelled '+JSON.stringify(label)+'. Options: '+JSON.stringify(Array.from(this.options,o=>o.label).slice(0,50))
     return ''
   }`
      : `function(){
     if(!this.isConnected||this.disabled||this.readOnly)return 'Field is disabled or read-only'
     if(!['text','textarea','email','tel','search','url','password','number','date','month','time','week','datetime-local'].includes(this.type))return 'Unsupported field type '+this.type
     if(!this.getClientRects().length)return 'Field is not visible'
     return ''
   }`,
    [a.text],
  )
  if (problem) throw new Refused(problem)
  await commit()
  await send('DOM.scrollIntoViewIfNeeded', { backendNodeId })
  // Keep focus, selection and input on the same element. No caller-provided code.
  const done = await onNode<boolean>(
    send,
    backendNodeId,
    a.op === 'select'
      ? `function(label){
     const match=Array.from(this.options).find(o=>o.label===label&&!o.disabled)
     this.selectedIndex=match.index
     this.dispatchEvent(new Event('input',{bubbles:true}))
     this.dispatchEvent(new Event('change',{bubbles:true}))
     return this.selectedIndex===match.index
   }`
      : `function(value){
     this.focus()
     if(document.activeElement!==this)return false
     const proto=this.tagName==='INPUT'?HTMLInputElement.prototype:HTMLTextAreaElement.prototype
     Object.getOwnPropertyDescriptor(proto,'value').set.call(this,value)
     this.dispatchEvent(new Event('input',{bubbles:true}))
     this.dispatchEvent(new Event('change',{bubbles:true}))
     return this.value===value
   }`,
    [a.text],
  )
  if (!done) throw Error('Fill failed')
}
// A plain cell that turns into an editor when clicked. Never a control.
const clickToEdit = (send: Send, backendNodeId: number) =>
  onNode<boolean>(
    send,
    backendNodeId,
    `function(){
    if(!this.isConnected||this.getAttribute('aria-disabled')==='true'||!this.getClientRects().length)return false
    if(this.closest('button,a,select,label,[role=button],[role=link],[role=checkbox],[role=radio],[role=combobox],[role=option],[role=menuitem],[role=tab],[role=switch]'))return false
    const role=this.getAttribute('role')
    return role==='textbox'||(!role&&['DIV','SPAN','TD'].includes(this.tagName))
  }`,
  )
// The text field that took focus over the clicked cell, if any.
// Key codes for keys whose code is not a letter, digit or function key.
const virtual: Record<string, number> = {
  Enter: 13,
  Tab: 9,
  Escape: 27,
  Backspace: 8,
  Delete: 46,
  Insert: 45,
  Space: 32,
  ArrowUp: 38,
  ArrowDown: 40,
  ArrowRight: 39,
  ArrowLeft: 37,
  Home: 36,
  End: 35,
  PageUp: 33,
  PageDown: 34,
  Semicolon: 186,
  Equal: 187,
  Comma: 188,
  Minus: 189,
  Period: 190,
  Slash: 191,
  Backquote: 192,
  BracketLeft: 219,
  Backslash: 220,
  BracketRight: 221,
  Quote: 222,
}
// Chrome on macOS ignores synthetic editing shortcuts unless told the command.
const macCommands: Record<string, string> = {
  KeyA: 'selectAll',
  KeyC: 'copy',
  KeyX: 'cut',
  KeyZ: 'undo',
}
const darwin = process.platform === 'darwin'
const agentKeys =
  /^(Enter|Tab|Escape|Backspace|Delete|Insert|Arrow(Up|Down|Left|Right)|Home|End|Page(Up|Down)|F([1-9]|1[0-2]))$/
// Modifiers use the CDP bits: Alt 1, Ctrl 2, Meta 4, Shift 8.
async function press(
  send: Send,
  a: { key: string; code?: string; modifiers?: number; mac?: boolean },
) {
  // A viewer forwards whatever the person pressed; an agent names a key.
  // (A viewer always says its platform; its code is empty for some keyboards.)
  if (a.mac === undefined && !agentKeys.test(a.key))
    throw new Refused('Unknown key')
  const code = a.code || a.key,
    vk = /^(Key[A-Z]|Digit[0-9])$/.test(code)
      ? code.charCodeAt(code.length - 1)
      : /^F([1-9]|1[0-2])$/.test(code)
        ? 111 + Number(code.slice(1))
        : Object.hasOwn(virtual, code)
          ? virtual[code]
          : 0,
    pressed = (a.modifiers ?? 0) & 15,
    // Cmd or Ctrl alone make a shortcut; Option and AltGr (Ctrl+Alt) type characters.
    shortcut = (pressed & 4) !== 0 || (pressed & 3) === 2,
    character = [...a.key].length === 1 && !shortcut,
    text = a.key === 'Enter' ? '\r' : character ? a.key : undefined
  let m = pressed
  // A typed character keeps only Shift, so Option or AltGr is no accelerator here.
  if (character) m &= 8
  // Cmd on a Mac viewer is Ctrl on another browser host, and the reverse.
  else if (a.mac !== undefined && a.mac !== darwin)
    m = (m & 9) | (m & 2 ? 4 : 0) | (m & 4 ? 2 : 0)
  let copied
  // Only the plain copy or cut shortcut, and never a password field.
  if (m === (darwin ? 4 : 2) && (code === 'KeyC' || code === 'KeyX'))
    ({
      result: { value: copied },
    } = await send('Runtime.evaluate', {
      expression: `(()=>{const a=document.activeElement
      if(a?.type==='password')return''
      return typeof a?.value==='string'&&typeof a.selectionStart==='number'?a.value.slice(a.selectionStart,a.selectionEnd):String(getSelection())})()`,
      returnByValue: true,
    }))
  const command =
    darwin && m === 4 && Object.hasOwn(macCommands, code)
      ? macCommands[code]
      : darwin && m === 12 && code === 'KeyZ'
        ? 'redo'
        : undefined
  const event = {
    key: a.key,
    code,
    windowsVirtualKeyCode: vk,
    modifiers: m,
  }
  await commit()
  await send('Input.dispatchKeyEvent', {
    ...event,
    type: text ? 'keyDown' : 'rawKeyDown',
    text,
    unmodifiedText: text,
    commands: command ? [command] : undefined,
  })
  await send('Input.dispatchKeyEvent', { ...event, type: 'keyUp' })
  if (copied) return { copied }
}
async function focusedField(
  send: Send,
  r: { left: number; top: number; right: number; bottom: number },
) {
  for (let i = 0; i < 20; i++) {
    const { result } = await send('Runtime.evaluate', {
      expression: `(()=>{const a=document.activeElement
      if(!a||!(a.isContentEditable||a.tagName==='TEXTAREA'||(a.tagName==='INPUT'&&['text','email','tel','search','url','number'].includes(a.type))))return null
      const b=a.getBoundingClientRect()
      return b.left<${r.right}&&${r.left}<b.right&&b.top<${r.bottom}&&${r.top}<b.bottom?a:null})()`,
    })
    if (result.objectId) {
      const { node } = await send('DOM.describeNode', {
        objectId: result.objectId,
      })
      await send('Runtime.releaseObject', { objectId: result.objectId })
      return node.backendNodeId
    }
    await new Promise((resolve) => setTimeout(resolve, 75))
  }
}
async function operate(a: DriverAction, human: boolean) {
  if (a.op === 'tab') {
    const key = [...pages.keys()][a.index]
    if (!key) throw new Refused('Unknown tab')
    await commit()
    if (key !== page.targetId) await activate(key, false)
    return
  }
  if (a.op === 'close') {
    const keys = [...pages.keys()]
    const key = keys[a.index]
    if (!key) throw new Refused('Unknown tab')
    if (keys.length === 1) throw new Refused('Keep one tab')
    await commit()
    if (key === page.targetId)
      await activate(keys.findLast((k) => k !== key)!, false)
    closing = key
    await browser.root('Target.closeTarget', { targetId: key })
    for (let i = 0; i < 80 && pages.has(key); i++)
      await new Promise((resolve) => setTimeout(resolve, 25))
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
  if (a.op === 'inspect') return inspect(send, a.offset)
  if (a.op === 'screenshot') {
    // Checked before and after the capture, so the frame falls between two
    // clean reads; only the site's own script could show the password in
    // between, and that script can read the field anyway (SECURITY.md).
    const visible = new Refused(
      'A password you filled is still in the page. Submit or leave the page, then take a screenshot',
    )
    if (await exposed(send)) throw visible
    const { data } = await send('Page.captureScreenshot', {
      format: 'jpeg',
      quality: 72,
    })
    if (await exposed(send)) throw visible
    return { image: data }
  }
  if (a.op === 'goto' && !/^https?:$/.test(URL.parse(a.url)?.protocol ?? ''))
    throw new Refused('Invalid URL')
  if (a.op === 'goto') {
    await commit()
    if (!human) goto = bare(new URL(a.url).href)
    try {
      return await navigate(events, send, id, a.url)
    } finally {
      goto = undefined
    }
  }
  if (a.op === 'back') {
    const { currentIndex, entries } = await send('Page.getNavigationHistory')
    await commit()
    if (currentIndex > 0)
      await send('Page.navigateToHistoryEntry', {
        entryId: entries[currentIndex - 1].id,
      })
    return
  }
  if (a.op === 'key') return press(send, a)
  if (a.op === 'text') {
    await commit()
    await send('Input.insertText', { text: a.text })
    return
  }
  if (a.op === 'point') return point(send, a.x, a.y)
  if (a.op === 'scroll') {
    await commit()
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
  if (a.op === 'password') return password(send, backendNodeId, a)
  if (a.op === 'upload') {
    const lexical = root && !isAbsolute(a.file) && join(root, a.file)
    if (!lexical || relative(root, lexical).startsWith('..'))
      throw new Refused('Invalid upload')
    // A file staged elsewhere may still be syncing into the root.
    for (let i = 0; i < 50 && syncing(lexical); i++)
      await new Promise((r) => setTimeout(r, 100))
    let path = ''
    try {
      path = realpathSync(lexical)
    } catch {}
    const rel = path && relative(root, path)
    if (
      !rel ||
      isAbsolute(a.file) ||
      rel.startsWith('..') ||
      isAbsolute(rel) ||
      !statSync(path).isFile()
    )
      throw new Refused('Invalid upload')
    if (
      !(await onNode<boolean>(
        send,
        backendNodeId,
        `function(){return this.isConnected&&this.type==='file'&&!this.disabled}`,
      ))
    )
      throw new Refused('Expected a file input')
    await commit()
    await send('DOM.setFileInputFiles', { backendNodeId, files: [path] })
    return
  }
  // Nothing scrolls before dispatch: each path below asks first.
  if (a.op === 'fill' || a.op === 'select') {
    const { node } = await send('DOM.describeNode', { backendNodeId })
    const rich =
      a.op === 'fill' && !['INPUT', 'TEXTAREA'].includes(node.nodeName)
    if (a.op === 'select' && node.nodeName !== 'SELECT')
      throw new Refused('Expected a select')
    if (rich) {
      if (await editable(send, backendNodeId))
        return fillEditor(send, backendNodeId, a.text)
      if (!(await clickToEdit(send, backendNodeId)))
        throw new Refused('Expected a text field')
      // Grid and form-builder cells (Coda, Airtable) mount an editor on click.
      // After the click, input has reached the page: any failure is uncertain.
      const rect = await click(send, backendNodeId)
      try {
        const field = await focusedField(send, rect)
        if (!field) throw Error('No editor took focus')
        const { node: f } = await send('DOM.describeNode', {
          backendNodeId: field,
        })
        return ['INPUT', 'TEXTAREA'].includes(f.nodeName)
          ? await fillField(send, field, { op: 'fill', text: a.text })
          : await fillEditor(send, field, a.text)
      } catch {
        throw Error('Fill failed')
      }
    }
    return fillField(send, backendNodeId, a)
    return
  }
  const changed = await watch(send, backendNodeId)
  try {
    await click(send, backendNodeId)
  } catch (e) {
    await changed?.(0)
    throw e
  }
  if (changed && !(await changed())) return { effect: 'none' }
}
emit({
  protocol: 1,
  dispatch: true,
  keys: [
    ...Object.keys(virtual).filter((key) => agentKeys.test(key)),
    ...Array.from({ length: 12 }, (_, i) => `F${i + 1}`),
  ],
  engine,
  operations: [
    'tab',
    'close',
    'select',
    'password',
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
browser.ready()
// Lines are read while an action runs, so the core's answer to `dispatch`
// reaches commit(); actions still run one at a time, in order.
let queue = Promise.resolve()
const input = createInterface({ input: process.stdin })
input.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.dispatch !== undefined) {
    answers.get(msg.dispatch)?.(msg.ok === true)
    return
  }
  // A stream change waits for the action before it, so a takeover never
  // streams a tab the action is about to leave (and `page` is read then).
  if (msg.stream !== undefined) {
    queue = queue
      .then(() => {
        void stream(msg.stream ? page : null, msg.epoch)
      })
      .catch(fail)
    return
  }
  queue = queue.then(() => act(msg)).catch(fail)
})
// An action that throws past its own handling would leave every later one
// unrun; exit instead, as the old loop did, so the core sees the driver die.
function fail(error: unknown) {
  console.error('Driver failed:', error instanceof Error ? error.name : 'error')
  process.exit(1)
}
async function act(msg: {
  action: DriverAction
  human: boolean
  operation?: string
}) {
  operation = typeof msg.operation === 'string' ? msg.operation : undefined
  committed = false
  try {
    const result = await operate(msg.action, msg.human)
    // An action that touched nothing still asks, so its success is recorded
    // only while the agent holds control.
    await commit()
    emit({ result: result ?? {} })
  } catch (error) {
    // After commit, input may have reached the page: never a refusal, but
    // the reason still helps (a node found covered once scrolled to).
    emit(
      !(error instanceof Refused)
        ? { error: true }
        : committed
          ? { error: true, reason: error.message }
          : { error: true, refused: error.message },
    )
  } finally {
    operation = undefined
    // Field edits keep node identity, so refs survive them; anything that can
    // open, close or navigate needs a fresh look. Navigation also clears refs.
    if (
      ![
        'inspect',
        'screenshot',
        'fill',
        'select',
        'password',
        'upload',
        'text',
        'key',
        'scroll',
      ].includes(msg.action.op)
    )
      refs.clear()
  }
}
await new Promise((resolve) => input.once('close', resolve))
closed = true
for (const answer of answers.values()) answer(false)
await queue
await browser.close()
