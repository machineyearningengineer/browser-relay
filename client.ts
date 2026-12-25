import {
  catalog,
  scope,
  content,
  invalid,
  limit,
  workflowCall,
} from './tools.js'
import { eventChannel } from './events.js'
import type { Action, Result } from './protocol.js'
import { executable } from './relay.js'
import {
  PROVIDER_HEADER,
  SEAM_HEADER,
  frames,
  handshake,
  IDENTITY_HEADER,
  type Welcome,
} from './handshake.js'
import { WebSocket, WebSocketServer } from 'ws'
import { createInterface } from 'node:readline'
import { setTimeout } from 'node:timers/promises'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export function socket(
  path: string,
  { agent, device }: { agent?: string; device?: string } = {},
) {
  return new WebSocket('ws+unix:' + path + ':/', {
    headers: {
      ...(agent ? { 'x-browser-relay-agent': agent } : {}),
      ...(device ? { 'x-browser-relay-device': device } : {}),
    },
  })
}
/** BROWSER_RELAY_AGENT, when it is a name SEAM accepts. */
export function agentName() {
  const name = process.env.BROWSER_RELAY_AGENT
  return name && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)
    ? name
    : undefined
}
/** The tag that ties browser calls to an ACP session, if SEAM accepts it. */
function callerTag(meta?: Record<string, unknown>) {
  const tag =
    process.env.ACP_SESSION_TAG ?? meta?.['org.job-harness/acp-session']
  return typeof tag === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(tag)
    ? tag
    : undefined
}
export async function client(
  path: string,
  events?: ReturnType<typeof eventChannel>,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted()
  // The agent this process speaks for, as granted on the browser host.
  const agent = agentName()
  const ws = socket(path, { agent })
  const abort = () => ws.terminate()
  signal?.addEventListener('abort', abort, { once: true })
  ws.once('close', () => signal?.removeEventListener('abort', abort))
  // A host that runs the handshake says so before it opens.
  let seam = false
  let provider: unknown
  let identity: unknown
  ws.once('upgrade', (res) => {
    seam = !!res.headers[SEAM_HEADER]
    provider = res.headers[PROVIDER_HEADER]
    identity = res.headers[IDENTITY_HEADER]
  })
  // Collected from the start: hello may arrive with the upgrade response.
  const read = frames(ws)
  // From the start: an error during the handshake must close, not throw.
  ws.on('error', () => ws.terminate())
  let welcome: Welcome | undefined
  try {
    await once(ws, 'open')
    if (seam)
      welcome = await handshake(
        ws,
        read,
        path,
        agent,
        { provider, identity },
        signal,
      )
  } catch (e) {
    // A refusal already closing sends its error frame first.
    if (ws.readyState !== WebSocket.CLOSING) ws.terminate()
    throw e
  }
  let id = 0
  const calls = new Map<
    number,
    { resolve: (r: Result) => void; reject: (e: Error) => void }
  >()
  const receive = (raw: Buffer) => {
    const msg = JSON.parse(raw.toString())
    if (msg.transition) return events?.transition(msg.transition)
    if (msg.result?.history) events?.seed(msg.result.history)
    const call = calls.get(msg.id)
    if (!call) return
    calls.delete(msg.id)
    if (msg.error) {
      call.reject(Error(msg.error))
      // Its lease or grant ended: the next call connects again, unless a
      // handoff still waits here for a person.
      if (/^Not granted now/.test(msg.error) && !calls.size) ws.close()
    } else call.resolve(msg.result)
  }
  ws.on('message', receive)
  for (const raw of read.stop()) receive(raw)
  ws.on('close', () => {
    events?.close()
    for (const call of calls.values())
      call.reject(Error('Disconnected. Check outcome before continuing.'))
    calls.clear()
  })
  return {
    /** The host's welcome; absent from a host that predates grants. */
    welcome,
    open: () => ws.readyState === WebSocket.OPEN,
    close: () => ws.close(),
    call: (args: Action) =>
      new Promise<Result>((resolve, reject) => {
        if (ws.readyState !== WebSocket.OPEN)
          return reject(Error('Disconnected. Check outcome before continuing.'))
        calls.set(++id, { resolve, reject })
        ws.send(JSON.stringify({ ...args, id }))
      }),
  }
}

