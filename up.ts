// `up`, `down` and `doctor`: run a session as a user service and set up agents.
// Everything outside reaches through Host, so tests use a temporary home and
// fake commands, never this machine's services or agent settings.
import { spawnSync } from 'node:child_process'
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { browsers, inspect, validName } from './layout.js'

export type Host = {
  home: string
  platform: NodeJS.Platform
  uid: number
  // The stable browser-relay command: a link that follows upgrades.
  command: string
  env: NodeJS.ProcessEnv
  run: (
    command: string,
    args: string[],
  ) => { status: number | null; stdout: string }
  which: (command: string) => string | undefined
  log: (line: string) => void
}

export function localHost(): Host {
  return {
    home: homedir(),
    platform: process.platform,
    uid: process.getuid?.() ?? 0,
    // Set by the installed launcher: the link on PATH, not the version behind it.
    command: process.env.BROWSER_RELAY_BIN || process.argv[1],
    env: process.env,
    run: (command, args) => {
      const result = spawnSync(command, args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      return { status: result.status, stdout: result.stdout ?? '' }
    },
    which: (command) => {
      for (const dir of (process.env.PATH || '').split(':')) {
        if (!dir) continue
        try {
          accessSync(join(dir, command), constants.X_OK)
          return join(dir, command)
        } catch {}
      }
    },
    log: (line) => console.log(line),
  }
}

// Settings the service needs from the shell that ran `up`.
const passed = [
  'BROWSER_RELAY_FULL',
  'BROWSER_RELAY_SHELL',
  'BROWSER_RELAY_MOCK_KEYCHAIN',
]

export function service(host: Host, session: string) {
  const env: Record<string, string> = {
    // The launcher finds its bundled Node; a versioned path here would go stale.
    PATH: '/usr/local/bin:/usr/bin:/bin',
  }
  for (const key of passed) if (host.env[key]) env[key] = host.env[key]!
  const args = [host.command, 'serve', '--session', session]
  if (host.platform === 'darwin') {
    const label = 'io.github.machineyearningengineer.browser-relay.' + session
    const xml = (s: string) =>
      s
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
    const strings = (list: string[]) =>
      list.map((s) => `    <string>${xml(s)}</string>`).join('\n')
    return {
      kind: 'launchd' as const,
      name: label,
      path: join(host.home, 'Library', 'LaunchAgents', label + '.plist'),
      // Exit 75 (idle switch to a newer install) is a failure, so launchd restarts it.
      text: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${label}</string>
  <key>ProgramArguments</key>
  <array>
${strings(args)}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(env)
  .map(([k, v]) => `    <key>${k}</key>\n    <string>${xml(v)}</string>`)
  .join('\n')}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardErrorPath</key>
  <string>${xml(join(host.home, 'Library', 'Logs', 'browser-relay-' + session + '.log'))}</string>
</dict>
</plist>
`,
    }
  }
  // systemd: quote every word, and double % so specifiers never expand.
  const quote = (s: string) =>
    '"' + s.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%') + '"'
  const name = 'browser-relay-' + session + '.service'
  const config = host.env.XDG_CONFIG_HOME || join(host.home, '.config')
  return {
    kind: 'systemd' as const,
    name,
    path: join(config, 'systemd', 'user', name),
    // Exit 75 (idle switch to a newer install) is a failure, so systemd restarts it.
    text: `[Unit]
Description=Browser Relay session ${session}

[Service]
ExecStart=${args.map(quote).join(' ')}
${Object.entries(env)
  .map(([k, v]) => 'Environment=' + quote(k + '=' + v))
  .join('\n')}
Restart=on-failure
RestartSec=2

[Install]
WantedBy=default.target
`,
  }
}

function writeAtomic(path: string, text: string, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path + '.tmp', text, { mode })
  renameSync(path + '.tmp', path)
}

function systemd(host: Host) {
  const env = host.env.XDG_RUNTIME_DIR
    ? []
    : existsSync('/run/user/' + host.uid)
      ? ['XDG_RUNTIME_DIR=/run/user/' + host.uid]
      : []
  return (...args: string[]) =>
    env.length
      ? host.run('env', [...env, 'systemctl', '--user', ...args])
      : host.run('systemctl', ['--user', ...args])
}

export function up(host: Host, session: string) {
  if (!validName(session)) throw Error('Invalid session name')
  if (/\/versions\/[^/]+\/(bin|dist)\//.test(host.command))
    throw Error(
      'Run up through the installed browser-relay command, so the service follows upgrades',
    )
  const unit = service(host, session)
  const old = existsSync(unit.path) ? readFileSync(unit.path, 'utf8') : undefined
  const changed = old !== unit.text
  if (unit.kind === 'systemd') {
    const systemctl = systemd(host)
    if (!host.which('systemctl') || systemctl('show-environment').status !== 0)
      throw Error(
        'No systemd user session. On a server run: sudo loginctl enable-linger $USER, then log in again. Or run browser-relay serve yourself.',
      )
    if (changed) {
      writeAtomic(unit.path, unit.text, 0o644)
      if (systemctl('daemon-reload').status !== 0)
        throw Error('systemctl --user daemon-reload failed')
    }
    const active = systemctl('is-active', '--quiet', unit.name).status === 0
    if (systemctl('enable', '--now', unit.name).status !== 0)
      throw Error('Could not start ' + unit.name)
    host.log(
      !changed
        ? `Service ${unit.name} unchanged${active ? ', running' : ', started'}`
        : active
          ? `Updated ${unit.path}. It applies when the service next restarts: browser-relay down, then up (closes open tabs)`
          : `Started ${unit.name}`,
    )
  } else {
    const domain = 'gui/' + host.uid
    const loaded =
      host.run('launchctl', ['print', domain + '/' + unit.name]).status === 0
    if (changed) writeAtomic(unit.path, unit.text, 0o644)
    if (!loaded) {
      if (host.run('launchctl', ['bootstrap', domain, unit.path]).status !== 0)
        throw Error('Could not start ' + unit.name)
      host.log('Started ' + unit.name)
    } else
      host.log(
        changed
          ? `Updated ${unit.path}. It applies after browser-relay down, then up (closes open tabs)`
          : `Service ${unit.name} unchanged, running`,
      )
  }
  agents(host, session)
}

export function down(host: Host, session: string) {
  if (!validName(session)) throw Error('Invalid session name')
  const unit = service(host, session)
  if (unit.kind === 'systemd') {
    const systemctl = systemd(host)
    if (existsSync(unit.path)) {
      systemctl('disable', '--now', unit.name)
      rmSync(unit.path)
      systemctl('daemon-reload')
    }
  } else {
    host.run('launchctl', ['bootout', 'gui/' + host.uid + '/' + unit.name])
    rmSync(unit.path, { force: true })
  }
  host.log(
    `Stopped ${unit.name}. Session data in ~/.browser-relay/${session} and agent settings stay.`,
  )
}

// MCP settings for the agents found here. An existing entry is never replaced.
export function agents(host: Host, session: string) {
  const name = session === 'default' ? 'browser' : 'browser-' + session
  const args = session === 'default' ? ['mcp'] : ['mcp', '--session', session]
  const entry = { command: host.command, args }
  let found = 0
  for (const cli of ['claude', 'codex']) {
    if (!host.which(cli)) continue
    found++
    const label = cli === 'claude' ? 'Claude Code' : 'Codex'
    if (host.run(cli, ['mcp', 'get', name]).status === 0) {
      host.log(`${label}: kept its existing ${name} server`)
      continue
    }
    const scope = cli === 'claude' ? ['--scope', 'user'] : []
    const result = host.run(cli, [
      'mcp',
      'add',
      ...scope,
      name,
      '--',
      host.command,
      ...args,
    ])
    host.log(
      result.status === 0
        ? `${label}: added the ${name} server`
        : `${label}: could not add the ${name} server`,
    )
  }
  const cursor = join(host.home, '.cursor')
  if (existsSync(cursor)) {
    found++
    const path = join(cursor, 'mcp.json')
    let config: { mcpServers?: Record<string, unknown> } = {}
    if (existsSync(path)) {
      try {
        config = JSON.parse(readFileSync(path, 'utf8'))
      } catch {
        host.log(`Cursor: ${path} is not valid JSON, left as is`)
        config = undefined!
      }
    }
    if (config) {
      const current = config.mcpServers?.[name]
      if (!current) {
        config.mcpServers = { ...config.mcpServers, [name]: entry }
        writeAtomic(
          path,
          JSON.stringify(config, null, 2) + '\n',
          existsSync(path) ? statSync(path).mode & 0o777 : 0o600,
        )
        host.log(`Cursor: added the ${name} server`)
      } else
        host.log(
          JSON.stringify(current) === JSON.stringify(entry)
            ? `Cursor: ${name} server unchanged`
            : `Cursor: kept its existing ${name} server`,
        )
    }
  }
  if (!found)
    host.log(
      'No agent found. Add this MCP server to yours: ' +
        JSON.stringify({ mcpServers: { [name]: entry } }),
    )
}

type Check = { level: 'ok' | 'warn' | 'fail'; text: string }

export function doctor(host: Host, live: Set<string>) {
  const checks: Check[] = []
  const add = (level: Check['level'], text: string) =>
    checks.push({ level, text })
  const [major, minor] = process.versions.node.split('.').map(Number)
  add(
    major > 22 || (major === 22 && minor >= 13) ? 'ok' : 'fail',
    'Node ' + process.versions.node + (major >= 22 ? '' : ': needs 22.13 or newer'),
  )
  const found = browsers(host.env)
  if (found.full || found.shell)
    add('ok', 'Browser: ' + (found.full ?? found.shell))
  else
    add(
      'fail',
      'No Chrome or Chromium found. Install Google Chrome, or set BROWSER_RELAY_FULL to a Chromium executable',
    )

  const base = join(host.home, '.browser-relay')
  const sessions = existsSync(base)
    ? readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory())
    : []
  if (existsSync(base) && statSync(base).mode & 0o077)
    add('fail', `${base} is readable by others. Run: chmod 700 ${base}`)
  for (const { name } of sessions) {
    const dir = join(base, name)
    if (statSync(dir).mode & 0o077)
      add('fail', `${dir} is readable by others. Run: chmod 700 ${dir}`)
    for (const problem of inspect(dir)) add('fail', `Session ${name}: ${problem}`)
    if (Buffer.byteLength(join(dir, 'approval.sock')) >= 103)
      add('fail', `Session ${name}: its socket path is too long; use a shorter home or name`)
  }

  const unit = service(host, 'default')
  if (!existsSync(unit.path))
    add('warn', 'No service for the default session. Run: browser-relay up')
  else if (live.has('default')) add('ok', `Service ${unit.name} is running`)
  else add('fail', `Service ${unit.name} is installed but not answering. See its log`)
  if (unit.kind === 'systemd') {
    const linger = host.run('loginctl', [
      'show-user',
      String(host.uid),
      '--property=Linger',
    ])
    if (linger.status === 0 && linger.stdout.trim() === 'Linger=no')
      add(
        'warn',
        'The service stops when you log out. To keep it: sudo loginctl enable-linger $USER',
      )
  }

  // The phone viewer needs a private HTTPS origin.
  const tailscale = host.which('tailscale')
  const state = tailscale ? host.run('tailscale', ['status', '--json']) : undefined
  let dns: string | undefined
  try {
    const status = JSON.parse(state?.stdout || '{}')
    if (status.BackendState === 'Running')
      dns = String(status.Self?.DNSName || '').replace(/\.$/, '') || undefined
  } catch {}
  add(
    dns ? 'ok' : 'warn',
    dns
      ? `Phone viewer: Tailscale Serve can publish https://${dns}`
      : tailscale
        ? 'Phone viewer: Tailscale is installed but not connected. Run: tailscale up'
        : 'Phone viewer: loopback only. For a phone, install Tailscale and enable HTTPS certificates in its admin console',
  )
  return checks
}
