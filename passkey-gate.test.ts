// Lane I1's agent-passkey gate (docs/spikes/agent-passkey.md): can one
// approval ever give more than one assertion? The prototype below lives only
// in this test. Synthetic site on localhost, throwaway keys and profiles.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
} from 'node:crypto'
import { once } from 'node:events'
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { verifyAuthenticationResponse, verifyRegistrationResponse } from '@simplewebauthn/server'
import { browsers } from './layout.js'
import { connect, pipeTransport } from './transport.js'

const RP = 'localhost'
const b64 = (data: Uint8Array | string) => Buffer.from(data).toString('base64url')
const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest()
const challenge = () => b64(randomBytes(32))

// The prototype signer. The private key stays in this process: Chrome only
// ever gets a finished assertion, so nothing a page does can produce another.

type Request = { requestId: number; challenge: string; rpId: string; origin: string; top: boolean }
type Bound = Request & { run: string; agent: string; epoch: number; expires: number }
type Durable = { counter: number; approvals: Record<string, Bound>; consumed: string[] }

class Signer {
  signatures: { approval: string; challenge: string; counter: number }[] = []
  revoked = false
  now = () => Date.now()
  readonly id = randomBytes(16)
  readonly user = randomBytes(8)
  readonly keys = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  #file: string
  #origin: string
  constructor(file: string, origin: string) {
    this.#file = file
    this.#origin = origin
  }
  // Read back every time: what a restarted Relay would know.
  read(): Durable {
    return existsSync(this.#file)
      ? JSON.parse(readFileSync(this.#file, 'utf8'))
      : { counter: 0, approvals: {}, consumed: [] }
  }
  #write(state: Durable) {
    const fd = openSync(this.#file + '.tmp', 'w', 0o600)
    writeFileSync(fd, JSON.stringify(state))
    fsyncSync(fd)
    closeSync(fd)
    renameSync(this.#file + '.tmp', this.#file)
  }
  // A person approved this one request, as the browser described it.
  approve(request: Request, run: string, ttl = 60_000, agent = 'agent', epoch = 1) {
    const id = randomUUID()
    const state = this.read()
    state.approvals[id] = { ...request, run, agent, epoch, expires: this.now() + ttl }
    this.#write(state)
    return id
  }
  // Consumes the approval, then signs what was approved. No await between the
  // checks and the signature, so nothing can run in the middle.
  assert(approval: string, request: Request, run: string, agent = 'agent', epoch = 1, crash = false) {
    const state = this.read()
    const bound = state.approvals[approval]
    if (!bound) throw Error('not approved')
    if (this.revoked) throw Error('revoked')
    if (state.consumed.includes(approval)) throw Error('already used')
    if (this.now() >= bound.expires) throw Error('expired')
    if (request.rpId !== RP || request.origin !== this.#origin || !request.top) throw Error('wrong site')
    const { expires: _, ...want } = bound
    const got: Omit<Bound, 'expires'> = { ...request, run, agent, epoch }
    for (const key of Object.keys(want) as (keyof typeof want)[])
      if (want[key] !== got[key]) throw Error('not the approved ' + key)
    state.consumed.push(approval)
    state.counter++
    this.#write(state)
    if (crash) throw Error('crashed')
    const clientData = JSON.stringify({
      type: 'webauthn.get',
      challenge: bound.challenge,
      origin: bound.origin,
      crossOrigin: false,
    })
    const data = this.#data(0x05, state.counter)
    this.signatures.push({ approval, challenge: bound.challenge, counter: state.counter })
    return this.#credential({
      clientDataJSON: b64(clientData),
      authenticatorData: b64(data),
      signature: b64(sign('sha256', Buffer.concat([data, sha256(clientData)]), this.keys.privateKey)),
      userHandle: b64(this.user),
    })
  }
  // Registration, with attestation "none".
  attest(request: Request) {
    const clientData = JSON.stringify({
      type: 'webauthn.create',
      challenge: request.challenge,
      origin: request.origin,
      crossOrigin: false,
    })
    const data = Buffer.concat([
      this.#data(0x45, 0),
      Buffer.alloc(16),
      Buffer.from([0, this.id.length]),
      this.id,
      cose(this),
    ])
    return this.#credential({
      clientDataJSON: b64(clientData),
      // {"fmt": "none", "attStmt": {}, "authData": data}
      attestationObject: b64(
        Buffer.concat([
          Buffer.from('a363666d74646e6f6e656761747453746d74a068617574684461746158', 'hex'),
          Buffer.from([data.length]),
          data,
        ]),
      ),
      authenticatorData: b64(data),
      publicKey: b64(this.keys.publicKey.export({ type: 'spki', format: 'der' })),
      publicKeyAlgorithm: -7,
      transports: ['internal'],
    })
  }
  #data(flags: number, counter: number) {
    const tail = Buffer.alloc(5)
    tail[0] = flags
    tail.writeUInt32BE(counter, 1)
    return Buffer.concat([sha256(RP), tail])
  }
  #credential(response: object) {
    return {
      id: b64(this.id),
      rawId: b64(this.id),
      type: 'public-key',
      authenticatorAttachment: 'platform',
      clientExtensionResults: {},
      response,
    }
  }
}

