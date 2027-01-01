import test from 'node:test'
import assert from 'node:assert/strict'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { execFile, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocketServer } from 'ws'
import { deviceStore } from './devices.js'
import type { Status } from './protocol.js'
import { sync } from './sync.js'
import { phoneViewer } from './view.js'
import { admit, agents, checkUpLatch, doctor, down, localHost, service, up, upLatch, viewerAddress, type Host } from './up.js'

// Units run from enable to disable. Returns the status of a systemctl call.
function units() {
  const running = new Set<string>()
  return (args: string[]) => {
    const name = args[args.length - 1]
    if (args.includes('enable')) running.add(name)
    if (args.includes('disable')) running.delete(name)
    return args.includes('is-active') && !running.has(name) ? 3 : 0
  }
}

// A temporary home and recorded commands: no real service, agent or setting is touched.
function fake(
  platform: NodeJS.Platform,
  answer: (command: string, args: string[], input?: Buffer) => number = (_, args) =>
    args[1] === 'get' ? 1 : 0,
  tools = ['systemctl', 'claude'],
) {
  const home = mkdtempSync(join(tmpdir(), 'relay-up-'))
  const calls: string[] = []
  const lines: string[] = []
  const unit = units()
  const host: Host = {
    home,
    platform,
    uid: 501,
    command: '/home/u/.local/bin/browser-relay',
    env: { XDG_RUNTIME_DIR: '/run/user/501' },
    run: (command, args, options) => {
      calls.push([command, ...args].join(' '))
      const status = answer(command, args, options?.input) || (command === 'systemctl' ? unit(args) : 0)
      // What claude and codex print for a server they do not have.
      const stdout = args[1] === 'get' && status === 1 ? `No MCP server named "${args[2]}"` : ''
      return { status, stdout }
    },
    listens: () => true,
    // Nowhere a real one is, as some code looks whether it is there.
    which: (command) => (tools.includes(command) ? '/nowhere/' + command : undefined),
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
    assert.match(unit.text, /^KillMode=mixed$/m)
    // The default can be set shorter than a browser takes to end.
    assert.match(unit.text, /^TimeoutStopSec=90$/m)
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
    // Longer than launchd's own 20 seconds: a provider's browser is stopped first.
    assert.match(unit.text, /<key>ExitTimeOut<\/key>\s*<integer>90<\/integer>/)
    for (const bad of ['/a\nb', '/a\u0000b', '/a\ud800b'])
      assert.throws(() => service({ ...host, env: { BROWSER_RELAY_FULL: bad } }, 'default'), /control character/)
  } finally {
    cleanup()
  }
})

