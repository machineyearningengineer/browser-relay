// A dedicated mTLS pair grants one role on one session. No network-selected
// destinations. The local caller still speaks the unmodified relay protocol.
import { createServer, request } from 'node:https'
import { createServer as localServer, connect, isIPv4 } from 'node:net'
import { execFileSync } from 'node:child_process'
import { readFileSync, statSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { X509Certificate } from 'node:crypto'
import { once } from 'node:events'

import type { Socket, Server, ListenOptions } from 'node:net'
import { TLSSocket } from 'node:tls'
import { leaseSocket, validName } from './layout.js'
import { routeLease } from './lease.js'
interface Route {
  dir: string
  host: string
  port: number
  role: string
  session: string
  path: string
}
type Accept = (s: Socket) => void
function checkHost(host: string) {
  if (
    !isIPv4(host) ||
    !/^(127\.|10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.|100\.(6[4-9]|[789]\d|1[01]\d|12[0-7])\.)/.test(
      host,
    )
  )
    throw Error('Use a private IPv4 address')
}
export function identity(dir: string, host: string) {
  checkHost(host)
  mkdirSync(dir, { mode: 0o700 })
  try {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:P-256',
        '-nodes',
        '-days',
        '90',
        '-subj',
        '/CN=Browser Relay',
        '-addext',
        'basicConstraints=critical,CA:FALSE',
        '-addext',
        'subjectAltName=IP:' + host,
        '-keyout',
        'key.pem',
        '-out',
        'cert.pem',
      ],
      { cwd: dir, stdio: 'ignore' },
    )
  } catch {
    rmSync(dir, { recursive: true, force: true })
    throw Error('Could not create an identity. Use OpenSSL 3 or newer.')
  }
}
function settings(
  dir: string,
  host: string,
  port: number,
  session: string,
  role: string,
) {
  checkHost(host)
  if (
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    !validName(session) ||
    !['agent', 'viewer', 'approval'].includes(role)
  )
    throw Error('Expected private IPv4, port, session and role')
  const read = (name: string) => readFileSync(join(dir, name))
  if (statSync(dir).mode & 0o077 || statSync(join(dir, 'key.pem')).mode & 0o077)
    throw Error('Direct identity requires a private directory and key')
  const ca = read('peer.pem'),
    peer = new X509Certificate(ca)
  const cert = read('cert.pem')
  if (
    peer.ca ||
    new X509Certificate(cert).ca ||
    peer.fingerprint256 === new X509Certificate(cert).fingerprint256
  )
    throw Error('Use a distinct peer leaf certificate')
  return {
    route: session + '.' + role + ':' + port,
    tls: {
      key: read('key.pem'),
      cert,
      ca,
      minVersion: 'TLSv1.3' as const,
      rejectUnauthorized: true,
    },
    trusted: (s: Socket) =>
      s instanceof TLSSocket &&
      s.authorized &&
      s.getPeerX509Certificate()?.fingerprint256 === peer.fingerprint256,
  }
}
function bridge(a: Socket, b: Socket) {
  for (const [s, other] of [
    [a, b],
    [b, a],
  ]) {
    s.on('error', () => s.destroy())
    s.on('close', () => other.destroy())
    s.setNoDelay(true)
    s.setTimeout(0)
    s.pipe(other)
  }
}

async function listen(server: Server, addr: ListenOptions | string) {
  const peers = new Set<import('node:net').Socket>()
  server.maxConnections = 16
  server.on('connection', (s) => {
    peers.add(s)
    s.once('close', () => peers.delete(s))
  })
  if (typeof addr === 'string') server.listen(addr)
  else server.listen(addr)
  await once(server, 'listening')
  return () => {
    server.close()
    for (const s of peers) s.destroy()
  }
}

