import test from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkName, inspect, profile, validName } from './layout.js'

test('Identity names reject __, so latch routes never collide', () => {
  for (const name of ['default', 'jobs-1', 'a_b', '_x', 'x_'])
    assert.ok(validName(name), name)
  for (const name of ['a__b', '__', 'x__', '', 'a b', '../x', 'x'.repeat(49)])
    assert.ok(!validName(name), name)
  assert.throws(() => checkName('work__mail'), /without __/)
})

function session(t: { after: (f: () => void) => void }, name = 'demo') {
  const root = mkdtempSync(join(tmpdir(), 'br-layout-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, name)
  mkdirSync(dir)
  return dir
}
const engine = (dir: string) => readFileSync(join(dir, 'engine'), 'utf8').trim()

test('an older native-profile becomes the one profile, owned by Chrome', (t) => {
  const dir = session(t)
  mkdirSync(join(dir, 'native-profile'))
  writeFileSync(join(dir, 'native-profile', 'Cookies'), 'kept')
  assert.throws(() => profile(dir, false), /belongs to installed Chrome/)
  assert.ok(existsSync(join(dir, 'native-profile')), 'a refused start moves nothing')
  assert.equal(profile(dir, true), join(dir, 'profile'))
  assert.equal(readFileSync(join(dir, 'profile', 'Cookies'), 'utf8'), 'kept')
  assert.ok(!existsSync(join(dir, 'native-profile')))
  assert.equal(engine(dir), 'chrome')
  assert.equal(profile(dir, true), join(dir, 'profile'))
  assert.throws(() => profile(dir, false), /belongs to installed Chrome/)
})

test('a Chromium profile never opens in installed Chrome', (t) => {
  const dir = session(t)
  mkdirSync(join(dir, 'profile'))
  assert.throws(() => profile(dir, true), /belongs to Chromium/)
  writeFileSync(join(dir, 'engine'), 'shell\n')
  assert.throws(() => profile(dir, true), /belongs to Chromium/)
  assert.equal(profile(dir, false), join(dir, 'profile'))
})

test('a Chromium owner keeps its session even before a profile exists', (t) => {
  const dir = session(t)
  writeFileSync(join(dir, 'engine'), 'full\n')
  assert.throws(() => profile(dir, true), /belongs to Chromium/)
  mkdirSync(join(dir, 'native-profile'))
  assert.throws(() => profile(dir, true), /belongs to Chromium/)
  assert.ok(existsSync(join(dir, 'native-profile')), 'a refused start moves nothing')
  assert.equal(engine(dir), 'full')
})

test('a new session is claimed by the first browser that starts it', (t) => {
  const chrome = session(t, 'a')
  assert.equal(profile(chrome, true), join(chrome, 'profile'))
  assert.equal(engine(chrome), 'chrome')
  const chromium = session(t, 'b')
  assert.equal(profile(chromium, false), join(chromium, 'profile'))
  // Chromium records its engine only after a successful launch (cdp.ts).
  assert.ok(!existsSync(join(chromium, 'engine')))
})

test('two profiles stop the start and doctor names them; nothing is deleted', (t) => {
  const dir = session(t, 'x__y')
  mkdirSync(join(dir, 'profile'))
  mkdirSync(join(dir, 'native-profile'))
  for (const chrome of [true, false])
    assert.throws(() => profile(dir, chrome), /two profiles/)
  assert.ok(existsSync(join(dir, 'profile')))
  assert.ok(existsSync(join(dir, 'native-profile')))
  const problems = inspect(dir)
  assert.equal(problems.length, 2)
  assert.match(problems[0], /not allowed/)
  assert.match(problems[1], /two profiles/)
})
