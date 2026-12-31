import test from 'node:test'
import assert from 'node:assert/strict'
import type { Result } from './protocol.js'
import { frameBench } from './testing-frames.js'

test('text and choices go only into the field that was named', { timeout: 60000 }, async (t) => {
  const { a, said, wait, see, open, on, heard } = await frameBench(t)

  await t.test('text never reaches a field that was not named', async () => {
    for (const ms of [0, 4, 8, 12, 16]) {
      await open('/thief?ms=' + ms)
      await see(/textbox "Note"/)
      // Whether or not the fill succeeds, the page's own field stays empty.
      await on('fill', 'textbox "Note"', { text: 'Secret' + ms }).catch(() => {})
      const s = await a.inspect()
      assert.doesNotMatch(s.tree!, /"Mine" "Secret/)
    }
  })

  await t.test('nor one that takes focus on a paste', async () => {
    for (const path of ['/moves', '/moves?editor', '/moves?nested']) {
      await open(path)
      await assert.rejects(
        on('fill', 'textbox "Note"', { text: 'Secret\nlines' }),
        /Outcome uncertain/,
      )
      const { tree } = await a.inspect()
      assert.doesNotMatch(tree!, /Secret/)
      // An editor that leaves the paste alone still gets every line.
      await on('fill', 'textbox "Plain"', { text: 'First\nsecond' })
      await see(/"Plain" "First\s*(\\n)*\s*second"/)
    }
  })

  await t.test('text for an editor of the page never lands in a field it gives focus to', async () => {
    for (const ms of ['', '?0', '?1', '?3', '?6', '?10', '?15', '?25']) {
      await open('/lends' + ms)
      const fill = on('fill', 'textbox "Note"', { text: 'Same' })
      if (ms) await fill.catch((e: Error) => assert.match(e.message, /Outcome uncertain/))
      else await assert.rejects(fill, /Outcome uncertain/)
      await see(/textbox "Filter" "keep"/)
    }
  })

  await t.test('nor when the editor gives focus away as it is typed in', async () => {
    // From its own handler, one of the window that runs first, and the older event.
    for (const [path, texts] of [
      ['/hands-off', ['Same', '', 'Two\nlines']],
      ['/hands-off?early', ['Same', '']],
      ['/hands-off?older', ['Same']],
      ['/hands-off?passive', ['Same']],
    ] as const)
      for (const text of texts) {
        await open(path)
        await assert.rejects(on('fill', 'textbox "Note"', { text }), /Outcome uncertain/)
        await see(/textbox "Filter" "keep"/)
      }
    // Nothing is left behind that stops the next text.
    const next = await on('click', 'textbox "Filter"')
    await a.act(next, 'text', { text: ' typed' })
    await see(/textbox "Filter" "[^"]*typed/)
    // An empty editor has nothing to clear, so nothing is sent to it.
    await open('/empty')
    await on('fill', 'textbox "Head"', { text: '' })
    await see(/Quiet/)
    // One with a text box in it only looks empty.
    await on('fill', 'textbox "Holds"', { text: '' })
    await see(/All gone/)
  })

  await t.test('nor when the page gets around the checks', async () => {
    for (const path of ['/hides', '/clings']) {
      await open(path)
      await on('fill', 'textbox "Note"', { text: 'New' }).catch((e: Error) =>
        assert.match(e.message, /Outcome uncertain/),
      )
      await see(/textbox "Filter" "keep"/)
    }
    // Into a frame, at any moment from the focus to the end of the fill.
    for (let ms = 0.4; ms < 3.4; ms += 0.1) {
      await open('/enters?' + ms)
      await see(/textbox "Filter"/)
      await on('fill', 'textbox "Note"', { text: 'New' }).catch((e: Error) =>
        assert.match(e.message, /Outcome uncertain/),
      )
      assert.match((await a.inspect()).tree!, /textbox "Filter" "keep"/, `after ${ms} ms`)
    }
  })

  await t.test('a block of a larger editor is filled by itself', async () => {
    await open('/block')
    for (const text of ['New', '']) {
      await on('fill', 'textbox "Block"', { text })
      const { tree } = await a.inspect()
      assert.match(tree!, /First[^]*Last/)
      assert.doesNotMatch(tree!, text ? /Old/ : /New/)
    }
  })

  await t.test('an editor with an EditContext is filled and cleared', async () => {
    await open('/context')
    await on('fill', 'textbox "Note"', { text: 'New' })
    await see(/textbox "Note" "New"/)
    await on('fill', 'textbox "Note"', { text: '' })
    assert.doesNotMatch((await a.inspect()).tree!, /New/)
  })

  await t.test('an editor that loses the text is not reported as filled', async () => {
    await open('/drops')
    for (const [name, text] of [
      ['Lines', 'A\nB'],
      ['Tidy', 'A    B'],
      ['Redrawn', 'New'],
      ['Hides0', 'New'],
      ['Hides1', 'New'],
      ['Hides2', 'New'],
      ['Folds', 'New'],
    ])
      await assert.rejects(on('fill', `textbox "${name}"`, { text }), /Outcome uncertain/)
    await on('fill', 'textbox "Spaces"', { text: '  A    B  ' })
    await see(/textbox "Redrawn" "Kept"/)
    await on('fill', 'textbox "Spaces"', { text: 'Last' })
    await see(/textbox "Spaces" "Last"/)
    await on('fill', 'textbox "Spaces"', { text: '' })
    await on('fill', 'textbox "Small"', { text: '' })
    assert.doesNotMatch((await a.inspect()).tree!, /Last|Bob/)
  })

  await t.test('nor one that loses a blank line or a space', async () => {
    await open('/loses')
    const texts: Record<string, string> = {
      Blank: 'A\n\nB',
      Blanks: 'A\n\n\nB',
      First: '\nA\nB',
      Ends: 'A  \nB',
      Shifts: 'A\n  B',
      Hard: 'A\u00a0B\nC',
      Zero: 'A\u200bB\nC',
    }
    for (const [name, text] of Object.entries(texts)) {
      await assert.rejects(on('fill', `textbox "${name}"`, { text }), /Outcome uncertain/, name)
      await on('fill', 'textbox "Whole"', { text })
    }
    // Paragraphs show a blank line between them, and hold no other.
    await on('fill', 'textbox "Paragraphs"', { text: 'A\n\nB\nC\n' })
    await assert.rejects(on('fill', 'textbox "Paragraphs"', { text: 'A\n\n\nB' }), /Outcome uncertain/)
    // Laid out side by side, the parts of one line are still one line.
    await on('fill', 'textbox "Row"', { text: 'Ask @Bob today' })
  })

  await t.test('nor one that goes a moment later, or out of sight', async () => {
    for (const name of ['Leaves', 'Later', 'Slotted', 'Framed']) {
      await open('/vanishes')
      await assert.rejects(on('fill', `textbox "${name}"`, { text: 'New' }), /Outcome uncertain/, name)
    }
    for (const name of ['Fades', 'Shrinks']) {
      await open('/vanishes')
      await assert.rejects(on('fill', `textbox "${name}"`, { text: '' }), /Outcome uncertain/, name)
    }
  })

  await t.test('clearing leaves no icon, bullet or picture unmentioned', async () => {
    await open('/icons')
    for (const name of ['Icon', 'Bullet', 'Marked'])
      await on('fill', `textbox "${name}"`, { text: '' })
    for (const name of ['Shadow', 'Keeps'])
      await assert.rejects(on('fill', `textbox "${name}"`, { text: '' }), /Outcome uncertain/, name)
    // An empty heading is nothing to clear, whatever its markup.
    await see(/Left:h1 mark\+#shade span\./)
  })

  await t.test('nor a neighbour or a field inside the editor', async () => {
    for (const path of ['/inside', '/inside?n'])
      for (const text of ['Secret', 'Secret\nlines']) {
        await open(path)
        await on('fill', 'textbox "Note"', { text }).catch(() => {})
        const { tree } = await a.inspect()
        assert.doesNotMatch(tree!, /"(Inner|Other)" "Secret/, tree)
      }
  })

  await t.test('a field in a component is filled, an editor there or a line in one is not', async () => {
    await open('/parts')
    await on('fill', 'textbox "Card"', { text: 'Typed' })
    await see(/textbox "Card" "Typed"/)
    await assert.rejects(
      on('fill', 'textbox "Rich"', { text: 'Secret' }),
      /Refused before acting: Editors inside/,
    )
    await assert.rejects(
      on('fill', 'heading "Title"', { text: 'Secret' }),
      /Refused before acting: Expected a text field/,
    )
    await wait(100)
    assert.deepEqual(said, [])
  })

  await t.test('XHTML keeps the same rules', async () => {
    await open('/strict')
    for (const name of ['Details', 'Booking'])
      await assert.rejects(on('click', `button "${name}"`), /Refused before acting: Covered/)
    await on('fill', 'textbox "Name"', { text: 'Ada' })
    const { tree } = await see(/textbox "Name" "Ada"/)
    assert.doesNotMatch(tree!, /checked=true/)
  })

  await t.test('disabled choices stay as they are', async () => {
    await open('/off')
    for (const name of ['Ship', 'Speed'])
      await assert.rejects(
        on('select', `combobox "${name}"`, { text: 'Express' }),
        /Refused before acting/,
      )
    assert.doesNotMatch((await a.inspect()).tree!, /combobox "[^"]*" "Express"/)
  })

  await t.test('nor ones that change as they are reached', async () => {
    await open('/ships')
    await on('select', 'combobox "Carrier"', { text: 'Express' }).catch((e: Error) =>
      assert.match(e.message, /Outcome uncertain/),
    )
    await wait(200)
    assert.ok(!said.includes('chose 1'), said.join())
    for (const name of ['Drops', 'Sold', 'Full', 'Clears', 'Turns', 'Swaps']) {
      await open('/swaps')
      await on('select', `combobox "${name}"`, { text: 'Express' }).then(
        // Scroll events can come after the choice; then it must have held.
        () => name === 'Swaps' || assert.fail('reported a choice that was dropped'),
        (e: Error) => assert.match(e.message, /Outcome uncertain/),
      )
      assert.doesNotMatch((await a.inspect()).tree!, /RootWebArea "sent"/)
    }
    for (const [op, what, text] of [['fill', 'textbox "Code"', 'x'], ['select', 'combobox "Size"', 'M']]) {
      await open('/hands')
      await on(op, what, { text }).then(
        // The scroll event can come after the write, which then was in time.
        () => {},
        (e: Error) => assert.match(e.message, /Outcome uncertain/),
      )
      assert.doesNotMatch((await a.inspect()).tree!, /RootWebArea "sent"/)
    }
    await open('/locks')
    await assert.rejects(
      on('fill', 'textbox "Date"', { text: 'After' }),
      /Outcome uncertain/,
    )
    await see(/textbox "Date" "Before"/)
  })

  await t.test('a field replaced as it is filled is not reported as filled', async () => {
    await open('/redraws')
    // Its id is a name the driver uses.
    await on('click', 'textbox "Code"')
    await assert.rejects(
      on('fill', 'textbox "Code"', { text: 'After' }),
      /Outcome uncertain/,
    )
    await see(/textbox "Code" "Before"/)
    // Nor one it clears, which is not sent on. One it reformats is.
    await open('/cart')
    await assert.rejects(
      on('fill', 'spinbutton "Count"', { text: '1,200' }),
      /Refused before acting: A number field takes a value like 1200.5/,
    )
    await assert.rejects(
      on('fill', 'textbox "Mail"', { text: ' ' }),
      /Refused before acting: That text would leave the field empty/,
    )
    // One line would join these, and the page may save the result.
    for (const text of ['Flat 2\n12 High Street', 'Flat 2\r12 High Street'])
      await assert.rejects(
        on('fill', 'textbox "Mail"', { text }),
        /Refused before acting: This field holds a single line/,
      )
    // One that becomes a number field as it takes focus keeps what it had.
    await assert.rejects(on('fill', 'textbox "Late"', { text: '1,200' }), /Outcome uncertain/)
    await see(/spinbutton "Late" "5"/)
    await assert.rejects(on('fill', 'textbox "Volume"', { text: '80%' }), /Outcome uncertain/)
    await see(/slider "Volume" "75"/)
    for (const [name, title] of [['Amount', 'cart'], ['Post', 'cart'], ['Step', 'cart'], ['Trip', 'cart'], ['Phone', '2']]) {
      await assert.rejects(
        on('fill', `textbox "${name}"`, { text: ' 12 ' }),
        /Outcome uncertain/,
      )
      await see(new RegExp(`RootWebArea "${title}"`))
    }
    for (const [op, what, text] of [['fill', 'textbox "Code"', 'After'], ['select', 'combobox "Size"', 'M']]) {
      await open('/departs')
      await assert.rejects(on(op, what, { text }), /Outcome uncertain/)
      await see(/RootWebArea "Top"/)
    }
  })

  await t.test('an editable list item is an editor', async () => {
    await open('/list')
    await on('fill', 'textbox "Note"', { text: 'Typed' })
    await see(/textbox "Note" "Typed"/)
  })

  await t.test('editors in frames see beforeinput', async () => {
    await open('/model')
    await on('fill', 'textbox "Note"', { text: 'Typed' })
    await heard('model Typed')
  })

  await t.test('text that arrived is never called refused', async () => {
    await open('/gone')
    // The frame goes once it has the text, before or after the fill is confirmed.
    await on('fill', 'textbox "Note"', { text: 'x' }).catch((e: Error) =>
      assert.doesNotMatch(e.message, /Refused|Nothing reached/),
    )
    await heard('typed')
  })
})

test('a frame that changes or hangs is noticed', { timeout: 60000 }, async (t) => {
  const { a, said, wait, see, open, ref, on, heard } = await frameBench(t)
  // As in on(): a frame can finish loading while it is read.
  const fillName = async (what: string, tries = 3): Promise<[Result, string]> => {
    const s = await see(/button "Go"[^]*textbox "Name"/)
    const selector = ref(s.tree!, 'textbox "Name"')
    return a.act(s, 'fill', { selector, text: 'x' }).then(
      (after) => [after, ref(s.tree!, what)],
      (e: Error) => {
        if (!/: Inspect again\. Nothing/.test(e.message) || !tries) throw e
        return fillName(what, tries - 1)
      },
    )
  }

  await t.test('a frame that navigates after inspection is refused', async () => {
    for (const path of ['/leaves', '/leaves?cross']) {
      await open(path)
      // Filling keeps refs, and here it makes the frame load a lookalike.
      const [after, go] = await fillName('button "Go"')
      for (let i = 0; i < 40 && !said.includes('loaded'); i++) await wait(25)
      said.length = 0
      await assert.rejects(
        a.act(after, 'click', { selector: go }),
        /Inspect again. Nothing reached/,
      )
      await wait(100)
      assert.deepEqual(said, [])
      await on('click', 'button "Go"')
      await heard('Next:go')
    }
  })

  await t.test('a node that changes document is refused', async () => {
    for (const path of ['/hoists', '/lowers'])
      for (const [op, what] of [['click', 'button "Go"'], ['fill', 'textbox "Extra"']]) {
        await open(path)
        const [after, selector] = await fillName(what)
        await assert.rejects(
          a.act(after, op, { selector, ...(op === 'fill' && { text: 'Secret' }) }),
          /Inspect again. Nothing reached/,
        )
        await wait(100)
        assert.deepEqual(said, [])
        assert.doesNotMatch((await a.inspect()).tree!, /Secret/)
        await on('click', 'button "Go"')
        await wait(100)
      }
  })

  // Last, because a hung process never recovers.
  await t.test('a frame that hangs once clicked does not hold up the page', async () => {
    await open('/stalls')
    await see(/button "Go"/)
    const start = Date.now()
    await on('click', 'button "Go"')
    await a.inspect()
    assert.ok(Date.now() - start < 6000, `took ${Date.now() - start} ms`)
  })

  await t.test('hung frames do not hold up the page', async () => {
    await open('/hung')
    await wait(1500)
    let s
    for (let i = 0; i < 4; i++) {
      const start = Date.now()
      s = await a.inspect()
      assert.ok(Date.now() - start < 5000, `took ${Date.now() - start} ms`)
      assert.match(s.tree!, /button "Healthy"/)
    }
    assert.ok(s)
    assert.match(s.tree!, /Note: an iframe did not answer[^\n]*\n$/)
    await a.act(s, 'click', { selector: ref(s.tree!, 'button "Page"') })
    await heard('Top:top')
  })
})
