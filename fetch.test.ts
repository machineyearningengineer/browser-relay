// Fetch interception (fetch.ts): handlers decide every request a page makes,
// fail closed, and see whether a navigation is the agent's own goto.
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { intercept, register, reset, type PausedRequest } from './fetch.js'
import { launch, navigate } from './pipe.js'
import { chrome } from './probes.js'

function fake() {
  const events = new EventEmitter()
  const calls: [string, any][] = []
  const send = async (method: string, params?: any) => {
    calls.push([method, params])
    return {}
  }
  const pause = (requestId: string, url: string, extra = {}) =>
    events.emit(
      'Fetch.requestPaused',
      {
        requestId,
        request: { url, method: 'GET' },
        frameId: 'main',
        resourceType: 'Document',
        ...extra,
      },
      's1',
    )
  const settled = async (n: number) => {
    for (let i = 0; i < 100; i++) {
      const done = calls.filter(([m]) =>
        /^Fetch\.(continue|fail)Request$/.test(m),
      )
      if (done.length >= n) return done
      await new Promise((r) => setTimeout(r, 5))
    }
    throw Error('Requests left paused')
  }
  return { events, send, calls, pause, settled }
}

test('with no handler nothing is paused', async () => {
  reset()
  const f = fake()
  await intercept(f.events, f.send, 's1', 'main')
  assert.deepEqual(f.calls, [])
})

test('the first verdict wins and a failing handler blocks', async () => {
  reset()
  const seen: PausedRequest[] = []
  register({
    name: 'record',
    decide: (r) => {
      seen.push(r)
      return undefined
    },
  })
  register({
    name: 'policy',
    decide: (r) => {
      if (r.url.endsWith('/boom')) throw Error('broken')
      return r.url.endsWith('/blocked') ? { block: 'not allowed' } : undefined
    },
  })
  register({ name: 'later', decide: () => ({ block: 'never reached first' }) })
  assert.throws(
    () => register({ name: 'later', decide: () => undefined }),
    /already/,
  )
  const f = fake()
  const lines: string[] = []
  await intercept(
    f.events,
    f.send,
    's1',
    'main',
    (u) => u === 'https://a.test/',
    (l) => lines.push(l),
  )
  assert.deepEqual(f.calls[0], [
    'Fetch.enable',
    { patterns: [{ urlPattern: '*', requestStage: 'Request' }] },
  ])
  f.pause('1', 'https://a.test/blocked?secret=1')
  f.pause('2', 'https://a.test/boom')
  f.pause('3', 'https://a.test/', { redirectedRequestId: '0' })
  f.events.emit('Fetch.requestPaused', { requestId: 'x' }, 'other-session')
  const done = await f.settled(3)
  const by = Object.fromEntries(done.map(([m, p]) => [p.requestId, m]))
  assert.deepEqual(by, {
    '1': 'Fetch.failRequest',
    '2': 'Fetch.failRequest',
    '3': 'Fetch.failRequest',
  })
  assert.equal(seen.length, 3)
  // A redirect to the agent's URL is still the page's.
  assert.equal(seen[2].redirect, true)
  assert.equal(seen[2].initiator, 'page')
  assert.ok(
    lines.every((l) => !l.includes('secret')),
    'logs carry no URL',
  )
  reset()
})

test(
  'a real page: blocked requests never leave, and navigations are told apart',
  { skip: !chrome, timeout: 60000 },
  async (t) => {
    reset()
    const hits: string[] = []
    const server = createServer((req, res) => {
      hits.push(req.url!)
      if (req.url === '/r')
        return res.writeHead(302, { Location: '/final' }).end()
      const body: Record<string, string> = {
        '/': `<title>start</title><script>
          fetch('/blocked').then(() => document.title = 'leaked', () => document.title = 'blocked')
        </script>`,
        '/go': `<title>go</title><script>location.href = '/r'</script>`,
        '/final': '<title>final</title>',
      }
      res
        .writeHead(200, { 'Content-Type': 'text/html' })
        .end(body[req.url!] ?? '')
    }).listen(0, '127.0.0.1')
    await once(server, 'listening')
    const origin = `http://127.0.0.1:${(server.address() as any).port}`
    const profile = mkdtempSync(join(tmpdir(), 'relay-fetch-'))
    const browser = await launch(chrome!, profile, false)
    t.after(async () => {
      await browser.close()
      server.close()
      rmSync(profile, { recursive: true, force: true })
      reset()
    })
    const seen: PausedRequest[] = []
    register({
      name: 'test',
      decide: (r) => {
        seen.push(r)
        return r.url.endsWith('/blocked') ? { block: 'test' } : undefined
      },
    })
    const { targetInfos } = await browser.root('Target.getTargets')
    const target = targetInfos.find((t: any) => t.type === 'page')
    const sessionId = await browser.attach(target!.targetId)
    const send = browser.session(sessionId)
    await send('Page.enable')
    await send('Page.setLifecycleEventsEnabled', { enabled: true })
    let goto: string | undefined
    await intercept(
      browser.events,
      send,
      sessionId,
      target!.targetId,
      (url) => {
        const mine = url === goto
        goto = undefined
        return mine
      },
    )
    const title = async (want: string) => {
      for (let i = 0; i < 100; i++) {
        const { result } = await send('Runtime.evaluate', {
          expression: 'document.title',
        })
        if (result.value === want) return
        await new Promise((r) => setTimeout(r, 50))
      }
      assert.fail('title never became ' + want)
    }
    goto = origin + '/'
    await navigate(browser.events, send, sessionId, origin + '/')
    await title('blocked')
    assert.ok(
      !hits.includes('/blocked'),
      'the blocked request reached the server',
    )
    // /go moves on by script before it finishes loading, so it is started
    // directly rather than awaited as a finished navigation.
    goto = origin + '/go'
    await send('Page.navigate', { url: origin + '/go' })
    await title('final')
    const docs = seen
      .filter((r) => r.navigation)
      .map((r) => [new URL(r.url).pathname, r.initiator, r.redirect])
    assert.deepEqual(docs, [
      ['/', 'agent', false],
      ['/go', 'agent', false],
      ['/r', 'page', false],
      ['/final', 'page', true],
    ])
    // The page's own request was decided too, and is no navigation. (Chromium
    // reports fetch() as XHR or Fetch depending on version.)
    assert.ok(seen.some((r) => r.url.endsWith('/blocked') && !r.navigation))
  },
)
