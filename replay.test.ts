// Replays the login sync model (spec/p5/p5.qnt) against the extension's half of
// it, extension/device.ts: after every step both must know, want and have
// queued the same. src/p4/p5.rs replays the host's half. spec/p5/README.md says
// how the traces were made.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as device from './extension/device.js'
import type { SyncOutcome, SyncState } from './seam/v1/ts/types.js'

const SITE = 'shop.test'
// The model lets a jar wait 3 of its steps, and SEAM 24 hours.
const STEP_MS = device.QUEUE_MS / 3
const key = (hk: number) => (hk ? 'K' + hk : '')

function stateOf(host: any, kid: number): SyncState {
  return {
    // Replies arrive in the order they were made here.
    state_seq: 1,
    sync: host.syncOn ? 'on' : 'off',
    locked: host.locked,
    sealing_key: key(host.hk),
    membership: host.revoked.includes(kid) ? 'removed' : host.grants.includes(kid) ? 'member' : 'pending',
    last_seq: host.lastSeq[kid],
    logouts: host.logouts[kid],
    sites: [{ site: SITE, epoch: host.epoch, selected: host.selected, recipe_version: 1 }],
  } as unknown as SyncState
}
const itemOf = (m: any): device.Item =>
  m.kind === 'logout'
    ? { kind: m.kind, site: SITE, logouts: m.lo }
    : m.kind === 'jar'
      ? ({
          kind: 'jar', site: SITE, epoch: m.epoch, logouts: m.lo, recipe_version: m.recipe ? 1 : 2,
          sealing_key: key(m.hk), exported_at_ms: m.t * STEP_MS, replace: m.replace,
          sealed: { enc: String(m.tok), ct: '' },
        } as unknown as device.Item)
      : { kind: m.kind, site: SITE, epoch: m.epoch, logouts: m.lo }
const canon = (item: device.Item) => JSON.stringify(Object.entries(item).sort())
const queued = (items: device.Item[]) => [...new Set(items.map(canon))].sort()

function seen(d: device.Device) {
  const { epoch = 0, selected = false, asked = 0 } = d.sites[SITE] ?? {}
  const base = { paired: d.paired, removed: d.removed, logouts: d.logouts, selected, queue: queued(d.queue) }
  // One that is not paired knows nothing more that counts.
  return d.paired
    ? { ...base, contacted: d.contacted, on: d.on, key: d.sealingKey, epoch, seq: d.seq, asked }
    : base
}
function expected(m: any) {
  const base = { paired: m.paired, removed: m.removed, logouts: m.logouts, selected: m.selected, queue: queued(m.queue.map(itemOf)) }
  return m.paired
    ? { ...base, contacted: m.contacted, on: m.syncOn, key: key(m.hk), epoch: m.epoch, seq: m.seq, asked: m.selSeq }
    : base
}

function step([kind, , arg, m]: any[], d: device.Device, was: any, host: any, now: number): device.Device {
  const kid = (gen: number) => m.d * 10 + gen
  switch (kind) {
    case 'exportJar':
      return device.exported(d, itemOf({
        kind: 'jar', epoch: was.epoch, lo: was.logouts, hk: was.hk, tok: was.tok, t: now, replace: arg === 'replace', recipe: arg !== 'unknown-recipe',
      }) as any)
    case 'deviceLogout':
      return device.loggedOut(d, SITE)
    case 'selectSite':
      return device.select(d, SITE)
    case 'deleteFrom':
      return device.remove(d, SITE)
    case 'dropOld':
      return device.dropOld(d, now * STEP_MS)
    case 'pair':
      return device.pair(d)
    case 'send': {
      const item = d.queue.find((q) => canon(q) === canon(itemOf(m)))
      assert.ok(item, 'it has no such frame')
      const [next, seq] = device.send(d, item)
      assert.equal(seq, m.seq)
      return next
    }
    case 'receive':
      if (m.fromCopy || !was.online || !was.paired || was.gen !== m.gen) return d
      return device.answered(d, itemOf(m), (arg === 'unknown_key' ? 'not_member' : arg) as SyncOutcome, stateOf(host, kid(m.gen)))
    // Whoever holds a copy of a removed key uses up its numbers.
    case 'lostKeyJar':
    case 'lostKeyLogout':
      return was.gen === m.gen ? { ...d, seq: m.seq } : d
    default:
      return d
  }
}

test('the extension does what the login sync model says', () => {
  const traces = JSON.parse(readFileSync(new URL('../spec/p5/traces.json', import.meta.url), 'utf8'))
  const steps = new Set<string>()
  for (const { name, steps: all } of traces) {
    let now: any = {}
    const devices: Record<string, device.Device> = {}
    all.forEach((change: any, n: number) => {
      const was = now
      now = { ...was, ...change }
      const [kind, d, arg] = change.act
      const where = `${name}, step ${n}: ${kind} ${arg}`
      if (!n)
        for (const i of ['1', '2']) {
          // Device 1 starts paired, with the site chosen.
          const paired = device.pair(device.fresh())
          devices[i] = now[i].paired
            ? device.learn(
                { ...paired, contacted: true, sites: { [SITE]: { epoch: 0, selected: true, asked: 0, version: 1 } } },
                stateOf(now.host, Number(i) * 10 + now[i].gen),
              )
            : device.fresh()
        }
      else if (d)
        try {
          devices[d] =
            kind === 'contact'
              ? device.learn(devices[d]!, stateOf(now.host, d * 10 + was[d].gen))
              : step(change.act, devices[d]!, was[d], now.host, was.now)
        } catch (e) {
          throw Error(where, { cause: e })
        }
      for (const i of ['1', '2']) assert.deepEqual(seen(devices[i]!), expected(now[i]), where)
      steps.add(kind + ' ' + arg)
    })
  }
  // A set of traces that leaves one of these out says too little.
  for (const s of [
    'exportJar keep', 'exportJar replace', 'deviceLogout local', 'selectSite ', 'deleteFrom ', 'send ', 'dropOld ', 'pair ', 'contact ', 'contact removed',
    ...['logout', 'replay', 'sync_off', 'unavailable', 'busy', 'stale_host_key', 'unknown_recipe', 'stale_epoch', 'select', 'delete', 'not_selected', 'kept', 'import', 'unknown_key'].map((o) => 'receive ' + o),
  ])
    assert.ok(steps.has(s), 'No trace has: ' + s)
})
