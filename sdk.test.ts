import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { once } from 'node:events'
import { serve } from './relay.js'
import { run } from './sdk.js'
import { socket } from './client.js'
import { grantTestAgent } from './testing.js'

test(
  'SDK limits steps, revokes callbacks and cannot resume through takeover',
  { timeout: 15000 },
  async (t) => {
    const home = mkdtempSync('/tmp/br-sdk-'),
      dir = join(home, '.browser-relay', 'demo')
    const old = process.env.HOME
    mkdirSync(dir, { recursive: true })
    grantTestAgent(dirname(dir))
    const stop = await serve(dir)
    process.env.HOME = home
    const human = socket(join(dir, 'viewer.sock'))
    t.after(async () => {
      if (old === undefined) delete process.env.HOME
      else process.env.HOME = old
      human.terminate()
      await stop()
      rmSync(home, { recursive: true, force: true })
    })
    await once(human, 'open')
    const change = (op, epoch) =>
      new Promise<{ epoch: string }>((resolve) => {
        const listen = (raw, binary) => {
          if (binary) return
          const s = JSON.parse(raw.toString())
          if (
            s.mode === (op === 'take' ? 'human' : 'agent') &&
            s.epoch !== epoch
          ) {
            human.off('message', listen)
            resolve(s)
          }
        }
        human.on('message', listen)
        human.send(JSON.stringify({ op, epoch }))
      })
    let saved
    await run('demo', async (call) => {
      saved = call
      await assert.rejects(call('device_approval'), /Invalid workflow/)
      await assert.rejects(call('inspect', { id: 10 }), /Invalid workflow/)
      await assert.rejects(call('read', { url: 'https://a.test/' }), /Invalid workflow/)
      const snapshot = await call('inspect')
      const mine = await change('take', snapshot.epoch)
      await change('release', mine.epoch)
      await assert.rejects(call('inspect'), /Control changed/)
    })
    await assert.rejects(saved('inspect'), /closed/)
    await run(
      'demo',
      async (call) => {
        await call('inspect')
        await assert.rejects(call('inspect'), /out of steps/)
      },
      { maxSteps: 1 },
    )
    const abort = new AbortController()
    await assert.rejects(
      run(
        'demo',
        async (call) => {
          await call('inspect')
          abort.abort()
          await call('inspect')
        },
        { signal: abort.signal },
      ),
      { name: 'AbortError' },
    )
  },
)
