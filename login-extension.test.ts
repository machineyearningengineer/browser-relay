// The parts of the extension that need no Chrome: its cryptography against the
// contract's fixed runs, and what it does with the host's word (P5).
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Chacha20Poly1305 } from '@hpke/chacha20poly1305'
import { CipherSuite, HkdfSha256 } from '@hpke/core'
import { DhkemX25519HkdfSha256 } from '@hpke/dhkem-x25519'
import { fromB64, jarAad, newIdentity, openEnvelope, prove, sealJar, signEnvelope, toB64, utf8 } from './extension/crypto.js'
import * as device from './extension/device.js'
import { address } from './extension/address.js'
import { syncLines } from './sync.js'
import type { SyncState } from './seam/v1/ts/types.js'

const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`../seam/v1/fixtures/${name}.json`, import.meta.url), 'utf8'))
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')

test('pairing gives the contract’s own run', async () => {
  const f = fixture('pairing')
  const [hello, share, reply, confirm] = f.messages
  const x = BigInt('0x' + f.x)
  const run = (code: string) => prove(code, hello, share.capabilities, fromB64(share.key), x)
  const me = await run(f.code)
  assert.equal(toB64(me.share), share.share)
  const answer = [reply.key, reply.share, reply.confirm].map(fromB64) as [Uint8Array, Uint8Array, Uint8Array]
  assert.equal(toB64(me.finish(...answer)), confirm.confirm)
  // Another code, key or share proves nothing.
  const wrong = await run('482914')
  assert.throws(() => wrong.finish(...answer))
  assert.throws(() => me.finish(fromB64(share.key), answer[1], answer[2]))
  assert.throws(() => me.finish(answer[0], new Uint8Array(65), answer[2]))
  assert.throws(() => me.finish(answer[0], answer[1], new Uint8Array(0)))
})

test('a login opens only for the site, numbers and device it was sealed for', async () => {
  const numbers: [number, number, number, number] = [0, 12, 3, 1766000000000]
  const aad = jarAad('kid', 'shop.test', numbers)
  // The same bytes as src/sync/tests.rs.
  assert.equal(
    hex(aad),
    '6c617463682d7365616d2f76312f73796e632d6a617200' +
      '000000036b69640000000973686f702e7465737400000001300000000231320000000133' +
      '0000000d31373636303030303030303030',
  )
  const suite = new CipherSuite({ kem: new DhkemX25519HkdfSha256(), kdf: new HkdfSha256(), aead: new Chacha20Poly1305() })
  const pair = await suite.kem.generateKeyPair()
  const key = toB64(new Uint8Array(await suite.kem.serializePublicKey(pair.publicKey)))
  const sealed = await sealJar(key, aad, utf8('secret'))
  const open = (a: Uint8Array) =>
    suite.open(
      { recipientKey: pair.privateKey, enc: fromB64(sealed.enc) as any, info: utf8('latch-seam/v1/sync-jar') },
      fromB64(sealed.ct) as any,
      a as any,
    )
  assert.equal(Buffer.from(await open(aad)).toString(), 'secret')
  for (const other of [
    jarAad('other', 'shop.test', numbers),
    jarAad('kid', 'shop.test.', numbers),
    ...[0, 1, 2, 3].map((i) => jarAad('kid', 'shop.test', numbers.with(i, 9) as typeof numbers)),
  ])
    await assert.rejects(open(other))
})

test('a login is sealed as the fixed run says (latch #92)', async () => {
  // src/vault.rs opens the same one.
  const f = JSON.parse(readFileSync(new URL('../src/sync/sealed-jar.json', import.meta.url), 'utf8'))
  const { kid, site, epoch, recipe_version, logouts, exported_at_ms } = f.frame
  const aad = jarAad(kid, site, [epoch, recipe_version, logouts, exported_at_ms])
  assert.equal(hex(aad), f.aad)
  const kem = new DhkemX25519HkdfSha256()
  const ephemeral = {
    privateKey: await kem.deserializePrivateKey(fromB64(f.ephemeral.private) as any),
    publicKey: await kem.deserializePublicKey(fromB64(f.ephemeral.public) as any),
  }
  assert.deepEqual(await sealJar(f.recipient.public, aad, utf8(f.plain), ephemeral), f.sealed)
})

test('an envelope counts only from its key, for its type', async () => {
  const me = await newIdentity(),
    other = await newIdentity()
  const e = await signEnvelope(me, 'sync', { a: 1 })
  assert.deepEqual(openEnvelope(e, me.key, 'sync'), { a: 1 })
  assert.throws(() => openEnvelope(e, other.key, 'sync'))
  assert.throws(() => openEnvelope(e, me.key, 'sync_reply'))
  assert.throws(() => openEnvelope({ ...e, payload: toB64(utf8('{"a":2}')) as any }, me.key, 'sync'))
  await assert.rejects(crypto.subtle.exportKey('pkcs8', me.sign))
})