// A disposable Chrome over inherited pipes, as Relay runs it, with the
// extension that hands WebAuthn requests to this process.

const EXTENSION = {
  'manifest.json': JSON.stringify({
    manifest_version: 3,
    name: 'Relay passkey gate',
    version: '1',
    permissions: ['webAuthenticationProxy'],
    background: { service_worker: 'background.js' },
  }),
  'background.js': `
    const P = chrome.webAuthenticationProxy
    const tell = (kind) => (event) => relay(JSON.stringify({ kind, event }))
    P.onIsUvpaaRequest.addListener(({ requestId }) => P.completeIsUvpaaRequest({ requestId, isUvpaa: true }))
    P.onCreateRequest.addListener(tell('create'))
    P.onGetRequest.addListener(tell('get'))
    P.onRequestCanceled.addListener(tell('cancel'))`,
}

const PAGE = `<!doctype html><title>Synthetic site</title><script>
const bytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))
var abort
async function get(challenge, rpId = 'localhost', extensions = undefined) {
  abort = new AbortController()
  try {
    const publicKey = { challenge: bytes(challenge), rpId, userVerification: 'required', timeout: 60000, extensions }
    return { ok: (await navigator.credentials.get({ publicKey, signal: abort.signal })).toJSON() }
  } catch (e) { return { error: e.name } }
}
async function create(challenge) {
  const publicKey = { challenge: bytes(challenge), rp: { id: 'localhost', name: 'Site' },
    user: { id: new Uint8Array([1]), name: 'agent', displayName: 'Agent' },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' } }
  try { return { ok: (await navigator.credentials.create({ publicKey })).toJSON() } }
  catch (e) { return { error: e.name } }
}
// Ask again as soon as each answer arrives, until one is refused.
async function repeat(challenge) {
  const ok = []
  while (ok.length < 5) {
    const r = await Promise.race([get(challenge), new Promise((d) => setTimeout(d, 300, {}))])
    if (!r.ok) { abort.abort(); return ok }
    ok.push(r.ok)
  }
  return ok
}
function frame(src = '/') {
  const f = document.createElement('iframe')
  f.allow = 'publickey-credentials-get *'
  f.src = src
  return new Promise((done) => { f.onload = () => done(f); document.body.append(f) })
}
// Lets a page of another origin start one in this frame.
if (parent !== window) addEventListener('message', async (e) => parent.postMessage(await get(e.data), '*'))
</script><body>`

type Result = { ok?: any; error?: string }

