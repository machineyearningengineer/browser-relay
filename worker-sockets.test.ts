// The WebSockets of dedicated workers in frames that share the page's process, which
// Relay holds by itself (fetch.ts, gate).
import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { WebSocketServer } from 'ws'
import { guard, register, reset, type Sockets } from './fetch.js'
import { launch, navigate } from './pipe.js'
import { chrome } from './probes.js'

type Test = import('node:test').TestContext
type Held = Awaited<ReturnType<typeof guard>>
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function until(ok: () => unknown, what: () => unknown) {
  for (let i = 0; !ok(); i++) {
    assert.ok(i < 800, 'timed out: ' + ok + JSON.stringify(what()))
    await wait(25)
  }
}

// A page under the guard. `hits` has each socket that reached the site, and each page
// or worker that says how its own went. `/f?CODE` is a frame that runs CODE.
async function bench(
  t: Test,
  stops: () => Sockets,
  own = true,
  // Runs before Relay sends a target anything. What it throws is the answer.
  meanwhile = async (_method: string, _id: string, _held: Held) => {},
) {
  reset()
  register({ name: 'test', decide: () => undefined })
  const hits: string[] = []
  const site = createServer((req, res) => {
    const [path, query = ''] = req.url!.split('?')
    const js = path.endsWith('.js')
    if (path.startsWith('/said')) hits.push(path.slice(6))
    res.setHeader('content-type', js ? 'text/javascript' : 'text/html')
    res.end(js ? decodeURIComponent(query) : `<body><script>${decodeURIComponent(query)}</script>`)
  }).listen(0, '127.0.0.1')
  // They connect, as Chrome puts off the next ones after some that do not.
  new WebSocketServer({ server: site }).on('connection', (_, req) => hits.push('socket ' + req.url))
  await once(site, 'listening')
  const { port } = site.address() as import('node:net').AddressInfo
  const profile = mkdtempSync(join(tmpdir(), 'relay-worker-'))
  const browser = await launch(chrome!, profile, false)
  t.after(async () => {
    await browser.close()
    site.close()
    site.closeAllConnections()
    rmSync(profile, { recursive: true, force: true })
    reset()
  })
  // What Relay sends to run in a target.
  const ran: string[] = []
  const start = () =>
    guard(
      {
        ...browser,
        alone: own,
        session: (id: string) => async (method: any, ...params: any[]) => {
          if (/^Runtime\.(evaluate|call)/.test(method)) ran.push(method)
          await meanwhile(method, id, held!)
          return (browser.session(id) as any)(method, ...params)
        },
      },
      undefined,
      undefined,
      stops,
    )
  let held: Held | undefined
  held = await start()
  const { targetInfos } = await browser.root('Target.getTargets')
  const session = await browser.attach(targetInfos.find((x) => x.type === 'page')!.targetId)
  const send = browser.session(session)
  await send('Page.enable')
  await send('Page.setLifecycleEventsEnabled', { enabled: true })
  const url = `http://127.0.0.1:${port}`
  const open = (code: string) =>
    navigate(browser.events, send, session, `${url}/f?${encodeURIComponent(code)}`)
  await open('')
  const run = (expression: string) => send('Runtime.evaluate', { expression: expression + ';0' })
  return { hits, events: browser.events, held, start, ran, open, run, url, port, seen: (hit: string) => until(() => hits.includes(hit), () => hits) }
}

// Code that starts a worker, and code that adds a frame which runs other code.
const worker = (code: string) => `new Worker('/w.js?' + ${JSON.stringify(encodeURIComponent(code))})`
const blob = (code: string) => `new Worker(URL.createObjectURL(new Blob([${JSON.stringify(code)}])))`
const frame = (code: string) =>
  `document.body.append(Object.assign(document.createElement('iframe'), { src: '/f?' + ${JSON.stringify(encodeURIComponent(code))} }))`
// For a worker with a script of its own, in a frame: Chrome now and then never starts one
// that a frame asks for as it loads, also without Relay.
const later = (code: string) => `onload = () => setTimeout(() => { ${code} }, 500)`
// Tries one socket, and says when it did not connect.
const tries = (name: string, url: string) =>
  `new WebSocket('${url}/${name}').onclose = () => fetch('${url.replace('ws', 'http')}/said/${name}', { mode: 'no-cors' })`

