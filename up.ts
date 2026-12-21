// `up`, `down` and `doctor`: run a session as a user service and set up agents.
// Everything outside reaches through Host, so tests use a temporary home and
// fake commands, never this machine's services or agent settings.
import { spawnSync } from 'node:child_process'
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { browsers, inspect, validName } from './layout.js'
import { pairOrigin } from './devices.js'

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
  ) => { status: number | null; stdout: string; stderr?: string }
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
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      return {
        status: result.status,
        stdout: result.stdout ?? '',
        stderr: result.stderr ?? '',
      }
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

// The first line of every file `up` writes. Other files there are left alone.
const MADE = 'Made by browser-relay up; browser-relay down removes it.'

// Unit files are line-based and plists are XML: neither can carry these.
const unsafe =
  /[\u0000-\u001f\u007f\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/

export function service(host: Host, session: string) {
  const env: Record<string, string> = {
    // The launcher finds its bundled Node; a versioned path here would go stale.
    PATH: '/usr/local/bin:/usr/bin:/bin',
  }
  for (const key of passed) if (host.env[key]) env[key] = host.env[key]!
  // One word, so a name starting with - is never read as an option.
  const args = [host.command, 'serve', '--session=' + session]
  for (const word of [host.home, ...args, ...Object.values(env)])
    if (unsafe.test(word))
      throw Error(
        'A path or setting for the service holds a control character: ' +
          JSON.stringify(word),
      )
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
<!-- ${MADE} -->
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
  // systemd: quote every word, and double % so specifiers never expand, and $
  // in ExecStart so variables never expand.
  const quote = (s: string, exec = false) => {
    const q = s.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%')
    return '"' + (exec ? q.replaceAll('$', '$$$$') : q) + '"'
  }
  const name = 'browser-relay-' + session + '.service'
  const config = host.env.XDG_CONFIG_HOME || join(host.home, '.config')
  return {
    kind: 'systemd' as const,
    name,
    path: join(config, 'systemd', 'user', name),
    // Exit 75 (idle switch to a newer install) is a failure, so systemd restarts it.
    text: `# ${MADE}
[Unit]
Description=Browser Relay session ${session}

[Service]
ExecStart=${args.map((a) => quote(a, true)).join(' ')}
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

// Write beside path under a name no one else uses, then rename over it. With
// `expect`, give up if path no longer holds that text (undefined: absent).
function writeAtomic(path: string, text: string, mode: number, expect?: string | null) {
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(temp, text, { mode, flag: 'wx' })
  try {
    if (expect !== null && read(path) !== expect) return false
    renameSync(temp, path)
    return true
  } finally {
    rmSync(temp, { force: true })
  }
}

// A regular file's text, undefined when absent; anything else is refused.
function read(path: string) {
  let stat
  try {
    stat = lstatSync(path)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw e
  }
  if (!stat.isFile()) throw Error(`${path} is not a regular file; left as is`)
  return readFileSync(path, 'utf8')
}

// The unit file's text if up made it, undefined if absent. Refuses a file up did not make.
function ours(path: string) {
  const text = read(path)
  if (text !== undefined && !text.includes(MADE))
    throw Error(
      `${path} was not made by browser-relay up, so it is left as is. Move it away to let up manage this session.`,
    )
  return text
}

function duplexed(host: Host, session: string) {
  if (existsSync(join(host.home, '.browser-relay', session, 'duplex')))
    throw Error(
      `Session ${session} is the duplex of a browser on another host. A local service would replace it. Choose another session name.`,
    )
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

// The user manager hands its environment to the service. A directory meant for
// another user, left in /etc/environment for example, stops Chrome starting.
function foreignDirs(host: Host, shown: string) {
  const problems: string[] = []
  const own: Record<string, string> = {
    XDG_CONFIG_HOME: join(host.home, '.config'),
    XDG_CACHE_HOME: join(host.home, '.cache'),
    XDG_DATA_HOME: join(host.home, '.local', 'share'),
    XDG_STATE_HOME: join(host.home, '.local', 'state'),
    XDG_RUNTIME_DIR: '/run/user/' + host.uid,
  }
  for (const line of shown.split('\n')) {
    const match = /^(XDG_(?:CONFIG|CACHE|DATA|STATE)_HOME|XDG_RUNTIME_DIR)=(.*)$/.exec(line)
    if (!match) continue
    const [, key, path] = match
    let usable = false
    try {
      usable = statSync(path).uid === host.uid
      accessSync(path, constants.W_OK)
    } catch (e) {
      // A directory not made yet is fine inside the home.
      usable =
        (e as NodeJS.ErrnoException).code === 'ENOENT' &&
        path.startsWith(host.home + '/')
    }
    if (!usable)
      problems.push(
        // unset-environment cannot drop a value read from /etc/environment.
        `The service manager sets ${key}=${path}, which is not yours to write. Remove it from /etc/environment, then run: systemctl --user set-environment ${key}=${own[key]}`,
      )
  }
  return problems
}

export function up(host: Host, session: string) {
  if (!validName(session)) throw Error('Invalid session name')
  if (/\/versions\/[^/]+\/(bin|dist)\/|\/Cellar\//.test(host.command))
    throw Error(
      'Run up through the installed browser-relay command, so the service follows upgrades',
    )
  duplexed(host, session)
  const unit = service(host, session)
  const old = ours(unit.path)
  const changed = old !== unit.text
  const viewer = phone(host, session)
  if (unit.kind === 'systemd') {
    const systemctl = systemd(host)
    const shown = host.which('systemctl') && systemctl('show-environment')
    if (!shown || shown.status !== 0)
      throw Error(
        'No systemd user session. On a server run: sudo loginctl enable-linger $USER, then log in again. Or run browser-relay serve yourself.',
      )
    for (const problem of foreignDirs(host, shown.stdout)) host.log('Warning: ' + problem)
    if (changed) {
      if (!writeAtomic(unit.path, unit.text, 0o644, old))
        throw Error(`${unit.path} changed while up ran; run up again`)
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
    if (changed && !writeAtomic(unit.path, unit.text, 0o644, old))
      throw Error(`${unit.path} changed while up ran; run up again`)
    if (!loaded) {
      if (host.run('launchctl', ['bootstrap', domain, unit.path]).status !== 0)
        throw Error('Could not start ' + unit.name)
      host.log('Started ' + unit.name)
    } else if (changed)
      host.log(
        `Updated ${unit.path}. It applies after browser-relay down, then up (closes open tabs)`,
      )
    else {
      // Loaded is not running: kickstart without -k starts it only if stopped.
      if (host.run('launchctl', ['kickstart', domain + '/' + unit.name]).status !== 0)
        throw Error('Could not start ' + unit.name)
      host.log(`Service ${unit.name} unchanged, running`)
    }
  }
  if (viewer.changed && viewer.running)
    host.log(
      'The phone viewer starts after browser-relay down, then up (closes open tabs)',
    )
  if (viewer.origin)
    host.log(
      `Phone viewer: ${viewer.origin}. Pair a device with: browser-relay pair` +
        (session === 'default' ? '' : ' --session ' + session),
    )
  agents(host, session)
}

// The tailnet name, when Tailscale is installed and connected.
function tailnet(host: Host) {
  if (!host.which('tailscale')) return { installed: false }
  try {
    const status = JSON.parse(
      host.run('tailscale', ['status', '--json']).stdout || '{}',
    )
    const dns = String(status.Self?.DNSName || '').replace(/\.$/, '')
    if (status.BackendState === 'Running' && dns)
      return { installed: true, dns }
  } catch {}
  return { installed: true }
}

const LOOPBACK =
  'Phone viewer: loopback only. For a phone, install Tailscale, enable HTTPS certificates in its admin console, then run up again'

// What Tailscale Serve publishes at https://DNS/, by path.
function served(host: Host, dns: string) {
  const status = host.run('tailscale', ['serve', 'status', '--json'])
  if (status.status !== 0) return undefined
  try {
    const web = JSON.parse(status.stdout || '{}').Web ?? {}
    return (web[dns + ':443']?.Handlers ?? {}) as Record<string, { Proxy?: string }>
  } catch {
    return undefined
  }
}

// The phone viewer: serve runs it on a loopback port when view.json names an
// HTTPS origin. Tailscale Serve gives one on the tailnet; BROWSER_RELAY_PAIR_ORIGIN
// names another, such as a proxy of your own or a test origin.
function phone(host: Host, session: string) {
  const dir = join(host.home, '.browser-relay', session)
  const file = join(dir, 'view.json')
  const before = read(file)
  let port =
    41000 + (createHash('sha256').update(session).digest().readUInt16BE(0) % 1000)
  try {
    const kept = JSON.parse(before ?? '').port
    if (Number.isInteger(kept) && kept > 1023 && kept < 65536) port = kept
  } catch {}
  const proxy = 'http://127.0.0.1:' + port
  let origin: string
  if (host.env.BROWSER_RELAY_PAIR_ORIGIN)
    origin = pairOrigin(dir, host.env.BROWSER_RELAY_PAIR_ORIGIN)
  else {
    const net = tailnet(host)
    if (!net.dns) {
      host.log(
        net.installed
          ? 'Phone viewer: Tailscale is not connected. Run tailscale up, then up again'
          : LOOPBACK,
      )
      return {}
    }
    const handlers = served(host, net.dns)
    if (!handlers) {
      host.log(
        'Phone viewer: could not read tailscale serve status. Enable HTTPS certificates for the tailnet, then run up again',
      )
      return {}
    }
    // Never replace what someone else published there.
    if (Object.values(handlers).some((h) => h.Proxy !== proxy)) {
      host.log(
        `Phone viewer: Tailscale Serve already publishes something else at https://${net.dns}; left as is. Set BROWSER_RELAY_PAIR_ORIGIN to another HTTPS origin that forwards to ${proxy}`,
      )
      return {}
    }
    if (
      !handlers['/'] &&
      host.run('tailscale', ['serve', '--bg', '--https=443', proxy]).status !== 0
    ) {
      host.log(
        'Phone viewer: tailscale serve failed. Enable HTTPS certificates in the Tailscale admin console, then run up again',
      )
      return {}
    }
    origin = 'https://' + net.dns
  }
  const text = JSON.stringify({ origin, port }) + '\n'
  const changed = text !== before
  if (changed) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (!writeAtomic(file, text, 0o600, before))
      throw Error(`${file} changed while up ran; run up again`)
  }
  const unit = service(host, session)
  const running =
    unit.kind === 'systemd'
      ? systemd(host)('is-active', '--quiet', unit.name).status === 0
      : host.run('launchctl', ['print', 'gui/' + host.uid + '/' + unit.name])
          .status === 0
  return { origin, changed, running }
}