test('the service never inherits the test-only keychain setting', () => {
  for (const platform of ['linux', 'darwin'] as const) {
    const { host, cleanup } = fake(platform)
    try {
      const env = { BROWSER_RELAY_MOCK_KEYCHAIN: '1', BROWSER_RELAY_FULL: '/opt/chrome' }
      const unit = service({ ...host, env }, 'default')
      assert.doesNotMatch(unit.text, /MOCK_KEYCHAIN"|MOCK_KEYCHAIN=|<key>BROWSER_RELAY_MOCK/)
      assert.match(unit.text, /BROWSER_RELAY_FULL/)
      // Nor from the service manager's own environment (systemctl --user
      // import-environment, launchctl setenv).
      if (platform === 'linux')
        assert.match(unit.text, /^UnsetEnvironment=BROWSER_RELAY_MOCK_KEYCHAIN$/m)
      else
        assert.match(
          unit.text,
          /<array>\s*<string>\/usr\/bin\/env<\/string>\s*<string>-u<\/string>\s*<string>BROWSER_RELAY_MOCK_KEYCHAIN<\/string>\s*<string>[^<]*browser-relay<\/string>\s*<string>serve<\/string>/,
        )
    } finally {
      cleanup()
    }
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
    assert.ok(calls.includes('claude mcp add --scope user browser --env BROWSER_RELAY_AGENT=claude-code -- /home/u/.local/bin/browser-relay mcp'))
    active = true
    calls.length = 0
    up(host, 'default')
    assert.ok(!calls.includes('systemctl --user daemon-reload'))
    assert.ok(!calls.some((c) => c.includes('restart')))
    assert.ok(lines.includes('Service browser-relay-default.service unchanged, running'))
    active = false
    up(host, 'work')
    const started = lines.indexOf('Started browser-relay-work.service')
    assert.equal(lines[started + 1], 'Check that the browser answers with: browser-relay status --session work')
  } finally {
    cleanup()
  }
})

test('up gives the Linux service a password key once, encrypted when systemd can', () => {
  const ok = (_: string, args: string[]) => (args.includes('is-active') ? 3 : args[1] === 'get' ? 1 : 0)
  // Without systemd-creds: a private key file, loaded as a plain credential.
  const plain = fake('linux', ok)
  try {
    up(plain.host, 'default')
    const key = join(plain.host.home, '.config', 'browser-relay', 'default-passwords.key')
    assert.equal(statSync(key).mode & 0o777, 0o600)
    assert.equal(statSync(dirname(key)).mode & 0o777, 0o700)
    const bytes = readFileSync(key)
    assert.equal(bytes.length, 32)
    const unit = service(plain.host, 'default')
    assert.match(unit.text, new RegExp(`^LoadCredential=browser-relay-passwords:${key}$`, 'm'))
    // A second up never replaces it: that would lose every saved password.
    up(plain.host, 'default')
    assert.deepEqual(readFileSync(key), bytes)
    down(plain.host, 'default')
    assert.deepEqual(readFileSync(key), bytes)
  } finally {
    plain.cleanup()
  }
  // With systemd-creds that can encrypt for the user manager: the plain key
  // goes on its stdin, never into a file.
  const sealed = fake(
    'linux',
    (command, args, input) => {
      if (command !== 'systemd-creds') return ok(command, args)
      assert.deepEqual(args.slice(0, 4), ['--user', 'encrypt', '--name=browser-relay-passwords', '-'])
      assert.equal(input?.length, 32)
      writeFileSync(args[4], 'sealed')
      return 0
    },
    ['systemctl', 'claude', 'systemd-creds'],
  )
  try {
    up(sealed.host, 'default')
    const dir = join(sealed.host.home, '.config', 'browser-relay')
    assert.equal(readFileSync(join(dir, 'default-passwords.cred'), 'utf8'), 'sealed')
    assert.deepEqual(readdirSync(dir), ['default-passwords.cred'])
    assert.match(
      service(sealed.host, 'default').text,
      new RegExp(`^LoadCredentialEncrypted=browser-relay-passwords:${join(dir, 'default-passwords.cred')}$`, 'm'),
    )
  } finally {
    sealed.cleanup()
  }
  // A key published by another up meanwhile is kept, never overwritten.
  const raced = fake(
    'linux',
    (command, args) => {
      if (command !== 'systemd-creds') return ok(command, args)
      writeFileSync(join(dirname(args[4]), 'default-passwords.cred'), 'theirs', { mode: 0o600 })
      writeFileSync(args[4], 'ours')
      return 0
    },
    ['systemctl', 'claude', 'systemd-creds'],
  )
  try {
    assert.throws(() => up(raced.host, 'default'), /EEXIST/)
    const dir = join(raced.host.home, '.config', 'browser-relay')
    assert.equal(readFileSync(join(dir, 'default-passwords.cred'), 'utf8'), 'theirs')
    assert.deepEqual(readdirSync(dir), ['default-passwords.cred'])
  } finally {
    raced.cleanup()
  }
  // systemd 255 and older cannot encrypt for a user manager: a key file instead.
  const old = fake('linux', (command, args) => (command === 'systemd-creds' ? 1 : ok(command, args)), [
    'systemctl',
    'claude',
    'systemd-creds',
  ])
  try {
    up(old.host, 'default')
    assert.ok(existsSync(join(old.host.home, '.config', 'browser-relay', 'default-passwords.key')))
  } finally {
    old.cleanup()
  }
  // macOS keeps passwords in the Keychain: no key.
  const mac = fake('darwin', (_, args) => (args[1] === 'get' ? 1 : args[0] === 'print' ? 1 : 0))
  try {
    try {
      up(mac.host, 'default')
    } catch {}
    assert.ok(!existsSync(join(mac.host.home, '.config', 'browser-relay')))
    assert.doesNotMatch(service(mac.host, 'default').text, /Credential/)
  } finally {
    mac.cleanup()
  }
})

test('up refuses a damaged or exposed password key and never replaces it', () => {
  const ok = (_: string, args: string[]) => (args.includes('is-active') ? 3 : args[1] === 'get' ? 1 : 0)
  const unitPath = (home: string) => join(home, '.config', 'systemd', 'user', 'browser-relay-default.service')
  for (const [bytes, mode, reason] of [
    [0, 0o600, /damaged/],
    [32, 0o644, /yours alone|belong to you alone/],
  ] as const) {
    const f = fake('linux', ok)
    try {
      const dir = join(f.host.home, '.config', 'browser-relay')
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const key = join(dir, 'default-passwords.key')
      writeFileSync(key, Buffer.alloc(bytes))
      chmodSync(key, mode)
      assert.throws(() => up(f.host, 'default'), reason)
      assert.equal(readFileSync(key).length, bytes)
      assert.ok(!existsSync(unitPath(f.host.home)))
    } finally {
      f.cleanup()
    }
  }
  // A lock left by a killed up is cleared; the key is then made once.
  const stale = fake('linux', ok)
  try {
    const dir = join(stale.host.home, '.config', 'browser-relay')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const lock = join(dir, '.default-passwords.lock')
    writeFileSync(lock, '')
    utimesSync(lock, new Date(0), new Date(0))
    up(stale.host, 'default')
    assert.deepEqual(readdirSync(dir), ['default-passwords.key'])
  } finally {
    stale.cleanup()
  }
  // Without a user manager up fails before making any key.
  const none = fake('linux', (_, args) => (args.includes('show-environment') ? 1 : 0), [
    'systemctl',
    'systemd-creds',
  ])
  try {
    assert.throws(() => up(none.host, 'default'), /No systemd user session/)
    assert.ok(!existsSync(join(none.host.home, '.config', 'browser-relay')))
  } finally {
    none.cleanup()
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
    assert.deepEqual(agents(host, 'jobs'), ['cursor'])
    assert.ok(calls.includes('codex mcp get browser-jobs'))
    assert.ok(!calls.some((c) => c.startsWith('codex mcp add')))
    const config = JSON.parse(readFileSync(path, 'utf8'))
    assert.deepEqual(config.mcpServers['browser-jobs'], {
      command: '/home/u/.local/bin/browser-relay',
      args: ['mcp', '--session=jobs'],
      env: { BROWSER_RELAY_AGENT: 'cursor' },
    })
    assert.match(lines.find((l) => l.startsWith('Codex: kept'))!, /names no agent, so set BROWSER_RELAY_AGENT/)
    assert.deepEqual(config.mcpServers.other, { command: 'x' })
    assert.deepEqual(agents(host, 'jobs'), [])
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
    assert.match(lines.at(-1)!, /"browser":\{"command":"\/home\/u\/.local\/bin\/browser-relay","args":\["mcp"\],"env":\{"BROWSER_RELAY_AGENT":"my-agent"\}\}.*grant --agent my-agent$/)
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

test('doctor says which Node it needs when this one is too old', () => {
  const { host, cleanup } = fake('linux', () => 0, [])
  const real = Object.getOwnPropertyDescriptor(process.versions, 'node')!
  try {
    for (const [version, expected] of [
      ['22.12.0', { level: 'fail', text: 'Node 22.12.0: needs 22.13 or newer' }],
      ['22.13.0', { level: 'ok', text: 'Node 22.13.0' }],
    ] as const) {
      Object.defineProperty(process.versions, 'node', { ...real, value: version })
      assert.deepEqual(doctor(host, new Set())[0], expected)
    }
  } finally {
    Object.defineProperty(process.versions, 'node', real)
    cleanup()
  }
})

test('doctor names the sessions with a password manager and opens nothing of it', () => {
  const { host, cleanup } = fake('linux', () => 0, [])
  const line = () =>
    doctor(host, new Set()).filter((c) => c.text.startsWith('Password managers'))
  try {
    assert.deepEqual(line(), [{ level: 'ok', text: 'Password managers installed: none' }])
    const add = (session: string, profile: string, id: string) => {
      const root = join(host.home, '.browser-relay', session, profile, 'Default')
      const extension = join(root, 'Extensions', id)
      const vault = join(root, 'Local Extension Settings', id)
      for (const dir of [extension, vault]) {
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        // Reading any of it would throw.
        chmodSync(dir, 0)
      }
      writeFileSync(join(root, 'Preferences'), 'not JSON', { mode: 0 })
      return [extension, vault]
    }
    const closed = [
      add('work', 'profile', 'nngceckbapebfimnlniiiahkandclblb'),
      add('login', 'native-profile', 'aeblfdkhhhdcdjpifhhbdiojplfjncoa'),
      add('other', 'profile', 'abcdefghijklmnopabcdefghijklmnop'),
    ].flat()
    try {
      assert.deepEqual(line(), [
        { level: 'ok', text: 'Password managers installed: 1Password in login, Bitwarden in work' },
      ])
    } finally {
      for (const dir of closed) chmodSync(dir, 0o700)
    }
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

test('up lets in the agents it set up only when a person at a terminal says yes', async () => {
  const base = mkdtempSync(join(tmpdir(), 'relay-admit-'))
  try {
    const { grantStore } = await import('./grants.js')
    const store = grantStore(base)
    const held = () => store.list().grants.filter((g) => g.state === 'live').map((g) => g.agent)
    const run = async (added: string[], answer?: string, session = 'default') => {
      const lines: string[] = []
      let asked = 0
      await admit((l) => lines.push(l), session, added, store,
        answer === undefined ? undefined : async () => (asked++, answer))
      return { text: lines.join('\n'), asked }
    }
    const both = ['claude-code', 'cursor']
    // No terminal: never a grant, only the commands.
    let r = await run(both)
    assert.match(r.text, /browser-relay grant --agent claude-code\n.*browser-relay grant --agent cursor$/)
    assert.deepEqual(held(), [])
    // No is the default; only y or yes allows.
    for (const answer of ['', 'n', 'no', 'yep', 'claude-code']) {
      r = await run(both, answer)
      assert.equal(r.asked, 1)
      assert.match(r.text, /claude-code, cursor .*for 90 days/)
      assert.match(r.text, /To allow it, run: browser-relay grant --agent cursor$/)
      assert.deepEqual(held(), [])
    }
    // An observe-only grant on one session is the person's choice: never widened.
    store.grant('codex', ['observe'], { days: 1, identity: 'work' })
    // Yes gives each the grant the command would.
    r = await run([...both, 'codex'], ' Yes ')
    assert.equal(r.asked, 1)
    assert.match(r.text, /Allowed claude-code until .*\nAllowed cursor until /)
    assert.match(r.text, /codex's grant does not cover default/)
    const all = store.list().grants
    for (const agent of both) {
      const g = all.find((g) => g.agent === agent)!
      assert.deepEqual([[...g.scopes].sort(), g.identities, g.state], [['act', 'observe'], null, 'live'])
      assert.equal(Math.round((g.expires_at_ms - Date.now()) / 864e5), 90)
    }
    // The command's own default lasts as long.
    const same = store.grant('plain', ['act', 'observe'])
    assert.equal(Math.round((same.expires_at_ms - Date.now()) / 864e5), 90)
    const codex = all.find((g) => g.agent === 'codex')!
    assert.deepEqual([codex.scopes, codex.identities], [['observe'], ['work']])
    // Covered already, or nothing set up: no question.
    for (const [agents, session] of [[both, 'default'], [['codex'], 'work'], [[], 'default']] as const)
      assert.deepEqual(await run([...agents], 'y', session), { text: '', asked: 0 })
  } finally {
    rmSync(base, { recursive: true, force: true })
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
function tailscaleHost(
  serve: Record<string, { Proxy?: string }> | undefined,
  publish?: () => { status: number | null; stdout: string; stderr?: string },
  enable = 0,
) {
  const made = fake('linux', () => 0, ['systemctl', 'tailscale'])
  const dns = 'box.tail1.ts.net'
  const timeouts: (number | undefined)[] = []
  const unit = units()
  const host: Host = {
    ...made.host,
    // As the service does once its viewer listens.
    listens: (dir) => {
      const why = viewerAddress(host, basename(dir)).restore()
      if (why) writeFileSync(join(dir, 'viewer.down'), why)
      return !why
    },
    run: (path, args, options) => {
      const command = basename(path)
      made.calls.push([command, ...args].join(' '))
      if (
        command === 'tailscale' &&
        args[0] === 'serve' &&
        args[1] !== 'status'
      )
        timeouts.push(options?.timeout)
      if (command === 'systemctl' && args[1] === 'enable')
        return { status: enable || unit(args), stdout: '' }
      if (command === 'systemctl') return { status: unit(args), stdout: '' }
      if (command === 'tailscale' && args.includes('--bg') && publish)
        return publish()
      if (command === 'tailscale' && args[0] === 'status')
        return {
          status: 0,
          stdout: JSON.stringify({
            BackendState: 'Running',
            Self: { DNSName: dns + '.' },
          }),
        }
      if (command === 'tailscale' && args.join(' ') === 'serve status --json')
        return serve
          ? {
              status: 0,
              stdout: JSON.stringify({
                Web: { [dns + ':443']: { Handlers: serve } },
              }),
            }
          : { status: 1, stdout: '' }
      if (command === 'tailscale' && args.includes('--bg')) {
        serve = { '/': { Proxy: args[args.length - 1] } }
        return { status: 0, stdout: '' }
      }
      if (
        command === 'tailscale' &&
        args.join(' ') === 'serve --https=443 off'
      ) {
        serve = {}
        return { status: 0, stdout: '' }
      }
      return {
        status: args[1] === 'get' ? 1 : 0,
        stdout: args[1] === 'get' ? `No MCP server named "${args[2]}"` : '',
      }
    },
  }
  const set = (next: typeof serve) => (serve = next)
  return { ...made, host, dns, timeouts, set }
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

test('down turns off only the route up published, and only while it is all Serve holds', () => {
  const { host, calls, cleanup, set } = tailscaleHost({})
  try {
    up(host, 'default')
    const file = join(host.home, '.browser-relay', 'default', 'view.json')
    const view = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(view.served, true)
    // Someone adds a route of their own on the same name.
    set({
      '/': { Proxy: 'http://127.0.0.1:' + view.port },
      '/app': { Proxy: 'http://127.0.0.1:3000' },
    })
    down(host, 'default')
    assert.ok(
      !calls.some((c) => c.endsWith(' off')),
      'a route someone else added survives down',
    )
    assert.ok(existsSync(file), 'down keeps the record while the route stays')
    // Once the other route goes, a later down takes ours back and forgets it.
    set({ '/': { Proxy: 'http://127.0.0.1:' + view.port } })
    down(host, 'default')
    assert.ok(calls.some((c) => c.endsWith(' off')))
    assert.ok(!existsSync(file), 'down forgets the origin')
  } finally {
    cleanup()
  }
  // A route to our port that this up did not publish is not ours to turn off.
  const other = tailscaleHost({})
  try {
    const dir = join(other.host.home, '.browser-relay', 'default')
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'view.json'),
      JSON.stringify({ origin: 'https://' + other.dns, port: 41500 }),
    )
    other.set({ '/': { Proxy: 'http://127.0.0.1:41500' } })
    down(other.host, 'default')
    assert.ok(!other.calls.some((c) => c.endsWith(' off')))
  } finally {
    other.cleanup()
  }
})

test('a conflict or a failed serve leaves no view.json, and no QR origin', () => {
  const stale = (host: Host) => {
    const dir = join(host.home, '.browser-relay', 'default')
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'view.json'),
      JSON.stringify({ origin: 'https://old.example', port: 41500, served: true }),
    )
    return join(dir, 'view.json')
  }
  const taken = tailscaleHost({ '/': { Proxy: 'http://127.0.0.1:3000' } })
  try {
    const file = stale(taken.host)
    assert.equal(up(taken.host, 'default').origin, undefined)
    assert.ok(!existsSync(file), 'an old origin does not outlive its route')
  } finally {
    taken.cleanup()
  }
  const hung = tailscaleHost({}, () => ({
    status: null,
    stdout:
      'Serve is not enabled on your tailnet. To enable, visit: https://login.tailscale.com/f/serve?node=abc',
  }))
  try {
    const file = stale(hung.host)
    assert.equal(up(hung.host, 'default').origin, undefined)
    // The service tries again, at this host's own address.
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).origin, 'https://' + hung.dns)
    assert.ok(
      hung.timeouts.every((t) => typeof t === 'number' && t > 0),
      'tailscale serve has a time limit',
    )
    assert.ok(
      hung.lines.some((l) =>
        /did not finish.*https:\/\/login\.tailscale\.com\/f\/serve/.test(l),
      ),
    )
  } finally {
    hung.cleanup()
  }
})

test('a service that fails to start leaves nothing published', () => {
  const { host, calls, cleanup } = tailscaleHost({}, undefined, 1)
  try {
    assert.throws(() => up(host, 'default'), /Could not start/)
    assert.ok(!calls.some((c) => c.includes('--bg')))
    assert.ok(
      !existsSync(join(host.home, '.browser-relay', 'default', 'view.json')),
    )
  } finally {
    cleanup()
  }
})

test('the phone port skips ports other sessions keep and ports in use', () => {
  const { host, cleanup } = fake('linux')
  try {
    const env = { ...host.env, BROWSER_RELAY_PAIR_ORIGIN: 'https://relay.test' }
    const port = (session: string) =>
      JSON.parse(
        readFileSync(
          join(host.home, '.browser-relay', session, 'view.json'),
          'utf8',
        ),
      ).port
    // default and jobs227 hash to the same port.
    up({ ...host, env }, 'default')
    up({ ...host, env }, 'jobs227')
    assert.notEqual(port('jobs227'), port('default'))
    const first =
      41000 +
      (createHash('sha256').update('busy').digest().readUInt16BE(0) % 1000)
    up({ ...host, env, free: (p) => p !== first }, 'busy')
    assert.notEqual(port('busy'), first)
    // A running service keeps the port it listens on; a stopped one moves off a taken port.
    const kept = port('default')
    up({ ...host, env, free: (p) => p !== kept }, 'default')
    assert.equal(port('default'), kept)
    const stopped: Host = {
      ...host,
      env,
      free: (p) => p !== kept,
      run: (command, args) => ({
        status: args[1] === 'is-active' ? 3 : args[1] === 'get' ? 1 : 0,
        stdout: '',
      }),
    }
    up(stopped, 'default')
    assert.notEqual(port('default'), kept)
  } finally {
    cleanup()
  }
})

test('doctor fails when Serve no longer publishes the route up recorded', () => {
  const { host, cleanup, set } = tailscaleHost({})
  try {
    up(host, 'default')
    const ok = doctor(host, new Set(['default'])).find((c) =>
      c.text.startsWith('Phone viewer'),
    )
    assert.equal(ok?.level, 'ok')
    set({})
    const gone = doctor(host, new Set(['default'])).find((c) =>
      c.text.startsWith('Phone viewer'),
    )
    assert.equal(gone?.level, 'fail')
  } finally {
    cleanup()
  }
})

test('doctor fails when a running service could not start its phone viewer', () => {
  const { host, cleanup } = tailscaleHost({})
  try {
    up(host, 'default')
    writeFileSync(join(host.home, '.browser-relay', 'default', 'viewer.down'), 'port 41000 is in use')
    const said = (live: string[]) =>
      doctor(host, new Set(live)).filter((c) => /phone viewer/i.test(c.text))
    assert.deepEqual(said(['default']), [
      { level: 'fail', text: 'Session default: phone viewer is not listening: port 41000 is in use' },
    ])
    // Left behind by a service that is no longer running, it says nothing.
    assert.deepEqual(said([]).map((c) => c.level), ['ok'])
  } finally {
    cleanup()
  }
})

test("up does not offer pairing while the running service's viewer is down", () => {
  const { host, lines, cleanup } = tailscaleHost({})
  try {
    assert.ok(up(host, 'default').origin)
    writeFileSync(join(host.home, '.browser-relay', 'default', 'viewer.down'), 'some reason')
    lines.length = 0
    assert.equal(up(host, 'default').origin, undefined)
    assert.ok(lines.some((l) => l.startsWith('Phone viewer is not listening: some reason. To start it, run browser-relay down, then up')))
    assert.ok(!lines.some((l) => l.includes('Pair a device')))
    // Left behind by a service that is no longer running, it says nothing.
    const run = host.run
    host.run = (command, args, options) =>
      args.includes('is-active') ? { status: 3, stdout: '' } : run(command, args, options)
    assert.ok(up(host, 'default').origin)
  } finally {
    cleanup()
  }
})

test("up does not offer pairing when the stopped service's viewer cannot start", () => {
  const { host, lines, cleanup } = tailscaleHost({})
  const run = host.run
  host.run = (command, args, options) =>
    args.includes('is-active') ? { status: 3, stdout: '' } : run(command, args, options)
  const port = () =>
    JSON.parse(readFileSync(join(host.home, '.browser-relay', 'default', 'view.json'), 'utf8')).port
  try {
    assert.ok(up(host, 'default').origin)
    const kept = port()
    host.free = (p) => p !== kept
    lines.length = 0
    assert.equal(up(host, 'default').origin, undefined)
    assert.ok(lines.some((l) => l.startsWith('Phone viewer is not listening: ')))
    assert.ok(!lines.some((l) => l.includes('Pair a device')))
    // What the message says to do works.
    down(host, 'default')
    assert.ok(up(host, 'default').origin)
    assert.notEqual(port(), kept)
  } finally {
    cleanup()
  }
})

test("up does not offer pairing when the running service has yet to start its viewer", () => {
  const { host, lines, cleanup } = tailscaleHost({})
  const refused = (env = host.env) => {
    lines.length = 0
    assert.equal(up({ ...host, env }, 'default').origin, undefined)
    assert.ok(!lines.some((l) => l.includes('Pair a device')))
  }
  const later = 'The phone viewer starts after browser-relay down, then up (closes open tabs)'
  try {
    host.run('systemctl', ['--user', 'enable', '--now', 'browser-relay-default.service'])
    refused()
    assert.ok(lines.includes(later))
    // Nor does the next up, which changes nothing.
    refused()
    assert.ok(lines.some((l) => l.startsWith('Phone viewer is not listening: ')))
    // What the message says to do works.
    down(host, 'default')
    assert.ok(up(host, 'default').origin)
    refused({ ...host.env, BROWSER_RELAY_PAIR_ORIGIN: 'https://relay.test' })
    assert.ok(lines.includes(later))
  } finally {
    cleanup()
  }
})

test('up offers pairing only once the viewer listens', () => {
  for (const platform of ['linux', 'darwin'] as const) {
    const { host, lines, cleanup } = fake(platform)
    host.env.BROWSER_RELAY_PAIR_ORIGIN = 'https://relay.test'
    const dir = join(host.home, '.browser-relay', 'default')
    const refused = (line: RegExp) => {
      lines.length = 0
      assert.equal(up(host, 'default').origin, undefined)
      assert.ok(lines.some((l) => line.test(l)), lines.join('\n'))
      assert.ok(!lines.some((l) => l.includes('Pair a device')))
    }
    try {
      const asked: unknown[] = []
      host.listens = (...args) => {
        asked.push(args)
        return false
      }
      up(host, 'default')
      rmSync(join(dir, 'viewer.down'), { force: true }) // as serve does when it starts
      asked.length = 0
      // The service manager has the service; its viewer is not there, however often up asks.
      refused(/^Phone viewer is not listening yet\. /)
      refused(/^Phone viewer is not listening yet\. /)
      const { origin, port } = JSON.parse(readFileSync(join(dir, 'view.json'), 'utf8'))
      assert.deepEqual(asked, [[dir, { origin, port }], [dir, { origin, port }]])
      // The service said why meanwhile.
      host.listens = () => {
        writeFileSync(join(dir, 'viewer.down'), 'some reason')
        return false
      }
      refused(/^Phone viewer is not listening: some reason\. /)
      rmSync(join(dir, 'viewer.down'))
      host.listens = () => true
      assert.equal(up(host, 'default').origin, 'https://relay.test')
    } finally {
      cleanup()
    }
  }
})

// A session whose service answers, and `pair` run on it.
async function answering(also: Partial<Status> = {}) {
  const home = mkdtempSync('/tmp/br-pair-')
  const dir = join(home, '.browser-relay', 'default')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const cli = fileURLToPath(new URL('./cli.js', import.meta.url))
  const pair = (...args: string[]) =>
    new Promise<{ failed: boolean; stdout: string; stderr: string }>((resolve) =>
      execFile(process.execPath, [cli, 'pair', ...args], { env: { ...process.env, HOME: home }, timeout: 20000 }, (e, stdout, stderr) =>
        resolve({ failed: !!e, stdout, stderr }),
      ),
    )
  // Stands in for the running service: it answers status.
  const http = createServer()
  const wss = new WebSocketServer({ server: http })
  wss.on('connection', (ws) =>
    ws.on('message', (raw) =>
      ws.send(JSON.stringify({ id: JSON.parse(String(raw)).id, result: { mode: 'idle', busy: false, engine: 'full', ...also } })),
    ),
  )
  http.listen(join(dir, 'approval.sock'))
  await once(http, 'listening')
  const stop = async () => {
    for (const ws of wss.clients) ws.terminate()
    if (http.listening) await new Promise((r) => http.close(r))
  }
  return {
    home,
    dir,
    pair,
    stop,
    cleanup: async () => {
      await stop()
      rmSync(home, { recursive: true, force: true })
    },
  }
}

test('pair does not offer pairing while the viewer of a running service is down', async () => {
  const { dir, pair, stop, cleanup } = await answering()
  try {
    writeFileSync(join(dir, 'view.json'), JSON.stringify({ origin: 'https://viewer.invalid', port: 41000 }))
    writeFileSync(join(dir, 'viewer.down'), 'some reason')
    const refused = await pair()
    assert.ok(refused.failed)
    assert.equal(refused.stdout, '')
    assert.match(refused.stderr, /Phone viewer is not listening: some reason\. To start it/)
    assert.ok(!existsSync(join(dir, 'devices.json')))
    // Nor once that service is gone.
    await stop()
    rmSync(join(dir, 'viewer.down'))
    assert.match((await pair()).stderr, /Phone viewer is not listening yet\. /)
    assert.ok(!existsSync(join(dir, 'devices.json')))
    // A person's own viewer at another address is theirs to check.
    const own = await pair('--pair-origin', 'https://own.invalid')
    assert.match(own.stdout, /https:\/\/own\.invalid\/#/)
  } finally {
    await cleanup()
  }
})

test('pair and sync pair go on only while the viewer itself listens', { timeout: 60000 }, async () => {
  const { dir, pair, stop, cleanup } = await answering()
  await stop()
  const other = createServer((_, res) => res.end())
  other.listen(0, '127.0.0.1')
  await once(other, 'listening')
  const { port } = other.address() as import('node:net').AddressInfo
  await new Promise((r) => other.close(r))
  const view = { origin: 'https://viewer.invalid', port }
  writeFileSync(join(dir, 'view.json'), JSON.stringify(view))
  // As in the service, in a process of its own.
  const child = spawn(
    process.execPath,
    ['--input-type=module', '-e', `import { phoneViewer } from ${JSON.stringify(new URL('./view.js', import.meta.url).href)}
await phoneViewer(${JSON.stringify(dir)}, ${JSON.stringify(view)})
console.log('listening')`],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  )
  const said: string[] = []
  const syncPair = (origin?: string) =>
    sync(dir, 'default', 'pair', { origin }, { ask: async () => '', say: (line) => said.push(line) })
  const waits = /Phone viewer is not listening yet\. /
  try {
    await once(child.stdout, 'data')
    assert.equal(localHost().listens(dir, view), true)
    assert.match((await pair()).stdout, /https:\/\/viewer\.invalid\/#/)
    // No session runs here to give a code, but the viewer is no reason to stop.
    await assert.rejects(syncPair(), (e: Error) => !/not listening/.test(e.message))
    // One that serves another address than the one recorded since.
    writeFileSync(join(dir, 'view.json'), JSON.stringify({ ...view, origin: 'https://moved.invalid' }))
    assert.match((await pair()).stderr, waits)
    writeFileSync(join(dir, 'view.json'), JSON.stringify(view))
    child.kill('SIGKILL')
    await once(child, 'exit')
    rmSync(join(dir, 'devices.json'))
    // A viewer that has gone does not answer.
    other.listen(port, '127.0.0.1')
    await once(other, 'listening')
    const refused = await pair()
    assert.ok(refused.failed)
    assert.equal(refused.stdout, '')
    assert.match(refused.stderr, waits)
    for (const origin of [undefined, view.origin, view.origin + '/']) await assert.rejects(syncPair(origin), waits)
    assert.ok(!existsSync(join(dir, 'devices.json')))
    writeFileSync(join(dir, 'viewer.down'), 'some reason')
    assert.equal(localHost().listens(dir, view), false)
    await assert.rejects(syncPair(), /Phone viewer is not listening: some reason\. /)
    assert.deepEqual(said, [])
  } finally {
    child.kill('SIGKILL')
    other.close()
    await cleanup()
  }
})

// A loopback port nothing listens on.
async function freePort() {
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address() as import('node:net').AddressInfo
  await new Promise((r) => probe.close(r))
  return port
}

// A copy of the build in `home` that runs `core` as its browser-relay-core.
function copyBuild(home: string, core: string) {
  cpSync(fileURLToPath(new URL('.', import.meta.url)), join(home, 'dist'), { recursive: true })
  cpSync(fileURLToPath(new URL('../package.json', import.meta.url)), join(home, 'package.json'))
  for (const name of ['node_modules', 'seam'])
    symlinkSync(fileURLToPath(new URL('../' + name, import.meta.url)), join(home, name))
  mkdirSync(join(home, 'bin'))
  writeFileSync(join(home, 'bin', 'browser-relay-core'), core, { mode: 0o755 })
}

test('sync pair asks for a code only while the viewer listens', { timeout: 60000 }, async () => {
  const home = mkdtempSync('/tmp/br-sync-')
  const dir = join(home, '.browser-relay', 'default')
  // Its core gives a code and notes that it was asked.
  const asked = join(home, 'asked')
  copyBuild(home, `#!/bin/sh\ntouch '${asked}'\necho '{"code":"some-code","until":0}'\necho '{"paired":"some-id","member":true}'\n`)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const view = { origin: 'https://viewer.invalid', port: await freePort() }
  writeFileSync(join(dir, 'view.json'), JSON.stringify(view))
  let close: (() => void) | undefined
  try {
    const copy: { sync: typeof sync } = await import(new URL('file://' + join(home, 'dist', 'sync.js')).href)
    const said: string[] = []
    const pair = (origin?: string) =>
      copy.sync(dir, 'default', 'pair', { origin }, { ask: async () => '', say: (line) => said.push(line) })
    await assert.rejects(pair(), /Phone viewer is not listening yet\. /)
    await assert.rejects(pair('viewer.invalid'), /exact HTTPS origin/)
    assert.deepEqual(said, [])
    assert.ok(!existsSync(asked))
    close = await phoneViewer(dir, view)
    await pair()
    assert.ok(existsSync(asked))
    assert.match(said[0], /Address: https:\/\/viewer\.invalid\n  Code:    some-code/)
  } finally {
    close?.()
    rmSync(home, { recursive: true, force: true })
  }
})

test('the service takes down and puts up only the address up made', () => {
  const { host, calls, cleanup, dns, set } = tailscaleHost({})
  const address = viewerAddress(host, 'default')
  const routes = () => JSON.parse(host.run('tailscale', ['serve', 'status', '--json']).stdout).Web[dns + ':443'].Handlers
  const changes = () => calls.filter((c) => c.includes('--https=443')).length
  const dir = join(host.home, '.browser-relay', 'default')
  try {
    assert.ok(up(host, 'default').origin)
    const ours = routes()
    assert.ok(ours['/'].Proxy)
    assert.equal(address.withdraw(), true)
    assert.deepEqual(routes(), {})
    assert.equal(doctor(host, new Set()).find((c) => c.text.startsWith('Phone viewer'))?.level, 'warn')
    // Another session does not take the address meanwhile.
    assert.equal(up(host, 'other').origin, undefined)
    assert.ok(!existsSync(join(host.home, '.browser-relay', 'other', 'view.json')))
    // Nor does this one take it from someone who has it now.
    const theirs = { '/': { Proxy: 'http://127.0.0.1:3000' } }
    set(theirs)
    let before = changes()
    assert.match(address.restore()!, /publishes something else/)
    assert.equal(address.withdraw(), true)
    assert.deepEqual(routes(), theirs)
    assert.equal(changes(), before)
    set({})
    assert.equal(address.restore(), undefined)
    assert.deepEqual(routes(), ours)
    // With a route of someone else's beside it, all of it stays.
    set({ ...ours, '/app': { Proxy: 'http://127.0.0.1:3000' } })
    before = changes()
    assert.equal(address.withdraw(), false)
    assert.equal(changes(), before)
    // A person turned it off: it stays off until up runs again.
    set({})
    assert.equal(address.withdraw(), true)
    assert.equal(address.restore(), undefined)
    assert.deepEqual(routes(), {})
    assert.ok(up(host, 'default').origin)
    assert.deepEqual(routes(), ours)
    // Tailscale fails, is logged out or is gone.
    const { run, which } = host
    host.run = (command, args, options) => (args.at(-1) === 'off' ? { status: null, stdout: '' } : run(command, args, options))
    assert.equal(address.withdraw(), false)
    host.run = (command, args, options) =>
      args[0] === 'status' ? { status: 0, stdout: '{"BackendState":"NeedsLogin"}' } : run(command, args, options)
    assert.equal(address.withdraw(), false)
    host.run = run
    assert.equal(address.withdraw(), true)
    host.which = () => undefined
    assert.match(address.restore()!, /command was not found/)
    host.which = which
    assert.equal(address.restore(), undefined)
    assert.deepEqual(routes(), ours)
    down(host, 'default')
    assert.deepEqual(readdirSync(dir).filter((f) => f.startsWith('view')), [])
  } finally {
    cleanup()
  }
})

test("up finds the command of Tailscale's Mac app when there is no other", () => {
  const dir = mkdtempSync(join(tmpdir(), 'br-ts-'))
  const before = { ...process.env }
  const command = (path: string, says: string) =>
    writeFileSync(path, `#!/bin/sh\necho ${says} "$TAILSCALE_BE_CLI" "$@"\n`, { mode: 0o755 })
  const [bin, later, brew, app] = ['bin', 'later', 'brew/tailscale', 'Tailscale'].map((name) => join(dir, name))
  for (const made of [bin, later, dirname(brew)]) mkdirSync(made)
  try {
    process.env.PATH = bin + ':' + later
    // As in the service: nothing here says there is a terminal.
    for (const name of ['TERM', 'SHLVL', 'TERM_PROGRAM', 'PS1', 'TAILSCALE_BE_CLI']) delete process.env[name]
    const mac = localHost('darwin', [brew, app])
    const said = () => mac.run('tailscale', ['status']).stdout
    assert.equal(mac.which('tailscale'), undefined)
    command(app, 'app')
    assert.equal(mac.which('tailscale'), app)
    // Without that 1 the app may open its window instead.
    assert.equal(said(), 'app 1 status\n')
    assert.equal(mac.run(app, ['status']).stdout, 'app 1 status\n')
    assert.equal(mac.which('codex'), undefined)
    // Any other goes before it.
    command(brew, 'brew')
    assert.equal(said(), 'brew 1 status\n')
    command(join(later, 'tailscale'), 'path')
    assert.equal(said(), 'path 1 status\n')
    // A folder of that name is not a command, and a link to one is.
    mkdirSync(join(bin, 'tailscale'))
    assert.equal(mac.which('tailscale'), join(later, 'tailscale'))
    const linux = localHost('linux', [])
    assert.equal(linux.run('tailscale', ['status']).stdout, 'path  status\n')
    rmSync(join(bin, 'tailscale'), { recursive: true })
    symlinkSync(join(later, 'tailscale'), join(bin, 'tailscale'))
    assert.equal(linux.which('tailscale'), join(bin, 'tailscale'))
  } finally {
    for (const name of Object.keys(process.env)) if (!(name in before)) delete process.env[name]
    Object.assign(process.env, before)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the service uses the tailscale command up found', () => {
  const { host, cleanup, dns } = tailscaleHost({})
  const { run, which } = host
  try {
    // Somewhere only the person's PATH looks.
    const path = join(host.home, 'own', 'tailscale')
    mkdirSync(dirname(path))
    writeFileSync(path, '', { mode: 0o755 })
    host.which = (c) => (c === 'tailscale' ? path : which(c))
    const service = { ...host, which: (c: string) => (c === 'tailscale' ? undefined : which(c)) }
    const used = new Set<string>()
    service.run = (command, args, options) => {
      if (basename(command) === 'tailscale') used.add(command)
      return command === 'tailscale' ? { status: null, stdout: '' } : run(command, args, options)
    }
    const address = viewerAddress(service, 'default')
    host.listens = () => !address.restore()
    assert.equal(up(host, 'default').origin, 'https://' + dns)
    assert.equal(address.withdraw(), true)
    assert.equal(address.restore(), undefined)
    assert.deepEqual([...used], [path])
    // One recorded before, without the command: up adds it, and nothing has to restart.
    const file = join(host.home, '.browser-relay', 'default', 'view.json')
    const { tailscale, ...before } = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(tailscale, path)
    writeFileSync(file, JSON.stringify(before) + '\n')
    assert.equal(up(host, 'default').origin, 'https://' + dns)
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).tailscale, path)
  } finally {
    cleanup()
  }
})

test('nothing goes up where Tailscale has something else on the port', () => {
  const { host, calls, cleanup, dns } = tailscaleHost({})
  const { run } = host
  const address = viewerAddress(host, 'default')
  let config = {}
  try {
    assert.ok(up(host, 'default').origin)
    assert.equal(address.withdraw(), true)
    host.run = (command, args, options) =>
      args.join(' ') === 'serve status --json' ? { status: 0, stdout: JSON.stringify(config) } : run(command, args, options)
    const before = calls.filter((c) => c.includes('--bg')).length
    for (config of [
      { TCP: { 443: { TCPForward: '127.0.0.1:3000' } } },
      { Foreground: { some: { TCP: { 443: { HTTPS: true } }, Web: { [dns + ':443']: { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } } } } } },
    ])
      assert.match(address.restore()!, /publishes something else/)
    assert.equal(calls.filter((c) => c.includes('--bg')).length, before)
    // The web server on the port alone is no reason.
    config = { TCP: { 443: { HTTPS: true } } }
    assert.equal(address.restore(), undefined)
  } finally {
    cleanup()
  }
})

test('the address is up only while the viewer of the service listens', { timeout: 120000 }, async () => {
  const home = mkdtempSync('/tmp/br-address-')
  const dir = join(home, '.browser-relay', 'default')
  const tools = join(home, 'tools')
  const port = await freePort()
  // Its core stops as the real one does, and with 75 for a newer install.
  copyBuild(
    home,
    `#!${process.execPath}
import { existsSync } from 'node:fs'
if (existsSync('${home}/held')) process.exit(1)
process.stdin.resume().on('end', () => process.exit(0))
setInterval(() => existsSync('${home}/switch') && process.exit(75), 50)
console.log('ready')
`,
  )
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  mkdirSync(tools)
  // Notes each change, and whether something listens on the port then.
  writeFileSync(
    join(tools, 'tailscale'),
    `#!/bin/bash
cd '${home}'
if [ -e hang ]; then trap '' TERM; while :; do sleep 1; done; fi
note() { (exec 3<>/dev/tcp/127.0.0.1/${port}) 2>/dev/null && echo "$1 open" >>changes || echo "$1 closed" >>changes; }
case "$*" in
'status --json') echo '{"BackendState":"Running","Self":{"DNSName":"box.test."}}' ;;
'serve status --json') [ -e route ] && echo '{"Web":{"box.test:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:${port}"}}}}}' || echo '{}' ;;
'serve --https=443 off') note off; rm route ;;
'serve --bg --https=443 http://127.0.0.1:${port}') touch route; note on; [ -e slow ] && sleep 1; true ;;
*) echo "$*" >>unknown; exit 1 ;;
esac
`,
    { mode: 0o755 },
  )
  writeFileSync(join(dir, 'view.json'), JSON.stringify({ origin: 'https://box.test', port, served: true, tailscale: join(tools, 'tailscale') }))
  const route = () => existsSync(join(home, 'route'))
  const changes = () => {
    const file = join(home, 'changes')
    const said = existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n') : []
    rmSync(file, { force: true })
    return said
  }
  let child: ReturnType<typeof spawn> | undefined
  let said = ''
  const start = async () => {
    said = ''
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, PATH: '/usr/bin:/bin' }
    delete env.BROWSER_RELAY_AGENT
    child = spawn(process.execPath, [join(home, 'dist', 'cli.js'), 'serve'], { env, stdio: ['ignore', 'ignore', 'pipe'] })
    child.stderr!.on('data', (d) => (said += d))
    while (!said.includes('Browser ready')) {
      assert.equal(child.exitCode, null, said)
      await new Promise((r) => setTimeout(r, 20))
    }
  }
  const stop = async (signal: NodeJS.Signals = 'SIGTERM') => {
    // Once all it said has been read, too.
    const ended = once(child!, 'close')
    child!.kill(signal)
    await ended
  }
  const other = createServer()
  try {
    // up leaves the first time to the service.
    writeFileSync(join(dir, 'viewer.address'), '')
    await start()
    assert.ok(route(), said)
    await stop()
    assert.ok(!route(), said)
    assert.deepEqual(changes(), ['on open', 'off open'])
    // A newer install.
    await start()
    const ended = once(child!, 'exit')
    writeFileSync(join(home, 'switch'), '')
    assert.deepEqual(await ended, [75, null])
    rmSync(join(home, 'switch'))
    assert.ok(!route(), said)
    // Each start begins with the address down.
    await start()
    // One more start beside a running service leaves its address up.
    changes()
    writeFileSync(join(home, 'held'), '')
    const second = spawnSync(process.execPath, [join(home, 'dist', 'cli.js'), 'serve'], {
      env: { ...process.env, HOME: home, PATH: '/usr/bin:/bin' },
      timeout: 30000,
    })
    assert.equal(second.status, 1)
    rmSync(join(home, 'held'))
    assert.deepEqual(changes(), [])
    await stop('SIGKILL')
    assert.ok(route())
    changes()
    await start()
    assert.deepEqual(changes(), ['off closed', 'on open'])
    await stop()
    // The port is in use, then free.
    other.listen(port, '127.0.0.1')
    await once(other, 'listening')
    writeFileSync(join(home, 'route'), '')
    await start()
    assert.ok(!route(), said)
    await new Promise((r) => other.close(r))
    for (let i = 0; i < 200 && !route(); i++) await new Promise((r) => setTimeout(r, 100))
    assert.ok(route(), said)
    // Told to stop while it starts.
    await stop()
    changes()
    writeFileSync(join(home, 'slow'), '')
    const starting = start()
    while (!route()) await new Promise((r) => setTimeout(r, 20))
    const stopping = stop()
    await Promise.all([stopping, starting.catch(() => {})])
    rmSync(join(home, 'slow'))
    assert.ok(!route(), said)
    assert.deepEqual(changes(), ['on open', 'off open'])
    // Tailscale hangs: it still stops, soon, and says what it could not do.
    await start()
    assert.ok(route(), said)
    writeFileSync(join(home, 'hang'), '')
    const from = Date.now()
    await stop()
    assert.ok(Date.now() - from < 10000)
    assert.match(said, /could not take https:\/\/box\.test down, so it may still be up.* To keep it off, run: browser-relay down/)
    assert.ok(!existsSync(join(home, 'unknown')))
  } finally {
    child?.kill('SIGKILL')
    other.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('an address of your own pairs again once up has run after its port changed', async () => {
  const origin = 'https://relay.test'
  const now = { policy: 'enforced', provider: 'latch' } as Status
  for (const latch of [false, true]) {
    const { host, lines, cleanup } = fake('linux')
    host.env.BROWSER_RELAY_PAIR_ORIGIN = origin
    const dir = join(host.home, '.browser-relay', 'default')
    const view = () => JSON.parse(readFileSync(join(dir, 'view.json'), 'utf8'))
    const run = async () => {
      lines.length = 0
      if (!latch) return !!up(host, 'default').origin
      const { pair, restart } = await upLatch(host, 'default', KEY, true, async () => now)
      assert.equal(restart, false)
      return !!pair
    }
    try {
      // The first run changes settings, which wait for a restart anyway.
      if (latch) await upLatch(host, 'default', KEY, true, async () => now)
      assert.equal(await run(), true)
      const { port } = view()
      rmSync(join(dir, 'devices.json'), { force: true })
      down(host, 'default')
      host.free = (p) => p !== port
      assert.equal(await run(), false)
      assert.notEqual(view().port, port)
      assert.ok(lines.some((l) => l.startsWith(`The phone viewer has a new port. Forward ${origin} to http://127.0.0.1:${view().port}, `)), lines.join('\n'))
      assert.ok(!lines.some((l) => l.includes('Pair a device')))
      assert.ok(!existsSync(join(dir, 'devices.json')))
      // The person changed the proxy and runs it again. Nothing has to restart.
      assert.equal(await run(), true)
      assert.ok(!existsSync(join(dir, 'viewer.down')))
      assert.equal(await run(), true)
    } finally {
      cleanup()
    }
  }
})

// The address given when the port changes, then the next one.
for (const [what, second, third] of [
  ['changes with its port', 'https://two.test', 'https://two.test'],
  ['changes after its port', 'https://one.test', 'https://two.test'],
])
  test(`an address of your own that ${what} pairs once up has run again`, () => {
    const { host, lines, cleanup } = fake('linux')
    const run = (origin: string) => {
      lines.length = 0
      down(host, 'default')
      return up({ ...host, env: { ...host.env, BROWSER_RELAY_PAIR_ORIGIN: origin } }, 'default').origin
    }
    const port = () =>
      JSON.parse(readFileSync(join(host.home, '.browser-relay', 'default', 'view.json'), 'utf8')).port
    const refused = (origin: string) => {
      assert.equal(run(origin), undefined, origin)
      assert.ok(lines.some((l) => l.startsWith(`The phone viewer has a new port. Forward ${origin} to http://127.0.0.1:${port()}, `)), lines.join('\n'))
    }
    try {
      assert.ok(run('https://one.test'))
      const first = port()
      host.free = (p) => p !== first
      refused(second)
      assert.notEqual(port(), first)
      if (third !== second) refused(third)
      assert.equal(run(third), third)
      // With the port the same, a new address needs no second run.
      assert.equal(run('https://four.test'), 'https://four.test')
    } finally {
      cleanup()
    }
  })

test('pair and sync pair wait for up to run again after the port changed', async () => {
  const { dir, pair, cleanup } = await answering()
  const view = { origin: 'https://viewer.invalid', port: await freePort() }
  const close = await phoneViewer(dir, view)
  try {
    writeFileSync(join(dir, 'view.json'), JSON.stringify({ ...view, moved: true }))
    const changed = /The phone viewer has a new port\. .* then run browser-relay up again/
    const refused = await pair()
    assert.equal(refused.stdout, '')
    assert.match(refused.stderr, changed)
    await assert.rejects(sync(dir, 'default', 'pair', {}, { ask: async () => '', say: () => {} }), changed)
    assert.ok(!existsSync(join(dir, 'devices.json')))
    writeFileSync(join(dir, 'view.json'), JSON.stringify(view))
    assert.match((await pair()).stdout, /https:\/\/viewer\.invalid\/#/)
  } finally {
    close()
    await cleanup()
  }
})

test('after an upgrade, what cannot pair yet says to restart the service', { timeout: 60000 }, async () => {
  const says = /the service still runs the version from before an upgrade\. .* To start it, run browser-relay down, then up/
  const { dir, pair, cleanup } = await answering({ new_build: true })
  const { host, lines, cleanup: clean } = fake('linux')
  host.env.BROWSER_RELAY_PAIR_ORIGIN = 'https://relay.test'
  try {
    writeFileSync(join(dir, 'view.json'), JSON.stringify({ origin: 'https://viewer.invalid', port: await freePort() }))
    const refused = await pair()
    assert.equal(refused.stdout, '')
    assert.match(refused.stderr, says)
    await assert.rejects(sync(dir, 'default', 'pair', {}, { ask: async () => '', say: () => {} }), says)
    host.listens = () => false
    assert.equal(up(host, 'default', true).origin, undefined)
    assert.ok(lines.some((l) => says.test(l)), lines.join('\n'))
    const now = { policy: 'enforced', provider: 'latch', new_build: true } as Status
    const run = () => upLatch(host, 'default', KEY, true, async () => now)
    await run() // the first run changes settings, which wait for a restart anyway
    lines.length = 0
    const { pair: link, restart } = await run()
    assert.deepEqual({ link, restart }, { link: null, restart: true })
    assert.match(lines.at(-1)!, /run browser-relay down, then this same command again$/)
    // One that says its viewer listens needs no restart to pair.
    host.listens = () => true
    assert.ok((await run()).pair)
  } finally {
    clean()
    await cleanup()
  }
})

test('pair does not offer pairing when the running service has yet to start its viewer', async () => {
  const { home, dir, pair, cleanup } = await answering()
  const made = fake('linux')
  try {
    made.host.run('systemctl', ['--user', 'enable', '--now', 'browser-relay-default.service'])
    up({ ...made.host, home, env: { ...made.host.env, BROWSER_RELAY_PAIR_ORIGIN: 'https://viewer.invalid' } }, 'default')
    for (const args of [[], ['--pair-origin', 'https://viewer.invalid']]) {
      const refused = await pair(...args)
      assert.ok(refused.failed)
      assert.equal(refused.stdout, '')
      assert.match(refused.stderr, /Phone viewer is not listening: /)
    }
    assert.ok(!existsSync(join(dir, 'devices.json')))
  } finally {
    made.cleanup()
    await cleanup()
  }
})

test('a custom origin is remembered by a later up and kept by down', () => {
  const { host, cleanup } = fake('linux')
  try {
    const file = join(host.home, '.browser-relay', 'default', 'view.json')
    const env = { ...host.env, BROWSER_RELAY_PAIR_ORIGIN: 'https://relay.test' }
    assert.equal(up({ ...host, env }, 'default').origin, 'https://relay.test')
    const view = readFileSync(file, 'utf8')
    assert.equal(up(host, 'default').origin, 'https://relay.test')
    assert.equal(readFileSync(file, 'utf8'), view)
    down(host, 'default')
    assert.equal(readFileSync(file, 'utf8'), view)
  } finally {
    cleanup()
  }
})

test('a route up cannot record is not published; a failed off or a renamed host keeps it safe', () => {
  // up cannot write view.json: nothing is published.
  const unwritable = tailscaleHost({})
  const dir = join(unwritable.host.home, '.browser-relay', 'default')
  try {
    if (process.getuid?.() !== 0) {
      mkdirSync(dirname(dir), { recursive: true })
      mkdirSync(dir, { mode: 0o500 })
      assert.throws(() => up(unwritable.host, 'default'))
      assert.ok(!unwritable.calls.some((c) => c.includes('--bg')))
    }
  } finally {
    if (existsSync(dir)) chmodSync(dir, 0o700)
    unwritable.cleanup()
  }
  // off fails: down keeps the record, so the next down can try again.
  const { host, calls, lines, cleanup, dns, set } = tailscaleHost({})
  let fail = true
  const run = host.run
  host.run = (command, args, options) =>
    fail && args.join(' ') === 'serve --https=443 off'
      ? { status: 1, stdout: '' }
      : run(command, args, options)
  try {
    up(host, 'default')
    const file = join(host.home, '.browser-relay', 'default', 'view.json')
    const view = JSON.parse(readFileSync(file, 'utf8'))
    down(host, 'default')
    assert.ok(existsSync(file))
    assert.ok(lines.some((l) => l.startsWith('Could not stop Tailscale Serve')))
    fail = false
    down(host, 'default')
    assert.ok(!existsSync(file))
    // The host was renamed: a matching route on the new name is not ours.
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(
      file,
      JSON.stringify({ origin: 'https://old.tail1.ts.net', port: view.port, served: true }),
    )
    set({ '/': { Proxy: 'http://127.0.0.1:' + view.port } })
    const offs = calls.filter((c) => c.endsWith(' off')).length
    down(host, 'default')
    assert.equal(calls.filter((c) => c.endsWith(' off')).length, offs)
    assert.ok(lines.some((l) => l.startsWith(`This host is now ${dns}`)))
  } finally {
    cleanup()
  }
})

const KEY = 'c9PTXRESByL3b-gtfdlPQ3ymQY65N8ivte1EF4MnndI'
const OTHER = '-YYyNHamhji-F4txop4_PcfB14Ghhgq8eaNTnjrNiUU'
// Every file under a directory, with what a rewrite would change.
const files = (dir: string) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile())
    .map((f) => {
      const path = join(f.parentPath, f.name)
      const { ino, mtimeMs } = statSync(path)
      return [path, ino, mtimeMs, readFileSync(path, 'utf8')]
    })
    .sort()

test('up --latch has latch decide and the policy on before the service starts, and wires no agent', async () => {
  const { host, calls, lines, cleanup } = tailscaleHost({})
  try {
    const dir = join(host.home, '.browser-relay', 'default')
    mkdirSync(join(host.home, '.cursor'))
    const NOTICE = /This is about to:/
    const notices = () => lines.filter((l) => NOTICE.test(l))
    let running = false
    const at: Host = {
      ...host,
      log: (line) => {
        // Read before any setting is there, or before it changes.
        const to = /decide at (\S+),/.exec(line)?.[1]
        if (to)
          assert.ok(!readFileSync(join(dir, 'provider.json'), 'utf8').includes(to))
        else if (/latch in charge/.test(line)) assert.ok(!existsSync(dir))
        host.log(line)
      },
      env: { ...host.env, LATCH_HOME: '/nowhere' },
      which: (c) => (c === 'claude' ? '/usr/bin/claude' : host.which(c)),
      run: (command, args, options) => {
        if (args.includes('is-active')) {
          host.run(command, args, options)
          return { status: running ? 0 : 3, stdout: '' }
        }
        if (args.includes('enable')) {
          assert.ok(
            existsSync(join(dir, 'provider.json')) &&
              existsSync(join(dir, 'action-policy.json')),
          )
          running = true
        }
        return host.run(command, args, options)
      },
    }
    const run = (key = KEY) =>
      upLatch(at, 'default', key, true, async () => undefined)
    const check = () => checkUpLatch(at, 'default', KEY, async () => undefined)
    const off = await check()
    assert.deepEqual([off.host_key, off.origin, off.on], [null, null, false])
    assert.deepEqual(off.undo, [
      'browser-relay latch off',
      'browser-relay policy off',
      'browser-relay down',
    ])
    assert.ok(!existsSync(join(host.home, '.browser-relay')))
    const first = await run()
    assert.deepEqual(await check(), {
      host_key: first.host_key,
      origin: first.origin,
      on: true,
      does: [],
      undo: [],
    })
    assert.equal(notices().length, 1)
    for (const line of [...off.does, ...off.undo])
      assert.ok(notices()[0].includes('\n  ' + line + '\n'), line)
    for (const part of [
      /turn on the action policy/,
      /put latch in charge of what agents can do/,
      /open its viewer to your own devices through Tailscale/,
      /\n  browser-relay latch off\n  browser-relay policy off\n  browser-relay down\n/,
    ])
      assert.match(notices()[0], part)
    assert.deepEqual(Object.keys(first), ['host_key', 'origin', 'pair', 'restart'])
    assert.match(first.host_key, /^[\w-]{43}$/)
    assert.equal(first.origin, 'https://box.tail1.ts.net')
    assert.match(first.pair!, /^https:\/\/box\.tail1\.ts\.net\/#[0-9a-f]{64}$/)
    assert.equal(first.restart, false)
    assert.equal(statSync(dir).mode & 0o777, 0o700)
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'provider.json'), 'utf8')), {
      provider: 'latch',
      socket: '/nowhere/provider.sock',
      key: KEY,
    })
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'action-policy.json'), 'utf8')), {
      enforced: true,
      level: 'default',
    })
    assert.equal(lines.filter((l) => /agents will need your yes/.test(l)).length, 1)
    assert.equal(lines.filter((l) => /latch will issue and revoke/.test(l)).length, 1)
    // No entry in any agent, and no grant.
    assert.ok(!calls.some((c) => c.startsWith('claude')))
    assert.deepEqual(readdirSync(join(host.home, '.cursor')), [])
    assert.ok(!existsSync(join(host.home, '.browser-relay', 'grants.json')))
    assert.ok(!lines.some((l) => l.includes('browser-relay grant ')))

    // Again: a new invite while no device is paired, and nothing else.
    const invite = first.pair!.split('#')[1]
    assert.notEqual((await run()).pair, null)
    assert.ok(deviceStore(dir).redeem(invite))
    const before = files(host.home)
    assert.deepEqual(await run(), { ...first, pair: null })
    assert.deepEqual(files(host.home), before)
    // Neither run turned anything on.
    assert.equal(notices().length, 1)

    // The latch of another home, with the same key, is named before it changes.
    at.env = { ...at.env, LATCH_HOME: '/other' }
    assert.equal((await check()).on, false)
    await run()
    assert.match(notices()[1], /decide at \/other\/provider\.sock, not \/nowhere\/provider\.sock/)
    assert.match(notices()[1], /--socket '\/nowhere\/provider\.sock'/)
    assert.doesNotMatch(notices()[1], /policy|put latch in charge/)
    at.env = { ...at.env, LATCH_HOME: '/nowhere' }
    await run()
    before.splice(0, before.length, ...files(host.home))

    // A service that was stopped is started again, and the person is told.
    running = false
    assert.equal((await check()).on, false)
    await run()
    assert.match(notices()[3], /about to:\n  start the browser as a service\nTo undo it, run:\n  browser-relay down\n/)

    // Another key, or a setting that cannot be read, changes nothing.
    await assert.rejects(run(OTHER), /Run browser-relay latch off first/)
    await assert.rejects(run('x'), /not a key latch prints/)
    assert.deepEqual(files(host.home), before)
    writeFileSync(join(dir, 'action-policy.json'), '{')
    await assert.rejects(run(), /action policy setting cannot be read/)
    writeFileSync(join(dir, 'provider.json'), '{')
    await assert.rejects(run(), /latch off/)
  } finally {
    cleanup()
  }
})

test('up --latch keeps a strict policy, and leaves a running session for the person to restart', async () => {
  const { host, calls, lines, cleanup } = fake('linux')
  try {
    const dir = join(host.home, '.browser-relay', 'work')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const policy = join(dir, 'action-policy.json')
    const strict = '{"enforced":true,"level":"strict"}'
    writeFileSync(policy, strict)
    const run = (status?: Partial<Status>) =>
      upLatch(host, 'work', KEY, true, async () => status as Status | undefined)
    // It started with the built-in provider.
    const said = await run({ policy: 'enforced', blocked: 'restart the session' })
    assert.deepEqual([said.origin, said.pair, said.restart], [null, null, true])
    assert.equal(readFileSync(policy, 'utf8'), strict)
    const notices = lines.filter((l) => /This is about to:/.test(l))
    assert.equal(notices.length, 1)
    assert.match(notices[0], /latch off --session work/)
    assert.doesNotMatch(notices[0], /action policy|policy off/)
    // The service it found is not running yet.
    assert.match(notices[0], /browser-relay down --session work/)
    assert.match(lines.at(-1)!, /allows agents nothing until you restart it\..*run browser-relay down --session work, then this same command again$/)
    assert.ok(!calls.some((c) => / (restart|stop|disable|kill) /.test(c)))
    // Started with latch, but another key or socket than the one set now.
    const latch = { policy: 'enforced', provider: 'latch' } as const
    assert.equal(
      (await run({ ...latch, blocked: 'Ask the person to restart the session' })).restart,
      true,
    )
    // Once restarted there is nothing left to do, also while latch is away.
    assert.equal((await run({ ...latch, blocked: 'latch cannot be reached' })).restart, false)
    assert.equal((await run(latch)).restart, false)
  } finally {
    cleanup()
  }
})

test('up --latch tells of the viewer when Tailscale comes later', async () => {
  const { host, lines, cleanup } = tailscaleHost({})
  try {
    let which: Host['which'] = (c) => (c === 'tailscale' ? undefined : host.which(c))
    const at = (): Host => ({ ...host, which })
    const now = { policy: 'enforced', provider: 'latch' } as Status
    const run = () => upLatch(at(), 'default', KEY, true, async () => now)
    const notices = () => lines.filter((l) => /This is about to:/.test(l))
    await run()
    await run()
    assert.equal(notices().length, 1)
    assert.doesNotMatch(notices()[0], /viewer/)
    which = host.which
    // The browser is on; only its viewer is not open yet.
    assert.equal((await checkUpLatch(at(), 'default', KEY, async () => now)).on, true)
    await run()
    await run()
    assert.equal(notices().length, 2)
    assert.match(notices()[1], /about to:\n  open its viewer[^\n]*\nTo undo it, run:\n  tailscale serve --https=443 off\n/)
  } finally {
    cleanup()
  }
})

test('up --latch offers no pairing link while the running service has no viewer', async () => {
  const { host, lines, cleanup } = tailscaleHost({})
  try {
    const dir = join(host.home, '.browser-relay', 'default')
    const now = { policy: 'enforced', provider: 'latch' } as Status
    const run = () => upLatch(host, 'default', KEY, true, async () => now)
    const first = await run()
    assert.ok(first.pair)
    writeFileSync(join(dir, 'viewer.down'), 'port 41000 is in use')
    lines.length = 0
    assert.deepEqual(await run(), { ...first, pair: null, restart: true })
    assert.ok(lines.includes('Phone viewer is not listening: port 41000 is in use'))
    assert.match(lines.at(-1)!, /run browser-relay down, then this same command again$/)
    assert.ok(!lines.some((l) => /then up\b|Pair a device/.test(l)), lines.join('\n'))
    rmSync(join(dir, 'viewer.down')) // as serve does when it starts
    assert.ok((await run()).pair)
    // Nothing to restart for: it may still be starting.
    host.listens = () => false
    lines.length = 0
    assert.deepEqual(await run(), { ...first, pair: null, restart: false })
    assert.match(lines.find((l) => l.startsWith('Phone viewer is not'))!, /^Phone viewer is not listening yet\. Run this same command again/)
  } finally {
    cleanup()
  }
})

test('up --latch that is refused leaves every setting as it was', async () => {
  const running = { policy: 'recording', engine: 'shell' } as Status
  // Two characters off, so it still looks like a key.
  const typo = KEY.slice(0, -2) + 'zz'
  const unit = (host: Host) => {
    const { path } = service(host, 'default')
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, 'mine')
  }
  for (const [why, change, key, status, setUp] of [
    [/not a key latch prints/, {}, typo, running],
    [/No systemd user session/, { which: () => undefined }, KEY, running],
    [/^Error: Run this same command through the installed/, { command: '/x/versions/1/bin/browser-relay' }, KEY, running],
    [/was not made by browser-relay up/, {}, KEY, running, unit],
    [/exact HTTPS origin/, { env: { BROWSER_RELAY_PAIR_ORIGIN: 'http://x' } }, KEY, running],
    [/visible browser window/, {}, KEY, { ...running, cannot_enforce: 'window' }],
  ] as [RegExp, Partial<Host>, string, Status, ((host: Host) => void)?][]) {
    const { host, cleanup } = fake('linux')
    try {
      mkdirSync(join(host.home, '.browser-relay', 'default'), { recursive: true })
      setUp?.(host)
      const before = files(host.home)
      await assert.rejects(
        upLatch({ ...host, ...change }, 'default', key, true, async () => status),
        why,
      )
      assert.deepEqual(files(host.home), before, String(why))
    } finally {
      cleanup()
    }
  }
})

