// SEP-3415 over stdio. A subscription only observes control transitions.
export const purpose = {
  type: 'string',
  enum: ['authentication', 'verification', 'question'],
}
const descriptor = {
  name: 'browser.control',
  description:
    'Browser control changed. Check status and inspect again before acting.',
  delivery: ['push', 'poll'],
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  payloadSchema: {
    type: 'object',
    required: ['mode', 'reason'],
    properties: {
      purpose,
      acpSession: { type: 'string', format: 'uuid' },
      mode: { type: 'string', enum: ['agent', 'human', 'paused'] },
      reason: {
        type: 'string',
        enum: ['handoff', 'takeover', 'approval', 'handback', 'disconnect'],
      },
    },
  },
}
const supported = ['2026-07-28']
const cache = { cacheScope: 'private', ttlMs: 0 }
const meta = (id: Id) => ({ 'io.modelcontextprotocol/subscriptionId': id })
const item = ({ eventId, time, data }: Transition) => ({
  eventId,
  name: descriptor.name,
  timestamp: new Date(time).toISOString(),
  data,
})

import type { Id, Transition } from './protocol.js'
interface Parameters {
  name?: string
  cursor?: string | null
  arguments?: unknown
  heartbeatMs?: number
  maxAgeMs?: number
  maxEvents?: number
  _meta?: Record<string, string>
}
export function eventChannel(
  out: (message: object) => void,
  instructions = () => '',
) {
  let history: Transition[] | undefined
  const streams = new Map<Id, { ms: number; timer?: NodeJS.Timeout }>()
  let base: string
  const cursor = () => history?.at(-1)?.eventId ?? base
  function cancel(id: Id) {
    clearTimeout(streams.get(id)?.timer)
    streams.delete(id)
  }
  function send(id: Id, kind: string, params: object) {
    const stream = streams.get(id)
    if (!stream) return
    out({
      method: 'notifications/events/' + kind,
      params: { ...params, _meta: meta(id) },
    })
    clearTimeout(stream.timer)
    stream.timer = setTimeout(
      () => send(id, 'heartbeat', { cursor: cursor() }),
      stream.ms,
    )
  }
  function deliver(id: Id, record: Transition) {
    send(id, 'event', { ...item(record), cursor: record.eventId })
  }
  function handle({
    id,
    method,
    params: p = {},
  }: {
    id: Id
    method: string
    params?: Parameters
  }) {
    const done = (result: object) =>
      out({ id, result: { resultType: 'complete', ...result } })
    const fail = (code: number, message: string, data?: object) =>
      out({ id, error: { code, message, data } })
    const requested = p?._meta?.['io.modelcontextprotocol/protocolVersion']
    if (requested !== undefined && !supported.includes(requested))
      return fail(-32022, 'Unsupported protocol version', {
        supported,
        requested,
      })
    if (method === 'server/discover') {
      const capabilities: Record<string, object> = { tools: { listChanged: true } }
      if (history)
        capabilities.extensions = { 'io.modelcontextprotocol/events': {} }
      return done({
        ...cache,
        supportedVersions: supported,
        capabilities,
        instructions: instructions(),
      })
    }
    if (
      !history ||
      !['events/list', 'events/poll', 'events/stream'].includes(method)
    )
      return false
    if (!p || typeof p !== 'object' || Array.isArray(p))
      return fail(-32602, 'Invalid parameters')
    if (method === 'events/list') return done({ events: [descriptor] })
    if (typeof p.name !== 'string') return fail(-32602, 'Expected event name')
    if (p.name !== descriptor.name)
      return fail(-32023, 'Unknown event', { kind: 'event' })
    if (
      (p.arguments !== undefined &&
        (!p.arguments ||
          typeof p.arguments !== 'object' ||
          Array.isArray(p.arguments) ||
          Object.keys(p.arguments).length)) ||
      (p.cursor != null && typeof p.cursor !== 'string') ||
      (['maxEvents', 'heartbeatMs', 'maxAgeMs'] as const).some(
        (k) =>
          p[k] !== undefined &&
          (!Number.isSafeInteger(p[k]) || p[k] < (k === 'maxAgeMs' ? 0 : 1)),
      )
    )
      return fail(-32602, 'Invalid event parameters')
    let start =
      p.cursor == null
        ? history.length
        : p.cursor === base
          ? 0
          : history.findIndex((e) => e.eventId === p.cursor) + 1
    let truncated = start === 0 && p.cursor != null && p.cursor !== base
    if (truncated) start = history.length
    if (p.maxAgeMs !== undefined) {
      const floor = Date.now() - p.maxAgeMs
      while (start < history.length && history[start].time < floor) {
        start++
        truncated = true
      }
    }
    const replay = history.slice(start)
    if (method === 'events/poll') {
      const batch = replay.slice(0, p.maxEvents ?? 64)
      return done({
        events: batch.map(item),
        cursor: batch.at(-1)?.eventId ?? cursor(),
        truncated,
        hasMore: batch.length < replay.length,
        nextPollMs: 1000,
      })
    }
    if (streams.has(id)) return fail(-32602, 'Duplicate stream id')
    if (streams.size >= 16)
      return fail(-32025, 'Stream limit', { limit: 'subscriptions', max: 16 })
    const ms = Math.min(60000, Math.max(1000, p.heartbeatMs ?? 30000))
    streams.set(id, { ms })
    send(id, 'active', {
      cursor: history[start - 1]?.eventId ?? base,
      truncated,
      heartbeatMs: ms,
    })
    for (const record of replay) deliver(id, record)
  }
  return {
    handle,
    cancel,
    seed([start, ...records]: [Pick<Transition, 'eventId'>, ...Transition[]]) {
      base = start.eventId
      history = records
    },
    transition(record: Transition) {
      if (!history) return
      history.push(record)
      if (history.length > 64) base = history.shift()!.eventId
      for (const id of streams.keys()) deliver(id, record)
    },
    close(reply = true) {
      for (const id of streams.keys()) {
        cancel(id)
        if (reply)
          out({ id, result: { resultType: 'complete', _meta: meta(id) } })
      }
      history = undefined
    },
  }
}
