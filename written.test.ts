// How long a changed login is watched. sync-kill.test.ts has what happens when
// a process is lost.
import test from 'node:test'
import assert from 'node:assert/strict'
import { writes } from './written.js'

test('a change is watched for 65 seconds of a computer that is awake', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const root = async () => ({ processInfo: [{ id: 1, type: 'browser' }, { id: 2, type: 'network.mojom.NetworkService' }] })
  const written = writes({ root } as any)
  assert.equal(written.watching(), false)
  await written.during(async () => t.mock.timers.tick(200000))
  // Asleep, the clock goes on and Chrome writes nothing.
  const now = Date.now()
  t.mock.method(Date, 'now', () => now + 3600000)
  t.mock.timers.tick(64000)
  assert.equal(written.watching(), true)
  t.mock.timers.tick(1500)
  assert.equal(written.watching(), false)
})