test('up --latch saves for a running session that only a restart brings to it', async () => {
  for (const was of [
    { policy: 'recording', engine: 'kernel' },
    { policy: 'recording', engine: 'cdp', provider: 'latch' },
    { engine: 'shell' },
  ] as Status[]) {
    const { host, lines, cleanup } = fake('linux')
    try {
      const dir = join(host.home, '.browser-relay', 'default')
      const said = await upLatch(host, 'default', KEY, true, async () =>
        // A running session reads the policy's setting at once.
        existsSync(join(dir, 'action-policy.json')) && was.policy
          ? { ...was, policy: 'enforced' }
          : was,
      )
      assert.equal(said.restart, true)
      assert.ok(existsSync(join(dir, 'provider.json')) && existsSync(join(dir, 'action-policy.json')))
      assert.match(lines.at(-1)!, /run browser-relay down, then this same command again$/)
    } finally {
      cleanup()
    }
  }
})

test('up --latch reports a service that has yet to take its new definition, and never says to run plain up', async () => {
  const { host, lines, cleanup } = fake('linux')
  try {
    const now = { policy: 'enforced', provider: 'latch' } as Status
    const run = (at = host) => upLatch(at, 'default', KEY, true, async () => now)
    await run()
    assert.equal((await run()).restart, false)
    const env = { ...host.env, BROWSER_RELAY_FULL: '/opt/chrome' }
    assert.equal((await run({ ...host, env })).restart, true)
    // Without Tailscale, and with it but not connected.
    const which = (c: string) => (c === 'tailscale' ? '/usr/bin/tailscale' : host.which(c))
    await run({ ...host, which })
    assert.ok(lines.some((l) => /install Tailscale.*then run this same command again/.test(l)))
    assert.ok(lines.some((l) => /Run tailscale up, then this same command again/.test(l)))
    assert.ok(!lines.some((l) => /(run|then) up\b/.test(l)), lines.join('\n'))
  } finally {
    cleanup()
  }
})

