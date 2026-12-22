import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { serve } from './relay.js'
import { socket } from './client.js'

test(
  'run_workflow chains steps over the adapter connection and returns only the result',
  { timeout: 30000 },
  async (t) => {
    const dir = mkdtempSync('/tmp/relay-run-')
    const site = createServer((_, res) =>
      res
        .writeHead(200, { 'Content-Type': 'text/html' })
        .end(
          '<p>' +
            'Filler text the agent never needs. '.repeat(40) +
            '</p><input aria-label="Name"><button onclick="document.querySelector(\'h1\').textContent=\'Hello \'+document.querySelector(\'input\').value">Greet</button><h1>Ready</h1>',
        ),
    ).listen(0, '127.0.0.1')
    await once(site, 'listening')
    const url =
      'http://127.0.0.1:' +
      (site.address() as import('node:net').AddressInfo).port
    const stop = await serve(dir)
    const proc = spawn(process.execPath, [
      '--input-type=module',
      '-e',
      'import {mcp} from "./client.js";await mcp(process.argv[1])',
      join(dir, 'agent.sock'),
    ])
    const h = socket(join(dir, 'viewer.sock'))
    t.after(async () => {
      h.terminate()
      proc.kill()
      site.close()
      await stop()
      rmSync(dir, { recursive: true, force: true })
    })
    await once(h, 'open')
    const replies = new Map<number, (r: any) => void>()
    createInterface({ input: proc.stdout }).on('line', (line) => {
      const msg = JSON.parse(line)
      replies.get(msg.id)?.(msg.result)
    })
    let id = 0
    const rpc = (method: string, params?: object) =>
      new Promise<any>((resolve) => {
        replies.set(++id, resolve)
        proc.stdin.write(JSON.stringify({ id, method, params }) + '\n')
      })
    const tool = async (name: string, args = {}) => {
      const r = await rpc('tools/call', { name, arguments: args })
      if (r.isError) throw Error(r.content[0].text)
      return r.content[0].text as string
    }
    await rpc('initialize')
    const { tools } = await rpc('tools/list')
    assert.ok(tools.some((x) => x.name === 'run_workflow'))

    // The adapter claims the browser first; the run must reuse that claim.
    JSON.parse(await tool('inspect_page'))
    const result = await tool('run_workflow', {
      source: `
        local bytes = #browser("inspect")
        browser("goto", "${url}")
        local tree = browser("inspect")
        bytes = bytes + #tree
        browser("fill", string.match(tree, '(@e%d+) textbox "Name"'), "Ada")
        browser("click", string.match(tree, '(@e%d+) button "Greet"'))
        tree = browser("inspect")
        bytes = bytes + #tree
        return string.match(tree, 'heading "([^"]+)"') .. "|" .. bytes
      `,
    })
    const [heading, bytes] = result.split('|')
    assert.equal(heading, 'Hello Ada')
    console.log(
      `run_workflow returned ${heading.length} bytes; the three trees it read held ${bytes}`,
    )
    assert.ok(Number(bytes) > 20 * heading.length)

    // The same connection still drives after a fresh inspect.
    const page = JSON.parse(await tool('inspect_page'))
    assert.match(page.tree, /Hello Ada/)
    await tool('click_element', {
      selector: page.tree.match(/(@e\d+) button "Greet"/)[1],
      epoch: page.epoch,
      ticket: page.last.next,
    })

    // A run parked in handoff leaves other requests answered, also when started by
    // its name from before the rename.
    const paused = new Promise<string>((resolve) =>
      h.on('message', (data, binary) => {
        const state = !binary && JSON.parse(data.toString())
        if (state?.mode === 'paused') resolve(state.epoch)
      }),
    )
    const waiting = tool('browser_run', {
      source:
        'browser("inspect"); return string.match(browser("handoff"), \'heading "([^"]+)"\')',
    })
    const epoch = await paused
    assert.match(await tool('get_status'), /paused/)
    // The run owns the claim: a second run or another action waits its turn.
    for (const [name, args] of [
      ['run_workflow', { source: 'return 1' }],
      ['inspect_page', {}],
    ] as const)
      await assert.rejects(tool(name, args), /A workflow is running/)
    const human = new Promise<string>((resolve) =>
      h.on('message', (data, binary) => {
        const state = !binary && JSON.parse(data.toString())
        if (state?.mode === 'human') resolve(state.epoch)
      }),
    )
    h.send(JSON.stringify({ op: 'take', epoch }))
    h.send(JSON.stringify({ op: 'release', epoch: await human }))
    assert.equal(await waiting, 'Hello Ada')

    // Errors come back as tool errors and leave the adapter usable.
    await assert.rejects(
      tool('run_workflow', { source: 'return browser("click", "h1")' }),
      /Inspect first/,
    )
    await assert.rejects(
      tool('run_workflow', { source: 'x'.repeat(200000) }),
      /64 KiB/,
    )
    assert.match(await tool('get_status'), /agent/)

    // Closing stdin mid-run ends the run; it never reconnects on its own.
    rpc('tools/call', {
      name: 'run_workflow',
      arguments: { source: 'browser("inspect"); return "late"' },
    })
    proc.stdin.end()
    await once(proc, 'exit')
    const probe = socket(join(dir, 'agent.sock'))
    await once(probe, 'open')
    probe.send(JSON.stringify({ id: 1, op: 'status' }))
    const [reply] = await once(probe, 'message')
    const after = JSON.parse(reply.toString()).result.epoch
    probe.send(JSON.stringify({ id: 2, op: 'inspect', epoch: after }))
    const [claimed] = await once(probe, 'message')
    assert.match(JSON.parse(claimed.toString()).result.tree, /Hello Ada/)
    probe.terminate()
  },
)

