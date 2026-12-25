// `up`, `down` and `doctor`: run a session as a user service and set up agents.
// Everything outside reaches through Host, so tests use a temporary home and
// fake commands, never this machine's services or agent settings.
import { spawnSync } from 'node:child_process'
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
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
import {
  browsers,
  checkNewSession,
  inspect,
  passwordManagers,
  validName,
  VIEWER_DOWN,
  viewerDown,
} from './layout.js'
import { proxies } from './proxy.js'
import { backends } from './backends/host.js'
import { DAMAGED, RECORDING, enforced, enforcing } from './policy.js'
import { latchDecides } from './latch.js'
import { syncReport } from './sync.js'
import { passkeyState } from './passkeys.js'
import { pairOrigin } from './devices.js'
import type { grantStore } from './grants.js'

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
    // input: bytes for the command's stdin.
    options?: { timeout?: number; input?: Buffer },
  ) => { status: number | null; stdout: string; stderr?: string }
  // Whether nothing listens on this loopback port. Absent: assume free.
  free?: (port: number) => boolean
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
    run: (command, args, options) => {
      const result = spawnSync(command, args, {
        encoding: 'utf8',
        stdio: [options?.input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        input: options?.input,
        timeout: options?.timeout,
        killSignal: 'SIGKILL',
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
    free: (port) =>
      spawnSync(
        process.execPath,
        [
          '-e',
          `require('net').createServer().once('error',()=>process.exit(1)).listen(${port},'127.0.0.1',function(){this.close()})`,
        ],
        { stdio: 'ignore', timeout: 5000 },
      ).status === 0,
  }
}

// Settings the service needs from the shell that ran `up`.
const passed = ['BROWSER_RELAY_FULL', 'BROWSER_RELAY_SHELL']
// For throwaway test profiles only. The service drops it even when the service
// manager's own environment holds it: the kept profile would switch password
// stores and lose its saved cookies.
const TEST_ONLY = 'BROWSER_RELAY_MOCK_KEYCHAIN'

// The first line of every file `up` writes. Other files there are left alone.
const MADE = 'Made by browser-relay up; browser-relay down removes it.'

// The key that seals generated passwords on Linux when no Secret Service runs
// (#33, src/secret.rs). The service manager hands it to the service as this
// credential, so the sealed file and its key never share a directory. An
// encrypted credential (systemd 256 and later) is used when it can be made.
export const PASSWORD_KEY = 'browser-relay-passwords'
export function passwordKey(host: Pick<Host, 'env' | 'home'>, session: string) {
  const config = host.env.XDG_CONFIG_HOME || join(host.home, '.config')
  const base = join(config, 'browser-relay', session + '-passwords')
  return { encrypted: base + '.cred', plain: base + '.key' }
}
// Made once and never replaced: a new key would lose every saved password.
// One `up` at a time makes it (a lock beside it), and it is published with a
// link, which never overwrites, only once fully written. The plain bytes reach
// systemd-creds on stdin, never a file.
function ensurePasswordKey(host: Host, session: string) {
  const key = passwordKey(host, session)
  const dir = dirname(key.plain)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const owner = statSync(host.home).uid
  const private_ = (path: string, what: string) => {
    const st = lstatSync(path)
    if (st.uid !== owner || st.mode & 0o077)
      throw Error(`${what} ${path} must belong to you alone (mode 700 or 600)`)
    return st
  }
  private_(dir, 'The directory')
  const lock = join(dir, `.${session}-passwords.lock`)
  for (let waited = 0; ; waited += 100) {
    try {
      closeSync(openSync(lock, 'wx', 0o600))
      break
    } catch (e: any) {
      if (e.code !== 'EEXIST') throw e
      // A lock left by an up that was killed: provisioning takes seconds.
      if (
        Date.now() - statSync(lock, { throwIfNoEntry: false })!.mtimeMs >
        60000
      )
        rmSync(lock, { force: true })
      else if (waited > 30000)
        throw Error(`Another browser-relay up holds ${lock}`)
      else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)
    }
  }
  const tmp = join(
    dir,
    `.${session}-passwords.${randomBytes(6).toString('hex')}.tmp`,
  )
  try {
    for (const [path, plain] of [
      [key.encrypted, false],
      [key.plain, true],
    ] as const) {
      if (!existsSync(path)) continue
      const st = private_(path, 'The password key')
      if (!st.isFile() || (plain ? st.size !== 32 : st.size === 0))
        throw Error(
          `The password key ${path} is damaged. Saved passwords need it; move it aside only if you have none.`,
        )
      return
    }
    const secret = randomBytes(32)
    const publish = (path: string) => {
      const fd = openSync(tmp, 'r')
      fsyncSync(fd)
      closeSync(fd)
      linkSync(tmp, path)
      const d = openSync(dir, 'r')
      fsyncSync(d)
      closeSync(d)
    }
    if (host.which('systemd-creds')) {
      const made = host.run(
        'systemd-creds',
        ['--user', 'encrypt', '--name=' + PASSWORD_KEY, '-', tmp],
        { timeout: 10000, input: secret },
      )
      if (made.status === 0 && statSync(tmp, { throwIfNoEntry: false })?.size)
        return publish(key.encrypted)
      rmSync(tmp, { force: true })
    }
    writeFileSync(tmp, secret, { mode: 0o600, flag: 'wx' })
    publish(key.plain)
  } finally {
    rmSync(tmp, { force: true })
    rmSync(lock, { force: true })
  }
}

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
  const words = [host.home, ...args, ...Object.values(env)]
  if (host.platform !== 'darwin') words.push(passwordKey(host, session).plain)
  for (const word of words)
    if (unsafe.test(word))
      throw Error(
        'A path or setting for the service holds a control character: ' +
          JSON.stringify(word),
      )
  if (host.platform === 'darwin') {
    const label = 'io.github.machineyearningengineer.browser-relay.' + session
    const xml = (s: string) =>
      s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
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
${strings(['/usr/bin/env', '-u', TEST_ONLY, ...args])}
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
  <key>ExitTimeOut</key>
  <integer>90</integer>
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
    const q = s
      .replaceAll('\\', '\\\\')
      .replaceAll('"', '\\"')
      .replaceAll('%', '%%')
    return '"' + (exec ? q.replaceAll('$', '$$$$') : q) + '"'
  }
  const name = 'browser-relay-' + session + '.service'
  const config = host.env.XDG_CONFIG_HOME || join(host.home, '.config')
  const key = passwordKey(host, session)
  // systemd takes everything after the first colon as the path, spaces
  // included; control characters are refused with the other paths above.
  const credential =
    (existsSync(key.encrypted)
      ? `LoadCredentialEncrypted=${PASSWORD_KEY}:${key.encrypted}`
      : `LoadCredential=${PASSWORD_KEY}:${key.plain}`
    ).replaceAll('%', '%%') + '\n'
  return {
    kind: 'systemd' as const,
    name,
    path: join(config, 'systemd', 'user', name),
    // Exit 75 (idle switch to a newer install) is a failure, so systemd restarts it.
    // KillMode=mixed signals only serve on stop: it closes the browser itself, so
    // the profile keeps its cookies; anything left after it exits is killed.
    text: `# ${MADE}
[Unit]
Description=Browser Relay session ${session}

[Service]
ExecStart=${args.map((a) => quote(a, true)).join(' ')}
${Object.entries(env)
  .map(([k, v]) => 'Environment=' + quote(k + '=' + v))
  .join('\n')}
UnsetEnvironment=${TEST_ONLY}
${credential}Restart=on-failure
RestartSec=2
KillMode=mixed

[Install]
WantedBy=default.target
`,
  }
}