test('an address is https, or this machine', () => {
  assert.equal(address(' relay.example.ts.net/ '), 'wss://relay.example.ts.net')
  assert.equal(address('https://relay.example:8443'), 'wss://relay.example:8443')
  assert.equal(address('http://127.0.0.1:80'), 'ws://127.0.0.1')
  for (const bad of ['http://relay.example', 'https://a@b', 'https://relay.example/x', 'ftp://relay.example', 'https://relay.example?x'])
    assert.throws(() => address(bad))
})

// The host's word, as this device may read it.
const state = (o: Partial<SyncState> & { site?: object } = {}): SyncState => {
  const { site, ...rest } = o
  return {
    state_seq: 1,
    sync: 'on',
    locked: false,
    sealing_key: 'K1',
    membership: 'member',
    last_seq: 0,
    logouts: 0,
    sites: [{ site: 'shop.test', epoch: 0, selected: false, recipe_version: 1, ...site }],
    ...rest,
  } as SyncState
}
const jar = (o: object = {}): any => ({
  kind: 'jar', site: 'shop.test', epoch: 0, logouts: 0, recipe_version: 1, sealing_key: 'K1', exported_at_ms: 0, replace: false, sealed: { enc: '', ct: '' }, ...o,
})
const kinds = (d: device.Device) => d.queue.map((q) => q.kind)
/** Paired, and the site chosen and known to be. */
function syncing() {
  let d = device.select(device.learn(device.pair(device.fresh()), state()), 'shop.test')
  const select = d.queue[0]!
  let seq
  ;[d, seq] = device.send(d, select)
  assert.equal(seq, 1)
  return device.answered(d, select, 'select', state({ state_seq: 2, last_seq: 1, site: { selected: true } }))
}

