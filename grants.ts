// The person's side of built-in grants (src/grants.rs): `browser-relay
// grant`, `revoke --agent` and `grants`. Each request runs
// `browser-relay-core --grants SESSION_DIR`, which holds the lock, writes
// and syncs grants.json, and makes the Identity's provider key on first use.
import { spawnSync } from 'node:child_process'
import { executable } from './relay.js'

export type GrantSummary = {
  agent: string
  scopes: string[]
  expires_at_ms: number
  state: 'live' | 'revoked' | 'expired'
}

export function grantStore(dir: string) {
  const ask = (request: object) => {
    const r = spawnSync(executable('browser-relay-core'), ['--grants', dir], {
      input: JSON.stringify(request),
      encoding: 'utf8',
      timeout: 20000,
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    let reply
    try {
      reply = JSON.parse(r.stdout)
    } catch {
      throw Error('The grant store did not answer')
    }
    if (r.status !== 0 || reply.error)
      throw Error(reply.error ?? 'The grant store failed')
    return reply
  }
  return {
    grant: (agent: string, scopes: string[], days?: number): GrantSummary =>
      ask({ op: 'grant', agent, scopes, ...(days ? { days } : {}) }).granted,
    revoke: (agent: string): boolean => ask({ op: 'revoke', agent }).revoked,
    list: (): GrantSummary[] => ask({ op: 'list' }).grants,
  }
}
