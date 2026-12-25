// Checks for "are you human" that a page shows (PLAN R9): which provider's a
// frame is, and how often an agent may try. No service solves anything here.
// The agent clicks a checkbox, or answers a puzzle from a screenshot, with its
// ordinary input. Tries are few, so an agent that goes on and on cannot get the
// person's account locked; after them a person takes over.

// Clicks on a checkbox, and clicks in a puzzle: two rounds of nine tiles, each
// with a button to send them, and a few more.
export const CLICKS = 2
export const INPUTS = 24
// Tries are forgotten after this long without one.
const FORGET = 10 * 60_000

export interface Challenge {
  provider: string
  // Whether a frame of this kind with no checkbox in it is a puzzle. Others are
  // a badge, or a check that is still running.
  puzzle: boolean
}

/** The check a frame belongs to, by its address. */
export function challengeOf(address: string): Challenge | undefined {
  const url = URL.parse(address)
  if (!url || !/^https?:$/.test(url.protocol)) return
  const { hostname: host, pathname: path } = url
  if (host === 'challenges.cloudflare.com')
    return { provider: 'Cloudflare Turnstile', puzzle: false }
  if (/^(www\.google\.com|(www\.)?recaptcha\.net)$/.test(host)) {
    const kind = /^\/recaptcha\/(?:api2|enterprise)\/(anchor|bframe)$/.exec(path)?.[1]
    return kind && { provider: 'reCAPTCHA', puzzle: kind === 'bframe' } || undefined
  }
  if (/(^|\.)hcaptcha\.com$/.test(host)) return { provider: 'hCaptcha', puzzle: true }
}

type Kind = 'checkbox' | 'puzzle'
const cap = (kind: Kind) => (kind === 'checkbox' ? CLICKS : INPUTS)

/** How often each site's checks were tried, by kind. */
export function tries(now = Date.now) {
  const made = new Map<string, { count: number; at: number }>()
  const key = (site: string, kind: Kind) => kind + ' ' + site
  const left = (site: string, kind: Kind) => {
    const one = made.get(key(site, kind))
    if (!one || now() - one.at > FORGET) return cap(kind)
    return Math.max(0, cap(kind) - one.count)
  }
  return {
    left,
    count(site: string, kind: Kind) {
      made.set(key(site, kind), { count: cap(kind) - left(site, kind) + 1, at: now() })
    },
    // Passed: what comes next is a new check.
    passed(site: string) {
      for (const kind of ['checkbox', 'puzzle'] as const) made.delete(key(site, kind))
    },
  }
}

export const HANDOFF =
  'This check for a person was tried enough. Do not try again. Hand off, so a person can do it'
export const PERSONS =
  "This browser's policy leaves checks for a person to a person. Hand off"
