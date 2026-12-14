// Optional relying-party helper. Keep one instance per pending sign-in on the
// site's server. The viewer, agent and browser host never receive assertions.
import { randomUUID } from 'node:crypto'
import { verifyAuthenticationResponse } from '@simplewebauthn/server'

export function pendingSignIn({
  session,
  credential,
  saveCounter,
  origin,
  rpID,
  challenge,
  id = randomUUID(),
  clock = Date.now,
}: {
  session: string
  credential: import('@simplewebauthn/server').WebAuthnCredential
  saveCounter?: (update: {
    id: string
    previous: number
    next: number
  }) => Promise<boolean>
  origin: string
  rpID: string
  challenge: string
  id?: string
  clock?: () => number
}) {
  if (!session || !credential?.id || !challenge || !rpID || !origin || !id)
    throw Error('Missing sign-in binding')
  const site = new URL(origin)
  if (
    site.origin !== origin ||
    (site.protocol !== 'https:' &&
      !(site.hostname === 'localhost' && site.protocol === 'http:')) ||
    site.hostname !== rpID
  )
    throw Error('Invalid sign-in origin')
  const deadline = clock() + 60000
  let state = 'waiting'
  const valid = () => clock() < deadline
  return {
    id,
    available(request: string) {
      return request === id && valid() && state === 'waiting'
    },
    cancel() {
      if (state !== 'consumed') state = 'cancelled'
    },
    async verify(
      request: string,
      response: import('@simplewebauthn/server').AuthenticationResponseJSON,
    ) {
      if (
        request !== id ||
        !valid() ||
        state !== 'waiting' ||
        response?.id !== credential.id
      )
        return false
      // Claim synchronously before the first await. Failure requires a new ceremony.
      state = 'checking'
      try {
        const proof = await verifyAuthenticationResponse({
          response,
          credential,
          expectedOrigin: origin,
          expectedRPID: rpID,
          expectedChallenge: challenge,
          requireUserVerification: true,
        })
        if (!proof.verified || state !== 'checking' || !valid()) return false
        // A durable store can atomically reject a concurrent credential update.
        if (saveCounter) {
          const saved = await saveCounter({
            id: credential.id,
            previous: credential.counter,
            next: proof.authenticationInfo.newCounter,
          })
          if (saved !== true || state !== 'checking' || !valid()) return false
        }
        state = 'approved'
        return true
      } catch {
        return false
      } finally {
        if (state === 'checking') state = 'cancelled'
      }
    },
    consume(originalSession: string) {
      if (originalSession !== session || state !== 'approved' || !valid())
        return false
      state = 'consumed'
      return true
    },
  }
}
