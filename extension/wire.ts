// The connection to the host: one JSON message per WebSocket message, in turn
// (bridge.ts on the other side). Every message is checked before use.
import { validate as checkEnvelope } from '../seam/v1/ts/validate/Envelope.mjs'
import { validate as checkPairing } from '../seam/v1/ts/validate/Pairing.mjs'
import { validate as checkReply } from '../seam/v1/ts/validate/SyncReply.mjs'
import type {
  Envelope,
  Pairing,
  SyncFrame,
  SyncOutcome,
  SyncReply,
  SyncState,
} from '../seam/v1/ts/types.js'
import {
  fromB64,
  type Identity,

  newIdentity,
  openEnvelope,
  prove,
  signEnvelope,
  toB64,
} from './crypto.js'

/** What the host said no to. The text is for the person. */
export class Refused extends Error {
  tag: string
  constructor(tag: string, text = 'The browser host refused: ' + tag) {
    super(text)
    this.tag = tag
  }
}

const GENERATION = 'seam/v1'
const WANTS = ['seam.pairing', 'seam.sync']

export async function connect(host: string, what: 'pair' | 'sync') {
  const ws = new WebSocket(`${host}/${what}`)
  const waiting: ((m: any) => void)[] = [],
    came: any[] = []
  let ended = false
  const give = (m: any) => {
    const next = waiting.shift()
    if (next) next(m)
    else came.push(m)
  }
  const end = () => {
    if (ended) return
    ended = true
    give(undefined)
  }
  ws.onmessage = ({ data }) => {
    try {
      give(JSON.parse(data))
    } catch {
      ws.close()
      end()
    }
  }
  ws.onclose = end
  await new Promise<void>((resolve, reject) => {
    const late = setTimeout(() => ws.close(), 15000)
    const settle = () => {
      clearTimeout(late)
      if (ws.readyState === WebSocket.OPEN) resolve()
      else reject(Error('The browser host does not answer at this address'))
    }
    ws.onopen = settle
    ws.addEventListener('close', settle)
  })
  return {
    say: (m: object) => ws.send(JSON.stringify(m)),
    /** The next message, or nothing once the host hangs up. */
    async next(ms = 30000): Promise<any> {
      if (came.length) return came.shift()
      if (ended) return
      let late: ReturnType<typeof setTimeout>
      const told = await new Promise((resolve) => {
        waiting.push(resolve)
        late = setTimeout(() => {
          ws.close()
          end()
        }, ms)
      })
      clearTimeout(late!)
      return told
    },
    close: () => ws.close(),
  }
}
export type Line = Awaited<ReturnType<typeof connect>>

export interface Host {
  address: string
  key: string
}

/** Pairs with a new key, and returns it with the host's. */
export async function pair(
  at: string,
  code: string,
  version: string,
): Promise<{ host: Host; me: Identity }> {
  const line = await connect(at, 'pair')
  try {
    const next = async <T extends Pairing['type']>(type: T) => {
      const m = await line.next()
      if (!checkPairing(m) || (m as Pairing).type === 'error')
        throw new Refused(
          (m as any)?.tag ?? 'closed',
          (m as any)?.tag === 'meaning.expired'
            ? 'That code was used or ran out. Get a new one on the browser host'
            : 'The browser host did not accept this. Get a new code and try again',
        )
      if ((m as Pairing).type !== type) throw new Refused('meaning.unknown_operation')
      return m as Extract<Pairing, { type: T }>
    }
    const hello = await next('pair_hello')
    if (hello.generation !== GENERATION || !hello.capabilities.includes('seam.sync' as any))
      throw new Refused('meaning.version_mismatch', 'The browser host needs another version of Browser Relay')
    const me = await newIdentity()
    const raw = fromB64(me.key)
    const prover = await prove(code, hello, WANTS, raw)
    line.say({
      type: 'pair_share',
      generation: GENERATION,
      tool: { name: 'browser-relay-extension', version },
      capabilities: WANTS,
      pairing_id: hello.pairing_id,
      key: me.key,
      share: toB64(prover.share),
    })
    const reply = await next('pair_reply')
    if (reply.pairing_id !== hello.pairing_id) throw new Refused('meaning.unknown_operation')
    let confirm: Uint8Array
    try {
      confirm = prover.finish(fromB64(reply.key), fromB64(reply.share), fromB64(reply.confirm))
    } catch {
      throw new Refused('auth.bad_confirmation', 'That is not the code. Get a new one on the browser host')
    }
    line.say({ type: 'pair_confirm', pairing_id: hello.pairing_id, confirm: toB64(confirm) })
    // It hangs up once it has kept the key, or says why not.
    const last = await line.next()
    if (last) throw new Refused(last.tag ?? 'unknown', 'The browser host did not finish pairing. Get a new code and try again')
    return { host: { address: at, key: reply.key }, me }
  } finally {
    line.close()
  }
}

/** Signs a frame, sends it and returns the host's signed answer to it. */
async function ask(line: Line, host: Host, me: Identity, frame: SyncFrame): Promise<SyncReply> {
  line.say({ type: 'frame', frame: await signEnvelope(me, 'sync', frame) })
  // An import may first wait for an agent's action and a check of the site.
  const m = await line.next(120000)
  if (!m) throw Error('The browser host hung up')
  if (m.type === 'error') throw new Refused(String(m.tag))
  if (m.type !== 'reply' || !checkEnvelope(m.reply)) throw Error('The browser host sent something else')
  const reply = openEnvelope(m.reply as Envelope, host.key, 'sync_reply') as SyncReply
  if (!checkReply(reply)) throw Error('The browser host sent something else')
  const { state } = reply
  const mine =
    reply.key_id === me.kid &&
    (reply.type === 'state'
      ? frame.type === 'state' && reply.nonce === frame.nonce
      : frame.type !== 'state' && reply.seq === frame.seq)
  if (
    !mine ||
    (state.locked && state.sync === 'on') ||
    new Set(state.sites.map((s) => s.site)).size !== state.sites.length
  )
    throw Error('The browser host sent something else')
  return reply
}

export async function readState(line: Line, host: Host, me: Identity): Promise<SyncState> {
  const nonce = toB64(crypto.getRandomValues(new Uint8Array(32)))
  return (await ask(line, host, me, { type: 'state', nonce })).state
}

export async function sendFrame(
  line: Line,
  host: Host,
  me: Identity,
  frame: Exclude<SyncFrame, { type: 'state' }>,
): Promise<{ outcome: SyncOutcome; state: SyncState }> {
  const reply = await ask(line, host, me, frame)
  if (reply.type !== 'outcome') throw Error('The browser host sent something else')
  return reply
}