test('up --latch says what is saved when the service does not start', async () => {
  const { host, lines, cleanup } = fake('linux', (_, args) => (args.includes('enable') ? 1 : 0))
  try {
    await assert.rejects(
      upLatch(host, 'work', KEY, true, async () => undefined),
      /Could not start/,
    )
    assert.match(lines.at(-1)!, /settings are saved.*latch off --session work, then browser-relay policy off --session work, then browser-relay down --session work$/)
  } finally {
    cleanup()
  }
})

test('up --latch without a person at a terminal changes nothing', async () => {
  const { host, calls, cleanup } = fake('linux')
  try {
    await assert.rejects(
      upLatch(host, 'default', KEY, false, async () => undefined),
      /Only a person/,
    )
    assert.deepEqual([calls, readdirSync(host.home)], [[], []])
    const cli = (...args: string[]) =>
      spawnSync(process.execPath, [fileURLToPath(new URL('cli.js', import.meta.url)), ...args], {
        encoding: 'utf8',
        env: { HOME: host.home, PATH: host.home },
      })
    for (const [args, why] of [
      [['up', '--latch', KEY], /^Only a person[^\n]*\n$/],
      [['up', '--latch', OTHER], /^Only a person[^\n]*\n$/],
      [['up', '--latch', KEY, '--strict'], /^Use --strict[^\n]*\n$/],
      [['up', '--latch', KEY, '--engine', 'full'], /^up takes only --session and --latch\n$/],
      [['down', '--latch', KEY], /^Use --latch with up\n$/],
      [['up', '--check'], /^Use --check with up --latch\n$/],
    ] as const) {
      const r = cli(...args)
      assert.deepEqual([r.status, r.stdout], [1, ''], args.join(' '))
      assert.match(r.stderr, why)
    }
    assert.deepEqual(readdirSync(host.home), [])
  } finally {
    cleanup()
  }
})

