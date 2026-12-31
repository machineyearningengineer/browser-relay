import type { PageRead } from './reader.js'

export type Mode = 'agent' | 'paused' | 'human'
export type Purpose = 'authentication' | 'verification' | 'question'
export type Transition = {
  eventId: string
  time: number
  data: {
    mode: Mode
    purpose?: Purpose
    acpSession?: string
    reason: 'handoff' | 'takeover' | 'handback' | 'disconnect' | 'approval'
  }
}
// `reload`: it tried to make a call, and cannot until a person loads it again.
export type Tab = { host: string; active: boolean; reload?: true }
export interface Status {
  protocol?: number
  identity?: string
  mode: Mode
  purpose?: Purpose | null
  busy: boolean
  epoch: string
  engine: string
  operations: string[]
  // Set if this browser cannot show a person its pages.
  no_view?: true
  // For a viewer only: it may say when its page is hidden (`looking`).
  looking?: true
  // Whether the browser action policy blocks anything (latch docs/SEAM.md C3):
  // `recording` counts what it would decide and blocks nothing.
  policy?: 'recording' | 'enforced'
  // For a person only: why it cannot be enforced in this session.
  cannot_enforce?: 'window' | 'driver'
  // For a person only: a newer install waits until this session is idle.
  new_build?: true
  // For a person only: its setting cannot be read, so nothing is allowed.
  policy_damaged?: true
  // Who decides, where that is not the built-in provider.
  provider?: 'latch'
  // Whether this browser takes logins that people's own browsers sync to it.
  sync?: 'on' | 'off' | 'locked'
  // Whether agents may read public pages without the browser (reader.ts).
  reader?: 'off' | 'fetch' | 'kitesurf'
  // A sign-in with the agent's own passkey: a person is being asked about one
  // for this site, or why the last one was refused.
  passkey?: { waiting: string } | { refused: string }
  // For a person only: why agents are allowed nothing now.
  blocked?: string
  keys?: string[]
  slot?: number | null
  last: {
    next?: string
    ticket?: string
    // The operation log's ID for it (latch docs/SEAM.md, Action lifecycle).
    operation_id?: string
    state?: 'unknown' | 'completed' | 'pending' | 'refused'
  } | null
}
/** What an action waits for a person to allow. Only viewers and approval
 * clients see it; they reply with op `answer`, its `step` and `approve`. */
export interface Asks {
  step: string
  until: number
  agent: string | null
  op: string
  class: string
  site: string
  // Allowing it also covers later ones of its class there, for this agent.
  stands: boolean
  // The account a passkey is for.
  account?: string
  // latch asks the person. It cannot be answered here.
  latch?: boolean
}
export interface Result extends Status {
  tabs?: Tab[]
  tree?: string
  image?: string
  site?: string
  approval?: string
  // A click after which nothing changed within 2 s: no navigation, DOM change,
  // focus move, new tab or control state change. After any action, one of the
  // driver's fixed sentences (cdp.ts) if the page opened a dialog.
  effect?: string
  // What `read` found (reader.ts). Such a reply has nothing else in it.
  page?: PageRead
  // fill_password's receipt: never the value (#33).
  password?: {
    origin: string
    account: string
    created: boolean
    filled: number
  }
}
export type Action = {
  op: string
  epoch?: string
  ticket?: string
  [key: string]: unknown
}
export type DriverAction =
  | { op: 'inspect'; offset?: number }
  | { op: 'screenshot' | 'back' | 'device_approval' }
  | { op: 'check_resume'; final?: boolean }
  | { op: 'tab' | 'close'; index: number }
  | { op: 'goto'; url: string }
  | { op: 'key'; key: string; code?: string; modifiers?: number; mac?: boolean }
  | { op: 'text'; text: string }
  | { op: 'scroll'; dx?: number; dy: number }
  | { op: 'point'; x: number; y: number }
  | { op: 'click'; selector: string }
  | { op: 'select' | 'fill'; selector: string; text: string }
  | { op: 'upload'; selector: string; file: string }
  | {
      op: 'password'
      selector: string
      account: string
      new?: boolean
      length?: number
    }
export type Id = string | number
