// Serve on the relying party's own approval page. Call from a confirmation click.
export async function approveSignIn(
  options: PublicKeyCredentialRequestOptionsJSON,
  signal?: AbortSignal,
) {
  if (
    window.top !== window ||
    !window.isSecureContext ||
    options.rpId !== location.hostname ||
    options.userVerification !== 'required'
  )
    throw Error('Invalid approval context')

  const destination = location.href
  const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(options)
  const credential = await navigator.credentials.get({ publicKey, signal })
  if (
    !(credential instanceof PublicKeyCredential) ||
    location.href !== destination
  )
    throw Error('Approval cancelled or page changed')
  const result = await fetch(destination, {
    method: 'POST',
    mode: 'same-origin',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(credential.toJSON()),
    signal,
  })
  if (result.status !== 204) throw Error('Approval rejected or expired')
}
