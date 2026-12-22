// #33: an agent signs up with a generated password and later signs in with it,
// and the value never reaches the agent, its tool arguments, logs, argv, the
// environment, screenshots or accessibility snapshots.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { chrome } from './probes.js'
import { openStore, passwordStore } from './passwords.js'

const EMAIL = 'ada@example.test'
// The synthetic site: sign up with a password and a confirm field, sign in,
// and a "show password" toggle that turns the field into plain text.
function site() {
  const accounts = new Map<string, string>()
  const verified: string[] = []
  // Every form the site received, both password fields included.
  const received: { url: string; password: string; confirm: string | null }[] =
    []
  const page = (body: string) =>
    `<!doctype html><title>Synthetic</title><style>body{font:16px sans-serif}input{display:block;margin:8px}</style>${body}`
  const server = createServer(async (req, res) => {
    const html = (body: string) =>
      res.writeHead(200, { 'Content-Type': 'text/html' }).end(page(body))
    if (req.method === 'POST') {
      let raw = ''
      for await (const chunk of req) raw += chunk
      const form = new URLSearchParams(raw)
      const email = form.get('email') ?? ''
      const password = form.get('password') ?? ''
      received.push({ url: req.url!, password, confirm: form.get('confirm') })
      if (req.url === '/signup') {
        if (!password) return html('<p>Missing password</p>')
        if (password !== form.get('confirm'))
          return html('<p>Passwords differ</p>')
        accounts.set(email, password)
        return html('<p>Account created</p>')
      }
      return html(
        accounts.get(email) === password && password
          ? '<p>Signed in</p>'
          : '<p>Wrong password</p>',
      )
    }
    if (req.url === '/signup')
      return html(`<form method=post action=/signup>
        <input name=email aria-label=Email>
        <input id=pw name=password type=password aria-label=Password>
        <input id=confirm name=confirm type=password aria-label="Confirm password">
        <button type=button id=show onclick="for(const f of document.querySelectorAll('[type=password],[data-shown]')){f.dataset.shown=1;f.type=f.type==='password'?'text':'password'}">Show password</button>
        <button>Create account</button></form>`)
    const { port } = server.address() as import('node:net').AddressInfo
    const frame = (path: string) =>
      `<iframe src="http://${req.headers.host!.startsWith('127') ? 'localhost' : '127.0.0.1'}:${port}${path}"></iframe>`
    if (req.url === '/framed')
      return html(`<iframe src=/login></iframe>${frame('/login')}`)
    // The page hands its password to a frame on another site, then drops it.
    if (req.url === '/copies')
      return html(`<input id=pw type=password aria-label=Password oninput="frames[0].postMessage(this.value,'*');setTimeout(()=>{this.remove();document.body.append('Copied')},500)">${frame('/keeps')}`)
    if (req.url === '/keeps')
      return html(`<p id=p>Empty</p><button onclick="p.textContent='Empty'">Clear</button><script>onmessage=e=>p.textContent=e.data</script>`)
    // Separate panels, with no form to say what belongs together.
    if (req.url === '/panels')
      return html(`<input type=password aria-label=New><input type=password aria-label=Token><input type=password autocomplete="section-a current-password" aria-label=Current>`)
    if (req.url === '/component')
      return html(`<div id=h></div><script>h.attachShadow({mode:'open'}).innerHTML='<form><input type=password aria-label=Password><input type=password aria-label=Confirm></form>'</script>`)
    if (req.url === '/verify') verified.push(req.url)
    if (req.url === '/reset')
      return html(`<form><input type=password aria-label=Old autocomplete=off oninput="fetch('/verify')"><input type=password aria-label=Password><input type=password aria-label=Confirm autocomplete="section-a\n new-password"><input type=password aria-label=Code autocomplete=one-time-code oninput="fetch('/verify')"><input type=password aria-label=Pin oninput="fetch('/verify')"></form>`)
    // The first is turned down, and a field for something else takes its place.
    if (req.url === '/step')
      return html(`<form><input type=password aria-label=Password oninput="value=String();disabled=true;pin.disabled=false"><input id=pin disabled type=password autocomplete=off aria-label=Pin oninput="fetch('/verify')"></form>`)
    // Turned down only as focus leaves for the next field.
    if (req.url === '/blurs')
      return html(`<form><input type=password aria-label=Password onblur="value=String()"><input type=password autocomplete=off aria-label=Pin oninput="fetch('/verify')"></form>`)
    if (req.url === '/coded')
      return html(`<form><input type=password aria-label=Password><input type=password autocomplete="one-time-code new-password" aria-label=Code oninput="fetch('/verify')"><input type=password autocomplete=off aria-label=Pin oninput="fetch('/verify')"></form>`)
    if (req.url === '/inert')
      return html(`<form><input type=password aria-label=Password><div inert><input type=password aria-label=Pin oninput="fetch('/verify')"></div></form>`)
    if (req.url === '/family')
      return html(`<form><input type=password aria-label=Password autocomplete="section-owner new-password"><input type=password aria-label=Member autocomplete="section-member new-password" oninput="fetch('/verify')"></form>`)
    // The second moves to another form when it is filled.
    if (req.url === '/wizard')
      return html(`<form><input type=password aria-label=Password><input type=password aria-label=Confirm oninput="other.append(this)"></form><form id=other onchange="fetch('/verify')"></form>`)
    // The first field's handler takes the form away and gives the second another use.
    if (req.url === '/loose')
      return html(`<form id=f></form><input type=password form=f aria-label=Password oninput="f.remove()"><input type=password form=f aria-label=Verify onfocus="fetch('/verify')">`)
    if (req.url === '/closed')
      return html(`<div id=h></div><script>h.attachShadow({mode:'closed'}).innerHTML='<input type=password aria-label=Password>'</script>`)
    // A field that moves into a frame when it takes focus.
    if (req.url === '/flees')
      return html(`<iframe></iframe><input id=pw type=password aria-label=Password onfocus="frames[0].document.body.append(this)">`)
    // A dropdown that shows the password as an option.
    if (req.url === '/label')
      return html(`<input id=pw type=password aria-label=Password oninput="pick.options[0].label=this.value"><select id=pick aria-label=Pick><option>One</option></select>`)
    // Three other sites deep. Leaving it does not report every frame gone.
    if (req.url === '/deep')
      return html(`<iframe src="http://b.localhost:${port}/deep2"></iframe>`)
    if (req.url === '/deep2') return html(`<iframe src="http://c.localhost:${port}/deep3"></iframe>`)
    if (req.url === '/deep3') return html(`<iframe src="http://d.localhost:${port}/deep4"></iframe>`)
    if (req.url === '/deep4') return html('<p>Deepest</p>')
    if (req.url === '/plain') return html('<p>Plain</p>')
    if (req.url === '/hangs')
      return html(`<p>Page</p>${frame('/hung')}`)
    if (req.url === '/hung')
      return html('<script>onload=()=>setTimeout(()=>{for(;;);},300)</script>')
    if (req.url === '/odd')
      return html(`<form><input id=hidden type=password style="visibility:hidden">
        <fieldset disabled><input id=locked type=password aria-label=Locked></fieldset></form>`)
    // A confirm field that disables itself on focus, and one whose input
    // handler clears the first field.
    if (req.url === '/focus' || req.url === '/clear')
      return html(`<form><input id=pw type=password aria-label=Password>
        <input id=confirm type=password aria-label=Confirm ${req.url === '/focus' ? 'onfocus="this.disabled=true"' : `oninput="document.getElementById('pw').value=''"`}></form>`)
    if (req.url === '/login')
      return html(`<form method=post action=/login>
        <input name=email aria-label=Email>
        <input id=pw name=password type=password aria-label=Password>
        <button>Sign in</button></form>`)
    res.writeHead(404).end()
  }).listen(0, '127.0.0.1')
  return { server, accounts, received, verified }
}

