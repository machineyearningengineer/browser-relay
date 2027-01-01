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
import { randomInt } from 'node:crypto'

import type { Protocol } from 'devtools-protocol'
import type { DriverAction } from './protocol.js'
import { launch, navigate } from './pipe.js'
import { borrow, checkBackend } from './backends/host.js'
import { approvalURL } from './auth/approval.js'
import { media, ordered } from './media.js'
import { browsers, profile } from './layout.js'
import { passwordStore } from './passwords.js'
import { guard, wanted } from './fetch.js'
import { FACTS, classify, type Facts } from './classify.js'
import { watch as overhear } from './watch.js'
import { PAGE_REQUESTS_OFF, enforced } from './policy.js'
import './fetch-handlers.js'
import { COVERS, requests } from './requests.js'
import { extension as holdExtension, headlessShell, hold } from './hold.js'
import { extension as passkeyExtension, googleChrome, proxy } from './passkeys.js'
import { HANDOFF, PERSONS, challengeOf, tries } from './challenge.js'
import { logins } from './logins.js'
import { writes } from './written.js'
import { lines } from './lines.js'
import { READ, filled, type Text } from './filled.js'

function requireThat(ok: unknown, message: string): asserts ok {
  if (!ok) throw Error(message)
}
// The core takes the first line as the greeting, so what happens before it waits.
let early: object[] | undefined = []
const say = (msg: object) => process.stdout.write(JSON.stringify(msg) + '\n')
// While a changed login may not be on disk, nothing is said before the browser
// is known to hold it still: an agent sees nothing of an old one come back, and
// asks the core for leave to act (`dispatch`) only while there is none.
let saying = 0
let spoken = Promise.resolve()
const emit = (msg: object) => {
  if (early) early.push(msg)
  else if (!saying && !written.watching()) say(msg)
  else {
    saying++
    spoken = spoken.then(written.still).then(() => {
      saying--
      say(msg)
    })
  }
}
const [dir, uploads, executablePath] = process.argv.slice(2)
// A browser Relay does not start, if a person chose one for this Identity.
const backend = checkBackend(
  dir,
  process.env.BROWSER_RELAY_NATIVE === '1' || process.env.BROWSER_RELAY_HEADED === '1',
)
// Another machine's browser cannot read files here.
const root = !backend && uploads ? realpathSync(uploads) : ''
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
const profileDir = backend ? '' : profile(dir, native)
// A person turned agent passkeys on (passkeys.ts). Only for a browser Relay starts.
let passkeys =
  process.env.BROWSER_RELAY_AGENT_PASSKEYS === '1' && !native && !backend
let engine = process.env.BROWSER_RELAY_ENGINE || 'auto'
if (backend) engine = backend
else if (native) engine = 'chrome'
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
    // The headless shell has no extensions.
    engine =
      headed || (passkeys && !(process.platform === 'darwin' && previous))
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
  backend || binary,
  engine === 'shell'
    ? 'Set BROWSER_RELAY_SHELL to the headless shell'
    : 'Install Chrome or Chromium, or set BROWSER_RELAY_FULL',
)
// Neither takes the extension, and the core then says so.
if (engine === 'shell' || (binary && googleChrome(binary))) passkeys = false
// Nor this one (hold.ts), and there WebRTC and WebTransport are not stopped.
const holds =
  process.env.BROWSER_RELAY_GUARD === '1' &&
  !!binary &&
  !native &&
  !backend &&
  !headlessShell(realpathSync(binary)) &&
  !googleChrome(binary)
// Ctrl-C in a terminal reaches this process too. A borrowed browser is let go
// of first, which happens as the core goes and stdin closes.
if (backend) for (const signal of ['SIGINT', 'SIGHUP'] as const) process.on(signal, () => {})
// Stopped while it starts. The core sends nothing before the hello below.
const halt = new AbortController()
const ended = () => halt.abort()
if (backend) process.stdin.once('end', ended).resume()
const borrowed =
  backend &&
  (await borrow(dir, backend, (line) => process.stderr.write(line), { halt: halt.signal }))
if (backend) process.stdin.pause().off('end', ended)
const browser =
  borrowed ||
  (await launch(
    realpathSync(binary!),
    profileDir,
    native || headed,
    undefined,
    [passkeys && passkeyExtension(dir), holds && holdExtension(dir)]
      .filter(Boolean)
      .join(',') || undefined,
  ))
// A person can use the window itself, which Relay does not see.
const visible = borrowed ? borrowed.visible : native || headed
// For `passkey on`, whose own environment may name another browser.
if (!backend)
  writeFileSync(join(dir, 'browser'), realpathSync(binary!) + '\n', { mode: 0o600 })
if (engine === 'shell' || engine === 'full') {
  writeFileSync(marker + '.tmp', engine + '\n', { mode: 0o600 })
  renameSync(marker + '.tmp', marker)
}

const { events } = browser
const written = writes(browser)
// Where the core moves a synced login in and out, in a tab of its own.
const hidden = logins(browser)
// Relay is closing the browser. Its tabs go one by one, so losing them is no
// failure: the driver must outlive the browser, which holds the profile until
// it exits (#76). Nor can the core answer any more, so every ask is a no.
let closed = false
const pages = new Map<string, string>()
// A tab the agent asked to close: its destruction is expected, not a page change.
let closing: string | undefined
let ref = 0
// doc is the document the node was in when it was listed.
const refs = new Map<string, { frame: Frame; node: number; doc?: number }>()
const list = () =>
  [...pages].map(([key, url]) => ({
    host: URL.parse(url)?.hostname || 'New tab',
    active: key === page.targetId,
    ...(key === page.targetId && calling && { reload: true as const }),
  }))
// Tabs whose page was loaded while calls were stopped (hold.ts), so it can make none
// until it is loaded again, and whether the page on show has tried to.
const mute = new Set<string>()
let calling = false
// What an agent may see and use: web pages and tabs with nothing in them yet.
// Not an extension's window (a password manager's, say) or the browser's own
// pages. Only a person uses those.
function web(url: string) {
  const u = URL.parse(url.replace(/^blob:/, ''))
  return (
    !url ||
    /^(https?|data):$/.test(u?.protocol ?? '') ||
    /^(about:blank|chrome:\/\/(newtab|new-tab-page)\/?$|chrome-error:)/.test(url)
  )
}
// An agent counts every tab, but learns nothing of one it may not use.
const named = () => nameable(open(), [...pages].map(() => true))
const NOT_WEB =
  'This tab is not a web page, so only a person can use it. Do not retry. Hand off, or switch to another tab'
// Asked of the browser itself: what a tab shows in its address can differ from
// the document it holds, and the page's own process may be busy.
async function webOnly(send: Send) {
  // Not answered for a moment while one document takes the place of another, as
  // just after going back.
  const ask = async (tries: number): ReturnType<typeof get> =>
    get().catch(async (e: Error) => {
      if (!tries || e.message !== 'CDP command failed') throw e
      await new Promise((resolve) => setTimeout(resolve, 25))
      return ask(tries - 1)
    })
  const get = () => send('Page.getNavigationHistory')
  const { currentIndex, entries } = await ask(80)
  if (!web(entries[currentIndex]?.url ?? '')) throw new Refused(NOT_WEB)
  if (dialog === id) throw new Refused(OPEN)
}
function tab(targetId: string) {
  return { targetId, isClosed: () => !pages.has(targetId) }
}
const stream = media<ReturnType<typeof tab>>(browser, list, emit)
let page!: ReturnType<typeof tab>, id: string

type Send = ReturnType<typeof browser.session>
let active: Send
// Frames from another site run in their own process, each a target with its own
// session, found through the session of the document that holds it. Kept by
// session, as two of the page's can be open while tabs change.
const remote = new Map<
  string,
  { target: string; session: string; parent: string; holder?: string; ready: Promise<boolean> }
>()
// The driver's own sessions: the page's and its frames'. Interception (fetch.ts)
// attaches to the same frames on sessions of its own, which say nothing here.
const mine = new Set<string>()
// The page each of the driver's page sessions shows.
const shown = new Map<string, string>()
// What pages ask the network for by themselves, for the core to count.
const watching = overhear(
  events,
  (session) => (mine.has(session) ? { page: shown.get(session) } : undefined),
  (target, url, method) => agentGoto(target, url, method, 'watch'),
  (requests, missed) => emit({ requests, missed }),
  join(dir, '..', PAGE_REQUESTS_OFF),
)
const follow = (send: Send) =>
  send('Target.setAutoAttach', {
    autoAttach: true,
    waitForDebuggerOnStart: false,
    flatten: true,
    filter: [{ type: 'iframe' }],
  })
// Whether frames inside this one will be reported.
const follows = (send: Send) =>
  follow(send).then(
    () => true,
    () => false,
  )
events.on('Target.attachedToTarget', ({ sessionId, targetInfo: t }, parent) => {
  if (t.type !== 'iframe' || !parent || !mine.has(parent)) return
  mine.add(sessionId)
  watching.start(browser.session(sessionId), sessionId)
  for (const [key, r] of remote)
    if (r.target === t.targetId && r.parent === parent) remote.delete(key)
  remote.set(sessionId, {
    target: t.targetId,
    session: sessionId,
    parent,
    holder: t.parentFrameId,
    ready: follows(browser.session(sessionId)),
  })
})
events.on('Target.detachedFromTarget', ({ sessionId }) => {
  remote.delete(sessionId)
  forget(sessionId)
})
// A dialog stops its page, and whatever waits for that page, until it is
// answered. Its text is the page's, so an agent hears only these.
const OPEN =
  'The page has a dialog open in the browser window. A person must answer it there first'
const ANSWERED = {
  alert: 'The page showed an alert, which was closed',
  confirm: 'The page asked for confirmation. The answer was Cancel',
  prompt: 'The page asked for text. The answer was Cancel',
  beforeunload: 'The page asked before leaving it. The answer was to stay',
}
const LEFT =
  'The page asked before leaving it. The answer was to leave, so unsaved changes may be lost'
// For the agent's next answer.
const told = new Set<string>()
// Set while a goto or back runs: it has already said to leave the page.
let leaving = false
// The session whose dialog waits for a person, and what stops waiting for it.
let dialog: string | undefined
let interrupt: (() => void) | undefined
events.on('Page.javascriptDialogOpening', (e, session) => {
  if (!mine.has(session)) return
  const { type }: Protocol.Page.JavascriptDialogOpeningEvent = e
  // A login that changes takes its pages off the site and waits for nobody.
  const moving = hidden.leaving(shown.get(session))
  // Someone may be looking at the window.
  if (visible && !moving) {
    dialog = session
    for (const own of [session, ...remote.keys()]) browser.unblock(own)
    interrupt?.()
    return
  }
  const accept = (leaving || moving) && type === 'beforeunload'
  if (agents) told.add(accept ? LEFT : ANSWERED[type])
  // logins.ts answers it.
  if (moving) return
  browser
    .session(session)('Page.handleJavaScriptDialog', { accept })
    .catch(() => {})
})
events.on('Page.javascriptDialogClosed', (_, session) => {
  if (session === dialog) dialog = undefined
})
// The frames inside a session that is gone. Not every one is reported.
function forget(session: string) {
  if (session === dialog) dialog = undefined
  mine.delete(session)
  shown.delete(session)
  for (const [key, r] of remote)
    if (r.parent === session) {
      remote.delete(key)
      browser.gone(r.session)
      forget(r.session)
    }
}
// The agent's goto in flight, by URL without its fragment (which never
// reaches the network). Its first GET document request in the active tab's
// main frame is the agent's; anything else, a POST, another tab, a redirect
// or a viewer's goto, is the page's. Interception and the policy record each
// ask once.
let goto: { url: string; asked: Set<string> } | undefined
const bare = (url: string) => url.split('#')[0]
function agentGoto(
  target: string,
  url: string,
  method: string,
  by = 'fetch',
) {
  if (goto === undefined || target !== page?.targetId) return false
  if (method !== 'GET' || bare(url) !== goto.url || goto.asked.has(by))
    return false
  goto.asked.add(by)
  return true
}
async function activate(targetId: string, notify = true) {
  const next = await browser.attach(targetId)
  if (agents) await touch(targetId)
  mine.add(next)
  const nextSend = browser.session(next)
  shown.set(next, targetId)
  watching.start(nextSend, next)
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
    follow(nextSend),
  ])
  // Its destruction may have been handled while it was not yet the page.
  if (!pages.has(targetId)) throw Error('Tab closed')
  // Read only now: another change of tab may have finished meanwhile.
  const previous = id
  page = tab(targetId)
  active = nextSend
  id = next
  calling = false
  refs.clear()

  if (previous) {
    if (notify) emit({ changed: true })
    await browser
      .root('Target.detachFromTarget', { sessionId: previous })
      .catch(() => {})
    forget(previous)
  }
}
// Frames an extension put in a page, such as a password manager's menu. Each has
// a process, and so a target, of its own. Chromium's PDF viewer is one as well,
// but it shows what the page holds.
const foreign = new Set<string>()
const extension = (url: string) =>
  /^chrome-extension:\/\/(?!mhjfbmdgcfjbbpaeojofohoefgiehjai\/)/.test(url)
