import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { serve } from './relay.js'
import { client, socket } from './client.js'

// Ten cells that each open an editor, and one that focuses a search box.
const sheet = `<input id=search aria-label=Search value=keep>
  ${Array.from({ length: 10 }, (_, i) => `<div role=textbox aria-label=B${i} onclick="edit(this)">old ${i}</div>`).join('')}
  <div role=textbox aria-label=Trap onclick="search.focus()">old</div>
  <script>function edit(cell){
    if(cell.firstElementChild)return
    const e=document.createElement('input')
    e.value=cell.textContent;e.setAttribute('aria-label','Editor '+cell.getAttribute('aria-label'))
    e.onblur=()=>{cell.textContent=e.value}
    cell.replaceChildren(e);e.focus()
  }</script>`
// Click, inspect, check, fill. The script stops if the editor is not the cell's.
const cells = (names: string) => `
  local tree = browser("inspect")
  for _, name in {${names}} do
    browser("click", string.match(tree, '(@e%d+) textbox "' .. name .. '"'))
    tree = browser("inspect")
    local line = string.match(tree, "focused @e%d+[^\\n]*") or "nothing focused"
    local field = string.match(line, '^focused (@e%d+) textbox "Editor ' .. name .. '" "old')
    assert(field, line)
    browser("fill", field, "new " .. name)
  end
  return "done"`

test(
  'bounded Luau workflow, explicit handback and interrupted approval',
  { timeout: 30000 },
  async (t) => {
    const home = mkdtempSync('/tmp/br-luau-')
    const dir = join(home, '.browser-relay', 'demo')
    mkdirSync(dir, { recursive: true })
    const server = createServer((req, res) =>
      res
        .writeHead(200, { 'Content-Type': 'text/html' })
        .end(
          req.url === '/sheet' ? sheet : '<input id="field"><button onclick="document.querySelector(\'h1\').textContent=field.value">Next</button><h1>Ready</h1>',
        ),
    ).listen(0, '127.0.0.1')
    t.after(() => server.close())
    await once(server, 'listening')
    const stop = await serve(dir)
    const c = await client(join(dir, 'agent.sock'))
    const h = socket(join(dir, 'viewer.sock'))
    t.after(async () => {
      h.terminate()
      c.close()
      await stop()
      rmSync(home, { recursive: true, force: true })
    })
    await once(h, 'open')
    const run = (source) =>
      new Promise<string>((resolve, reject) => {
        const proc = execFile(
          process.execPath,
          ['cli.js', 'luau', '--session', 'demo'],
          { env: { ...process.env, HOME: home }, timeout: 10000 },
          (error, out, err) => {
            if (error) reject(Error(err || error.message))
            else resolve(JSON.parse(out).result)
          },
        )
        proc.stdin!.on('error', () => {})
        proc.stdin!.end(source)
      })
    assert.equal(
      await run(
        'assert(not io and not os and not debug and not require and not loadstring and not print and not package);return "ok"',
      ),
      'ok',
    )
    await assert.rejects(run('while true do end'), /budget|timed out/)
    await assert.rejects(
      run('return string.rep("x",8000000)'),
      /memory|allocat/i,
    )
    await assert.rejects(
      run('return browser("click","button")'),
      /Inspect first/,
    )
    await assert.rejects(
      run('browser("inspect");return browser("device_approval")'),
      /Unsupported/,
    )
    await assert.rejects(
      run('for i=1,33 do browser("inspect") end;return "bad"'),
      /32 calls/,
    )
    await assert.rejects(run(' '.repeat(65537)), /64 KiB/)
    const at = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`
    await run(`browser("inspect"); return browser("goto","${at}/sheet")`)
    // 31 of the 32 calls a script has.
    const ten = Array.from({ length: 10 }, (_, i) => `"B${i}"`).join()
    assert.equal(await run(cells(ten)), 'done')
    await assert.rejects(run(cells('"Trap"')), /focused @e\d+ textbox "Search" "keep"/)
    const filled = await run('return browser("inspect")')
    for (let i = 0; i < 10; i++) assert.match(filled, new RegExp(`"new B${i}"`))
    assert.doesNotMatch(filled, /"old \d/)
    assert.match(filled, /textbox "Search" "keep"/)
    const wait = (mode) =>
      new Promise<string>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(Error('Missing state ' + mode)),
          5000,
        )
        const listen = (data, binary) => {
          if (binary) return
          const state = JSON.parse(data.toString())
          if (state.mode !== mode) return
          clearTimeout(timer)
          h.off('message', listen)
          resolve(state.epoch)
        }
        h.on('message', listen)
      })
    const take = async (paused) => {
      const epoch = await paused
      const mine = wait('human')
      h.send(JSON.stringify({ op: 'take', epoch }))
      return mine
    }
    const paused = wait('paused')
    const result = run(`
    browser("inspect")
    browser("goto","http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}/")
    assert(string.find(browser("inspect"), "Ready"))
    browser("fill","#field","human step")
    local after = browser("handoff")
    assert(string.find(after,"human step"))
    browser("click","button")
    return browser("inspect")
  `)
    const mine = await take(paused)
    await assert.rejects(c.call({ op: 'inspect', epoch: mine }), /paused/)
    h.send(JSON.stringify({ op: 'release', epoch: mine }))
    assert.match(await result, /heading "human step"/)
    const next = wait('paused')
    const interrupted = assert.rejects(
      run('browser("inspect"); return browser("handoff")'),
      /Controller disconnected/,
    )
    await take(next)
    h.terminate()
    await interrupted
    assert.equal((await c.call({ op: 'status' })).mode, 'paused')
  },
)