// Every distinct argv and environment of this user's processes, sampled while
// the test runs. Linux only (CI); elsewhere it records nothing.
function processes() {
  const seen = new Set<string>()
  const sample = () => {
    if (!existsSync('/proc/self/cmdline')) return
    for (const pid of readdirSync('/proc')) {
      if (!/^\d+$/.test(pid)) continue
      for (const file of ['cmdline', 'environ'])
        try {
          seen.add(readFileSync(`/proc/${pid}/${file}`, 'latin1'))
        } catch {}
    }
  }
  const timer = setInterval(sample, 5)
  return {
    seen,
    stop() {
      clearInterval(timer)
      sample()
    },
  }
}

function files(dir: string, skip: string[]): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (skip.includes(name)) return []
    const s = statSync(path)
    if (s.isDirectory()) return files(path, skip)
    return s.isFile() ? [readFileSync(path, 'latin1')] : []
  })
}

async function relay(
  home: string,
  env: NodeJS.ProcessEnv,
  after: (fn: () => Promise<void>) => void,
) {
  const dir = join(home, '.browser-relay', 'default')
  mkdirSync(dir, { recursive: true })
  const logs: string[] = []
  const service = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { serve } from './relay.js'
      const stop = await serve(${JSON.stringify(dir)}, { executablePath: ${JSON.stringify(chrome)} })
      console.log('ready')
      process.stdin.on('end', async () => { await stop(); process.exit(0) })
      process.stdin.resume()`,
    ],
    { env: { ...env, HOME: home }, stdio: ['pipe', 'pipe', 'pipe'] },
  )
  after(async () => {
    if (service.exitCode === null) {
      service.stdin.end()
      await once(service, 'close')
    }
  })
  service.stdout.on('data', (d) => logs.push(String(d)))
  service.stderr.on('data', (d) => logs.push(String(d)))
  for (let i = 0; i < 300 && !logs.join('').includes('ready'); i++) {
    if (service.exitCode !== null) throw Error(logs.join(''))
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  const proc = spawn(process.execPath, ['cli.js', 'mcp'], {
    env: { ...env, HOME: home },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  after(async () => {
    proc.stdin.end()
    if (proc.exitCode === null) await once(proc, 'close')
  })
  proc.stderr.on('data', (d) => logs.push(String(d)))
  const transcript: string[] = []
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]()
  let id = 0
  async function rpc(method: string, params = {}) {
    const line = JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params })
    transcript.push(line)
    proc.stdin.write(line + '\n')
    const reply = (await lines.next()).value!
    transcript.push(reply)
    return JSON.parse(reply).result
  }
  await rpc('initialize')
  let state: any
  // A tool call; actions carry the epoch and the latest ticket. A refusal
  // needs a fresh inspect_page before the next action.
  async function tool(name: string, args: object = {}, fails = false) {
    if (!['get_status', 'inspect_page'].includes(name))
      args = {
        ...args,
        epoch: state.epoch,
        ...(name === 'capture_screenshot' ? {} : { ticket: state.last.next }),
      }
    const result = await rpc('tools/call', { name, arguments: args })
    assert.equal(!!result.isError, fails, name + ' ' + result.content[0].text)
    if (!fails) state = JSON.parse(result.content[0].text)
    return result
  }
  const ref = (name: string) =>
    state.tree.match(new RegExp(`(@e\\d+) \\w+ "${name}"`))[1]
  return { tool, ref, transcript, logs, state: () => state, dir }
}

test(
  'an agent signs up and signs in with a password it never sees',
  { timeout: 120000 },
  async (t) => {
    const home = mkdtempSync('/tmp/br-password-')
    const creds = join(home, 'creds')
    mkdirSync(creds)
    // The key the service manager hands the service ($CREDENTIALS_DIRECTORY).
    writeFileSync(join(creds, 'browser-relay-passwords'), 'k'.repeat(32), {
      mode: 0o600,
    })
    const web = site()
    await once(web.server, 'listening')
    const port = (web.server.address() as import('node:net').AddressInfo).port
    const origin = `http://127.0.0.1:${port}`
    const watch = processes()
    const cleanups: (() => Promise<void>)[] = []
    t.after(async () => {
      for (const fn of cleanups.reverse()) await fn()
      watch.stop()
      web.server.close()
      rmSync(home, { recursive: true, force: true })
    })
    const r = await relay(
      home,
      { ...process.env, CREDENTIALS_DIRECTORY: creds },
      (fn) => cleanups.push(fn),
    )
    const { tool, ref } = r
    const screens: string[] = []
    const shot = async () => {
      const result = await tool('capture_screenshot')
      screens.push(result.content[1].data)
      return result.content[1].data as string
    }

    await tool('inspect_page')
    await tool('open_url', { url: origin + '/signup' })
    await tool('inspect_page')
    await tool('fill_form', { fields: [{ selector: ref('Email'), text: EMAIL }] })

    // Only a password field takes one.
    await tool('inspect_page')
    await tool(
      'fill_password',
      { selector: ref('Email'), account: EMAIL, new: true },
      true,
    )
    await tool('inspect_page')
    await tool('fill_password', {
      selector: ref('Password'),
      account: EMAIL,
      new: true,
    })
    assert.deepEqual(r.state().password, {
      origin,
      account: EMAIL,
      created: true,
      filled: 2,
    })
    // A second new password for the same account never replaces the first.
    await tool('inspect_page')
    await tool(
      'fill_password',
      { selector: ref('Password'), account: EMAIL, new: true },
      true,
    )
    // While the password is in the page, even masked, no screenshot.
    await tool('inspect_page')
    const masked = r.state().tree as string
    const refused = await tool('capture_screenshot', {}, true)
    assert.match(refused.content[0].text, /still in the page/)
    await tool('inspect_page')
    // The page's own toggle shows it as text: the tree masks it and a
    // screenshot is refused.
    await tool('click_element', { selector: '#show' })
    await tool('inspect_page')
    const shown = r.state().tree as string
    assert.match(shown, /\[password\]/)
    await tool('capture_screenshot', {}, true)
    await tool('inspect_page')
    await tool('click_element', { selector: '#show' })
    await tool('inspect_page')
    await tool('click_element', { selector: ref('Create account') })
    await tool('inspect_page')
    assert.match(r.state().tree, /Account created/)
    // Gone from the page: screenshots work again.
    await shot()
    const secret = web.accounts.get(EMAIL)!
    assert.equal(secret.length, 20)
    assert.match(secret, /[a-z]/)
    assert.match(secret, /[A-Z]/)
    assert.match(secret, /[0-9]/)
    assert.match(secret, /[-_.!@#%+=]/)

    // Later: sign in with the saved password.
    await tool('open_url', { url: origin + '/login' })
    await tool('inspect_page')
    await tool('fill_form', { fields: [{ selector: ref('Email'), text: EMAIL }] })
    await tool('inspect_page')
    await tool('fill_password', {
      selector: ref('Password'),
      account: EMAIL,
      new: false,
    })
    assert.deepEqual(r.state().password, {
      origin,
      account: EMAIL,
      created: false,
      filled: 1,
    })
    await tool('inspect_page')
    await tool('click_element', { selector: ref('Sign in') })
    await tool('inspect_page')
    assert.match(r.state().tree, /Signed in/)

    // A field the page hides or disables takes nothing.
    await tool('open_url', { url: origin + '/odd' })
    for (const selector of ['#hidden', '#locked']) {
      await tool('inspect_page')
      assert.match(
        (
          await tool(
            'fill_password',
            { selector, account: EMAIL, new: false },
            true,
          )
        ).content[0].text,
        /disabled, read-only or hidden/,
      )
    }
    await tool('inspect_page')
    await tool('open_url', { url: origin + '/focus' })
    await tool('inspect_page')
    await tool('fill_password', {
      selector: '#pw',
      account: 'focus@example.test',
      new: true,
    })
    assert.equal(r.state().password.filled, 1)
    await tool('open_url', { url: origin + '/clear' })
    await tool('inspect_page')
    await tool(
      'fill_password',
      { selector: '#pw', account: 'clear@example.test', new: true },
      true,
    )
    await tool('inspect_page')

    // Another origin (same server, another name) has no saved password.
    await tool('open_url', { url: `http://localhost:${port}/login` })
    await tool('inspect_page')
    const other = await tool(
      'fill_password',
      { selector: ref('Password'), account: EMAIL, new: false },
      true,
    )
    assert.match(other.content[0].text, /No saved password/)
    // An unknown account on the right origin has none either.
    await tool('inspect_page')
    await tool('open_url', { url: origin + '/login' })
    await tool('inspect_page')
    await tool(
      'fill_password',
      { selector: ref('Password'), account: 'eve@example.test', new: false },
      true,
    )

    watch.stop()
    const leaks = {
      transcript: r.transcript.join('\n'),
      logs: r.logs.join(''),
      masked,
      shown,
      processes: [...watch.seen].join('\n'),
      // Everything Relay keeps outside the browser profile.
      session: files(r.dir, ['profile', 'native-profile']).join('\n'),
    }
    for (const [where, text] of Object.entries(leaks))
      assert.ok(!text.includes(secret), 'The password appears in ' + where)
    assert.ok(r.transcript.length > 40)
    if (existsSync('/proc/self/cmdline')) assert.ok(watch.seen.size > 10)
    assert.ok(existsSync(join(r.dir, 'passwords.enc')))
    assert.equal(screens.length, 1)
  },
)

test(
  'passwords stay out of frames, and frames are checked before a screenshot',
  { timeout: 60000 },
  async (t) => {
    const home = mkdtempSync('/tmp/br-password-')
    const creds = join(home, 'creds')
    mkdirSync(creds)
    writeFileSync(join(creds, 'browser-relay-passwords'), 'k'.repeat(32), {
      mode: 0o600,
    })
    const web = site()
    await once(web.server, 'listening')
    const port = (web.server.address() as import('node:net').AddressInfo).port
    const origin = `http://127.0.0.1:${port}`
    const cleanups: (() => Promise<void>)[] = []
    t.after(async () => {
      for (const fn of cleanups.reverse()) await fn()
      web.server.close()
      web.server.closeAllConnections()
      rmSync(home, { recursive: true, force: true })
    })
    const r = await relay(
      home,
      { ...process.env, CREDENTIALS_DIRECTORY: creds },
      (fn) => cleanups.push(fn),
    )
    const { tool, ref } = r
    const see = async (text: RegExp) => {
      for (let i = 0; i < 40; i++) {
        await tool('inspect_page')
        if (text.test(r.state().tree)) return
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      assert.fail(`${text} not in ${r.state().tree}`)
    }
    await tool('inspect_page')
    await tool('open_url', { url: origin + '/framed' })
    // One frame from the page's own site, one from another.
    for (const index of [0, 1]) {
      await see(/"Password"[^]*"Password"/)
      const fields = [...r.state().tree.matchAll(/(@e\d+) textbox "Password"/g)]
      const refused = await tool(
        'fill_password',
        { selector: fields[index][1], account: EMAIL, new: true },
        true,
      )
      assert.match(refused.content[0].text, /not a frame.*Nothing reached/)
    }
    await tool('inspect_page')
    await tool('open_url', { url: origin + '/copies' })
    await see(/Empty/)
    // Created now: neither refusal above saved one.
    await tool('fill_password', {
      selector: ref('Password'),
      account: EMAIL,
      new: true,
    })
    assert.equal(r.state().password.created, true)
    await see(/Copied/)
    assert.match(r.state().tree, /StaticText "\[password\]"/)
    const copied = await tool('capture_screenshot', {}, true)
    assert.match(copied.content[0].text, /still in the page/)
    await tool('inspect_page')
    await tool('click_element', { selector: ref('Clear') })
    await see(/Empty/)
    await tool('capture_screenshot')
    // Without a form, no other field is taken for its confirm field.
    await tool('open_url', { url: origin + '/panels' })
    await tool('inspect_page')
    const wrong = await tool(
      'fill_password',
      { selector: ref('Current'), account: 'panel@example.test', new: true },
      true,
    )
    assert.match(wrong.content[0].text, /current password.*Nothing reached/)
    await tool('inspect_page')
    await tool('fill_password', {
      selector: ref('New'),
      account: 'panel@example.test',
      new: true,
    })
    assert.equal(r.state().password.filled, 1)
    // In a component each field is filled by itself.
    await tool('open_url', { url: origin + '/component' })
    await tool('inspect_page')
    await tool('fill_password', {
      selector: ref('Password'),
      account: 'component@example.test',
      new: true,
    })
    assert.equal(r.state().password.filled, 1)
    await tool('inspect_page')
    // Fields count together only while both are in the form they started in.
    await tool('open_url', { url: origin + '/loose' })
    await tool('inspect_page')
    await tool('fill_password', {
      selector: ref('Password'),
      account: 'loose@example.test',
      new: true,
    })
    assert.equal(r.state().password.filled, 1)
    assert.deepEqual(web.verified, [])
    await tool('open_url', { url: origin + '/reset' })
    await tool('inspect_page')
    await tool('fill_password', {
      selector: ref('Password'),
      account: 'reset@example.test',
      new: true,
    })
    assert.equal(r.state().password.filled, 2)
    assert.deepEqual(web.verified, [])
    for (const name of ['coded', 'inert', 'family']) {
      await tool('open_url', { url: `${origin}/${name}` })
      await tool('inspect_page')
      await tool('fill_password', {
        selector: ref('Password'),
        account: name + '@example.test',
        new: true,
      })
      assert.equal(r.state().password.filled, 1)
      assert.deepEqual(web.verified, [])
    }
    for (const name of ['step', 'blurs', 'wizard']) {
      await tool('open_url', { url: `${origin}/${name}` })
      await tool('inspect_page')
      const moved = await tool(
        'fill_password',
        { selector: ref('Password'), account: name + '@example.test', new: true },
        true,
      )
      assert.match(moved.content[0].text, /Outcome uncertain/)
      assert.deepEqual(web.verified, [])
      await tool('inspect_page')
    }
    // A closed shadow root would hide the password from the screenshot check.
    await tool('open_url', { url: origin + '/closed' })
    await tool('inspect_page')
    const closed = await tool(
      'fill_password',
      { selector: ref('Password'), account: EMAIL, new: false },
      true,
    )
    assert.match(closed.content[0].text, /closed shadow root.*Nothing reached/)
    await tool('inspect_page')
    // Nothing is typed once the field has moved into a frame.
    await tool('open_url', { url: origin + '/flees' })
    await tool('inspect_page')
    await tool(
      'fill_password',
      { selector: ref('Password'), account: EMAIL, new: false },
      true,
    )
    await tool('inspect_page')
    assert.doesNotMatch(r.state().tree, /textbox "Password" "/)
    await tool('capture_screenshot')
    // The refusal that lists a dropdown's options masks the password too.
    await tool('open_url', { url: origin + '/label' })
    await tool('inspect_page')
    await tool('fill_password', {
      selector: ref('Password'),
      account: EMAIL,
      new: false,
    })
    await tool('inspect_page')
    const options = await tool(
      'fill_form',
      { fields: [{ selector: ref('Pick'), op: 'select', text: 'Two' }] },
      true,
    )
    assert.match(options.content[0].text, /Options: \["\[password\]"\]/)
    await tool('inspect_page')
    // Frames that are gone, with those inside them, refuse nothing.
    await tool('open_url', { url: origin + '/deep' })
    await see(/Deepest/)
    await tool('capture_screenshot')
    await tool('inspect_page')
    await tool('open_url', { url: origin + '/plain' })
    await tool('inspect_page')
    await tool('capture_screenshot')
    // A frame that cannot be read might hold it.
    await tool('open_url', { url: origin + '/hangs' })
    await new Promise((resolve) => setTimeout(resolve, 1200))
    await tool('inspect_page')
    const hung = await tool('capture_screenshot', {}, true)
    assert.match(hung.content[0].text, /could not be checked/)
  },
)

test(
  'without a reachable password store nothing is typed',
  { timeout: 60000 },
  async (t) => {
    const home = mkdtempSync('/tmp/br-password-')
    const web = site()
    await once(web.server, 'listening')
    const port = (web.server.address() as import('node:net').AddressInfo).port
    const env = { ...process.env }
    delete env.CREDENTIALS_DIRECTORY
    const cleanups: (() => Promise<void>)[] = []
    t.after(async () => {
      for (const fn of cleanups.reverse()) await fn()
      web.server.close()
      rmSync(home, { recursive: true, force: true })
    })
    const r = await relay(home, env, (fn) => cleanups.push(fn))
    const { tool, ref } = r
    await tool('inspect_page')
    await tool('open_url', { url: `http://127.0.0.1:${port}/signup` })
    await tool('inspect_page')
    await tool('fill_form', { fields: [{ selector: ref('Email'), text: EMAIL }] })
    await tool('inspect_page')
    const refused = await tool(
      'fill_password',
      { selector: ref('Password'), account: EMAIL, new: true },
      true,
    )
    assert.match(refused.content[0].text, /No password store.*Nothing reached/)
    // The form goes out with both password fields still empty.
    await tool('inspect_page')
    await tool('click_element', { selector: ref('Create account') })
    await tool('inspect_page')
    assert.match(r.state().tree, /Missing password/)
    assert.deepEqual(web.received, [
      { url: '/signup', password: '', confirm: '' },
    ])
  },
)

test(
  'the password store helper gets the secret on stdin only',
  { skip: !existsSync('/proc/self/cmdline') },
  async (t) => {
    const home = mkdtempSync('/tmp/br-password-')
    t.after(() => rmSync(home, { recursive: true, force: true }))
    const creds = join(home, 'creds')
    mkdirSync(creds)
    writeFileSync(join(creds, 'browser-relay-passwords'), 'k'.repeat(32), {
      mode: 0o600,
    })
    const before = process.env.CREDENTIALS_DIRECTORY
    process.env.CREDENTIALS_DIRECTORY = creds
    t.after(() => {
      if (before === undefined) delete process.env.CREDENTIALS_DIRECTORY
      else process.env.CREDENTIALS_DIRECTORY = before
    })
    const secret = 'Zq7#helper-boundary-Vx2'
    const entry = { origin: 'https://example.test', account: EMAIL }
    // The helper is running and waiting on stdin: its argv and environment
    // are fixed by now, and the secret is in neither.
    const store = openStore(home)
    const pid = store.child.pid!
    const argv = readFileSync(`/proc/${pid}/cmdline`, 'latin1')
    const environ = readFileSync(`/proc/${pid}/environ`, 'latin1')
    assert.match(argv, /--password-store/)
    assert.ok(!argv.includes(secret) && !environ.includes(secret))
    assert.deepEqual(await store.send({ op: 'create', ...entry, secret }), {
      stored: 'credential',
    })
    assert.deepEqual(await passwordStore(home, { op: 'read', ...entry }), {
      secret,
    })
    assert.deepEqual(
      await passwordStore(home, { op: 'create', ...entry, secret: secret + '!' }),
      { exists: true },
    )
    assert.ok(!readFileSync(join(home, 'passwords.enc'), 'latin1').includes(secret))
  },
)
