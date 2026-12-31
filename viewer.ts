import type { Asks, Status, Tab } from './protocol.js'
type ElementFor<S extends string> = S extends keyof HTMLElementTagNameMap
  ? HTMLElementTagNameMap[S]
  : S extends '#typing' | '#tools'
    ? HTMLFormElement
    : S extends `${string} input${string}`
      ? HTMLInputElement
      : S extends '#approval a'
        ? HTMLAnchorElement
        : S extends 'dialog img'
          ? HTMLImageElement
          : S extends '#control' | '#site' | '#allow' | '#refuse' | '#close'
            ? HTMLButtonElement
            : HTMLElement
const $ = <S extends string>(s: S) =>
    document.querySelector(s) as ElementFor<S>,
  canvas = $('canvas'),
  ctx = canvas.getContext('2d')!
// A link from latch's inbox names the step it is about. It is a handle to look
// the step up by: it signs nobody in and allows nothing.
let step = linked()
function linked() {
  return /^#step=([\w.:-]{1,128})$/.exec(location.hash)?.[1]
}
// A paired device keeps its token in localStorage, so it stays paired across visits.
let secret =
  (/^#step=/.test(location.hash) ? '' : location.hash.slice(1)) ||
  sessionStorage.relay ||
  localStorage.relay
if (secret) sessionStorage.relay = secret
let local = false
history.replaceState(null, '', '/')
let ws: WebSocket,
  session: Partial<import('./protocol.js').Status> & { mine?: boolean } = {},
  frame = 0,
  previous = '',
  // The page in the picture tried to make a call and has to be loaded again first.
  reload = false,
  active = false,
  seen = false
const approval = $('#approval'),
  link = $('#approval a')
let expiry: ReturnType<typeof setTimeout> | undefined,
  invitation: string | undefined,
  expiresAt = 0
function forget() {
  clearTimeout(expiry)
  invitation = undefined
  $('#device').setAttribute('aria-pressed', 'false')
  approval.hidden = true
  link.removeAttribute('href')
  link.textContent = ''
}
let timer: ReturnType<typeof setTimeout> | undefined,
  generation = 0,
  touched = false,
  automatic = false
const mode = () => $('#modes input:checked').value
// The page is the control: a tap takes over from a working or paused agent.
const takeable = () =>
  !session.mine &&
  (session.mode === 'agent' || session.mode === 'paused') &&
  mode() !== 'manual'
function cancelReminder() {
  generation++
  clearTimeout(timer)
  $('#idle').hidden = true
}
function activity() {
  cancelReminder()
  if (!active || mode() === 'manual' || document.hidden || !document.hasFocus())
    return
  timer = setTimeout(() => {
    if (document.hidden || !active || $('dialog[open],:popover-open')) return
    $('#idle').hidden = false
    $('#notice').textContent = 'Still working?'
    if (mode() === 'automatic' && !touched && automatic && seen) {
      send('check_resume', { id: generation })
    }
  }, 30000)
}
function countdown() {
  let remaining = 10
  const tick = () => {
    if (document.hidden || !document.hasFocus() || !active)
      return cancelReminder()
    if (!remaining) {
      $('#notice').textContent = 'Checking page…'
      send('check_resume', { id: generation, final: true })
      return
    }
    $('#notice').textContent = 'Handing back in ' + remaining-- + 's'
    timer = setTimeout(tick, 1000)
  }
  tick()
}
for (const type of [
  'pointerdown',
  'keydown',
  'wheel',
  'input',
  'touchstart',
  'visibilitychange',
  'toggle',
])
  document.addEventListener(
    type,
    (e) => {
      if (!$('#idle').contains(e.target as Node)) activity()
    },
    true,
  )
window.addEventListener('blur', cancelReminder)
window.addEventListener('focus', activity)
const closeModes = () =>
  $('#modes').matches(':popover-open') && $('#modes').hidePopover()
addEventListener('resize', closeModes)
addEventListener('scroll', closeModes)
// The menu opens above the bar, flush with its trigger.
$('#modes').onbeforetoggle = (e) => {
  if ((e as ToggleEvent).newState !== 'open') return
  const r = $('#preferences').getBoundingClientRect()
  // The viewport without scrollbars: classic scrollbars would offset the menu.
  const { clientWidth, clientHeight } = document.documentElement
  $('#modes').style.right = clientWidth - r.right + 'px'
  $('#modes').style.bottom = clientHeight - r.top + 6 + 'px'
}
$('#modes').onchange = () => {
  $('#modes').hidePopover()
  if (session.mode) render(session as Status & { mine: boolean })
  activity()
}
$('#stay').onclick = () => {
  touched = true
  activity()
}
$('#resume').onclick = () => {
  cancelReminder()
  send('release')
}
function clear() {
  cancelReminder()
  $('#modes').hidePopover()
  canvas.classList.remove('ready')
  delete $('#stage').dataset.agent
  forget()
  frame++
  seen = false
  ctx.clearRect(0, 0, 1280, 800)
  $('#shade').hidden = false
  $('#navigation').hidePopover()
  $('#typing').hidePopover()
  $('#host').textContent = 'Browser'
  $('#feedback').textContent = ''
  $('#typing').reset()
  $('#tools').reset()
  $('nav').replaceChildren()
  previous = ''
}
// What an action that waits would do, in a person's words.
const DOES: Record<string, string> = {
  navigate: 'open',
  input: 'fill in or change something on',
  submit: 'submit a form on',
  login: 'sign in on',
  read: 'read',
  passkey: 'sign in with its passkey on',
}
// What only a person does.
const NEEDS: Record<string, string> = {
  login: 'sign in on',
  pay: 'pay on',
  send: 'send something on',
  delete: 'delete something on',
}
// The same page can be given another link while it is open.
window.addEventListener('hashchange', () => {
  step = linked()
  history.replaceState(null, '', '/')
  lookUp()
})
function lookUp() {
  if (!step || ws?.readyState !== 1) return
  ws.send(JSON.stringify({ op: 'step', id: 'step', step }))
  step = undefined
}
$('#close').onclick = () => {
  $('#step').hidden = true
}
// What the link was about. Without one still waiting, the viewer just opens.
function tell(about: (Asks & { identity: string; person?: boolean }) | null) {
  $('#step').hidden = !about
  if (!about) return
  const does = about.person
    ? (NEEDS[about.class] ?? 'do the next step on')
    : (DOES[about.class] ?? about.class + ' on')
  $('#about').textContent =
    `${about.identity}: ${about.agent ?? 'the agent'} ${about.person ? 'needs you to' : 'wants to'} ${does} ${about.site}`
  $('#how').textContent = about.person
    ? 'Take over to do it, then return control.'
    : about.latch
      ? 'Answer it in latch, or take over.'
      : 'Answer it here, or take over.'
}
let shown = ''
function ask(asks?: Asks | null) {
  $('#asks').hidden = !asks
  if (shown === (asks?.step ?? '')) return
  shown = asks?.step ?? ''
  if (!asks) return
  const adding = asks.class === 'passkey_new'
  $('#question').textContent = adding
    ? `Let agents sign in as “${asks.account}” on ${asks.site} with a passkey of their own?`
    : `${asks.agent ?? 'The agent'} wants to ${DOES[asks.class] ?? asks.class + ' on'} ${asks.site}${asks.account ? ` as “${asks.account}”` : ''}`
  $('#allow').hidden = $('#refuse').hidden = !!asks.latch
  $('#stands').textContent = asks.latch
    ? 'Answer it in latch, or take over.'
    : adding
      ? 'Relay keeps the passkey on this host. You are asked at each sign-in.'
      : asks.stands
      ? 'Allowing this also allows it to do the same kind of thing on this site for 90 days.'
      : 'This allows it once.'
  // A click meant for something else must not answer a question just shown.
  for (const [id, approve] of [
    ['#allow', true],
    ['#refuse', false],
  ] as const) {
    $(id).disabled = true
    $(id).onclick = () => {
      ws.send(
        JSON.stringify({
          op: 'answer',
          epoch: session.epoch,
          step: asks.step,
          approve,
        }),
      )
      $('#asks').hidden = true
    }
  }
  setTimeout(() => {
    if (shown === asks.step)
      $('#allow').disabled = $('#refuse').disabled = false
  }, 600)
}
function send(op: string, params = {}) {
  const leaves = op === 'tab' || op === 'goto'
  if (
    old &&
    !leaves &&
    !['take', 'release', 'device_approval', 'check_resume'].includes(op)
  )
    return false
  if (active && !['scroll', 'check_resume'].includes(op)) touched = true
  if (invitation && !['device_approval', 'scroll'].includes(op)) forget()
  if (ws.readyState === 1 && (active || op === 'take')) {
    if (op === 'take' || op === 'release')
      $('#stage').toggleAttribute('data-pending', true)
    if (old && leaves) {
      // Nor does one still being decoded count.
      frame++
      params = { ...params, id: (leaving = crypto.randomUUID()) }
    }
    ws.send(JSON.stringify({ op, epoch: session.epoch, ...params }))
  }
  return true
}
function render(s: Status & { mine: boolean; asks?: Asks | null }) {
  const changed = session.epoch !== s.epoch
  if (changed) {
    clear()
    touched = !(s.mine && session.mode === 'agent' && !s.busy)
    // Its pictures start only once the action before it is done.
    leaving = ''
    expect()
  }
  // A host that cannot be told, or has no picture to send, works as before.
  if (!s.looking) current()
  const wasActive = active
  session = s
  ask(s.asks)
  // The bar moves when control changes hands; its menu would be left behind.
  if ($('#stage').hasAttribute('data-mine') !== s.mine) closeModes()
  $('#stage').toggleAttribute('data-mine', s.mine)
  $('#call').hidden = !reload || !s.mine
  $('#stage').removeAttribute('data-pending')
  if (s.mode === 'agent') $('#stage').dataset.agent = s.busy ? 'busy' : 'idle'
  else delete $('#stage').dataset.agent
  active = s.mine && !s.busy
  automatic = s.operations.includes('check_resume')
  $('#modes input[value=automatic]').disabled = !automatic
  if (!automatic && mode() === 'automatic')
    $('#modes input[value=assisted]').checked = true
  $('#autoHelp').textContent = automatic
    ? 'Countdown after 30s idle.'
    : 'Requires host approval.'
  canvas.classList.toggle('ready', takeable())
  if (changed || wasActive !== active) activity()
  $('#device').hidden = !active || !s.operations.includes('device_approval')
  $('#control').textContent = s.mine ? 'Return control' : 'Take over'
  $('#control').disabled = !!(
    (s.mine && s.busy) ||
    (!s.mine && s.mode === 'human')
  )
  $('#site').disabled = $('#keyboard').hidden = !active
  $('#state').textContent = s.mine
    ? s.busy
      ? 'Finishing action'
      : 'You have control'
    : s.asks
      ? 'Agent is waiting for you'
      : s.mode === 'agent'
        ? 'Agent has control'
        : s.mode === 'paused'
          ? 'Paused for you'
          : 'Another viewer has control'
  $('#shade').textContent =
    !s.mine && s.mode === 'human'
      ? 'Another viewer has control'
      : takeable()
        ? 'Tap to take control'
        : s.mode === 'paused'
          ? 'Take control to resume'
          : 'Waiting for a frame…'
  if (s.no_view)
    $('#shade').textContent =
      'This browser cannot show its pages here. Taking control still keeps the agent out'
  if (!s.mine && s.mode === 'human') clear()
}
// A hidden page is sent nothing, and the host stops filming if nobody else looks.
// Shown again, it always gets a picture. Until then the one here is `old`, and
// nothing done on it reaches the page, then or later. A tab or an address can
// still be opened, and then only a picture made after that counts.
const LATE = 'The current picture has not arrived.'
let looking = true,
  old = false,
  looks = 0,
  answered = 0,
  leaving = '',
  late: ReturnType<typeof setTimeout> | undefined
function look() {
  if (session.mode && !session.looking) return
  if (document.hidden) {
    old = true
    seen = false
    clearTimeout(late)
  }
  if (!session.looking || looking !== document.hidden || ws.readyState !== 1)
    return
  looking = !document.hidden
  // One still being decoded is from before.
  frame++
  ws.send(JSON.stringify({ op: 'looking', id: ++looks, on: looking }))
  expect()
}
// The tab or address asked for is open, or was refused: film afresh.
function arrived() {
  leaving = ''
  if (!looking) return
  for (const on of [false, true])
    ws.send(JSON.stringify({ op: 'looking', id: ++looks, on }))
  expect()
}
function expect() {
  clearTimeout(late)
  if (!old || document.hidden) return
  late = setTimeout(() => {
    if (!old) return
    if (session.mine)
      $('#feedback').textContent =
        LATE +
        ' Until it does, clicks, keys, scrolling and Back do not reach the page. You can still change tab or open an address.'
    else if ($('#shade').hidden)
      $('#feedback').textContent = LATE + ' This one may be old.'
  }, 3000)
}
function current() {
  clearTimeout(late)
  old = false
  if ($('#feedback').textContent!.startsWith(LATE)) $('#feedback').textContent = ''
}
document.addEventListener('visibilitychange', look)
function connect() {
  ws = new WebSocket(
    (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/',
  )
  ws.onopen = () => ws.send(secret || '')
  ws.onclose = (event) => {
    clear()
    ask()
    active = false
    // Anything a new connection brings is current.
    looking = true
    answered = looks
    clearTimeout(late)
    session = {}
    $('#state').textContent = 'Disconnected'
    $('#control').disabled = true
    $('#stage').removeAttribute('data-mine')
    $('#stage').removeAttribute('data-pending')
    $('#pair').hidden =
      $('#site').disabled =
      $('#device').hidden =
      $('#keyboard').hidden =
        true
    $('#shade').textContent = 'Connection lost. Reconnecting…'

    if (event.code === 4003) {
      if (localStorage.relay === secret) delete localStorage.relay
      $('#shade').textContent =
        'Invite expired or revoked. Pair this device again.'
      return
    }
    setTimeout(connect, 1800)
  }
  ws.onmessage = async ({ data }) => {
    if (typeof data !== 'string') {
      // One sent before the page was hidden can arrive after it is shown.
      const n = ++frame,
        now = looking && answered === looks && !leaving,
        image = await createImageBitmap(data)
      if (n === frame && now) {
        ctx.drawImage(image, 0, 0)
        $('#shade').hidden = true
        seen = true
        current()
      }
      image.close()
      if (ws.readyState === 1) ws.send(JSON.stringify({ op: 'ack' }))
      return
    }
    const msg = JSON.parse(data.toString())
    if (msg.pairing) local = true
    if (msg.pairing || msg.device) $('#pair').hidden = false
    if (msg.paired)
      sessionStorage.relay = localStorage.relay = secret = msg.paired
    if (msg.id === 'step') return tell(msg.result?.step ?? null)
    if (msg.result?.looking !== undefined) {
      answered = msg.id
      return
    }
    if (leaving && msg.id === leaving) arrived()
    if (msg.error) $('#feedback').textContent = msg.error
    if (msg.devices) {
      $('#devices').replaceChildren(
        ...msg.devices.map(
          (d: { id: string; label: string; paired: number }) => {
            const item = document.createElement('li'),
              name = document.createElement('span'),
              revoke = document.createElement('button')
            // Two phones of one kind differ by when they paired and their id,
            // the one browser-relay devices and revoke use.
            name.textContent =
              d.label +
              (d.id === msg.you ? ' (this device)' : '') +
              ' · paired ' +
              new Date(d.paired).toLocaleString([], {
                dateStyle: 'medium',
                timeStyle: 'short',
              }) +
              ' · ' +
              d.id
            revoke.textContent = 'Revoke'
            revoke.onclick = () => ws.send('revoke ' + d.id)
            item.append(name, revoke)
            return item
          },
        ),
      )
      if (!msg.devices.length) $('#devices').textContent = 'None'
      $('#revoke').hidden = !local
      $('#removed').hidden = !msg.removed
      if (msg.removed)
        $('#removed').textContent =
          'Removed. What it approved for agents may still stand. To see it, run this on the browser host: browser-relay revoke --device ' +
          msg.removed +
          (msg.session === 'default' ? '' : ' --session ' + msg.session) +
          '. Add --approvals to end it.' +
          (msg.latch
            ? " latch decides here and keeps what people approve there. Removing a device does not end that: look under Standing grants in latch's inbox."
            : '')
      if (!$('dialog').open) $('dialog').showModal()
    }
    if (msg.qr) {
      $('dialog img').src = msg.qr
      $('#scan').hidden = false
      if (!$('dialog').open) $('dialog').showModal()
      setTimeout(() => {
        if ($('dialog img').src === msg.qr) $('dialog').close()
      }, 60000)
    }
    if (
      invitation &&
      msg.id === invitation &&
      active &&
      msg.result?.epoch === session.epoch &&
      Date.now() < expiresAt
    ) {
      const target = URL.parse(msg.result.approval)
      if (
        target &&
        !target.username &&
        !target.password &&
        target.origin === msg.result.site &&
        (target.protocol === 'https:' ||
          (target.protocol === 'http:' && target.hostname === 'localhost'))
      ) {
        link.href = target.href
        link.textContent = 'Continue to ' + target.origin
        approval.hidden = false
      } else {
        forget()
        $('#feedback').textContent =
          'This site has no compatible approval link. Use its own sign-in options.'
      }
    }
    if (
      msg.result?.canResume !== undefined &&
      active &&
      msg.id === generation &&
      msg.result.epoch === session.epoch
    ) {
      if (
        msg.result.canResume &&
        !touched &&
        mode() === 'automatic' &&
        !document.hidden &&
        document.hasFocus()
      ) {
        if (msg.result.final) send('release')
        else countdown()
      } else $('#notice').textContent = 'Hand back manually when ready.'
    }
    if (active && typeof msg.result?.copied === 'string')
      navigator.clipboard
        .writeText(msg.result.copied)
        .catch(
          () =>
            ($('#feedback').textContent = 'Copy did not reach your clipboard.'),
        )
    if (msg.error) {
      $('#stage').removeAttribute('data-pending')
      forget()
      cancelReminder()
      touched = true
      $('#feedback').textContent = msg.error
    }
    if (msg.mode) {
      render(msg)
      look()
      lookUp()
    }
    if (msg.tabs && msg.epoch === session.epoch) {
      const key = JSON.stringify(msg.tabs)
      if (previous === key) return
      previous = key
      reload = !!msg.tabs.find((t: Tab) => t.active)?.reload
      $('#call').hidden = !reload || !session.mine
      $('#host').textContent =
        msg.tabs.find((t: Tab) => t.active)?.host || 'Browser'
      $('nav').replaceChildren(
        ...(msg.tabs.length > 1 ? msg.tabs : []).map(
          (tab: Tab, index: number) => {
            const b = document.createElement('button')
            b.textContent = tab.host
            b.disabled = !session.mine
            b.setAttribute('aria-current', String(tab.active))
            b.onclick = () => {
              send('tab', { index })
              $('#navigation').hidePopover()
            }
            return b
          },
        ),
      )
    }
  }
}
$('#pair').onclick = () => ws.send(local ? 'pair' : 'devices')
$('#revoke').onclick = () => ws.send('revoke')
$('#dismiss').onclick = () => $('dialog').close()
$('dialog').onclose = () => {
  $('dialog img').removeAttribute('src')
  $('#scan').hidden = true
}
$('#control').onclick = () => {
  $('#feedback').textContent = ''
  send(session.mine ? 'release' : 'take')
}
$('#device').onclick = () => {
  if (invitation) return forget()
  $('#feedback').textContent = ''
  invitation = crypto.randomUUID()
  expiresAt = Date.now() + 60000
  expiry = setTimeout(forget, 60000)
  $('#device').setAttribute('aria-pressed', 'true')
  send('device_approval', { id: invitation })
}
document.addEventListener(
  'keydown',
  (e) => {
    if (e.key === 'Escape' && invitation) {
      e.preventDefault()
      e.stopPropagation()
      forget()
    }
  },
  true,
)
link.onclick = (event) => {
  if (!active || !invitation || Date.now() >= expiresAt) event.preventDefault()
  invitation = undefined
  setTimeout(forget, 0)
}
$('#back').onclick = () => {
  send('back')
  $('#navigation').hidePopover()
}
$('#tools').onsubmit = function (e) {
  e.preventDefault()
  if (!send('goto', { url: $('#tools input').value })) return
  $('#tools').reset()
  $('#navigation').hidePopover()
}
$('#typing').onsubmit = function (e) {
  e.preventDefault()
  if (!send('text', { text: $('#typing input').value })) return
  $('#typing').reset()
}
$('#typing').ontoggle = (e) => {
  if (e.newState === 'closed') $('#typing').reset()
}
$('#enter').onclick = () => send('key', { key: 'Enter' })
// The tap that takes control never reaches the page, nor does the rest of a
// double tap or double click on the same spot.
let tap = { t: -Infinity, x: 0, y: 0 }
canvas.onclick = (e) => {
  if (!active) {
    if (takeable()) {
      tap = { t: e.timeStamp, x: e.clientX, y: e.clientY }
      send('take')
    }
    return
  }
  if (
    !seen ||
    (e.timeStamp - tap.t < 500 &&
      Math.hypot(e.clientX - tap.x, e.clientY - tap.y) < 24)
  )
    return
  canvas.focus()
  const r = canvas.getBoundingClientRect()
  send('point', {
    x: Math.floor(((e.clientX - r.left) * 1280) / r.width),
    y: Math.floor(((e.clientY - r.top) * 800) / r.height),
  })
}
canvas.onwheel = (e) => {
  if (active) {
    e.preventDefault()
    send('scroll', { dx: e.deltaX, dy: e.deltaY })
  }
}
let escaped = -Infinity
const mac = /Mac|iP/.test(navigator.platform)
canvas.onkeydown = (e) => {
  if (!active || e.isComposing) return
  // Paste stays with the browser: its paste event carries the clipboard text.
  if ((mac ? e.metaKey : e.ctrlKey) && e.code === 'KeyV') return
  e.preventDefault()
  // Keys, Tab included, go to the page; Escape twice leaves it for the controls.
  // A held key repeats; only a second press counts.
  if (e.key === 'Escape' && !e.repeat) {
    if (e.timeStamp - escaped < 600) return $('#control').focus()
    escaped = e.timeStamp
  }
  if (
    [
      'Shift',
      'Control',
      'Alt',
      'Meta',
      'CapsLock',
      'Dead',
      'Process',
      'Unidentified',
    ].includes(e.key)
  )
    return
  const modifiers =
    +e.altKey | (+e.ctrlKey << 1) | (+e.metaKey << 2) | (+e.shiftKey << 3)
  send('key', { key: e.key, code: e.code, modifiers, mac })
}
canvas.onpaste = (e) => {
  if (active) {
    e.preventDefault()
    send('text', { text: e.clipboardData?.getData('text') ?? '' })
  }
}
connect()
