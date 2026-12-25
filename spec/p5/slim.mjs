// Keeps of Quint's traces what the extension's half needs, for replay.test.ts,
// which runs where Quint does not: node spec/p5/slim.mjs OUT TRACE.itf.json...
// A field that did not change since the step before is left out.
import { readFileSync, writeFileSync } from 'node:fs'
import { basename } from 'node:path'

const [out, ...files] = process.argv.slice(2)
const plain = (v) =>
  v === null || typeof v !== 'object'
    ? v
    : Array.isArray(v)
      ? v.map(plain)
      : '#bigint' in v
        ? Number(v['#bigint'])
        : '#set' in v
          ? v['#set'].map(plain)
          : '#map' in v
            ? Object.fromEntries(v['#map'].map(([k, x]) => [plain(k), plain(x)]))
            : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]))
const pick = (o, names) => Object.fromEntries(names.map((n) => [n, o[n]]))
const msg = (m) => pick(m, ['kind', 'd', 'gen', 'seq', 'epoch', 'hk', 'recipe', 't', 'tok', 'replace', 'lo', 'fromCopy'])

const seen = new Set()
const traces = []
for (const file of files.sort()) {
  let last = {}
  const { states } = JSON.parse(readFileSync(file, 'utf8'))
  // A scenario that ends with a step that must fail leaves an empty state.
  if (!states.at(-1).s) states.pop()
  const steps = states.map((state) => {
    const { s, act } = plain(state)
    const device = (d) => ({ ...d, queue: d.queue.map(msg) })
    const all = {
      1: device(s.dev[1]),
      2: device(s.dev[2]),
      host: pick(s.host, ['syncOn', 'locked', 'hk', 'epoch', 'selected', 'paired', 'grants', 'revoked', 'lastSeq', 'logouts']),
      now: s.now,
    }
    const changed = Object.fromEntries(Object.entries(all).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(last[k])))
    last = all
    return { act: [act.kind, act.d, act.arg, ...(act.m.kind ? [msg(act.m)] : [])], ...changed }
  })
  const text = JSON.stringify(steps)
  // Scenarios share their beginnings, and some differ only in ghosts.
  if (!seen.has(text)) traces.push({ name: basename(file, '.itf.json'), steps })
  seen.add(text)
}
writeFileSync(out, '[\n' + traces.map((t) => JSON.stringify(t)).join(',\n') + '\n]\n')
console.log(`${traces.length} traces`)
