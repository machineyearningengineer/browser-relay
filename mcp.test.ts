import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { serve } from './relay.js'
import { WebSocketServer } from 'ws'
import { catalog, content, limit, scope } from './tools.js'

const fields = [{ selector: 'input', text: 'Ada' }]
const examples: Record<string, [string, object]> = {
  get_status: ['status', {}],
  inspect_page: ['inspect', {}],
  capture_screenshot: ['screenshot', {}],
  open_url: ['goto', { url: 'https://example.org' }],
  go_back: ['back', {}],
  switch_tab: ['tab', { index: 0 }],
  close_tab: ['close', { index: 1 }],
  click_element: ['click', { selector: 'button' }],
  click_point: ['point', { x: 1, y: 2 }],
  scroll_page: ['scroll', { dy: 2 }],
  press_key: ['key', { key: 'Tab' }],
  type_text: ['text', { text: 'Ada' }],
  fill_form: ['fill', { fields }],
  upload_file: ['upload', { selector: 'input', file: 'sample.txt' }],
  hand_off: ['handoff', { purpose: 'question', wait: false }],
  run_workflow: ['inspect', { source: 'return browser("inspect")' }],
}
const operations = [
  'inspect',
  'screenshot',
  'goto',
  'back',
  'tab',
  'close',
  'click',
  'point',
  'scroll',
  'key',
  'text',
  'fill',
  'upload',
  'select',
]
function valid(name: string) {
  const [, extra] = examples[name]
  if (['get_status', 'inspect_page', 'run_workflow'].includes(name))
    return extra
  return {
    ...extra,
    epoch: 'e',
    ...(['capture_screenshot', 'hand_off'].includes(name)
      ? {}
      : { ticket: 't' }),
  }
}
const observe = ['get_status', 'inspect_page', 'capture_screenshot']
const navigate = ['open_url', 'go_back', 'switch_tab', 'close_tab']
const interact = [
  'click_element',
  'click_point',
  'scroll_page',
  'press_key',
  'type_text',
  'fill_form',
  'upload_file',
]
const all = Object.keys(examples)

