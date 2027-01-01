// More workers and tabs than one connection takes commands for, and connections that
// are slow or lost as the policy goes on and off.
import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as after } from 'node:timers/promises'
import { until } from '../probes.js'
import { guard } from '../fetch.js'
import { attachBrowser } from './attach.js'
import { borrowed, memory, pages, pair, person, proxy, seen, source, untouched, value } from './testing.js'

// A connection takes 64 commands at once, and a person can have more workers than that.
for (const [count, delay] of [[62, 20], [62, 100], [80, 20], [80, 100]])
  test(`the policy goes on and off where a person has ${count} workers, ${delay} ms away`, { timeout: 60000 }, async (t) => {
    const p = await person(t)
    const many = async (name: string) => {
      await value(p.theirs, `(globalThis.more??=[]).push(...Array.from({length:${count}},(_,i)=>new SharedWorker('/${name}-'+i+'.js')));0`)
      await until(async () => p.count(name) === count, 'the workers to run', 20000)
    }
    await many('before')
    const wires = [await proxy(t, p.url), await proxy(t, p.url)]
    const from = source(wires[0].url)
    const lines: string[] = []
    const b = await attachBrowser(from, memory(), { policed: true, patience: 0, log: (line) => lines.push(line) })
    from.url = async () => wires[1].url
    b.ready()
    for (const wire of wires) wire.delay = delay
    const last = () => wires[0].sent.findLast((x) => x.method === 'Target.setAutoAttach' && !x.sessionId)?.params.autoAttach
    for (const lost of [false, true]) {
      await b.spare(() => {}, () => ({ except: [] }))
      const held = await guard(b, undefined, undefined, () => ({ except: [] }), async () => ({ continue: true }))
      assert.deepEqual(lines, [])
      assert.equal(wires[1].open(), 1)
      // Each is let go while the policy is on, and again once it is off.
      await until(async () => !(await p.attached()), 'each to be let go', 10000)
      const off = Promise.all([b.unspare(), held()])
      if (lost) wires[1].cut()
      await off
      await until(async () => !wires[1].open(), 'the second connection to go', 5000)
      await until(async () => !last(), 'nothing to be attached to', 10000)
      await after(2 * delay + 100)
      assert.equal(await p.attached(), 0)
      // Nothing attaches to what starts from here on.
      const ids = seen(wires[0], '.js')
      await many(lost ? 'lost' : 'off')
      await after(2 * delay)
      assert.deepEqual(ids(), [])
    }
    await b.close()
  })

for (const lost of [false, true])
  test(`nothing of a person's stays attached where many workers run as the policy goes off${lost ? ' and the second connection is lost' : ''}`, { timeout: 60000 }, async (t) => {
    const p = await person(t)
    const { b, wire, other, held } = await pair(t, p.url, [0, 0], async () => ({ continue: true }))
    b.ready()
    const many = async (name: string) => {
      await value(p.theirs, `(globalThis.more??=[]).push(...Array.from({length:100},(_,i)=>new SharedWorker('/${name}-'+i+'.js')));0`)
      await until(async () => p.count(name) === 100, 'the workers to run', 20000)
    }
    await many('before')
    await until(async () => !(await p.attached()), 'each to be let go', 5000)
    // The change attaches to all of them again, and the browser is slow to let them go.
    let hear = () => {}
    const slow = new Promise<void>((resolve) => (hear = resolve))
    wire.wait = (x) => (x.method === 'Target.detachFromTarget' ? slow : undefined)
    const off = Promise.all([b.unspare(), held()])
    if (lost) other.cut()
    await after(300)
    hear()
    await off
    await until(async () => !(await p.attached()), 'each to be let go', 5000)
    await after(300)
    const late = seen(wire, '.js')
    await many('after')
    assert.deepEqual(late(), [])
    await b.close()
  })

test("none of a person's many tabs stays attached once the policy is on", { timeout: 60000 }, async (t) => {
  const { url, owner } = await borrowed(t)
  const opened = new Set<string>()
  for (let i = 0; i < 4; i++)
    for (const { targetId } of await Promise.all(Array.from({ length: 25 }, () => owner('Target.createTarget', { url: 'about:blank' })))) opened.add(targetId)
  const wire = await proxy(t, url)
  const b = await attachBrowser(source(wire.url), memory(), { policed: true, patience: 0 })
  b.ready()
  wire.delay = 20
  await guard(b, undefined, undefined, () => ({ except: [] }), async () => ({ continue: true }))
  await until(async () => !(await owner('Target.getTargets')).targetInfos.some((x) => x.attached && opened.has(x.targetId)), 'each to be let go', 5000)
  await b.close()
})

test("each of Relay's many tabs is let go as the policy goes off", { timeout: 60000 }, async (t) => {
  const { url, owner } = await borrowed(t)
  const wire = await proxy(t, url)
  const b = await attachBrowser(source(wire.url), memory(), { policed: true, patience: 0 })
  b.ready()
  const [{ browserContextId }] = await pages(b)
  for (let i = 0; i < 3; i++) await Promise.all(Array.from({ length: 25 }, () => owner('Target.createTarget', { url: 'about:blank', browserContextId })))
  wire.sent.length = 0
  const held = await guard(b, undefined, undefined, () => ({ except: [] }), async () => ({ continue: true }))
  const holding = new Set(wire.sent.filter((x) => x.method === 'Fetch.enable' && x.sessionId).map((x) => x.sessionId!))
  assert.ok(holding.size > 75)
  wire.delay = 5
  await held()
  for (const x of wire.sent) if (x.method === 'Target.detachFromTarget') holding.delete(x.params.sessionId)
  assert.equal(holding.size, 0)
  await b.close()
})

test("a person's slow worker runs where the first connection is lost as the policy goes off", { timeout: 60000 }, async (t) => {
  const p = await person(t, 1500)
  const { b, wire, other, held } = await pair(t, p.url, [0, 0], async () => ({ continue: true }))
  b.ready()
  const ids = [seen(wire, '/shared.js'), seen(other, '/shared.js')]
  wire.delay = 200
  other.delay = 100
  await p.start()
  await until(async () => ids.every((x) => x().length), 'the workers', 5000)
  const off = Promise.allSettled([b.unspare(), held()])
  wire.cut()
  await p.ran()
  await off
  // It is not kept for longer than that.
  await until(async () => !other.open(), 'the second connection to go', 5000)
  untouched([wire, other], ids.flatMap((x) => x()))
  await b.close()
})
