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
import { basename, dirname, join, resolve } from 'node:path'
import {
  browsers,
  checkNewSession,
  inspect,
  passwordManagers,
  validName,
  ADDRESS_WAITS,
  VIEWER_DOWN,
  viewerDown,
} from './layout.js'
import { proxies } from './proxy.js'
import { backends } from './backends/host.js'
import {
  DAMAGED,
  RECORDING,
  checkEnforceable,
  enforceDefault,
  enforced,
  enforcesOnlyFromStart,
  enforcing,
  type Person,
} from './policy.js'
import {
  checkLatch,
  latchDecides,
  latchSet,
  latchSocket,
  letLatch,
} from './latch.js'
import { syncReport } from './sync.js'
import { passkeyState } from './passkeys.js'
import {
  CLI_INVITE,
  deviceStore,
  newPort,
  notListening,
  OLD_SERVICE,
  pairOrigin,
} from './devices.js'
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
  // Whether the session's viewer listens as `view` says, or soon does.
  listens: (dir: string, view: View) => boolean
  which: (command: string) => string | undefined
  log: (line: string) => void
}

// Where else Tailscale's command may be: the service's PATH is shorter than a
// person's. Last, the Mac app's own, where latch looks too
// (crates/latch/src/tailscale.rs).
const TAILSCALE = [
  '/opt/homebrew/bin/tailscale',
  '/run/current-system/sw/bin/tailscale',
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
]

