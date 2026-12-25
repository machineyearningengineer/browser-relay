// There is no capture loop on idle pages. Keep one pending frame across the
// Chromium -> driver boundary, and drop superseded frames under backpressure.
import type { Tab } from './protocol.js'
interface Capture {
  detach(): Promise<void>
  on(
    event: 'Page.screencastFrame',
    listener: (data: { sessionId: number; data: string }) => void,
  ): unknown
  send(
    method: 'Page.screencastFrameAck',
    params: { sessionId: number },
  ): Promise<unknown>
  send(
    method: 'Page.startScreencast',
    params: {
      format: 'jpeg'
      quality: number
      maxWidth: number
      maxHeight: number
    },
  ): Promise<unknown>
}
/** Stream changes, each made once and in the order read. */
export function ordered<M extends { epoch: string }>(make: (msg: M) => void) {
  const held = new Set<() => void>()
  let epoch: string | undefined
  const flush = () => {
    for (const change of [...held]) change()
  }
  return {
    flush,
    /** Makes a change, or returns it to be made after the action before it. */
    add(msg: M, now: boolean) {
      const change = () => {
        if (!held.delete(change)) return
        epoch = msg.epoch
        make(msg)
      }
      held.add(change)
      if (!now && msg.epoch !== epoch) return change
      flush()
    },
  }
}
export function media<P extends { isClosed(): boolean }>(
  context: { newCDPSession(page: P): Promise<Capture> },
  tabs: () => Tab[],
  emit: (data: object) => void,
) {
  let version = 0,
    session: Capture | undefined,
    timer: NodeJS.Timeout | undefined
  return async function reset(page: P | null | undefined, epoch: string) {
    const id = ++version
    const prev = session
    clearTimeout(timer)
    timer = session = undefined
    if (prev) await prev.detach().catch(() => {})
    if (id !== version || !page || page.isClosed()) return
    try {
      const cdp = await context.newCDPSession(page)
      if (id !== version) {
        await cdp.detach()
        return
      }
      session = cdp
      let latest: string | undefined
      cdp.on('Page.screencastFrame', ({ sessionId, data }) => {
        cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {})
        if (id !== version) return
        latest = data
        if (!timer)
          timer = setTimeout(function flush() {
            if (process.stdout.writableNeedDrain) {
              timer = setTimeout(flush, 50)
              return
            }
            timer = undefined
            emit({ frame: latest, tabs: tabs(), epoch })
            latest = undefined
          }, 50)
      })
      await cdp.send('Page.startScreencast', {
        format: 'jpeg',
        quality: 65,
        maxWidth: 1280,
        maxHeight: 800,
      })
    } catch {
      if (id === version) timer = setTimeout(() => reset(page, epoch), 500)
    }
  }
}
