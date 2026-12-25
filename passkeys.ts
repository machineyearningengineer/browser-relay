// Agent passkeys, the browser's half (src/passkey.rs is the other). Chrome
// hands every WebAuthn request to one extension, which only passes it on. The
// core asks a person, signs, and returns a finished answer or a refusal, so
// neither a page nor the extension ever holds a key. The person's half is
// `browser-relay passkey`, below.
//
// Chrome's own mechanism (chrome.webAuthenticationProxy) needs an installed
// extension, not a flag that opens anything: it is loaded at launch from the
// session's directory, and only while a person has turned passkeys on there.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readBackend } from './backends/host.js'
import { browsers } from './layout.js'
import type { launch } from './pipe.js'
import type { Person } from './policy.js'
import { executable } from './relay.js'

type Browser = Awaited<ReturnType<typeof launch>>

// The key fixes the extension's ID. Its private half was never kept.
const KEY =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAtXVspoOUXqw1yNvIk5GCTUMDcegEImsdDCgDf7aVw1KUCoZVGNY8m6XlKFXtb7TIHB7XPSg1iRVBrpDC1+vMOOqQSdpR3bijeZFzWSib69nGp7CIRH7mM4Nt4OI4ht2ajLZiOIeG+fVYlibsMpzrIuTyfQYABuSZEbuESs1biv+fs9u8WYUR/tXH5ftPBsUPCPUcgHCv3b3bzEIBGf2ebVevoMKGPP4Zx8SUSSyz52FvBcQ+qNu4ptQrSvqE67IQ7di/s6VaHLIcc1YBlGTqS1lJmvCfd1PC+XAE47iTm2b0QuKlzwwYTK0+zU3OV6c4Q/dBX0z8GtbzRON0BzCyFQIDAQAB'
const WORKER =
  'chrome-extension://jphinbbcmjbjlbbmpfiekapinohcmnfi/background.js'
// The largest request passed on. A site's own is a few hundred bytes.
const LARGEST = 64 * 1024

const FILES = {
  'manifest.json': JSON.stringify({
    manifest_version: 3,
    name: 'Browser Relay passkeys',
    description: 'Hands passkey requests to Browser Relay, which asks a person.',
    version: '1',
    permissions: ['webAuthenticationProxy'],
    background: { service_worker: 'background.js' },
    key: KEY,
  }),
  // What is heard before the driver listens waits for it.
  'background.js': `const P = chrome.webAuthenticationProxy
const heard = []
const tell = (kind, requestId, details) => {
  const line = JSON.stringify({ kind, requestId, details })
  if (typeof relay === 'function') relay(line)
  else heard.push(line)
}
const flush = () => { while (heard.length) relay(heard.shift()) }
const ask = (kind, refuse) => ({ requestId, requestDetailsJson: details }) => {
  if (details.length <= ${LARGEST}) tell(kind, requestId, details)
  else refuse({ requestId, error: { name: 'NotAllowedError', message: '' } })
}
P.onIsUvpaaRequest.addListener(({ requestId }) => P.completeIsUvpaaRequest({ requestId, isUvpaa: true }))
P.onCreateRequest.addListener(ask('create', (a) => P.completeCreateRequest(a)))
P.onGetRequest.addListener(ask('get', (a) => P.completeGetRequest(a)))
P.onRequestCanceled.addListener((requestId) => tell('cancel', requestId))
`,
}

/** Whether this is Google's own Chrome, which ignores --load-extension. */
export function googleChrome(binary: string) {
  let path = binary
  try {
    path = realpathSync(binary)
  } catch {}
  return /\/google-chrome(-\w+)?$|\/opt\/google\/chrome(-\w+)?\/|\/Google Chrome( Beta| Dev| Canary)?\.app\//.test(
    path,
  )
}

