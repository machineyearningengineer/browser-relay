import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { serve } from './relay.js'
import { WebSocketServer } from 'ws'
import { catalog, content, invalid, limit, scope, workflowHandoffs } from './tools.js'
import { grantTestAgent } from './testing.js'

const fields = [{ selector: 'input', text: 'Ada' }]
const examples: Record<string, [string, object]> = {
  get_status: ['status', {}],
  inspect_page: ['inspect', { offset: 0 }],
  capture_screenshot: ['screenshot', {}],
  open_url: ['goto', { url: 'https://example.org' }],
  read_page: [
    'read',
    { url: 'https://example.org', format: 'text', render: false, screenshot: false, offset: 0 },
  ],
  go_back: ['back', {}],
  switch_tab: ['tab', { index: 0 }],
  close_tab: ['close', { index: 1 }],
  click_element: ['click', { selector: 'button' }],
  click_point: ['point', { x: 1, y: 2 }],
  scroll_page: ['scroll', { dy: 2 }],
  press_key: ['key', { key: 'Tab' }],
  type_text: ['text', { text: 'Ada' }],
  fill_form: ['fill', { fields }],
  fill_password: [
    'password',
    { selector: '#pw', account: 'ada@example.test', new: true, length: 16 },
  ],
  upload_file: ['upload', { selector: 'input', file: 'sample.txt' }],
  hand_off: ['handoff', { purpose: 'question', wait: false }],
  run_workflow: ['inspect', { source: 'return browser("inspect")' }],
}
// The names before the rename, still called by installed Job Harness 0.8.0.
const legacy: Record<string, string> = {
  get_status: 'browser_status',
  inspect_page: 'browser_inspect',
  capture_screenshot: 'browser_screenshot',
  open_url: 'browser_goto',
  go_back: 'browser_back',
  switch_tab: 'browser_tab',
  close_tab: 'browser_close',
  click_element: 'browser_click',
  click_point: 'browser_point',
  scroll_page: 'browser_scroll',
  press_key: 'browser_key',
  type_text: 'browser_text',
  fill_form: 'browser_form',
  upload_file: 'browser_upload',
  hand_off: 'browser_handoff',
  run_workflow: 'browser_run',
}
const operations = [
  'inspect',
  'screenshot',
  'goto',
  'read',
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
  'password',
]
function valid(name: string) {
  const [, extra] = examples[name]
  if (['get_status', 'inspect_page', 'read_page', 'run_workflow'].includes(name))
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
const navigate = ['open_url', 'read_page', 'go_back', 'switch_tab', 'close_tab']
const interact = [
  'click_element',
  'click_point',
  'scroll_page',
  'press_key',
  'type_text',
  'fill_form',
  'fill_password',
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
    const tags: unknown[] = []
    let sent: Record<string, unknown>
    let reply: object = {}
    let silent = false
    let ops = operations
    let delayStatus = false
    const reconnect = Promise.withResolvers<void>()
    ws.on('connection', (socket) =>
      socket.on('message', async (raw) => {
        const { id, op, ...rest } = JSON.parse(raw.toString())
        sent = rest
        if (silent) return
        calls.push(op)
        tags.push(rest.acpSession)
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
              ...reply,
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
          // It would take the place of the tags sent below.
          ACP_SESSION_TAG: undefined,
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
        async function reject(name: string, args: unknown, reason = /./) {
          const before = calls.length
          const r = await call(name, args)
          assert.equal(r.isError, true, name)
          assert.match(r.content[0].text, reason)
          assert.equal(calls.length, before, name)
        }
        assert.equal(
          (await rpc('server/discover')).instructions,
          instructions,
        )
        assert.equal(
          instructions.includes('last.next'),
          result.tools.some((t) => t.inputSchema.properties.ticket),
        )
        assert.equal(
          instructions.includes('inspect_page'),
          names.includes('inspect_page'),
        )
        for (const name of all.filter((n) => !names.includes(n))) {
          assert.ok(!instructions.includes(name))
          await reject(name, valid(name), /Unknown tool/)
          if (legacy[name])
            await reject(legacy[name], valid(name), /Unknown tool/)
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
              'fill_password',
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
          await reject(
            name,
            { ...args, unknown: true },
            /Unknown argument unknown/,
          )
          await reject(name, null, /must be an object/)
          for (const key of s.required) {
            const { [key]: _, ...rest } = args as Record<string, unknown>
            await reject(name, rest, new RegExp('Missing ' + key))
            await reject(name, { ...args, [key]: null }, new RegExp(key))
          }
          if (name === 'open_url')
            for (const url of ['nonsense', 'file:///etc/passwd', 'https://'])
              await reject(name, { ...args, url }, /http/)
          if (name === 'click_element')
            await reject(name, { ...args, selector: '' }, /empty/)
          if (name === 'click_point')
            for (const at of [{ x: -5 }, { x: 1280 }, { y: 800 }, { y: 0.5 }])
              await reject(name, { ...args, ...at })
          if (name === 'type_text')
{
            await reject(name, { ...args, text: 'x'.repeat(131000) }, /128 KiB/)
            await reject(name, { ...args, text: 'hi \ud83d' }, /broken/)
          }
          if (s.properties.index) await reject(name, { ...args, index: -1 })
          if (name === 'press_key') await reject(name, { ...args, key: 'F12' })
          if (name === 'fill_form') {
            await reject(name, { ...args, fields: [] }, /1 to 50/)
            await reject(name, { ...args, fields: Array(51).fill(fields[0]) })
            await reject(
              name,
              { ...args, fields: [fields[0], { selector: 'input' }] },
              /Missing fields\[1\].text/,
            )
            await reject(
              name,
              {
                ...args,
                fields: [fields[0], { ...fields[0], text: 'x'.repeat(140000) }],
              },
              /128 KiB/,
            )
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
          if (!['fill_form', 'run_workflow', 'get_status'].includes(name))
            assert.deepEqual(sent, name === 'read_page' ? args : { ...args, epoch: 'e' })
          if (name === 'capture_screenshot')
            assert.equal(r.content[1].type, 'image')
          // Accepted under its old name too, with the same arguments, but never
          // listed. Tools added since the rename have no old name.
          if (!legacy[name]) continue
          assert.ok(!names.includes(legacy[name]))
          const again = calls.length
          const old = await call(legacy[name], args)
          assert.ok(!old.isError, JSON.stringify(old))
          assert.ok(calls.slice(again).includes(op as string))
          await reject(legacy[name], { ...args, unknown: true })
        }
        if (expected === all) {
          // Every message a tool sends names its caller, or none if SEAM
          // does not allow the tag.
          for (const [tag, seen] of [
            ['acp:session-41', 'acp:session-41'],
            ['a'.repeat(128), 'a'.repeat(128)],
            ['a'.repeat(129)],
            ['a b'],
            [''],
            [7],
          ])
            for (const name of all) {
              const from = tags.length
              const r = await rpc('tools/call', {
                name,
                arguments: valid(name),
                _meta: { 'org.job-harness/acp-session': tag },
              })
              assert.ok(!r.isError, JSON.stringify(r))
              const sent = tags.slice(from)
              assert.ok(sent.length > 0, name)
              assert.deepEqual(
                sent,
                sent.map(() => seen),
                name,
              )
            }
          // Bounds hold on what the client receives, not only in the helpers.
          reply = { tree: 'x'.repeat(40000) }
          const long = await call('run_workflow', valid('run_workflow'))
          assert.match(long.content[0].text, /\[truncated\]$/)
          assert.ok(Buffer.byteLength(long.content[0].text) <= 16384)
          const page = await call('inspect_page', {})
          assert.ok(Buffer.byteLength(page.content[0].text) <= 16384)
          const failed = await call('run_workflow', {
            source: 'error(string.rep("x", 40000))',
          })
          assert.ok(failed.isError)
          assert.ok(Buffer.byteLength(failed.content[0].text) <= 16384)
          reply = { image: 'x'.repeat(1048577) }
          const shot = await call(
            'capture_screenshot',
            valid('capture_screenshot'),
          )
          assert.match(shot.content[0].text, /exceeds 1 MiB/)
          reply = { effect: 'none' }
          const click = await call('click_element', valid('click_element'))
          assert.equal(JSON.parse(click.content[0].text).effect, 'none')
          reply = {}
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
          // A silent service must not hold up discovery.
          const [current] = ws.clients
          silent = true
          current.close()
          await once(current, 'close')
          assert.equal((await rpc('server/discover')).resultType, 'complete')
          silent = false
          for (const s of ws.clients) s.terminate()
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
  for (const name of ['browser_status', 'get_status,typo'])
    assert.throws(() => catalog(operations, true, scope('', name)), /Unknown/)
  assert.deepEqual(
    catalog(operations, true, scope('', 'get_status, inspect_page')).tools.map(
      (t) => t.name,
    ),
    ['get_status', 'inspect_page'],
  )
  assert.equal(catalog(operations, true, scope('', '')).tools.length, 0)
  // What a workflow may pause for: unset, listed, none, unknown.
  const runs = (handoffs?: string[]) =>
    catalog(operations, true, { ...scope(''), handoffs }).tools.find(
      (x) => x.name === 'run_workflow',
    )! as { _meta?: object; description: string }
  assert.equal(workflowHandoffs(undefined), undefined)
  assert.equal(runs()._meta, undefined)
  assert.deepEqual(workflowHandoffs(''), [])
  assert.doesNotMatch(runs([]).description, /handoff/)
  for (const allowed of [undefined, [], ['authentication', 'verification', 'question']])
    assert.ok(runs(allowed).description.length < 250)
  assert.deepEqual(workflowHandoffs('question'), ['question'])
  assert.throws(() => workflowHandoffs('question,captcha'), /Unknown purpose.*captcha/)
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
  assert.doesNotMatch(limit('é' + tree), /\uFFFD/)

  // Every line is reachable once and whole, from a driver that pages and one
  // that does not, and a line larger than a page never stalls the reader.
  const lines = Array.from({ length: 900 }, (_, i) => `@e${i} button "é ${i}"\n`)
  lines[300] = '@e300 textbox "' + '😀'.repeat(9000) + '"\n'
  for (const pages of [true, false]) {
    let read = ''
    let offset: number | undefined = 0
    let parts = 0
    while (offset !== undefined) {
      assert.ok(++parts < 20)
      const [part] = content(
        {
          mode: 'agent',
          busy: false,
          epoch: 'e',
          last: { next: 't' },
          operations,
          engine: 'test',
          tree: lines.slice(pages ? offset : 0).join(''),
          ...(pages ? { offset } : {}),
        },
        offset,
      )
      assert.ok(Buffer.byteLength(part.text!) <= 16384)
      const r = JSON.parse(part.text!)
      assert.equal(!!r.truncated, r.nextOffset !== undefined)
      assert.ok(r.nextOffset === undefined || r.nextOffset > offset)
      read += r.tree.endsWith('\n') ? r.tree : r.tree + '\n'
      offset = r.nextOffset
    }
    assert.deepEqual(
      read.match(/^@e\d+/gm),
      lines.map((l) => l.split(' ')[0]),
    )
  }
  const many = content({
    mode: 'agent',
    busy: false,
    epoch: 'e',
    last: { next: 't' },
    operations,
    engine: 'test',
    tabs: Array.from({ length: 900 }, () => ({
      host: 'h'.repeat(250),
      active: false,
    })),
    tree: lines.slice(301).join(''),
  })[0].text!
  assert.ok(Buffer.byteLength(many) <= 16384)
  assert.ok(JSON.parse(many).truncated)
  assert.ok(JSON.parse(many).tabs.length > 5)
  // Missing tabs are flagged without sending the reader to an empty page.
  const tabsOnly = JSON.parse(
    content({
      mode: 'agent',
      busy: false,
      epoch: 'e',
      last: { next: 't' },
      operations,
      engine: 'test',
      tabs: Array(900).fill({ host: 'h'.repeat(250), active: false }),
      tree: 'ok\n',
    })[0].text!,
  )
  assert.ok(tabsOnly.truncated)
  assert.equal(tabsOnly.nextOffset, undefined)
  // Tabs never crowd out the page.
  assert.ok(JSON.parse(many).tree.length > 8000)
  // A driver may stop before the adapter's own limit.
  const short = content(
    {
      mode: 'agent',
      busy: false,
      epoch: 'e',
      last: { next: 't' },
      operations,
      engine: 'test',
      tree: 'a\nb\n',
      truncated: true,
      offset: 5,
    },
    5,
  )[0].text!
  assert.equal(JSON.parse(short).nextOffset, 7)
  assert.match(
    invalid({ type: 'string', enum: ['Tab', 'Enter'] }, 'Control+A', 'key')!,
    /key must be one of Tab, Enter/,
  )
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
    const rows = Array.from(
      { length: 300 },
      (_, i) =>
        `<tr><td><a href="/i/${i}">Invoice ${i}</a></td><td><button onclick="document.title='gone ${i}'">Delete ${i}</button></td></tr>`,
    ).join('')
    const site = createServer((req, res) =>
      res
        .writeHead(200, { 'Content-Type': 'text/html' })
        .end(
          req.url === '/labels'
            ? '<title>Failed</title><p>Failed</p><ul aria-label="Sold out"><li>Sold out</li><li>In stock</li></ul><section aria-label="Done"><div>Status: <b>Done</b></div></section><button><span>Pay</span></button>'
            : req.url === '/dense' ? `<table>${rows}</table>` : '<input id="name"><form><input id="pw" type=password aria-label="Password"></form><input type=file><button>OK</button><a target=_blank href="/other">Open</a>',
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
    // The password store's key, as the service manager would provide it.
    mkdirSync(home + '/creds')
    writeFileSync(home + '/creds/browser-relay-passwords', 'k'.repeat(32))
    process.env.CREDENTIALS_DIRECTORY = home + '/creds'
    grantTestAgent(home + '/.browser-relay')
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
    // Off until a person turns it on. Then it still refuses this page, which is
    // on this machine and which the browser opens.
    const why = async () => {
      const refused = await rpc('tools/call', { name: 'read_page', arguments: { url } })
      assert.ok(refused.isError)
      return refused.content[0].text
    }
    assert.match(await why(), /A person can turn it on/)
    writeFileSync(dir + '/reader.json', '{"on":true}')
    assert.match(await why(), /not on the public internet|through a proxy/)
    remaining.delete('read_page')
    await act('open_url', { url })
    await use('capture_screenshot', { epoch: state.epoch })
    await act('fill_form', { fields: [{ selector: '#name', text: 'Ada' }] })
    await act('fill_password')
    assert.deepEqual(state.password, {
      origin: url,
      account: 'ada@example.test',
      created: true,
      filled: 1,
    })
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

    // Every control on a dense page is reachable, and its reference works.
    await act('open_url', { url: url + '/dense' })
    const found = new Set<string>()
    let offset: number | undefined = 0
    let pages = 0
    while (offset !== undefined) {
      await use('inspect_page', { offset })
      for (const [, name] of state.tree.matchAll(/ (?:button|link) "([^"]+)"/g))
        found.add(name)
      offset = state.nextOffset
      assert.ok(++pages < 20)
    }
    assert.equal(found.size, 600)
    console.log(`600 controls read in ${pages} inspections`)
    await use('click_element', {
      selector: state.tree.match(/(@e\d+) button "Delete 299"/)[1],
      epoch: state.epoch,
      ticket: state.last.next,
    })
    // A workflow can read past the first 30,000 characters too.
    const late = await rpc('tools/call', {
      name: 'run_workflow',
      arguments: {
        source: `
          local line, seen = 0, 0
          while true do
            local tree = browser("inspect", line)
            if tree == "" then return tostring(seen) end
            for _ in string.gmatch(tree, "\\n") do line = line + 1 end
            for _ in string.gmatch(tree, ' button "Delete') do seen = seen + 1 end
          end`,
      },
    })
    assert.equal(late.content[0].text, '300')
    // Workflows skip the adapter's checks, so the driver refuses a bad URL itself.
    const address = await rpc('tools/call', {
      name: 'run_workflow',
      arguments: { source: 'browser("inspect"); return browser("goto", "nope")' },
    })
    assert.match(address.content[0].text, /Invalid URL. Nothing reached/)
    // Text is dropped only where a control's own name repeats it.
    await act('open_url', { url: url + '/labels' })
    await use('inspect_page')
    for (const text of ['Failed', 'Sold out', 'In stock', 'Done'])
      assert.ok(state.tree.includes(`StaticText "${text}"`), state.tree)
    assert.match(state.tree, /button "Pay"/)
    assert.ok(!state.tree.includes('StaticText "Pay"'))
    // Refused by the driver before acting, so never reported as uncertain.
    await use('inspect_page')
    const bad = await rpc('tools/call', {
      name: 'click_element',
      arguments: {
        selector: '##',
        epoch: state.epoch,
        ticket: state.last.next,
      },
    })
    assert.match(bad.content[0].text, /Invalid selector. Nothing reached/)
    await use('run_workflow')
    await use('inspect_page')
    await use('hand_off', { epoch: state.epoch })
    assert.equal(state.mode, 'paused')
    assert.deepEqual([...remaining], [])
  },
)
