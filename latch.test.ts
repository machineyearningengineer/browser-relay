import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { latchDecides, latchKey, latchSocket, letLatch, setLatch } from './latch.js'
import { policyReport, setSite } from './policy.js'

const KEY = 'c9PTXRESByL3b-gtfdlPQ3ymQY65N8ivte1EF4MnndI'

test('only a person at a terminal changes who decides', async (t) => {
  const base = mkdtempSync('/tmp/br-latch-')
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const dir = join(base, 'work')
  const file = join(dir, 'provider.json')
  const to = { key: KEY, socket: '/nowhere/provider.sock' }
  let said = ''
  let reply = 'n'
  let running: object | undefined
  const person = {
    ask: async () => reply,
    say: (line: string) => void (said += line + '\n'),
    status: async () => running as any,
  }
  await assert.rejects(setLatch(dir, 'work', to, person), /No session work/)
  mkdirSync(dir)
  await assert.rejects(setLatch(dir, 'work', to, { ...person, ask: undefined }), /Only a person/)
  assert.equal(await setLatch(dir, 'work', undefined, person), false)
  assert.equal(await setLatch(dir, 'work', to, person), false)
  assert.ok(!existsSync(file) && !latchDecides(dir))
  reply = 'y'
  await assert.rejects(setLatch(dir, 'work', { ...to, key: 'x' }, person), /not a key latch prints/)
  running = {}
  said = ''
  assert.equal(await setLatch(dir, 'work', to, person), true)
  const host = /latch browser trust ([\w-]{43})\n/.exec(said)
  assert.ok(host, said)
  assert.ok(!said.includes(readFileSync(join(base, 'host.key'), 'utf8').trim()))
  assert.match(said, /until you restart it/)
  assert.equal(latchDecides(dir)?.damaged, false)
  assert.ok(policyReport(base)[0].startsWith("Session work: latch issues and revokes agents' leases"))
  // Set again to the same, it says so, gives the same host key and writes nothing.
  assert.equal(latchKey(dir), KEY)
  const { ino, mtimeMs } = statSync(file)
  said = ''
  assert.equal(letLatch(dir, 'work', to, person.say), host[1])
  assert.equal(said, 'latch already decides for work.\n')
  assert.deepEqual([statSync(file).ino, statSync(file).mtimeMs], [ino, mtimeMs])
  // At another socket, it says that changed.
  said = ''
  letLatch(dir, 'work', { ...to, socket: '/other.sock' }, person.say)
  assert.match(said, /socket there is now \/other\.sock, not \//)
  letLatch(dir, 'work', to, person.say)
  // Sites are allowed in latch there, and ones allowed here say nothing.
  for (const allow of [true, false])
    await assert.rejects(
      setSite(dir, 'work', { agent: 'a', address: 'https://shop.example', allow }, person, {
        allowSite: () => assert.fail('allowed'),
        disallowSite: () => assert.fail('taken back'),
      }),
      /Allow a on the site in latch/,
    )
  writeFileSync(join(dir, 'sites.json'), '{')
  assert.doesNotMatch(policyReport(base).join('\n'), /sites\.json/)
  // Damaged is never read as off, and either switch mends it.
  writeFileSync(file, '{')
  assert.equal(latchDecides(dir)?.damaged, true)
  assert.throws(() => latchKey(dir), /cannot be read/)
  assert.match(policyReport(base)[0], /that setting cannot be read, so agents are allowed nothing/)
  assert.equal(await setLatch(dir, 'work', undefined, person), true)
  assert.ok(!existsSync(file) && !latchDecides(dir))
  writeFileSync(join(dir, 'duplex'), '')
  await assert.rejects(setLatch(dir, 'work', to, person), /on another host/)
})

test("latch's socket is where latch keeps its own", () => {
  assert.equal(latchSocket({ LATCH_HOME: '/l' }), '/l/provider.sock')
  assert.match(latchSocket({}), /\/\.latch\/provider\.sock$/)
})
