// The person's side of having latch decide for a session instead of the
// built-in provider: `browser-relay latch`. The core (src/latch.rs) writes the
// session's provider.json and this host's key, and does the talking.
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Person } from './policy.js'
import { executable } from './relay.js'

// src/latch.rs reads it. Without the file the built-in provider decides;
// while one cannot be read, nothing is allowed.
const FILE = 'provider.json'

type Setting = {
  provider: 'built-in' | 'latch'
  socket?: string
  damaged?: true
}

function ask(dir: string, request: object) {
  const r = spawnSync(executable('browser-relay-core'), ['--latch', dir], {
    input: JSON.stringify(request),
    encoding: 'utf8',
    timeout: 20000,
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  let reply
  try {
    reply = JSON.parse(r.stdout)
  } catch {
    throw Error('Browser Relay could not read or change who decides')
  }
  if (r.status !== 0 || reply.error) throw Error(reply.error ?? 'Failed')
  return reply
}

const latchHome = (env: NodeJS.ProcessEnv) =>
  env.LATCH_HOME || join(homedir(), '.latch')
/** Where latch listens for relay hosts. */
export const latchSocket = (env = process.env) =>
  join(latchHome(env), 'provider.sock')
/** Where latch issues leases to agents it did not start. */
export const latchLeases = (env = process.env) =>
  join(latchHome(env), 'lease.sock')

/** Whether latch decides for the session in `dir`, and if so what to say. */
export function latchDecides(
  dir: string,
): { damaged: boolean; text: string } | undefined {
  if (!lstatSync(join(dir, FILE), { throwIfNoEntry: false })) return
  let set: Setting
  try {
    set = ask(dir, { op: 'show' })
  } catch {
    set = { provider: 'latch', damaged: true }
  }
  return set.damaged
    ? {
        damaged: true,
        text: 'latch decides here, but that setting cannot be read, so agents are allowed nothing. Run browser-relay latch on, or latch off, for it',
      }
    : { damaged: false, text: "latch issues and revokes agents' leases" }
}

/** Which latch decides for the session in `dir`: the key it must prove, and where it listens. */
export function latchSet(
  dir: string,
): { key: string; socket: string } | undefined {
  const decides = latchDecides(dir)
  if (decides?.damaged) throw Error(decides.text)
  if (decides) return JSON.parse(readFileSync(join(dir, FILE), 'utf8'))
}
export const latchKey = (dir: string) => latchSet(dir)?.key

const means = (name: string) =>
  `In ${name}, latch will issue and revoke agents' leases, and grants made on this host will not count. Whenever latch cannot be reached, agents are allowed nothing. Its rules decide what agents may do, and it asks you there, only while the session's action policy is on. Switch that with browser-relay policy.`

/** Refuses what `letLatch` would, and writes nothing. Returns this host's public key, once it has one. */
export const checkLatch = (dir: string, key: string): string | null =>
  ask(dir, { op: 'check', key }).host_key

/**
 * For `up --latch`, where the command was the person's yes: says what it means
 * unless it is set already, and returns this host's public key.
 */
export function letLatch(
  dir: string,
  name: string,
  to: { key: string; socket: string },
  say: Person['say'],
): string {
  const before: Setting = ask(dir, { op: 'show' })
  const { host_key } = ask(dir, { op: 'on', ...to, keep: true })
  say(
    before.provider !== 'latch'
      ? means(name)
      : before.socket === to.socket
        ? `latch already decides for ${name}.`
        : `latch already decides for ${name}. Its socket there is now ${to.socket}, not ${before.socket}.`,
  )
  return host_key
}

/**
 * Has latch decide for one session (`to`), or the built-in provider again
 * (undefined). Like the action policy's switch, no socket offers this: it
 * takes someone at a terminal on the browser host.
 */
export async function setLatch(
  dir: string,
  name: string,
  to: { key: string; socket: string } | undefined,
  { ask: question, say, status }: Person,
) {
  if (!question)
    throw Error(
      'Only a person can change who decides. Run this in a terminal on the browser host',
    )
  if (existsSync(join(dir, 'duplex')))
    throw Error(`The browser of ${name} is on another host. Change it there`)
  if (!existsSync(dir)) throw Error(`No session ${name} on this host`)
  if (!to && !latchDecides(dir)) {
    say(`The built-in provider already decides for ${name}.`)
    return false
  }
  say(
    to
      ? means(name)
      : `In ${name}, grants made on this host will count again, and latch's leases and revokes will not.`,
  )
  const answer = await question(
    to
      ? `Let latch decide for ${name}? [y/N] `
      : `Stop latch deciding for ${name}? [y/N] `,
  )
  if (!/^y(es)?$/i.test(answer.trim())) {
    say('Nothing changed.')
    return false
  }
  const { host_key } = ask(dir, to ? { op: 'on', ...to } : { op: 'off' })
  if (to)
    say(
      `Saved. Let latch know this host, on the machine latch runs on: latch browser trust ${host_key}`,
    )
  else say('Saved.')
  if (await status())
    say(
      `${name} is running and allows agents nothing until you restart it. A restart can lose open tabs.`,
    )
  return true
}
