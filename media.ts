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
    let firstLogged = false
    console.error(`DIAG-MEDIA ${Date.now()} reset id=${id} page=${!!page} epoch=${epoch?.slice(0, 8)}`)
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
        if (!firstLogged) {
          firstLogged = true
          console.error(`DIAG-MEDIA ${Date.now()} first frame id=${id} epoch=${epoch?.slice(0, 8)}`)
        }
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
      console.error(`DIAG-MEDIA ${Date.now()} startScreencast id=${id}`)
      await cdp.send('Page.startScreencast', {
        format: 'jpeg',
        quality: 65,
        maxWidth: 1280,
        maxHeight: 800,
      })
    } catch (e) {
      console.error(`DIAG-MEDIA ${Date.now()} start failed id=${id} ${e}`)
      if (id === version) timer = setTimeout(() => reset(page, epoch), 500)
    }
  }
}