test(
  'MCP CLI discovery and dispatch agree across scopes',
  { timeout: 30000 },
  async (t) => {
    const home = mkdtempSync('/tmp/br-mcp-')
    const dir = home + '/.browser-relay/default'
    mkdirSync(dir, { recursive: true })
    const server = createServer()
    const ws = new WebSocketServer({ server })
    const calls: string[] = []
    let ops = operations
    let delayStatus = false
    const reconnect = Promise.withResolvers<void>()
    ws.on('connection', (socket) =>
      socket.on('message', async (raw) => {
        const { id, op } = JSON.parse(raw.toString())
        calls.push(op)
        if (delayStatus && op === 'status') {
          reconnect.resolve()
          await new Promise((resolve) => setTimeout(resolve, 50))
        }
        socket.send(
          JSON.stringify({
            id,
            result: {
              mode: 'agent',
              busy: false,
              epoch: 'e',
              last: { next: 't' },
              operations: ops,
              engine: 'custom',
              keys: ['Tab', 'Enter'],
              slot: 2,
              purpose: null,
              ...(op === 'inspect' ? { tree: 'ok' } : {}),
              ...(op === 'screenshot' ? { image: 'YWJj' } : {}),
            },
          }),
        )
      }),
    )
    server.listen(dir + '/agent.sock')
    await once(server, 'listening')
    t.after(() => {
      ws.close()
      server.close()
      rmSync(home, { recursive: true, force: true })
    })
    async function check(
      query: string,
      expected: string[],
      allow?: string[],
      driver = operations,
    ) {
      ops = driver
      const child = spawn(process.execPath, ['cli.js', 'mcp' + query], {
        env: {
          ...process.env,
          HOME: home,
          BROWSER_RELAY_MCP_TOOLS: allow?.join(','),
        },
        stdio: ['pipe', 'pipe', 'inherit'],
      })
      const lines = createInterface({ input: child.stdout })[
        Symbol.asyncIterator
      ]()
      let id = 0
      async function rpc(method: string, params = {}) {
        child.stdin.write(JSON.stringify({ method, id: ++id, params }) + '\n')
        return JSON.parse((await lines.next()).value!).result
      }
      const call = (name: string, args: unknown) =>
        rpc('tools/call', { name, arguments: args })
      try {
        const { instructions } = await rpc('initialize')
        const result = await rpc('tools/list')
        const names = result.tools.map((x) => x.name)
        assert.deepEqual(names, expected)
        assert.ok(
          names.length < 25 &&
            Buffer.byteLength(JSON.stringify(result)) < 24000,
        )
        async function reject(name: string, args: unknown) {
          const before = calls.length
          assert.equal((await call(name, args)).isError, true, name)
          assert.equal(calls.length, before, name)
        }
        for (const name of all.filter((n) => !names.includes(n))) {
          assert.ok(!instructions.includes(name))
          await reject(name, valid(name))
        }
        for (const {
          name,
          inputSchema: s,
          annotations,
          description,
        } of result.tools) {
          assert.ok(Object.hasOwn(examples, name), name)
          assert.ok(description.length < 250)
          assert.equal(s.type, 'object')
          assert.equal(s.additionalProperties, false)
          assert.ok(!s.oneOf && !s.anyOf)
          assert.deepEqual(annotations, {
            readOnlyHint: name === 'get_status',
            destructiveHint: [
              'open_url',
              'go_back',
              'close_tab',
              'click_element',
              'click_point',
              'type_text',
              'press_key',
              'fill_form',
              'upload_file',
              'run_workflow',
            ].includes(name),
            openWorldHint: !['get_status', 'hand_off'].includes(name),
          })
          const [op] = examples[name]
          const args = valid(name)
          assert.deepEqual(
            Object.keys(s.properties).sort(),
            Object.keys(args).sort(),
          )
          await reject(name, { ...args, unknown: true })
          await reject(name, null)
          if (s.properties.index) await reject(name, { ...args, index: -1 })
          if (name === 'press_key') await reject(name, { ...args, key: 'F12' })
          if (name === 'fill_form') {
            await reject(name, {
              ...args,
              fields: [...fields, { ...fields[0], unknown: true }],
            })
            const select = { ...args, fields: [{ ...fields[0], op: 'select' }] }
            if (!ops.includes('select')) await reject(name, select)
            else assert.ok(!(await call(name, select)).isError)
          }
          if (name === 'hand_off')
            await reject(name, { ...args, purpose: 'invalid' })
          const before = calls.length
          const r = await call(name, args)
          assert.ok(!r.isError, JSON.stringify(r))
          assert.ok(calls.slice(before).includes(op as string))
          assert.doesNotMatch(r.content[0].text, /operations|slot|purpose/)
          if (name === 'capture_screenshot')
            assert.equal(r.content[1].type, 'image')
        }
        if (expected === all) {
          const [socket] = ws.clients
          ops = ['inspect']
          delayStatus = true
          socket.close()
          await once(socket, 'close')
          await reject('run_workflow', { source: 'x'.repeat(65537) })
          const before = calls.length
          const send = (method: string, params = {}) =>
            child.stdin.write(
              JSON.stringify({ id: ++id, method, params }) + '\n',
            )
          send('tools/call', {
            name: 'run_workflow',
            arguments: valid('run_workflow'),
          })
          await reconnect.promise
          send('tools/list')
          const next = async () => JSON.parse((await lines.next()).value!)
          assert.equal(
            (await next()).method,
            'notifications/tools/list_changed',
          )
          const replies = [await next(), await next()]
          assert.equal(
            replies.find((r) => r.id === id - 1).result.isError,
            true,
          )
          assert.deepEqual(calls.slice(before), ['status'])
          assert.deepEqual(
            replies.find((r) => r.id === id).result.tools.map((x) => x.name),
            ['get_status', 'inspect_page', 'hand_off'],
          )
          delayStatus = false
        }
      } finally {
        child.stdin.end()
        await once(child, 'close')
      }
    }
    await check('', all)
    await check('?toolsets=workflow', [], undefined, ['inspect'])
    await check('?read_only=true', ['get_status'])
    await check('?toolsets=observe', observe)
    await check('?toolsets=navigate', ['inspect_page', ...navigate])
    await check('?toolsets=interact', ['inspect_page', ...interact])
    await check('?toolsets=control', ['inspect_page', 'hand_off'])
    await check('?toolsets=workflow', ['inspect_page', 'run_workflow'])
    await check('?read_only=false&toolsets=observe,navigate', [
      ...observe,
      ...navigate,
    ])
    await check('?read_only=true&toolsets=interact', [])
    await check(
      '',
      ['inspect_page', 'fill_form'],
      ['inspect_page', 'fill_form', 'run_workflow'],
    )
    await check('', ['get_status'], ['get_status', 'click_element'])
    await check(
      '',
      ['get_status', 'inspect_page', 'fill_form', 'hand_off'],
      all,
      ['inspect', 'fill'],
    )
  },
)

