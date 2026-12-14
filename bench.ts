import { chromium } from 'playwright'
import { performance } from 'node:perf_hooks'
const b = await chromium.launch({
  chromiumSandbox: true,
})
try {
  const page = await b.newPage({ viewport: { width: 1280, height: 800 } })
  await page.setContent(
    '<h1>Browser measurement</h1>' +
      '<label>Details<input></label><button>Next</button>'.repeat(40),
  )
  const sample = async (name, fn) => {
    await fn()
    let bytes = 0,
      ms: number[] = []
    for (let i = 0; i < 30; i++) {
      const start = performance.now()
      const v = await fn()
      ms.push(performance.now() - start)
      bytes += Buffer.byteLength(v)
    }
    ms.sort((a, b) => a - b)
    console.log(
      name,
      'median ms',
      ms[15].toFixed(1),
      'p95 ms',
      ms[28].toFixed(1),
      'mean bytes',
      Math.round(bytes / 30),
    )
  }
  await sample('snapshot', () => page.ariaSnapshot({ mode: 'ai' }))
  await sample('JPEG', () => page.screenshot({ type: 'jpeg', quality: 65 }))
  const cdp = await page.context().newCDPSession(page)
  // Raw protocol output has no compact refs. This isolates the observation
  // primitive, not end-to-end native daemon or agent performance.
  await sample('CDP raw AX JSON', async () =>
    JSON.stringify(await cdp.send('Accessibility.getFullAXTree')),
  )
  let frames = 0,
    bytes = 0
  cdp.on('Page.screencastFrame', ({ data, sessionId }) => {
    frames++
    bytes += Buffer.byteLength(data, 'base64')
    cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {})
  })
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 65 })
  await new Promise((r) => setTimeout(r, 2000))
  console.log('idle 2s', frames, 'frames', bytes, 'bytes')
  frames = bytes = 0
  await page.evaluate(
    () =>
      new Promise<void>((done) => {
        const start = performance.now()
        const step = () => {
          document.querySelector('h1')!.textContent = String(performance.now())
          if (performance.now() - start < 2000) requestAnimationFrame(step)
          else done()
        }
        step()
      }),
  )
  console.log('active 2s', frames, 'frames', bytes, 'bytes')
} finally {
  await b.close()
}
