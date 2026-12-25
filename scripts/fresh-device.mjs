// A software phone and a synthetic sign-in site for scripts/test-up.sh. Run it
// with the installed package's Node; PKG names that package, ORIGIN and PORT the
// phone viewer from view.json. Secrets arrive in files, never as arguments, and
// are never printed.
//
//   site PORT LOG                 serve the sign-in site; LOG records signed-in visits
//                                 and each time the signed-in form is saved
//   pair INVITE_FILE TOKEN_FILE   redeem a pairing link, keep this device's key
//   hold TOKEN_FILE               stay connected; print the close code
//   devices TOKEN_FILE            print the paired device ids, this one first
//   revoke TOKEN_FILE ID          revoke a device from this one
//   spent INVITE_FILE             succeed only if the viewer refuses this used link
//   rejected TOKEN_FILE           succeed only if the viewer refuses this key
//   signin TOKEN_FILE URL NAME    take control, sign in on URL as NAME, hand back
//   signed URL NAME               as an agent: open URL and see NAME signed in
//   submit URL                    as an agent: open URL, press Save, say how it went
//   asked TOKEN_FILE CLASS        wait until the agent needs this device's yes
//   answer TOKEN_FILE CLASS yes|no  answer that question
//   drive TOKEN_FILE              take control and hand it back
//   busy FILE                     as an agent's adapter: look at the page every second
//                                 until FILE exists, for two minutes at most
import { createServer } from 'node:http'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

const [cmd, ...args] = process.argv.slice(2)
const fail = (message) => {
  console.error(message)
  process.exit(1)
}

