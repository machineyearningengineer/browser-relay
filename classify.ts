// Sorts what an agent or a page is about to do into SEAM C3's consequence
// classes, for the built-in policy. It decides nothing itself.
//
// Anything it cannot tell with confidence is `unknown`, with a fixed code
// saying why. A page can put any script behind any control, so a class other
// than `unknown` means what the markup says, never what the script does. A
// wrong `unknown` costs a question; a wrong lower class can cost money, so
// when a rule here is in doubt it must answer `unknown`.
//
// Facts about the page, such as a control's name, are read to decide and
// never returned: a result holds only the fixed words below.

export type Class =
  | 'read'
  | 'navigate'
  | 'input'
  | 'submit'
  | 'login'
  | 'pay'
  | 'send'
  | 'delete'
  | 'unknown'

export type Why =
  | 'ambiguous_name' // its name means more than one class
  | 'card_form' // a form with card fields, under a name that does not say pay
  | 'editor_enter' // Enter in an editor: a new line, or send
  | 'file_input'
  | 'form_frame' // a form holding a frame, whose fields cannot be read
  | 'generic_submit' // a submit button whose name does not say what it does
  | 'key' // a key with no field focused: the page's own shortcut, perhaps
  | 'other_control' // a role, or an element with no meaning of its own
  | 'page_socket' // a WebSocket a page opens, which can carry anything
  | 'open_socket' // one that was open before the agent used the tab
  | 'page_write' // a page's request that can change something
  | 'password_form' // a form with a password that is not plainly a sign-in
  | 'point' // a place on the screen, not an element
  | 'risky_link'
  | 'script_button' // a button that submits no form
  | 'script_link' // a link whose click runs script
  | 'unreadable' // the element, or what is focused, could not be read
  | 'unsupported'
  | 'upload'

export interface Classified {
  class: Class
  why?: Why
  // The input goes to a password field (SEAM's `password_field`).
  password?: true
}

/** What FACTS reads about the control a click or key acts on. */
export interface Facts {
  tag: string
  type: string
  role: string
  // The words a person would go by: text, label, title and value.
  name: string
  // The site whose document holds it: a frame's own.
  origin?: string
  editable: boolean
  // For a link: where it goes. `script` is anything but another http(s) page.
  link: 'web' | 'script' | ''
  path: string
  // Attributes that hand the click to script, or save a file.
  scripted: boolean
  form: {
    password: boolean
    card: boolean
    frame: boolean
    search: boolean
    // The name of the button Enter presses.
    button: string
  } | null
}

const unknown = (why: Why): Classified => ({ class: 'unknown', why })

const NAMES: [Class, RegExp][] = [
  [
    'pay',
    /\b(pay|payment|buy|purchase|check ?out|order|subscribe|donate|book|reserve|bid|upgrade)\b/,
  ],
  [
    'delete',
    /\b(delete|remove|erase|clear|discard|cancel|close|deactivate|unsubscribe|revoke|reset|withdraw)\b/,
  ],
  [
    'send',
    /\b(send|post|publish|reply|share|tweet|message|comment|invite|email|transfer|forward)\b/,
  ],
]
const SIGN_IN = /^(log ?in|sign ?in|log ?on)$/
// Whole names only. "Submit", "Next" and "Continue" also end orders.
const SUBMITS =
  /^(search|filter|apply filters?|save|save (changes|draft)|submit application)$/
const RISKY_PATH =
  /(delete|remove|logout|log-out|signout|sign-out|unsubscribe|cancel|confirm|approve|accept|purchase|buy|pay)/

const words = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()

function named(name: string): Class | 'several' | undefined {
  const hits = NAMES.filter(([, re]) => re.test(words(name)))
  return hits.length > 1 ? 'several' : hits[0]?.[0]
}

// A press of a button, or Enter in a field, that submits `form`.
function submits(name: string, form: NonNullable<Facts['form']>): Classified {
  const by = named(name)
  if (by === 'several') return unknown('ambiguous_name')
  if (by) return { class: by }
  if (form.card) return unknown('card_form')
  if (form.frame) return unknown('form_frame')
  if (form.password)
    return SIGN_IN.test(words(name))
      ? { class: 'login' }
      : unknown('password_form')
  if (form.search && !words(name)) return { class: 'submit' }
  return SUBMITS.test(words(name))
    ? { class: 'submit' }
    : unknown('generic_submit')
}

