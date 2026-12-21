import test from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agents, doctor, down, service, up, type Host } from './up.js'

// A temporary home and recorded commands: no real service, agent or setting is touched.
function fake(
  platform: NodeJS.Platform,
  answer: (command: string, args: string[]) => number = (_, args) =>
    args[1] === 'get' ? 1 : 0,
  tools = ['systemctl', 'claude'],
) {
  const home = mkdtempSync(join(tmpdir(), 'relay-up-'))
  const calls: string[] = []
  const lines: string[] = []
  const host: Host = {
    home,
    platform,
    uid: 501,
    command: '/home/u/.local/bin/browser-relay',
    env: { XDG_RUNTIME_DIR: '/run/user/501' },
    run: (command, args) => {
      calls.push([command, ...args].join(' '))
      const status = answer(command, args)
      // What claude and codex print for a server they do not have.
      const stdout = args[1] === 'get' && status === 1 ? `No MCP server named "${args[2]}"` : ''
      return { status, stdout }
    },
    which: (command) => (tools.includes(command) ? '/usr/bin/' + command : undefined),
    log: (line) => lines.push(line),
  }
  return { host, calls, lines, cleanup: () => rmSync(home, { recursive: true, force: true }) }
}

test('the systemd unit runs the stable command and restarts on the idle switch', () => {
  const { host, cleanup } = fake('linux')
  try {
    const unit = service({ ...host, command: '/home/u/50%$x/browser-relay' }, '-jobs')
    assert.equal(unit.path, join(host.home, '.config', 'systemd', 'user', 'browser-relay--jobs.service'))
    assert.match(unit.text, /^ExecStart="\/home\/u\/50%%\$\$x\/browser-relay" "serve" "--session=-jobs"$/m)
    assert.match(unit.text, /^# Made by browser-relay up/)
    assert.match(unit.text, /^Restart=on-failure$/m)
    assert.doesNotMatch(unit.text, /versions\//)
  } finally {
    cleanup()
  }
})

test('the launchd agent keeps a session alive after a non-zero exit', () => {
  const { host, cleanup } = fake('darwin')
  try {
    const unit = service({ ...host, env: { BROWSER_RELAY_FULL: '/a&b' } }, 'default')
    assert.equal(
      unit.path,
      join(host.home, 'Library', 'LaunchAgents', 'io.github.machineyearningengineer.browser-relay.default.plist'),
    )
    assert.match(unit.text, /<key>SuccessfulExit<\/key>\s*<false\/>/)
    assert.match(unit.text, /<string>\/a&amp;b<\/string>/)
    for (const bad of ['/a\nb', '/a\u0000b', '/a\ud800b'])
      assert.throws(() => service({ ...host, env: { BROWSER_RELAY_FULL: bad } }, 'default'), /control character/)
  } finally {
    cleanup()
  }
})

test('up installs and starts the unit once, then leaves a running service alone', () => {
  let active = false
  const { host, calls, lines, cleanup } = fake('linux', (_, args) => {
    if (args.includes('is-active')) return active ? 0 : 3
    if (args.includes('get')) return 1
    return 0
  })
  try {
    up(host, 'default')
    const unit = service(host, 'default')
    assert.ok(existsSync(unit.path))
    assert.ok(calls.includes('systemctl --user daemon-reload'))
    assert.ok(calls.includes('systemctl --user enable --now browser-relay-default.service'))
    assert.ok(calls.includes('claude mcp add --scope user browser -- /home/u/.local/bin/browser-relay mcp'))
    active = true
    calls.length = 0
    up(host, 'default')
    assert.ok(!calls.includes('systemctl --user daemon-reload'))
    assert.ok(!calls.some((c) => c.includes('restart')))
    assert.ok(lines.includes('Service browser-relay-default.service unchanged, running'))
  } finally {
    cleanup()
  }
})

test('up refuses a versioned command and a missing user session', () => {
  const { host, cleanup } = fake('linux', (_, args) => (args.includes('show-environment') ? 1 : 0))
  try {
    assert.throws(
      () => up({ ...host, command: '/x/share/browser-relay/versions/0.1.0/bin/browser-relay' }, 'default'),
      /installed browser-relay command/,
    )
    assert.throws(
      () => up({ ...host, command: '/opt/homebrew/Cellar/browser-relay/0.1.0/bin/browser-relay' }, 'default'),
      /installed browser-relay command/,
    )
    assert.throws(() => up(host, 'default'), /enable-linger/)
    assert.throws(() => up(host, 'a__b'), /Invalid session/)
    assert.equal(existsSync(service(host, 'default').path), false)
  } finally {
    cleanup()
  }
})

test('down stops the service and removes the unit, keeping session data', () => {
  const { host, calls, cleanup } = fake('linux')
  try {
    up(host, 'jobs')
    mkdirSync(join(host.home, '.browser-relay', 'jobs'), { recursive: true })
    down(host, 'jobs')
    assert.ok(calls.includes('systemctl --user disable --now browser-relay-jobs.service'))
    assert.equal(existsSync(service(host, 'jobs').path), false)
    assert.ok(existsSync(join(host.home, '.browser-relay', 'jobs')))
  } finally {
    cleanup()
  }
})

test('agents are added once and existing entries are kept', () => {
  const { host, calls, lines, cleanup } = fake('linux', () => 0, ['codex'])
  try {
    mkdirSync(join(host.home, '.cursor'))
    const path = join(host.home, '.cursor', 'mcp.json')
    writeFileSync(path, JSON.stringify({ mcpServers: { other: { command: 'x' } } }))
    agents(host, 'jobs')
    assert.ok(calls.includes('codex mcp get browser-jobs'))
    assert.ok(!calls.some((c) => c.startsWith('codex mcp add')))
    const config = JSON.parse(readFileSync(path, 'utf8'))
    assert.deepEqual(config.mcpServers['browser-jobs'], {
      command: '/home/u/.local/bin/browser-relay',
      args: ['mcp', '--session=jobs'],
    })
    assert.deepEqual(config.mcpServers.other, { command: 'x' })
    agents(host, 'jobs')
    assert.ok(lines.includes('Cursor: browser-jobs server unchanged'))

    writeFileSync(path, '{broken')
    agents(host, 'jobs')
    assert.equal(readFileSync(path, 'utf8'), '{broken')
  } finally {
    cleanup()
  }
})

test('with no agent found, up prints the server entry to add', () => {
  const { host, lines, cleanup } = fake('linux', () => 0, [])
  try {
    agents(host, 'default')
    assert.match(lines.at(-1)!, /"browser":\{"command":"\/home\/u\/.local\/bin\/browser-relay","args":\["mcp"\]\}/)
  } finally {
    cleanup()
  }
})

test('doctor reports open session directories, two profiles and a missing service', () => {
  const { host, cleanup } = fake('linux', () => 0, [])
  try {
    const dir = join(host.home, '.browser-relay', 'work')
    mkdirSync(join(dir, 'profile'), { recursive: true, mode: 0o755 })
    mkdirSync(join(dir, 'native-profile'))
    const checks = doctor({ ...host, env: { BROWSER_RELAY_FULL: '/bin/sh' } }, new Set())
    const text = checks.map((c) => c.level + ' ' + c.text).join('\n')
    assert.match(text, /^ok Browser: \/bin\/sh$/m)
    assert.match(text, /^fail .*work is readable by others/m)
    assert.match(text, /^fail Session work: .*two profiles/m)
    assert.match(text, /^warn No service for the default session/m)
    assert.match(text, /^warn Phone viewer: loopback only/m)
  } finally {
    cleanup()
  }
})

test('doctor and up flag service-manager directories that belong to someone else', () => {
  const { host, lines, cleanup } = fake('linux', () => 0, ['systemctl'])
  try {
    const own = join(host.home, 'state')
    mkdirSync(own)
    const shown = [
      'XDG_CONFIG_HOME=/root/.config',
      'XDG_RUNTIME_DIR=/',
      `XDG_DATA_HOME=${own}`,
      `XDG_CACHE_HOME=${join(host.home, '.cache')}`,
      'PATH=/usr/bin',
    ].join('\n')
    const mine: Host = {
      ...host,
      uid: process.getuid!(),
      run: (command, args) => ({ status: 0, stdout: args.includes('show-environment') ? shown : '' }),
    }
    const text = doctor(mine, new Set())
      .map((c) => c.level + ' ' + c.text)
      .join('\n')
    assert.match(text, /^fail .*XDG_CONFIG_HOME=\/root\/.config, .*set-environment XDG_CONFIG_HOME=\/.*\/\.config$/m)
    assert.match(text, /^fail .*XDG_RUNTIME_DIR=\/, .*set-environment XDG_RUNTIME_DIR=\/run\/user\/\d+$/m)
    assert.doesNotMatch(text, /XDG_DATA_HOME|XDG_CACHE_HOME/)
    up(mine, 'default')
    assert.equal(lines.filter((l) => l.startsWith('Warning: The service manager sets')).length, 2)
  } finally {
    cleanup()
  }
})

test('up and down leave alone a unit they did not make, and down keeps it when stop fails', () => {
  let stop = 0
  const { host, calls, cleanup } = fake('linux', (_, args) =>
    args[1] === 'get' ? 1 : args.includes('disable') ? stop : 0,
  )
  try {
    const path = service(host, 'jobs').path
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, '[Service]\nExecStart=/mine\n')
    assert.throws(() => up(host, 'jobs'), /not made by browser-relay up/)
    assert.throws(() => down(host, 'jobs'), /not made by browser-relay up/)
    assert.equal(readFileSync(path, 'utf8'), '[Service]\nExecStart=/mine\n')
    assert.ok(!calls.some((c) => c.includes('disable')))

    rmSync(path)
    up(host, 'jobs')
    stop = 1
    assert.throws(() => down(host, 'jobs'), /Could not stop/)
    assert.ok(existsSync(path), 'a unit that did not stop stays')
    stop = 0
    down(host, 'jobs')
    assert.ok(!existsSync(path))
  } finally {
    cleanup()
  }
})

test('launchd: an unchanged loaded agent is started if stopped; down checks bootout', () => {
  let bootout = 1
  const { host, calls, lines, cleanup } = fake('darwin', (command, args) =>
    args[1] === 'get' ? 1 : args[0] === 'bootout' ? bootout : 0,
  )
  try {
    const unit = service(host, 'default')
    mkdirSync(join(unit.path, '..'), { recursive: true })
    writeFileSync(unit.path, unit.text)
    up(host, 'default')
    assert.ok(calls.includes(`launchctl kickstart gui/501/${unit.name}`))
    assert.ok(lines.includes(`Service ${unit.name} unchanged, running`))
    assert.throws(() => down(host, 'default'), /Could not stop/)
    assert.ok(existsSync(unit.path))
    bootout = 0
    down(host, 'default')
    assert.ok(!existsSync(unit.path))
  } finally {
    cleanup()
  }
})

test('up refuses a session reserved by duplex from another host', () => {
  const { host, calls, cleanup } = fake('linux')
  try {
    mkdirSync(join(host.home, '.browser-relay', 'mac'), { recursive: true })
    writeFileSync(join(host.home, '.browser-relay', 'mac', 'duplex'), '')
    assert.throws(() => up(host, 'mac'), /duplex of a browser on another host/)
    assert.equal(existsSync(service(host, 'mac').path), false)
    assert.deepEqual(calls, [])
  } finally {
    cleanup()
  }
})

test('agents are added only when the agent says the entry is missing', () => {
  const { host, calls, lines, cleanup } = fake('linux', (_, args) => (args[1] === 'get' ? 2 : 0), ['codex'])
  try {
    agents(host, 'default')
    assert.ok(!calls.some((c) => c.includes('mcp add')))
    assert.match(lines[0], /could not tell/)
  } finally {
    cleanup()
  }
})

test('Cursor settings: never through a link, over a held lock, or for an inherited name', () => {
  const { host, lines, cleanup } = fake('linux', () => 0, [])
  try {
    const cursor = join(host.home, '.cursor')
    mkdirSync(cursor)
    const path = join(cursor, 'mcp.json')
    const real = join(host.home, 'real.json')
    writeFileSync(real, '{}')
    symlinkSync(real, path)
    agents(host, 'default')
    assert.match(lines.at(-1)!, /not a regular file/)
    assert.equal(readFileSync(real, 'utf8'), '{}')
    rmSync(path)

    writeFileSync(path, '{"mcpServers":{}}')
    mkdirSync(path + '.browser-relay.lock')
    agents(host, 'default')
    assert.match(lines.at(-1)!, /another browser-relay/)
    assert.equal(readFileSync(path, 'utf8'), '{"mcpServers":{}}')
    rmSync(path + '.browser-relay.lock', { recursive: true })

    writeFileSync(path, '{"mcpServers":[]}')
    agents(host, 'default')
    assert.match(lines.at(-1)!, /not an MCP settings file/)
    writeFileSync(path, '{"mcpServers":{}}')
    agents(host, 'constructor')
    assert.ok(JSON.parse(readFileSync(path, 'utf8')).mcpServers['browser-constructor'])
  } finally {
    cleanup()
  }
})

test('doctor does not show a browser override that is not an executable file', () => {
  const { host, cleanup } = fake('linux', () => 0, [])
  try {
    const checks = doctor({ ...host, env: { BROWSER_RELAY_FULL: '/nope/secret-token' } }, new Set())
    const text = checks.map((c) => c.level + ' ' + c.text).join('\n')
    assert.match(text, /^fail BROWSER_RELAY_FULL is set but does not name an executable file$/m)
    assert.doesNotMatch(text, /secret-token/)
  } finally {
    cleanup()
  }
})

// A fake host with Tailscale: `serve` is what tailscale serve status reports.
function tailscaleHost(serve: Record<string, { Proxy?: string }> | undefined) {
  const made = fake('linux', () => 0, ['systemctl', 'tailscale'])
  const dns = 'box.tail1.ts.net'
  const host: Host = {
    ...made.host,
    run: (command, args) => {
      made.calls.push([command, ...args].join(' '))
      if (command === 'tailscale' && args[0] === 'status')
        return { status: 0, stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: dns + '.' } }) }
      if (command === 'tailscale' && args.join(' ') === 'serve status --json')
        return serve
          ? { status: 0, stdout: JSON.stringify({ Web: { [dns + ':443']: { Handlers: serve } } }) }
          : { status: 1, stdout: '' }
      if (command === 'tailscale' && args.includes('--bg')) {
        serve = { '/': { Proxy: args[args.length - 1] } }
        return { status: 0, stdout: '' }
      }
      return { status: args[1] === 'get' ? 1 : 0, stdout: args[1] === 'get' ? `No MCP server named "${args[2]}"` : '' }
    },
  }
  return { ...made, host, dns }
}