// Write beside path under a name no one else uses, then rename over it. With
// `expect`, give up if path no longer holds that text (undefined: absent).
function writeAtomic(
  path: string,
  text: string,
  mode: number,
  expect?: string | null,
) {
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
    const match =
      /^(XDG_(?:CONFIG|CACHE|DATA|STATE)_HOME|XDG_RUNTIME_DIR)=(.*)$/.exec(line)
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

// What up and pair say instead of offering to pair.
export function notListening(why: string) {
  return `Phone viewer is not listening: ${why}. To start it, run browser-relay down, then up (closes open tabs)`
}

export function up(host: Host, session: string) {
  if (!validName(session)) throw Error('Invalid session name')
  checkNewSession(join(host.home, '.browser-relay', session), session)
  if (/\/versions\/[^/]+\/(bin|dist)\/|\/Cellar\//.test(host.command))
    throw Error(
      'Run up through the installed browser-relay command, so the service follows upgrades',
    )
  duplexed(host, session)
  const systemctl = systemd(host)
  if (host.platform !== 'darwin') {
    // Checked first, so a failed up leaves no key behind in a weaker form.
    const shown = host.which('systemctl') && systemctl('show-environment')
    if (!shown || shown.status !== 0)
      throw Error(
        'No systemd user session. On a server run: sudo loginctl enable-linger $USER, then log in again. Or run browser-relay serve yourself.',
      )
    for (const problem of foreignDirs(host, shown.stdout))
      host.log('Warning: ' + problem)
    service(host, session) // refuses unsafe paths before the key is made
    ensurePasswordKey(host, session)
  }
  const unit = service(host, session)
  const old = ours(unit.path)
  const changed = old !== unit.text
  const viewer = phone(host, session)
  try {
    start(host, unit, old, changed, systemctl)
  } catch (e) {
    // Leave nothing published for a service that did not start.
    unpublish(host, session)
    throw e
  }
  host.log(
    'Check that the browser answers with: browser-relay status' +
      (session === 'default' ? '' : ' --session ' + session),
  )
  if (viewer.changed && viewer.running)
    host.log(
      'The phone viewer starts after browser-relay down, then up (closes open tabs)',
    )
  else if (viewer.down) host.log(notListening(viewer.down))
  else if (viewer.origin)
    host.log(
      `Phone viewer: ${viewer.origin}. Pair a device with: browser-relay pair` +
        (session === 'default' ? '' : ' --session ' + session),
    )
  return {
    origin:
      viewer.down || (viewer.changed && viewer.running)
        ? undefined
        : viewer.origin,
    added: agents(host, session),
  }
}

function start(
  host: Host,
  unit: ReturnType<typeof service>,
  old: string | undefined,
  changed: boolean,
  systemctl: ReturnType<typeof systemd>,
) {
  if (unit.kind === 'systemd') {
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
      if (
        host.run('launchctl', ['kickstart', domain + '/' + unit.name])
          .status !== 0
      )
        throw Error('Could not start ' + unit.name)
      host.log(`Service ${unit.name} unchanged, running`)
    }
  }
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
    return (web[dns + ':443']?.Handlers ?? {}) as Record<
      string,
      { Proxy?: string }
    >
  } catch {
    return undefined
  }
}