const BUTTONS = new Set(['submit', 'image', 'button', 'reset'])
const TYPED = new Set([
  'text',
  'textarea',
  'email',
  'tel',
  'search',
  'url',
  'password',
  'number',
  'date',
  'month',
  'time',
  'week',
  'datetime-local',
])

const into = (f: Facts): Classified =>
  f.type === 'password'
    ? { class: 'input', password: true }
    : { class: 'input' }

const writes = (f: Facts) =>
  f.editable ||
  ((f.tag === 'input' || f.tag === 'textarea') && TYPED.has(f.type))

/** A click on the control these facts describe. */
function clicked(f: Facts): Classified {
  // A role is the page's own control, whatever element carries it.
  if (f.tag === 'a' || f.tag === 'area') {
    if (f.link !== 'web' || f.scripted || (f.role && f.role !== 'link'))
      return unknown('script_link')
    if (named(f.name) || RISKY_PATH.test(f.path)) return unknown('risky_link')
    return { class: 'navigate' }
  }
  if (f.tag === 'button' || BUTTONS.has(f.type)) {
    if (f.type === 'submit' || f.type === 'image')
      return f.form && !f.scripted && (!f.role || f.role === 'button')
        ? submits(f.name, f.form)
        : byName(f.name)
    return byName(f.name)
  }
  if (f.type === 'file') return unknown('file_input')
  // Only puts the caret in it.
  if (writes(f) && !f.scripted) return into(f)
  if (f.role || f.scripted) return byName(f.name, 'other_control')
  if (f.tag === 'select') return into(f)
  if (
    f.tag === 'input' &&
    ['checkbox', 'radio', 'range', 'color'].includes(f.type)
  )
    return { class: 'input' }
  return unknown('other_control')
}

// Script decides what it does, so only a name that raises its class counts.
function byName(name: string, why: Why = 'script_button'): Classified {
  const by = named(name)
  if (by === 'several') return unknown('ambiguous_name')
  return by ? { class: by } : unknown(why)
}

function pressed(key: string, modifiers: number, f?: Facts): Classified {
  if (!f) return unknown('unreadable')
  if (modifiers & ~8) return unknown('key')
  if (key === 'Enter') {
    if (f.editable || f.tag === 'textarea') return unknown('editor_enter')
    if (BUTTONS.has(f.type) || ['a', 'area', 'button'].includes(f.tag))
      return clicked(f)
    // In a field, or on a checkbox, it presses the form's first button.
    return f.tag === 'input' && f.form
      ? submits(f.form.button, f.form)
      : unknown('key')
  }
  const field = writes(f) || f.tag === 'select'
  if (field && !/^(Escape|F\d+)$/.test(key)) return into(f)
  return unknown('key')
}

/**
 * The class of one driver operation. `facts` describe the control a click
 * lands on, or for `key` and `text` the one that has the focus; leave them out
 * if they could not be read.
 */
export function classify(
  a: { op: string; key?: string; modifiers?: number },
  facts?: Facts,
): Classified {
  switch (a.op) {
    case 'inspect':
    case 'screenshot':
    case 'scroll':
    case 'tab':
      return { class: 'read' }
    case 'goto':
    case 'back':
      return { class: 'navigate' }
    case 'close':
      return { class: 'input' }
    case 'point':
      return unknown('point')
    case 'upload':
      return unknown('upload')
    // Enters a password the host stores: SEAM's login by credentials.
    case 'password':
      return { class: 'login' }
    case 'fill':
    case 'select':
      return facts ? into(facts) : unknown('unreadable')
    case 'text':
      if (!facts) return unknown('unreadable')
      return writes(facts) ? into(facts) : unknown('key')
    case 'key':
      return pressed(a.key ?? '', a.modifiers ?? 0, facts)
    case 'click':
      return facts ? clicked(facts) : unknown('unreadable')
  }
  return unknown('unsupported')
}

/** The class of a request a page makes by itself (fetch.ts). */
export function classifyRequest(r: {
  method: string
  navigation: boolean
}): Classified {
  if (!['GET', 'HEAD', 'OPTIONS'].includes(r.method.toUpperCase()))
    return unknown('page_write')
  return { class: r.navigation ? 'navigate' : 'read' }
}

/**
 * Run on a node in the page: the facts about the control that a click on it,
 * or a key while it has the focus, acts on. Every property a page's own
 * markup can shadow, such as a field named `elements`, is read natively. Run
 * it in an isolated world, where the page's script cannot replace those.
 */
