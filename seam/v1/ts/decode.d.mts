// Types for decode.mjs. The message types are generated in types.ts.
import type {
  Approval,
  Capability,
  ChannelBinding,
  Decision,
  Envelope,
  ErrorTag,
  Generation,
  Handshake,
  PayloadType,
  SessionLease,
} from './types.js'

export const GENERATION: 'seam/v1'
export const MAX_MESSAGE_BYTES: number
export const MAX_DEPTH: number
export const MESSAGES: readonly string[]

export type Stage = 'parse' | 'schema' | 'auth' | 'meaning'
export type Message = 'Handshake' | 'Envelope' | 'SessionLease' | 'Decision' | 'Approval' | 'Descriptor' | 'Receipt'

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

export function negotiate(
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