type View = { origin?: string; port?: number; served?: boolean }

function viewFile(host: Host, session: string) {
  return join(host.home, '.browser-relay', session, 'view.json')
}

function readView(host: Host, session: string): View {
  try {
    const view = JSON.parse(read(viewFile(host, session)) ?? '')
    return view && typeof view === 'object' ? view : {}
  } catch {
    return {}
  }
}

// The loopback port: the one kept in view.json, else one from the session's
// name. Never one another session records, nor one something else listens on.
function viewPort(host: Host, session: string, kept: View, running: boolean) {
  const taken = new Set<number>()
  const base = join(host.home, '.browser-relay')
  if (existsSync(base))
    for (const d of readdirSync(base, { withFileTypes: true }))
      if (d.isDirectory() && d.name !== session) {
        const port = readView(host, d.name).port
        if (port) taken.add(port)
      }
  const valid = (p: unknown): p is number =>
    Number.isInteger(p) && (p as number) > 1023 && (p as number) < 65536
  const first = valid(kept.port)
    ? kept.port
    : 41000 +
      (createHash('sha256').update(session).digest().readUInt16BE(0) % 1000)
  for (let i = 0; i < 1000; i++) {
    const port = i === 0 ? first : 41000 + ((first - 41000 + i + 1000) % 1000)
    if (taken.has(port)) continue
    // A running service may already listen on its own port.
    if (running && port === kept.port) return port
    if (!host.free || host.free(port)) return port
  }
  throw Error('No free loopback port for the phone viewer in 41000-41999')
}

