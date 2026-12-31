// Session layout: Identity names and the one profile each Identity owns.
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { spawnSync } from 'node:child_process'
import { connect } from 'node:net'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// An Identity is its session directory's name. Latch routes it as browser-<name>
// and joins route parts with `__`, so a name must never contain `__`.
export function validName(name: string) {
  return /^[A-Za-z0-9_-]{1,48}$/.test(name) && !name.includes('__')
}
/** SEAM's Identity names: the sessions Relay's grants can cover. */
export function grantable(name: string) {
  return /^[a-z0-9][a-z0-9-]{0,62}$/.test(name)
}
/**
 * A new session must be one grants can cover. One that already exists keeps
 * working, and its profile is never renamed or deleted.
 */
export function checkNewSession(dir: string, name: string) {
  // The exact name, so Work is not taken for an existing work on a
  // case-insensitive disk.
  let exists = false
  try {
    exists = readdirSync(dirname(dir)).includes(basename(dir))
  } catch {}
  if (!grantable(name) && !exists) {
    const fit = name.toLowerCase().replaceAll('_', '-').replace(/^-+/, '')
    throw Error(
      'Name new sessions with lower-case letters, digits and -, starting with a letter or digit, so grants can cover them' +
        (grantable(fit) ? ', such as ' + fit : '') +
        '.',
    )
  }
}
export function checkName(name: string) {
  if (!validName(name))
    throw Error(
      'Invalid session name. Use 1 to 48 letters, digits, - or _, without __.',
    )
  return name
}

// `engine` records which browser owns `profile`: shell or full (Chromium) or
// chrome (installed Chrome, --passkeys). They encrypt saved logins under
// different keys, so a profile never changes owner.
export type Owner = 'shell' | 'full' | 'chrome'

export function owner(dir: string): Owner | undefined {
  try {
    const value = readFileSync(join(dir, 'engine'), 'utf8').trim()
    if (value === 'shell' || value === 'full' || value === 'chrome')
      return value
    throw Error('Invalid saved engine in ' + join(dir, 'engine'))
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw e
  }
}

export function setOwner(dir: string, value: Owner) {
  writeFileSync(join(dir, 'engine.tmp'), value + '\n', { mode: 0o600 })
  renameSync(join(dir, 'engine.tmp'), join(dir, 'engine'))
}

const exists = (path: string) => {
  try {
    return !!lstatSync(path)
  } catch {
    return false
  }
}

// The profile for this start, after moving an older layout into place. Earlier
// versions kept installed Chrome's profile in native-profile beside profile.
// Nothing is merged or deleted: two profiles stop the start until a person
// chooses (see doctor).
export function profile(dir: string, chrome: boolean) {
  const one = join(dir, 'profile')
  const legacy = join(dir, 'native-profile')
  const name = basename(dir)
  const saved = owner(dir)
  const chromium = () =>
    Error(
      `Session ${name} belongs to Chromium. Choose a new session name for --passkeys.`,
    )
  const installed = () =>
    Error(
      `Session ${name} belongs to installed Chrome. Start it with --passkeys, or choose a new session name.`,
    )
  if (exists(legacy)) {
    if (exists(one))
      throw Error(
        `Session ${name} has two profiles, profile and native-profile. Run browser-relay doctor.`,
      )
    if (!chrome) throw installed()
    if (saved && saved !== 'chrome') throw chromium()
    // Claim before moving: a crash in between leaves a Chrome-owned session.
    setOwner(dir, 'chrome')
    renameSync(legacy, one)
    return one
  }
  if (chrome) {
    // A profile without an owner predates the engine marker: Chromium made it.
    // A Chromium owner without a profile still owns the session.
    if ((saved && saved !== 'chrome') || (!saved && exists(one)))
      throw chromium()
    if (!saved) setOwner(dir, 'chrome')
  } else if (saved === 'chrome') throw installed()
  return one
}

// What doctor reports about one session directory.
export function inspect(dir: string) {
  const problems: string[] = []
  const name = basename(dir)
  if (!validName(name))
    problems.push(
      `name ${name} is not allowed: rename ~/.browser-relay/${name} without __ while it is stopped`,
    )
  if (
    existsSync(join(dir, 'native-profile')) &&
    existsSync(join(dir, 'profile'))
  )
    problems.push(
      `two profiles: keep one. To keep both, stop the session and move native-profile to a new session's profile, with "chrome" in its engine file`,
    )
  try {
    owner(dir)
  } catch (e) {
    problems.push((e as Error).message)
  }
  return problems
}

