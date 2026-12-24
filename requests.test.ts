// Which of a page's own requests are held for the core (requests.ts), and
// what the core is told about each.
import test from 'node:test'
import assert from 'node:assert/strict'
import { decide, wanted, type PausedRequest } from './fetch.js'
import { requests } from './requests.js'
import { EventEmitter } from 'node:events'
import { watch } from './watch.js'

const request = (more: Partial<PausedRequest> = {}): PausedRequest => ({
  url: 'https://shop.example/reset/TOKEN',
  method: 'GET',
  resourceType: 'Fetch',
  frameId: 'f',
  navigation: false,
  redirect: false,
  initiator: 'page',
  page: 'agent-tab',
  ...more,
})
const go = { continue: true }

test('only what an agent could have caused is asked about', async () => {
  const asked: any[] = []
  let ok = true
  let covered = false
  requests.begin(false, (line: any) => {
    asked.push(line)
    queueMicrotask(() => requests.answer({ request: line.request, ok, covered, why: 'no' }))
  })
  // Whether this was asked about.
  const held = async (more?: Partial<PausedRequest>) => {
    asked.length = 0
    await decide(request(more))
    return asked.length === 1
  }
  assert.equal(wanted(), false)
  assert.equal(await held(), false)
  requests.set({ on: true, judge: true, live: true })
  assert.equal(wanted(), true)
  // There before the host watched, so it may be an agent's.
  requests.open({ targetId: 'old' })
  requests.watching()
  requests.open({ targetId: 'old' })
  assert.equal(await held({ page: 'old' }), true)
  // Opened by nobody, by such a tab, and by one an agent touched.
  requests.open({ targetId: 'mine' })
  requests.open({ targetId: 'popup', openerId: 'mine' })
  requests.open({ targetId: 'theirs', openerId: 'old' })
  assert.equal(await held({ page: 'mine' }), false)
  assert.equal(await held({ page: 'popup' }), false)
  assert.equal(await held({ page: 'theirs' }), true)
  // The agent looks at one: from then on it is touched, and what it opens.
  assert.equal(requests.touch('mine'), true)
  assert.equal(requests.touch('mine'), false)
  requests.open({ targetId: 'mine' })
  requests.open({ targetId: 'later', openerId: 'mine' })
  assert.equal(await held({ page: 'mine' }), true)
  assert.equal(await held({ page: 'later' }), true)
  assert.equal(await held({ page: 'popup' }), false)
  // Closed, it cannot be told from any other; nor can a worker.
  requests.closed('popup')
  assert.equal(await held({ page: 'popup' }), true)
  assert.equal(await held({ page: undefined }), true)
  assert.equal(await held({ page: undefined, extension: true }), false)
  // These stay in the browser; a file is not a site.
  assert.equal(await held({ url: 'data:,x' }), false)
  assert.deepEqual(await decide(request({ url: 'file:///etc/passwd' })), { block: 'scheme' })
  // The core gets the site, never the path.
  await held({ method: 'POST', from: 'https://a.example' })
  const { request: _, ...said } = asked[0]
  assert.deepEqual(said, {
    class: 'unknown',
    site: 'https://shop.example',
    from: 'https://a.example',
    method: 'POST',
    navigation: false,
    tab: 'agent-tab',
    redirect_of: undefined,
  })
  // A redirect is said to belong to an action's request, and so on down the
  // chain, but only while the core says that request was part of one.
  const redirectOf = async (id: string, of?: string) => {
    await held({ id, redirect: !!of, redirectOf: of })
    return asked[0].redirect_of
  }
  assert.equal(await redirectOf('1'), undefined)
  assert.equal(await redirectOf('2', '1'), undefined)
  covered = true
  assert.equal(await redirectOf('3'), undefined)
  assert.equal(await redirectOf('4', '3'), 'https://shop.example')
  covered = false
  assert.equal(await redirectOf('5', '4'), 'https://shop.example')
  assert.equal(await redirectOf('6', '5'), undefined)
  // An allowed action covers WebSockets from its own tab to its site, set
  // before one is tried, until the next one.
  requests.cover('agent-tab', 'https://shop.example')
  assert.deepEqual(requests.sockets({ page: 'agent-tab' }), { except: ['https://shop.example'] })
  assert.deepEqual(requests.sockets({ page: 'old' }), { except: [] })
  assert.deepEqual(requests.sockets({}), { except: [] })
  requests.cover('agent-tab')
  assert.deepEqual(requests.sockets({ page: 'agent-tab' }), { except: [] })
  // Nor does one outlast the agent's lease.
  requests.cover('agent-tab', 'https://shop.example')
  requests.set({ on: true, judge: true, live: false })
  assert.deepEqual(requests.sockets({ page: 'agent-tab' }), { except: [] })
  assert.equal(await redirectOf('7', '4'), undefined)
  // A refusal blocks, and is told once unless it was only a read.
  ok = false
  assert.deepEqual(await decide(request()), { block: 'policy' })
  assert.equal(requests.stopped(), undefined)
  await decide(request({ method: 'POST' }))
  assert.deepEqual([requests.stopped(), requests.stopped()], ['no', undefined])
  // Many at once: each is answered.
  ok = true
  asked.length = 0
  const all = await Promise.all(Array.from({ length: 200 }, () => decide(request())))
  assert.ok(all.every((v) => 'continue' in v) && asked.length === 200)
  // A person drives.
  requests.set({ on: true, judge: false, live: false })
  assert.equal(await held(), false)
  assert.deepEqual(await decide(request({ method: 'POST' })), go)
  assert.equal(requests.sockets({ page: 'old' }), undefined)
})

test('a WebSocket open before the agent used the tab is counted then, once', async () => {
  const events = new EventEmitter()
  const counted: any[] = []
  const watching = watch(
    events,
    (session) => ({ page: session }),
    () => false,
    (seen) => counted.push(...seen),
    '/nowhere/off',
  )
  const open = (requestId: string, url: string, tab: string) =>
    events.emit('Network.webSocketCreated', { requestId, url }, tab)
  open('1', 'wss://chat.example/x?token=1', 'tab')
  open('2', 'wss://gone.example/', 'tab')
  open('3', 'wss://else.example/', 'other')
  events.emit('Network.webSocketClosed', { requestId: '2' })
  watching.used('tab')
  watching.used('tab')
  await new Promise((r) => setTimeout(r, 200))
  const of = (why: string) => counted.filter((c) => c.why === why).map((c) => [c.site, c.count])
  assert.equal(of('page_socket').length, 3)
  assert.deepEqual(of('open_socket'), [['https://chat.example', 1]])
})
