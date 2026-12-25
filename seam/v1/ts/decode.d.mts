// Types for decode.mjs. The message types are generated in types.ts.
import type {
  Approval,
  Capability,
  ChannelBinding,
  Decision,
  DenyReason,
  Descriptor,
  Envelope,
  ErrorTag,
  Generation,
  Handshake,
  Heartbeat,
  HostToProvider,
  DispatchAck,
  PayloadType,
  Receipt,
  Revoke,
  SessionLease,
  SyncFrame,
  SyncOutcome,
  SyncReply,
  Member,
  PasskeyApproval,
  PasskeyCeremony,
  SiteRecipe,
  JarContents,
} from './types.js'

export const GENERATION: 'seam/v1'
export const MAX_MESSAGE_BYTES: number
export const MAX_DEPTH: number
export const MESSAGES: readonly string[]

export type Stage = 'parse' | 'schema' | 'auth' | 'meaning'
export type Message =
  | 'Handshake'
  | 'Envelope'
  | 'SessionLease'
  | 'Decision'
  | 'Approval'
  | 'Descriptor'
  | 'Receipt'
  | 'ProviderHandshake'
  | 'HostToProvider'
  | 'ProviderToHost'
  | 'DispatchAck'
  | 'Revoke'
  | 'Heartbeat'
  | 'Pairing'
  | 'LeaseRequest'
  | 'LeaseReply'
  | 'SyncToHost'
  | 'SyncToExtension'
  | 'SyncFrame'
  | 'SyncReply'
  | 'Member'
  | 'PasskeyApproval'
  | 'SiteRecipe'
  | 'JarContents'

export class SeamError extends Error {
  readonly tag: ErrorTag
  constructor(tag: ErrorTag)
}
export function stageOf(tag: ErrorTag): Stage

export function parse(bytes: Uint8Array): unknown
export function decodeBytes(message: Message, bytes: Uint8Array): unknown
/** Whether a schema-valid origin is in its WHATWG serialization. */
export function canonicalOrigin(origin: string): boolean
export function b64urlEncode(bytes: Uint8Array): string
export function b64urlDecode(text: string): Buffer

export function keyId(publicKey: Uint8Array): string
export function ed25519Verify(publicKey: Uint8Array, data: Uint8Array, sig: Uint8Array): boolean
export function envelopeSigningInput(payloadType: PayloadType, payload: Uint8Array): Buffer
export function openEnvelope(envelope: Envelope, keys: Uint8Array[], want: PayloadType): Buffer
export function openAs(envelope: Envelope, keys: Uint8Array[], want: PayloadType, message: Message): unknown
export function transcriptBytes(t: {
  generation: string
  nonce: Uint8Array
  leaseSha256: Uint8Array
  binding: ChannelBinding
  bindingValue: Uint8Array
  scope: string
  helloCapabilities: string[]
  authCapabilities: string[]
}): Buffer
export function verifyAuth(
  ctx: {
    providerKeys: Uint8Array[]
    nonce: Uint8Array
    binding: ChannelBinding
    bindingValue: Uint8Array
    helloCapabilities: Capability[]
    nowMs: number
  },
  auth: Extract<Handshake, { type: 'auth' }>,
): SessionLease

/** What both sides of the provider channel sign; see seam/README.md. */
export interface ProviderTranscript {
  generation: string
  providerNonce: Uint8Array
  hostNonce: Uint8Array
  binding: ChannelBinding
  bindingValue: Uint8Array
  helloCapabilities: Capability[]
  authCapabilities: Capability[]
  hostKid: string
}
export function providerTranscriptBytes(
  t: ProviderTranscript,
  role: 'host' | 'provider',
  welcome?: { channelId: string; revocationSeq: number },
): Buffer
/** Returns the host key that signed `proof`. */
export function verifyProviderAuth(hostKeys: Uint8Array[], t: ProviderTranscript, proof: string): Uint8Array
export function verifyProviderWelcome(
  providerKey: Uint8Array,
  t: ProviderTranscript,
  channelId: string,
  revocationSeq: number,
  proof: string,
): void

export function negotiate(
  hostGeneration: Generation,
  hostCapabilities: Capability[],
  clientGeneration: Generation,
  clientCapabilities: Capability[],
): Capability[]
export function negotiateFor(
  required: Capability,
  hostGeneration: Generation,
  hostCapabilities: Capability[],
  clientGeneration: Generation,
  clientCapabilities: Capability[],
): Capability[]
export function jsonEqual(a: unknown, b: unknown): boolean