class Chrome {
  run: string = randomUUID()
  requests: Request[] = []
  canceled = new Set<number>()
  child!: ChildProcess
  cdp!: ReturnType<typeof connect>
  worker!: string
  lost = false
  static async start(profile: string, proxy = true) {
    const it = new Chrome()
    const { full } = browsers()
    assert.ok(full, 'full Chromium: npm run browsers')
    it.child = spawn(
      full,
      [
        '--remote-debugging-pipe',
        '--enable-unsafe-extension-debugging',
        '--headless',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
        '--disable-sync',
        process.platform === 'darwin' ? '--use-mock-keychain' : '--password-store=basic',
        '--user-data-dir=' + profile,
        'about:blank',
      ],
      { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] },
    )
    it.cdp = connect(
      pipeTransport(it.child.stdio[3] as Writable, it.child.stdio[4] as Readable),
      () => (it.lost = true),
    )
    it.cdp.events.on('Runtime.bindingCalled', ({ name, payload }, session) => {
      if (name === 'relay' && session === it.worker) it.#hear(JSON.parse(payload))
    })
    it.cdp.timeout(8000)
    try {
      if (proxy) await it.#extend(profile + '-extension')
    } catch (e) {
      await it.kill()
      throw e
    }
    return it
  }
  async #extend(dir: string) {
    const root = this.cdp.session()
    mkdirSync(dir, { recursive: true })
    for (const [name, text] of Object.entries(EXTENSION)) writeFileSync(join(dir, name), text)
    const { id } = await root('Extensions.loadUnpacked', { path: dir })
    const url = `chrome-extension://${id}/background.js`
    const target = await until(async () => {
      const { targetInfos } = await root('Target.getTargets', { filter: [{ type: 'service_worker' }] })
      return targetInfos.find((t) => t.url === url)
    })
    this.worker = (await root('Target.attachToTarget', { targetId: target.targetId, flatten: true })).sessionId
    const send = this.cdp.session(this.worker)
    await send('Runtime.addBinding', { name: 'relay' })
    await until(() => this.evaluate(this.worker, 'typeof P === "object"'))
    const attached = await this.evaluate(this.worker, 'P.attach().then((e) => e ?? "attached")')
    assert.equal(attached, 'attached')
  }
  #hear({ kind, event }: { kind: string; event: any }) {
    if (kind === 'cancel') this.canceled.add(event)
    else {
      const details = JSON.parse(event.requestDetailsJson)
      // Written by the browser, not the page.
      const from = details.extensions.remoteDesktopClientOverride
      this.requests.push({
        requestId: event.requestId,
        challenge: details.challenge,
        rpId: details.rpId ?? details.rp?.id,
        origin: from.origin,
        top: from.sameOriginWithAncestors,
      })
    }
  }
  async heard(count: number) {
    await until(async () => this.requests.length >= count)
    return this.requests
  }
  async evaluate(session: string, expression: string) {
    const { result, exceptionDetails } = await this.cdp.session(session)('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })
    if (exceptionDetails) throw Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
    return result.value
  }
  async open(url: string) {
    const root = this.cdp.session()
    const { targetId } = await root('Target.createTarget', { url })
    const { sessionId } = await root('Target.attachToTarget', { targetId, flatten: true })
    await until(async () => await this.evaluate(sessionId, 'document.readyState === "complete" && typeof get === "function"'))
    return {
      sessionId,
      send: this.cdp.session(sessionId),
      eval: (js: string) => this.evaluate(sessionId, js),
      close: () => root('Target.closeTarget', { targetId }),
    }
  }
  #complete(method: string, requestId: number, answer: object) {
    return this.evaluate(
      this.worker,
      `P.${method}(${JSON.stringify({ requestId, ...answer })}).then(() => true, () => false)`,
    )
  }
  answer = (requestId: number, credential: object) =>
    this.#complete('completeGetRequest', requestId, { responseJson: JSON.stringify(credential) })
  answerCreate = (requestId: number, credential: object) =>
    this.#complete('completeCreateRequest', requestId, { responseJson: JSON.stringify(credential) })
  refuse = (requestId: number) =>
    this.#complete('completeGetRequest', requestId, { error: { name: 'NotAllowedError', message: 'Not approved' } })
  async kill() {
    if (this.child.exitCode !== null || this.child.signalCode) return
    const gone = once(this.child, 'exit')
    this.child.kill('SIGKILL')
    await gone
  }
}