/** Why agent passkeys cannot start in this session on this host, if so. */
export function unfit(
  dir: string,
  name: string,
  platform: string = process.platform,
  found = browsers().full,
) {
  const saved = (file: string) => {
    try {
      return readFileSync(join(dir, file), 'utf8').trim()
    } catch {}
  }
  if (readBackend(dir))
    return `${name} uses a browser elsewhere, and Relay keeps passkeys only for one it starts itself. Go back first: browser-relay backend local --session ${name}`
  const engine = saved('engine')
  // The headless shell gives way to the full browser when this is turned on.
  const binary = engine === 'shell' ? found : (saved('browser') ?? found)
  if (engine === 'chrome' || (binary && googleChrome(binary)))
    return `${name} runs Google Chrome, which does not take the extension that agent passkeys need. Install Chromium or Chrome for Testing, and start a new session with BROWSER_RELAY_FULL set to it and without --passkeys`
  // Changing it there would lose the session's sign-ins (cdp.ts).
  if (platform === 'darwin' && engine === 'shell')
    return `${name} uses the headless shell, which has no agent passkeys, and on macOS a session keeps its browser. Start a new session with browser-relay serve --engine full --session NAME`
}

/** Writes the extension for one session's browser and says where it is. */
export function extension(dir: string) {
  const path = join(dir, 'passkey-extension')
  mkdirSync(path, { recursive: true, mode: 0o700 })
  for (const [name, text] of Object.entries(FILES))
    writeFileSync(join(path, name), text, { mode: 0o600 })
  return path
}

/** What the core says about a request: an answer for its page, or an error. */
export type Answer = { request: number; response?: object; error?: string }

/**
 * Carries requests between the extension's worker and the core. `emit` takes a
 * line for the core. Listens from now on, for a worker that the browser has
 * yet to report; `ready` settles once the first one is there.
 */
export function proxy(
  { attach, session, events }: Browser,
  emit: (msg: object) => void,
) {
  let worker: string | undefined
  let up!: () => void
  const ready = new Promise<void>((resolve) => (up = resolve))
  // What each open request is for, by the ID the core knows it by. The
  // browser's own is that as a signed number.
  const open = new Map<number, 'get' | 'create'>()
  const run = async (expression: string) => {
    if (!worker) throw Error('No extension')
    const { result, exceptionDetails } = await session(worker)(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
    )
    if (exceptionDetails) throw Error('The extension failed')
    return result.value
  }
  events.on('Target.targetCreated', ({ targetInfo: t }) => {
    if (t.type === 'service_worker' && t.url === WORKER) void hook(t.targetId)
  })
  events.on('Target.detachedFromTarget', ({ sessionId }) => {
    if (sessionId === worker) worker = undefined
  })
  async function hook(targetId: string) {
    try {
      const mine = (worker = await attach(targetId))
      await session(mine)('Runtime.addBinding', { name: 'relay' })
      // The browser reports a worker before its script has run.
      for (let tries = 200; !(await run("typeof P === 'object'")); tries--) {
        if (!tries) throw Error('No script')
        await new Promise((resolve) => setTimeout(resolve, 25))
        if (worker !== mine) return
      }
      // "attached" already, after its worker started again.
      const problem = await run('P.attach().catch(() => {}).then((e) => (flush(), e))')
      if (problem) process.stderr.write(`passkeys: ${problem}\n`)
      else up()
    } catch {
      process.stderr.write('passkeys: the browser did not take the extension\n')
    }
  }
  events.on('Runtime.bindingCalled', ({ name, payload }, source) => {
    if (name !== 'relay' || !source || source !== worker) return
    const { kind, requestId, details } = JSON.parse(payload)
    const request = requestId >>> 0
    if (kind === 'cancel') {
      if (open.delete(request)) emit({ passkey: { request, canceled: true } })
      return
    }
    open.set(request, kind)
    emit({ passkey: { request, kind, details: JSON.parse(details) } })
  })
  return {
    ready,
    async answer({ request, response, error }: Answer) {
      const kind = open.get(request)
      open.delete(request)
      const method =
        kind === 'create' ? 'completeCreateRequest' : 'completeGetRequest'
      const answer = {
        requestId: request | 0,
        ...(response
          ? { responseJson: JSON.stringify(response) }
          : { error: { name: error, message: '' } }),
      }
      const took =
        !!kind &&
        (await run(
          `P.${method}(${JSON.stringify(answer)}).then(() => true, () => false)`,
        ).catch(() => false))
      if (response) emit({ passkey: { request, returned: took === true } })
    },
  }
}

// The person's half.

type Passkey = {
  credential: string
  site: string
  account: string
  created_at_ms: number
  uses: number
}
type Setting = { on: boolean; passkeys: Passkey[] }

