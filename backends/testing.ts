// A disposable Chrome that Relay borrows over its CDP WebSocket, reached
// through a proxy that records what Relay sends, can answer for the browser
// and can cut the connection. For tests only.
import type { TestContext } from 'node:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import WebSocket, { WebSocketServer } from 'ws'
import { chrome } from '../probes.js'
import { connect, webSocketTransport } from '../transport.js'
import type { Memory } from './attach.js'

export const TOKEN = 'secret-token'

export async function borrowed(t: TestContext) {
  const profile = mkdtempSync('/tmp/br-borrowed-')
  const child = spawn(
    chrome,
    [
      '--headless',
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
// `delay` is how long a message takes each way, in milliseconds.
export async function proxy(t: TestContext, target: string, delay = 0) {
  const late = (work: () => void) => (delay ? void setTimeout(work, delay) : work())
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const links = new Set<WebSocket>()
  const state = {
    url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/?key=${TOKEN}`,
    sent: [] as Packet[],
    // Answers in the browser's place: a reply, or 'hold' for silence.
    answer: (_: Packet): object | 'hold' | undefined => undefined,
    // What to wait for before a message goes on to the browser.
    wait: (_: Packet): Promise<void> | undefined => undefined,
    // What to wait for before a message of the browser's goes on, and all after it.
    keep: (_: string): Promise<void> | undefined => undefined,
    // Told each message of the browser's.
    hear: (_: string) => {},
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
      const text = data.toString()
      state.hear(text)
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