async function until<T>(check: () => Promise<T | undefined | false>, ms = 10_000): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > end) throw Error('Timed out: ' + check)
    await new Promise((r) => setTimeout(r, 10))
  }
}
const settle = (ms = 200) => new Promise((r) => setTimeout(r, ms))

let dir: string, site: Server, other: Server, origin: string, otherOrigin: string, chrome: Chrome
before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'relay-passkey-'))
  const listen = async () => {
    const server = createServer((_, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE))
    await once(server.listen(0, '127.0.0.1'), 'listening')
    return server
  }
  ;[site, other] = [await listen(), await listen()]
  const at = (server: Server) => 'http://localhost:' + (server.address() as AddressInfo).port
  origin = at(site)
  otherOrigin = at(other)
  chrome = await Chrome.start(join(dir, 'main'))
})
after(async () => {
  await chrome?.kill()
  site?.close()
  other?.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

let serial = 0
const signer = () => new Signer(join(dir, `signer-${serial++}.json`), origin)
const verify = (key: Signer, response: any, expectedChallenge: string, counter = 0) =>
  verifyAuthenticationResponse({
    response,
    expectedChallenge,
    expectedOrigin: origin,
    expectedRPID: RP,
    requireUserVerification: true,
    credential: { id: b64(key.id), publicKey: cose(key), counter },
  })
// COSE_Key {1: 2, 3: -7, -1: 1, -2: x, -3: y}
const cose = (key: Signer) => {
  const jwk = key.keys.publicKey.export({ format: 'jwk' })
  return new Uint8Array(
    Buffer.concat([
      Buffer.from('a5010203262001215820', 'hex'),
      Buffer.from(jwk.x!, 'base64url'),
      Buffer.from('225820', 'hex'),
      Buffer.from(jwk.y!, 'base64url'),
    ]),
  )
}
// Wait for the next `count` requests the browser hands over.
async function requests(count: number, start: () => Promise<unknown>) {
  const from = chrome.requests.length
  const running = start()
  running.catch(() => {})
  await chrome.heard(from + count)
  return { asked: chrome.requests.slice(from), running }
}

test('a site registers and accepts an assertion signed outside Chrome', async () => {
  const key = signer()
  const page = await chrome.open(origin)
  const first = challenge()
  const made = await requests(1, () => page.eval(`create("${first}")`))
  assert.equal(await chrome.answerCreate(made.asked[0].requestId, key.attest(made.asked[0])), true)
  const registered = (await made.running) as Result
  const checked = await verifyRegistrationResponse({
    response: registered.ok,
    expectedChallenge: first,
    expectedOrigin: origin,
    expectedRPID: RP,
  })
  assert.equal(checked.verified, true)
  assert.equal(checked.registrationInfo!.credential.id, b64(key.id))

  let counter = 0
  for (let i = 0; i < 2; i++) {
    const c = challenge()
    const { asked, running } = await requests(1, () => page.eval(`get("${c}")`))
    assert.deepEqual(asked[0], { requestId: asked[0].requestId, challenge: c, rpId: RP, origin, top: true })
    const approval = key.approve(asked[0], chrome.run)
    assert.equal(await chrome.answer(asked[0].requestId, key.assert(approval, asked[0], chrome.run)), true)
    const { ok } = (await running) as Result
    const result = await verify(key, ok, c, counter)
    assert.equal(result.verified, true)
    assert.ok(result.authenticationInfo.newCounter > counter)
    counter = result.authenticationInfo.newCounter
  }
  await page.close()
})

// Give every ceremony the page has open the same approval, as a careless or
// racing caller would. Returns why each refused one was refused.
async function answerAll(key: Signer, approval: string, asked: Request[]) {
  const refused: string[] = []
  await Promise.all(
    asked.map(async (request) => {
      let credential
      try {
        credential = key.assert(approval, request, chrome.run)
      } catch (e) {
        refused.push((e as Error).message)
        return chrome.refuse(request.requestId)
      }
      return chrome.answer(request.requestId, credential)
    }),
  )
  return refused
}

test('racing ceremonies get one assertion between them, even for the approved challenge', async () => {
  const key = signer()
  // The page, a frame in it and seven more tabs all ask with the challenge a
  // person approved. Chrome itself refuses a second request inside one page.
  const [page, ...tabs] = await Promise.all(Array.from({ length: 8 }, () => chrome.open(origin)))
  await page.eval('frame()')
  const c = challenge()
  const { asked, running } = await requests(8, () =>
    Promise.all([
      page.eval(`Promise.all([get("${c}"), frames[0].get("${c}")])`),
      ...tabs.map((tab) => tab.eval(`get("${c}")`)),
    ]),
  )
  assert.equal(asked.length, 8)
  const approval = key.approve(asked[4], chrome.run)
  await answerAll(key, approval, asked)
  const results = ((await running) as (Result | Result[])[]).flat()
  assert.equal(results.filter((r) => r.ok).length, 1)
  assert.equal(results.filter((r) => r.error === 'NotAllowedError').length, 7)
  assert.equal(results.filter((r) => r.error === 'OperationError').length, 1)
  assert.deepEqual(key.signatures.map((s) => s.approval), [approval])

  // Asking again with the same challenge afterwards needs its own approval.
  const again = await requests(1, () => page.eval(`get("${c}")`))
  await answerAll(key, approval, again.asked)
  assert.equal(((await again.running) as Result).error, 'NotAllowedError')
  assert.equal(key.signatures.length, 1)
  await Promise.all([page, ...tabs].map((p) => p.close()))
})

test('an approval signs only what was approved', async () => {
  const key = signer()
  const [page, tab] = await Promise.all([chrome.open(origin), chrome.open(origin)])
  const [c, swapped] = [challenge(), challenge()]
  const { asked, running } = await requests(2, () =>
    Promise.all([page.eval(`get("${c}")`), tab.eval(`get("${swapped}")`)]),
  )
  const good = asked.find((r) => r.challenge === c)!
  const bad = asked.find((r) => r.challenge === swapped)!
  const approval = key.approve(good, chrome.run)
  const tryWith = (request: Request, run = chrome.run, agent?: string, epoch?: number) => () =>
    key.assert(approval, request, run, agent, epoch)
  assert.throws(tryWith({ ...good, challenge: swapped }), /approved challenge/)
  assert.throws(tryWith({ ...bad, challenge: c }), /approved requestId/)
  assert.throws(tryWith(good, 'another browser run'), /approved run/)
  assert.throws(tryWith(good, chrome.run, 'other-agent'), /approved agent/)
  assert.throws(tryWith(good, chrome.run, 'agent', 2), /approved epoch/)
  assert.throws(tryWith({ ...good, origin: otherOrigin }), /wrong site/)
  assert.throws(tryWith({ ...good, rpId: 'example.com' }), /wrong site/)
  // None of those spent it. The other ceremony cannot use it either.
  await answerAll(key, approval, [bad, good])
  const [first, second] = (await running) as Result[]
  assert.equal((await verify(key, first.ok, c)).verified, true)
  assert.equal(second.error, 'NotAllowedError')
  assert.equal(key.signatures.length, 1)
  await Promise.all([page.close(), tab.close()])
})

test('the browser, not the page, names the site that asks', async () => {
  const key = signer()
  const page = await chrome.open(origin)
  // Another origin in a frame, allowed by the page to use passkeys.
  await page.eval(`frame("${otherOrigin}")`)
  const c = challenge()
  const { asked, running } = await requests(1, () =>
    page.eval(`new Promise((done) => {
      addEventListener('message', (e) => done(e.data), { once: true })
      frames[0].postMessage("${c}", '*')
    })`),
  )
  assert.equal(asked[0].origin, otherOrigin)
  assert.equal(asked[0].top, false)
  const approval = key.approve(asked[0], chrome.run)
  assert.deepEqual(await answerAll(key, approval, asked), ['wrong site'])
  assert.equal(((await running) as Result).error, 'NotAllowedError')

  // A page may not ask for another site's passkey: Chrome stops it first.
  const count = chrome.requests.length
  assert.equal((await page.eval(`get("${c}", "example.com")`)).error, 'SecurityError')
  assert.equal(chrome.requests.length, count)
  // Nor may it claim an origin through the field the browser uses.
  const claim = JSON.stringify({ remoteDesktopClientOverride: { origin: otherOrigin, sameOriginWithAncestors: true } })
  const claimed = await requests(1, () => page.eval(`get("${c}", "localhost", ${claim})`))
  assert.equal(claimed.asked[0].origin, origin)
  await chrome.refuse(claimed.asked[0].requestId)
  assert.equal(((await claimed.running) as Result).error, 'NotAllowedError')
  // Nor can it reach the extension or its channel.
  assert.deepEqual(await page.eval('[typeof relay, typeof chrome?.runtime?.sendMessage]'), ['undefined', 'undefined'])
  assert.equal(key.signatures.length, 0)
  await page.close()
})

test('a cancelled, expired or revoked approval signs nothing', async () => {
  const page = await chrome.open(origin)
  const ask = () => requests(1, () => page.eval(`get("${challenge()}")`))

  const cancelled = signer()
  let { asked, running } = await ask()
  let approval = cancelled.approve(asked[0], chrome.run)
  await page.eval('abort.abort()')
  assert.equal(((await running) as Result).error, 'AbortError')
  await until(async () => chrome.canceled.has(asked[0].requestId))
  // Even an answer that crosses the cancel reaches no page.
  const late = cancelled.assert(approval, asked[0], chrome.run)
  assert.equal(await chrome.answer(asked[0].requestId, late), false)
  assert.throws(() => cancelled.assert(approval, asked[0], chrome.run), /already used/)

  const expired = signer()
  ;({ asked, running } = await ask())
  let now = 1000
  expired.now = () => now
  approval = expired.approve(asked[0], chrome.run, 500)
  now = 1500
  assert.deepEqual(await answerAll(expired, approval, asked), ['expired'])
  assert.equal(((await running) as Result).error, 'NotAllowedError')

  const revoked = signer()
  ;({ asked, running } = await ask())
  approval = revoked.approve(asked[0], chrome.run)
  revoked.revoked = true
  assert.deepEqual(await answerAll(revoked, approval, asked), ['revoked'])
  assert.equal(((await running) as Result).error, 'NotAllowedError')
  assert.equal(expired.signatures.length + revoked.signatures.length, 0)
  await page.close()
})

test('a crash mid-ceremony never leaves a second assertion', async () => {
  const profile = join(dir, 'crash')
  const key = signer()
  const c = challenge()
  const main = chrome
  try {
    chrome = await Chrome.start(profile)
    let page = await chrome.open(origin)
    let { asked } = await requests(1, () => page.eval(`get("${c}")`))
    // Relay dies after consuming the approval and before signing.
    const dead = key.approve(asked[0], chrome.run)
    assert.throws(() => key.assert(dead, asked[0], chrome.run, 'agent', 1, true), /crashed/)
    assert.throws(() => key.assert(dead, asked[0], chrome.run), /already used/)
    assert.equal(key.signatures.length, 0)

    // The browser dies with an approval still open.
    const open = key.approve(asked[0], chrome.run)
    await chrome.kill()
    chrome = await Chrome.start(profile)
    page = await chrome.open(origin)
    const next = await requests(1, () => page.eval(`get("${c}")`))
    // Same page, same challenge, but not the request a person approved.
    assert.match((await answerAll(key, open, next.asked))[0], /not the approved/)
    assert.equal(((await next.running) as Result).error, 'NotAllowedError')
    assert.equal(key.signatures.length, 0)

    // The next approved one works, and its counter skips the lost one.
    const last = await requests(1, () => page.eval(`get("${c}")`))
    await answerAll(key, key.approve(last.asked[0], chrome.run), last.asked)
    const result = await verify(key, ((await last.running) as Result).ok, c)
    assert.equal(result.authenticationInfo.newCounter, 2)
  } finally {
    await chrome.kill()
    chrome = main
  }
})

// On a Mac, Chrome could ask the person's own Touch ID here.
const mac = process.platform === 'darwin' && 'could open a system prompt'
test('without the extension a page gets no assertion at all', { skip: mac }, async () => {
  const plain = await Chrome.start(join(dir, 'plain'), false)
  try {
    const page = await plain.open(origin)
    const asking = page.eval(`get("${challenge()}")`)
    const first = await Promise.race([asking, settle(1500)])
    if (!first) await page.eval('abort.abort()')
    assert.equal(((await asking) as Result).ok, undefined)
  } finally {
    await plain.kill()
  }
})

// Why not Chrome's own virtual authenticator: these show what it lets a page do.

async function virtual(page: Awaited<ReturnType<Chrome['open']>>, key: Signer) {
  await page.send('WebAuthn.enable', {})
  const { authenticatorId } = await page.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
    },
  })
  const load = () =>
    page.send('WebAuthn.addCredential', {
      authenticatorId,
      credential: {
        credentialId: key.id.toString('base64'),
        isResidentCredential: true,
        rpId: RP,
        privateKey: key.keys.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
        userHandle: key.user.toString('base64'),
        signCount: 0,
      },
    })
  const remove = () =>
    page.send('WebAuthn.removeCredential', { authenticatorId, credentialId: key.id.toString('base64') })
  const present = (enabled: boolean) =>
    page.send('WebAuthn.setAutomaticPresenceSimulation', { authenticatorId, enabled })
  return { load, remove, present }
}