test('nothing is exported before the host’s word, or of a site not chosen', () => {
  const paired = device.pair(device.fresh())
  assert.equal(device.select(paired, 'shop.test'), paired)
  const heard = device.learn(paired, state())
  assert.equal(device.exported(heard, jar()), heard)
  const chosen = device.select(heard, 'shop.test')
  assert.deepEqual(kinds(device.exported(chosen, jar())), ['select', 'jar'])
  assert.equal(device.select(device.learn(paired, state({ sync: 'off' })), 'shop.test').queue.length, 0)
})
test('the newest login replaces one that waits, and waits a day at most', () => {
  const d = device.exported(device.exported(syncing(), jar({ exported_at_ms: 1 })), jar({ exported_at_ms: 2 }))
  assert.deepEqual(d.queue.map((q: any) => q.exported_at_ms), [2])
  assert.equal(device.dropOld(d, 2 + device.QUEUE_MS).queue.length, 1)
  assert.equal(device.dropOld(d, 3 + device.QUEUE_MS).queue.length, 0)
})
test('signing out drops every login that waits, and none from before can follow', () => {
  const d = device.loggedOut(device.exported(syncing(), jar()), 'shop.test')
  assert.deepEqual(d.queue, [{ kind: 'logout', site: 'shop.test', logouts: 1 }])
  assert.equal(device.exported(d, jar()), d)
  assert.deepEqual(kinds(device.exported(d, jar({ logouts: 1 }))), ['logout', 'jar'])
})
test('a site deleted on the host has to be chosen here again (#93)', () => {
  const deleted = device.learn(device.exported(syncing(), jar()), state({ state_seq: 3, last_seq: 1, site: { epoch: 1 } }))
  assert.deepEqual([deleted.sites['shop.test']!.selected, deleted.queue], [false, []])
  assert.equal(device.exported(deleted, jar({ epoch: 1 })), deleted)
  const again = device.select(deleted, 'shop.test')
  assert.deepEqual(again.queue, [{ kind: 'select', site: 'shop.test', epoch: 1, logouts: 0 }])
})
test('a choice that did not take shows as not chosen, once its answer is in', () => {
  let d = device.select(device.learn(device.pair(device.fresh()), state()), 'shop.test')
  const select = d.queue[0]!
  ;[d] = device.send(d, select)
  // Still on its way.
  assert.ok(device.learn(d, state({ state_seq: 2 })).sites['shop.test']!.selected)
  d = device.answered(d, select, 'sync_off', state({ state_seq: 2, last_seq: 1 }))
  assert.ok(!d.sites['shop.test']!.selected)
  assert.equal(d.queue.length, 0)
})
test('a choice lost on the way is made again (latch #93)', () => {
  let d = device.select(device.learn(device.pair(device.fresh()), state()), 'shop.test')
  ;[d] = device.send(d, d.queue[0]!)
  d = device.exported(d, jar())
  // The next contact: the host has had no frame from this browser.
  const read = state({ state_seq: 2 })
  const next = (d: device.Device, s = read) => device.learn({ ...d, queue: [...device.lostSelects(d, s), ...d.queue] }, s)
  d = next(d)
  assert.deepEqual(kinds(d), ['select', 'jar'])
  assert.deepEqual(kinds(next(d)), ['select', 'jar'], 'once')
  const select = d.queue[0]!
  const [sent, seq] = device.send(d, select)
  assert.equal(seq, 2)
  // Only the answer was lost: the host has the choice.
  const taken = state({ state_seq: 3, last_seq: 2, site: { selected: true } })
  assert.deepEqual(kinds(next(sent, taken)), ['jar'])
  assert.ok(next(sent, taken).sites['shop.test']!.selected)
  // Taken out of sync, or sync turned off, since: the person has to choose again.
  assert.deepEqual(kinds(next(sent, state({ state_seq: 3, site: { epoch: 1 } }))), [])
  assert.deepEqual(kinds(next(sent, state({ state_seq: 3, sync: 'off' }))), [])
})
test('a browser that waits for latch hears of no site and keeps its own choice', () => {
  const pending = { membership: 'pending' as const, sites: [] as any }
  const first = device.learn(device.pair(device.fresh()), state(pending))
  assert.deepEqual([first.contacted, first.member, first.sites], [true, false, {}])
  // Let in before, and asked about again: no word on the site is no refusal.
  const waits = device.learn(device.exported(syncing(), jar()), state({ state_seq: 3, last_seq: 1, ...pending }))
  assert.deepEqual(waits.sites['shop.test'], { epoch: 0, selected: true, asked: 1, version: 1 })
  assert.deepEqual(kinds(waits), ['jar'])
  const back = (site: object) => device.learn(waits, state({ state_seq: 4, last_seq: 1, site }))
  assert.ok(back({ selected: true }).sites['shop.test']!.selected)
  assert.deepEqual(kinds(back({ selected: true })), ['jar'])
  // Deleted there meanwhile.
  assert.ok(!back({ epoch: 1 }).sites['shop.test']!.selected)
  assert.deepEqual(kinds(back({ epoch: 1 })), [])
  assert.ok(!device.learn(waits, state({ state_seq: 4, last_seq: 1, sync: 'off', ...pending })).sites['shop.test']!.selected)
})
test('the host says what a device that is not allowed waits for', () => {
  const said = (latch?: boolean) =>
    syncLines({ sync: 'on', latch, devices: [{ id: 'aa', label: 'Laptop', paired: 0, member: false }], sites: [] }).join()
  assert.match(said(true), /waiting for latch to let it in/)
  assert.match(said(false), /has to pair again/)
  assert.doesNotMatch(said(false), /latch/)
})
test('off, a new key and an old state', () => {
  const waiting = device.exported(syncing(), jar())
  assert.equal(device.learn(waiting, state({ state_seq: 3, last_seq: 1, sync: 'off', site: { selected: true } })).queue.length, 0)
  assert.equal(device.learn(waiting, state({ state_seq: 3, last_seq: 1, sealing_key: 'K2' as any, site: { selected: true } })).queue.length, 0)
  assert.equal(device.learn(waiting, state({ state_seq: 1, sync: 'off' })), waiting)
})
test('a removed browser forgets everything but how often it signed out', () => {
  const d = device.learn(device.loggedOut(syncing(), 'shop.test'), state({ state_seq: 3, membership: 'removed' }))
  assert.deepEqual(d, { ...device.fresh(1), removed: true, stateSeq: 3 })
  assert.equal(device.pair(d).logouts, 1)
})
test('only a delete the host had no time for is sent again', () => {
  const on = (d: device.Device, outcome: any) => {
    const item = d.queue[0]!
    const [sent, seq] = device.send(d, item)
    return kinds(device.answered(sent, item, outcome, state({ state_seq: 3, last_seq: seq, site: { selected: true } })))
  }
  const removed = device.remove(syncing(), 'shop.test')
  assert.deepEqual(on(removed, 'busy'), ['delete'])
  assert.deepEqual(on(removed, 'not_member'), [])
  assert.deepEqual(on(device.exported(syncing(), jar()), 'busy'), [])
})
