#!/usr/bin/env node
// Minimal alternative driver. The agent can navigate and read but never click.
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { launch, navigate } from '../pipe.js'
import { media } from '../media.js'
const [dir, , binary] = process.argv.slice(2)
const b = await launch(binary, join(dir, 'reader'), false)
const { targetId } = (await b.root('Target.getTargets')).targetInfos.find(
  (t) => t.type === 'page',
)!
const id = await b.attach(targetId)
const send = b.session(id)
await send('Page.enable')
await send('Page.setLifecycleEventsEnabled', { enabled: true })
const emit = (message: object) =>
  process.stdout.write(JSON.stringify(message) + '\n')
const page = { targetId, isClosed: () => false }
let host = 'New tab'
const tabs = () => [{ host, active: true }]
const stream = media<typeof page>(b, tabs, emit)
await send('Emulation.setDeviceMetricsOverride', {
  width: 1280,
  height: 800,
  deviceScaleFactor: 1,
  mobile: false,
})
emit({ protocol: 1, operations: ['inspect', 'goto'] })
for await (const line of createInterface({ input: process.stdin })) {
  const { stream: enabled, action: a, epoch } = JSON.parse(line)
  if (enabled !== undefined) {
    void stream(enabled ? page : null, epoch)
    continue
  }
  try {
    if (a.op === 'goto') {
      await navigate(b.events, send, id, a.url)
      host = new URL((await send('Page.getFrameTree')).frameTree.frame.url)
        .hostname
      emit({ result: {} })
    } else if (a.op === 'inspect') {
      const { nodes } = await send('Accessibility.getFullAXTree')
      emit({
        result: {
          tabs: tabs(),
          tree: nodes
            .map((n) => n.name?.value)
            .filter(Boolean)
            .join('\n')
            .slice(0, 30000),
        },
      })
    } else throw Error()
  } catch {
    emit({ error: true })
  }
}
await b.close()