type Field = { selector: string; text: string; op?: 'fill' | 'select' }
// Each field stays its own relay action with its own one-use ticket and receipt;
// only the model round trips between them go away.
export async function form(
  call: (a: Action) => Promise<Result>,
  epoch: string | undefined,
  ticket: string | undefined,
  fields: Field[],
) {
  let result: Result | undefined
  const effects = new Set<string>()
  for (const [i, f] of fields.entries()) {
    try {
      result = await call({
        op: f.op ?? 'fill',
        selector: f.selector,
        text: f.text,
        epoch,
        ticket,
      })
    } catch (e) {
      throw Error(
        `Field ${i + 1} of ${fields.length} failed; the ${i} before it were filled. This field: ` +
          (e instanceof Error ? e.message : ''),
      )
    }
    if (result.effect) effects.add(result.effect)
    ticket = result.last?.next
  }
  return {
    ...result!,
    effect: [...effects].join('. ') || undefined,
    filled: fields.length,
  }
}
function checkSource(source: string) {
  if (Buffer.byteLength(source) > 65536) throw Error('Workflow exceeds 64 KiB')
}
// Code mode: the sandboxed Luau runner makes its calls through this adapter's own
// connection, so the driver slot, epoch, tickets and events stay here. Only the
// script's return value reaches the model.
export async function run(
  call: (a: Action) => Promise<Result>,
  runner: string,
  source: string,
  signal?: AbortSignal,
) {
  checkSource(source)
  signal?.throwIfAborted()
  const dir = mkdtempSync(
    join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'br-run-'),
  )
  const server = createServer()
  const wss = new WebSocketServer({ server })
  wss.once('connection', (ws) => {
    wss.on('connection', (other) => other.terminate())
    ws.on('message', async (raw) => {
      const { id, ...a } = JSON.parse(raw.toString())
      try {
        ws.send(JSON.stringify({ id, result: await call(a) }))
      } catch (e) {
        ws.send(JSON.stringify({ id, error: (e as Error).message }))
      }
    })
  })
  try {
    const sock = join(dir, 'run.sock')
    server.listen(sock)
    await once(server, 'listening')
    signal?.throwIfAborted()
    // Stopped with its caller; the run reports failure, never a result.
    const child = spawn(runner, [sock], { env: {}, signal })
    child.stdin.on('error', () => {})
    child.stdin.end(source)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (err += d))
    // An abort kills the runner; it is awaited before cleaning up.
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('close', resolve)
      child.once('error', (e) => child.pid === undefined && reject(e))
    })
    if (signal?.aborted)
      throw Error('Workflow interrupted. Inspect before continuing.')
    if (code !== 0) throw Error(err.trim() || 'Workflow failed')
    return JSON.parse(out).result as string
  } finally {
    for (const ws of wss.clients) ws.terminate()
    wss.close()
    server.close()
    rmSync(dir, { recursive: true, force: true })
  }
}
export async function mcp(path: string, query = '') {
  const caller = scope(query)
  const out = (msg: object) => {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n')
  }
  const events = eventChannel(out, () => listing.instructions)
  const subscribe = async (connection: Awaited<ReturnType<typeof client>>) => {
    const state = await connection.call({ op: 'status', watch: true })
    if ((state.protocol ?? 1) !== 1) {
      connection.close()
      throw Error(
        'Browser Relay versions differ between this host and the browser host. Update both, then restart the browser.',
      )
    }
    return state
  }
  let c = await client(path, events)
  const { operations, keys } = await subscribe(c)
  let running = false
  let runner: string | undefined
  try {
    runner = executable('browser-relay-luau')
  } catch {}
  let listing = catalog(operations, !!runner, caller, keys)
  // After the service restarts, the next tool call opens a new connection. The call
  // in flight at the drop already failed with "Disconnected"; nothing is replayed.
  let reconnecting: Promise<void> | undefined
  const reconnect = async () => {
    const next = await client(path, events).catch((e) => {
      // A socket that cannot be reached; a refused handshake says why itself.
      if (!(e as NodeJS.ErrnoException).code) throw e
      throw Error(
        'Browser Relay is not running for this session. Start it, then inspect.',
      )
    })
    try {
      const state = await subscribe(next)
      const fresh = catalog(state.operations, !!runner, caller, state.keys)
      const changed =
        JSON.stringify(listing.tools) !== JSON.stringify(fresh.tools)
      c = next
      listing = fresh
      if (changed) out({ method: 'notifications/tools/list_changed' })
    } catch (error) {
      next.close()
      throw error
    }
  }
  const ensureConnection = async () => {
    if (!c.open())
      await (reconnecting ??= reconnect().finally(
        () => (reconnecting = undefined),
      ))
  }
  try {
    for await (const line of createInterface({ input: process.stdin })) {
      let req
      try {
        req = JSON.parse(line)
      } catch {
        out({ id: null, error: { code: -32700, message: 'Invalid JSON' } })
        continue
      }
      if (req?.method === 'notifications/cancelled') {
        events.cancel(req.params?.requestId)
        continue
      }
      if (req?.id == null) continue
      // Discovery still answers while the service is down or silent.
      if (req.method === 'server/discover')
        await Promise.race([
          ensureConnection().catch(() => {}),
          setTimeout(1000, undefined, { ref: false }),
        ])
      // A lease that ran out closed the connection: events go on over a new one.
      else if (/^events\//.test(req.method))
        await ensureConnection().catch(() => {})
      if (events.handle(req) !== false) continue
      const { id, method, params } = req
      if (method === 'tools/list' || method === 'initialize') {
        try {
          await ensureConnection()
        } catch (e) {
          // A refused handshake says what to fix; anything else is down.
          const message = (e as Error).message
          out({
            id,
            error: {
              code: -32603,
              message: message.startsWith('Browser Relay is not running')
                ? 'Relay unavailable'
                : message,
            },
          })
          continue
        }
      }
      if (method === 'initialize')
        out({
          id,
          result: {
            protocolVersion: params?.protocolVersion || '2025-06-18',
            capabilities: { tools: { listChanged: true } },
            instructions: listing.instructions,
            serverInfo: { name: 'browser-relay', version: '0.1.0' },
          },
        })
      else if (method === 'ping') out({ id, result: {} })
      else if (method === 'tools/list')
        out({
          id,
          result: {
            resultType: 'complete',
            cacheScope: 'private',
            ttlMs: 0,
            tools: listing.tools,
          },
        })
      else if (method === 'tools/call') {
        // Installed Job Harness 0.8.0 and earlier still call browser_<op>, the names
        // before the rename. Resolve one to a tool this caller already has, unlisted.
        const legacy = listing.available.find(
          (t) => 'browser_' + t.op === params?.name,
        )
        const call = legacy ? { ...params, name: legacy.schema.name } : params
        // A run can park in handoff, so like a waiting handoff it must not hold up
        // the requests behind it.
        const task = callTool(id, call)
        if (
          call?.name !== 'run_workflow' &&
          (call?.name !== 'hand_off' || call?.arguments?.wait !== true)
        )
          await task
      } else out({ id, error: { code: -32601, message: 'Method not found' } })
    }
  } finally {
    events.close(false)
    c.close()
  }
  async function callTool(
    id: import('./protocol.js').Id,
    params: {
      name: string
      _meta?: Record<string, unknown>
      arguments?: Record<string, unknown> & { epoch?: string }
    },
  ) {
    try {
      const args = params?.arguments === undefined ? {} : params.arguments
      function validate() {
        const tool = listing.available.find(
          (t) => t.schema.name === params?.name,
        )
        if (!tool) throw Error('Unknown tool. Refresh tools/list.')
        const problem = invalid(tool.schema.inputSchema, args)
        if (problem) throw Error(problem + '. Nothing was sent.')
        if (
          tool.op === 'goto' &&
          !/^https?:$/.test(URL.parse(args.url as string)?.protocol ?? '')
        )
          throw Error('url must be a full http or https URL. Nothing was sent.')
        if (tool.op === 'run') checkSource(args.source as string)
        // The service drops a connection that sends more than 128 KiB. Check every
        // field first so a late one cannot fail after earlier edits.
        else
          for (const field of (args.fields as Field[]) ?? [{}])
            if (
              Buffer.byteLength(
                JSON.stringify({ ...args, fields: undefined, ...field }),
              ) > 130000
            )
              throw Error('Arguments exceed 128 KiB. Nothing was sent.')
        return tool.op
      }
      let op = validate()
      if (!c.open()) {
        await ensureConnection()
        op = validate()
      }
      if (running && op !== 'status')
        throw Error('A workflow is running. Wait for its result.')
      // Pin workflows and batches to the connection that passed validation.
      const connection = c
      const acpSession = callerTag(params._meta)
      const call = (a: Action) => connection.call({ ...a, acpSession })
      if (op === 'run') {
        // Never reconnect inside a run: a new connection is not the claim it started with.
        running = true
        let text
        try {
          text = await run(
            workflowCall(call, caller.handoffs),
            runner!,
            args.source as string,
          )
        } finally {
          running = false
        }
        return out({
          id,
          result: {
            resultType: 'complete',
            content: [{ type: 'text', text: limit(text) }],
          },
        })
      }
      const epoch =
        op === 'inspect' ? (await call({ op: 'status' })).epoch : args.epoch
      const data =
        op === 'form'
          ? await form(
              call,
              epoch,
              args.ticket as string,
              args.fields as Field[],
            )
          : await call({ ...args, op, epoch })
      out({
        id,
        result: {
          resultType: 'complete',
          content: content(data, args.offset as number),
        },
      })
    } catch (e) {
      out({
        id,
        result: {
          resultType: 'complete',
          isError: true,
          content: [
            {
              type: 'text',
              text: limit(e instanceof Error ? e.message : 'Tool failed'),
            },
          ],
        },
      })
    }
  }
}