function sort(t: Protocol.Target.TargetInfo) {
  if (t.type === 'iframe' && extension(t.url)) foreign.add(t.targetId)
  else foreign.delete(t.targetId)
}
events.on('Target.targetInfoChanged', ({ targetInfo: t }) => {
  sort(t)
  if (pages.has(t.targetId)) pages.set(t.targetId, t.url)
})
// A new tab can ask for something before the browser says it was created.
events.on('Target.attachedToTarget', ({ targetInfo: t }) => {
  if (t.type === 'page') requests.open(t)
})
events.on('Target.targetCreated', ({ targetInfo: t }) => {
  sort(t)
  if (t.type !== 'page') return
  requests.open(t)
  if (holding?.on()) mute.add(t.targetId)
  const add = () => {
    pages.set(t.targetId, t.url)
    if (page) emit({ changed: true })
  }
  if (!hidden.owns(t.targetId, t.openerId, add)) add()
})
events.on('Target.targetDestroyed', ({ targetId }) => {
  requests.closed(targetId)
  mute.delete(targetId)
  foreign.delete(targetId)
  hidden.gone(targetId)
  if (!pages.delete(targetId) || !page || closed) return
  if (targetId === closing) closing = undefined
  // Which tab to go on with is settled once the browser is back.
  else if (away) return
  else if (targetId === page.targetId) {
    if (pages.size) void fallback(new Set())
    else {
      closed = true
      void finish().then(
        (code) => process.exit(code),
        () => process.exit(1),
      )
    }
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
  if (closed) return
  const next = [...pages.keys()].findLast((k) => !tried.has(k))
  if (!next) {
    // The connection may be what failed.
    await borrowed?.check()
    if (away || closed) return
    process.stderr.write('No remaining tab could be attached\n')
    return quit()
  }
  tried.add(next)
  await activate(next).catch(() => (away ? undefined : fallback(tried)))
}
// The core goes by the exit code: a browser that was killed, or that lost a
// changed login, has not saved everything.
async function finish() {
  await written.still()
  written.stop()
  return (await browser.close()) === false ? 1 : 0
}
// A borrowed browser goes on without this process, and a provider's is billed
// until it is stopped, so either is let go of first.
function quit(): Promise<never> {
  if (!borrowed) process.exit(1)
  closed = true
  setTimeout(() => process.exit(1), 30000)
  return borrowed.close().catch(() => {}).then(() => process.exit(1))
}
// So does a start that fails, or a core that is gone and reads no more.
if (borrowed)
  process.on('uncaughtException', (error) => {
    if (!closed) console.error('Driver failed:', error.message)
    quit()
  })
if (halt.signal.aborted) await quit()
// The connection to a borrowed browser is lost, until this settles. The tabs
// ran on, so all is looked up again: what holds their requests, the tab in use
// and its frames. Nothing the agent sent before is sent again.
let away: Promise<void> | undefined
borrowed?.onLost((back) => {
  const turn = back.then(async () => {
    // In turn with sync(), or two would hold the same requests.
    intercepting = intercepting
      .catch(() => {})
      .then(async () => {
        const old = interception
        interception = undefined
        await old?.()
        await intercept()
      })
    await intercepting
    // A tab can close meanwhile; then the next one will do.
    const tried = new Set<string>()
    for (;;) {
      const left = [...pages.keys()].filter((k) => !tried.has(k))
      const next = left.includes(page.targetId) ? page.targetId : left.at(-1)
      if (!next) throw Error('No tab is left')
      tried.add(next)
      try {
        return await activate(next, false)
      } catch (error) {
        if (away !== turn) throw error
      }
    }
  })
  away = turn
  turn.then(
    () => {
      if (away !== turn) return
      away = undefined
      // What the agent saw may no longer be so.
      emit({ changed: true })
    },
    async () => {
      // Lost again meanwhile, perhaps in silence: the later turn decides.
      if (away === turn && !closed) await borrowed.check()
      if (away !== turn || closed) return
      process.stderr.write('The browser is gone\n')
      quit()
    },
  )
})
// Every target's requests pause for the Fetch handlers (fetch.ts) while one
// has something to decide: from before any page runs, if so at the start.
requests.begin(process.env.BROWSER_RELAY_GUARD === '1', emit)
let interception: Awaited<ReturnType<typeof guard>> | undefined
const holding = holds ? hold(browser) : undefined
async function intercept() {
  await holding?.set(requests.judging()).catch((e) => {
    // Not needed if a person took over meanwhile.
    if (!closed && requests.judging()) throw e
  })
  if (closed) return
  if (!wanted()) {
    const ending = interception
    interception = undefined
    await Promise.all([borrowed?.unspare(), ending?.()])
  } else if (interception) await Promise.all([interception.refresh(), borrowed?.refresh()])
  else {
    // First, as the browser asks the one that came last before it.
    await borrowed?.spare(quit, requests.sockets)
    interception = await guard(
      browser,
      agentGoto,
      (line) => process.stderr.write(line),
      requests.sockets,
    )
  }
}
// One change at a time. The agent's next action waits for it.
let intercepting = intercept()
await intercepting
// Whether the last action was an agent's.
let agents = false
// The agent has this tab: what it asks for from now on may be the agent's doing.
async function touch(targetId: string) {
  if (!requests.touch(targetId)) return
  watching.used(targetId)
  await sync()
}
function sync() {
  intercepting = intercepting.then(intercept)
  intercepting.catch((e) => {
    if (!closed) fail(e)
  })
  return intercepting
}
// An allowed action covers its site for a while, WebSockets included.
let lapse: NodeJS.Timeout | undefined
async function cover(site?: string) {
  requests.cover(page.targetId, site)
  if (!requests.on()) return
  clearTimeout(lapse)
  // Nothing to wait for once the session ends.
  if (site) lapse = setTimeout(sync, COVERS + 50).unref()
  await sync()
}
const webauthn = passkeys ? proxy(browser, emit) : undefined
await browser.root('Target.setDiscoverTargets', {
  discover: true,
  filter: [
    { type: 'page' },
    { type: 'iframe' },
    ...(passkeys ? [{ type: 'service_worker' }] : []),
  ],
})
const initial = [...pages.keys()][0]
requireThat(initial, 'No browser page')
await activate(initial)
requests.watching()
events.on('Page.frameNavigated', ({ frame }, source) => {
  if (source !== id || frame.parentId) return
  refs.clear()
  calling = false
  if (holding?.on()) mute.add(page.targetId)
  else mute.delete(page.targetId)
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
const LATE = 'Frame did not answer'
// A frame can hang without the page hanging, so waits on frames are short.
function within<T>(ms: number, work: Promise<T>) {
  let timer: NodeJS.Timeout
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Error(LATE)), ms)
  })
  return Promise.race([work, late]).finally(() => clearTimeout(timer))
}
// A document on show: the page itself, or a frame with the element that holds it.
// Node ids belong to the frame's own session; input always goes to the page's.
type Frame = {
  id: string
  loader: string
  host: string
  url: string
  send: Send
  owner?: { frame: Frame; node: number }
  doc?: number
}
// Frame processes that have yet to answer. They are not asked again until they do.
const silent = new Set<string>()
// Keeps well inside the requests one session may have in flight.
async function batches<T, R>(items: T[], run: (item: T) => Promise<R>) {
  const out: R[] = []
  for (let i = 0; i < items.length; i += 32)
    out.push(...(await Promise.all(items.slice(i, i + 32).map(run))))
  return out
}
// Every frame that could be found and read, and whether that is all of them.
async function frames(top: Send, session: string) {
  const found = new Map<string, Frame>()
  let whole = true
  const hold = (frame: Frame, id: string) =>
    frame
      .send('DOM.getFrameOwner', { frameId: id })
      .then((r) => ({ frame, node: r.backendNodeId }))
  // The frames one process holds, its own root first.
  async function local(send: Send) {
    const { frameTree } = await send('Page.getFrameTree')
    const all: { frame: Frame; holder?: Frame }[] = []
    const walk = (tree: Protocol.Page.FrameTree, holder?: Frame) => {
      const { id, loaderId, url } = tree.frame
      const host = URL.parse(url)?.hostname || 'inline'
      const frame = { id, loader: loaderId, host, url, send }
      all.push({ frame, holder })
      for (const child of tree.childFrames ?? []) walk(child, frame)
    }
    walk(frameTree)
    await batches(all.slice(1), async ({ frame, holder }) => {
      frame.owner = await hold(holder!, frame.id).catch(() => undefined)
    })
    // A frame may go away at any step. Leave out only it and those inside it.
    const kept = new Set([all[0].frame])
    for (const { frame } of all)
      if (frame.owner && kept.has(frame.owner.frame)) kept.add(frame)
    return { own: [...kept], whole: kept.size === all.length }
  }
  // Counted from the page's own answer, which is never cut short.
  let end = Infinity
  const soon = <T>(work: Promise<T>) =>
    within(Math.min(1500, end - Date.now()), work)
  // Everything asked of a frame's process shares one short wait. An answer
  // that comes later is dropped whole, so no frame is left half read.
  type Held = { session: string; ready: Promise<boolean> }
  async function ask(r: Held) {
    if (silent.has(r.session)) return
    silent.add(r.session)
    const send = browser.session(r.session)
    // Frames inside it stay unknown until it agrees to report them.
    r.ready = r.ready.then((ok) => ok || follows(send))
    const answer = r.ready
      .then(async (ok) => {
        const read = await local(send)
        return { own: read.own, whole: read.whole && ok }
      })
      .finally(() => silent.delete(r.session))
    return soon(answer).catch(() => undefined)
  }
  // Every branch goes on by itself, so hung frames cost one short wait however
  // many there are and however deep they sit.
  async function visit(session: string, read: Awaited<ReturnType<typeof local>>) {
    for (const frame of read.own) found.set(frame.id, frame)
    whole &&= read.whole
    const lanes = Array.from({ length: 32 }, () => Promise.resolve())
    let turn = 0
    // A process that stops answering is not asked to place the rest.
    let stuck = false
    const place = (holder: Frame, root: Frame) => {
      turn = (turn + 1) % 32
      return (lanes[turn] = lanes[turn].then(async () => {
        if (stuck) return
        const owner = hold(holder, root.id)
        // The page itself gets as long as any other request to it.
        const answer = holder.send === top ? owner : soon(owner)
        root.owner = await answer.catch((e: Error) => {
          stuck ||= e.message === LATE
          return undefined
        })
      }))
    }
    const held = [...remote.values()].filter((r) => r.parent === session)
    await Promise.all(
      held.map(async (r) => {
        const inner = await ask(r)
        const holder = found.get(r.holder ?? '')
        if (inner && holder) await place(holder, inner.own[0])
        if (inner?.own[0].owner) await visit(r.session, inner)
        else whole = false
      }),
    )
  }
  const own = await local(top)
  end = Date.now() + 3000
  await visit(session, own)
  return { all: [...found.values()], whole }
}
// Whether a frame is an extension's, or inside one that is.
const owned = (frame?: Frame): boolean =>
  !!frame && (foreign.has(frame.id) || owned(frame.owner?.frame))
// The extension frames in the page. All must be found: one that is not could be
// where the agent's input is about to land.
function extensions(all: Frame[]) {
  const held = [...remote.values()].filter((r) => foreign.has(r.target))
  if (!held.length) return
  if (held.some((r) => foreign.has(r.target) && !all.some((f) => f.id === r.target)))
    throw new Refused('A frame an extension added to the page did not answer')
  return all
}
const NOT_YOURS =
  'That part of the page belongs to a browser extension, so only a person can use it. Do not retry. Hand off'
