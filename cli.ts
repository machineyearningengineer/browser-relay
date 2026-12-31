#!/usr/bin/env node
import { join, resolve } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { parseArgs } from 'node:util'
import {
  mkdirSync,
  chmodSync,
  mkdtempSync,
  rmSync,
  existsSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  symlinkSync,
} from 'node:fs'
import { spawnSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { Writable } from 'node:stream'
import { agentName, client, mcp, run } from './client.js'
import { phoneViewer, viewer } from './view.js'
import { serve, executable } from './relay.js'
import {
  REMOTE,
  VIEWER_DOWN,
  checkName,
  checkNewSession,
  leaseSocket,
  openRoute,
  openRoutes,
  routeNotices,
  runningRoutes,
  validAgent,
  viewerDown,
  viewerListens,
} from './layout.js'
import {
  PASSWORD_KEY,
  admit,
  checkUpLatch,
  doctor,
  down,
  localHost,
  passwordKey,
  up,
  upLatch,
  viewerAddress,
} from './up.js'
import {
  DAMAGED,
  RECORDING,
  enforcing,
  policyReport,
  setPolicy,
  type Person,
  setSite,
} from './policy.js'
import { proxies, setProxy } from './proxy.js'
import { backends, setBackend } from './backends/host.js'
import { readers, setReader } from './reader.js'
import { latchDecides, latchSocket, setLatch } from './latch.js'
import { removeSynced, sync, syncReport } from './sync.js'

process.umask(0o077)
const argv = process.argv.slice(2)
// A key can start with -, which parseArgs does not take as the next word.
const given = argv.indexOf('--latch')
if (/^-[\w-]{42}$/.test(argv[given + 1] ?? '') && given >= 0)
  argv.splice(given, 2, '--latch=' + argv[given + 1])
const { positionals, values: v } = parseArgs({
  args: argv,
  allowPositionals: true,
  options: {
    session: { type: 'string', default: 'default' },
    site: { type: 'string' },
    direct: { type: 'string' },
    listen: { type: 'string' },
    peer: { type: 'string' },
    role: { type: 'string' },
    engine: { type: 'string' },
    ssh: { type: 'string' },
    identity: { type: 'string' },
    'pair-origin': { type: 'string' },
    device: { type: 'string' },
    approvals: { type: 'boolean' },
    agent: { type: 'string', multiple: true },
    observe: { type: 'boolean' },
    strict: { type: 'boolean' },
    timezone: { type: 'string' },
    languages: { type: 'string' },
    key: { type: 'string' },
    latch: { type: 'string' },
    check: { type: 'boolean' },
    socket: { type: 'string' },
    all: { type: 'boolean' },
    label: { type: 'string' },
    replaces: { type: 'string' },
    'lease-fd': { type: 'string' },
    ready: { type: 'boolean' },
    'forget-unnamed': { type: 'string' },
    days: { type: 'string' },
    port: { type: 'string' },
    'exit-on-close': { type: 'boolean' },
    'viewer-socket': { type: 'string' },
    passkeys: { type: 'boolean' },
    headed: { type: 'boolean' },
    uploads: { type: 'string' },
    'no-open': { type: 'boolean' },
    help: { type: 'boolean' },
    version: { type: 'boolean' },
  },
})
const [command] = positionals
const cmd = command?.startsWith('mcp?') ? 'mcp' : command
const clean: Array<() => unknown> = []
// A one-use pairing link for the session in dir, as a terminal QR and as text.
// One answer from the terminal; closing it (Ctrl-C or Ctrl-D) is no answer.
async function prompt(question: string, secret = false, must = false) {
  const { createInterface } = await import('node:readline/promises')
  const terminal = createInterface({
    input: process.stdin,
    // What is typed is not shown.
    output: secret ? new Writable({ write: (_c, _e, done) => done() }) : process.stdout,
    ...(secret && { terminal: true }),
  })
  if (secret) process.stdout.write(question)
  const closed = new Promise<undefined>((resolve) =>
    terminal.once('close', () => resolve(undefined)),
  )
  const answer = await Promise.race([terminal.question(question), closed])
  if (answer === undefined || secret) console.log()
  terminal.close()
  if (must && answer === undefined) throw Error('Cancelled. Nothing was changed')
  return answer ?? ''
}
// A duplex session, whose browser host only answers a named agent.
const unasked = (name: string) =>
  `Session ${name}: its browser is on another host, not checked. To check it, set BROWSER_RELAY_AGENT to an agent granted there`
const WAITING =
  'a newer Browser Relay is installed. The service starts it once no agent or person has used the session for ten minutes; restarting the service starts it now and closes open tabs'
async function showPair(dir: string, given?: string) {
  const { checkListens, deviceStore, CLI_INVITE, pairOrigin } =
    await import('./devices.js')
  const origin = pairOrigin(dir, given)
  await checkListens(dir, origin)
  const url = origin + '/#' + deviceStore(dir).invite(CLI_INVITE)
  const { default: qr } = await import('qrcode')
  console.log(await qr.toString(url, { type: 'terminal', small: true }))
  console.log(
    url +
      '\nScan or open this once on the device to pair, within 15 minutes. Anyone with it can pair, so keep it private.',
  )
}

// Without a keyring a secret is sealed with the key the service manager hands
// the service, which is this file of the person's (up.ts).
function lendKey() {
  const { plain } = passwordKey({ env: process.env, home: homedir() }, v.session)
  if (!process.env.CREDENTIALS_DIRECTORY && existsSync(plain)) {
    // The terminal closed at a question.
    process.once('SIGHUP', () => void stop().then(() => process.exit(129)))
    const held = mkdtempSync(join(tmpdir(), 'browser-relay-'))
    clean.push(() => rmSync(held, { recursive: true, force: true }))
    symlinkSync(plain, join(held, PASSWORD_KEY))
    process.env.CREDENTIALS_DIRECTORY = held
  }
}

// Every caller waits for the same cleanup, however many signals arrive.
let stopped: Promise<void> | undefined
function stop() {
  stopping = true
  return (stopped ??= (async () => {
    for (const task of clean.reverse()) await task()
  })())
}
let stopping = false
// Luau source from stdin: at most 64 KiB of UTF-8, read until `signal`.
async function readSource(signal: AbortSignal) {
  const chunks: Buffer[] = []
  let size = 0
  const aborted = new Promise<never>((_, reject) => {
    if (signal.aborted) reject(signal.reason)
    signal.addEventListener('abort', () => reject(signal.reason), {
      once: true,
    })
  })
  aborted.catch(() => {})
  const input = process.stdin.iterator({ destroyOnReturn: true })
  try {
    for (;;) {
      const next = await Promise.race([input.next(), aborted])
      if (next.done) break
      chunks.push(next.value)
      size += next.value.length
      if (size > 65536) throw Error('Workflow exceeds 64 KiB')
    }
  } finally {
    // Read in full, or given up on: a pending read would keep the process.
    process.stdin.destroy()
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(
      Buffer.concat(chunks),
    )
  } catch {
    throw Error('Workflow source is not valid UTF-8')
  }
}
// Whether an agent runs this, even at a terminal it opened. latch has the same
// list (crates/latch/src/cli/relay.rs). An agent that sets none is not known.
const agentRuns = () =>
  !!agentName() ||
  [
    'LATCH_LEASE',
    'CLAUDECODE',
    'CODEX_SANDBOX',
    'CODEX_THREAD_ID',
    'CURSOR_AGENT',
    'GEMINI_CLI',
    'OPENCODE',
    'AI_AGENT',
  ].some((name) => process.env[name])
// The running session's status as a person sees it, or none.
async function statusOf(dir: string) {
  const c = await client(join(dir, 'approval.sock')).catch(() => undefined)
  try {
    return await c?.call({ op: 'status' })
  } finally {
    c?.close()
  }
}
async function main() {
  if (v.version && !cmd && process.argv.length === 3) {
    const pkg = new URL('../package.json', import.meta.url)
    return console.log(
      'browser-relay ' + JSON.parse(readFileSync(pkg, 'utf8')).version,
    )
  }
  if (!cmd || v.help)
    return console.log(
      'browser-relay up|down|doctor|pair|devices|revoke|grant|grants|policy|proxy|backend|reader|latch|passkey|sync|serve|list|terminal|identity|share|approve|view|status|mcp|luau|duplex [--session NAME] [--engine auto|shell|full] [--direct IP|--listen IP --peer DIR --port PORT] [--role viewer|agent|approval] [--site HTTPS_ORIGIN] [--ssh USER@HOST] [--identity PATH] [--headed] [--passkeys] [--uploads DIR] [--no-open] [--pair-origin HTTPS_ORIGIN --port PORT] [--device ID|all] [on|off|allow SITE|disallow SITE|remove PASSKEY] [--strict] [ADDRESS|off] [local|cdp|kernel|browserbase|browser-use] [KITESURF_ENDPOINT|off] [--timezone ZONE] [--languages LIST] [--lease-fd 3] [--key LATCH_KEY] [--socket PATH] [--latch LATCH_KEY [--check]] [pair|on|off|lock|delete SITE|new-key] [--all] [--label NAME] [--replaces ID] [--ready] [--forget-unnamed SESSION] [--agent NAME [--observe] [--days N]] [--agent NAME ...]',
    )
  checkName(v.session)
  if (
    ![
      'up',
      'down',
      'doctor',
      'pair',
      'devices',
      'revoke',
      'grant',
      'grants',
      'policy',
      'proxy',
      'backend',
      'reader',
      'latch',
      'sync',
      'passkey',
      'serve',
      'list',
      'terminal',
      'identity',
      'share',
      'approve',
      'view',
      'status',
      'mcp',
      'luau',
      'duplex',
    ].includes(cmd) ||
    positionals.length !==
      (/^(policy|latch|passkey)$/.test(cmd) && /^(on|off)$/.test(positionals[1] ?? '')
        ? 2
        : /^(proxy|backend|reader)$/.test(cmd) && positionals[1]
          ? 2
        : cmd === 'sync' && /^(pair|on|off|lock|new-key)$/.test(positionals[1] ?? '')
          ? 2
        : cmd === 'sync' && positionals[1] === 'delete'
          ? 3
        : (cmd === 'policy' && /^(dis)?allow$/.test(positionals[1] ?? '')) ||
            (cmd === 'passkey' && positionals[1] === 'remove')
          ? 3
          : 1)
  )
    throw Error('Unknown command')
  if (cmd === 'sync') {
    const takes: Record<string, string[]> = {
      pair: ['label', 'replaces', 'pair-origin'],
      on: ['all'],
      off: ['all'],
    }
    const allowed = ['session', ...(takes[positionals[1] ?? ''] ?? [])]
    if (Object.keys(v).some((k) => !allowed.includes(k)))
      throw Error(
        'Use sync [pair [--label NAME] [--replaces ID] [--pair-origin HTTPS_ORIGIN]|on [--all]|off [--all]|lock|delete SITE|new-key] [--session NAME]',
      )
    const person = process.stdin.isTTY && process.stdout.isTTY && !agentName()
    await sync(
      join(homedir(), '.browser-relay', v.session),
      v.session,
      positionals[1],
      {
        site: positionals[2],
        all: v.all,
        label: v.label,
        replaces: v.replaces,
        origin: v['pair-origin'],
      },
      { ask: person ? prompt : undefined, say: console.log },
    )
    return
  }
  if (v.all || v.label !== undefined || v.replaces !== undefined)
    throw Error('Use --all, --label and --replaces with sync')
  if (v.strict && !(cmd === 'policy' && positionals[1] === 'on'))
    throw Error('Use --strict with policy on')
  if (
    (v.key !== undefined || v.socket !== undefined) &&
    !(cmd === 'latch' && positionals[1] === 'on')
  )
    throw Error('Use --key and --socket with latch on')
  if (v.latch !== undefined && cmd !== 'up') throw Error('Use --latch with up')
  if (v.check && v.latch === undefined) throw Error('Use --check with up --latch')
  if (v['lease-fd'] !== undefined) {
    // latch started this adapter and issues its leases on that descriptor.
    if (cmd !== 'mcp' || v['lease-fd'] !== '3')
      throw Error('Use --lease-fd 3 with mcp. Only latch passes it')
    const { leaseChannel } = await import('./lease.js')
    const { useLeaseChannel } = await import('./handshake.js')
    useLeaseChannel(leaseChannel(3), () => {
      console.error('latch ended this adapter')
      process.exitCode = 1
      void stop().then(() => process.exit())
    })
  }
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
  if (cmd === 'list') {
    if (
      Object.keys(v).some((k) => k !== 'session') ||
      process.argv.length !== 3
    )
      throw Error('list takes no arguments')
    const { sessions } = await import('./sdk.js')
    const skipped: string[] = []
    console.log(JSON.stringify(await sessions((name) => skipped.push(name))))
    for (const name of skipped.sort()) console.error(unasked(name))
    return
  }
  if ((v.timezone ?? v.languages) !== undefined && !(cmd === 'proxy' && positionals[1] && positionals[1] !== 'off'))
    throw Error('Use --timezone and --languages with proxy ADDRESS')
  if (cmd === 'proxy') {
    if (Object.keys(v).some((k) => !['session', 'timezone', 'languages'].includes(k)))
      throw Error('proxy takes only --session, --timezone and --languages')
    const base = join(homedir(), '.browser-relay')
    if (!positionals[1]) {
      const lines = proxies(base).map((p) => p.text)
      return console.log(lines.join('\n') || 'No session has a proxy')
    }
    const person = process.stdin.isTTY && process.stdout.isTTY && !agentName()
    lendKey()
    try {
      await setProxy(
        join(base, v.session),
        v.session,
        positionals[1],
        { timezone: v.timezone, languages: v.languages },
        {
          ask: person ? (question, secret) => prompt(question, secret, true) : undefined,
          say: console.log,
        },
      )
    } finally {
      await stop()
    }
    return
  }
  if (cmd === 'backend') {
    if (Object.keys(v).some((k) => k !== 'session')) throw Error('backend takes only --session')
    const base = join(homedir(), '.browser-relay')
    if (!positionals[1]) {
      const lines = backends(base).map((b) => b.text)
      return console.log(lines.join('\n') || 'Every session uses the browser on this machine')
    }
    const person = process.stdin.isTTY && process.stdout.isTTY && !agentName()
    const dir = join(base, v.session)
    lendKey()
    try {
      await setBackend(dir, v.session, positionals[1], {
        ask: person ? (question, secret) => prompt(question, secret, true) : undefined,
        say: console.log,
        // Its lock is held from the first moment of a start.
        running: async () => {
          const { status } = spawnSync(executable('browser-relay-core'), ['--running', dir])
          if (status !== 0 && status !== 3) throw Error(`Could not tell whether ${v.session} is running`)
          return status === 0
        },
      })
    } finally {
      await stop()
    }
    return
  }
  if (cmd === 'reader') {
    if (Object.keys(v).some((k) => k !== 'session')) throw Error('reader takes only --session')
    const base = join(homedir(), '.browser-relay')
    if (!positionals[1])
      return console.log(readers(base).join('\n') || 'Every session reads pages with a plain fetch only')
    const person = process.stdin.isTTY && process.stdout.isTTY && !agentName()
    lendKey()
    try {
      await setReader(join(base, v.session), v.session, positionals[1], {
        ask: person ? (question, secret) => prompt(question, secret, true) : undefined,
        say: console.log,
      })
    } finally {
      await stop()
    }
    return
  }
  if (cmd === 'policy' && positionals[2]) {
    const agents = v.agent ?? []
    if (
      agents.length !== 1 ||
      Object.keys(v).some((k) => !['session', 'agent'].includes(k))
    )
      throw Error(
        'Use policy allow|disallow SITE --agent NAME [--session NAME]',
      )
    const base = join(homedir(), '.browser-relay')
    const person = process.stdin.isTTY && process.stdout.isTTY && !agentName()
    const { grantStore } = await import('./grants.js')
    await setSite(
      join(base, v.session),
      v.session,
      {
        agent: agents[0],
        address: positionals[2],
        allow: positionals[1] === 'allow',
      },
      { ask: person ? prompt : undefined, say: console.log },
      grantStore(base),
    )
    return
  }
  if (positionals[1]) {
    const taken = { policy: ['strict'], latch: ['key', 'socket'] }[cmd] ?? []
    if (Object.keys(v).some((k) => !['session', ...taken].includes(k)))
      throw Error(
        `${cmd} ${cmd === 'passkey' ? 'on, off and remove' : 'on and off'} take only --session${taken.map((t) => ' and --' + t).join('')}`,
      )
    const on = positionals[1] === 'on'
    const dir = join(homedir(), '.browser-relay', v.session)
    const person = process.stdin.isTTY && process.stdout.isTTY && !agentName()
    const at: Person = {
      ask: person ? prompt : undefined,
      say: console.log,
      status: () => statusOf(dir),
    }
    if (cmd === 'passkey') {
      const { setPasskeys } = await import('./passkeys.js')
      const to =
        positionals[1] === 'remove'
          ? { op: 'remove' as const, credential: positionals[2] }
          : { op: on ? ('on' as const) : ('off' as const) }
      await setPasskeys(dir, v.session, to, at)
      return
    }
    if (cmd === 'policy') {
      const level = v.strict ? 'strict' : 'default'
      await setPolicy(dir, v.session, on ? level : undefined, at)
      return
    }
    if (on && !v.key)
      throw Error("Give latch's key with --key. latch browser key prints it")
    const to = { key: v.key!, socket: resolve(v.socket ?? latchSocket()) }
    await setLatch(dir, v.session, on ? to : undefined, at)
    return
  }
  if (cmd === 'passkey') {
    if (Object.keys(v).some((k) => k !== 'session'))
      throw Error('passkey takes only --session')
    const { passkeyReport } = await import('./passkeys.js')
    const dir = join(homedir(), '.browser-relay', v.session)
    return console.log(passkeyReport(dir, v.session).join('\n'))
  }
  if (cmd === 'latch') {
    if (Object.keys(v).some((k) => k !== 'session'))
      throw Error('latch takes only --session')
    const decides = latchDecides(join(homedir(), '.browser-relay', v.session))
    return console.log(
      `Session ${v.session}: ${decides?.text ?? 'the built-in provider decides'}`,
    )
  }
  if (cmd === 'policy') {
    if (
      Object.keys(v).some((k) => k !== 'session') ||
      process.argv.length !== 3
    )
      throw Error('policy takes no arguments')
    const base = join(homedir(), '.browser-relay')
    const { grantStore } = await import('./grants.js')
    return console.log(policyReport(base, grantStore(base).sites).join('\n'))
  }
  if (cmd === 'up' || cmd === 'down' || cmd === 'doctor') {
    if (Object.keys(v).some((k) => !['session', 'latch', 'check'].includes(k)))
      throw Error(
        cmd +
          ' takes only --session' +
          (v.latch === undefined ? '' : ' and --latch'),
      )
    const host = localHost()
    if (v.latch !== undefined) {
      // latch reads stdout, so people are told everything on stderr.
      const status = () =>
        statusOf(join(homedir(), '.browser-relay', v.session))
      if (v.check)
        return console.log(
          JSON.stringify(await checkUpLatch(host, v.session, v.latch, status)),
        )
      const said = await upLatch(
        { ...host, log: console.error },
        v.session,
        v.latch,
        !!(process.stdin.isTTY && process.stderr.isTTY && !agentRuns()),
        status,
      )
      return console.log(JSON.stringify(said))
    }
    if (cmd === 'down') return down(host, v.session)
    if (cmd === 'up') {
      const { oldService } = await import('./devices.js')
      const { origin, added } = up(
        host,
        v.session,
        await oldService(join(homedir(), '.browser-relay', v.session)),
      )
      const { grantStore } = await import('./grants.js')
      const base = join(homedir(), '.browser-relay')
      mkdirSync(base, { recursive: true, mode: 0o700 })
      await admit(
        host.log,
        v.session,
        added,
        grantStore(base),
        process.stdin.isTTY && process.stdout.isTTY ? prompt : undefined,
      )
      // The QR holds a pairing secret: show it only to a person at a terminal,
      // and only for an origin this run of up checked.
      if (origin && process.stdout.isTTY)
        await showPair(join(homedir(), '.browser-relay', v.session))
      return
    }
    const { sessions } = await import('./sdk.js')
    const skipped: string[] = []
    const found = await sessions((name) => skipped.push(name))
    const checks = doctor(host, new Set(found.map((s) => s.name)))
    for (const name of skipped.sort())
      checks.push({ level: 'ok', text: unasked(name) })
    for (const s of found.filter((s) => s.new_build))
      checks.push({ level: 'warn', text: `Session ${s.name}: ${WAITING}` })
    for (const c of checks) console.log(c.level.padEnd(5) + c.text)
    if (checks.some((c) => c.level === 'fail')) process.exitCode = 1
    return
  }
  // Built-in grants (SEAM C0): which agents may ask a lease socket on this
  // host for a lease, with which scopes, on which Identities, until when.
  // --agent names the one agent to grant or revoke, or each agent a duplex
  // or agent share lets ask for a lease.
  const agents = v.agent ?? []
  if (
    agents.some((a) => !validAgent(a)) ||
    (agents.length &&
      !['grant', 'revoke', 'duplex'].includes(cmd) &&
      !(cmd === 'share' && v.role === 'agent'))
  )
    throw Error(
      'Use --agent NAME with grant, revoke, duplex or share --role agent: letters, digits, ., _ and -',
    )
  if (
    cmd === 'grant' ||
    cmd === 'grants' ||
    (cmd === 'revoke' && agents.length)
  ) {
    const allowed: string[] = {
      grant: ['session', 'agent', 'observe', 'days'],
      grants: ['ready', 'forget-unnamed'],
      revoke: ['agent'],
    }[cmd]
    if (
      Object.keys(v).some((k) => k !== 'session' && !allowed.includes(k)) ||
      (!allowed.includes('session') &&
        process.argv.some((a) => a.startsWith('--session'))) ||
      (cmd !== 'grants' && agents.length !== 1) ||
      (v.ready && v['forget-unnamed'] !== undefined) ||
      (v.days !== undefined && !/^[1-9][0-9]{0,2}$/.test(v.days))
    )
      throw Error(
        'Use grant --agent NAME [--observe] [--days N] [--session NAME], revoke --agent NAME, or grants [--ready | --forget-unnamed SESSION]',
      )
    const base = join(homedir(), '.browser-relay')
    mkdirSync(base, { recursive: true, mode: 0o700 })
    const { grantStore, notices, readiness } = await import('./grants.js')
    const store = grantStore(base)
    const until = (ms: number) => new Date(ms).toISOString()
    const where = (ids: string[] | null) =>
      ids ? 'on ' + ids.join(', ') : 'on every browser on this host'
    // A grant covers every Identity unless --session names one.
    const named = process.argv.some(
      (a) => a === '--session' || a.startsWith('--session='),
    )
    if (cmd === 'grant') {
      const g = store.grant(
        agents[0],
        v.observe ? ['observe'] : ['act', 'observe'],
        {
          days: v.days ? Number(v.days) : undefined,
          identity: named ? v.session : undefined,
        },
      )
      console.log(
        `Granted ${g.agent} ${g.scopes.join(' and ')} ${where(g.identities)} until ${until(g.expires_at_ms)}.`,
      )
      if (!g.identities)
        console.log(
          'It covers every current and future session here. To limit it to one, run grant again with --session NAME.',
        )
      return
    }
    if (cmd === 'revoke')
      return console.log(
        store.revoke(agents[0])
          ? `Revoked ${agents[0]}. It gets no new lease; grant it again to let it back.`
          : `${agents[0]} has no grant.`,
      )
    const forget = v['forget-unnamed']
    if (forget !== undefined) {
      checkName(forget)
      if (agentName())
        throw Error(
          'Only a person can forget a client without a name. Run this without BROWSER_RELAY_AGENT',
        )
      const entry = store
        .list()
        .ungranted.unnamed.find((u) => u.session === forget)
      if (entry)
        console.log(
          `A client without a name last used ${forget} at ${until(entry.last_seen_ms)}.`,
        )
      store.forgetUnnamed(forget)
      return console.log(
        'Forgot it. If it connects without a name again, it is recorded again.',
      )
    }
    const listing = store.list()
    // The installer asks before switching to a build that enforces grants.
    if (v.ready) {
      const { ready, lines } = readiness(
        listing,
        runningRoutes(base),
        readdirSync(base, { withFileTypes: true }).some(
          (e) => e.isDirectory() && !e.name.startsWith('.'),
        ),
      )
      for (const line of lines) console.log(line)
      if (!ready) process.exitCode = 3
      else console.log('Every agent seen lately has a grant that covers it.')
      return
    }
    for (const g of listing.grants)
      console.log(
        `${g.agent}  ${g.scopes.join(',')}  ${where(g.identities)}  ${g.expiring ? 'expiring' : g.state}  until ${until(g.expires_at_ms)}`,
      )
    for (const line of [...notices(listing), ...routeNotices(openRoutes(base))])
      console.log(line)
    return
  }
  if (cmd === 'pair' || cmd === 'devices' || cmd === 'revoke') {
    const allowed = {
      pair: ['session', 'pair-origin'],
      devices: ['session'],
      revoke: ['session', 'device', 'approvals'],
    }[cmd]
    if (
      Object.keys(v).some((k) => !allowed.includes(k)) ||
      (cmd === 'revoke' && !/^([0-9a-f]{8}|all)$/.test(v.device ?? ''))
    )
      throw Error(
        'Use pair [--pair-origin HTTPS_ORIGIN], devices, revoke --device ID|all [--approvals], or revoke --agent NAME',
      )
    const dir = join(homedir(), '.browser-relay', v.session)
    checkNewSession(dir, v.session)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const { deviceStore, removeDevice } = await import('./devices.js')
    const store = deviceStore(dir)
    if (cmd === 'devices') {
      for (const d of store.list())
        console.log(
          d.id +
            '  ' +
            d.label +
            '  paired ' +
            new Date(d.paired).toISOString(),
        )
      for (const d of syncReport(dir)?.devices ?? [])
        console.log(
          `${d.id}  ${d.label}  paired ${new Date(d.paired).toISOString()}  syncs logins`,
        )
      return
    }
    if (cmd === 'revoke') {
      const { grantStore } = await import('./grants.js')
      // One that syncs logins has an ID here too. Failing at that never keeps
      // a viewer paired.
      let failed: unknown
      const browsers = await removeSynced(dir, v.device!, console.log).catch(
        (e) => {
          failed = e
          return 0
        },
      )
      if (failed)
        console.error(
          `Synced logins were not deleted: ${(failed as Error).message}. Run this again`,
        )
      if (failed) process.exitCode = 1
      return removeDevice(store, v.device!, !!v.approvals, {
        session: v.session,
        standing: () =>
          grantStore(join(homedir(), '.browser-relay')).approvals(v.session),
        latch: !!latchDecides(dir),
        browsers,
        say: console.log,
      })
    }
    return showPair(dir, v['pair-origin'])
  }
  if (
    cmd === 'approve'
      ? !v.site || !process.stdin.isTTY || !process.stdout.isTTY || v.ssh
      : v.site
  )
    throw Error(
      'Use approve --site HTTPS_ORIGIN from an interactive terminal on the approving device',
    )
  if (cmd === 'identity') {
    if (
      !v.listen ||
      !v.peer ||
      Object.keys(v).some((k) => !['listen', 'peer', 'session'].includes(k))
    )
      throw Error('Use identity --listen IP --peer NEW_DIRECTORY')
    const { identity } = await import('./direct.js')
    identity(v.peer, v.listen)
    console.log(
      'Share only cert.pem. Save the verified peer certificate as peer.pem.',
    )
    return
  }
  const sharing = cmd === 'share'
  const network = !!(v.direct || v.listen)
  if (sharing || network || v.peer || v.role) {
    if (
      v.ssh ||
      v['viewer-socket'] ||
      !v.peer ||
      !v.port ||
      v['pair-origin'] ||
      !!v.direct === !!v.listen ||
      (!sharing &&
        (v.role ||
          !['approve', 'view', 'terminal', 'status', 'mcp', 'luau'].includes(
            cmd,
          )))
    )
      throw Error(
        'Use --listen IP on one end and --direct IP on the other, with --peer DIR --port PORT',
      )
  }
  if (
    v.engine &&
    (cmd !== 'serve' ||
      v.passkeys ||
      !['auto', 'shell', 'full'].includes(v.engine))
  )
    throw Error('Choose auto, shell or full on serve without --passkeys')
  if (v.headed && cmd !== 'serve')
    throw Error('Use --headed on the browser host')
  if (v.headed || v.passkeys) process.env.BROWSER_RELAY_HEADED = '1'
  const base = join(homedir(), '.browser-relay')
  const dir = join(base, v.session)
  if (!network && cmd !== 'luau' && !sharing) {
    // A client reaching a browser over SSH or a given socket only makes a
    // folder for forwarded sockets; the session lives on the other host.
    if ((!v.ssh || cmd === 'duplex') && !v['viewer-socket'])
      checkNewSession(dir, v.session)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    chmodSync(base, 0o700)
  }
  // Its browser is on another host, which shares only the agent socket.
  const duplex = existsSync(join(dir, 'duplex'))
  const role = sharing
    ? v.role || 'viewer'
    : cmd === 'approve'
      ? 'approval'
      : cmd === 'view' || cmd === 'terminal'
        ? 'viewer'
        : // A person's status, naming no agent, needs no grant.
          cmd === 'status' && !network && !agentName() && (v.ssh || !duplex)
          ? 'approval'
          : 'agent'
  let path = join(dir, role + '.sock')
  if (!network && !(cmd === 'luau' && v.ssh) && Buffer.byteLength(path) >= 103)
    throw Error('Socket path too long. Use a shorter session name.')
  if (v['viewer-socket']) {
    if (!['view', 'terminal'].includes(cmd) || v.ssh)
      throw Error('Viewer sockets require a local view command')
    path = v['viewer-socket']
  }
  // Paired devices are kept per session on this host, so they may reach only this
  // host's own browser for that session.
  if (v['pair-origin'] && (v.ssh || v['viewer-socket']))
    throw Error(
      'Pair devices on the browser host: --pair-origin works only with its own session',
    )
  if (v.ssh && !/^[a-zA-Z0-9_][a-zA-Z0-9_@.-]*$/.test(v.ssh))
    throw Error('Use an SSH host alias')
  if (network) {
    const { share, direct } = await import('./direct.js')
    const options = {
      dir: v.peer!,
      port: Number(v.port),
      session: v.session,
      role,
    }
    if (sharing) {
      if (!existsSync(path)) throw Error('Start the requested session first')
      clean.push(
        await share({
          ...options,
          host: (v.listen || v.direct)!,
          outbound: !!v.direct,
          path,
          agents,
        }),
      )
      if (role === 'agent') clean.push(openRoute(dir, agents))
      if (role === 'agent' && !agents.length) {
        console.error(
          'No --agent named: the other end gets no lease, so its agents cannot connect once grants are enforced. Name each with --agent NAME.',
        )
      }
      if (v['exit-on-close']) {
        process.stdin.once('end', stop)
        process.stdin.resume()
      }
      console.error('Direct ' + role + ' route started')
      return
    }
    const tmp = mkdtempSync('/tmp/br-direct-')
    clean.push(() => rmSync(tmp, { recursive: true, force: true }))
    path = join(tmp, 'peer.sock')
    writeFileSync(join(tmp, REMOTE), '')
    clean.push(
      await direct({
        ...options,
        host: (v.listen || v.direct)!,
        inbound: !!v.listen,
        path,
        ...(role === 'agent' ? { lease: leaseSocket(path) } : {}),
      }),
    )
  }
  if (cmd === 'approve') {
    const { approvalClient } = await import('./auth/client.js')
    const { createInterface } = await import('node:readline/promises')
    const terminal = createInterface({
      input: process.stdin,
      output: process.stdout,
    })
    const signal = AbortSignal.timeout(120000)
    terminal.once('close', () => {
      if (!stopping) stop()
    })
    clean.push(() => terminal.close())
    const invitation = await approvalClient(path, v.site!, signal)
    clean.push(invitation.close)
    if (
      (await terminal.question(
        'Type open to continue to ' + v.site + ' on this device: ',
        { signal },
      )) === 'open'
    ) {
      await invitation.open(async (url) => {
        const tmp = mkdtempSync(join(tmpdir(), 'br-approval-'))
        clean.push(() => rmSync(tmp, { recursive: true, force: true }))
        const file = join(tmp, 'open.html')
        writeFileSync(
          file,
          '<meta name="referrer" content="no-referrer"><script>location.replace(' +
            JSON.stringify(url).replaceAll('<', '\\u003c') +
            ')</script>',
          { mode: 0o600 },
        )
        const result = spawnSync(
          process.platform === 'darwin' ? 'open' : 'xdg-open',
          [file],
          { stdio: 'ignore', timeout: 10000 },
        )
        if (result.status !== 0) throw Error('Could not open approval')
      })
      if (
        (await terminal.question(
          'After checking the outcome, type hand back to resume the agent: ',
          { signal },
        )) === 'hand back'
      )
        await invitation.handBack()
    }
    return stop()
  }
  if (v.passkeys && cmd === 'duplex') {
    clean.push(await serve(dir, { native: true }))
    const ui = await viewer(join(dir, 'viewer.sock'))
    clean.push(ui.close)
    if (v['no-open']) console.log(ui.file)
    else await ui.open()
  }
  // A workflow runs through this process's connection, which holds the
  // agent's lease (handshake.ts): the runner never reaches the agent socket.
  if (cmd === 'luau' && !v.ssh) {
    // Interrupted at any point, the command fails; a run stops its runner
    // and cleans up first.
    const interrupt = new AbortController()
    let finished = false
    let running: Promise<string> | undefined
    let c: Awaited<ReturnType<typeof client>> | undefined
    clean.push(async () => {
      if (!finished) {
        process.exitCode = 1
        interrupt.abort()
        process.stdin.destroy()
        await running?.catch(() => {})
      }
      c?.close()
    })
    const { workflowCall, workflowHandoffs } = await import('./tools.js')
    const handoffs = workflowHandoffs()
    // The runner's watchdog starts with the run. Reading the source,
    // connecting and the handshake get the bound it gave them, and only
    // they do: the connection outlives it.
    const late = () => Error('Workflow timed out. Inspect before continuing.')
    const startup = new AbortController()
    const timer = setTimeout(() => startup.abort(), 10000)
    const stopped = AbortSignal.any([startup.signal, interrupt.signal])
    let source: string
    try {
      source = await readSource(stopped)
      c = await client(path, undefined, stopped)
    } catch (e) {
      throw startup.signal.aborted
        ? late()
        : interrupt.signal.aborted
          ? Error('Workflow interrupted before it started.')
          : e
    } finally {
      clearTimeout(timer)
    }
    running = run(
      workflowCall(c.call, handoffs),
      executable('browser-relay-luau'),
      source,
      interrupt.signal,
    )
    const result = await running
    finished = true
    console.log(JSON.stringify({ result }))
    return stop()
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
        [
          ...opts,
          '-T',
          v.ssh,
          // A checked name, so it is safe in the remote shell command.
          (agentName() ? 'BROWSER_RELAY_AGENT=' + agentName() + ' ' : '') +
            'browser-relay luau --session ' +
            v.session,
        ],
        { stdio: 'inherit' },
      )
      process.exitCode = result.status ?? 1
      return stop()
    }
    const reverse = cmd === 'duplex'
    if (reverse && !existsSync(path))
      throw Error('Start the local browser first')
    const remoteDir = '.browser-relay/' + v.session
    // The remote session keeps this name, so the agent host can list and pin it.
    // It may only replace an earlier duplex: never a browser of the remote host.
    // A dropped tunnel leaves its socket behind, which would block the forward.
    // The marker holds this run's token, so an older run's cleanup spares it.
    const token = randomUUID()
    const reserve = reverse
      ? ' && mkdir -p "$HOME/' +
        remoteDir +
        '" && cd "$HOME/' +
        remoteDir +
        '" && { [ -e duplex ] || [ -e duplex.old ] || [ -z "$(ls -A)" ]; } && rm -f duplex.old agent.sock lease.sock && echo ' +
        token +
        ' > duplex && pwd'
      : ' && printf %s "$HOME/' + remoteDir + '"'

    const setup = spawnSync(
      'ssh',
      [...opts, v.ssh, 'umask 077; mkdir -p "$HOME/.browser-relay"' + reserve],
      { encoding: 'utf8', timeout: 15000 },
    )
    setup.stdout = setup.stdout?.trim()
    if (setup.status !== 0 || !/^\/[\w./-]+$/.test(setup.stdout))
      throw Error(
        reverse
          ? 'Could not reserve ' +
              v.session +
              ' on the remote host. Another browser may use that name.'
          : 'Could not resolve remote browser directory',
      )
    const remote = join(setup.stdout, role + '.sock')
    if (!reverse) {
      path = join(tmp, 'relay.sock')
      writeFileSync(join(tmp, REMOTE), '')
    }
    const forward = reverse
      ? ['-R', remote + ':' + path]
      : ['-L', path + ':' + remote]
    // An agent asks the browser host for its lease beside the agent socket
    // (handshake.ts). Over -L the caller already logs in as the browser
    // host's user. Over duplex's reverse route the far machine could name
    // any agent granted here, so it reaches an endpoint limited to --agent.
    if (reverse) clean.push(openRoute(dir, agents))
    if (role === 'agent' && !reverse)
      forward.push(
        '-L',
        leaseSocket(path) + ':' + join(setup.stdout, 'lease.sock'),
      )
    else if (reverse && agents.length) {
      const { routeLease } = await import('./lease.js')
      const { createServer } = await import('node:net')
      const routed = join(tmp, 'lease.sock')
      const server = createServer((s) =>
        routeLease(s, leaseSocket(path), agents),
      ).listen(routed)
      await once(server, 'listening')
      clean.push(() => server.close())
      forward.push('-R', join(setup.stdout, 'lease.sock') + ':' + routed)
    } else if (reverse) {
      console.error(
        'No --agent named: agents on ' +
          v.ssh +
          ' get no lease, so none can connect once grants are enforced. Name each with --agent NAME.',
      )
    }
    const tunnel = spawn('ssh', [...opts, '-M', '-NT', ...forward, v.ssh], {
      stdio: ['ignore', 'ignore', 'inherit'],
    })
    clean.push(() => {
      if (tunnel.exitCode === null) tunnel.kill()
    })
    // Set before the wait, so a failed start cleans up too. Moving the marker
    // is atomic: a newer run that took over since the check gets its own back.
    if (reverse)
      clean.push(() =>
        spawnSync(
          'ssh',
          [
            ...opts,
            v.ssh!,
            `cd "$HOME/${remoteDir}" && [ "$(cat duplex)" = ${token} ] && mv duplex duplex.old && { if [ "$(cat duplex.old)" = ${token} ]; then rm -f agent.sock lease.sock; else ln duplex.old duplex; fi; rm -f duplex.old; cd .. && rmdir ${v.session}; }`,
          ],
          { timeout: 5000 },
        ),
      )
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
      const name = v.session
      console.error('Remote agent command: browser-relay mcp --session ' + name)
      console.error(
        'Remote workflow command: browser-relay luau --session ' + name,
      )
      return
    }
  }
  if (cmd === 'serve') {
    const address = viewerAddress(localHost(), v.session)
    // up records the phone viewer's origin and loopback port in view.json.
    const recorded = () => {
      try {
        return JSON.parse(readFileSync(join(dir, 'view.json'), 'utf8'))
      } catch {}
    }
    // Start with the address down, unless a running service holds it.
    if (!(await viewerListens(dir, recorded() ?? {}))) address.withdraw()
    let close: (() => void) | undefined
    clean.push(
      await serve(dir, {
        native: v.passkeys,
        engine: v.engine,
        uploads: v.uploads,
        executablePath: process.env.BROWSER_RELAY_CHROMIUM,
        onStart: (stop) => clean.push(stop),
        onEnd: () => close?.(),
      }),
    )
    const view = recorded()
    // Left behind if the last service was killed.
    rmSync(join(dir, VIEWER_DOWN), { force: true })
    if (view?.origin) {
      close = await phoneViewer(dir, view, undefined, address)
      clean.push(close)
      // Told to stop meanwhile.
      if (stopping) close()
    }
    console.error('Browser ready for session ' + v.session)
  } else if (cmd === 'terminal') {
    const { terminal } = await import('./terminal.js')
    const ui = await terminal(path)
    clean.push(ui.close)
    await ui.done
    await stop()
  } else if (cmd === 'view') {
    const ui = await viewer(path, v['exit-on-close'] ? stop : undefined, {
      origin: v['pair-origin'],
      port: network ? 0 : Number(v.port || 0),
      devices: v['pair-origin'] ? dir : undefined,
    })
    clean.push(ui.close)
    if (v['no-open']) console.log(ui.file)
    else await ui.open()
  } else if (cmd === 'mcp') {
    await mcp(path, command.slice(3))
    await stop()
  } else {
    const c = await client(path)
    const status = await c.call({ op: 'status' })
    console.log(JSON.stringify(status))
    c.close()
    if (status.new_build) console.error(WAITING)
    if (status.policy === 'recording') console.error(RECORDING)
    if (status.provider === 'latch')
      console.error(
        "latch issues agents' leases here" +
          (status.blocked ? `. Now ${status.blocked}` : ''),
      )
    if (status.policy === 'enforced')
      console.error(
        status.policy_damaged ? `This session: ${DAMAGED}` : enforcing(undefined, status),
      )
    const why = !network && !v.ssh && !duplex && viewerDown(dir)
    if (why) console.error('Phone viewer is not listening: ' + why)
    // On the browser host, what needs a person's attention about grants. A
    // duplex session's socket leads to a browser on another host.
    if (!network && !v.ssh && !duplex)
      try {
        const { grantStore, notices } = await import('./grants.js')
        const base = join(homedir(), '.browser-relay')
        for (const line of [
          ...notices(grantStore(base).list()),
          ...routeNotices(openRoutes(base)),
        ])
          console.error(line)
      } catch (e) {
        console.error('Could not read grants: ' + (e as Error).message)
      }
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
