import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { chrome } from './probes.js'
import { serve } from './relay.js'
import { client, form } from './client.js'

test('a form fills in one call and stops at the first failing field', async (t) => {
  const dir = mkdtempSync('/tmp/relay-form-')
  const site = createServer((req, res) =>
    res
      .writeHead(200, { 'Content-Type': 'text/html' })
      .end(
        '<input aria-label="First"><select aria-label="Size"><option>Small</option><option>Large</option></select><input aria-label="Last">',
      ),
  ).listen(0, '127.0.0.1')
  await once(site, 'listening')
  const stop = await serve(dir, { executablePath: chrome })
  const c = await client(join(dir, 'agent.sock'))
  t.after(async () => {
    c.close()
    site.close()
    await stop()
    rmSync(dir, { recursive: true, force: true })
  })
  const { epoch } = await c.call({ op: 'status' })
  const first = await c.call({ op: 'inspect', epoch })
  const url =
    'http://127.0.0.1:' +
    (site.address() as import('node:net').AddressInfo).port
  await c.call({ op: 'goto', epoch, url, ticket: first.last!.next })
  const page = await c.call({ op: 'inspect', epoch })
  const ref = (tree: string, name: string) =>
    tree.match(new RegExp(`(@e\\d+) \\w+ "${name}"`))![1]
  const filled = await form(c.call, epoch, page.last!.next, [
    { selector: ref(page.tree!, 'First'), text: 'Alex' },
    { selector: ref(page.tree!, 'Size'), text: 'Large', op: 'select' },
    { selector: ref(page.tree!, 'Last'), text: 'Chen' },
  ])
  assert.equal(filled.filled, 3)
  const after = await c.call({ op: 'inspect', epoch })
  assert.match(after.tree!, /Alex/)
  assert.match(after.tree!, /Large/)
  assert.match(after.tree!, /Chen/)
  // Field 2 names no option, so the third field must stay as it was.
  await assert.rejects(
    form(c.call, epoch, after.last!.next, [
      { selector: ref(after.tree!, 'First'), text: 'Sam' },
      { selector: ref(after.tree!, 'Size'), text: 'Huge', op: 'select' },
      { selector: ref(after.tree!, 'Last'), text: 'Lee' },
    ]),
    /Field 2 of 3 failed; the 1 before it were filled/,
  )
  const end = await c.call({ op: 'inspect', epoch })
  assert.match(end.tree!, /Sam/)
  assert.match(end.tree!, /Chen/)
  assert.doesNotMatch(end.tree!, /Lee/)
})
