// The way in for a person's browser extension (SEAM C2): two more addresses on
// the viewer's server, `/pair` and `/sync`. This passes lines on and reads
// none: the core (src/sync.rs) checks who sent each and decides on it, and
// logins are encrypted to it.
import type { IncomingMessage } from 'node:http'
import { connect } from 'node:net'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import { type WebSocket, WebSocketServer } from 'ws'

// One line is one message of at most 1 MiB (SEAM Wire).
const LINE = 1024 * 1024
const CLIENTS = 8
// The start of an answer the core gives only to a paired device.
const KNOWN = Buffer.from('{"reply":')

/** Takes an upgrade to `/pair` or `/sync`, or says it is for neither. */
export function bridge(dir: string) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: LINE })
  // Those not yet known to be a paired device's, oldest first. They never keep
  // one out that is.
  const unknown = new Set<WebSocket>()
  return {
    clients: wss.clients,
    take(req: IncomingMessage, stream: Duplex, head: Buffer, known: boolean) {
      const what = /^\/(pair|sync)$/.exec(req.url ?? '')?.[1]
      if (!what) return false
      // Chrome names an extension this way, and no web page can.
      const extension = /^chrome-extension:\/\/[a-p]{32}$/.test(
        req.headers.origin ?? '',
      )
      if (
        !known ||
        !extension ||
        wss.clients.size - unknown.size >= CLIENTS ||
        wss.clients.size >= 2 * CLIENTS
      ) {
        stream.destroy()
        return true
      }
      if (wss.clients.size >= CLIENTS) {
        const [oldest] = unknown
        if (oldest) {
          unknown.delete(oldest)
          oldest.terminate()
        }
      }
      wss.handleUpgrade(req, stream, head, (ws) => {
        ws.on('error', () => ws.terminate())
        unknown.add(ws)
        ws.on('close', () => unknown.delete(ws))
        const core = connect(join(dir, 'sync.sock'))
        core.write(what + '\n')
        let rest: Buffer[] = [],
          size = 0
        core.on('data', (data) => {
          let from = 0
          for (;;) {
            const end = data.indexOf(10, from)
            const part = data.subarray(from, end < 0 ? undefined : end)
            rest.push(part)
            size += part.length
            if (size > LINE) return void core.destroy()
            if (end < 0) return
            const line = Buffer.concat(rest)
            if (line.subarray(0, KNOWN.length).equals(KNOWN)) unknown.delete(ws)
            if (ws.readyState === 1) ws.send(line, { binary: false })
            rest = []
            size = 0
            from = end + 1
          }
        })
        core.on('error', () => core.destroy())
        core.on('close', () => {
          // It keeps nobody out while it takes its time to go.
          if (wss.clients.has(ws)) unknown.add(ws)
          ws.close()
        })
        ws.on('close', () => core.destroy())
        ws.on('message', (data: Buffer, binary) => {
          if (binary || data.includes(10)) return ws.terminate()
          // One that does not wait for its answers waits here.
          if (!core.write(Buffer.concat([data, Buffer.of(10)]))) {
            ws.pause()
            core.once('drain', () => ws.resume())
          }
        })
        let alive = true
        ws.on('pong', () => (alive = true))
        const ping = setInterval(() => {
          if (!alive) return ws.terminate()
          alive = false
          ws.ping()
        }, 20000)
        ws.on('close', () => clearInterval(ping))
      })
      return true
    },
  }
}
