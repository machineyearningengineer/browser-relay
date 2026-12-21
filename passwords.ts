// The driver's side of the password store (#33, src/secret.rs). One helper
// process per request; the request, and any secret in it or in the reply,
// travels only on the helper's stdin and stdout, never in argv or the
// environment. password.test.ts checks this spawn while the helper waits.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { executable } from './relay.js'

export type StoreReply = {
  error?: string
  secret?: string
  missing?: true
  exists?: true
  stored?: string
}

export function openStore(dir: string) {
  const child = spawn(
    executable('browser-relay-core'),
    ['--password-store', dir],
    { stdio: ['pipe', 'pipe', 'ignore'] },
  )
  child.stdin.on('error', () => {})
  let out = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (d: string) => (out += d))
  const closed = once(child, 'close')
  return {
    child,
    async send(request: object): Promise<StoreReply> {
      child.stdin.end(JSON.stringify(request))
      const timer = setTimeout(() => child.kill(), 20000)
      let code: number | null
      try {
        ;[code] = await closed
      } finally {
        clearTimeout(timer)
      }
      // Only a clean exit with one reply counts; anything else refuses.
      try {
        const reply = JSON.parse(out)
        if (code === 0 && reply && typeof reply === 'object') return reply
      } catch {}
      return { error: 'The password store did not answer' }
    },
  }
}

export const passwordStore = (dir: string, request: object) =>
  openStore(dir).send(request)
