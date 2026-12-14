import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { WebSocketServer } from 'ws'
import { socket } from './client.js'

export async function viewer(
  path: string,
  onIdle?: () => void,
  { origin, port = 0 }: { origin?: string; port?: number } = {},
) {
  if (
    origin &&
    (!origin.startsWith('https://') ||
      new URL(origin).origin !== origin ||
      !port)
  )
    throw Error('Pairing needs an exact HTTPS origin and loopback port')
  let invite: { value: string; expires: number } | undefined,
    guest: string | undefined,
    paired: import('ws').WebSocket | undefined
  function revoke() {
    invite = guest = undefined
    paired?.terminate()
    paired = undefined
  }
  function channel(req: import('node:http').IncomingMessage) {
    if (req.url !== '/') return
    if (req.headers.host === host) return 'http://' + host
    if (origin && req.headers.host === new URL(origin).host) return origin
  }
  let idle: NodeJS.Timeout | undefined
  function armIdle(ms: number) {
    if (onIdle) {
      clearTimeout(idle)
      idle = setTimeout(onIdle, ms)
    }
  }
  armIdle(60000)
  const token = randomBytes(32).toString('hex')
  const script = readFileSync(new URL('viewer.js', import.meta.url), 'utf8')
  const html = readFileSync(
    new URL('viewer.html', import.meta.url),
    'utf8',
  ).replace('<!--viewer-->', () => script)
  const server = createServer((req, res) => {
    const address = channel(req)
    if (!address) return res.writeHead(404).end()
    res
      .writeHead(200, {
        'Content-Type': 'text/html; charset=UTF-8',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy':
          "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src blob: data:; connect-src " +
          address.replace(/^http/, 'ws') +
          "; frame-ancestors 'none'; base-uri 'none'",
      })
      .end(html)
  })
  const wss = new WebSocketServer({ noServer: true, maxPayload: 65536 })
  server.on('upgrade', (req, stream, head) => {
    const address = channel(req)
    if (!address || req.headers.origin !== address || wss.clients.size >= 16)
      return stream.destroy()
    wss.handleUpgrade(req, stream, head, (ws) => {
      ws.on('error', () => ws.terminate())
      const auth = setTimeout(() => ws.terminate(), 5000)
      ws.once('message', (raw) => {
        clearTimeout(auth)
        const local = address !== origin
        if (local) {
          if (raw.toString() !== token) return ws.terminate()
          if (origin) ws.send(JSON.stringify({ pairing: true }))
        } else {
          if (
            invite &&
            invite.expires > Date.now() &&
            raw.toString() === invite.value
          ) {
            invite = undefined
            guest = randomBytes(32).toString('hex')
            ws.send(JSON.stringify({ paired: guest }))
          } else if (!guest || raw.toString() !== guest) return ws.close(4003)
          paired?.terminate()
          paired = ws
        }
        clearTimeout(idle)
        const remote = socket(path)
        let alive = true
        ws.on('pong', () => {
          alive = true
        })
        const ping = setInterval(() => {
          if (!alive) return ws.terminate()
          alive = false
          ws.ping()
        }, 4000)
        ws.on('close', () => {
          clearInterval(ping)
          remote.terminate()
          if (!wss.clients.size) armIdle(8000)
        })
        remote.on('error', () => remote.terminate())
        remote.on('close', () => ws.close())
        remote.on('message', (data, binary) => {
          if (ws.readyState === 1 && (!binary || ws.bufferedAmount < 256000))
            ws.send(data, { binary })
        })
        ws.on('message', async (data) => {
          if (local && origin && data.toString() === 'revoke') {
            revoke()
            return
          }
          if (local && origin && data.toString() === 'pair') {
            revoke()
            const current = {
              value: randomBytes(32).toString('hex'),
              expires: Date.now() + 60000,
            }
            invite = current
            const { default: qr } = await import('qrcode')
            const image = await qr.toDataURL(origin + '/#' + current.value, {
              width: 280,
            })
            if (ws.readyState === 1 && current === invite)
              ws.send(JSON.stringify({ qr: image }))
            return
          }
          if (remote.readyState === 1) remote.send(data, { binary: false })
        })
      })
    })
  })
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  const host =
    '127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port
  const dir = mkdtempSync(join(tmpdir(), 'browser-relay-'))
  const file = join(dir, 'open.html')
  writeFileSync(
    file,
    '<script>location.replace("http://' + host + '/#' + token + '")</script>',
    { mode: 0o600 },
  )
  function close() {
    for (const ws of wss.clients) ws.terminate()
    onIdle = undefined
    clearTimeout(idle)
    server.close()
    rmSync(dir, { recursive: true, force: true })
  }
  return {
    file,
    close,
    open: async () => {
      const opener = spawn(
        process.platform === 'darwin' ? 'open' : 'xdg-open',
        [file],
        { stdio: 'ignore' },
      )
      if ((await once(opener, 'exit'))[0] !== 0)
        throw Error('Could not open the system browser')
    },
  }
}
