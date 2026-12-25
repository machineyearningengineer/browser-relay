import { createServer } from 'node:http'
import { createServer as createSocket, type Server } from 'node:net'
import { randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { WebSocketServer } from 'ws'
import { socket } from './client.js'
import { latchDecides } from './latch.js'
import { deviceStore, VIEWER_INVITE } from './devices.js'
import type { viewerAddress } from './up.js'
import { VIEWER_DOWN, viewerDown, viewerSocket } from './layout.js'
import { bridge } from './bridge.js'

export async function viewer(
  path: string,
  onIdle?: () => void,
  {
    origin,
    port = 0,
    devices: deviceDir,
  }: { origin?: string; port?: number; devices?: string } = {},
) {
  if (
    origin &&
    (!origin.startsWith('https://') ||
      new URL(origin).origin !== origin ||
      !port ||
      !deviceDir)
  )
    throw Error('Pairing needs an exact HTTPS origin and loopback port')
  // Paired devices live in the session's devices.json, so the CLI can pair and revoke
  // too. A device's connection is checked against it on every message and every ping.
  const store = deviceDir ? deviceStore(deviceDir) : undefined
  const paired = new Map<
    import('ws').WebSocket,
    { id: string; remote?: import('ws').WebSocket }
  >()
  const kept = (id: string) => {
    try {
      return store!.has(id)
    } catch {
      return false
    }
  }
  // A revoked device loses the browser at once, before its close handshake ends.
  function cut(ws: import('ws').WebSocket) {
    paired.get(ws)?.remote?.terminate()
    paired.delete(ws)
    ws.close(4003)
    setTimeout(() => ws.terminate(), 1000).unref()
  }
  function drop() {
    for (const [ws, { id }] of paired) if (!kept(id)) cut(ws)
  }
  // `removed` names a device just removed here, or all, and the session: what it
  // approved is listed, and ended, on this host.
  function list(ws: import('ws').WebSocket, removed?: string) {
    let devices
    try {
      devices = store!.list()
    } catch (e) {
      return ws.send(JSON.stringify({ error: (e as Error).message }))
    }
    ws.send(
      JSON.stringify({
        devices,
        you: paired.get(ws)?.id,
        ...(removed
          ? {
              removed,
              session: basename(deviceDir!),
              latch: !!latchDecides(deviceDir!),
            }
          : {}),
      }),
    )
  }
  function channel(req: import('node:http').IncomingMessage) {
    if (req.url === '/') return served(req)
  }
  function served(req: import('node:http').IncomingMessage) {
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
  // Only where this serves the browser's own host: `path` can lead elsewhere.
  const extensions = deviceDir ? bridge(dirname(path)) : undefined
  server.on('upgrade', (req, stream, head) => {
    if (extensions?.take(req, stream, head, !!served(req))) return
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
          const value = raw.toString()
          let made, id
          try {
            made = store!.redeem(value, kind(req.headers['user-agent']))
            id = made?.id ?? store!.check(value)
          } catch (e) {
            console.error((e as Error).message)
          }
          if (!id) return ws.close(4003)
          if (made) ws.send(JSON.stringify({ paired: made.token }))
          ws.send(JSON.stringify({ device: id }))
          paired.set(ws, { id })
        }
        clearTimeout(idle)
        // Kept with what a person approves here, so it can end with the device.
        // Devices pair only on the browser's own host, so the ID is one it knows.
        const remote = socket(path, { device: paired.get(ws)?.id ?? 'viewer' })
        if (!local) paired.get(ws)!.remote = remote
        let alive = true
        ws.on('pong', () => {
          alive = true
        })
        const ping = setInterval(() => {
          if (!alive) return ws.terminate()
          if (!local && !(paired.has(ws) && kept(paired.get(ws)!.id)))
            return cut(ws)
          alive = false
          ws.ping()
        }, 4000)
        ws.on('close', () => {
          clearInterval(ping)
          paired.delete(ws)
          remote.terminate()
          if (!wss.clients.size) armIdle(8000)
        })
        remote.on('error', () => remote.terminate())
        remote.on('close', () => ws.close())
        remote.on('message', (data, binary) => {
          if (!local && !paired.has(ws)) return
          if (ws.readyState === 1 && (!binary || ws.bufferedAmount < 256000))
            ws.send(data, { binary })
        })
        ws.on('message', async (data) => {
          // Device commands, from this host or any paired device. Only this host invites.
          const text = data.toString()
          // Acks only pace frames; anything else from a device needs it still paired.
          if (!local) {
            const me = paired.get(ws)
            if (!me) return
            if (text !== '{"op":"ack"}' && !kept(me.id)) return cut(ws)
          }
          if (origin && /^(pair|devices|revoke( [0-9a-f]{8})?)$/.test(text)) {
            if (text === 'devices') return void list(ws)
            if (text.startsWith('revoke ') || (local && text === 'revoke')) {
              try {
                store!.revoke(text.split(' ')[1])
              } catch (e) {
                return ws.send(JSON.stringify({ error: (e as Error).message }))
              }
              drop()
              if (ws.readyState === 1) list(ws, text.split(' ')[1] ?? 'all')
              return
            }
            if (!local || text !== 'pair') return
            let value
            try {
              value = store!.invite(VIEWER_INVITE)
            } catch (e) {
              return ws.send(JSON.stringify({ error: (e as Error).message }))
            }
            const { default: qr } = await import('qrcode')
            const image = await qr.toDataURL(origin + '/#' + value, {
              width: 280,
            })
            if (ws.readyState === 1) {
              ws.send(JSON.stringify({ qr: image }))
              list(ws)
            }
            return
          }
          if (remote.readyState === 1) remote.send(data, { binary: false })
        })
      })
    })
  })
  // A label for the device list: the kind of device, never the full user agent.
  function kind(agent = '') {
    return (
      /iPhone|iPad|Android|Macintosh|Windows|CrOS|Linux/.exec(agent)?.[0] ??
      'Device'
    )
  }
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  const host =
    '127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port
  let dir: string | undefined
  let file: string
  let answer: Server | undefined
  try {
    if (origin) {
      // A pairing link is for the viewer it was made with.
      try {
        store?.dropInvites()
      } catch (e) {
        console.error(
          'Could not drop unused pairing links: ' + (e as Error).message,
        )
      }
      // Left behind by a viewer that was killed: this one holds the port now.
      rmSync(viewerSocket(deviceDir!, port), { force: true })
      answer = createSocket((s) => s.on('error', () => {}).end(origin))
      answer.listen(viewerSocket(deviceDir!, port))
      await once(answer, 'listening')
    }
    dir = mkdtempSync(join(tmpdir(), 'browser-relay-'))
    file = join(dir, 'open.html')
    writeFileSync(
      file,
      '<script>location.replace("http://' + host + '/#' + token + '")</script>',
      { mode: 0o600 },
    )
  } catch (e) {
    close()
    throw e
  }
  function close() {
    for (const ws of [...wss.clients, ...(extensions?.clients ?? [])])
      ws.terminate()
    onIdle = undefined
    clearTimeout(idle)
    answer?.close()
    server.close()
    if (dir) rmSync(dir, { recursive: true, force: true })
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

/**
 * The service's phone viewer, for the session in `dir`. While its port is in
 * use the service goes on without it and tries again after `wait` ms, then
 * less often; VIEWER_DOWN tells status and doctor. `address` puts the phone
 * address up once the viewer listens, and takes it down when the viewer
 * closes. Returns its close.
 */
export async function phoneViewer(
  dir: string,
  { origin, port }: { origin: string; port: number },
  wait = 1000,
  address?: ReturnType<typeof viewerAddress>,
) {
  const down = join(dir, VIEWER_DOWN)
  let ui: Awaited<ReturnType<typeof viewer>> | undefined
  let timer: NodeJS.Timeout | undefined
  let closed = false
  let said: string | undefined
  let away = false
  function report(why: string) {
    said = why
    console.error('Phone viewer is not listening: ' + why)
    try {
      writeFileSync(down, why, { mode: 0o600 })
    } catch (e) {
      console.error(`Could not write ${down}: ${(e as Error).message}`)
    }
  }
  // Tried again until it works: Tailscale may start after this service.
  function publish(again = 1000) {
    if (closed) return
    const why = address?.restore()
    if (why) {
      if (why !== said) report(why)
      timer = setTimeout(publish, again, Math.min(again * 2, 30000))
      return
    }
    // What up wrote meanwhile stands until the service starts again.
    if (said && viewerDown(dir) === said) rmSync(down, { force: true })
    console.error('Phone viewer at ' + origin)
  }
  async function open() {
    try {
      ui = await viewer(join(dir, 'viewer.sock'), undefined, {
        origin,
        port,
        devices: dir,
      })
    } catch (e) {
      if (closed) return
      if (!away) away = address?.withdraw() ?? true
      if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw e
      if (!timer)
        report(`port ${port} is in use. It starts once the port is free`)
      timer = setTimeout(() => open().catch((e) => report(e.message)), wait)
      wait = Math.min(wait * 2, 30000)
      return
    }
    if (closed) return ui.close()
    publish()
  }
  await open()
  return () => {
    if (closed) return
    closed = true
    clearTimeout(timer)
    address?.withdraw()
    ui?.close()
    rmSync(down, { force: true })
  }
}