// Refuses a click that would land in an extension's frame, or in a check for a
// person that was tried enough. Answers with a check it may land in.
async function clear(send: Send, x: number, y: number) {
  const { all } = await frames(send, id)
  const shown = await checkAt(send, all, x, y)
  if (shown) mayTry(shown)
  if (!extensions(all)) return shown
  const { backendNodeId } = await topmost(send, x, y)
  const at = all.find(
    (f) => f.owner?.frame.send === send && f.owner.node === backendNodeId,
  )
  // Of another site's frame only the edge is known here, so one that holds an
  // extension's frame is refused whole.
  const within = (f?: Frame): boolean => !!f && (f === at || within(f.owner?.frame))
  if (at && all.some((f) => foreign.has(f.id) && within(f))) throw new Refused(NOT_YOURS)
  return shown
}
// Whether a frame's element holds the focus of the document it is in. Asked of
// the element, where the page's own script cannot answer.
async function focused({ frame, node }: NonNullable<Frame['owner']>) {
  const own = frame.send
  const { executionContextId } = await own('Page.createIsolatedWorld', {
    frameId: frame.id,
    worldName: 'browser-relay-focus',
  })
  const { object } = await own('DOM.resolveNode', { backendNodeId: node, executionContextId })
  const { result } = await own('Runtime.callFunctionOn', {
    objectId: object.objectId,
    functionDeclaration: 'function(){return this.getRootNode().activeElement===this}',
    returnByValue: true,
  })
  return result.value !== false
}
// Refuses keys and text while an extension's frame has the focus. What would
// answer a check for a person counts as a try, and is refused after the last.
async function unfocused(send: Send, answers: boolean) {
  const { all } = await frames(send, id)
  for (const { id: frame, owner } of extensions(all) ?? [])
    if (foreign.has(frame) && owner && (await focused(owner))) throw new Refused(NOT_YOURS)
  if (!answers) return
  for (const frame of all) {
    const shown = checkIn(frame)
    if (!shown) continue
    let holds = true
    for (let o = frame.owner; o && holds; o = o.frame.owner) holds = await focused(o)
    if (!holds) continue
    mayTry(shown)
    return shown
  }
}
// Such a check, made now and again if a person is asked before the action.
// They only look, so one that fails has sent nothing.
async function avoid<T>(check: () => Promise<T>) {
  const look = () => before(check())
  if (about) about.clear = look
  return look()
}
// The accessibility nodes of the page, then of each frame it shows.
async function* trees(send: Send, missed = { any: false }) {
  type Nodes = Protocol.Accessibility.AXNode[]
  type Read = { frame: Frame; nodes: Nodes; inside: Promise<Read>[] }
  const start = Date.now()
  const { all: found, whole } = await frames(send, id)
  const all = found.filter((frame) => !owned(frame))
  missed.any = !whole
  // Shared with the search for frames, so hangs in both do not add up.
  const patience = Math.max(1500, start + 3000 - Date.now())
  // One read at a time in each process, all processes side by side and each
  // branch by itself, so hung ones cost one wait between them. After one, a
  // process is not asked again.
  const turns = new Map<Send, Promise<unknown>>()
  const stuck = new Set<Send>()
  // Counted from the page's own answer, which is never cut short. Frames that are
  // slow but do answer get longer than one that does not.
  let end = Infinity
  let done = false
  function read(frame: Frame): Promise<Read> {
    const answer = (turns.get(frame.send) ?? Promise.resolve()).then(
      async (): Promise<Nodes> => {
        if (stuck.has(frame.send)) missed.any = true
        if (done || stuck.has(frame.send)) return []
        const asked = frame
          .send('Accessibility.getFullAXTree', { frameId: frame.id })
          .then((r) => r.nodes)
        // Only the page itself is worth failing for.
        if (!frame.owner) {
          const nodes = await asked
          end = Date.now() + 8000
          return nodes
        }
        return within(Math.min(patience, end - Date.now()), asked).catch(
          (e: Error) => {
            missed.any = true
            if (e.message === LATE) stuck.add(frame.send)
            return []
          },
        )
      },
    )
    turns.set(
      frame.send,
      answer.catch(() => {}),
    )
    return answer.then((nodes) => {
      const held = new Map(
        all
          .filter((f) => f.owner?.frame === frame)
          .map((f) => [f.owner!.node, f]),
      )
      const inside: Promise<Read>[] = []
      // In the order the page holds them, not the order they answered, so a
      // later offset continues where the last read stopped.
      const byId = new Map(nodes.map((n) => [n.nodeId, n]))
      const ahead = nodes.slice(0, 1)
      for (let n = ahead.pop(); n; n = ahead.pop()) {
        const node = n.backendDOMNodeId ?? 0
        const f = !n.ignored && held.get(node)
        if (f) inside.push(read(f))
        if (f) held.delete(node)
        for (const key of n.childIds?.toReversed() ?? []) {
          const child = byId.get(key)
          if (child) ahead.push(child)
          // Each node is listed under one parent, so none is met twice.
          byId.delete(key)
        }
      }
      return { frame, nodes, inside }
    })
  }
  const queue = [read(all[0])]
  try {
    // Each frame is followed by the frames inside it.
    while (queue.length) {
      const { frame, nodes, inside } = await queue.shift()!
      queue.unshift(...inside)
      yield { frame, nodes }
    }
  } finally {
    done = true
  }
}
// Whose content a document is, as the policy names it: its web origin, nothing
// for a blank page or the browser's own error page, and for any other page its
// scheme, which is never read.
function siteOf(url: string) {
  const parsed = URL.parse(url)
  if (!parsed || /^(about|chrome-error):/.test(url)) return
  return /^https?:/.test(parsed.origin) ? parsed.origin : parsed.protocol
}
// A frame with no web origin of its own counts as the frame that holds it.
function siteIn(frame: Frame): string | undefined {
  const own = siteOf(frame.url)
  const holder = frame.owner?.frame
  return holder && !own?.startsWith('http') ? siteIn(holder) : own
}
// What was captured is one document in each frame, or it is not one capture.
const documents = (all: Frame[]) =>
  JSON.stringify([page.targetId, ...all.map((f) => [f.id, f.loader, f.url])])
// Asks the core which sites' content, already captured, the agent may have.
let reading: ((answer: { read: boolean[] | null; why?: string }) => void) | undefined
async function readable(sites: { site?: string; needed: boolean }[]) {
  const { read, why } = await new Promise<{
    read: boolean[] | null
    why?: string
  }>((resolve) => {
    if (closed) return resolve({ read: null })
    reading = resolve
    emit({ read: sites })
  })
  reading = undefined
  if (!read) throw new Refused(why || 'Control changed')
  return read
}
// Passwords this driver filled in this session (#33). No agent-visible output
// carries one: page trees mask it, and a screenshot that would show it fails.
const secrets = new Set<string>()
function mask(text: string) {
  for (const secret of secrets) text = text.replaceAll(secret, '[password]')
  return text
}
type Shown = { frame: Frame; nodes: Protocol.Accessibility.AXNode[] }
// The whole page, captured before anything asks whether it may be returned.
// Taken again if a frame changed meanwhile, which advertising often does.
async function capture(send: Send, missed: { any: boolean }) {
  for (let i = 0; i < 3; i++) {
    const { all } = await frames(send, id)
    const shown: Shown[] = []
    missed.any = false
    for await (const part of trees(send, missed)) shown.push(part)
    const tabs = open()
    if (documents(all) === documents((await frames(send, id)).all))
      return { shown, tabs }
  }
  throw new Refused('The page kept changing while it was read')
}
async function allowed(send: Send, missed: { any: boolean }) {
  const { shown, tabs } = await capture(send, missed)
  const may = await readable([
    ...shown.map(({ frame }) => ({ site: siteIn(frame), needed: !frame.owner })),
    ...tabs.map(nameOf),
  ])
  return {
    shown: shown.filter((_, i) => may[i]),
    hidden: shown.some((_, i) => !may[i]),
    tabs: nameable(tabs, may.slice(shown.length)),
  }
}
type Tab = { key: string; url: string }
const open = (): Tab[] => [...pages].map(([key, url]) => ({ key, url }))
// A tab's host name is its content. Only the name is at stake.
const nameOf = ({ url }: Tab) => ({
  site: web(url) ? siteOf(url) : undefined,
  needed: false,
})
const nameable = (tabs: Tab[], may: boolean[]) =>
  tabs.map(({ key, url }, i) => ({
    host: !web(url)
      ? 'Not a web page'
      : may[i]
        ? URL.parse(url)?.hostname || 'New tab'
        : 'Hidden: not allowed',
    active: key === page.targetId,
  }))
