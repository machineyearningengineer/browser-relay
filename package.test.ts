import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))

test('the package lists every module its modules import', () => {
  const listed = new Set(
    readFileSync(join(root, 'scripts/package/files'), 'utf8')
      .split('\n')
      .filter((l) => l && !l.startsWith('#')),
  )
  const missing: string[] = []
  for (const file of listed) {
    if (!file.startsWith('dist/') || !file.endsWith('.js')) continue
    const text = readFileSync(join(root, file), 'utf8')
    for (const [, spec] of text.matchAll(
      /(?:from|import\()\s*['"](\.{1,2}\/[^'"]+\.js)['"]/g,
    )) {
      const target = normalize(join(dirname(file), spec))
      if (!listed.has(target)) missing.push(file + ' imports ' + target)
    }
  }
  assert.deepEqual(missing, [])
})
