// A disposable Chrome that Relay borrows over its CDP WebSocket, reached
// through a proxy that records what Relay sends, can answer for the browser
// and can cut the connection. For tests only.
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import WebSocket, { WebSocketServer } from 'ws'
import { guard, type PausedRequest, type Sockets, type Verdict } from '../fetch.js'
import { chrome, until } from '../probes.js'
import { connect, webSocketTransport } from '../transport.js'
import { attachBrowser, type Memory, type Source } from './attach.js'

export const TOKEN = 'secret-token'

// As a person's is, with the back/forward cache on. The action policy needs it off.
export async function borrowed(t: TestContext, { cache = true } = {}) {
  const profile = mkdtempSync('/tmp/br-borrowed-')
  const child = spawn(
    chrome,
    [
      '--headless',
      ...(cache ? [] : ['--disable-back-forward-cache']),
      '--no-first-run',
      '--remote-debugging-port=0',
      process.platform === 'darwin'
        ? '--use-mock-keychain'
        : '--password-store=basic',
      '--user-data-dir=' + profile,
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  )
  const exited = once(child, 'exit')
  t.after(async () => {
    child.kill()
    await exited
    rmSync(profile, { recursive: true, force: true, maxRetries: 5 })
  })
  const url = await new Promise<string>((resolve, reject) => {
    let text = ''
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      text += chunk
      const found = /ws:\/\/\S+/.exec(text)
      if (found) resolve(found[0])
    })
    exited.then(() => reject(Error('Chrome exited: ' + text)))
  })
  // The browser's owner, on a connection of their own.
  const transport = await webSocketTransport(url)
  const { session } = connect(transport, () => {})
  t.after(() => transport.close())
  return { url, child, owner: session(), session }
}