export const FACTS = `function () {
  const get = (type, name) => {
    const read = Object.getOwnPropertyDescriptor(type.prototype, name).get
    return (e) => read.call(e)
  }
  const attr = (e, name) => Element.prototype.getAttribute.call(e, name)
  const has = (e, name) => Element.prototype.hasAttribute.call(e, name)
  const all = (e, css) => [...Element.prototype.querySelectorAll.call(e, css)]
  const parent = get(Node, 'parentElement'), slot = get(Element, 'assignedSlot')
  const text = get(Node, 'textContent'), elements = get(HTMLFormElement, 'elements')
  const up = (e) => slot(e) || parent(e) ||
    (Node.prototype.getRootNode.call(e).host ?? null)
  const CONTROL = 'a[href],area[href],button,input,select,textarea,label,[role],[onclick],[contenteditable]'
  const nearest = (e) => {
    while (e && !Element.prototype.matches.call(e, CONTROL)) e = up(e)
    return e
  }
  let e = nearest(this instanceof Element ? this : parent(this))
  if (e instanceof HTMLLabelElement && !has(e, 'onclick') && !has(e, 'role')) {
    // A label acts through its field; without one, through what holds it.
    e = e.control || nearest(up(e))
  }
  if (!e) e = this instanceof Element ? this : parent(this)
  const tag = e.localName
  const name = (b) => {
    const root = Node.prototype.getRootNode.call(b)
    const by = (attr(b, 'aria-labelledby') || '').split(/\\s+/).filter(Boolean)
      .map((id) => root.getElementById?.(id)).filter(Boolean).map(text)
    const pictures = all(b, 'img[alt],[aria-label],title').map((i) => attr(i, 'alt') || attr(i, 'aria-label') || text(i))
    const own = b instanceof HTMLInputElement ? [b.value, attr(b, 'alt')] : [text(b)]
    return [...by, attr(b, 'aria-label'), ...own, attr(b, 'title'), ...pictures]
      .filter(Boolean).map((s) => s.trim())
      .filter((s, i, list) => s && list.indexOf(s) === i).join(' ').slice(0, 2000)
  }
  const presses = e instanceof HTMLButtonElement ||
    (e instanceof HTMLInputElement && ['submit', 'image', 'button', 'reset'].includes(e.type))
  const field = !presses && (e instanceof HTMLInputElement || e instanceof HTMLTextAreaElement || e instanceof HTMLSelectElement)
  let form = null
  const f = presses || field ? e.form : null
  if (f) {
    const fields = [...elements(f)]
    const card = (i) => /\\bcc-/.test(attr(i, 'autocomplete') || '') ||
      /card.?(num|no\\b)|cvc|cvv|iban/i.test((attr(i, 'name') || '') + ' ' + (attr(i, 'id') || ''))
    const submit = fields.concat(all(f, 'input[type=image]')).find((i) =>
      (i instanceof HTMLButtonElement || i instanceof HTMLInputElement) && ['submit', 'image'].includes(i.type))
    form = {
      password: fields.some((i) => i instanceof HTMLInputElement && i.type === 'password'),
      card: fields.some(card),
      frame: all(f, 'iframe,frame,object,embed').length > 0,
      search: attr(f, 'role') === 'search' || !!Element.prototype.closest.call(f, 'search'),
      button: submit ? name(submit) : '',
    }
  }
  let link = '', path = ''
  if (e instanceof HTMLAnchorElement || e instanceof HTMLAreaElement) {
    const here = e.ownerDocument.location
    const same = e.origin === here.origin && e.pathname === here.pathname && e.search === here.search
    link = /^https?:$/.test(e.protocol) && !(same && e.href.includes('#')) ? 'web' : 'script'
    path = (e.pathname + e.search).toLowerCase().slice(0, 2000)
  }
  const scripted = [...Element.prototype.getAttributeNames.call(e)].some((n) =>
    /^(on(click|mouse|pointer|touch)|download|ping|hx-|data-(method|remote|confirm|turbo-method|action|toggle|bs-))/.test(n))
  return {
    origin: e.ownerDocument.defaultView?.origin,
    tag, type: presses || field ? e.type : '', role: attr(e, 'role') || '',
    // A field's name is not read, and its text never is.
    name: field ? '' : name(e), editable: !!e.isContentEditable, link, path, scripted, form,
  }
}`