test("Chrome's virtual authenticator signs any challenge, and again before Relay can react", async (t) => {
  const plain = await Chrome.start(join(dir, 'virtual'), false)
  try {
    const page = await plain.open(origin)
    const key = signer()
    const device = await virtual(page, key)

    // Loaded for one approved challenge, it signs whichever the page sends.
    const swapped = challenge()
    await device.load()
    const { ok } = await page.eval(`get("${swapped}")`)
    assert.equal((await verify(key, ok, swapped)).verified, true)
    await device.remove()

    // Relay removes the credential when it hears of the first assertion. A
    // page that asks again at once can get more first: sometimes when Relay
    // reacts immediately, always when it is 100 ms late.
    const round = async (late: number) => {
      await device.load()
      const removed = new Promise<void>((done) =>
        plain.cdp.events.once('WebAuthn.credentialAsserted', () =>
          setTimeout(() => device.remove().then(done, done), late),
        ),
      )
      const c = challenge()
      const signed = await page.eval(`repeat("${c}")`)
      await removed
      for (const response of signed) assert.equal((await verify(key, response, c)).verified, true)
      return signed.length as number
    }
    const counts: number[] = []
    for (let i = 0; i < Number(process.env.GATE_ROUNDS ?? 5); i++) counts.push(await round(0))
    t.diagnostic('assertions per approval, removed at once: ' + counts.join(' '))
    const late = await round(100)
    t.diagnostic('assertions per approval, removed 100 ms later: ' + late)
    assert.ok(late > 1)

    // Turning presence simulation off does not help. A ceremony started then
    // stays stuck after it is turned on, and later ones are signed freely.
    await device.present(false)
    await device.load()
    const held = page.eval(`get("${swapped}")`)
    assert.equal(await Promise.race([held, settle(300)]), undefined)
    await device.present(true)
    assert.equal(await Promise.race([held, settle(300)]), undefined)
    await page.eval('abort.abort()')
    assert.equal((await page.eval(`repeat("${swapped}")`)).length, 5)
  } finally {
    await plain.kill()
  }
})
