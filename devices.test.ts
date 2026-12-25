import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CLI_INVITE, deviceStore, pairOrigin } from './devices.js'

const scratch = () => mkdtempSync(join(tmpdir(), 'relay-devices-'))

test('an invite pairs one device once, and only hashes are stored', () => {
  const dir = scratch()
  try {
    const store = deviceStore(dir)
    const invite = store.invite(CLI_INVITE)
    const a = store.redeem(invite, 'iPhone')!
    assert.match(a.id, /^[0-9a-f]{8}$/)
    assert.equal(store.redeem(invite), undefined, 'an invite is single use')
    assert.equal(store.check(a.token), a.id)
    assert.equal(store.check(invite), undefined, 'an invite is not a token')
    const text = readFileSync(join(dir, 'devices.json'), 'utf8')
    assert.ok(!text.includes(invite) && !text.includes(a.token))
    assert.equal(statSync(join(dir, 'devices.json')).mode & 0o777, 0o600)
    assert.deepEqual(
      store.list().map((d) => d.label),
      ['iPhone'],
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('several devices stay paired; revoking one leaves the others', () => {
  const dir = scratch()
  try {
    const store = deviceStore(dir)
    const a = store.redeem(store.invite(CLI_INVITE))!
    const b = store.redeem(store.invite(CLI_INVITE))!
    assert.equal(store.list().length, 2)
    assert.equal(store.revoke(a.id), 1)
    assert.equal(store.check(a.token), undefined)
    assert.equal(store.check(b.token), b.id)
    assert.equal(store.revoke('00000000'), 0)
    // Recovery: every device revoked, then a fresh invite pairs again.
    store.invite(CLI_INVITE)
    assert.equal(store.revoke(), 1)
    assert.equal(store.check(b.token), undefined)
    const c = store.redeem(store.invite(CLI_INVITE))!
    assert.equal(store.check(c.token), c.id)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// The file an install with one paired device already has. It must keep that
// device through an upgrade, and take more.
test('an install with one device keeps it, adds a second and can remove either', () => {
  const dir = scratch()
  try {
    const token = 'ab'.repeat(32)
    writeFileSync(
      join(dir, 'devices.json'),
      JSON.stringify({
        devices: [
          {
            id: '0a1b2c3d',
            label: 'iPhone',
            paired: 1766000000000,
            hash: createHash('sha256').update(token).digest('hex'),
          },
        ],
        invites: [],
      }),
    )
    const store = deviceStore(dir)
    assert.equal(store.check(token), '0a1b2c3d')
    const second = store.redeem(store.invite(CLI_INVITE), 'Android')!
    assert.deepEqual(
      store.list().map((d) => [d.id, d.label]),
      [
        ['0a1b2c3d', 'iPhone'],
        [second.id, 'Android'],
      ],
    )
    assert.equal(store.check(token), '0a1b2c3d')
    assert.equal(store.revoke(second.id), 1)
    assert.equal(store.check(second.token), undefined)
    assert.equal(store.check(token), '0a1b2c3d')
    assert.equal(store.revoke('0a1b2c3d'), 1)
    assert.equal(store.check(token), undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an invite expires, and revoking everything drops pending invites', () => {
  const dir = scratch()
  try {
    let now = 1000
    const store = deviceStore(dir, () => now)
    const late = store.invite(60_000)
    now += 60_001
    assert.equal(store.redeem(late), undefined)
    const pending = store.invite(60_000)
    store.revoke()
    assert.equal(store.redeem(pending), undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('malformed secrets and a damaged file let no one in', () => {
  const dir = scratch()
  try {
    const store = deviceStore(dir)
    for (const bad of ['', 'x', 'g'.repeat(64), '0'.repeat(63)]) {
      assert.equal(store.redeem(bad), undefined)
      assert.equal(store.check(bad), undefined)
    }
    writeFileSync(join(dir, 'devices.json'), '{"devices": 1}')
    assert.throws(() => store.check('0'.repeat(64)), /damaged/)
    assert.throws(() => store.invite(CLI_INVITE), /damaged/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('pair needs an exact HTTPS origin, given or set by up', () => {
  const dir = scratch()
  try {
    assert.throws(() => pairOrigin(dir), /no phone address/)
    assert.throws(() => pairOrigin(dir, 'http://h.example'), /exact HTTPS/)
    assert.throws(() => pairOrigin(dir, 'https://h.example/'), /exact HTTPS/)
    writeFileSync(
      join(dir, 'view.json'),
      JSON.stringify({ origin: 'https://h.example.ts.net' }),
    )
    assert.equal(pairOrigin(dir), 'https://h.example.ts.net')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a slow holder keeps the lock; a dead one loses it; a lost lock changes nothing', () => {
  const dir = scratch()
  const lock = join(dir, 'devices.json.lock')
  try {
    const store = deviceStore(dir, undefined, 200)
    const a = store.redeem(store.invite(CLI_INVITE))!
    // A live owner, however old its lock, is waited for and never displaced.
    writeFileSync(lock, process.pid + ' other')
    utimesSync(lock, new Date(0), new Date(0))
    assert.throws(() => store.revoke(a.id), /is held by process/)
    assert.equal(readFileSync(lock, 'utf8'), process.pid + ' other')
    assert.equal(store.check(a.token), a.id)
    // A lock whose process is gone is taken over.
    writeFileSync(lock, '2147483646 gone')
    assert.equal(store.revoke(a.id), 1)
    assert.ok(!existsSync(lock))
    // An owner that loses its lock mid-change writes nothing.
    const b = store.redeem(store.invite(CLI_INVITE))!
    store.invite(CLI_INVITE) // so the change reads the clock while it holds the lock
    let calls = 0
    const racing = deviceStore(dir, () => {
      if (calls++ === 0) writeFileSync(lock, process.pid + ' thief')
      return Date.now()
    })
    assert.throws(() => racing.revoke(b.id), /taken over/)
    assert.equal(store.check(b.token), b.id)
    assert.equal(readFileSync(lock, 'utf8'), process.pid + ' thief')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