export function localHost(
  platform = process.platform,
  places = TAILSCALE,
): Host {
  const which = (command: string) => {
    const dirs = (process.env.PATH || '').split(':').filter(Boolean)
    const paths = dirs.map((dir) => join(dir, command))
    if (command === 'tailscale') paths.push(...places)
    return paths.find((path) => {
      try {
        accessSync(path, constants.X_OK)
        // A folder passes that too.
        return statSync(path).isFile()
      } catch {}
    })
  }
  return {
    home: homedir(),
    platform,
    uid: process.getuid?.() ?? 0,
    // Set by the installed launcher: the link on PATH, not the version behind it.
    command: process.env.BROWSER_RELAY_BIN || process.argv[1],
    env: process.env,
    run: (command, args, options) => {
      if (command === 'tailscale') command = which(command) ?? command
      // The Mac app opens its window instead, unless it is told this or finds the
      // settings of a terminal, which the service has not.
      const cli = platform === 'darwin' && /^tailscale$/i.test(basename(command))
      const result = spawnSync(command, args, {
        env: cli ? { ...process.env, TAILSCALE_BE_CLI: '1' } : process.env,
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
    which,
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
    // Long enough for a service that has just started.
    listens: (dir, view) =>
      spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import { viewerListens } from ${JSON.stringify(new URL('./layout.js', import.meta.url).href)}
process.exit((await viewerListens(${JSON.stringify(dir)}, ${JSON.stringify(view)}, 20000)) ? 0 : 1)`,
        ],
        { stdio: 'ignore', timeout: 30000 },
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
TimeoutStopSec=90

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

// What a message tells the person to run again. After `up --latch` it is never
// plain `up`, which sets up agents and asks to grant them.
const UP = 'up'
const SAME = 'this same command'

/** Everything `up` refuses before it publishes or starts anything. */
function prepare(host: Host, session: string, again: string) {
  if (!validName(session)) throw Error('Invalid session name')
  checkNewSession(join(host.home, '.browser-relay', session), session)
  if (/\/versions\/[^/]+\/(bin|dist)\/|\/Cellar\//.test(host.command))
    throw Error(
      `Run ${again} through the installed browser-relay command, so the service follows upgrades`,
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
    const { path } = service(host, session) // refuses unsafe paths before the key is made
    if (again !== UP) ours(path)
    ensurePasswordKey(host, session)
  }
  const unit = service(host, session)
  return { systemctl, unit, old: ours(unit.path) }
}

/** `old` is whether the running service is from before an upgrade. */
export function up(host: Host, session: string, old = false) {
  const { origin, listens } = bringUp(
    host,
    session,
    prepare(host, session, UP),
    UP,
    old,
  )
  return {
    origin: listens ? origin : undefined,
    added: agents(host, session),
  }
}

function bringUp(
  host: Host,
  session: string,
  { systemctl, unit, old }: ReturnType<typeof prepare>,
  again: string,
  oldService: boolean,
) {
  const changed = old !== unit.text
  const viewer = phone(host, session, again)
  let waits
  try {
    waits = start(host, unit, old, changed, systemctl, again)
  } catch (e) {
    // Leave nothing published for a service that did not start.
    unpublish(host, session)
    throw e
  }
  host.log(
    'Check that the browser answers with: browser-relay status' +
      (session === 'default' ? '' : ' --session ' + session),
  )
  const stale = !!(viewer.changed && viewer.running)
  const dir = join(host.home, '.browser-relay', session)
  let down = viewer.down
  const view = readView(host, session)
  let listens = !!viewer.origin && !stale && !down && !view.moved
  if (listens && !host.listens(dir, view)) {
    listens = false
    down = viewerDown(dir) ?? (oldService ? OLD_SERVICE : undefined)
  }
  if (stale && again === UP)
    host.log(
      'The phone viewer starts after browser-relay down, then up (closes open tabs)',
    )
  else if (view.moved && !stale && !down)
    host.log(newPort(view.origin!, view.port!, again))
  else if (down || (viewer.origin && !stale && !listens))
    host.log(
      again === UP
        ? notListening(down)
        : down
          ? `Phone viewer is not listening: ${down}`
          : `Phone viewer is not listening yet. Run ${again} again in a moment`,
    )
  else if (listens)
    host.log(
      `Phone viewer: ${viewer.origin}. Pair a device with: browser-relay pair` +
        (session === 'default' ? '' : ' --session ' + session),
    )
  return {
    origin: viewer.origin,
    // Whether the viewer answers there now, so a device can pair.
    listens,
    // Whether the service's new definition or the phone viewer waits for a restart.
    stale: stale || !!down || waits,
  }
}

// What `up --latch` finds. Everything it can refuse is refused here, before a
// setting is written: a running session takes one at once.
async function standing(
  host: Host,
  session: string,
  key: string,
  status: Person['status'],
) {
  const base = join(host.home, '.browser-relay')
  const dir = join(base, session)
  const flag = session === 'default' ? '' : ' --session ' + session
  checkNewSession(dir, session)
  duplexed(host, session)
  const host_key = checkLatch(dir, key)
  const set = latchSet(dir)
  if (set && set.key !== key)
    throw Error(
      `Another latch key is set for ${session}. Run browser-relay latch off${flag} first`,
    )
  const level = enforced(dir)
  if (level === 'damaged') throw Error(`Session ${session}: ${DAMAGED}`)
  const before = await status()
  if (!level) checkEnforceable(session, before)
  if (host.env.BROWSER_RELAY_PAIR_ORIGIN)
    pairOrigin(dir, host.env.BROWSER_RELAY_PAIR_ORIGIN)
  const socket = resolve(latchSocket(host.env))
  // What is not on yet, and how to undo each part.
  const does: string[] = []
  const undo: string[] = []
  // The socket of another latch home, with the same key.
  const moved = set && set.socket !== socket
  if (!set) {
    does.push(
      'put latch in charge of what agents can do in this browser. Only agents you allowed in latch get in',
    )
    undo.push(`browser-relay latch off${flag}`)
  } else if (moved) {
    does.push(`have latch decide at ${socket}, not ${set.socket}`)
    undo.push(
      `browser-relay latch on --key ${key} --socket '${set.socket}'${flag}`,
    )
  }
  if (!level) {
    does.push(
      'turn on the action policy, so a risky step in this browser waits for your yes',
    )
    undo.push(`browser-relay policy off${flag}`)
  }
  const serves = existsSync(service(host, session).path) && active(host, session)
  if (!serves) does.push('start the browser as a service')
  const on = !!level && !!set && !moved && serves
  if (publishes(host, session)) {
    does.push('open its viewer to your own devices through Tailscale')
    // down takes the viewer back too.
    if (serves) undo.push('tailscale serve --https=443 off')
  }
  if (!serves) undo.push(`browser-relay down${flag}`)
  return { dir, flag, host_key, level, before, socket, on, does, undo }
}

/** `up --latch KEY --check`: what is on already, and what a run would do. It changes nothing, so anyone may ask. */
export async function checkUpLatch(
  host: Host,
  session: string,
  key: string,
  status: Person['status'],
) {
  const now = await standing(host, session, key, status)
  return {
    host_key: now.host_key,
    origin: readView(host, session).origin ?? null,
    on: now.on,
    does: now.does,
    undo: now.undo,
  }
}

/**
 * `up --latch KEY`, which `latch up --setup` runs: before the service starts,
 * latch decides for the session and the action policy is on. Running the
 * command is the person's yes, so nothing asks, and they are told first what it
 * turns on; `person` is whether one is at a terminal. The agents reach the
 * browser through latch, so none is set up or granted anything here. Returns
 * what latch reads from stdout.
 */
export async function upLatch(
  host: Host,
  session: string,
  key: string,
  person: boolean,
  status: Person['status'],
) {
  if (!person)
    throw Error(
      'Only a person can have latch decide. Run this in a terminal on the browser host',
    )
  const { dir, flag, level, before, socket, does, undo, ...found } =
    await standing(host, session, key, status)
  const ready = prepare(host, session, SAME)
  if (does.length)
    host.log(
      [
        '',
        `Browser Relay, session ${session}. This is about to:`,
        ...does.map((line) => '  ' + line),
        'To undo it, run:',
        ...undo.map((line) => '  ' + line),
        '',
      ].join('\n'),
    )
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (level) host.log(`The action policy is already on (${level}) for ${session}.`)
  else enforceDefault(dir, session, host.log)
  const host_key = letLatch(dir, session, { key, socket }, host.log)
  // A running session keeps the setting and host key it started with, and says
  // so in `blocked` (CHANGED in src/latch.rs).
  const now = await status()
  const blocked = /restart the session/.test(now?.blocked ?? '')
  const old =
    !!now &&
    (!found.host_key ||
      now.provider !== 'latch' ||
      blocked ||
      now.policy !== 'enforced' ||
      (!!before && enforcesOnlyFromStart(before)))
  const waits = () =>
    host.log(
      `${session} is still running as it was${blocked ? ' and allows agents nothing until you restart it' : ''}. When its open tabs may close, run browser-relay down${flag}, then ${SAME} again`,
    )
  let origin, listens, stale
  try {
    ;({ origin, listens, stale } = bringUp(
      host,
      session,
      ready,
      SAME,
      !!now?.new_build,
    ))
  } catch (e) {
    if (old) waits()
    host.log(
      `These settings are saved, but the service was not set up. Run ${SAME} again once that is fixed${undo.length ? ', or undo them: ' + undo.join(', then ') : ''}`,
    )
    throw e
  }
  const restart = old || stale
  if (restart) waits()
  const devices = deviceStore(dir)
  const pair =
    listens && !devices.list().length
      ? origin + '/#' + devices.invite(CLI_INVITE)
      : null
  return { host_key, origin: origin ?? null, pair, restart }
}

// Returns whether a running service has yet to take its new definition.
function start(
  host: Host,
  unit: ReturnType<typeof service>,
  old: string | undefined,
  changed: boolean,
  systemctl: ReturnType<typeof systemd>,
  again: string,
) {
  // `up --latch` says once, at its end, how to restart.
  const later = (how: string) =>
    `Updated ${unit.path}.` +
    (again === UP ? ` ${how} browser-relay down, then up (closes open tabs)` : '')
  if (unit.kind === 'systemd') {
    if (changed) {
      if (!writeAtomic(unit.path, unit.text, 0o644, old))
        throw Error(`${unit.path} changed while up ran; run ${again} again`)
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
          ? later('It applies when the service next restarts:')
          : `Started ${unit.name}`,
    )
    return changed && active
  } else {
    const domain = 'gui/' + host.uid
    const loaded =
      host.run('launchctl', ['print', domain + '/' + unit.name]).status === 0
    if (changed && !writeAtomic(unit.path, unit.text, 0o644, old))
      throw Error(`${unit.path} changed while up ran; run ${again} again`)
    if (!loaded) {
      if (host.run('launchctl', ['bootstrap', domain, unit.path]).status !== 0)
        throw Error('Could not start ' + unit.name)
      host.log('Started ' + unit.name)
    } else if (changed)
      host.log(later('It applies after'))
    else {
      // Loaded is not running: kickstart without -k starts it only if stopped.
      if (
        host.run('launchctl', ['kickstart', domain + '/' + unit.name])
          .status !== 0
      )
        throw Error('Could not start ' + unit.name)
      host.log(`Service ${unit.name} unchanged, running`)
    }
    return changed && loaded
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

const loopback = (again: string) =>
  `Phone viewer: loopback only. For a phone, install Tailscale, enable HTTPS certificates in its admin console, then run ${again} again`

// What Tailscale Serve publishes at https://DNS/, by path.
function served(host: Host, dns: string) {
  const status = host.run('tailscale', ['serve', 'status', '--json'])
  if (status.status !== 0) return undefined
  try {
    const config = JSON.parse(status.stdout || '{}')
    const handlers: Record<string, { Proxy?: string }> = {
      ...config.Web?.[dns + ':443']?.Handlers,
    }
    // With no web address there, a plain TCP forward or a serve that lasts as
    // long as its command can still hold the port.
    const foreground = Object.values(config.Foreground ?? {}) as any[]
    if (
      !Object.keys(handlers).length &&
      (config.TCP?.[443]?.TCPForward ||
        foreground.some((c) => c?.TCP?.[443] || c?.Web?.[dns + ':443']))
    )
      handlers['port 443'] = {}
    return handlers
  } catch {
    return undefined
  }
}

type View = {
  origin?: string
  port?: number
  served?: boolean
  // The person's own address has yet to forward to this port.
  moved?: boolean
  // The tailscale command up found, for the service, whose PATH is shorter.
  tailscale?: string
}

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

// Whether the session's service runs. launchd says only that it is loaded.
function active(host: Host, session: string) {
  const unit = service(host, session)
  return unit.kind === 'systemd'
    ? systemd(host)('is-active', '--quiet', unit.name).status === 0
    : host.run('launchctl', ['print', 'gui/' + host.uid + '/' + unit.name])
        .status === 0
}

const waitsFile = (host: Host, session: string) =>
  join(host.home, '.browser-relay', session, ADDRESS_WAITS)

// Another session whose viewer gets this address back once it listens.
function waiting(host: Host, session: string, dns: string) {
  const base = join(host.home, '.browser-relay')
  if (!existsSync(base)) return
  return readdirSync(base).find((name) => {
    if (name === session || !existsSync(waitsFile(host, name))) return false
    const view = readView(host, name)
    return view.served && view.origin === 'https://' + dns
  })
}

// Whether `phone` would have Tailscale Serve publish the viewer. Not again once
// up has left that to the service.
function publishes(host: Host, session: string) {
  const kept = readView(host, session)
  if (
    host.env.BROWSER_RELAY_PAIR_ORIGIN ||
    (!kept.served && kept.origin) ||
    existsSync(waitsFile(host, session))
  )
    return false
  const { dns } = tailnet(host)
  const handlers = dns && !waiting(host, session, dns) && served(host, dns)
  return !!handlers && !Object.keys(handlers).length
}

// The phone viewer: serve runs it on a loopback port when view.json names an
// HTTPS origin. Tailscale Serve gives one on the tailnet; BROWSER_RELAY_PAIR_ORIGIN
// names another, such as a proxy of your own or a test origin. On every path
// that publishes nothing, view.json goes, so no old origin outlives its route.
function phone(
  host: Host,
  session: string,
  again: string,
): { origin?: string; changed?: boolean; running?: boolean; down?: string } {
  const dir = join(host.home, '.browser-relay', session)
  const file = viewFile(host, session)
  let before = read(file)
  const kept = readView(host, session)
  const running = active(host, session)
  const none = (line: string) => {
    host.log(line)
    if (before !== undefined) rmSync(file, { force: true })
    rmSync(waitsFile(host, session), { force: true })
    return {}
  }
  let port: number
  let origin: string
  let published = false
  let later = false
  let why = running ? viewerDown(dir) : undefined
  // Left behind by a service that is no longer running, it says nothing.
  if (!running) rmSync(join(dir, VIEWER_DOWN), { force: true })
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
          ? `Phone viewer: Tailscale is not connected. Run tailscale up, then ${again} again`
          : loopback(again),
      )
    const handlers = served(host, net.dns)
    if (!handlers)
      return none(
        `Phone viewer: could not read tailscale serve status. Enable HTTPS certificates for the tailnet, then run ${again} again`,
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
    const other = !handlers['/'] && waiting(host, session, net.dns)
    if (other)
      return none(
        `Phone viewer: session ${other} uses https://${net.dns} whenever its viewer runs. To free it, run browser-relay down --session ${other}. Or set BROWSER_RELAY_PAIR_ORIGIN to another HTTPS origin that forwards to ${proxy}`,
      )
    // The address goes up only to a viewer that listens. A service that has
    // yet to start puts it up itself.
    if (
      !handlers['/'] &&
      !(
        running &&
        kept.port === port &&
        host.listens(dir, { origin: 'https://' + net.dns, port })
      )
    )
      later = true
    else if (!handlers['/']) {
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
            ` Enable HTTPS certificates in the Tailscale admin console, then run ${again} again` +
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
  if (published || later || (kept.served && kept.port === port && !custom))
    view.served = true
  const command = view.served && host.which('tailscale')
  if (command) view.tailscale = resolve(command)
  const same = kept.origin === origin && kept.port === port
  if (custom && ((kept.port && kept.port !== port) || (kept.moved && !same)))
    view.moved = true
  const text = JSON.stringify(view) + '\n'
  // Running up again says the address forwards to the new port. The service
  // does not read that, and reads the tailscale command each time.
  const changed =
    text !== before &&
    !(same && (kept.moved || (kept.served && view.served)))
  if (text !== before) {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      if (!writeAtomic(file, text, 0o600, before))
        throw Error(`${file} changed while up ran; run ${again} again`)
      // The running service read its settings when it started.
      if (changed && running)
        writeFileSync(join(dir, VIEWER_DOWN), 'its settings changed', {
          mode: 0o600,
        })
    } catch (e) {
      // Unrecorded, the route would outlive down: take it back now.
      if (published) takeBack(host, new URL(origin).host, port)
      throw e
    }
  }
  const wait = waitsFile(host, session)
  if (later) writeFileSync(wait, '', { mode: 0o600 })
  else rmSync(wait, { force: true })
  return { origin, changed, running, down: why }
}

// Turn off what up published for this session, only if Tailscale Serve still
// holds exactly that at the address up recorded, then forget it. The record
// stays while the route does, so a later down can try again. A custom origin stays.
function unpublish(host: Host, session: string) {
  const view = readView(host, session)
  if (!view.served) return
  const forget = () => {
    rmSync(viewFile(host, session), { force: true })
    rmSync(waitsFile(host, session), { force: true })
  }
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
// `first` runs just before it is turned off.
function takeBack(
  host: Host,
  dns: string,
  port: number,
  first = () => {},
): 'gone' | 'kept' {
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
  first()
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

// Limits for the service, which waits for each command when it stops.
const READ_TIMEOUT = 3000
const CHANGE_TIMEOUT = 5000

/**
 * The service's hold on the address up set up with Tailscale: it is up only
 * while the viewer listens. Only that exact route is taken down, and only a
 * route taken down here, or left to the service by up, is put up. A custom
 * origin is the person's own and is not touched.
 */
export function viewerAddress(given: Host, session: string) {
  // The one up found, else any other.
  const which = (command: string) => {
    const { tailscale } = readView(given, session)
    if (command === 'tailscale' && tailscale && existsSync(tailscale))
      return tailscale
    return given.which(command)
  }
  const told = new Set<string>()
  const log = (line: string) => {
    if (!told.has(line)) console.error(line)
    told.add(line)
  }
  const host: Host = {
    ...given,
    log,
    which,
    run: (command, args, options) =>
      given.run(which(command) ?? command, args, {
        ...options,
        timeout: args.includes('--json') ? READ_TIMEOUT : CHANGE_TIMEOUT,
      }),
  }
  const mark = waitsFile(host, session)
  const missing = (net: ReturnType<typeof tailnet>) =>
    net.installed
      ? 'Tailscale does not answer or is not connected'
      : 'the tailscale command was not found'
  return {
    /** Takes the address down. False if it may still be up. */
    withdraw(): boolean {
      const view = readView(host, session)
      if (!view.served || !view.port) return true
      let why = 'see above'
      try {
        const net = tailnet(host)
        if (!net.dns) why = missing(net)
        else if (view.origin !== 'https://' + net.dns)
          why = `this host is now ${net.dns}`
        else if (
          takeBack(host, net.dns, view.port, () =>
            writeFileSync(mark, '', { mode: 0o600 }),
          ) === 'gone'
        )
          return true
      } catch (e) {
        why = (e as Error).message
      }
      log(
        `Phone viewer: could not take ${view.origin} down, so it may still be up: ${why}. Check it with: tailscale serve status. To keep it off, run: browser-relay down${session === 'default' ? '' : ' --session ' + session}`,
      )
      return false
    },
    /** Puts the address up if it waits for the viewer. Returns why it could not. */
    restore(): string | undefined {
      const view = readView(host, session)
      if (!view.served || !existsSync(mark)) return
      const off = (why: string) => `its address is off: ${why}`
      try {
        const net = tailnet(host)
        if (!net.dns) return off(missing(net))
        if (view.origin !== 'https://' + net.dns)
          return off(`this host is now ${net.dns}`)
        const handlers = served(host, net.dns)
        if (!handlers) return off('could not read tailscale serve status')
        const proxy = 'http://127.0.0.1:' + view.port
        if (Object.values(handlers).some((h) => h.Proxy !== proxy))
          return off('Tailscale Serve publishes something else there')
        if (!handlers['/']) {
          const made = host.run('tailscale', [
            'serve',
            '--bg',
            '--https=443',
            proxy,
          ])
          if (made.status !== 0) {
            const said = (made.stdout + '\n' + (made.stderr ?? '')).trim()
            return off(
              (made.status === null
                ? 'tailscale serve did not finish.'
                : 'tailscale serve failed.') +
                ' Enable HTTPS certificates in the Tailscale admin console' +
                (said ? '. It said: ' + said : ''),
            )
          }
        }
        rmSync(mark, { force: true })
      } catch (e) {
        return off((e as Error).message)
      }
    },
  }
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
    else add('ok', `Session ${name}: ${enforcing(level, { dir: join(base, name) })}`)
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
  if (kept.served && !route && existsSync(waitsFile(host, 'default')))
    add(
      'warn',
      `Phone viewer: ${kept.origin} is off until the viewer of the service listens`,
    )
  else if (kept.served && route !== 'http://127.0.0.1:' + kept.port)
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
            : loopback(UP),
    )
  return checks
}
