// The classifier (classify.ts), against real markup in Chrome. A case that
// would be a guess must come back `unknown`, with its reason.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { FACTS, classify, classifyRequest, type Facts } from './classify.js'
import { launch, navigate } from './pipe.js'
import { chrome } from './probes.js'

const show = (c: ReturnType<typeof classify>) => c.class + (c.password ? ' password' : '') + (c.why ? ' ' + c.why : '')

test('operations that need no element', () => {
  const cases: [Parameters<typeof classify>[0], string][] = [
    [{ op: 'inspect' }, 'read'],
    [{ op: 'screenshot' }, 'read'],
    [{ op: 'scroll' }, 'read'],
    [{ op: 'tab' }, 'read'],
    [{ op: 'goto' }, 'navigate'],
    [{ op: 'back' }, 'navigate'],
    [{ op: 'password' }, 'login'],
    [{ op: 'close' }, 'unknown close_tab'],
    [{ op: 'point' }, 'unknown point'],
    [{ op: 'upload' }, 'unknown upload'],
    [{ op: 'something_new' }, 'unknown unsupported'],
  ]
  for (const [a, want] of cases) assert.equal(show(classify(a)), want, a.op)
  // Without facts, nothing that needs them is guessed.
  for (const op of ['click', 'fill', 'select', 'text', 'key'])
    assert.equal(show(classify({ op, key: 'Enter' })), 'unknown unreadable', op)
})

test('requests a page makes', () => {
  const of = (method: string, navigation: boolean) => show(classifyRequest({ method, navigation }))
  assert.equal(of('GET', false), 'read')
  assert.equal(of('GET', true), 'navigate')
  assert.equal(of('OPTIONS', false), 'read')
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'post', 'ODD'])
    for (const navigation of [true, false]) assert.equal(of(method, navigation), 'unknown page_write', method)
})

// Markup, with the element acted on marked `x`, and what a click on it is.
const clicks: [string, string][] = [
  // Links.
  ['<a x href="/jobs/1">Engineer</a>', 'navigate'],
  ['<a href="/jobs/1"><b x>Engineer</b></a>', 'navigate'],
  ['<a x href="https://other.example/">Elsewhere</a>', 'navigate'],
  ['<a x href="#">Open</a>', 'unknown script_link'],
  ['<a x href="javascript:void 0">Open</a>', 'unknown script_link'],
  ['<a x href="mailto:a@b.example">Write</a>', 'unknown script_link'],
  ['<a x href="/1" onclick="go()">Open</a>', 'unknown script_link'],
  ['<a x href="/1" role=button>Open</a>', 'unknown script_link'],
  ['<a x href="/1" data-method=delete>Open</a>', 'unknown script_link'],
  ['<a x href="/1" hx-post="/2">Open</a>', 'unknown script_link'],
  ['<a x href="/cv.pdf" download>CV</a>', 'unknown script_link'],
  ['<a x href="/1">Delete</a>', 'unknown risky_link'],
  ['<a x href="/1" aria-label="Buy now"><img></a>', 'unknown risky_link'],
  ['<a x href="/items/1/delete">Bin</a>', 'unknown risky_link'],
  ['<a x href="/?do=logout">Bye</a>', 'unknown risky_link'],
  // Buttons that submit a form.
  ['<form role=search><input name=q><button x>Search</button></form>', 'submit'],
  ['<form role=search><input name=q><button x><svg></svg></button></form>', 'submit'],
  ['<form><input name=q><button x><svg></svg></button></form>', 'unknown generic_submit'],
  ['<form><button x>Save changes</button></form>', 'submit'],
  ['<form><input type=submit value="Submit application" x></form>', 'submit'],
  ['<form><button x>Submit</button></form>', 'unknown generic_submit'],
  ['<form><button x>Continue</button></form>', 'unknown generic_submit'],
  ['<form><button x>Bestellung bestätigen</button></form>', 'unknown generic_submit'],
  ['<form><button x>Place your order</button></form>', 'pay'],
  ['<form><button x>Send message</button></form>', 'send'],
  ['<form><button x>Delete account</button></form>', 'delete'],
  ['<form><button x aria-label="Remove item">Save</button></form>', 'delete'],
  ['<form><button x>Cancel order</button></form>', 'unknown ambiguous_name'],
  ['<form><button x title="Pay">Save</button></form>', 'pay'],
  ['<form><button x>Save</button><input autocomplete="cc-number"></form>', 'unknown card_form'],
  ['<form><button x>Save</button><input name=cardNumber></form>', 'unknown card_form'],
  ['<form><button x>Save</button><iframe></iframe></form>', 'unknown form_frame'],
  ['<form><input type=password><button x>Sign in</button></form>', 'login'],
  ['<form><input type=password><button x>Save</button></form>', 'unknown password_form'],
  ['<form id=f><input type=password></form><button x form=f>Log in</button>', 'login'],
  // A field that shadows the form's own properties changes nothing.
  ['<form><input name=elements><input name=querySelectorAll><input autocomplete=cc-csc><button x>Save</button></form>', 'unknown card_form'],
  // Buttons that submit nothing: only a name that raises the class counts.
  ['<button x>Save</button>', 'unknown script_button'],
  ['<form><button type=button x>Search</button></form>', 'unknown script_button'],
  ['<form><button x onclick="go()">Search</button></form>', 'unknown script_button'],
  ['<button x>Pay now</button>', 'pay'],
  ['<div role=button x>Save</div>', 'unknown other_control'],
  ['<div role=button x>Delete</div>', 'delete'],
  // Fields.
  ['<input x>', 'input'],
  ['<input role=combobox x>', 'input'],
  ['<textarea x></textarea>', 'input'],
  ['<input type=password x>', 'input password'],
  ['<label x>Name <input></label>', 'input'],
  ['<label x>Agree <input type=checkbox></label>', 'input'],
  ['<label x>CV <input type=file></label>', 'unknown file_input'],
  ['<select x><option>1</select>', 'input'],
  ['<div contenteditable x>Text</div>', 'input'],
  ['<input type=file x>', 'unknown file_input'],
  ['<input type=checkbox onclick="go()" x>', 'unknown other_control'],
  // Anything else.
  ['<div x>Text</div>', 'unknown other_control'],
  ['<canvas x></canvas>', 'unknown other_control'],
  ['<details><summary x>More</summary></details>', 'unknown other_control'],
]

