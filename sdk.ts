// Agent SDK. No automatic reconnect, mutation retry or hidden observation.
import type { Result, Purpose } from './protocol.js'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { client } from './client.js'

export async function connect(name = 'default') {
  if (!/^[A-Za-z0-9_-]{1,48}$/.test(name)) throw Error('Invalid session')
  const c = await client(join(homedir(), '.browser-relay', name, 'agent.sock'))
  const status = () => c.call({ op: 'status' })
  return {
    status,
    close: c.close,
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