function core(dir: string, request: object) {
  const r = spawnSync(executable('browser-relay-core'), ['--passkeys', dir], {
    input: JSON.stringify(request),
    encoding: 'utf8',
    timeout: 20000,
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  let reply
  try {
    reply = JSON.parse(r.stdout)
  } catch {
    throw Error('Browser Relay could not read or change its passkeys')
  }
  if (r.status !== 0 || reply.error) throw Error(reply.error ?? 'Failed')
  return reply
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`

/** One session's passkeys, in words. */
export function passkeyReport(dir: string, name: string) {
  if (!existsSync(dir)) throw Error(`No session ${name} on this host`)
  const { on, passkeys }: Setting = core(dir, { op: 'show' })
  return [
    `Session ${name}: agent passkeys are ${on ? 'on. A person approves each sign-in' : 'off'}`,
    ...passkeys.map(
      (p) =>
        `${p.credential}  ${p.site}  ${JSON.stringify(p.account)}  added ${new Date(p.created_at_ms).toISOString().slice(0, 10)}, used ${plural(p.uses, 'time')}`,
    ),
  ]
}

/** What doctor says of one session, or nothing where passkeys were never on. */
export function passkeyState(dir: string) {
  if (!existsSync(join(dir, 'passkeys.json'))) return
  try {
    const { on, passkeys }: Setting = core(dir, { op: 'show' })
    if (!on && !passkeys.length) return
    return {
      ok: true,
      text: `agent passkeys ${on ? 'on' : 'off'}, ${plural(passkeys.length, 'passkey')}`,
    }
  } catch {
    return {
      ok: false,
      text: 'its agent passkeys cannot be read, so none can be used. passkeys.json there is damaged',
    }
  }
}

/**
 * Turns agent passkeys on or off for one session, or removes one. Like the
 * action policy's switch, no socket offers this: it takes someone at a
 * terminal on the browser host.
 */
export async function setPasskeys(
  dir: string,
  name: string,
  to: { op: 'on' | 'off' } | { op: 'remove'; credential: string },
  { ask, say, status }: Person,
) {
  if (!ask)
    throw Error(
      'Only a person can change agent passkeys. Run this in a terminal on the browser host',
    )
  if (existsSync(join(dir, 'duplex')))
    throw Error(`The browser of ${name} is on another host. Change it there`)
  if (!existsSync(dir)) throw Error(`No session ${name} on this host`)
  const { on, passkeys }: Setting = core(dir, { op: 'show' })
  let question
  if (to.op === 'remove') {
    const one = passkeys.find((p) => p.credential === to.credential)
    if (!one)
      throw Error('No such passkey here. browser-relay passkey lists them')
    say(
      `Its key is deleted and cannot be brought back. Remove it from the account at ${one.site} too, and check that you can still sign in there.`,
    )
    question = `Remove the passkey for ${JSON.stringify(one.account)} at ${one.site}? [y/N] `
  } else if (on === (to.op === 'on')) {
    say(`Agent passkeys are already ${to.op} for ${name}.`)
    return false
  } else if (to.op === 'on') {
    const why = unfit(dir, name)
    if (why) throw Error(why)
    say(
      `In ${name}, an agent can ask to sign in with passkeys kept on this host, and a person approves each sign-in. You add each passkey yourself: take over in the viewer and add it to an account made for the agent. Pages in this browser can no longer use a security key or a passkey from your phone.`,
    )
    question = `Turn agent passkeys on for ${name}? [y/N] `
  } else {
    say(
      `In ${name}, agents can no longer sign in with a passkey. The passkeys are kept, for when you turn this on again.`,
    )
    question = `Turn agent passkeys off for ${name}? [y/N] `
  }
  if (!/^y(es)?$/i.test((await ask(question)).trim())) {
    say('Nothing changed.')
    return false
  }
  const { kept } = core(dir, to)
  say('Saved.')
  if (kept)
    say(
      `Nothing can sign in with it any more, but its key is still in the store: ${kept}`,
    )
  if (to.op !== 'remove' && (await status()))
    say(
      `${name} is running. ${to.op === 'on' ? 'This starts when you restart it' : 'No sign-in is approved from now on, and its browser lets go of passkeys when you restart it'}. A restart can lose open tabs.`,
    )
  return true
}