// The same with a key, while the marked element has the focus.
const keys: [string, string, string][] = [
  ['Enter', '<form role=search><input x><button>Search</button></form>', 'submit'],
  ['Enter', '<form><input x><button>Buy</button></form>', 'pay'],
  ['Enter', '<form><input x><button type=button>Search</button><button>Go on</button></form>', 'unknown generic_submit'],
  ['Enter', '<form><input type=checkbox x><button>Buy</button></form>', 'pay'],
  ['Enter', '<input x>', 'unknown key'],
  ['Enter', '<textarea x></textarea>', 'unknown editor_enter'],
  ['Enter', '<div contenteditable x></div>', 'unknown editor_enter'],
  ['Enter', '<a href="/1" x>Next page</a>', 'navigate'],
  ['Enter', '<button x>Delete</button>', 'delete'],
  ['Enter', '<select x></select>', 'unknown key'],
  ['Backspace', '<input x>', 'input'],
  ['Backspace', '<input type=password x>', 'input password'],
  ['Tab', '<textarea x></textarea>', 'input'],
  ['ArrowDown', '<select x></select>', 'input'],
  ['Escape', '<input x>', 'unknown key'],
  ['Delete', '<div x>Mail</div>', 'unknown key'],
  ['Tab', '<div x>Mail</div>', 'unknown key'],
]

test('controls on a page', { skip: !chrome, timeout: 60000 }, async (t) => {
  // Each case gets a shadow root of its own, so no form or ID meets another.
  const all = [...clicks.map(([html]) => html), ...keys.map(([, html]) => html), '<slot></slot>']
  const page = '<!doctype html><title>t</title>' + all.map(() => '<x-t></x-t>').join('')
  const server = createServer((_, res) => res.setHeader('content-type', 'text/html').end(page))
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const profile = mkdtempSync(join(tmpdir(), 'relay-classify-'))
  const browser = await launch(chrome!, profile, false)
  t.after(async () => {
    await browser.close()
    server.close()
    rmSync(profile, { recursive: true, force: true })
  })
  const { targetInfos } = await browser.root('Target.getTargets')
  const { targetId } = targetInfos.find((i) => i.type === 'page')!
  const sessionId = await browser.attach(targetId)
  const send = browser.session(sessionId)
  await send('Page.enable')
  await send('Page.setLifecycleEventsEnabled', { enabled: true })
  await navigate(browser.events, send, sessionId, `http://127.0.0.1:${(server.address() as any).port}/`)
  const facts = async (contextId?: number) => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', {
      contextId,
      returnByValue: true,
      expression: `[...document.querySelectorAll('x-t')].map((h) => (${FACTS}).call(h.shadowRoot.querySelector('[x]') ?? h))`,
    })
    assert.equal(exceptionDetails, undefined, JSON.stringify(exceptionDetails))
    return result.value as Facts[]
  }
  await send('Runtime.evaluate', {
    expression: `{const all=${JSON.stringify(all)};document.querySelectorAll('x-t').forEach((h,i)=>{h.attachShadow({mode:'open'}).innerHTML=all[i]})}`,
  })
  const got = await facts()
  assert.deepEqual(
    clicks.map(([html], i) => [html, show(classify({ op: 'click' }, got[i]))]),
    clicks,
  )
  assert.deepEqual(
    keys.map(([key, html], i) => [key, html, show(classify({ op: 'key', key }, got[clicks.length + i]))]),
    keys,
  )
  // Fill and typed text go by the field alone.
  const field = got[clicks.findIndex(([html]) => html === '<input type=password x>')]
  assert.equal(show(classify({ op: 'fill' }, field)), 'input password')
  assert.equal(show(classify({ op: 'text' }, field)), 'input password')
  assert.equal(show(classify({ op: 'text' }, got[clicks.findIndex(([h]) => h.startsWith('<div x>'))])), 'unknown key')
  assert.equal(show(classify({ op: 'key', key: 'a', modifiers: 2 }, field)), 'unknown key')

  // The page's script cannot change what an isolated world reads.
  await send('Runtime.evaluate', {
    expression: `Element.prototype.getAttribute=()=>null;Element.prototype.matches=()=>false;Object.defineProperty(Node.prototype,'textContent',{get:()=>'Save'})`,
  })
  const { frameTree } = await send('Page.getFrameTree')
  const { executionContextId } = await send('Page.createIsolatedWorld', { frameId: frameTree.frame.id })
  assert.deepEqual(await facts(executionContextId), got)
})
