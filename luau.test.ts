import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { serve } from './relay.js'
import { client, socket } from './client.js'

// Ten cells that each open their own editor, some of them late, and three whose
// click puts focus elsewhere.
const sheet = `<input id=search aria-label=Search value=keep><iframe id=f srcdoc="<input>"></iframe>
  ${Array.from({ length: 10 }, (_, i) => `<div role=textbox aria-label=B${i} onclick="edit(this,${i % 2 ? 150 : 0})">old ${i}</div>`).join('')}
  <div role=textbox aria-label=Trap onclick="search.focus()">old</div>
  <div role=textbox aria-label=Away onclick="f.contentDocument.querySelector('input').focus()">old</div>
  <input id=shared aria-label="Shared S1" value="draft 1" style="display:block">
  <div role=textbox aria-label=S1 onclick="share(this,1)">draft 1</div>
  <div role=textbox aria-label=S2 onclick="share(this,2)">draft 2</div>
  <ul><li role=textbox aria-label=List onclick="this.contentEditable=true;this.focus()">Full draft</li></ul>
  <div role=textbox aria-label=Pin onclick="secret.focus()">old</div><input id=secret type=password aria-label=Secret value=1234>
  <div role=textbox aria-label=Plain tabindex=0 onclick="style.color='red'">old</div>
  <script>function share(cell,n){shared.setAttribute('aria-label','Shared S'+n);shared.value='draft '+n;cell.style.color='red';shared.focus()}
  function edit(cell,ms){
    if(cell.firstElementChild)return
    const e=document.createElement('input')
    e.value=cell.textContent;e.setAttribute('aria-label','Editor '+cell.getAttribute('aria-label'))
    e.onblur=()=>{cell.textContent=e.value}
    cell.style.background='yellow';cell.dataset.open=1
    setTimeout(()=>{cell.replaceChildren(e);e.focus()},ms)
  }</script>`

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
    // One inspect, then two calls a cell. The script checks each field it is given.
    const filled = await run(`
      browser("inspect")
      browser("goto","${at}/sheet")
      local tree = browser("inspect")
      for i = 0, 9 do
        local cell = string.match(tree, '(@e%d+) textbox "B' .. i .. '"')
        local got = browser("click", cell)
        local field = string.match(got, '^(@e%d+) textbox "Editor B' .. i .. '" value="old ' .. i .. '"$')
        assert(field, got)
        browser("fill", field, "new " .. i)
      end
      return browser("inspect")
    `)
    for (let i = 0; i < 10; i++) assert.match(filled, new RegExp(`"new ${i}"`))
    assert.doesNotMatch(filled, /"old \d/)
    // Relay names what took focus and leaves it alone.
    const elsewhere = await run(`
      local out = ""
      for _, name in {"Trap", "Away", "List", "Pin", "Plain"} do
        local cell = string.match(browser("inspect"), '(@e%d+) textbox "' .. name .. '"')
        out = out .. browser("click", cell) .. "\\n"
      end
      return out .. browser("inspect")
    `)
    assert.match(
      elsewhere,
      /^@e\d+ textbox "Search" value="keep"\nnone: focus is in another document, inspect\n@e\d+ textbox "List" value="Full draft"\n@e\d+ textbox "Secret" value=\(hidden\)\nnone: no text field took focus, inspect\n/,
    )
    assert.match(elsewhere, /textbox "Search" "keep"/)
    // One editor for two cells. Its reference is good until the next click.
    const share = `
      local tree = browser("inspect")
      local function open(name)
        local cell = string.match(tree, '(@e%d+) textbox "' .. name .. '"')
        return browser("click", cell)
      end
      local one = open("S1")
      local two = open("S2")`
    assert.match(
      await run(share + '\nreturn one .. "\\n" .. two'),
      /^@e\d+ textbox "Shared S1" value="draft 1"\n@e\d+ textbox "Shared S2" value="draft 2"$/,
    )
    for (const field of ['one', `string.match(tree, '(@e%d+) textbox "Shared')`])
      await assert.rejects(
        run(`${share}\nreturn browser("fill", string.match(${field}, "@e%d+"), "wrong")`),
        /Refused before acting: Inspect again/,
      )
    assert.match(await run('return browser("inspect")'), /textbox "Shared S2" "draft 2"/)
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