const SERVE_TIMEOUT = 20_000

// The phone viewer: serve runs it on a loopback port when view.json names an
// HTTPS origin. Tailscale Serve gives one on the tailnet; BROWSER_RELAY_PAIR_ORIGIN
// names another, such as a proxy of your own or a test origin. On every path
// that publishes nothing, view.json goes, so no old origin outlives its route.
function phone(
  host: Host,
  session: string,
): { origin?: string; changed?: boolean; running?: boolean; down?: string } {
  const dir = join(host.home, '.browser-relay', session)
  const file = viewFile(host, session)
  let before = read(file)
  const kept = readView(host, session)
  const unit = service(host, session)
  const running =
    unit.kind === 'systemd'
      ? systemd(host)('is-active', '--quiet', unit.name).status === 0
      : host.run('launchctl', ['print', 'gui/' + host.uid + '/' + unit.name])
          .status === 0
  const none = (line: string) => {
    host.log(line)
    if (before !== undefined) rmSync(file, { force: true })
    return {}
  }
  let port: number
  let origin: string
  let published = false
  let why = running ? viewerDown(dir) : undefined
  // A custom origin, given now or by an earlier up, is the user's own route.
  const custom =
    host.env.BROWSER_RELAY_PAIR_ORIGIN || (!kept.served && kept.origin)
  if (custom) {
    origin = pairOrigin(dir, custom)
    if (kept.served) {
      // Moving off Tailscale: take back what up published there.
      unpublish(host, session)
      before = read(file)
    }
    port = viewPort(host, session, kept, running)
    host.log(`Phone viewer: forward ${origin} to http://127.0.0.1:${port}`)
  } else {
    const net = tailnet(host)
    if (!net.dns)
      return none(
        net.installed
          ? 'Phone viewer: Tailscale is not connected. Run tailscale up, then up again'
          : LOOPBACK,
      )
    const handlers = served(host, net.dns)
    if (!handlers)
      return none(
        'Phone viewer: could not read tailscale serve status. Enable HTTPS certificates for the tailnet, then run up again',
      )
    // Our own route stays ours; otherwise never replace what someone else published.
    const ownPort =
      kept.port && handlers['/']?.Proxy === 'http://127.0.0.1:' + kept.port
        ? kept.port
        : undefined
    port = ownPort ?? viewPort(host, session, kept, running)
    if (ownPort && !running && host.free && !host.free(ownPort))
      why = `port ${ownPort} is in use`
    const proxy = 'http://127.0.0.1:' + port
    if (Object.values(handlers).some((h) => h.Proxy !== proxy))
      return none(
        `Phone viewer: Tailscale Serve already publishes something else at https://${net.dns}; left as is. Set BROWSER_RELAY_PAIR_ORIGIN to another HTTPS origin that forwards to ${proxy}`,
      )
    if (!handlers['/']) {
      // Tailscale reads its status and changes it in separate steps, so a
      // change made by someone else in between cannot be ruled out.
      const result = host.run(
        'tailscale',
        ['serve', '--bg', '--https=443', proxy],
        {
          timeout: SERVE_TIMEOUT,
        },
      )
      if (result.status !== 0) {
        const said = (result.stdout + '\n' + (result.stderr ?? '')).trim()
        return none(
          (result.status === null
            ? 'Phone viewer: tailscale serve did not finish.'
            : 'Phone viewer: tailscale serve failed.') +
            ' Enable HTTPS certificates in the Tailscale admin console, then run up again' +
            (said ? '. It said: ' + said : ''),
        )
      }
      published = true
      const now = served(host, net.dns)
      if (now?.['/']?.Proxy !== proxy || Object.keys(now).length !== 1) {
        host.log(
          `Phone viewer: Tailscale Serve at https://${net.dns} changed while up ran. Check it with: tailscale serve status`,
        )
        if (before !== undefined) rmSync(file, { force: true })
        return {}
      }
    }
    origin = 'https://' + net.dns
  }
  const view: View = { origin, port }
  if (published || (kept.served && kept.port === port && !custom))
    view.served = true
  const text = JSON.stringify(view) + '\n'
  const changed = text !== before
  if (changed) {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      if (!writeAtomic(file, text, 0o600, before))
        throw Error(`${file} changed while up ran; run up again`)
      // The running service read its settings when it started.
      if (running)
        writeFileSync(join(dir, VIEWER_DOWN), 'its settings changed', {
          mode: 0o600,
        })
    } catch (e) {
      // Unrecorded, the route would outlive down: take it back now.
      if (published) takeBack(host, new URL(origin).host, port)
      throw e
    }
  }
  return { origin, changed, running, down: why }
}