export function down(host: Host, session: string) {
  if (!validName(session)) throw Error('Invalid session name')
  const unit = service(host, session)
  const text = ours(unit.path)
  if (unit.kind === 'systemd') {
    const systemctl = systemd(host)
    if (text !== undefined) {
      if (systemctl('disable', '--now', unit.name).status !== 0)
        throw Error(`Could not stop ${unit.name}; kept ${unit.path}`)
      rmSync(unit.path)
      if (systemctl('daemon-reload').status !== 0)
        host.log('systemctl --user daemon-reload failed; run it yourself')
    }
  } else {
    const target = 'gui/' + host.uid + '/' + unit.name
    if (
      host.run('launchctl', ['print', target]).status === 0 &&
      host.run('launchctl', ['bootout', target]).status !== 0
    )
      throw Error(`Could not stop ${unit.name}; kept ${unit.path}`)
    if (text !== undefined) rmSync(unit.path)
  }
  const net = tailnet(host)
  let port
  try {
    port = JSON.parse(read(join(host.home, '.browser-relay', session, 'view.json')) ?? '').port
  } catch {}
  if (net.dns && port) {
    const handlers = served(host, net.dns)
    if (
      handlers?.['/']?.Proxy === 'http://127.0.0.1:' + port &&
      Object.keys(handlers).length === 1 &&
      host.run('tailscale', ['serve', '--https=443', 'off']).status !== 0
    )
      host.log('Could not stop Tailscale Serve; run: tailscale serve --https=443 off')
  }
  host.log(
    `Stopped ${unit.name}. Session data in ~/.browser-relay/${session} and agent settings stay.`,
  )
}

