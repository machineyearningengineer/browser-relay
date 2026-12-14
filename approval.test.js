// Disposable relying party and authenticator. No account, vault or external site.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright'
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from '@simplewebauthn/server'
import { serve } from './relay.js'
import { client } from './client.js'
import { viewer } from './view.js'

test(
  'device approval stays with the controller, RP verifies once and original session resumes',
  { timeout: 30000 },
  async (t) => {
    const dir = mkdtempSync('/tmp/br-approval-')
    const request = randomUUID(),
      local = '/approve/' + request
    let approved = false,
      expiry = Date.now() + 60000
    const site = createServer((req, res) => {
      res.setHeader('Content-Type', 'text/html')
      if (req.url === '/bad')
        return res.end(
          '<link rel="browser-relay-approval" href="https://other.invalid/">External',
        )
      if (req.url === local) {
        if (approved || Date.now() > expiry) return res.writeHead(410).end()
        return res.end('<h1>Approve this sign-in</h1>')
      }
      if (req.url === '/result')
        return res.end(approved ? 'Approved' : 'Waiting')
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
    b = await chromium.launch()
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
    await go(origin)
    await owner.locator('#control').click()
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
    const rpID = 'localhost'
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
    const options = await generateAuthenticationOptions({
      rpID,
      userVerification: 'required',
    })
    const response = await device.evaluate(
      async (options) =>
        (
          await navigator.credentials.get({
            publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options),
          })
        ).toJSON(),
      options,
    )
    const proof = await verifyAuthenticationResponse({
      response,
      expectedChallenge: options.challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      credential: result.registrationInfo.credential,
      requireUserVerification: true,
    })
    assert(proof.verified)
    assert(Date.now() < expiry)
    approved = true
    assert.equal((await device.request.get(origin + local)).status(), 410)
    await owner.waitForTimeout(300)
    await owner.locator('#control').click()
    await owner.getByText('Agent control', { exact: true }).waitFor()
    assert.match((await inspect()).tree, /Approved/)
    approved = false
    expiry = 0
    assert.equal((await device.request.get(origin + local)).status(), 410)
  },
)
