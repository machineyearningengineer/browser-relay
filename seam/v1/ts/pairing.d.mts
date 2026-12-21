// Types for pairing.mjs: SPAKE2+ (RFC 9383, P256-SHA256-HKDF-SHA256-HMAC-SHA256)
// as seam/v1 pairing uses it. Points are 65-byte SEC1 uncompressed encodings;
// scalars are 32-byte big-endian. Test reference only: not constant time.
import type { Capability, Generation } from './types.js'

export const PAIRING_CONTEXT: Buffer
export const SCRYPT_LOG_N: number

export interface Point {
  x: bigint
  y: bigint
}
export function encode(point: Point): Buffer
/** A point on P-256, or throws auth.bad_share. */
export function decodePoint(bytes: Uint8Array): Point
/** A `P256Point` from the wire, checked; returns its 65 bytes. */
export function shareFromWire(text: string): Buffer

export function derive(code: string, pairingId: string): { w0: Buffer; w1: Buffer }
export function registration(w1: Uint8Array): Buffer
export function context(
  generation: Generation,
  pairingId: string,
  helloCapabilities: Capability[],
  shareCapabilities: Capability[],
): Buffer
export function proverShare(x: Uint8Array, w0: Uint8Array): Buffer
export function verifierShare(y: Uint8Array, w0: Uint8Array): Buffer

export interface Parties {
  context: Uint8Array
  proverKey: Uint8Array
  verifierKey: Uint8Array
  shareP: Uint8Array
  shareV: Uint8Array
}
export interface Keys {
  transcript: Buffer
  kMain: Buffer
  kConfirmP: Buffer
  kConfirmV: Buffer
  kShared: Buffer
  confirmP: Buffer
  confirmV: Buffer
}
export function proverFinish(x: Uint8Array, w: { w0: Uint8Array; w1: Uint8Array }, parties: Parties): Keys
export function verifierFinish(y: Uint8Array, w0: Uint8Array, L: Uint8Array, parties: Parties): Keys
/** Throws auth.bad_confirmation unless `received` is HMAC(key, share). */
export function checkConfirmation(key: Uint8Array, share: Uint8Array, received: string): void