export type Packet = { id: number; method: string; params?: any; sessionId?: string }
// `delay` is how long a message takes each way, in milliseconds. It can be changed.
export async function proxy(t: TestContext, target: string, delay = 0) {
  const late = (work: () => void) => (state.delay ? void setTimeout(work, state.delay) : work())
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const links = new Set<WebSocket>()
  const state = {
    url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/?key=${TOKEN}`,
    delay,
    sent: [] as Packet[],
    // Answers in the browser's place: a reply, or 'hold' for silence.
    answer: (_: Packet): object | 'hold' | undefined => undefined,
    // What to wait for before a message goes on to the browser.
    wait: (_: Packet): Promise<void> | undefined => undefined,
    // What to wait for before a message of the browser's goes on, and all after it.
    keep: (_: string): Promise<void> | undefined => undefined,
    // Told each message of the browser's. What it returns goes on in its place.
    hear: (_: string): string | void => {},
    open: () => links.size,
    // The URL of each connection, as it was asked for.
    urls: [] as string[],
    down: false,
    // Reads nothing more, so a close goes unheard. say() speaks on these.
    stall() {
      for (const link of links) link.pause()
    },
    say(packet: object) {
      for (const link of links)
        if (link.isPaused) link.send(JSON.stringify(packet))
    },
    cut() {
      for (const link of links) link.terminate()
    },
    cutLast: () => [...links].at(-1)?.terminate(),
    count: (method: string) =>
      state.sent.filter((p) => p.method === method).length,
  }
  server.on('connection', (near, req) => {
    state.urls.push(req.url!)
    if (state.down) return near.terminate()
    const far = new WebSocket(target)
    const early: string[] = []
    let kept: Promise<void> | undefined
    links.add(near)
    near.on('message', (data) => {
      const text = data.toString()
      const packet: Packet = JSON.parse(text)
      state.sent.push(packet)
      const reply = state.answer(packet)
      if (reply === 'hold') return
      if (reply)
        near.send(
          JSON.stringify({ id: packet.id, sessionId: packet.sessionId, ...reply }),
        )
      else {
        const go = () =>
          late(() => {
            if (far.readyState === WebSocket.OPEN) far.send(text)
            else early.push(text)
          })
        const first = state.wait(packet)
        if (first) void first.then(go)
        else go()
      }
    })
    far.on('open', () => early.splice(0).forEach((text) => far.send(text)))
    far.on('message', (data) => {
      let text = data.toString()
      text = state.hear(text) ?? text
      const first = state.keep(text)
      if (first || kept) {
        const now = (kept = Promise.all([kept, first]).then(() => {
          near.send(text)
          if (kept === now) kept = undefined
        }))
      } else late(() => near.send(text))
    })
    far.on('error', () => near.terminate())
    far.on('close', () => near.terminate())
    near.on('error', () => {})
    near.on('close', () => {
      links.delete(near)
      far.terminate()
    })
  })
  t.after(() => {
    state.cut()
    server.close()
  })
  return state
}
export function memory(saved?: string): Memory & { saved?: string } {
  return {
    saved,
    read() {
      return this.saved
    },
    write(context) {
      this.saved = context
    },
  }
}

export function source(url: string) {
  const s = { url: async () => url, released: 0, release: async () => void s.released++ }
  return s satisfies Source
}

// Chrome starts service workers of its own in each new context, a little later.
export const pages = async (b: Awaited<ReturnType<typeof attachBrowser>>) =>
  (await b.root('Target.getTargets')).targetInfos.filter((t) => t.type === 'page')
export const value = async (send: any, expression: string) =>
  (await send('Runtime.evaluate', { expression, returnByValue: true, userGesture: true }))
    .result.value
// Until a tab shows its page, what a test runs in it can meet the blank one it
// started on, or fail as that goes. The server hears of the page before then.
export const loaded = (send: any, path: string) =>
  until(
    () => value(send, `document.readyState+location.pathname`).then((at) => at === 'complete' + path, () => false),
    path,
    5000,
  )

// Two connections to one browser, each with its own delay, and what guards on both.
export async function pair(t: TestContext, url: string, [near, far]: number[], judge: (r: PausedRequest) => Promise<Verdict>, stops = (): Sockets => ({ except: [] })) {
  const wire = await proxy(t, url, near)
  const other = await proxy(t, url, far)
  const from = source(wire.url)
  const b = await attachBrowser(from, memory(), { policed: true, patience: 0 })
  from.url = async () => other.url
  let back: Promise<number> | undefined
  b.onLost((promise) => (back = promise))
  await b.spare(() => {}, stops)
  const held = await guard(b, undefined, undefined, stops, judge)
  const [{ targetId }] = await pages(b)
  const send = b.session(await b.attach(targetId))
  return { b, wire, other, held, send, lost: () => back }
}

// A person's page that can start workers whose scripts take `slow` ms to come, or come
// only with load() where that is Infinity, and what
// has run there. `attached` is how many of the person's targets have more than the test's
// own session, which is on the page.
export async function person(t: TestContext, slow = 0, { cache = false } = {}) {
  const waiting: (() => void)[] = []
  const { url, owner, session } = await borrowed(t, { cache })
  const ran: string[] = []
  const server = createServer((req, res) => {
    const path = req.url!
    if (path.startsWith('/ran-')) ran.push(path.slice(5))
    const script = path.endsWith('.js')
    res.writeHead(200, { 'content-type': script ? 'text/javascript' : 'text/html' })
    const end = () => res.end(script ? `fetch('/ran-${path.slice(1, -3)}')` : '<title>Theirs</title>')
    if (script && slow === Infinity) waiting.push(end)
    else setTimeout(end, script ? slow : 0)
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
  const { targetId } = await owner('Target.createTarget', { url: at })
  const theirs = session((await owner('Target.attachToTarget', { targetId, flatten: true })).sessionId)
  await loaded(theirs, '/')
  const attached = async () =>
    (await owner('Target.getTargets')).targetInfos.filter((x) => x.attached && x.targetId !== targetId && x.url.startsWith(at)).length
  return {
    url,
    owner,
    theirs,
    at,
    attached,
    start: () => value(theirs, `globalThis.kept=[new SharedWorker('/shared.js'),new Worker('/own.js')];void navigator.serviceWorker.register('/service.js')`),
    // All of them have, and nothing of Relay's is left on one.
    ran: async () => {
      await until(async () => ['shared', 'own', 'service'].every((name) => ran.includes(name)), 'each to run', (slow === Infinity ? 0 : slow) + 10000)
      await until(async () => !(await attached()), 'each to be let go', 5000)
    },
    count: (name: string) => new Set(ran.filter((x) => x.startsWith(name + '-'))).size,
    load: () => waiting.splice(0).forEach((end) => end()),
  }
}
export const seen = (wire: Awaited<ReturnType<typeof proxy>>, name: string) => {
  let ids: string[] = []
  wire.hear = (text) => {
    const { method, params } = JSON.parse(text)
    if (method === 'Target.attachedToTarget' && params.targetInfo.url.endsWith(name)) ids.push(params.sessionId)
  }
  return () => ids
}

// What is not Relay's is only ever told to run.
export const untouched = (wires: Awaited<ReturnType<typeof proxy>>[], ids: string[]) => {
  for (const wire of wires) for (const p of wire.sent) assert.ok(!ids.includes(p.sessionId!) || p.method === 'Runtime.runIfWaitingForDebugger', p.method)
}