// Turn off what up published for this session, only if Tailscale Serve still
// holds exactly that at the address up recorded, then forget it. The record
// stays while the route does, so a later down can try again. A custom origin stays.
function unpublish(host: Host, session: string) {
  const view = readView(host, session)
  if (!view.served) return
  const forget = () => rmSync(viewFile(host, session), { force: true })
  const net = tailnet(host)
  if (!view.port || !net.dns) {
    if (net.installed && !net.dns)
      return host.log(
        'Tailscale is not connected, so the phone viewer route was left; run down again once it is',
      )
    return forget()
  }
  if (view.origin !== 'https://' + net.dns) {
    host.log(
      `This host is now ${net.dns} on the tailnet, not ${view.origin}; Tailscale Serve left as is. Check it with: tailscale serve status`,
    )
    return forget()
  }
  const result = takeBack(host, net.dns, view.port)
  if (result === 'kept') return
  forget()
}

// Turn off the route at https://DNS/ to PORT if it is all Serve holds there.
// 'kept' means the route is still there; 'gone' means it no longer is.
function takeBack(host: Host, dns: string, port: number): 'gone' | 'kept' {
  const proxy = 'http://127.0.0.1:' + port
  const handlers = served(host, dns)
  if (!handlers) {
    host.log(
      'Could not read tailscale serve status; run down again, or: tailscale serve --https=443 off',
    )
    return 'kept'
  }
  if (!Object.values(handlers).some((h) => h.Proxy === proxy)) return 'gone'
  if (handlers['/']?.Proxy !== proxy || Object.keys(handlers).length !== 1) {
    host.log('Tailscale Serve now holds more than the phone viewer; left as is')
    return 'kept'
  }
  if (
    host.run('tailscale', ['serve', '--https=443', 'off'], {
      timeout: SERVE_TIMEOUT,
    }).status !== 0
  ) {
    host.log(
      'Could not stop Tailscale Serve; run down again, or: tailscale serve --https=443 off',
    )
    return 'kept'
  }
  return 'gone'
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
  unpublish(host, session)
  host.log(
    `Stopped ${unit.name}. Session data in ~/.browser-relay/${session} and agent settings stay.`,
  )
}

// How long a grant from `up` lasts, the same as browser-relay grant's default.
export const GRANT_DAYS = 90

/**
 * Lets in the agents `up` just set up, if the person says so. `ask` puts a
 * question at a terminal; without one nothing is ever granted, only the
 * commands are printed. An agent whose grant already covers this session is
 * left alone, and one granted something narrower keeps it.
 */
