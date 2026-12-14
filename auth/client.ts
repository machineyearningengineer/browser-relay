// Runs on the approving device. An app supplies its own trusted URL opener.
// Only a site-issued invitation crosses this interface, never a WebAuthn response.
import { client } from '../client.js'
import { approvalURL } from './approval.js'

export async function approvalClient(
  path: string,
  site: string,
  signal?: AbortSignal,
) {
  const test = process.env.BROWSER_RELAY_TEST_ORIGIN
  if (!approvalURL(site, '/', test) || new URL(site).origin !== site)
    throw Error('Choose the exact HTTPS site origin')
  signal?.throwIfAborted()
  const c = await client(path)
  const close = () => {
    signal?.removeEventListener('abort', close)
    c.close()
  }
  signal?.addEventListener('abort', close, { once: true })
  try {
    signal?.throwIfAborted()
    const state = await c.call({ op: 'status' })
    if (state.mode !== 'paused') throw Error('Wait for a handoff')
    const deadline = Date.now() + 60000
    const result = await c.call({ op: 'device_approval', epoch: state.epoch })
    const checked = approvalURL(site, result.approval, test)
    if (
      !checked ||
      checked.approval !== result.approval ||
      result.site !== site
    )
      throw Error('No approval for this site. Review the paused session.')
    let used = false,
      opened = false
    return {
      async open(handler: (url: string) => Promise<void> | void) {
        if (used) throw Error('Invitation already used')
        used = true
        const current = await c.call({
          op: 'device_approval',
          epoch: result.epoch,
        })
        if (
          current.mode !== 'human' ||
          current.approval !== checked.approval ||
          current.site !== site ||
          current.epoch !== result.epoch ||
          Date.now() >= deadline
        )
          throw Error('Approval changed or expired')
        signal?.throwIfAborted()
        await handler(checked.approval)
        opened = true
      },
      async handBack() {
        if (!opened) throw Error('Open the invitation before handback')
        opened = false
        signal?.throwIfAborted()
        await c.call({ op: 'release', epoch: result.epoch })
      },
      close,
    }
  } catch (e) {
    close()
    throw e
  }
}