test('up publishes the phone viewer through Tailscale Serve once, and down takes it back', () => {
  const { host, calls, lines, cleanup, dns } = tailscaleHost({})
  try {
    up(host, 'default')
    const file = join(host.home, '.browser-relay', 'default', 'view.json')
    const view = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(view.origin, 'https://' + dns)
    assert.ok(view.port > 1023)
    assert.equal(statSync(file).mode & 0o777, 0o600)
    const publish = `tailscale serve --bg --https=443 http://127.0.0.1:${view.port}`
    assert.equal(calls.filter((c) => c === publish).length, 1)
    assert.ok(lines.some((l) => l === `Phone viewer: https://${dns}. Pair a device with: browser-relay pair`))
    up(host, 'default')
    assert.equal(calls.filter((c) => c === publish).length, 1, 'a second up publishes nothing new')
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), view)
    down(host, 'default')
    assert.ok(calls.includes('tailscale serve --https=443 off'))
  } finally {
    cleanup()
  }
})

test('up leaves alone what Tailscale Serve already publishes, and says what is missing', () => {
  const other = tailscaleHost({ '/': { Proxy: 'http://127.0.0.1:3000' } })
  try {
    up(other.host, 'default')
    assert.ok(!other.calls.some((c) => c.includes('--bg')))
    assert.ok(!existsSync(join(other.host.home, '.browser-relay', 'default', 'view.json')))
    assert.ok(other.lines.some((l) => /already publishes something else.*left as is/.test(l)))
    down(other.host, 'default')
    assert.ok(!other.calls.some((c) => c.endsWith(' off')))
  } finally {
    other.cleanup()
  }
  const none = fake('linux')
  try {
    up(none.host, 'default')
    assert.ok(none.lines.some((l) => l.startsWith('Phone viewer: loopback only.')))
    assert.ok(!existsSync(join(none.host.home, '.browser-relay', 'default', 'view.json')))
  } finally {
    none.cleanup()
  }
})

test('BROWSER_RELAY_PAIR_ORIGIN names the phone origin, and must be an exact HTTPS origin', () => {
  const { host, calls, cleanup } = fake('linux')
  try {
    const env = { ...host.env, BROWSER_RELAY_PAIR_ORIGIN: 'https://relay.test' }
    up({ ...host, env }, 'jobs')
    const view = JSON.parse(readFileSync(join(host.home, '.browser-relay', 'jobs', 'view.json'), 'utf8'))
    assert.equal(view.origin, 'https://relay.test')
    assert.ok(!calls.some((c) => c.startsWith('tailscale')))
    for (const bad of ['http://relay.test', 'https://relay.test/path'])
      assert.throws(() => up({ ...host, env: { ...env, BROWSER_RELAY_PAIR_ORIGIN: bad } }, 'jobs'), /exact HTTPS origin/)
  } finally {
    cleanup()
  }
})