// Why the service's phone viewer is not listening, in the session directory
// while it is not (view.ts), or not yet with what up changed (up.ts).
export const VIEWER_DOWN = 'viewer.down'
export function viewerDown(dir: string) {
  try {
    return readFileSync(join(dir, VIEWER_DOWN), 'utf8')
  } catch {}
}

// In the session directory while the address up set up with Tailscale waits for
// the viewer. The service then puts it up (up.ts).
export const ADDRESS_WAITS = 'viewer.address'

// Where a viewer with a phone address says which one, while it listens on that
// loopback port (view.ts).
export const viewerSocket = (dir: string, port: number) =>
  join(dir, `v${port}.sock`)

/**
 * Whether this session's viewer listens on `port` for `origin` and an address
 * up `served` is up, or both within `wait` ms.
 */
export async function viewerListens(
  dir: string,
  {
    origin,
    port,
    served,
  }: { origin?: string; port?: number; served?: boolean },
  wait = 0,
) {
  if (!origin || !port) return false
  const until = Date.now() + wait
  for (;;) {
    let said = ''
    try {
      const answer = connect(viewerSocket(dir, port)).setEncoding('utf8')
      answer.setTimeout(2000, () => answer.destroy())
      for await (const part of answer) said += part
    } catch {}
    if (said === origin && !(served && existsSync(join(dir, ADDRESS_WAITS))))
      return true
    if (Date.now() >= until || viewerDown(dir)) return false
    await new Promise((r) => setTimeout(r, 200))
  }
}

// Password managers by Chrome Web Store ID.
const MANAGERS: Record<string, string> = {
  nngceckbapebfimnlniiiahkandclblb: 'Bitwarden',
  aeblfdkhhhdcdjpifhhbdiojplfjncoa: '1Password',
  khgocmkkpikpnmmkgmdnfckapcdkgfaf: '1Password Beta',
}

/**
 * The password managers installed in a session's profile. Only the names in
 * the directory of installed extensions are read: never a vault, an
 * extension's files or settings, or the browser's preferences, so this
 * cannot say whether one is turned on or unlocked.
 */
export function passwordManagers(dir: string) {
  for (const name of ['profile', 'native-profile'])
    try {
      return readdirSync(join(dir, name, 'Default', 'Extensions'))
        .filter((id) => Object.hasOwn(MANAGERS, id))
        .map((id) => MANAGERS[id])
        .sort()
    } catch {}
  return []
}

// The browsers a session may start, in order of preference. bin/ beside the
// package holds pinned test browsers (scripts/browsers.sh).
export function browsers(env: NodeJS.ProcessEnv = process.env) {
  const local = (name: string) =>
    fileURLToPath(new URL('../bin/' + name, import.meta.url))
  return {
    full:
      env.BROWSER_RELAY_FULL ||
      [
        local('chrome'),
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Chromium.app/Contents/MacOS/Chromium',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
        '/usr/bin/google-chrome',
      ].find(existsSync),
    shell:
      env.BROWSER_RELAY_SHELL ||
      [
        local('chrome-headless-shell'),
        '/usr/bin/chrome-headless-shell',
        '/usr/bin/chromium-headless-shell',
      ].find(existsSync),
  }
}

/**
 * The lease socket for an agent socket: beside it, where the core binds it
 * and where `--ssh` forwards it (handshake.ts).
 */
export const leaseSocket = (agentSocket: string) =>
  join(dirname(agentSocket), 'lease.sock')

/**
 * Beside an agent socket whose browser is on another host: duplex leaves it on
 * the agent host, and `--ssh` and a direct route beside their own end.
 */
export const REMOTE = 'duplex'

/** SEAM's AgentName. */
export const validAgent = (name: string) =>
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)

const quote = (arg: string) =>
  /^[\w@%+=:,./-]+$/.test(arg) ? arg : "'" + arg.replaceAll("'", "'\\''") + "'"

