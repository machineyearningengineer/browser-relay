// Agent SDK. No automatic reconnect, mutation retry or hidden observation.
import { readdir, lstat } from 'node:fs/promises'
import type { Result, Purpose, Status } from './protocol.js'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { agentName, client } from './client.js'
import { checkName, validName } from './layout.js'

export async function connect(name = 'default') {
  checkName(name)
  const c = await client(join(homedir(), '.browser-relay', name, 'agent.sock'))
  const status = () => c.call({ op: 'status' })
  return {
    status,
    close: c.close,
    // A lost reply is never authority to retry. The receipt describes the driver,
    // not a business outcome such as a confirmed application.
    async resume(ticket?: string) {
      const state = await status()
      const receipt =
        ticket === undefined
          ? undefined
          : state.last?.ticket === ticket
            ? (state.last.state ?? 'unknown')
            : 'unknown'
      if (
        state.mode !== 'agent' ||
        state.busy ||
        receipt === 'pending' ||
        state.last?.state === 'pending'
      )
        return { receipt, state, snapshot: undefined }
      const snapshot = await c.call({ op: 'inspect', epoch: state.epoch })
      return { receipt, state, snapshot }
    },
    inspect: async (epoch?: string) =>
      c.call({ op: 'inspect', epoch: epoch ?? (await status()).epoch }),
    act: (snapshot: Result, op: string, args: Record<string, unknown> = {}) =>
      c.call({
        ...args,
        op,
        epoch: snapshot.epoch,
        ticket: snapshot.last?.next,
      }),
    handoff: (
      snapshot: Result,
      { wait = false, purpose }: { wait?: boolean; purpose?: Purpose } = {},
    ) => c.call({ op: 'handoff', epoch: snapshot.epoch, wait, purpose }),
  }
}

// Trusted caller-side workflows. No code or closure crosses the socket.
// All calls, including reads, stay bound to the initial control epoch.
export async function run<T>(
  name: string,
  workflow: (
    call: (op: string, args?: Record<string, unknown>) => Promise<Result>,
  ) => Promise<T>,
  { maxSteps = 32, signal }: { maxSteps?: number; signal?: AbortSignal } = {},
) {
  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1 || maxSteps > 32)
    throw Error('Expected 1–32 steps')
  signal?.throwIfAborted()
  const session = await connect(name)
  let closed = false,
    busy = false,
    step = 0
  const close = () => {
    if (!closed) {
      closed = true
      session.close()
    }
  }
  signal?.addEventListener('abort', close, { once: true })
  try {
    signal?.throwIfAborted()
    const initial = await session.status()
    if (initial.mode !== 'agent' || initial.busy)
      throw Error('Browser unavailable')
    const allowed = new Set(initial.operations)
    allowed.delete('device_approval')
    allowed.delete('check_resume')
    // Its reply is a page alone, with no state of the browser to go on from.
    allowed.delete('read')
    allowed.add('handoff')
    let current: Result
    const call = async (op: string, args: Record<string, unknown> = {}) => {
      signal?.throwIfAborted()
      if (closed || busy || step >= maxSteps)
        throw Error('Workflow closed, busy or out of steps')
      if (!allowed.has(op) || Object.hasOwn(args, 'id'))
        throw Error('Invalid workflow operation')
      if (!current && op !== 'inspect') throw Error('Inspect first')
      busy = true
      step++
      try {
        const next =
          op === 'inspect'
            ? await session.inspect(initial.epoch)
            : await session.act(current, op, args)
        if (op === 'handoff') close()
        else if (next.epoch !== initial.epoch) throw Error('Control changed')
        current = next
        return next
      } catch (error) {
        close()
        throw error
      } finally {
        busy = false
      }
    }
    const result = await workflow(call)
    signal?.throwIfAborted()
    if (busy) throw Error('Unfinished operation. Inspect before continuing.')
    return result
  } finally {
    signal?.removeEventListener('abort', close)
    close()
  }
}

// Discovery deliberately omits page titles, URLs, tickets and profile data.
// `skipped` gets the name of each session only a named agent can ask about.
export async function sessions(skipped: (name: string) => void = () => {}) {
  const base = join(homedir(), '.browser-relay')
  const entries = await readdir(base, { withFileTypes: true }).catch(
    (e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return []
      throw e
    },
  )
  const live: {
    name: string
    mode: Status['mode']
    busy: boolean
    engine: string
    /** A newer install waits until the session is idle. */
    new_build?: true
  }[] = []
  const dirs = entries.filter((d) => d.isDirectory() && validName(d.name))
  for (let i = 0; i < dirs.length; i += 8) {
    await Promise.all(
      dirs.slice(i, i + 8).map(async ({ name }) => {
        // Discovery is a person's as much as an agent's, so it asks the
        // approval endpoint, which needs no grant and only answers status.
        // A duplex session has the agent socket alone. Opening that without a
        // name would count on the browser's host as a client that has none.
        const found = async (file: string) => {
          const path = join(base, name, file)
          const socket = (await lstat(path).catch(() => null))?.isSocket()
          return socket ? path : undefined
        }
        let path = await found('approval.sock')
        if (!path) {
          path = await found('agent.sock')
          if (path && !agentName()) return skipped(name)
        }
        if (!path) return
        const controller = AbortSignal.timeout(1200)
        const c = await client(path, undefined, controller).catch(() => null)
        if (!c) return
        try {
          const { mode, busy, engine, new_build } = await c.call({
            op: 'status',
          })
          live.push({ name, mode, busy, engine, ...(new_build && { new_build }) })
        } catch {
          /* Session exited during discovery. */
        } finally {
          c.close()
        }
      }),
    )
  }
  return live.sort((a, b) => a.name.localeCompare(b.name))
}
