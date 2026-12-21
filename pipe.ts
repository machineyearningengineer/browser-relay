// Only the Chromium child inherits these two pipes. No debugging port or public evaluate API.
import { spawn } from 'node:child_process'
import { once, EventEmitter } from 'node:events'
import type { ProtocolMapping } from 'devtools-protocol/types/protocol-mapping.js'
type Commands = ProtocolMapping.Commands
type Reply = {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

// Test profiles are thrown away, so they skip the OS keychain and its prompts.
// Never set this for a kept profile: its saved cookies would stop decrypting.
function testProfile() {
  if (process.env.BROWSER_RELAY_TEST_PROFILE !== '1') return []
  if (process.platform === 'darwin') return ['--use-mock-keychain']
  if (process.platform === 'linux') return ['--password-store=basic']
  return []
}

export async function launch(
  executable: string,
  profile: string,
  headed: boolean,
) {
  const child = spawn(
    executable,
    [
      '--remote-debugging-pipe',
      ...(headed ? [] : ['--headless']),
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-sync',
      '--disable-blink-features=AutomationControlled',
      ...testProfile(),
      '--user-data-dir=' + profile,
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] },
  )
  const exited = once(child, 'exit')
  const events = new EventEmitter()
  const pending = new Map<number, Reply>()
  const input = child.stdio[3] as import('node:stream').Writable,
    output = child.stdio[4] as import('node:stream').Readable
  let serial = 0,
    buffer = '',
    closing = false,
    // A cold start of a large profile on a busy machine can exceed 8 s.
    limit = 25000
  function stop() {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(Error('Chromium disconnected'))
    }
    pending.clear()
    if (!closing) process.exit(1)
  }
  exited.then(stop, stop)
  input.on('error', stop)
  output.on('error', stop)
  output.setEncoding('utf8')
  output.on('data', (chunk: string) => {
    buffer += chunk
    if (buffer.length > 32 * 1024 * 1024) stop()
    let end
    while ((end = buffer.indexOf('\0')) !== -1) {
      const packet = JSON.parse(buffer.slice(0, end))
      buffer = buffer.slice(end + 1)
      if (!packet.id) {
        events.emit(packet.method, packet.params, packet.sessionId)
        continue
      }
      const reply = pending.get(packet.id)
      if (!reply) continue
      pending.delete(packet.id)
      clearTimeout(reply.timer)
      if (packet.error) reply.reject(Error('CDP command failed'))
      else reply.resolve(packet.result)
    }
  })
  function session(sessionId?: string) {
    return function send<M extends keyof Commands>(
      method: M,
      ...[params]: Commands[M]['paramsType']
    ): Promise<Commands[M]['returnType']> {
      const id = ++serial
      return new Promise((resolve, reject) => {
        if (closing || pending.size >= 64) return reject(Error('Unavailable'))
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(Error('CDP timeout: ' + method))
        }, limit)
        pending.set(id, {
          resolve: (value) => resolve(value as Commands[M]['returnType']),
          reject,
          timer,
        })
        input.write(JSON.stringify({ id, sessionId, method, params }) + '\0')
      })
    }
  }
  const root = session()
  await root('Browser.setDownloadBehavior', { behavior: 'deny' })
  const attach = async (targetId: string) =>
    (await root('Target.attachToTarget', { targetId, flatten: true })).sessionId
  return {
    root,
    session,
    events,
    attach,
    ready() {
      limit = 8000
    },
    async newCDPSession(page: { targetId: string }) {
      const other = await attach(page.targetId)
      let receive: (data: { sessionId: number; data: string }) => void
      const frame = (
        data: { sessionId: number; data: string },
        source: string,
      ) => {
        if (source === other) receive(data)
      }
      return {
        send: session(other),
        on(_: string, callback: typeof receive) {
          receive = callback
          events.on('Page.screencastFrame', frame)
        },
        async detach() {
          events.off('Page.screencastFrame', frame)
          await root('Target.detachFromTarget', { sessionId: other })
        },
      }
    },
    async close() {
      const request = root('Browser.close')
      closing = true
      const timeout = setTimeout(() => child.kill(), 3000)
      try {
        await request.catch(() => {})
        await exited
      } finally {
        clearTimeout(timeout)
      }
    },
  }
}

// Subscribe before navigating so even a cached document cannot outrun its reply.
export async function navigate(
  events: EventEmitter,
  send: ReturnType<Awaited<ReturnType<typeof launch>>['session']>,
  sessionId: string,
  url: string,
) {
  if (!['https:', 'http:'].includes(new URL(url).protocol))
    throw Error('Invalid URL')
  const loaded = new Set<string>()
  let expected: string | undefined,
    finish: (() => void) | undefined,
    timer: NodeJS.Timeout | undefined
  function ready(event: { name: string; loaderId: string }, source: string) {
    if (source !== sessionId || event.name !== 'DOMContentLoaded') return
    if (event.loaderId === expected) finish?.()
    else if (!expected && loaded.size < 128) loaded.add(event.loaderId)
  }
  events.on('Page.lifecycleEvent', ready)
  try {
    const result = await send('Page.navigate', { url })
    if (result.errorText || result.isDownload) throw Error('Navigation failed')
    expected = result.loaderId
    if (expected && !loaded.has(expected))
      await new Promise<void>((resolve, reject) => {
        finish = resolve
        timer = setTimeout(() => reject(Error('Navigation timed out')), 8000)
      })
  } finally {
    clearTimeout(timer)
    events.off('Page.lifecycleEvent', ready)
  }
}
