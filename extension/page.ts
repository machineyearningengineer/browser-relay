// The extension's one page: pairing, and which sites this browser syncs.
import type { Request, Status } from './status.js'

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const form = $<HTMLFormElement>('pair'),
  error = $('error')

async function ask(m: Request): Promise<Status> {
  const { ok, error } = await chrome.runtime.sendMessage(m)
  if (error) throw Error(error)
  return ok
}

const NOTES: Record<string, string> = {
  import: 'Sent. The browser host tries it now.',
  synced: 'The browser host is signed in.',
  not_taken:
    'The site may not have accepted this login on the browser host. Sign in there instead.',
  kept: 'The browser host is already signed in, and kept that login.',
  signed_out: 'Not signed in here. Sign in and it syncs.',
  needs_tab: 'Open the site in a tab so its login can be read.',
  no_permission: 'Chrome no longer lets this extension reach the site.',
  unknown_recipe: 'The browser host has another version of this site’s rules. Update both.',
  unsupported: 'This login holds something that cannot be moved.',
  too_large: 'This login is too large to move.',
  busy: 'The browser host is busy with this site. It is tried again soon.',
  unavailable: 'The browser host cannot take logins now. It is tried again soon.',
  refused: 'The browser host could not open this login.',
  not_member: 'The browser host has not let this browser in.',
  sync_off: 'Login sync is off on the browser host.',
  not_selected: 'The browser host no longer syncs this site.',
}

function state(s: Status) {
  if (s.removed)
    return 'This browser was removed on the browser host, and the logins it sent were deleted there.'
  if (!s.paired) return 'Use a login of this browser in the one on your browser host.'
  const host = `Paired with ${s.address}. `
  if (!s.contacted) return host + 'It has not answered yet.'
  if (s.locked) return host + 'Login sync is locked off there.'
  if (!s.on) return host + 'Login sync is off there.'
  if (!s.member) return host + 'Let this browser in, in latch, to see and choose sites. If that host no longer uses latch, choose “Forget this host” and pair again.'
  return host + 'Only the sites you choose are sent, encrypted to that host.'
}

function show(s: Status) {
  $('state').textContent = state(s)
  error.hidden = !s.problem
  error.textContent = s.problem
  form.hidden = s.paired
  $('more').hidden = !s.paired
  // Until it is let in, the host does not say which sites sync there.
  const rows = !s.paired || !s.member
    ? []
    : s.sites.map((site) => {
        const row = document.createElement('li'),
          text = document.createElement('div'),
          note = document.createElement('small')
        text.append(site.site, note)
        note.textContent = site.selected
          ? site.waits
            ? 'Waits for the browser host.'
            : (NOTES[site.note ?? ''] ?? 'Syncs.')
          : site.there
            ? 'Still on the browser host, not chosen here.'
            : 'Not synced.'
        row.append(text)
        const button = (label: string, act: () => Promise<Status>, main = false) => {
          const b = document.createElement('button')
          b.textContent = label
          b.setAttribute('aria-label', `${label}: ${site.site}`)
          b.className = main ? 'main' : ''
          b.disabled = !s.on
          b.onclick = () => run(act)
          row.append(b)
        }
        // Chrome asks the person here, once per site.
        const allowed = async (m: Request) => {
          if (!(await chrome.permissions.request({ origins: site.origins })))
            throw Error('Chrome has to let this extension reach the site first')
          return ask(m)
        }
        if (site.selected) {
          // The host cannot tell another account from a login that was renewed.
          if (/^(kept|synced|not_taken)$/.test(site.note ?? ''))
            button(site.note === 'kept' ? 'Replace it' : 'Send this one instead', () => allowed({ op: 'replace', site: site.site }))
          if (site.note === 'no_permission' || site.note === 'needs_tab')
            button('Read it now', () => allowed({ op: 'export', site: site.site }))
        } else if (site.known)
          button('Sync this login', () => allowed({ op: 'select', site: site.site }), true)
        if (site.selected || site.there)
          button('Delete from host', () => ask({ op: 'remove', site: site.site }))
        return row
      })
  if (s.member && !rows.length) {
    const none = document.createElement('li')
    none.textContent = 'This build has no site rules yet.'
    rows.push(none)
  }
  $('sites').replaceChildren(...rows)
}

async function run(act: () => Promise<Status>) {
  const buttons = [...document.querySelectorAll('button')]
  for (const b of buttons) b.disabled = true
  try {
    show(await act())
  } catch (e) {
    show(await ask({ op: 'status' }))
    error.hidden = false
    error.textContent = (e as Error).message
  } finally {
    for (const b of document.querySelectorAll<HTMLButtonElement>('form button, #more button'))
      b.disabled = false
  }
}

form.onsubmit = (e) => {
  e.preventDefault()
  const code = $<HTMLInputElement>('code')
  const typed = { address: $<HTMLInputElement>('address').value, code: code.value }
  code.value = ''
  void run(() => ask({ op: 'pair', ...typed }))
}
$('sync').onclick = () => run(() => ask({ op: 'sync' }))
$('unpair').onclick = () => {
  if (
    confirm(
      'Forget this host? The logins it has stay there until you run browser-relay revoke on it.',
    )
  )
    void run(() => ask({ op: 'unpair' }))
}
void run(() => ask({ op: 'status' }))