export async function admit(
  log: Host['log'],
  session: string,
  added: string[],
  store: Pick<ReturnType<typeof grantStore>, 'grant' | 'list'>,
  ask?: (question: string) => Promise<string>,
) {
  if (!added.length) return
  const { grants } = store.list()
  const held = (agent: string) =>
    grants.find((g) => g.agent === agent && g.state === 'live')
  const missing = added.filter((agent) => {
    const g = held(agent)
    return !g || (g.identities && !g.identities.includes(session))
  })
  if (!missing.length) return
  const fresh = missing.filter((agent) => !held(agent))
  let yes = false
  if (ask && fresh.length) {
    log(
      `Allow ${fresh.join(', ')} to use your browsers? Each could read pages, click, type and use the sites you are signed in to, in every session on this host, including ones you add later, for ${GRANT_DAYS} days. Stop one at any time with: browser-relay revoke --agent NAME`,
    )
    yes = /^y(es)?$/i.test((await ask('Allow? [y/N] ')).trim())
  }
  for (const agent of missing) {
    if (yes && fresh.includes(agent)) {
      const g = store.grant(agent, ['act', 'observe'], { days: GRANT_DAYS })
      log(
        `Allowed ${agent} until ${new Date(g.expires_at_ms).toISOString().slice(0, 10)}`,
      )
    } else
      log(
        (fresh.includes(agent)
          ? `${agent} cannot connect yet. To allow it, run: `
          : `${agent}'s grant does not cover ${session}. To cover every session, run: `) +
          `browser-relay grant --agent ${agent}`,
      )
  }
}

// MCP settings for the agents found here. An existing entry is never replaced.
// Returns the names of the agents set up by this run.
const UNNAMED =
  '; it names no agent, so set BROWSER_RELAY_AGENT in it to a name you grant with browser-relay grant --agent NAME'