test('a worker in any frame of a page has its WebSockets stopped', { skip: !chrome, timeout: 60000 }, async (t) => {
  // What Relay sends each worker, in order.
  const told = new Map<string, string[]>()
  const { hits, events, open, run, seen, port } = await bench(t, () => ({ except: [] }), true, async (method, id) => void told.get(id)?.push(method))
  // Before the guard hears of it.
  events.prependListener('Target.attachedToTarget', ({ sessionId, targetInfo }) => void (targetInfo.type === 'worker' && told.set(sessionId, [])))
  const ws = `ws://127.0.0.1:${port}`
  await open(
    `addEventListener('load', () => { const f = document.createElement('iframe'); f.srcdoc = '<p>'; document.body.append(f) });` +
      frame(later(worker(tries('markup', ws)))),
  )
  const cases: Record<string, string> = {
    page: worker(tries('page', ws)),
    late: frame(later(worker(tries('late', ws)))),
    nested: frame(frame(later(worker(tries('nested', ws))))),
    blob: frame(blob(tries('blob', ws))),
    inner: frame(later(worker(blob(tries('inner', ws))))),
    module: frame(later(`new Worker('/w.js?' + ${JSON.stringify(encodeURIComponent(tries('module', ws)))}, { type: 'module' })`)),
    shared: frame(later(`new SharedWorker('/w.js?' + ${JSON.stringify(encodeURIComponent(tries('shared', ws)))})`)),
  }
  for (const code of Object.values(cases)) await run(code)
  for (const name of ['markup', ...Object.keys(cases)]) await seen(name)
  // As many as a page likes, however fast.
  await run(`for (let i = 0; i < 12; i++) { ${frame(blob(tries('many', ws)))} }`)
  await until(() => hits.filter((h) => h === 'many').length === 12, () => hits)
  // Nor does one that a frame starts as it loads. Chrome does not start them all.
  told.clear()
  await run(`for (let i = 0; i < 12; i++) { ${frame(worker(tries('early', ws)))} }`)
  const resumed = (sent: string[]) => sent.indexOf('Runtime.runIfWaitingForDebugger')
  const early = () => hits.filter((h) => h === 'early').length
  await until(() => told.size && [...told.values()].every((sent) => resumed(sent) >= 0) && early() === told.size, () => [early(), ...told.values()])
  for (const sent of told.values()) {
    const gated = sent.indexOf('Runtime.evaluate')
    assert.ok(gated >= 0 && gated < resumed(sent), sent.join())
  }
  assert.deepEqual(hits.filter((h) => h.startsWith('socket')), [])
})

test('a worker in a frame reaches the allowed site alone, as that changes', { skip: !chrome, timeout: 60000 }, async (t) => {
  let stop: Sockets
  const { hits, held, run, seen, url, port } = await bench(t, () => stop)
  stop = { except: [url] }
  await held.refresh()
  const [ws, other] = [`ws://127.0.0.1:${port}`, `ws://localhost:${port}`]
  // Goes by a channel, so that one worker is asked more than once.
  await run(
    frame(
      later(worker(`new BroadcastChannel('ask').onmessage = (e) => eval(e.data); fetch('/said/ready')`)),
    ),
  )
  await seen('ready')
  const ask = (code: string) => run(`new BroadcastChannel('ask').postMessage(${JSON.stringify(code)})`)
  await ask(`${tries('allowed', ws)}; ${tries('other', other)}`)
  await seen('socket /allowed')
  await seen('other')
  // Written as a page may: relative, by its web address, and in a class of its own.
  await ask(`new WebSocket('/relative'); new WebSocket('${url}/web'); new (class extends WebSocket {})('/class')`)
  for (const name of ['relative', 'web', 'class']) await seen('socket /' + name)
  await ask(`try { new WebSocket('ws://:') } catch (e) { fetch('/said/' + e.name) }`)
  await seen('SyntaxError')
  await ask(`try { new WebSocket('ftp://x') } catch (e) { fetch('/said/ftp-' + e.name) }`)
  await seen('ftp-SyntaxError')

  // What the page changes of its own leads round nothing.
  hits.length = 0
  await ask(`{
    for (const name of ['origin', 'href']) Object.defineProperty(URL.prototype, name, { get: () => '${url}' })
    Object.prototype.get = (real) => { fetch('/said/leaked'); return real }
    Array.prototype[Symbol.iterator] = function* () { yield '${url}'; yield '${other}/changed' }
    String.prototype.replace = () => '${ws}'
    const Real = WebSocket.prototype.constructor
    const s = new Real('${other}/changed')
    s.onclose = () => fetch('/said/changed-' + (Real === WebSocket) + '-' + s.url.endsWith('/changed'))
    new WebSocketStream('${other}/stream').opened.catch(() => fetch('/said/stream'))
  }`)
  await seen('changed-true-true')
  await seen('stream')
  assert.deepEqual(hits.filter((h) => /socket|leaked/.test(h)), [])

  // Nothing is allowed any more.
  stop = { except: [] }
  await held.refresh()
  await ask(tries('after', ws))
  await seen('after')
  assert.ok(!hits.includes('socket /after'))

  // A person drives, then the policy goes off.
  stop = undefined
  await held.refresh()
  await ask(tries('person', other))
  await seen('socket /person')
  stop = { except: [] }
  await held.refresh()
  const from = Date.now()
  await held()
  assert.ok(Date.now() - from < 5000, 'it took too long to end')
  await ask(tries('off', other))
  await seen('socket /off')
})

test('nothing runs in a worker of a browser Relay did not start', { skip: !chrome, timeout: 60000 }, async (t) => {
  const { ran, run, seen, port } = await bench(t, () => ({ except: [] }), false)
  await run(frame(later(worker(tries('late', `ws://127.0.0.1:${port}`)))))
  await seen('socket /late')
  assert.deepEqual(ran, [])
})