/** A running duplex or agent share, and the agents it may ask leases for. */
export type Route = {
  session: string
  pid: number
  command: string
  agents: string[]
}

/**
 * Marks a running duplex or agent share with the agents it names, so
 * `grants`, `status` and the upgrade guard can say which agents on the far
 * machine it would leave without a lease. Returns the cleanup.
 */
export function openRoute(dir: string, agents: string[]) {
  const file = join(dir, 'route-' + process.pid + '.json')
  const command = ['browser-relay', ...process.argv.slice(2)]
    .map(quote)
    .join(' ')
  writeFileSync(
    file,
    JSON.stringify({ pid: process.pid, command, agents }) + '\n',
    { mode: 0o600 },
  )
  return () => rmSync(file, { force: true })
}

/** What `openRoute` marked, for routes still running under `base`. */
export function openRoutes(base: string): Route[] {
  const routes: Route[] = []
  let sessions: string[] = []
  try {
    sessions = readdirSync(base)
  } catch {}
  for (const session of sessions.sort()) {
    let files: string[] = []
    try {
      files = readdirSync(join(base, session))
    } catch {}
    for (const file of files.filter((f) => /^route-\d+\.json$/.test(f))) {
      let route: { pid: number; command: string; agents?: string[] }
      try {
        route = JSON.parse(readFileSync(join(base, session, file), 'utf8'))
        process.kill(route.pid, 0)
      } catch (e) {
        // Gone with its process; one this user may not signal still runs.
        if ((e as NodeJS.ErrnoException).code !== 'EPERM') continue
        route = route!
      }
      // Before routes kept their agents, only one naming none was marked.
      routes.push({ session, agents: [], ...route })
    }
  }
  return routes
}

const RUNTIMES = /^(node|bun|sh|bash|zsh|dash|env)$/
/**
 * Routes among running processes (`ps` lines of pid and command), for those
 * a version that marked fewer or none started. Only commands Browser Relay
 * itself runs count, not one an ssh or editor command line mentions.
 */
export function routeProcesses(lines: string[]): Route[] {
  return lines.flatMap((line) => {
    const m =
      /^\s*(\d+)\s+(.*?)(?:browser-relay|cli\.js) (duplex|share)( .*)?$/.exec(
        line,
      )
    if (!m) return []
    const [, pid, before, cmd, rest = ''] = m
    // The name starts the command, or a path that does or follows a runtime.
    const first = before.split(' ')[0]
    if (
      !/(^|[/\s])$/.test(before) ||
      (before.includes(' ') && !RUNTIMES.test(basename(first)))
    )
      return []
    const values = (name: string) =>
      [...rest.matchAll(new RegExp(` --${name}[= ](\\S+)`, 'g'))].map(
        (v) => v[1],
      )
    if (cmd === 'share' && values('role').at(-1) !== 'agent') return []
    return [
      {
        session: values('session').at(-1) ?? 'default',
        pid: Number(pid),
        command: 'browser-relay ' + cmd + rest,
        agents: values('agent'),
      },
    ]
  })
}

/** Every route running on this account, marked or found by its process. */
export function runningRoutes(base: string): Route[] {
  const marked = openRoutes(base)
  const ps = spawnSync('ps', ['-xww', '-o', 'pid=,command='], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  if (ps.status !== 0)
    throw Error('Could not list running processes to check their routes')
  const same = (a: Route, b: Route) =>
    a.pid === b.pid ||
    (a.session === b.session && a.agents.join() === b.agents.join())
  // A shell that started a route shows the same command: listed once.
  // A route's session is always here; one elsewhere is another home's.
  const here = routeProcesses(ps.stdout.split('\n')).filter((r) =>
    existsSync(join(base, r.session)),
  )
  return here.reduce(
    (all, r) => (all.some((o) => same(o, r)) ? all : [...all, r]),
    marked,
  )
}

/** What to tell a person about routes that name no agent. */
export function routeNotices(routes: Route[]) {
  return routes
    .filter((r) => !r.agents.length)
    .map(
      (r) =>
        `${r.command} (pid ${r.pid}) names no agent, so agents on the far machine get no lease once grants are enforced. Restart it naming each: ${r.command} --agent NAME`,
    )
}