export function agents(host: Host, session: string): string[] {
  const name = session === 'default' ? 'browser' : 'browser-' + session
  const args = session === 'default' ? ['mcp'] : ['mcp', '--session=' + session]
  const entry = (agent: string) => ({
    command: host.command,
    args,
    env: { BROWSER_RELAY_AGENT: agent },
  })
  const added: string[] = []
  let found = 0
  for (const cli of ['claude', 'codex']) {
    if (!host.which(cli)) continue
    found++
    const label = cli === 'claude' ? 'Claude Code' : 'Codex'
    const agent = cli === 'claude' ? 'claude-code' : 'codex'
    const got = host.run(cli, ['mcp', 'get', name])
    const said = (got.stdout + (got.stderr ?? '')).toLowerCase()
    if (got.status === 0) {
      // Both print the names of the entry's variables, if not their values.
      const named = said.includes('browser_relay_agent')
      host.log(
        `${label}: kept its existing ${name} server` + (named ? '' : UNNAMED),
      )
      continue
    }
    // Add only when the agent says the entry is missing: `add` may replace one.
    if (got.status !== 1 || !said.includes(`no mcp server named`)) {
      host.log(
        `${label}: could not tell whether ${name} is set up; add it yourself`,
      )
      continue
    }
    const scope = cli === 'claude' ? ['--scope', 'user'] : []
    const result = host.run(cli, [
      'mcp',
      'add',
      ...scope,
      // After the name: claude's --env takes every word up to the next option.
      name,
      '--env',
      'BROWSER_RELAY_AGENT=' + agent,
      '--',
      host.command,
      ...args,
    ])
    if (result.status === 0) added.push(agent)
    host.log(
      result.status === 0
        ? `${label}: added the ${name} server`
        : `${label}: could not add the ${name} server`,
    )
  }
  const cursor = join(host.home, '.cursor')
  if (existsSync(cursor)) {
    found++
    const said = cursorEntry(join(cursor, 'mcp.json'), name, entry('cursor'))
    if (said.startsWith('added')) added.push('cursor')
    host.log('Cursor: ' + said)
  }
  if (!found)
    host.log(
      'No agent found. Add this MCP server to yours: ' +
        JSON.stringify({ mcpServers: { [name]: entry('my-agent') } }) +
        '; then let it in: browser-relay grant --agent my-agent',
    )
  return added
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
      !config ||
      typeof config !== 'object' ||
      Array.isArray(config) ||
      !servers ||
      typeof servers !== 'object' ||
      Array.isArray(servers)
    )
      return `${path} is not an MCP settings file, left as is`
    if (Object.hasOwn(servers, name)) {
      const had = JSON.stringify((servers as Record<string, unknown>)[name])
      return had === JSON.stringify(entry)
        ? `${name} server unchanged`
        : `kept its existing ${name} server` +
            (had.includes('"BROWSER_RELAY_AGENT"') ? '' : UNNAMED)
    }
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
  const recent = major > 22 || (major === 22 && minor >= 13)
  add(
    recent ? 'ok' : 'fail',
    'Node ' + process.versions.node + (recent ? '' : ': needs 22.13 or newer'),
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
  const managers: string[] = []
  for (const { name } of sessions) {
    const dir = join(base, name)
    for (const manager of passwordManagers(dir))
      managers.push(`${manager} in ${name}`)
    if (statSync(dir).mode & 0o077)
      add('fail', `${dir} is readable by others. Run: chmod 700 ${dir}`)
    for (const problem of inspect(dir))
      add('fail', `Session ${name}: ${problem}`)
    const why = live.has(name) && viewerDown(dir)
    if (why)
      add('fail', `Session ${name}: phone viewer is not listening: ${why}`)
    if (Buffer.byteLength(join(dir, 'approval.sock')) >= 103)
      add(
        'fail',
        `Session ${name}: its socket path is too long; use a shorter home or name`,
      )
  }
  add(
    'ok',
    'Password managers installed: ' + (managers.sort().join(', ') || 'none'),
  )

  for (const { ok, text } of [...proxies(base), ...backends(base)]) add(ok ? 'ok' : 'fail', text)

  const held = sessions.flatMap(({ name }) => {
    const level = enforced(join(base, name))
    return level ? [{ name, level }] : []
  })
  for (const { name } of sessions) {
    const latch = latchDecides(join(base, name))
    if (latch)
      add(latch.damaged ? 'fail' : 'ok', `Session ${name}: ${latch.text}`)
    try {
      const synced = syncReport(join(base, name))
      if (synced)
        add(
          synced.problem ? 'fail' : 'ok',
          `Session ${name}: login sync is ${synced.sync === 'locked' ? 'locked off' : synced.sync}` +
            (synced.problem ? `, and stored logins cannot be opened: ${synced.problem}` : ''),
        )
    } catch (e) {
      add('warn', `Session ${name}: login sync: ${(e as Error).message}`)
    }
    const passkeys = passkeyState(join(base, name))
    if (passkeys)
      add(passkeys.ok ? 'ok' : 'fail', `Session ${name}: ${passkeys.text}`)
  }
  for (const { name, level } of held)
    if (level === 'damaged') add('fail', `Session ${name}: ${DAMAGED}`)
    else add('ok', `Session ${name}: ${enforcing(level)}`)
  if (!held.length || held.length < sessions.length)
    add(
      'ok',
      (held.length ? 'Other sessions: ' : '') +
        RECORDING +
        '. See browser-relay policy',
    )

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
  else
    add(
      'fail',
      `Service ${unit.name} is installed but not answering. See its log`,
    )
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
      for (const problem of foreignDirs(host, shown.stdout))
        add('fail', problem)
  }

  // The phone viewer needs a private HTTPS origin.
  const kept = readView(host, 'default')
  const net = tailnet(host)
  const route =
    kept.served && net.dns ? served(host, net.dns)?.['/']?.Proxy : undefined
  if (kept.served && route !== 'http://127.0.0.1:' + kept.port)
    add(
      'fail',
      `Phone viewer: Tailscale Serve no longer publishes ${kept.origin} for this session. Run: browser-relay up`,
    )
  else if (!live.has('default') || !viewerDown(join(base, 'default')))
    add(
      kept.origin || net.dns ? 'ok' : 'warn',
      kept.origin
        ? `Phone viewer: ${kept.origin}`
        : net.dns
          ? `Phone viewer: Tailscale Serve can publish https://${net.dns}. Run: browser-relay up`
          : net.installed
            ? 'Phone viewer: Tailscale is installed but not connected. Run: tailscale up'
            : LOOPBACK,
    )
  return checks
}