if (cmd === 'site') {
  const [port, log] = args
  createServer((req, res) => {
    const name = /(?:^|; )relay_user=(\w+)/.exec(req.headers.cookie ?? '')?.[1]
    if (req.method === 'POST' && req.url === '/login') {
      let body = ''
      req.on('data', (chunk) => (body += chunk))
      req.on('end', () => {
        const user = /^user=(\w{1,32})$/.exec(body)?.[1]
        if (!user) return res.writeHead(400).end()
        // A persistent cookie: it must survive a restart of the service.
        res
          .writeHead(303, {
            'Set-Cookie': `relay_user=${user}; Max-Age=86400; Path=/; HttpOnly; SameSite=Lax`,
            Location: '/',
          })
          .end()
      })
      return
    }
    if (name && req.method === 'POST' && req.url === '/save') {
      appendFileSync(log, 'saved ' + name + '\n')
      return res.writeHead(303, { Location: '/' }).end()
    }
    if (name) appendFileSync(log, 'signed in ' + name + '\n')
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(
      name
        ? `<title>Signed in</title><h1>Signed in as ${name}</h1><form method=post action=/save><button>Save</button></form>`
        : `<title>Sign in</title><form method=post action=/login>
<input name=user autofocus style="position:fixed;inset:0;font-size:40px">
</form><script>onload = () => document.querySelector('input').focus()</script>`,
    )
  }).listen(Number(port), '127.0.0.1')
} else {
  const pkg = process.env.PKG ?? fail('Set PKG')
  const origin = process.env.ORIGIN ?? fail('Set ORIGIN')
  const port = process.env.PORT ?? fail('Set PORT')
  if (cmd === 'busy') {
    const { client } = await import(join(pkg, 'dist', 'client.js'))
    const c = await client(
      join(process.env.HOME, '.browser-relay', 'default', 'agent.sock'),
    )
    // Subscribed, as the MCP adapter is, so only its calls show that it works.
    let state = await c.call({ op: 'status', watch: true })
    console.log('working')
    for (const end = Date.now() + 120000; !existsSync(args[0]); ) {
      if (Date.now() > end) fail('Nobody told the agent to finish')
      state = await c.call({ op: 'inspect', epoch: state.epoch })
      await new Promise((r) => setTimeout(r, 1000))
    }
    c.close()
    console.log('done')
  } else if (cmd === 'submit') {
    const { connect } = await import(join(pkg, 'dist', 'sdk.js'))
    const b = await connect()
    try {
      await b.act(await b.inspect(), 'goto', { url: args[0] })
      const page = await b.inspect()
      const save = /(@e\d+) button "Save"/.exec(page.tree)?.[1]
      if (!save) throw Error('No Save button:\n' + page.tree.slice(0, 400))
      await b.act(page, 'click', { selector: save })
      console.log('done')
    } catch (e) {
      console.log('failed: ' + e.message)
    }
    b.close()
  } else if (cmd === 'signed') {
    const [url, name] = args
    const { connect } = await import(join(pkg, 'dist', 'sdk.js'))
    const b = await connect()
    await b.act(await b.inspect(), 'goto', { url })
    const { tree } = await b.inspect()
    b.close()
    if (!tree.includes('Signed in as ' + name))
      fail('The agent does not see the sign-in:\n' + tree.slice(0, 400))
    console.log('Agent sees: Signed in as ' + name)
  } else {
    const WebSocket = createRequire(join(pkg, 'package.json'))('ws')
    // A remote device: the Host and Origin a phone sends through the HTTPS proxy.
    const open = (secret) => {
      const ws = new WebSocket('ws://127.0.0.1:' + port + '/', {
        origin,
        headers: {
          Host: new URL(origin).host,
          'User-Agent': 'Mozilla/5.0 (Linux; Android 15)',
        },
      })
      const queue = []
      const waiters = []
      ws.on('message', (data, binary) => {
        if (binary) return (ws.send('{"op":"ack"}'), push({ frame: true }))
        push(JSON.parse(data.toString()))
      })
      ws.on('close', (code) => push({ closed: code }))
      ws.on('open', () => ws.send(secret))
      function push(msg) {
        const i = waiters.findIndex((w) => w.test(msg))
        if (i < 0) return queue.push(msg)
        const [w] = waiters.splice(i, 1)
        clearTimeout(w.timer)
        w.resolve(msg)
      }
      const next = (test, ms = 15000) => {
        const i = queue.findIndex(test)
        if (i >= 0) return Promise.resolve(queue.splice(i, 1)[0])
        return new Promise((resolve, reject) => {
          const w = { test, resolve }
          w.timer = setTimeout(() => {
            const at = waiters.indexOf(w)
            if (at >= 0) waiters.splice(at, 1)
            reject(Error('Timed out waiting on the viewer'))
          }, ms)
          waiters.push(w)
        })
      }
      const send = (op, status, params = {}) =>
        ws.send(JSON.stringify({ op, epoch: status.epoch, ...params }))
      return { ws, next, send }
    }
    const key = (file) => readFileSync(file, 'utf8').trim()
    const device = async (file) => {
      const d = open(key(file))
      const msg = await d.next((m) => m.device || m.closed)
      if (!msg.device) fail('The viewer refused this device: ' + msg.closed)
      return { ...d, id: msg.device }
    }
    if (cmd === 'pair') {
      const [inviteFile, tokenFile] = args
      const link = key(inviteFile)
      const d = open(link.slice(link.indexOf('#') + 1))
      const paired = await d.next((m) => m.paired || m.closed)
      if (!paired.paired) fail('Pairing was refused with ' + paired.closed)
      writeFileSync(tokenFile, paired.paired + '\n', { mode: 0o600 })
      console.log((await d.next((m) => m.device)).device)
      d.ws.close()
    } else if (cmd === 'hold') {
      const d = await device(args[0])
      console.log('open ' + d.id)
      console.log('closed ' + (await d.next((m) => m.closed, 3600000)).closed)
      process.exit(0)
    } else if (cmd === 'devices' || cmd === 'revoke') {
      const d = await device(args[0])
      d.ws.send(cmd === 'devices' ? 'devices' : 'revoke ' + args[1])
      const { devices, error } = await d.next((m) => m.devices || m.error)
      if (error) fail(error)
      if (cmd === 'revoke' && devices.some((x) => x.id === args[1]))
        fail('The device is still listed')
      console.log(
        [d.id, ...devices.map((x) => x.id).filter((id) => id !== d.id)].join(
          ' ',
        ),
      )
      d.ws.close()
    } else if (cmd === 'spent') {
      // A used pairing link: the viewer must close with 4003 and pair nothing.
      const link = key(args[0])
      const msg = await open(link.slice(link.indexOf('#') + 1)).next(
        (m) => m.paired || m.device || m.closed,
      )
      if (msg.closed !== 4003) fail('A used pairing link was not refused')
      console.log('refused with 4003')
    } else if (cmd === 'rejected') {
      const msg = await open(key(args[0])).next((m) => m.device || m.closed)
      if (msg.closed !== 4003) fail('A revoked key was accepted')
      console.log('refused with 4003')
    } else if (cmd === 'asked' || cmd === 'answer') {
      const [file, kind, say] = args
      const d = await device(file)
      const status = await d.next((m) => m.asks?.class === kind, 30000)
      if (cmd === 'answer') {
        d.send('answer', status, {
          id: 1,
          step: status.asks.step,
          approve: say === 'yes',
        })
        const reply = await d.next((m) => m.id === 1)
        if (reply.result?.approved !== (say === 'yes'))
          fail('The answer did not count: ' + JSON.stringify(reply))
      }
      console.log(status.asks.agent + ' asked to ' + kind)
      d.ws.close()
    } else if (cmd === 'drive') {
      const d = await device(args[0])
      d.send('take', await d.next((m) => m.mode && m.mode !== 'human'))
      d.send('release', await d.next((m) => m.mode === 'human' && m.mine))
      await d.next((m) => m.mode === 'agent')
      d.ws.close()
      console.log('Took control and handed it back')
    } else if (cmd === 'signin') {
      const [file, url, name] = args
      const d = await device(file)
      const watching = await d.next((m) => m.mode && m.mode !== 'human')
      d.send('take', watching)
      const mine = await d.next((m) => m.mode === 'human' && m.mine)
      await d.next((m) => m.frame)
      // Each action answers with a result, or an error that fails the check.
      const act = async (op, params) => {
        d.send(op, mine, params)
        const reply = await d.next((m) => m.result || m.error, 30000)
        if (reply.error) fail(op + ' failed: ' + JSON.stringify(reply))
      }
      await act('goto', { url })
      await act('text', { text: name })
      await act('key', { key: 'Enter' })
      await new Promise((r) => setTimeout(r, 2000))
      d.send('release', mine)
      await d.next((m) => m.mode && m.mode !== 'human')
      d.ws.close()
      console.log('Signed in through the viewer')
    } else fail('Unknown command ' + cmd)
  }
}
