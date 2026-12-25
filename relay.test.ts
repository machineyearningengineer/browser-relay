import test from 'node:test'
import assert from 'node:assert/strict'
import { supervised } from './relay.js'

test('only a service manager that starts serve again counts as one', () => {
  const unit = { INVOCATION_ID: 'a1' }
  const cases: [string, NodeJS.ProcessEnv, number, NodeJS.Platform, boolean][] = [
    ['a systemd unit', { ...unit, SYSTEMD_EXEC_PID: '40' }, 900, 'linux', true],
    ['a shell inside another unit', { ...unit, SYSTEMD_EXEC_PID: '7' }, 900, 'linux', false],
    ['a unit under systemd before 248', unit, 900, 'linux', true],
    ['a Linux terminal', {}, 900, 'linux', false],
    ['a container, started by its PID 1', {}, 1, 'linux', false],
    ['a shell inside another unit, left to PID 1', { ...unit, SYSTEMD_EXEC_PID: '7' }, 1, 'linux', false],
    ['launchd', {}, 1, 'darwin', true],
    ['a macOS terminal', {}, 900, 'darwin', false],
  ]
  for (const [what, env, ppid, platform, expected] of cases)
    assert.equal(supervised(env, 40, ppid, platform), expected, what)
})
