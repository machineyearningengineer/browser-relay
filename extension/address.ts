/** The host's address as a person types it, for a WebSocket. */
export function address(typed: string) {
  const text = typed.trim()
  const url = new URL(/^[a-z]+:\/\//i.test(text) ? text : 'https://' + text)
  // Only this machine is reached without TLS.
  const here = /^(127\.0\.0\.1|localhost)$/.test(url.hostname)
  if (
    !(url.protocol === 'https:' || (url.protocol === 'http:' && here)) ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  )
    throw Error('Enter the address as the browser host shows it')
  return url.origin.replace(/^http/, 'ws')
}
