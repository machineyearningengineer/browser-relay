// Agent SDK. No automatic reconnect, mutation retry or hidden observation.
import { join } from 'node:path'
import { homedir } from 'node:os'
import { client } from './client.js'

export async function connect(name = 'default') {
  if (!/^[A-Za-z0-9_-]{1,48}$/.test(name)) throw Error('Invalid session')
  const c = await client(join(homedir(), '.browser-relay', name, 'agent.sock'))
  const status = () => c.call({ op: 'status' })
  return {
    status,
    close: c.close,
    inspect: async () =>
      c.call({ op: 'inspect', epoch: (await status()).epoch }),
    act: (snapshot, op, args = {}) =>
      c.call({
        ...args,
        op,
        epoch: snapshot.epoch,
        ticket: snapshot.last.next,
      }),
    handoff: (snapshot) => c.call({ op: 'handoff', epoch: snapshot.epoch }),
  }
}