test('filters fail closed and large results stay bounded', () => {
  for (const q of [
    '?read_only=1',
    '?toolsets=no',
    '?tools=x',
    '?read_only=true&read_only=false',
  ])
    assert.throws(() => scope(q))
  assert.ok(
    !catalog(operations, false, scope('')).tools.some(
      (t) => t.name === 'run_workflow',
    ),
  )
  const tabs = [
    { host: 'a', active: true },
    { host: 'b', active: false },
  ]
  const tree = '😀'.repeat(30000)
  const [first] = content({
    mode: 'agent',
    busy: false,
    epoch: 'e',
    last: { next: 't' },
    tabs,
    tree,
    operations,
    engine: 'test',
  })
  assert.ok(Buffer.byteLength(first.text!) <= 16384)
  const result = JSON.parse(first.text!)
  assert.deepEqual(result.tabs, tabs)
  assert.ok(result.truncated)
  assert.equal(result.last.next, 't')
  assert.ok(Buffer.byteLength(limit(tree)) <= 16384)
})

test(
  'every discovered tool runs on an isolated Chromium page',
  { timeout: 30000 },
  async (t) => {
    const home = mkdtempSync('/tmp/br-real-')
    const dir = home + '/.browser-relay/default'
    mkdirSync(dir, { recursive: true })
    const uploads = home + '/uploads'
    mkdirSync(uploads)
    writeFileSync(uploads + '/sample.txt', 'fixture')
    const site = createServer((_, res) =>
      res
        .writeHead(200, { 'Content-Type': 'text/html' })
        .end(
          '<input id="name"><input type=file><button>OK</button><a target=_blank href="/other">Open</a>',
        ),
    ).listen(0, '127.0.0.1')
    let cleanup: (() => Promise<void>) | undefined
    t.after(async () => {
      try {
        await cleanup?.()
      } finally {
        site.close()
        rmSync(home, { recursive: true, force: true })
      }
    })
    await once(site, 'listening')
    const url =
      'http://127.0.0.1:' +
      (site.address() as import('node:net').AddressInfo).port
    const stop = await serve(dir, { uploads })
    const proc = spawn(process.execPath, ['cli.js', 'mcp'], {
      env: { ...process.env, HOME: home, BROWSER_RELAY_MCP_TOOLS: undefined },
      stdio: ['pipe', 'pipe', 'inherit'],
    })
    cleanup = async () => {
      proc.stdin.end()
      if (proc.exitCode === null) await once(proc, 'close')
      await stop()
    }
    const lines = createInterface({ input: proc.stdout })[
      Symbol.asyncIterator
    ]()
    let id = 0
    async function rpc(method: string, params = {}) {
      proc.stdin.write(JSON.stringify({ id: ++id, method, params }) + '\n')
      return JSON.parse((await lines.next()).value!).result
    }
    await rpc('initialize')
    const remaining = new Set(
      (await rpc('tools/list')).tools.map((x) => x.name),
    )
    let state: any
    async function use(name: string, args = examples[name][1]) {
      const result = await rpc('tools/call', { name, arguments: args })
      assert.ok(!result.isError, name + ' ' + result.content[0].text)
      remaining.delete(name)
      if (name !== 'run_workflow') state = JSON.parse(result.content[0].text)
    }
    async function act(name: string, args = examples[name][1]) {
      await use('inspect_page')
      await use(name, { ...args, epoch: state.epoch, ticket: state.last.next })
    }
    await use('get_status')
    await act('open_url', { url })
    await use('capture_screenshot', { epoch: state.epoch })
    await act('fill_form', { fields: [{ selector: '#name', text: 'Ada' }] })
    await act('click_element', { selector: '#name' })
    await act('type_text')
    await act('press_key')
    await act('upload_file', {
      selector: 'input[type=file]',
      file: 'sample.txt',
    })
    await act('scroll_page')
    await act('click_point')
    await act('click_element', { selector: 'a' }).catch((e) =>
      assert.match(e.message, /uncertain/),
    )
    for (let i = 0; i < 50; i++) {
      await use('inspect_page')
      if (state.tabs.length === 2) break
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    assert.equal(state.tabs.length, 2)
    await act('switch_tab', { index: 0 })
    await act('close_tab')
    await act('go_back')
    await use('run_workflow')
    await use('inspect_page')
    await use('hand_off', { epoch: state.epoch })
    assert.equal(state.mode, 'paused')
    assert.deepEqual([...remaining], [])
  },
)
