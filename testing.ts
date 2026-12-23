// Tests only, never packaged: a session in an account directory admits only
// a granted agent (src/handshake.rs), so a test grants one and speaks for it.
import { grantStore } from './grants.js'

export const TEST_AGENT = 'relay-test'

/** Grants TEST_AGENT on every session in `account`, and names this process (and the processes it starts) as it. */
export function grantTestAgent(account: string) {
  grantStore(account).grant(TEST_AGENT, ['act', 'observe'], { days: 1 })
  process.env.BROWSER_RELAY_AGENT = TEST_AGENT
}