test(
  'a launcher limits what a workflow may pause for, however the script asks',
  { timeout: 30000 },
  async (t) => {
    const dir = mkdtempSync('/tmp/relay-run-')
    const stop = await serve(dir)
    const proc = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        'import {mcp} from "./client.js";await mcp(process.argv[1])',
        join(dir, 'agent.sock'),
      ],
      {
        env: {
          ...process.env,
          BROWSER_RELAY_WORKFLOW_HANDOFFS: 'authentication, question',
        },
      },
    )
    const h = socket(join(dir, 'viewer.sock'))
    t.after(async () => {
      h.terminate()
      proc.kill()
      await stop()
      rmSync(dir, { recursive: true, force: true })
    })
    const states: any[] = []
    let changed = () => {}
    h.on('message', (data, binary) => {
      if (binary) return
      states.push(JSON.parse(data.toString()))
      changed()
    })
    await once(h, 'open')
    const until = async (mode: string) => {
      for (;;) {
        const state = states.find((s) => s.mode === mode)
        if (state) return state
        await new Promise<void>((resolve) => (changed = resolve))
      }
    }
    const replies = new Map<number, (r: any) => void>()
    createInterface({ input: proc.stdout }).on('line', (line) => {
      const msg = JSON.parse(line)
      replies.get(msg.id)?.(msg.result)
    })
    let id = 0
    const rpc = (method: string, params?: object) =>
      new Promise<any>((resolve) => {
        replies.set(++id, resolve)
        proc.stdin.write(JSON.stringify({ id, method, params }) + '\n')
      })
    const script = async (source: string) => {
      const r = await rpc('tools/call', {
        name: 'run_workflow',
        arguments: { source: 'browser("inspect"); ' + source },
      })
      return { failed: r.isError === true, text: r.content[0].text as string }
    }
    await rpc('initialize')
    const { tools } = await rpc('tools/list')
    const listed = tools.find((x) => x.name === 'run_workflow')
    assert.deepEqual(listed._meta, {
      'browser-relay/workflow-handoffs': ['authentication', 'question'],
    })
    assert.match(
      listed.inputSchema.properties.source.description,
      /purpose is authentication, question; it must be named/,
    )

    for (const [source, why] of [
      ['return browser("handoff", "verification")', /refuses a workflow handoff for verification/],
      ['return browser("hand" .. "off", "veri" .. "fication")', /handoff for verification/],
      ['return browser("handoff")', /names no purpose/],
      ['return browser("handoff", "captcha")', /handoff for captcha/],
    ] as const) {
      const r = await script(source)
      assert.equal(r.failed, true, source)
      assert.match(r.text, why)
      assert.match(r.text, /The browser was not paused/)
    }
    assert.ok(!states.some((s) => s.mode === 'paused'))

    // An allowed purpose pauses, and the person sees it.
    const waiting = script('browser("handoff", "authentication"); return "back"')
    const paused = await until('paused')
    assert.equal(paused.purpose, 'authentication')
    h.send(JSON.stringify({ op: 'take', epoch: paused.epoch }))
    const { epoch } = await until('human')
    h.send(JSON.stringify({ op: 'release', epoch }))
    assert.deepEqual(await waiting, { failed: false, text: 'back' })
  },
)
