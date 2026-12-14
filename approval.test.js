// Disposable relying party and authenticator. No account, vault or external site.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright'
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
} from '@simplewebauthn/server'
import { pendingSignIn } from './auth/site.js'
import { approvalURL } from './auth/approval.js'
import { serve } from './relay.js'
import { client } from './client.js'
import { viewer } from './view.js'

test(
  'device approval stays with the controller, RP verifies once and original session resumes',
  { timeout: 30000 },
  async (t) => {
    const dir = mkdtempSync('/tmp/br-approval-')
    const prefix = '/approve/'
    const session = randomUUID(),
      rpID = 'localhost'
    let response,
      transaction,
      signedIn = false,
      local
    const site = createServer(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store')
      if (req.method === 'POST') {
        if (
          req.headers.origin !== origin ||
          req.headers['content-type'] !== 'application/json' ||
          req.url !== local ||
          !transaction?.available(req.url.slice(prefix.length))
        )
          return res.writeHead(410).end()
        let body = ''
        for await (const chunk of req) body += chunk
        response = JSON.parse(body)
        const ok = await transaction.verify(
          req.url.slice(prefix.length),
          response,
        )
        return res.writeHead(ok ? 204 : 403).end()
      }

      if (req.url === '/device.js') {
        res.setHeader('Content-Type', 'text/javascript')
        return res.end(
          readFileSync(new URL('./auth/device.js', import.meta.url)),
        )
      }
      res.setHeader('Content-Type', 'text/html')
      if (req.url === '/bad')
        return res.end(
          '<link rel="browser-relay-approval" href="https://other.invalid/">External',
        )
      if (req.url === local) {
        if (transaction && !transaction.available(req.url.slice(prefix.length)))
          return res.writeHead(410).end()
        return res.end(`<h1>Approve this sign-in</h1>
          <p>Test account on the remote test browser</p>
          <button disabled>Approve</button>
          <script type="module">
            import { approveSignIn } from '/device.js'
            const button = document.querySelector('button')
            button.disabled = false
            button.onclick = async () => {
              button.disabled = true
              try {
                await approveSignIn(${JSON.stringify(options)})
                button.textContent = 'Signed in'
              } catch {
                button.textContent = 'Not approved'
              }
            }
          </script>`)
      }
      if (req.url === '/result') {
        if (req.headers.cookie !== 'sid=' + session)
          return res.writeHead(403).end()
        if (transaction?.consume(session)) signedIn = true
        return res.end(signedIn ? 'Approved' : 'Waiting')
      }
      if (req.url !== '/') return res.writeHead(404).end()
      res.setHeader(
        'Set-Cookie',
        'sid=' + session + '; HttpOnly; SameSite=Strict; Path=/',
      )
      res.end(
        '<link rel="browser-relay-approval" href="' +
          local +
          '"><h1>Waiting</h1><script>setInterval(async()=>{document.querySelector("h1").textContent=await (await fetch("/result")).text()},100)</script>',
      )
    }).listen(0, 'localhost')
    await once(site, 'listening')
    const origin = 'http://localhost:' + site.address().port
    let stop, c, ui, b
    t.after(async () => {
      delete process.env.BROWSER_RELAY_TEST_ORIGIN
      c?.close()
      ui?.close()
      await b?.close()
      await stop?.()
      site.close()
      rmSync(dir, { recursive: true, force: true })
    })
    process.env.BROWSER_RELAY_TEST_ORIGIN = origin
    stop = await serve(dir)
    c = await client(join(dir, 'agent.sock'))
    ui = await viewer(join(dir, 'viewer.sock'))
    b = await chromium.launch({ chromiumSandbox: true })
    const owner = await b.newPage(),
      other = await b.newPage()
    for (const p of [owner, other]) {
      p.setDefaultTimeout(6000)
      await p.goto('file://' + ui.file)
      await p.locator('#control:enabled').waitFor()
    }
    const inspect = async () =>
      c.call({ op: 'inspect', epoch: (await c.call({ op: 'status' })).epoch })
    const go = async (url) => {
      const s = await inspect()
      await c.call({ op: 'goto', url, epoch: s.epoch, ticket: s.last.next })
      await inspect()
    }
    await go(origin + '/bad')
    await owner.locator('#control').click()
    await owner.locator('#device').click()
    await owner.getByText(/no compatible approval/).waitFor()
    await owner.locator('#control').click()
    await owner.getByText('Agent control', { exact: true }).waitFor()
    const options = await generateAuthenticationOptions({
      rpID,
      userVerification: 'required',
    })
    const binding = { session, origin, rpID, challenge: options.challenge }
    const id = randomUUID()
    local = prefix + id
    await go(origin)
    const parked = c.call({
      op: 'handoff',
      epoch: (await c.call({ op: 'status' })).epoch,
      wait: true,
    })
    await owner.getByText('Paused', { exact: true }).waitFor()
    await owner.locator('#control').click()
    await owner.locator('#device').click()
    await owner.locator('#approval a').waitFor()
    await owner.keyboard.press('Escape')
    assert.equal(await owner.locator('#approval a').getAttribute('href'), null)
    await owner.locator('#device').click()
    await owner.locator('#approval a').waitFor()
    await other.getByText('Another viewer has control').waitFor()
    assert.equal(await other.locator('#approval a').getAttribute('href'), null)
    await assert.rejects(
      c.call({
        op: 'device_approval',
        epoch: (await c.call({ op: 'status' })).epoch,
      }),
    )
    const [device] = await Promise.all([
      owner.waitForEvent('popup'),
      owner.locator('#approval a').click(),
    ])
    await device.getByText('Approve this sign-in').waitFor()
    assert.equal(device.url(), origin + local)
    const auth = await device.context().newCDPSession(device)
    await auth.send('WebAuthn.enable')
    await auth.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    })
    const reg = await generateRegistrationOptions({
      rpID,
      rpName: 'Synthetic portal',
      userName: 'test',
      authenticatorSelection: {
        residentKey: 'required',
        userVerification: 'required',
      },
    })
    const registration = await device.evaluate(
      async (options) =>
        (
          await navigator.credentials.create({
            publicKey:
              PublicKeyCredential.parseCreationOptionsFromJSON(options),
          })
        ).toJSON(),
      reg,
    )
    const result = await verifyRegistrationResponse({
      response: registration,
      expectedChallenge: reg.challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: true,
    })
    assert(result.verified)
    binding.credential = result.registrationInfo.credential
    transaction = pendingSignIn({ ...binding, id })
    assert.equal(signedIn, false)
    await device.getByRole('button', { name: 'Approve' }).click()
    await device.getByText('Signed in', { exact: true }).waitFor()
    const replay = await device.request.post(origin + local, {
      headers: { Origin: origin },
      data: response,
    })
    assert.equal(replay.status(), 410)
    assert.equal((await device.request.get(origin + '/result')).status(), 403)
    assert.equal((await device.request.get(origin + local)).status(), 410)
    await new Promise((resolve, reject) => {
      const deadline = Date.now() + 5000
      const poll = () => {
        if (signedIn) return resolve()
        if (Date.now() > deadline) return reject(Error('Approval timed out'))
        setTimeout(poll, 25)
      }
      poll()
    })
    await owner.locator('#control').click()
    await owner.getByText('Agent control', { exact: true }).waitFor()
    const resumed = await parked
    assert.equal(resumed.mode, 'agent')
    await assert.rejects(
      c.call({
        op: 'click',
        selector: 'button',
        epoch: resumed.epoch,
        ticket: resumed.last.next,
      }),
      /Inspect before acting/,
    )
    assert.match((await inspect()).tree, /Approved/)
    assert.equal(transaction.consume(session), false)
    const race = pendingSignIn(binding)
    assert.deepEqual(
      await Promise.all([
        race.verify(race.id, response),
        race.verify(race.id, response),
      ]),
      [true, false],
    )
    assert.equal(race.consume(randomUUID()), false)
    assert.equal(race.consume(session), true)
    assert.equal(race.consume(session), false)
    const cancelled = pendingSignIn(binding)
    const verifying = cancelled.verify(cancelled.id, response)
    cancelled.cancel()
    assert.equal(await verifying, false)
    assert.equal(cancelled.consume(session), false)
    let now = 0
    const expired = pendingSignIn({ ...binding, clock: () => now })
    now = 60000
    assert.equal(await expired.verify(expired.id, response), false)
    const invalid = pendingSignIn({ ...binding, challenge: randomUUID() })
    assert.equal(await invalid.verify(invalid.id, response), false)
  },
)

test('rejects insecure, ambiguous or cross-site invitations', () => {
  for (const link of [
    '//other.invalid',
    'https://site.invalid:444',
    'https://user@site.invalid/',
    'blob:https://site.invalid/id',
    'javascript:void(0)',
    'http://site.invalid',
    '',
    null,
    'https://[',
  ]) {
    assert.equal(approvalURL('https://site.invalid/login', link), undefined)
  }
  assert.equal(approvalURL('http://localhost/', '/approve'), undefined)
})
