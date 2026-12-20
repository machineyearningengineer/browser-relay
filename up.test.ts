import test from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agents, doctor, down, service, up, type Host } from './up.js'

// A temporary home and recorded commands: no real service, agent or setting is touched.
function fake(
  platform: NodeJS.Platform,
  answer: (command: string, args: string[]) => number = () => 0,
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
      return { status: answer(command, args), stdout: '' }
    },
    which: (command) => (tools.includes(command) ? '/usr/bin/' + command : undefined),
    log: (line) => lines.push(line),
  }
  return { host, calls, lines, cleanup: () => rmSync(home, { recursive: true, force: true }) }
}

test('the systemd unit runs the stable command and restarts on the idle switch', () => {
  const { host, cleanup } = fake('linux')
  try {
    const unit = service({ ...host, command: '/home/u/50%/browser-relay' }, 'jobs')
    assert.equal(unit.path, join(host.home, '.config', 'systemd', 'user', 'browser-relay-jobs.service'))
    assert.match(unit.text, /^ExecStart="\/home\/u\/50%%\/browser-relay" "serve" "--session" "jobs"$/m)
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
      args: ['mcp', '--session', 'jobs'],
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