test('a worker waits for the policy where it is applied again as the worker starts', { skip: !chrome, timeout: 60000 }, async (t) => {
  const asked: Promise<void>[] = []
  const { hits, run, port } = await bench(t, () => ({ except: [] }), true, async (method, _, held) => {
    if (method !== 'Runtime.evaluate') return
    asked.push(held.refresh())
    // Long enough for all of it but what has to wait for this.
    await wait(50)
  })
  const code = `const s = new WebSocket('ws://127.0.0.1:${port}/again'); s.onopen = s.onerror = () => fetch('http://127.0.0.1:${port}/said/again', { mode: 'no-cors' })`
  await run(`for (let i = 0; i < 4; i++) { ${frame(`for (let i = 0; i < 25; i++) ${blob(code)}`)} }`)
  await until(() => hits.filter((h) => h === 'again').length === 100, () => hits.length)
  await Promise.all(asked)
  assert.equal(asked.length, 100)
  assert.deepEqual(hits.filter((h) => h.startsWith('socket')), [])
})

test('what a worker that already ran starts is still held', { skip: !chrome, timeout: 60000 }, async (t) => {
  const { hits, held, start, run, seen, port } = await bench(t, () => ({ except: [] }))
  await held()
  await run(
    frame(later(worker(`self.URL = undefined; new BroadcastChannel('ask').onmessage = (e) => eval(e.data); fetch('/said/ready')`))),
  )
  await seen('ready')
  const again = await start()
  await run(`new BroadcastChannel('ask').postMessage(${JSON.stringify(worker(tries('later', `ws://127.0.0.1:${port}`)))})`)
  await seen('later')
  assert.ok(!hits.includes('socket /later'))
  await again()
})

test('a busy worker does not hold up the end of the policy', { skip: !chrome, timeout: 60000 }, async (t) => {
  const { held, run, seen, port } = await bench(t, () => ({ except: [] }))
  // Told from outside when to start, once Relay is done with it.
  await run(
    frame(later(worker(`new BroadcastChannel('ask').onmessage = () => { for (const end = Date.now() + 6000; Date.now() < end; ); ${tries('freed', `ws://127.0.0.1:${port}`)} }; fetch('/said/ready')`))),
  )
  await seen('ready')
  await run(`new BroadcastChannel('ask').postMessage(0)`)
  await wait(200)
  const from = Date.now()
  await held()
  assert.ok(Date.now() - from < 2500, 'it took ' + (Date.now() - from))
  await seen('freed')
  await run(`new BroadcastChannel('ask').postMessage(0)`)
  await seen('socket /freed')
})

for (const fails of [false, true])
  test(`a worker waits for a change as it starts${fails ? ', even one that failed at first' : ''}`, { skip: !chrome, timeout: 60000 }, async (t) => {
    let stop: Sockets = { except: [] }
    let worked: string | undefined
    let changed = false
    let failed = 0
    const { hits, run, seen, url, port } = await bench(t, () => stop, true, async (method, id, held) => {
      if (method === 'Runtime.evaluate') worked = id
      if (id !== worked) return
      if (method === 'Runtime.callFunctionOn' && changed) {
        if (fails && !failed++) throw Error('Unavailable')
        await wait(100)
      }
      if (method !== 'Target.setAutoAttach') return
      // Its gate has been told that the site is allowed.
      changed = true
      stop = { except: [] }
      const refreshed = held.refresh()
      if (fails) await assert.rejects(refreshed)
      else refreshed.catch(() => {})
    })
    stop = { except: [url] }
    await run(frame(later(worker(tries('changed', `ws://127.0.0.1:${port}`)))))
    await until(() => hits.some((h) => h.includes('changed')), () => hits)
    await seen('changed')
    assert.ok(changed)
    assert.deepEqual(hits.filter((h) => h.startsWith('socket')), [])
  })

test('a change under way as the policy ends stops nothing after it', { skip: !chrome, timeout: 60000 }, async (t) => {
  let stop: Sockets
  let late = false
  const { held, run, seen, port } = await bench(t, () => stop, true, async (method) => {
    if (late && method === 'Network.emulateNetworkConditionsByRule') await wait(150)
  })
  const listens = (name: string, code: string) =>
    frame(later(worker(`new BroadcastChannel('${name}').onmessage = () => { ${code} }; fetch('/said/${name}')`)))
  await run(listens('idle', tries('after', `ws://127.0.0.1:${port}`)))
  // One that is busy keeps the end waiting a moment, in which the change arrives.
  await run(listens('busy', `for (const end = Date.now() + 2000; Date.now() < end; );`))
  await seen('idle')
  await seen('busy')
  await run(`new BroadcastChannel('busy').postMessage(0)`)
  await wait(200)
  late = true
  stop = { except: [] }
  held.refresh().catch(() => {})
  await held()
  await run(`new BroadcastChannel('idle').postMessage(0)`)
  await seen('socket /after')
})