// MCP settings for the agents found here. An existing entry is never replaced.
export function agents(host: Host, session: string) {
  const name = session === 'default' ? 'browser' : 'browser-' + session
  const args = session === 'default' ? ['mcp'] : ['mcp', '--session=' + session]
  const entry = { command: host.command, args }
  let found = 0
  for (const cli of ['claude', 'codex']) {
    if (!host.which(cli)) continue
    found++
    const label = cli === 'claude' ? 'Claude Code' : 'Codex'
    const got = host.run(cli, ['mcp', 'get', name])
    if (got.status === 0) {
      host.log(`${label}: kept its existing ${name} server`)
      continue
    }
    // Add only when the agent says the entry is missing: `add` may replace one.
    const said = (got.stdout + (got.stderr ?? '')).toLowerCase()
    if (got.status !== 1 || !said.includes(`no mcp server named`)) {
      host.log(`${label}: could not tell whether ${name} is set up; add it yourself`)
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
    host.log('Cursor: ' + cursorEntry(join(cursor, 'mcp.json'), name, entry))
  }
  if (!found)
    host.log(
      'No agent found. Add this MCP server to yours: ' +
        JSON.stringify({ mcpServers: { [name]: entry } }),
    )
}

// Add one server to Cursor's mcp.json, one writer at a time, and never over an
// edit made meanwhile or through a link.
function cursorEntry(path: string, name: string, entry: object) {
  const lock = path + '.browser-relay.lock'
  try {
    mkdirSync(lock)
  } catch {
    return `another browser-relay is changing ${path}; left as is`
  }
  try {
    let text
    try {
      text = read(path)
    } catch (e) {
      return (e as Error).message
    }
    let config: Record<string, unknown> = {}
    try {
      if (text !== undefined) config = JSON.parse(text)
    } catch {
      return `${path} is not valid JSON, left as is`
    }
    const servers = config?.mcpServers ?? {}
    if (
      !config || typeof config !== 'object' || Array.isArray(config) ||
      !servers || typeof servers !== 'object' || Array.isArray(servers)
    )
      return `${path} is not an MCP settings file, left as is`
    if (Object.hasOwn(servers, name))
      return JSON.stringify((servers as Record<string, unknown>)[name]) ===
        JSON.stringify(entry)
        ? `${name} server unchanged`
        : `kept its existing ${name} server`
    config.mcpServers = { ...servers, [name]: entry }
    const mode = text === undefined ? 0o600 : statSync(path).mode & 0o777
    return writeAtomic(path, JSON.stringify(config, null, 2) + '\n', mode, text)
      ? `added the ${name} server`
      : `${path} changed meanwhile, left as is; run up again`
  } finally {
    rmdirSync(lock)
  }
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
  // Overrides are shown only once they name an executable file.
  const runnable = (path?: string) => {
    try {
      accessSync(path!, constants.X_OK)
      return statSync(path!).isFile() && !unsafe.test(path!)
    } catch {
      return false
    }
  }
  for (const key of ['BROWSER_RELAY_FULL', 'BROWSER_RELAY_SHELL'])
    if (host.env[key] && !runnable(host.env[key]))
      add('fail', `${key} is set but does not name an executable file`)
  const found = browsers(host.env)
  const browser = [found.full, found.shell].find(runnable)
  if (browser) add('ok', 'Browser: ' + browser)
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

  let unit
  try {
    unit = service(host, 'default')
  } catch (e) {
    add('fail', (e as Error).message)
    return checks
  }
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
    const shown = systemd(host)('show-environment')
    if (shown.status === 0)
      for (const problem of foreignDirs(host, shown.stdout)) add('fail', problem)
  }

  // The phone viewer needs a private HTTPS origin.
  let view
  try {
    view = JSON.parse(read(join(base, 'default', 'view.json')) ?? '').origin
  } catch {}
  const net = tailnet(host)
  add(
    view || net.dns ? 'ok' : 'warn',
    view
      ? `Phone viewer: ${view}`
      : net.dns
        ? `Phone viewer: Tailscale Serve can publish https://${net.dns}. Run: browser-relay up`
        : net.installed
          ? 'Phone viewer: Tailscale is installed but not connected. Run: tailscale up'
          : LOOPBACK,
  )
  return checks
}