// script (util-linux) gives the command a terminal; stdout goes to a file.
test('up --latch at a terminal asks nothing and prints one JSON line on stdout', {
  skip: process.platform !== 'linux' || !existsSync('/usr/bin/script'),
}, async () => {
  const home = mkdtempSync(join(tmpdir(), 'relay-up-'))
  try {
    // The only command it can find: a systemctl that knows whether the unit was
    // enabled, and then runs the viewer the service would.
    const bin = join(home, 'bin')
    mkdirSync(bin)
    const dir = join(home, '.browser-relay', 'default')
    writeFileSync(
      join(home, 'viewer.mjs'),
      `import { readFileSync } from 'node:fs'
import { phoneViewer } from ${JSON.stringify(new URL('./view.js', import.meta.url).href)}
await phoneViewer(${JSON.stringify(dir)}, JSON.parse(readFileSync(${JSON.stringify(join(dir, 'view.json'))}, 'utf8')))`,
    )
    writeFileSync(
      join(bin, 'systemctl'),
      `#!/bin/sh
on="\${0%/*}/on"
case "$*" in
  *enable*) '${process.execPath}' '${join(home, 'viewer.mjs')}' < /dev/null > /dev/null 2>&1 & echo $! > "$on" ;;
  *is-active*) [ -f "$on" ] ;;
esac
`,
      { mode: 0o755 },
    )
    const out = join(home, 'out')
    const cli = fileURLToPath(new URL('cli.js', import.meta.url))
    const run = (key: string, env = {}) =>
      spawnSync(
        '/usr/bin/script',
        ['-qec', `'${process.execPath}' '${cli}' up --latch ${key} > '${out}'`, '/dev/null'],
        {
          encoding: 'utf8',
          input: '',
          timeout: 30000,
          env: {
            HOME: home,
            PATH: bin,
            SHELL: '/bin/sh',
            XDG_RUNTIME_DIR: home,
            BROWSER_RELAY_BIN: '/home/u/.local/bin/browser-relay',
            BROWSER_RELAY_PAIR_ORIGIN: 'https://relay.test',
            ...env,
          },
        },
      )
    for (const env of [{ BROWSER_RELAY_AGENT: 'codex' }, { CLAUDECODE: '1' }, { LATCH_LEASE: 'x' }]) {
      const agent = run(OTHER, env)
      assert.equal(agent.status, 1)
      assert.match(agent.stdout, /^Only a person/)
      assert.equal(readFileSync(out, 'utf8'), '')
      assert.ok(!existsSync(join(home, '.browser-relay')))
    }
    // Nobody sees what goes to a file.
    const unseen = spawnSync(
      '/usr/bin/script',
      ['-qec', `'${process.execPath}' '${cli}' up --latch ${OTHER} > '${out}' 2> '${out}.err'`, '/dev/null'],
      { encoding: 'utf8', input: '', timeout: 30000, env: { HOME: home, PATH: bin, SHELL: '/bin/sh' } },
    )
    assert.equal(unseen.status, 1)
    assert.match(readFileSync(out + '.err', 'utf8'), /^Only a person/)
    assert.ok(!existsSync(join(home, '.browser-relay')))
    // Its port comes from the session's name, so another run of this test at the same
    // time would take it after both found it free.
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(join(dir, 'view.json'), JSON.stringify({ port: await freePort() }), { mode: 0o600 })
    // This key starts with -.
    const r = run(OTHER)
    assert.equal(r.status, 0, r.stdout)
    assert.match(r.stdout, /This is about to:[^]*latch will issue and revoke/)
    assert.doesNotMatch(r.stdout, /\[y\/N\]|host_key|█|#[0-9a-f]{64}/)
    const text = readFileSync(out, 'utf8')
    assert.match(text, /^[^\n]+\n$/)
    const { host_key, pair, ...rest } = JSON.parse(text)
    assert.match(host_key, /^[\w-]{43}$/)
    assert.match(pair, /^https:\/\/relay\.test\/#[0-9a-f]{64}$/)
    assert.deepEqual(rest, { origin: 'https://relay.test', restart: false })
  } finally {
    try {
      process.kill(Number(readFileSync(join(home, 'bin', 'on'), 'utf8')))
    } catch {}
    rmSync(home, { recursive: true, force: true })
  }
})
