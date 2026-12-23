// Which of a page's own requests are held for the core (requests.ts), and
// what the core is told about each.
import test from 'node:test'
import assert from 'node:assert/strict'
import { decide, wanted, type PausedRequest } from './fetch.js'
import { requests } from './requests.js'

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
  requests.begin(false, (line: any) => {
    asked.push(line)
    queueMicrotask(() => requests.answer({ request: line.request, ok, why: 'no' }))
  })
  // Whether this was asked about.
  const held = async (more?: Partial<PausedRequest>) => {
    asked.length = 0
    await decide(request(more))
    return asked.length === 1
  }
  assert.equal(wanted(), false)
  assert.equal(await held(), false)
  requests.set({ on: true, judge: true })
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
    covered: false,
  })
  // An allowed action covers its own tab and site, until the next one.
  const covered = async (more?: Partial<PausedRequest>) => (await held(more), asked[0].covered)
  requests.cover('agent-tab', 'https://shop.example')
  assert.equal(await covered(), true)
  assert.equal(await covered({ page: 'old' }), false)
  assert.equal(await covered({ url: 'https://other.example/' }), false)
  requests.cover('agent-tab')
  assert.equal(await covered(), false)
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
  requests.set({ on: true, judge: false })
  assert.equal(await held(), false)
  assert.deepEqual(await decide(request({ method: 'POST' })), go)
  assert.equal(requests.stopsSockets({ page: 'old' }), false)
})
