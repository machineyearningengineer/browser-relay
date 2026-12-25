// Runs the shared suite against latch, and fails unless it skips exactly the
// cases latch.skips.json lists, for the reasons there. So latch cannot stop
// covering a case unseen, and one it comes to cover must leave the list. The
// list is for the pinned latch: with --may-cover-more, for any other, a listed
// case may run, but an unlisted one still may not be skipped.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { run } from 'node:test'
import { spec } from 'node:test/reporters'

const listed: Record<string, string[]> = JSON.parse(readFileSync(join(import.meta.dirname, 'latch.skips.json'), 'utf8'))
const expected = Object.entries(listed).flatMap(([why, cases]) => cases.map((name) => `${name}: ${why}`))
const skipped: string[] = []
let passed = 0
let failed = 0
const events = run({ files: [join(import.meta.dirname, 'latch.test.ts')] })
events.on('test:fail', () => failed++)
events.on('test:pass', ({ name, skip, details }) => {
  if (skip !== undefined) skipped.push(`${name}: ${skip}`)
  else if (details.type !== 'suite') passed++
})
events.on('end', () => {
  const wrong = skipped.filter((s) => !expected.includes(s)).map((s) => `skipped, but not in latch.skips.json: ${s}`)
  if (!process.argv.includes('--may-cover-more'))
    wrong.push(...expected.filter((s) => !skipped.includes(s)).map((s) => `in latch.skips.json, but not skipped: ${s}`))
  for (const line of wrong) console.error(line)
  console.log(`latch: ${passed} passed, ${failed} failed, ${skipped.length} skipped`)
  if (failed || !passed || wrong.length) process.exitCode = 1
})
events.compose(new spec()).pipe(process.stdout)
