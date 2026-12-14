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
