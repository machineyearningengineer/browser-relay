#!/usr/bin/env node
import { join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { parseArgs } from 'node:util'
import { mkdirSync, chmodSync, mkdtempSync, rmSync, existsSync } from 'node:fs'
import { spawnSync, spawn } from 'node:child_process'
import { client, mcp } from './client.js'
import { viewer } from './view.js'
import { serve, executable } from './relay.js'

process.umask(0o077)
const { positionals, values: v } = parseArgs({
  allowPositionals: true,
  options: {
    session: { type: 'string', default: 'default' },
    ssh: { type: 'string' },
    identity: { type: 'string' },
    'pair-origin': { type: 'string' },
    port: { type: 'string' },
    'exit-on-close': { type: 'boolean' },
    'viewer-socket': { type: 'string' },
    passkeys: { type: 'boolean' },
    headed: { type: 'boolean' },
    uploads: { type: 'string' },
    'no-open': { type: 'boolean' },
    help: { type: 'boolean' },
  },
})
const [cmd] = positionals
const clean = []
function stop() {
  if (stopping) return
  stopping = true
  return (async () => {
    for (const task of clean.reverse()) await task()
  })()
}
let stopping = false
async function main() {
  if (!cmd || v.help)
    return console.log(
      'browser-relay serve|view|status|mcp|luau|duplex [--session NAME] [--ssh USER@HOST] [--identity PATH] [--headed] [--passkeys] [--uploads DIR] [--no-open] [--pair-origin HTTPS_ORIGIN --port PORT]',
    )
  if (!/^[a-zA-Z0-9_-]{1,48}$/.test(v.session))
    throw Error('Invalid session name')
  if (
    !['serve', 'view', 'status', 'mcp', 'luau', 'duplex'].includes(cmd) ||
    positionals.length !== 1
  )
    throw Error('Unknown command')
  if (
    (cmd === 'duplex' && !v.ssh) ||
    (cmd === 'serve' && v.ssh) ||
    (v.identity && !v.ssh)
  )
    throw Error('Check SSH options. Run serve on the browser host.')
  if (
    v.passkeys &&
    (!['serve', 'duplex'].includes(cmd) ||
      process.env.BROWSER_RELAY_DRIVER ||
      process.env.BROWSER_RELAY_CHROMIUM ||
      process.env.BROWSER_RELAY_AUTO_URL)
  )
    throw Error(
      'Use --passkeys with serve or duplex, the default driver, installed Chrome and manual handback',
    )
  if ((cmd === 'serve' || v.passkeys) && v.session.startsWith('duplex-'))
    throw Error('Reserved reverse session name')
  if (v.headed && cmd !== 'serve')
    throw Error('Use --headed on the browser host')
  if (v.headed || v.passkeys) process.env.BROWSER_RELAY_HEADED = '1'
  const base = join(homedir(), '.browser-relay')
  const dir = join(base, v.session)
  if (cmd !== 'luau') {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    chmodSync(base, 0o700)
  }
  const role = cmd === 'view' ? 'viewer' : 'agent'
  let path = join(dir, role + '.sock')
  if (!(cmd === 'luau' && v.ssh) && Buffer.byteLength(path) >= 103)
    throw Error('Socket path too long. Use a shorter session name.')
  if (v['viewer-socket']) {
    if (cmd !== 'view' || v.ssh)
      throw Error('Viewer sockets require a local view command')
    path = v['viewer-socket']
  }
  if (v.ssh && !/^[a-zA-Z0-9_][a-zA-Z0-9_@.-]*$/.test(v.ssh))
    throw Error('Use an SSH host alias')
  if (v.passkeys && cmd === 'duplex') {
    clean.push(await serve(dir, { native: true }))
    const ui = await viewer(join(dir, 'viewer.sock'))
    clean.push(ui.close)
    if (v['no-open']) console.log(ui.file)
    else await ui.open()
  }
  if (cmd === 'luau' && !v.ssh) {
    const program = executable('browser-relay-luau')
    const env = {}
    if (process.execve) process.execve(program, [program, path], env)
    const result = spawnSync(program, [path], { stdio: 'inherit', env })
    process.exitCode = result.status ?? 1
    return
  }
  if (v.ssh) {
    const tmp = mkdtempSync(
      join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'br-'),
    )
    clean.push(() => rmSync(tmp, { recursive: true, force: true }))
    const opts = [
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=8',
      '-o',
      'ForwardAgent=no',
      '-o',
      'ExitOnForwardFailure=yes',
      '-o',
      'ServerAliveInterval=10',
      '-o',
      'ServerAliveCountMax=2',
      '-S',
      join(tmp, 'ctl'),
    ]
    if (v.identity) opts.push('-i', v.identity)
    if (cmd === 'luau') {
      const result = spawnSync(
        'ssh',
        [...opts, '-T', v.ssh, 'browser-relay luau --session ' + v.session],
        { stdio: 'inherit' },
      )
      process.exitCode = result.status ?? 1
      return stop()
    }
    const reverse = cmd === 'duplex'
    if (reverse && !existsSync(path))
      throw Error('Start the local browser first')
    const remoteDir = '.browser-relay/' + v.session
    const reserve = reverse
      ? ' && mktemp -d "$HOME/.browser-relay/duplex-XXXXXXXX"'
      : ' && printf %s "$HOME/' + remoteDir + '"'

    const setup = spawnSync(
      'ssh',
      [...opts, v.ssh, 'umask 077; mkdir -p "$HOME/.browser-relay"' + reserve],
      { encoding: 'utf8', timeout: 15000 },
    )
    setup.stdout = setup.stdout?.trim()
    if (setup.status !== 0 || !/^\/[\w./-]+$/.test(setup.stdout))
      throw Error('Could not resolve remote browser directory')
    const remote = join(setup.stdout, role + '.sock')
    if (!reverse) path = join(tmp, 'relay.sock')
    const forward = reverse
      ? ['-R', remote + ':' + path]
      : ['-L', path + ':' + remote]
    const tunnel = spawn('ssh', [...opts, '-M', '-NT', ...forward, v.ssh], {
      stdio: ['ignore', 'ignore', 'inherit'],
    })
    clean.push(() => {
      if (tunnel.exitCode === null) tunnel.kill()
    })
    tunnel.on('exit', () => {
      if (!stopping) {
        process.exitCode = 1
        stop()
      }
    })
    for (let i = 0; i < 120 && !existsSync(join(tmp, 'ctl')) && !stopping; i++)
      await new Promise((r) => setTimeout(r, 100))
    if (stopping || !existsSync(join(tmp, 'ctl')))
      throw Error('SSH forwarding failed')
    if (reverse) {
      const name = setup.stdout.split('/').pop()
      if (!/^duplex-[a-zA-Z0-9]{8}$/.test(name))
        throw Error('Bad remote session')
      clean.push(() =>
        spawnSync(
          'ssh',
          [
            ...opts,
            v.ssh,
            'cd "$HOME/.browser-relay/' +
              name +
              '" && rm -f agent.sock && cd .. && rmdir ' +
              name,
          ],
          { timeout: 5000 },
        ),
      )
      console.error('Remote agent command: browser-relay mcp --session ' + name)
      console.error(
        'Remote workflow command: browser-relay luau --session ' + name,
      )
      return
    }
  }
  if (cmd === 'serve') {
    clean.push(
      await serve(dir, {
        native: v.passkeys,
        uploads: v.uploads,
        executablePath: process.env.BROWSER_RELAY_CHROMIUM,
      }),
    )
    console.error('Browser ready for session ' + v.session)
  } else if (cmd === 'view') {
    const ui = await viewer(path, v['exit-on-close'] ? stop : undefined, {
      origin: v['pair-origin'],
      port: Number(v.port || 0),
    })
    clean.push(ui.close)
    if (v['no-open']) console.log(ui.file)
    else await ui.open()
  } else if (cmd === 'mcp') {
    await mcp(path)
    await stop()
  } else {
    const c = await client(path)
    console.log(JSON.stringify(await c.call({ op: 'status' })))
    c.close()
    await stop()
  }
}
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, async () => {
    await stop()
    process.exit()
  })
main().catch(async (e) => {
  console.error(e.message)
  process.exitCode = 1
  await stop()
})