const established = 'HTTP/1.1 200 Connection Established\r\n\r\n'
function listener(
  { tls, route, trusted }: ReturnType<typeof settings>,
  accept: Accept,
) {
  const server = createServer(
    { ...tls, requestCert: true, handshakeTimeout: 5000, headersTimeout: 5000 },
    (_, res) => res.writeHead(404).end(),
  )
  server.on('connect', (req, s, head) => {
    s.on('error', () => s.destroy())
    if (
      !(s instanceof TLSSocket) ||
      !trusted(s) ||
      req.url !== route ||
      head.length
    )
      return s.destroy()
    s.pause()
    accept(s)
  })
  return server
}
function dial(
  { tls, route, trusted }: ReturnType<typeof settings>,
  host: string,
  port: number,
  timeout: number,
  accept: Accept,
  failed: () => void,
) {
  const req = request({
    ...tls,
    host,
    port,
    path: route,
    method: 'CONNECT',
    agent: false,
    servername: '',
  })
  const timer = setTimeout(() => req.destroy(), timeout)
  let accepted = false
  req.on('error', () => req.destroy())
  req.once('close', () => {
    clearTimeout(timer)
    if (!accepted) failed()
  })
  req.on('response', () => req.destroy())
  req.on('connect', (res, s, head) => {
    clearTimeout(timer)
    if (res.statusCode !== 200 || !trusted(s)) {
      s.destroy()
      return
    }
    accepted = true
    s.pause()
    if (head.length) s.unshift(head)
    accept(s)
  })
  req.end()
  return req
}
function attach(path: string, s: Socket, respond: boolean) {
  const local = connect(path)
  local.on('error', () => s.destroy())
  s.once('close', () => local.destroy())
  local.once('connect', () => {
    if (respond) s.write(established)
    bridge(s, local)
  })
}
// An agent route also carries a lease endpoint limited to the agents the
// route names (lease.ts routeLease): a lease request starts with `{`, an
// agent connection with its HTTP upgrade. Without names it has none.
function attachAgent(path: string, agents: string[]) {
  return (s: Socket, respond: boolean) => {
    if (respond) s.write(established)
    s.setTimeout(10000, () => s.destroy())
    s.once('data', (chunk: Buffer) => {
      s.pause()
      s.unshift(chunk)
      // A route that names no agent refuses every one.
      if (chunk[0] !== 0x7b) attach(path, s, false)
      else routeLease(s, leaseSocket(path), agents)
    })
    s.resume()
  }
}
export async function share({
  dir,
  host,
  port,
  session,
  role,
  path,
  outbound = false,
  agents = [],
}: Route & { outbound?: boolean; agents?: string[] }) {
  const cfg = settings(dir, host, port, session, role)
  if (agents.length && role !== 'agent')
    throw Error('Only an agent route names agents')
  const reach =
    role === 'agent'
      ? attachAgent(path, agents)
      : (s: Socket, respond: boolean) => attach(path, s, respond)
  if (!outbound)
    return listen(
      listener(cfg, (s) => reach(s, true)),
      { host, port },
    )
  // Keep one idle authenticated request. A new viewer always gets a new
  // connection. Reconnecting never replays input or resumes a lost controller.
  cfg.route = 'reverse.' + cfg.route
  let pending: ReturnType<typeof dial> | undefined,
    timer: NodeJS.Timeout | undefined,
    stopped = false,
    delay = 250
  const active = new Set<import('node:net').Socket>()
  function offer() {
    if (stopped || pending || active.size >= 16) return
    pending = dial(
      cfg,
      host,
      port,
      35000,
      (s) => {
        pending = undefined
        if (stopped) return s.destroy()
        delay = 250
        active.add(s)
        s.on('error', () => s.destroy())
        s.once('close', () => {
          active.delete(s)
          offer()
        })
        reach(s, false)
        offer()
      },
      () => {
        pending = undefined
        if (!stopped) {
          clearTimeout(timer)
          timer = setTimeout(offer, delay)
          delay = Math.min(4000, delay * 2)
        }
      },
    )
  }
  offer()
  return () => {
    stopped = true
    clearTimeout(timer)
    pending?.destroy()
    for (const s of active) s.destroy()
  }
}

export async function direct({
  dir,
  host,
  port,
  session,
  role,
  path,
  lease,
  inbound = false,
}: Route & { inbound?: boolean; lease?: string }) {
  const cfg = settings(dir, host, port, session, role)
  if (lease && role !== 'agent')
    throw Error('Only an agent route has a lease socket')
  // An agent's lease requests ride the same route (attachAgent).
  const paths = lease ? [path, lease] : [path]
  const each = async (server: () => Server) => {
    const ends: (() => void)[] = []
    try {
      for (const p of paths) ends.push(await listen(server(), p))
    } catch (e) {
      for (const end of ends) end()
      throw e
    }
    return () => {
      for (const end of ends) end()
    }
  }
  if (!inbound)
    return each(() =>
      localServer({ pauseOnConnect: true }, (local) => {
        local.on('error', () => local.destroy())
        const req = dial(
          cfg,
          host,
          port,
          6000,
          (s) => (local.destroyed ? s.destroy() : bridge(local, s)),
          () => local.destroy(),
        )
        local.once('close', () => req.destroy())
      }),
    )
  cfg.route = 'reverse.' + cfg.route
  const devices = new Set<import('node:net').Socket>(),
    offers = new Set<import('node:net').Socket>()
  function wait(set: Set<Socket>, s: Socket, ms: number) {
    set.add(s)
    s.once('close', () => set.delete(s))
    s.on('error', () => s.destroy())
    s.setTimeout(ms, () => s.destroy())
    if (!devices.size || !offers.size) return
    const [local] = devices,
      [remote] = offers
    devices.delete(local)
    offers.delete(remote)
    remote.write(established)
    bridge(local, remote)
  }
  const stop = await listen(
    listener(cfg, (s) => wait(offers, s, 28000)),
    { host, port },
  )
  try {
    const end = await each(() =>
      localServer({ pauseOnConnect: true }, (s) => wait(devices, s, 12000)),
    )
    return () => {
      end()
      stop()
    }
  } catch (e) {
    stop()
    throw e
  }
}