// What an agent is told of the tabs alone.
async function tabNames() {
  if (!judged) return named()
  const tabs = open()
  return nameable(tabs, await readable(tabs.map(nameOf)))
}
// Checks for a person (challenge.ts). What an inspection found a frame to be,
// where its address does not tell, and which were still asking then.
type Check = { provider: string; kind: 'checkbox' | 'puzzle'; site: string }
const kinds = new Map<string, Check['kind']>()
const unanswered = new Set<string>()
const tried = tries()
// The page they are for, whatever frame they are in.
const asking = () => siteOf(pages.get(page.targetId) ?? '') ?? ''
function checkIn(frame: Frame): Check | undefined {
  const of = frame.owner && challengeOf(frame.url)
  if (!of) return
  const kind = kinds.get(frame.id) ?? (of.puzzle ? 'puzzle' : 'checkbox')
  return { provider: of.provider, kind, site: asking() }
}
// At `strict` they are left to a person from the start.
const leaves = () => judged && enforced(dir) !== 'default'
function mayTry({ site, kind }: Check) {
  if (leaves()) throw new Refused(PERSONS)
  if (!tried.left(site, kind)) throw new Refused(HANDOFF)
}
// The upright box around a node's content or border.
function around(q: number[]) {
  const xs = q.filter((_, i) => i % 2 === 0),
    ys = q.filter((_, i) => i % 2 === 1)
  const x = Math.min(...xs),
    y = Math.min(...ys)
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y }
}
// Where a frame is in the view, however many frames it is in. A process gives
// places in its own view, so each is moved to where that one is shown.
async function boxOf(frame: Frame) {
  let owner = frame.owner!
  const model = async () =>
    (await owner.frame.send('DOM.getBoxModel', { backendNodeId: owner.node })).model
  let box = around((await model()).content)
  for (;;) {
    let root = owner.frame
    while (root.owner?.frame.send === root.send) root = root.owner.frame
    if (!root.owner) return box
    owner = root.owner
    const { content, border, width, height } = await model()
    const at = around(content),
      whole = around(border)
    const sx = whole.width / width || 1,
      sy = whole.height / height || 1
    box = {
      x: at.x + box.x * sx,
      y: at.y + box.y * sy,
      width: box.width * sx,
      height: box.height * sy,
    }
  }
}
// What the page itself has on top at a place in the view.
async function topmost(send: Send, x: number, y: number) {
  // It takes a place in the document, not in the view.
  const { cssVisualViewport: view } = await send('Page.getLayoutMetrics')
  return send('DOM.getNodeForLocation', {
    x: Math.round(x + view.pageX),
    y: Math.round(y + view.pageY),
  })
}
// The check a click there would land in. One that is hidden, or covered by the
// page's own content, takes no click. Inside another site's frame that cannot
// be told, so its place alone counts there.
async function checkAt(send: Send, all: Frame[], x: number, y: number) {
  const here: { shown: Check; frame: Frame }[] = []
  for (const frame of all) {
    const shown = checkIn(frame)
    const box = shown && (await within(1500, boxOf(frame)).catch(() => undefined))
    if (box && x >= box.x && x < box.x + box.width && y >= box.y && y < box.y + box.height)
      here.push({ shown, frame })
  }
  if (!here.length) return
  const top = await topmost(send, x, y).catch(() => undefined)
  const hit = here.filter(({ frame }) => {
    if (!top) return true
    for (let f: Frame | undefined = frame; f; f = f.owner?.frame)
      if (f.owner && (f.id === top.frameId || (f.owner.frame.send === send && f.owner.node === top.backendNodeId)))
        return true
    return false
  })
  // A puzzle opens over its own checkbox.
  return (hit.find(({ shown }) => shown.kind === 'puzzle') ?? hit[0])?.shown
}
// What an inspection says of a check: nothing once it is passed, or if it is a
// badge or still at work.
type Asked = { frame: Frame; passed: boolean; open: boolean; key?: string }
async function describeCheck({ frame, passed, open, key }: Asked) {
  const { provider, puzzle } = challengeOf(frame.url)!
  if (passed && unanswered.delete(frame.id)) tried.passed(asking())
  if (passed || open) kinds.set(frame.id, 'checkbox')
  else if (puzzle) kinds.set(frame.id, 'puzzle')
  if (passed || !(open || puzzle)) return
  unanswered.add(frame.id)
  const { kind, site } = checkIn(frame)!
  if (leaves()) return `Note: ${provider} asks for a person. ${PERSONS}.`
  const left = tried.left(site, kind)
  if (!left) return `Note: ${provider} still asks for a person. ${HANDOFF}.`
  if (kind === 'checkbox')
    return `Note: ${provider} asks for a person here. Click ${key ?? 'its checkbox'}, wait a few seconds and inspect again. Clicks left: ${left}.`
  const box = await within(1500, boxOf(frame)).catch(() => undefined)
  const [x, y, width, height] = box ? [box.x, box.y, box.width, box.height].map(Math.round) : []
  return `Note: ${provider} shows a puzzle${box ? ` at ${x},${y}, ${width} by ${height} pixels` : ''}. Take a screenshot, answer it with clicks and inspect again. Clicks left in it: ${left}. If you cannot tell the answer, hand off.`
}
async function inspect(send: Send, offset = 0) {
  refs.clear()
  const asked: Asked[] = []
  let tree = ''
  let line = 0
  const missed = { any: false }
  const checked = judged ? await allowed(send, missed) : undefined
  for await (const { frame, nodes } of checked?.shown ?? trees(send, missed)) {
    const names = new Map<string, string>()
    // One with nothing in it shows nothing yet.
    let check: Asked | undefined
    let box: (typeof nodes)[number] | undefined
    if (nodes.length > 1 && checkIn(frame)) {
      const boxes = nodes.filter((n) => !n.ignored && n.role?.value === 'checkbox')
      box = boxes.find(
        (n) => !n.properties?.some((p) => p.name === 'checked' && String(p.value.value) === 'true'),
      )
      check = { frame, open: !!box, passed: !box && boxes.length > 0 }
      asked.push(check)
    }
    // The rest is for a later part. Only checks are still looked for.
    if (tree.length >= 30000) continue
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
      // The editor a cell opened may have no role, name or text of its own.
      const focused =
        role !== 'RootWebArea' &&
        n.properties?.some((p) => p.name === 'focused' && p.value.value)
      // Marks where a frame starts, and whose content it is.
      if (role === 'RootWebArea' && frame.owner)
        flags.push('frame=' + frame.host)
      if (
        ['InlineTextBox', 'none', 'LineBreak'].includes(role) ||
        (!name && !value && !focused && ['generic', 'group', 'paragraph'].includes(role))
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
      if (
        n.backendDOMNodeId &&
        role !== 'StaticText' &&
        role !== 'RootWebArea'
      ) {
        key = '@e' + ++ref
        refs.set(key, {
          frame,
          node: n.backendDOMNodeId,
          doc: nodes[0].backendDOMNodeId,
        })
      }
      if (check && n === box) check.key = key || undefined
      tree +=
        [
          // First, as a long value is cut at its end.
          focused && 'focused',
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
  }
  for (const check of asked) {
    const note = await describeCheck(check)
    if (note && tree.length < 30000 && line++ >= offset) tree += note + '\n'
  }
  // A line like any other, so paging past the end still ends.
  if (missed.any && tree.length < 30000 && line++ >= offset)
    tree += 'Note: an iframe did not answer in time and is left out. Inspect again to retry.\n'
  if (checked?.hidden && tree.length < 30000 && line++ >= offset)
    tree += "Note: an iframe from another site is left out, as this browser's policy does not let you read it.\n"
  const stopped = checked && requests.stopped()
  if (stopped && tree.length < 30000 && line++ >= offset)
    tree += `Note: this page was stopped from sending a request: ${stopped}.\n`
  if (told.size && tree.length < 30000 && line++ >= offset)
    tree += `Note: ${telling()}.\n`
  // Say when the tree was cut. A later offset, counted in lines, reads the rest.
  const truncated = tree.length >= 30000
  // Cut between lines: half of @e123 is a different element.
  if (tree.length > 30000)
    tree = tree.slice(0, tree.lastIndexOf('\n', 29999) + 1 || 30000)
  return { tree, tabs: checked?.tabs ?? named(), truncated, offset }
}
// Thrown only before any input reaches the page, so the agent may correct and act again.
class Refused extends Error {
  // Set when the message holds the page's own text.
  quotes = false
}
function telling() {
  const all = [...told].join('. ')
  told.clear()
  return all
}
// For steps that only look or scroll: if one fails, nothing has been sent.
const before = <T>(step: Promise<T>, message = 'Inspect again') =>
  step.catch((e) => {
    throw e instanceof Refused ? e : new Refused(dialog === id ? OPEN : message)
  })
// The core writes `dispatching` only when asked, right before the first input
// reaches the page, and answers no if control or the epoch moved since the
// action was admitted (SEAM, P6). Human actions and reads have no operation.
let operation: string | undefined
let committed = false
// The tab an agent's action works in.
let using: Send | undefined
type Answer = { ok?: boolean; wait?: true; again?: true; why?: string | null }
const answers = new Map<string, (answer: Answer) => void>()
// While the policy is enforced, the core judges each action from what is said
// of it here, and may hold it while a person is asked.
let judged = false
// Stream changes that wait for the action before them. One held while a person
// is asked has touched nothing yet, so they need not wait for that.
const changes = ordered<{ stream: boolean; epoch: string }>((msg) => {
  if (!borrowed || borrowed.supports.viewer) void stream(msg.stream ? page : null, msg.epoch)
  clearInterval(calls)
  if (holds && msg.stream) calls = setInterval(called, 1000, msg.epoch).unref()
})
// A page cannot say why its call goes nowhere, and Chrome tells nobody. But it counts
// the connections a page makes, stopped ones too. While a person drives, the viewer is
// told of one, so that they know to load the page again.
let calls: NodeJS.Timeout | undefined
let counting = false
async function called(epoch: string) {
  const at = id
  if (counting || calling || requests.judging() || !mute.has(page.targetId)) return
  counting = true
  try {
    const counts = await Promise.all(
      [at, ...remote.keys()].map(async (session) => {
        const send = browser.session(session)
        await within(1500, send('Performance.enable'))
        const { metrics } = await within(1500, send('Performance.getMetrics'))
        return metrics.find((m) => m.name === 'RTCPeerConnections')?.value ?? 0
      }).map((count) => count.catch(() => 0)),
    )
    if (at !== id || !mute.has(page.targetId) || !counts.some(Boolean)) return
    calling = true
    // A new picture carries it, as the page may not change by itself.
    void stream(page, epoch)
  } finally {
    counting = false
  }
}
let waiting = false
async function commit() {
  if (!operation || committed) return
  // The tab may have moved on since the action began.
  if (using) await webOnly(using)
  const asked = operation
  // The host's next answer can be here before this looks for it: keep it.
  const early: Answer[] = []
  let take: ((answer: Answer) => void) | undefined
  answers.set(asked, (answer) => {
    if (!take) return void early.push(answer)
    take(answer)
    take = undefined
  })
  const next = (send?: object) =>
    new Promise<Answer>((resolve) => {
      if (closed) return resolve({})
      if (early.length) return resolve(early.shift()!)
      take = resolve
      if (send) emit(send)
    })
  try {
    const said = judged ? await describe() : undefined
    let answer = await next({ dispatch: asked, policy: said, tab: page.targetId })
    if (answer.wait) {
      const before = await seen()
      waiting = true
      changes.flush()
      answer = await next()
      waiting = false
      if (answer.again) {
        // Minutes may have passed. It must be the same page and control.
        if (using) await webOnly(using)
        await about?.clear?.()
        about?.again?.()
        const now = await describe()
        const same = before !== undefined && before === (await seen())
        answer = same
          ? await next({ dispatch: asked, policy: now, tab: page.targetId })
          : { why: 'the page changed while a person was asked' }
      }
    }
    if (!answer.ok)
      throw new Refused(answer.why || 'Control changed before acting')
    // It can have opened while this was asked.
    if (using && dialog === id) throw new Refused(OPEN)
  } finally {
    waiting = false
    answers.delete(asked)
  }
  committed = true
  if (judged) {
    const done = said()
    // Looking around asks for nothing.
    await cover(done?.class === 'read' ? undefined : done?.site)
  }
  tell(asked)
}
// The document the active tab shows, and what was read about the control the
// action is for; undefined if either could not be read.
async function seen() {
  try {
    const { frameTree } = await active('Page.getFrameTree')
    const { reading, facts } = about ?? {}
    if (reading && !facts) return
    return JSON.stringify([page.targetId, frameTree.frame.loaderId, facts])
  } catch {}
}
// How the policy would class the agent's action, for the core to count
// (src/record.rs). Nothing waits for it and nothing depends on it: facts not
// read by the time the action goes ahead are left out, as the page may change
// from then on, and the action counts as unreadable.
let about:
  | {
      action: DriverAction
      facts?: Facts
      // Settles once the facts are read, or cannot be.
      reading?: Promise<void>
      again?: () => void
      // Checks again that no extension's frame is where the input would go.
      clear?: () => Promise<unknown>
      // Where `back`, `tab` or `close` goes, or which tab it is about.
      url?: string
    }
  | undefined
function said() {
  if (!about) return
  const { action, facts } = about
  const url =
    action.op === 'goto'
      ? action.url
      : (about.url ?? pages.get(page.targetId) ?? '')
  // A control in another site's frame acts on that site.
  const frame = /^https?:/.test(facts?.origin ?? '') ? facts!.origin : undefined
  return { ...classify(action, facts), site: frame ?? siteOf(url) }
}
function tell(operation: string) {
  try {
    const policy = said()
    if (policy) emit({ policy: { operation, ...policy } })
  } catch {}
}
// The same, once the facts are in. A page that does not answer is unreadable.
async function describe() {
  let timer: NodeJS.Timeout | undefined
  await Promise.race([
    about?.reading,
    new Promise((resolve) => (timer = setTimeout(resolve, 2000))),
  ])
  clearTimeout(timer)
  return said()
}
// Starts reading the facts about a node, or about whatever has the focus, in a
// world the page's own script cannot reach.
function look(send: Send, frameId: string, backendNodeId?: number) {
  const mine = about
  if (!mine) return
  mine.again = () => look(send, frameId, backendNodeId)
  mine.facts = undefined
  const objectGroup = 'facts' + ++asked
  let reading: Promise<void> | undefined
  reading = (async () => {
    const { executionContextId } = await send('Page.createIsolatedWorld', {
      frameId,
      worldName: 'browser-relay-policy',
    })
    try {
      const { result, exceptionDetails } = backendNodeId
        ? await send('Runtime.callFunctionOn', {
            objectId: (
              await send('DOM.resolveNode', {
                backendNodeId,
                executionContextId,
                objectGroup,
              })
            ).object.objectId,
            functionDeclaration: FACTS,
            returnByValue: true,
          })
        : await send('Runtime.evaluate', {
            contextId: executionContextId,
            expression: `{let e=document.activeElement;while(e?.shadowRoot?.activeElement)e=e.shadowRoot.activeElement;(${FACTS}).call(e??document.documentElement)}`,
            returnByValue: true,
          })
      if (!exceptionDetails && result.value && mine.reading === reading)
        mine.facts = result.value
    } finally {
      send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => {})
    }
  })().catch(() => {})
  mine.reading = reading
}
async function target(send: Send, selector: string) {
  if (selector.startsWith('@')) {
    const ref = refs.get(selector)
    if (!ref) throw new Refused('Inspect again')
    // A page can move a node between its frames, where it may mean another thing.
    const same = async (own: Send) => {
      const doc = await documentOf(own, ref.node).catch(() => undefined)
      if (doc !== ref.doc) throw new Refused('Inspect again')
    }
    if (!ref.frame.owner) {
      await same(send)
      return { own: send, backendNodeId: ref.node }
    }
    // The page can navigate or replace a frame at any time since inspection.
    const frame = (await frames(send, id)).all.find(
      (f) => f.id === ref.frame.id && f.loader === ref.frame.loader,
    )
    if (!frame) throw new Refused('Inspect again')
    const own = home(frame)
    await same(own)
    const at = { ...frame, doc: ref.doc }
    return { own, backendNodeId: ref.node, frame: at }
  }
  const { root } = await send('DOM.getDocument', { depth: 0 })
  const { nodeIds } = await send('DOM.querySelectorAll', {
    nodeId: root.nodeId,
    selector,
  }).catch(() => {
    throw new Refused('Invalid selector')
  })
  if (nodeIds.length !== 1)
    throw new Refused(
      'Need one match. CSS does not reach into frames, use an @ref there',
    )
  const { node } = await send('DOM.describeNode', { nodeId: nodeIds[0] })
  return { own: send, backendNodeId: node.backendNodeId }
}
async function point(send: Send, x: number, y: number) {
  if (!(x >= 0 && x < width && y >= 0 && y < height))
    throw new Refused('Bounds')
  const shown = using && (await avoid(() => clear(send, x, y)))
  await commit()
  await strike(send, x, y, shown)
}
async function strike(send: Send, x: number, y: number, shown?: Check) {
  if (shown) tried.count(shown.site, shown.kind)
  for (const type of ['mousePressed', 'mouseReleased'] as const)
    await send('Input.dispatchMouseEvent', {
      type,
      x,
      y,
      button: 'left',
      clickCount: 1,
    })
}
// The element whose shadow tree holds a node. Not asked of a document, where a
// form named host would answer.
// Read past a form, whose fields can take over these names.
const HOST = `const native = (from, name) => {
  const { get } = Object.getOwnPropertyDescriptor(from.prototype, name)
  return (n) => get.call(n)
}
const parentOf = native(Node, 'parentElement'), slotOf = native(Element, 'assignedSlot')
const hostOf = (n) => {
  const root = n.getRootNode()
  return root.nodeType === 11 && root.host || null
}
// What this is drawn inside.
const up = (n) => slotOf(n) || parentOf(n) || hostOf(n)`
// Things that act by themselves when clicked.
const ROLES =
  'button link checkbox radio switch option tab menuitem menuitemcheckbox menuitemradio combobox slider spinbutton treeitem'
    .split(' ')
    // A role can list fallbacks.
    .map((role) => `[role~=${role} i]`)
const CONTROLS = [
  ':any-link,audio[controls],video[controls],button,input,select,textarea,summary,iframe,frame,object,embed',
  '[onclick],[contenteditable]:not([contenteditable=false])',
  ...ROLES,
  '[role~=textbox i],[role~=searchbox i]',
].join()
// The point to click, in its own document, null if something else is there, or
// 'away' if that part is out of view and needs a scroll. Changes nothing.
// Given a point in a w by h frame, does the same for the element holding it.
// With a key, keeps what it passed on the way, for PASSED to pick up. It is kept
// under a symbol, as any name can be the id of an element.
const HIT = `function (px, py, w, h0, key) {
  const r = this.getBoundingClientRect(), s = getComputedStyle(this), n = parseFloat
  const kx = r.width / this.offsetWidth, ky = r.height / this.offsetHeight
  const l = n(s.paddingLeft), t = n(s.paddingTop)
  // A point given as a share of the content box, on the page.
  const inside = (fx, fy) => [
    r.left + kx * (this.clientLeft + l + fx * (this.clientWidth - l - n(s.paddingRight))),
    r.top + ky * (this.clientTop + t + fy * (this.clientHeight - t - n(s.paddingBottom)))]
  ${HOST}
  // A label acts through its field. Only labels are asked for one.
  const field = (e) => e.localName === 'label' ? e.control : null
  const acts = (e) => (e.matches(${JSON.stringify(CONTROLS)}) || field(e)) && e !== field(this)
  // A control between the point and the target would take the click.
  // Goes by what is drawn inside what, so slotted text is inside its slot.
  const free = (at, top, x, y) => {
    for (let e = at; e && e !== top; e = up(e))
      if (acts(e) || !deep(e, x, y)) return false
    return true
  }
  const deep = (e, x, y) => {
    passed.add(e)
    const at = e.shadowRoot && e.shadowRoot.elementFromPoint(x, y)
    if (at && at.getRootNode() === e.shadowRoot) return free(at, e, x, y)
    // Otherwise it is what is slotted in. For bare text the answer never names
    // the slot, though a click there goes to whatever is around that slot.
    return !e.shadowRoot || [...e.shadowRoot.querySelectorAll('slot')].every((slot) =>
      !slot.assignedNodes({ flatten: true }).some((n) => n.nodeType === 3 && covers(n, x, y)) ||
        free(slot, e, x, y))
  }
  const covers = (text, x, y) => {
    const range = text.ownerDocument.createRange()
    range.selectNodeContents(text)
    return [...range.getClientRects()].some((b) => x >= b.left && x < b.right && y >= b.top && y < b.bottom)
  }
  let passed
  const on = (x, y) => {
    passed = new Set()
    if (!isFinite(x + y)) return false
    // On top in its own tree, then each shadow host on top in the tree around it.
    // Slotted content is not the target's own: it may be a control of its own.
    for (let t = this; t; t = hostOf(t)) {
      const at = t.getRootNode().elementFromPoint(x, y)
      if (!t.contains(at) || !w && t === this && !(free(at, this, x, y) && deep(this, x, y))) return false
    }
    return true
  }
  // What a frame shows is named by its own references, not by its element.
  if (!w && /^(i?frame|object|embed)$/.test(this.localName)) return null
  const points = w ? [inside(px / w, py / h0)]
    : [inside(.5, .5), [r.left + r.width / 2, r.top + r.height / 2]].filter(([x, y]) => isFinite(x + y))
  const p = points.find(([x, y]) => on(x, y))
  if (p && key) (globalThis[Symbol.for('passed')] ??= new Map()).set(key, passed)
  if (p) return [...p, innerWidth, innerHeight]
  const [x, y] = points[0]
  if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return 'away'
  for (let e = this; e; e = parentOf(e) || hostOf(e)) {
    const b = e.getBoundingClientRect(), c = getComputedStyle(e)
    if (e !== this && e !== document.body && e !== document.documentElement &&
      (c.overflowX !== 'visible' || c.overflowY !== 'visible') &&
      (x < b.left || y < b.top || x >= b.right || y >= b.bottom)) return 'away'
  }
  return null
}`
type Hit = [number, number, number, number]
// Refused like the rest, unless the caller may scroll to it.
class Away extends Refused {}
function found(hit: Hit | 'away' | null) {
  if (hit === 'away') throw new Away('Out of view; scroll to it')
  if (!hit) throw new Refused(COVERED)
  return hit
}
const COVERED =
  'Covered by another element or a control inside it; use that, close it or scroll'
// Which frame the nodes of a send are in. Without one, the page's own.
const homes = new WeakMap<Send, string>()
// Counts attempts. One that ran out of time may still be going, so each keeps
// what it holds in the page under a number of its own.
let asked = 0
function home(frame: Frame) {
  const send = ((method: any, ...params: any[]) =>
    (frame.send as any)(method, ...params)) as Send
  homes.set(send, frame.id)
  return send
}
// A node as the driver's own world sees it. The page can put its code behind any
// property of its elements, and nothing may run that before the core agrees.
async function isolated(send: Send) {
  const { executionContextId } = await send('Page.createIsolatedWorld', {
    frameId: homes.get(send) ?? page.targetId,
    worldName: 'browser-relay',
  })
  return executionContextId
}
async function resolve(
  send: Send,
  backendNodeId: number,
  objectGroup?: string,
  // For many at once: where they go, from isolated().
  world?: number,
) {
  const executionContextId = world ?? (await isolated(send))
  return send('DOM.resolveNode', {
    backendNodeId,
    executionContextId,
    objectGroup,
  })
}
async function onNode<T>(
  send: Send,
  backendNodeId: number,
  fn: string,
  args: unknown[] = [],
  awaitPromise = false,
) {
  const { object } = await resolve(send, backendNodeId).catch(
    () => ({ object: {} as { objectId?: string } }),
  )
  if (!object.objectId) throw new Refused('Inspect again')
  try {
    const { result } = await send('Runtime.callFunctionOn', {
      objectId: object.objectId,
      arguments: args.map((value) => ({ value })),
      functionDeclaration: fn,
      returnByValue: true,
      awaitPromise,
    })
    return result.value as T
  } finally {
    // Not waited for: a page that hangs would take as long again.
    send('Runtime.releaseObject', { objectId: object.objectId }).catch(() => {})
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
// Script cannot see into a closed shadow root, so exposed() could not either.
const CLOSED = `(f)=>{
      for(let n=f;;){
        const root=n.getRootNode()
        if(root===n.ownerDocument||!root.host)return false
        if(root.mode!=='open')return true
        n=root.host
      }}`
async function password(
  send: Send,
  backendNodeId: number,
  a: { account: string; new?: boolean; length?: number },
  framed: boolean,
) {
  // A frame may belong to another site than the page the password is saved for.
  if (framed)
    throw new Refused(
      'Expected a password field in the page itself, not a frame',
    )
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
    `function(fresh){
    // Runs in the page's own document, so a field moved into any frame,
    // same-origin or not, is refused here.
    const current=(this.getAttribute('autocomplete')||'').toLowerCase().split(/\\s+/).includes('current-password')
    if(fresh&&current)return 'This field is for the current password, not a new one'
    if((${CLOSED})(this))return 'Fields in a closed shadow root cannot be checked before a screenshot'
    if(window!==window.top||this.ownerDocument!==document)return 'Expected a password field in the page itself, not a frame'
    if(this.localName!=='input'||this.type!=='password')return 'Expected a password field'
    if(!this.isConnected||this.matches(':disabled')||this.readOnly||!this.checkVisibility({visibilityProperty:true}))return 'Field is disabled, read-only or hidden'
    globalThis[Symbol.for('form')]=this.form
    return ''
  }`,
    [a.new === true],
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
  // Only the named field: a confirm field looks like a PIN or a code, so the
  // agent names it itself. Focus leaves the field afterwards, so no caret
  // differs between two screenshots.
  const filled = await onNode<number>(
    send,
    backendNodeId,
    `function(value,fresh){
    // Checked again right before the write: the page's own handlers may hide,
    // disable or change the field, or move it into a frame or another form,
    // before or after this code starts.
    // A new password never goes where the current one belongs.
    const current=()=>(this.getAttribute('autocomplete')||'').toLowerCase().split(/\\s+/).includes('current-password')
    const closed=${CLOSED}
    const form=globalThis[Symbol.for('form')]
    const fits=()=>!(fresh&&current())&&!closed(this)&&window===window.top&&this.ownerDocument===document&&this.isConnected&&this.type==='password'&&this.form===form&&!this.matches(':disabled')&&!this.readOnly&&this.checkVisibility({visibilityProperty:true})
    const holds=()=>fits()&&this.value===value
    // Focus may run the page's handlers, so before it and before the write.
    if(!fits())return 0
    this.focus()
    if(!fits()||this.getRootNode().activeElement!==this)return 0
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(this,value)
    this.dispatchEvent(new Event('input',{bubbles:true}))
    if(holds())this.dispatchEvent(new Event('change',{bubbles:true}))
    // Not a field the page moved on to, whose own checks that would set off.
    if(this.getRootNode().activeElement===this)this.blur()
    // Counted only if it still holds the password, where it belongs.
    return holds()?1:0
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
// cannot change the answer. It covers open shadow roots and every frame,
// hidden ones included. A frame that does not answer counts as exposed.
async function exposed(send: Send) {
  if (!secrets.size) return false
  const { all, whole } = await frames(send, id)
  if (!whole) return true
  for (const frame of all) {
    const found = holdsSecret(frame)
    if (await (frame.owner ? within(3000, found).catch(() => true) : found))
      return true
  }
  return false
}
async function holdsSecret({ send, id: frameId }: Frame) {
  const { executionContextId } = await send('Page.createIsolatedWorld', {
    frameId,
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
// In a frame, only an editor itself will do, not a heading or line within one.
const editable = (send: Send, backendNodeId: number, framed: boolean) =>
  onNode<boolean>(
    send,
    backendNodeId,
    `function(framed){
    if(framed&&!this.matches('[contenteditable]:not([contenteditable=false i],[contenteditable=inherit i])'))return false
    return this.isConnected&&this.isContentEditable&&this.getAttribute('aria-disabled')!=='true'&&this.getClientRects().length>0
  }`,
    [framed],
  )
// The editor itself has focus, not a sibling or another field nested inside it.
const FOCUSED = `if(document.activeElement!==this)return false`
// Whether an editor can be seen. Some pages keep the old one around, hidden, or in
// something that is closed to no size. The browser is asked as well, as only it knows of
// a closed component or a frame around this one. It answers with the next frame it draws,
// so not in a tab that is not drawn. An empty editor can be of no size by itself.
const IN_SIGHT = `async function(empty){
  if(!this.isConnected||this.ownerDocument!==document||!this.checkVisibility({opacityProperty:true,visibilityProperty:true}))return false
  for(let n=this;n;n=n.parentElement){
    const {width,height}=n.getBoundingClientRect()
    if(empty?!height&&getComputedStyle(n).overflow!=='visible':(!width||!height)&&(n===this||getComputedStyle(n).overflow!=='visible'))return false
  }
  if(empty)return true
  return new Promise(done=>{
    const seen=new IntersectionObserver(([e])=>{
      seen.disconnect()
      done(e.intersectionRect.width>0&&e.intersectionRect.height>0)
    })
    seen.observe(this)
    setTimeout(()=>{
      seen.disconnect()
      done(true)
    },500)
  })
}`
// Things in an editor that are not text, so only looking for them tells if they went.
// So too anything with a shadow root, which can draw what it likes.
const THINGS = 'img,picture,svg,video,audio,canvas,iframe,object,embed,input,textarea,select,hr'
// Puts text in place of what is selected in an editor. Text typed through the browser
// goes to whatever has focus when it arrives, which no check made before it can know.
// So this checks and inserts in one step, with no page code in between. The page still
// gets the events of typing, and may take the text from any of them. True if it did, or
// if the text went in here.
const ENTER = `function(text){
  // The caret is in this editor's own content, not in an editor inside it. Selecting in
  // a block of a larger editor moves the focus to that one.
  const own=(n,to)=>{
    for(;n&&n!==to;n=n.parentNode)
      if(n.nodeType===1&&(n.getAttribute('contenteditable')??'false')!=='false')return false
    return n===to}
  const held=()=>{
    const at=document.activeElement,caret=getSelection()
    return (at===this||at?.isContentEditable&&own(this,at))&&own(caret.anchorNode,this)&&own(caret.focusNode,this)}
  const tell=e=>document.activeElement.dispatchEvent(e)
  if(!held())return false
  // Rich editors split typed newlines unpredictably; they all handle a paste.
  if(text.includes('\\n')){
    const data=new DataTransfer()
    data.setData('text/plain',text)
    if(!tell(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true})))return true
    // Some take the caret away and put the text in a moment later. Reading back tells.
    if(!held())return true
  }
  // Deleting nothing could still turn an empty heading into a plain line. Only plain
  // markup around nothing is nothing: a text box or a picture has no text here either,
  // and an element with nothing in it can be an icon.
  if(!text&&!document.activeElement.editContext&&/^[\\u200b\\ufeff]*\\n?$/.test(this.innerText)&&!this.querySelector(':not(p,div,br,span,h1,h2,h3,h4,h5,h6,blockquote,pre,code,a,b,strong,i,em,u,s,font,mark,sub,sup,del,small),[contenteditable=false],:empty:not(p,div,br,h1,h2,h3,h4,h5,h6,blockquote,pre)')&&![...this.querySelectorAll('*')].some(e=>e.shadowRoot))return true
  // The browser sends none of these for execCommand, and some editors rely on them.
  if(!tell(new InputEvent('beforeinput',{inputType:text?'insertText':'deleteContentBackward',data:text||null,targetRanges:[new StaticRange(getSelection().getRangeAt(0))],bubbles:true,cancelable:true,composed:true})))return true
  if(!held())return false
  // Such an editor draws its own text. The browser only tells it what to change.
  const context=document.activeElement.editContext
  if(context){
    const from=Math.min(context.selectionStart,context.selectionEnd)
    const to=Math.max(context.selectionStart,context.selectionEnd)
    const caret=from+text.length
    context.updateText(from,to,text)
    context.updateSelection(caret,caret)
    context.dispatchEvent(new TextUpdateEvent('textupdate',{text,updateRangeStart:from,updateRangeEnd:to,selectionStart:caret,selectionEnd:caret}))
    return true
  }
  if(!text){
    // False if there was nothing to delete. The text is read back either way.
    document.execCommand('delete')
    return true
  }
  const typed=document.createEvent('TextEvent')
  typed.initTextEvent('textInput',true,true,window,text)
  if(!tell(typed))return true
  return held()&&document.execCommand('insertText',false,text)
}`
async function fillEditor(send: Send, backendNodeId: number, text: string) {
  // Its caret cannot be placed or checked there, so nothing is tried.
  if (
    !(await before(
      onNode<boolean>(
        send,
        backendNodeId,
        `function(){return this.getRootNode()===this.ownerDocument}`,
      ),
    ))
  )
    throw new Refused('Editors inside a web component cannot be filled')
  await commit()
  await send('DOM.scrollIntoViewIfNeeded', { backendNodeId })
  const seen = () => onNode<boolean>(send, backendNodeId, IN_SIGHT, [!text], true)
  // One that cannot be seen from the start may be how the page takes its text.
  const visible = await seen()
  // Focus and select the editor's own contents so typing replaces only this field.
  const ready = await onNode<boolean>(
    send,
    backendNodeId,
    `function(){
    this.focus()
    ${FOCUSED}
    const range=document.createRange()
    range.selectNodeContents(this)
    const sel=getSelection()
    sel.removeAllRanges()
    sel.addRange(range)
    globalThis[Symbol.for('things')]=[...this.querySelectorAll('*')].filter(e=>e.shadowRoot||e.matches('${THINGS}'))
    return true
  }`,
  )
  // Taking focus runs the page's own code, so this is no longer a refusal.
  if (!ready) throw Error('Fill failed')
  // From here text may have arrived, so no failure can claim that it did not.
  const done = await (async () => {
    if (!(await onNode<boolean>(send, backendNodeId, ENTER, [text]))) return false
    // Pages draw again, and some replace the editor, a moment after it changes.
    await new Promise((r) => setTimeout(r, 100))
    const has = await onNode<Text | null>(
      send,
      backendNodeId,
      `function(empty){
      if(!this.isConnected||this.ownerDocument!==document||!this.checkVisibility())return null
      if(empty&&globalThis[Symbol.for('things')].some(e=>this.contains(e)))return null
      return ${READ}
    }`,
      [!text],
    )
    if (!has || !filled(text, has)) return false
    if (!visible || (await seen())) return true
    // The page may have scrolled on.
    await send('DOM.scrollIntoViewIfNeeded', { backendNodeId })
    return seen()
  })().catch(() => false)
  if (!done) throw Error('Fill failed')
}
// The components in the documents and roots around this element, and in those they
// hold. A page can have thousands, so no more than these are looked for. Leaving
// common tags to the browser is quicker.
const COMPONENTS = `const components = (t, most) => {
  const tags = ':not(a,b,br,button,div,em,form,i,img,input,label,li,option,p,path,span,strong,svg,td,th,tr,ul)'
  const all = new Set()
  const look = (root) => {
    const found = root.nodeType === 9 ? Document.prototype.querySelectorAll.call(root, tags) : root.querySelectorAll(tags)
    for (const e of found) {
      if (all.size >= most) return
      if (!e.localName.includes('-') || all.has(e)) continue
      all.add(e)
      if (e.shadowRoot) look(e.shadowRoot)
    }
  }
  for (let n = t; n; n = hostOf(n)) look(n.getRootNode())
  return all
}`
// Watch the node's document so a click that changes nothing (a dead Submit)
// is told apart from one that worked. Focus moving onto the clicked element
// doesn't count; navigation, a new tab or any page error counts as a change.
const WATCH = `function () {
  ${HOST}
  ${COMPONENTS}
  const d = this.ownerDocument, found = components(this, 100)
  // Others may be left out, and one of those could show the change.
  if (found.size >= 100) return
  const s = { others: found, n: 0, t: this, f: d.activeElement, u: d.location.href }
  s.c = this.checked; s.v = this.value; s.o = this.open
  s.m = new MutationObserver((r) => { s.n += r.length })
  const all = { subtree: true, childList: true, attributes: true, characterData: true }
  // A component shows its state inside its own root, and may be in another's.
  for (let n = this; n; n = up(n)) s.m.observe(n.getRootNode(), all)
  if (this.shadowRoot) s.m.observe(this.shadowRoot, all)
  // It may also show the change in another one.
  for (const e of s.others) if (e.shadowRoot) s.m.observe(e.shadowRoot, all)
  return s
}`
const SEEN = `function () {
  const t = this.t, d = t.ownerDocument, a = d.activeElement
  ${HOST}
  let own = t.contains(a)
  for (let n = t; a && n && !own; n = hostOf(n)) own = a.contains(n)
  const moved = a !== this.f && !own
  return this.n > 0 || moved || d.location.href !== this.u || !t.isConnected ||
    t.checked !== this.c || t.value !== this.v || t.open !== this.o
}`
// For a frame, the elements holding it are watched too: it may change the page.
async function watch(send: Send, backendNodeId: number, frame?: Frame) {
  const start = { target: page.targetId, tabs: pages.size }
  const nodes = [{ send, backendNodeId }]
  for (let o = frame?.owner; o; o = o.frame.owner)
    nodes.push({ send: home(o.frame), backendNodeId: o.node })
  const seen: { send: Send; objectId: string }[] = []
  // Sent in order and not waited for, as a frame may hang once clicked.
  const stop = () => {
    for (const { send, objectId } of seen)
      send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: 'function(){this.m.disconnect()}',
      })
        .catch(() => {})
    for (const { send } of nodes)
      send('Runtime.releaseObjectGroup', { objectGroup: 'watch' }).catch(
        () => {},
      )
  }
  for (const { send, backendNodeId } of nodes) {
    const objectId = await resolve(send, backendNodeId, 'watch')
      .then(({ object }) =>
        send('Runtime.callFunctionOn', {
          objectId: object.objectId,
          objectGroup: 'watch',
          functionDeclaration: WATCH,
        }),
      )
      .then(({ result }) => result.objectId as string | undefined)
      .catch(() => undefined)
    if (!objectId) return void stop()
    seen.push({ send, objectId })
    // A reference reaches a closed root, so it is watched like the rest. With too
    // much to ask about, or if one goes meanwhile, nothing is said of the effect.
    try {
      // Each costs about 35 µs, on every click.
      const left = { nodes: 500, room: 5e6 }
      const known = new Set<number>()
      const world = await isolated(send)
      let next: number[] = []
      do {
        const roots = await batches(next, (id) => resolve(send, id, 'watch', world))
        const found = await rootsFrom(send, objectId, SEALED, left, 'watch',
          roots.map(({ object }) => ({ objectId: object.objectId })))
        next = [...new Set(found)].filter((id) => !known.has(id))
        for (const id of next) known.add(id)
      } while (next.length)
    } catch {
      return void stop()
    }
  }
  // Poll for up to 2 s; a change ends the wait at once.
  return async (polls = 20) => {
    try {
      const end = Date.now() + polls * 100
      // No last look with too little time left for its answer.
      while (Date.now() < end - 100) {
        if (page.targetId !== start.target || pages.size !== start.tabs)
          return true
        for (const { send, objectId } of seen) {
          const answer = send('Runtime.callFunctionOn', {
            objectId,
            functionDeclaration: SEEN,
            returnByValue: true,
          })
          // Too slow to tell in time, which is not the same as no change.
          const { result } = await within(end - Date.now(), answer)
          if (result.value !== false) return true
        }
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      return false
    } catch {
      return true
    } finally {
      stop()
    }
  }
}
// The document a node is in now. A page can move a node between its frames.
async function documentOf(send: Send, backendNodeId: number) {
  const objectGroup = 'document' + ++asked
  try {
    const { object } = await resolve(send, backendNodeId, objectGroup)
    const { result } = await send('Runtime.callFunctionOn', {
      objectId: object.objectId,
      objectGroup,
      functionDeclaration: 'function(){return this.ownerDocument}',
    })
    const { node } = await send('DOM.describeNode', {
      objectId: result.objectId,
    })
    return node.backendNodeId
  } finally {
    send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => {})
  }
}
// Page script cannot see into a closed shadow root, so a control there would take
// the click unnoticed. Its own reference is the way to it. The browser is asked
// only about elements that can have a root and show none, each by itself.
const MAYBE = `const maybe = (e) => !e.shadowRoot && (e.localName.includes('-') ||
  /^(article|aside|blockquote|body|div|footer|h[1-6]|header|main|nav|p|section|span)$/.test(e.localName))
const ask = (all, nodes, room) => {
  let size = 0
  for (const e of all) for (const a of e.attributes) size += a.name.length + a.value.length
  return all.length > nodes || size > room ? 'much' : Object.assign(all, { size })
}`
// Elements that may have a root script cannot see: in what is watched, around it, in
// other components, or in these closed roots, which are watched from now on.
const SEALED = `function (nodes, room, ...roots) {
  ${MAYBE}
  ${HOST}
  const all = new Set()
  const watch = (root) => {
    this.m.observe(root, { subtree: true, childList: true, attributes: true, characterData: true })
    look(root)
  }
  const look = (root) => {
    for (const e of root.querySelectorAll('*')) {
      if (maybe(e)) all.add(e)
      if (e.shadowRoot) watch(e.shadowRoot)
    }
  }
  roots.forEach(watch)
  if (!roots.length) {
    look(this.t)
    if (this.t.shadowRoot) look(this.t.shadowRoot)
    for (let n = this.t; n; n = up(n)) if (maybe(n)) all.add(n)
    for (const e of this.others) if (maybe(e)) all.add(e)
  }
  return ask([...all], nodes, room)
}`
// What HIT passed on its way from the point to the target.
const PASSED = `function (nodes, room, key) {
  ${MAYBE}
  const kept = globalThis[Symbol.for('passed')], passed = kept?.get(key)
  kept?.delete(key)
  return passed ? ask([...passed].filter(maybe), nodes, room) : 'gone'
}`
// Everything in a closed root, whose drawing cannot be followed from outside.
const WITHIN = `function (nodes, room) {
  ${MAYBE}
  const all = []
  const control = (root) => !!root.querySelector('a,area,button,input,select,textarea,label,summary,iframe,frame,object,embed,audio,video,[role],[onclick],[contenteditable]') ||
    [...root.querySelectorAll('*')].some((e) => {
      if (maybe(e)) all.push(e)
      return e.shadowRoot && control(e.shadowRoot)
    })
  return control(this) ? 'control' : ask(all, nodes, room)
}`
// What one check may still ask about: elements, and characters of attributes.
type Budget = { nodes: number; room: number }
async function closedRoots(
  send: Send,
  id: number,
  fn: string,
  left: Budget,
  key?: number,
) {
  const objectGroup = 'closed' + ++asked
  try {
    const { object } = await resolve(send, id, objectGroup)
    return await rootsFrom(send, object.objectId!, fn, left, objectGroup, [{ value: key }])
  } finally {
    send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => {})
  }
}
// The closed roots of the elements this function gives.
async function rootsFrom(
  send: Send,
  objectId: string,
  fn: string,
  left: Budget,
  objectGroup: string,
  more: { value?: unknown; objectId?: string }[],
) {
  const { result } = await send('Runtime.callFunctionOn', {
    objectId,
    objectGroup,
    functionDeclaration: fn,
    arguments: [{ value: left.nodes }, { value: left.room }, ...more],
  })
  if (result.value === 'control') throw new Refused(COVERED)
  if (result.value === 'much')
    throw new Refused('Too much inside it to check; use something inside it')
  if (result.subtype !== 'array') throw new Refused('Inspect again')
  const { result: items } = await send('Runtime.getProperties', {
    objectId: result.objectId!,
    ownProperties: true,
  })
  const hosts = items.filter((item) => /^\d+$/.test(item.name))
  left.nodes -= hosts.length
  left.room -= items.find((item) => item.name === 'size')!.value!.value
  const nodes = await batches(hosts, (item) =>
    send('DOM.describeNode', { objectId: item.value!.objectId }),
  )
  return nodes.flatMap(({ node }) =>
    (node.shadowRoots ?? [])
      .filter((root) => root.shadowRootType === 'closed')
      .map((root) => root.backendNodeId),
  )
}
// For the point that the HIT with this key found.
async function refuseSealed(send: Send, backendNodeId: number, key: number) {
  const left = { nodes: 2000, room: 5e6 }
  const roots = await closedRoots(send, backendNodeId, PASSED, left, key)
  for (let id = roots.pop(); id; id = roots.pop())
    roots.push(...(await closedRoots(send, id, WITHIN, left)))
}
// Where a frame's node shows on the page. Each document proves its own step, so
// even a frame that lies about itself is only ever clicked inside its element.
async function locate(send: Send, backendNodeId: number, frame: Frame) {
  const key = ++asked
  let at = found(await onNode(send, backendNodeId, HIT, [0, 0, 0, 0, key]))
  await refuseSealed(send, backendNodeId, key)
  // Its place counts only from the frame it was listed in.
  if ((await documentOf(send, backendNodeId)) !== frame.doc)
    throw new Refused('Inspect again')
  for (let o = frame.owner; o; o = o.frame.owner) {
    const { model } = await o.frame.send('DOM.getBoxModel', {
      backendNodeId: o.node,
    })
    const q = model.content
    // Scaling is followed. Anything not upright is refused, not guessed at.
    const upright = [q[1] - q[3], q[2] - q[4], q[5] - q[7], q[6] - q[0]]
    if (upright.some((d) => Math.abs(d) > 0.1) || q[0] > q[2] || q[1] > q[5])
      throw new Refused('Its frame is rotated or skewed')
    at = found(await onNode(home(o.frame), o.node, HIT, at))
  }
  return { x: at[0], y: at[1] }
}
// Scrolling crosses processes, so wait until the same place is found twice.
async function settle(
  send: Send,
  backendNodeId: number,
  frame: Frame,
  patient: boolean,
) {
  let last: Awaited<ReturnType<typeof locate>> | undefined
  let problem = new Refused('Its frame is still moving')
  const end = Date.now() + 2000
  for (let i = 0; i < 12 && Date.now() < end; i++) {
    if (i) await new Promise((resolve) => setTimeout(resolve, 50))
    try {
      const at = await within(1000, locate(send, backendNodeId, frame))
      if (at.x === last?.x && at.y === last.y) return at
      last = at
    } catch (e) {
      // Not scrolled to yet, so waiting will not bring it into view.
      if (e instanceof Away && !patient) throw e
      last = undefined
      problem =
        e instanceof Refused
          ? e
          : new Refused('Could not check what is under it')
    }
  }
  throw problem
}
// Where a node of the page itself is clicked: the very point tested, in the
// page's own viewport, the space input lands in. A label or icon inside a button
// is a valid hit. An overlapping sibling isn't.
async function place(send: Send, backendNodeId: number) {
  await before(send('DOM.getBoxModel', { backendNodeId }), 'Not visible')
  const key = ++asked
  const hit = await before(
    // Moved into a frame, its place would no longer be the page's.
    onNode<Hit | 'away' | null | false>(
      send,
      backendNodeId,
      `function(key){return window===window.top&&this.ownerDocument===document&&(${HIT}).call(this,0,0,0,0,key)}`,
      [key],
    ),
    'Could not check what is under it',
  )
  if (hit === false) throw new Refused('Inspect again')
  const [x, y] = found(hit)
  await before(
    refuseSealed(send, backendNodeId, key),
    'Could not check what is under it')
  return { x, y }
}
// Click the centre of a node, refusing before input if something else covers it.
// A node in view is tested untouched, so a failure there is Refused. One out of
// view is scrolled to only after dispatch, as scrolling runs the page's handlers.
// Asking takes a moment, so the place is tested again before the click.
async function click(
  send: Send,
  backendNodeId: number,
  input: Send,
  frame?: Frame,
) {
  const find = (patient: boolean) =>
    frame
      ? settle(send, backendNodeId, frame, patient)
      : place(send, backendNodeId)
  const seen = await find(false).catch((e) => {
    if (!(e instanceof Away)) throw e
  })
  if (seen && using) await avoid(() => clear(input, seen.x, seen.y))
  await commit()
  if (!seen) await send('DOM.scrollIntoViewIfNeeded', { backendNodeId })
  // Looking for what must not be clicked can take a while, if a frame is slow.
  // So the place must be the same after it.
  let at = await find(true)
  for (let i = 0; using; i++) {
    const { x, y } = at
    const shown = await clear(input, x, y)
    at = await find(true)
    if (at.x === x && at.y === y) return strike(input, x, y, shown)
    if (i === 3) throw new Refused('It is still moving')
  }
  await strike(input, at.x, at.y)
}
const KINDS = `['text','textarea','email','tel','search','url','password','number','date','month','time','week','datetime-local']`
// Some fields empty themselves of a value they cannot hold, such as a date in
// another format, and a field of one line joins the lines it is given. Tried on
// a field that is not in the page.
const TAKES = `(field,value)=>{
       if(!value||field.localName!=='input')return true
       if(/[\\r\\n]/.test(value))return false
       const trial=document.createElementNS('http://www.w3.org/1999/xhtml','input')
       trial.type=field.type
       trial.value=value
       return !!trial.value
     }`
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
     if(!this.isConnected||this.matches(':disabled'))return 'Field is disabled'
     const matches=Array.from(this.options).filter(o=>o.label===label&&!o.matches(':disabled'))
     if(matches.length!==1)return 'No single option labelled '+JSON.stringify(label)+'. Options: '+JSON.stringify(Array.from(this.options,o=>o.label).slice(0,50))
     globalThis[Symbol.for('picked')]=matches[0]
     globalThis[Symbol.for('form')]=this.form
     return ''
   }`
      : `function(value){
     if(!this.isConnected||this.matches(':disabled')||this.readOnly)return 'Field is disabled or read-only'
     if(!${KINDS}.includes(this.type))return 'Unsupported field type '+this.type
     if(!this.getClientRects().length)return 'Field is not visible'
     const like={date:'2026-12-31',time:'13:45',month:'2026-12',week:'2026-W53','datetime-local':'2026-12-31T13:45',number:'1200.5'}[this.type]
     if(!(${TAKES})(this,value))return like?'A '+this.type+' field takes a value like '+like:/[\\r\\n]/.test(value)?'This field holds a single line. Fill it with text that has no line breaks':'That text would leave the field empty'
     globalThis[Symbol.for('form')]=this.form
     return ''
   }`,
    [a.text],
  )
  // It can quote the page's option labels, so mask it like the tree.
  if (problem)
    throw Object.assign(new Refused(mask(problem)), { quotes: true })
  await commit()
  await send('DOM.scrollIntoViewIfNeeded', { backendNodeId })
  // Keep focus, selection and input on the same element. No caller-provided code.
  const done = await onNode<boolean>(
    send,
    backendNodeId,
    a.op === 'select'
      ? `function(label){
     const form=globalThis[Symbol.for('form')]
     if(!this.isConnected||this.ownerDocument!==document||this.matches(':disabled')||this.form!==form)return false
     // Scrolling to it may have changed the choices.
     const matches=Array.from(this.options).filter(o=>o.label===label&&!o.matches(':disabled'))
     const match=matches[0]
     if(matches.length!==1||match!==globalThis[Symbol.for('picked')])return false
     this.selectedIndex=match.index
     // The page may move or replace the field, or change the choices, in answer.
     const holds=()=>this.isConnected&&this.ownerDocument===document&&this.form===form&&this.options.item(this.selectedIndex)===match&&match.label===label&&!match.matches(':disabled')&&!this.matches(':disabled')
     this.dispatchEvent(new Event('input',{bubbles:true}))
     if(!holds())return false
     this.dispatchEvent(new Event('change',{bubbles:true}))
     return holds()
   }`
      : `function(value){
     const form=globalThis[Symbol.for('form')]
     const here=()=>this.isConnected&&this.ownerDocument===document&&this.form===form&&!this.matches(':disabled')
     if(!here())return false
     this.focus()
     // Inside a component, the page itself sees only the component as focused.
     // Focus runs the page's handlers, which may move or lock it, or change its type.
     if(!here()||this.getRootNode().activeElement!==this||this.readOnly||!${KINDS}.includes(this.type)||!(${TAKES})(this,value))return false
     const proto=this.localName==='input'?HTMLInputElement.prototype:HTMLTextAreaElement.prototype
     Object.getOwnPropertyDescriptor(proto,'value').set.call(this,value)
     this.dispatchEvent(new Event('input',{bubbles:true,composed:true}))
     // The page may move it or put another field in its place.
     // One it cleared is not sent on. One it only reformats is.
     if(!here()||(value&&!this.value))return false
     this.dispatchEvent(new Event('change',{bubbles:true}))
     return here()&&this.value===value
   }`,
    [a.text],
  )
  if (!done) throw Error('Fill failed')
}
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
const darwin = borrowed ? borrowed.mac : process.platform === 'darwin'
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
  // Enter presses the button that has the focus.
  const shown = using && (await avoid(() => unfocused(send, a.key === 'Enter')))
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
  if (m === (darwin ? 4 : 2) && (code === 'KeyC' || code === 'KeyX')) {
    // Reading the selection can run the page's code.
    await commit()
    ;({
      result: { value: copied },
    } = await send('Runtime.evaluate', {
      expression: `(()=>{const a=document.activeElement
      if(a?.type==='password')return''
      return typeof a?.value==='string'&&typeof a.selectionStart==='number'?a.value.slice(a.selectionStart,a.selectionEnd):String(getSelection())})()`,
      returnByValue: true,
    }))
  }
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
  if (shown) tried.count(shown.site, shown.kind)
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
async function operate(a: DriverAction, human: boolean) {
  if (a.op === 'tab') {
    const key = [...pages.keys()][a.index]
    if (!key) throw new Refused('Unknown tab')
    if (!human && !web(pages.get(key)!)) throw new Refused(NOT_WEB)
    if (about) about.url = pages.get(key)
    await commit()
    if (key !== page.targetId) await activate(key, false)
    return
  }
  if (a.op === 'close') {
    const keys = [...pages.keys()]
    const key = keys[a.index]
    if (!key) throw new Refused('Unknown tab')
    if (keys.length === 1) throw new Refused('Keep one tab')
    if (!human && !web(pages.get(key)!)) throw new Refused(NOT_WEB)
    if (about) about.url = pages.get(key)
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
  if (dialog === id && a.op !== 'inspect') throw new Refused(OPEN)
  if (!human && a.op !== 'inspect') await webOnly((using = send))
  if (human && a.op === 'device_approval') return documentCheck(send, a.op)
  if (human && a.op === 'check_resume' && autoURL)
    return documentCheck(send, a.op, a.final === true)
  if (
    human &&
    !['point', 'key', 'text', 'scroll', 'goto', 'back'].includes(a.op)
  )
    throw Error('Viewer operation')
  // A person is at it, so an agent's earlier tries no longer count.
  if (human && ['point', 'key', 'text'].includes(a.op)) tried.passed(asking())
  if (a.op === 'inspect')
    try {
      await webOnly(send)
      const seen = await inspect(send, a.offset)
      // It may have moved to another kind of page while it was read.
      await webOnly(send)
      return seen
    } catch (e) {
      if (!(e instanceof Refused) || ![NOT_WEB, OPEN].includes(e.message)) throw e
      // The tabs alone, so the agent can switch to one it may use.
      refs.clear()
      return { tree: e.message + '\n', tabs: await tabNames(), truncated: false, offset: a.offset }
    }
  if (a.op === 'screenshot') {
    // Checked before and after the capture, so the frame falls between two
    // clean reads; only the site's own script could show the password in
    // between, and that script can read the field anyway (SECURITY.md).
    const visible = new Refused(
      'A password you filled is still in the page, or a frame could not be checked for it. Submit or leave the page, then take a screenshot',
    )
    if (await exposed(send)) throw visible
    const before = judged ? await frames(send, id) : undefined
    const { data } = await send('Page.captureScreenshot', {
      format: 'jpeg',
      quality: 72,
    })
    if (await exposed(send)) throw visible
    await webOnly(send)
    if (before) {
      // Which frames are in view cannot be told, so every one counts.
      const after = await frames(send, id)
      if (
        !before.whole ||
        !after.whole ||
        documents(before.all) !== documents(after.all)
      )
        throw new Refused('A frame changed or did not answer. Take it again')
      await readable(after.all.map((f) => ({ site: siteIn(f), needed: true })))
    }
    return { image: data }
  }
  if (a.op === 'goto' && !/^https?:$/.test(URL.parse(a.url)?.protocol ?? ''))
    throw new Refused('Invalid URL')
  if (a.op === 'goto') {
    await commit()
    if (!human) goto = { url: bare(new URL(a.url).href), asked: new Set() }
    leaving = true
    try {
      // A page can open a dialog as it loads, and never finish loading.
      return await Promise.race([
        navigate(events, send, id, a.url),
        new Promise<void>((resolve) => (interrupt = resolve)),
      ])
    } finally {
      goto = undefined
      leaving = false
    }
  }
  if (a.op === 'back') {
    const { currentIndex, entries } = await send('Page.getNavigationHistory')
    if (about && currentIndex > 0) about.url = entries[currentIndex - 1].url
    await commit()
    if (currentIndex > 0) {
      leaving = true
      try {
        await send('Page.navigateToHistoryEntry', {
          entryId: entries[currentIndex - 1].id,
        })
        // That is answered before the page asks whether to leave it. The page
        // answers this only once it has.
        await within(1000, send('Page.getFrameTree')).catch(() => {})
      } finally {
        leaving = false
      }
    }
    return
  }
  if (a.op === 'key' || a.op === 'text') look(send, page.targetId)
  if (a.op === 'key') return press(send, a)
  if (a.op === 'text') {
    const shown = human ? undefined : await avoid(() => unfocused(send, true))
    await commit()
    if (shown) tried.count(shown.site, shown.kind)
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
  const { own, backendNodeId, frame } = await target(send, a.selector)
  look(own, frame?.id ?? page.targetId, backendNodeId)
  // Where a click lands is looked at again before it is sent (point).
  const shown = frame && checkIn(frame)
  if (shown) mayTry(shown)
  if (a.op === 'password') return password(own, backendNodeId, a, !!frame)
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
    // Checked after the wait, in which the page can move it to another document.
    if (
      !(await onNode<boolean>(
        own,
        backendNodeId,
        `function(){return this.isConnected&&this.ownerDocument===document&&this.type==='file'&&!this.matches(':disabled')}`,
      ))
    )
      throw new Refused('Expected a file input')
    await commit()
    await own('DOM.setFileInputFiles', { backendNodeId, files: [path] })
    return
  }
  // Nothing scrolls before dispatch: each path below asks first.
  if (a.op === 'fill' || a.op === 'select') {
    const { node } = await before(
      own('DOM.describeNode', { backendNodeId }),
    )
    if (a.op === 'select' && node.localName !== 'select')
      throw new Refused('Expected a select')
    if (a.op === 'fill' && !['input', 'textarea'].includes(node.localName)) {
      if (await before(editable(own, backendNodeId, !!frame)))
        return fillEditor(own, backendNodeId, a.text)
      // Finding the editor a cell opens would be a guess, and the text replaces
      // all that is in it. So the agent looks first and names it itself.
      throw new Refused(
        'Expected a text field. If this is a cell that opens one, inspect, click it and inspect again. Its editor should be marked focused. Check that it is the right one, then fill it. That replaces all its text. For several cells, a script can do these steps if you have run_workflow',
      )
    }
    try {
      return await fillField(own, backendNodeId, a)
    } finally {
      if (shown && committed) tried.count(shown.site, shown.kind)
    }
  }
  const changed = await watch(own, backendNodeId, frame)
  try {
    await click(own, backendNodeId, send, frame)
  } catch (e) {
    await changed?.(0)
    throw e
  }
  if (changed && !(await changed())) return { effect: 'none' }
}
// Without the extension, as in a browser that takes none, sites find no
// passkey and the rest works.
if (webauthn)
  passkeys = await Promise.race([
    webauthn.ready.then(() => true),
    new Promise<boolean>((done) => setTimeout(done, 10000, false).unref()),
  ])
// Before any page is asked for, as a page keeps what it was loaded with.
if (holding && !(await holding.ready))
  process.stderr.write('policy: WebRTC and WebTransport may not be stopped in this browser\n')
const queued = early
early = undefined
emit({
  protocol: 1,
  passkeys,
  dispatch: true,
  guard: true,
  // A person's login never leaves this host for a browser elsewhere.
  logins: !backend,
  keys: [
    ...Object.keys(virtual).filter((key) => agentKeys.test(key)),
    ...Array.from({ length: 12 }, (_, i) => `F${i + 1}`),
  ],
  engine,
  visible,
  // Whether a person can be shown the page.
  viewer: !borrowed || borrowed.supports.viewer,
  operations: [
    'tab',
    'close',
    'select',
    // Not into a browser someone else runs.
    ...(borrowed ? [] : ['password']),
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
queued?.forEach(emit)
browser.ready()
// A start that fails soon after this is still a failed one.
if (borrowed) setTimeout(borrowed.steady, 10000).unref()
// Lines are read while an action runs, so the core's answer to `dispatch`
// reaches commit(); actions still run one at a time, in order.
let queue = Promise.resolve()
let signing = Promise.resolve()
// Nothing may print a line that fails, as one can hold a login: Node would.
const heard = (async () => {
  for await (const line of lines(process.stdin)) received(line)
})().catch(fail)
function received(line: string) {
  const msg = JSON.parse(line)
  if (msg.read !== undefined) {
    reading?.(msg)
    return
  }
  if (msg.request !== undefined) {
    requests.answer(msg)
    return
  }
  // Not an action: the core asks while no agent may act (src/sync.rs), and a
  // person's input need not wait for it.
  if (msg.login !== undefined) {
    signing = signing.then(async () => {
      const run = () => hidden.run(msg.login)
      emit({ login: await (msg.login.op === 'load' ? written.during(run) : run()) })
    })
    signing.catch(fail)
    return
  }
  if (msg.guard !== undefined) {
    // Its tabs would outlive a lost connection, and run on unchecked. A new
    // start makes ones that do not (setPolicy refuses this earlier).
    if (msg.guard.on && borrowed && !borrowed.policed) {
      if (!closed) process.stderr.write('The action policy was switched on, which this browser needs a new start for\n')
      return void quit()
    }
    requests.set(msg.guard)
    void sync()
    return
  }
  if (msg.passkey !== undefined) {
    void webauthn?.answer(msg.passkey)
    return
  }
  if (msg.dispatch !== undefined) {
    answers.get(msg.dispatch)?.(msg)
    return
  }
  // A stream change waits for the action before it, so a takeover never
  // streams a tab the action is about to leave (and `page` is read then).
  // In the same epoch only who is looking changed, so that need not wait, and
  // goes after any still held.
  if (msg.stream !== undefined) {
    const change = changes.add(msg, waiting)
    if (change) queue = queue.then(change).catch(fail)
    return
  }
  queue = queue.then(() => act(msg)).catch(fail)
}
// An action that throws past its own handling would leave every later one
// unrun; exit instead, as the old loop did, so the core sees the driver die.
function fail(error: unknown) {
  console.error('Driver failed:', error instanceof Error ? error.name : 'error')
  // Its cause can be a lost connection, which is seen to elsewhere. One that
  // went silent is not known to be lost until it is asked.
  void Promise.resolve(!closed && !away && borrowed && borrowed.check()).then(() => {
    if (!closed && !away) quit()
  })
}
// Page text in an action's answer needs what a read of the page needs.
async function quoted() {
  const { all } = await frames(active, id)
  await readable(all.map((f) => ({ site: siteIn(f), needed: !f.owner })))
}
async function act(msg: {
  action: DriverAction
  human: boolean
  operation?: string
  judged?: boolean
}) {
  operation = typeof msg.operation === 'string' ? msg.operation : undefined
  judged = msg.judged === true
  committed = false
  about = operation ? { action: msg.action } : undefined
  const before = agents
  agents = !msg.human
  // An agent's next action ends what its last one covered.
  if (operation) requests.cover(page.targetId)
  try {
    if (away)
      await within(5000, away).catch(() => {
        throw new Refused('The connection to the browser was lost. Try again in a moment')
      })
    await intercepting
    if (agents) await touch(page.targetId)
    // A person had it, and what they left open is still there.
    if (agents && !before) watching.used(page.targetId)
    const result = await operate(msg.action, msg.human)
    if (dialog && !['inspect', 'tab', 'close'].includes(msg.action.op))
      throw Error('Dialog open')
    // An action that touched nothing still asks, so its success is recorded
    // only while the agent holds control.
    await commit()
    // Copied text is the page's.
    if (judged && result && 'copied' in result) await quoted()
    emit({ result: { ...result, ...(agents && told.size && { effect: telling() }) } })
  } catch (caught) {
    let error = caught
    if (judged && error instanceof Refused && error.quotes)
      await quoted().catch(() => {
        error = new Refused('The page did not accept that')
      })
    // After commit, input may have reached the page: never a refusal, but
    // the reason still helps (a node found covered once scrolled to).
    emit(
      !(error instanceof Refused)
        ? { error: true, reason: dialog ? OPEN : judged ? requests.stopped() : undefined }
        : committed
          ? { error: true, reason: error.message }
          : { error: true, refused: error.message },
    )
  } finally {
    operation = undefined
    using = undefined
    about = undefined
    // One in a tab that was not reached stops nothing here.
    if (dialog !== id) dialog = undefined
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
await heard
closed = true
for (const answer of answers.values()) answer({})
reading?.({ read: null })
await queue
await signing
await spoken
process.exitCode = await finish()