export interface Held {
  operation_id: string
  origin: string
  class: string
  epoch: number
  /** Page requests only: the first epoch since which nothing voided answers. */
  driver_since?: number
  ticket?: string
  request_id?: string
  decision_id?: string
  evidence?: unknown
}
export interface Clock {
  nowMs: number
  consumed: string[]
}
export function checkDecision(d: Decision, held: Held, clock: Clock): void
export function checkApproval(a: Approval, held: Held, clock: Clock): void
export function checkDispatchAck(
  ack: DispatchAck,
  intent: { operation_id: string; epoch: number; evidence?: unknown },
  nowMs: number,
): void
/** The host's revocation log position: last entry applied, highest named. */
export interface RevocationLog {
  applied: number
  head: number
}
export function checkHeartbeat(
  hb: Heartbeat,
  channel: { channel_id: string; heartbeat_seq: number },
  log: RevocationLog,
): void
export function checkRevoke(revoke: Revoke, lastSeq: number): void
/** The position after a message named `seq`: head only rises. */
export function namedLog(log: RevocationLog, seq: number): RevocationLog
/** Checks welcome's position against the one kept; returns the new one. */
export function checkWelcome(revocationSeq: number, log: RevocationLog): RevocationLog
/** Returns the new position; not synced (applied < head) means ask again. */
export function checkRevocations(revokes: Revoke[], latestSeq: number, log: RevocationLog): RevocationLog
/** `approvals` is a list of [approval_id, operation_id]. */
export function checkReceipt(receipt: Receipt, approvals: [string, string][]): void
/** Each asked operation once, in receipts, pending or missing. */
export function checkReceiptAnswer(
  answer: Extract<HostToProvider, { type: 'receipt_answer' }>,
  query: { query_id: string; operation_ids: string[] },
  approvals: [string, string][],
): void
/** `pending` is a list of [operation_id, seq]. */
export function checkReceiptAck(operationId: string, seq: number, pending: [string, number][]): void
export function checkLeaseRequest(
  request: { generation: string; capabilities: string[] },
  generation: string,
  capabilities: string[],
): string[]
/** A session lease the provider issued; `revoked` if a revoke covers it or a parent. */
export interface IssuedLease {
  identities: string[]
  revoked: boolean
  expires_at_ms: number
  parent_expires_at_ms?: number
}
/** Why the provider denies a descriptor before any policy, or null. */
export function leaseDenies(descriptor: Descriptor, lease: IssuedLease | undefined, nowMs: number): DenyReason | null
/** An approval of a read that is not used up yet. */
export interface ReadApproval {
  lease_id: string
  identity: string
  op: string
  origin: string
  expires_at_ms: number
}
/** Whether it covers one origin of this read, so the host uses it up instead of asking again. */
export function readApproved(descriptor: Descriptor, approval: ReadApproval, nowMs: number): boolean
/** How long after its dispatch an action covers the requests it causes. */
export const ACTION_WINDOW_MS: number
/** What the relay host knows when a page makes a request by itself. */
export interface PageHost {
  /** Who drove last; nobody on an unused profile, unknown when the host cannot tell. */
  driver:
    | {
        type: 'agent'
        agent: string
        lease_id: string
        revoked: boolean
        expires_at_ms: number
        parent_expires_at_ms?: number
        handoff_unresolved: boolean
      }
    | { type: 'person' }
    | { type: 'nobody' }
    | { type: 'unknown' }
  /** Channel up, heartbeat recent, revocation log synced. */
  provider_current: boolean
  /**
   * The last action dispatched for that agent. A read is not one; a scroll or
   * tab is, but its class is read, so it covers no request.
   */
  last_action?: { tab: string; class: string; origin: string; dispatched_at_ms: number }
  /** Decisions that allowed an earlier page request. */
  allows: {
    lease_id: string
    identity: string
    op: string
    class: string
    origin: string
    initiator?: string
    expires_at_ms: number
  }[]
  open_gates: { agent: string; identity: string; origin: string; class: string }[]
  /** Unused approvals that left no standing grant. */
  approvals: {
    lease_id: string
    identity: string
    op: string
    class: string
    origin: string
    url: string
    method?: string
    expires_at_ms: number
  }[]
}
export interface PageSource {
  /** Absent for a worker the host cannot give a tab. */
  tab?: string
  /** Also true when the host cannot trace the request to an untouched tab. */
  touched: boolean
  /** For a redirect of a request an action covered: that action's origin. */
  redirect_covered_by?: string
}
export type PageOutcome = 'let_through' | 'use_approval' | 'ask' | 'refuse' | 'report'
/** What the host does with the request, or null if the descriptor is not a page's. */
export function pageOutcome(
  descriptor: Descriptor,
  source: PageSource,
  host: PageHost,
  nowMs: number,
): PageOutcome | null
export interface LeaseGrant {
  agent: string
  identities: string[]
  scopes: string[]
  direct: boolean
  revoked: boolean
  expired: boolean
}
export function leaseRefusal(
  request: { agent?: string; identities?: string[]; scopes: string[] },
  state: { channel: 'fronted' | 'direct'; channelAgent?: string; grant?: LeaseGrant; unavailable: boolean },
): 'unavailable' | 'wrong_agent' | 'revoked' | 'not_granted' | null
export function checkLeaseReply(
  reply: { type: string; request_id?: string; capabilities?: string[] },
  openRequestId: string,
  offered: string[],
): void
export const SYNC_QUEUE_LIMIT_MS: number
export interface SyncHost {
  member: boolean
  last_seq: number
  logouts: number
  sync_on: boolean
  current: boolean
  checking: boolean
  sealing_key: string
  recipe_versions: number[]
  epoch: number
  selected: boolean
  valid_session: boolean
  now_ms: number
}
export function decideSync(frame: SyncFrame, host: SyncHost): SyncOutcome | null
export function checkSyncReply(
  reply: SyncReply,
  open: { key_id: string; seqs: number[]; nonces: string[]; state_seq: number },
): void
export function revokeCuts(revoke: Revoke, lease: SessionLease): boolean
export function checkPasskeyApproval(
  a: PasskeyApproval,
  held: { agent: string; ceremony: PasskeyCeremony },
  clock: Clock,
): void
export function checkMember(member: Member, requested: string[]): void
/** The largest JarContents plaintext, in bytes (512 KiB less the 16-byte tag). */
export const JAR_PLAINTEXT_LIMIT: number
/** The largest cookie name and value together, in bytes. */
export const COOKIE_SIZE_LIMIT: number
export function checkRecipe(recipe: SiteRecipe): void
export function checkJarContents(jar: JarContents, recipe: SiteRecipe): void
