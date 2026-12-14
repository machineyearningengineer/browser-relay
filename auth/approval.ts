// The driver only discovers an invitation. Authentication belongs to the site.
export function approvalURL(
  documentURL: string,
  href: unknown,
  testOrigin?: string,
) {
  if (typeof href !== 'string' || !href.trim() || href.length > 4096) return
  try {
    const site = new URL(documentURL)
    const local =
      site.protocol === 'http:' &&
      site.hostname === 'localhost' &&
      site.origin === testOrigin
    if (
      (!local && site.protocol !== 'https:') ||
      site.username ||
      site.password
    )
      return
    const target = new URL(href, site)
    if (
      target.protocol !== site.protocol ||
      target.origin !== site.origin ||
      target.username ||
      target.password ||
      target.href.length > 4096
    )
      return
    return { approval: target.href, site: site.origin }
  } catch {
    return
  }
}

export async function discoverApproval(page: import('playwright').Page) {
  const before = page.url()
  const links = page.locator('head > link[rel="browser-relay-approval"]')
  const href = await links.evaluateAll((nodes) =>
    nodes.length === 1 ? nodes[0].getAttribute('href') : null,
  )
  if (page.url() === before) {
    const invitation = approvalURL(
      before,
      href,
      process.env.BROWSER_RELAY_TEST_ORIGIN,
    )
    if (invitation) return invitation
  }
  return { unavailable: true }
}
