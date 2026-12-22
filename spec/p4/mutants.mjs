// Removes one guard of the P4 model at a time and fails unless the checks
// catch every removal (README, Bounded checks). A catch is a failing
// scenario, a SAFETY violation in random runs, or a SAFETY counterexample
// in a bounded window. A mutant that does not typecheck, or any tool error,
// fails the script: it would prove nothing.
//
//   node spec/p4/mutants.mjs   (with Quint on PATH: scripts/formal-tools.sh env)
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const model = new URL('./p4.qnt', import.meta.url)
const source = readFileSync(model, 'utf8')

// Each names the review finding or rule it stands for. Not here: #46's fix
// (a departed viewer's outcome taken as the agent's). Since the operation
// log, a restart finishes a pending receipt at once, so a person's input can
// no longer meet one and removing the fix changes no reachable state; the
// scenario and saved trace still pin it against Rust.
const MUTANTS = [
  {
    name: 'dispatch without the epoch check (#74 review, P6)',
    from: 'val ok = p.epoch == st.epoch and st.control == Agent',
    to: 'val ok = st.control == Agent',
  },
  {
    name: 'a restart lets the agent back in after a cut (#74 review P1)',
    from: 'control: if (st.marker or cut) Paused else Agent,',
    to: 'control: if (st.marker) Paused else Agent,',
  },
  {
    name: 'a restart keeps no marker after a cut',
    from: 'marker: st.marker or cut,',
    to: 'marker: st.marker,',
  },
  {
    name: 'an admitted action is cut off as unknown, not refused (#74 review P1)',
    from: 'else if (st.diskState == Admitted) Refused else st.diskState',
    to: 'else if (st.diskState == Admitted) Unknown else st.diskState',
  },
  {
    name: 'a refusal after dispatching is reported as a refusal (#74 second review)',
    from: ' and (not(mutation) or outcomeOf == Refused)',
    to: '',
  },
  {
    name: 'success reported for an action never dispatched (#74 second review)',
    from: 'val failed = outcome != "ok" or (mutation and outcomeOf == Unknown)',
    to: 'val failed = outcome != "ok"',
  },
]

const dir = mkdtempSync(join(tmpdir(), 'p4-mutants-'))
const quint = (args) => {
  try {
    return { code: 0, out: execFileSync('quint', args, { encoding: 'utf8', stdio: 'pipe', cwd: dir }) }
  } catch (e) {
    return { code: e.status ?? 1, out: String(e.stdout ?? '') + String(e.stderr ?? '') }
  }
}
let survived = 0
try {
  for (const m of MUTANTS) {
    if (source.split(m.from).length !== 2) throw Error(`${m.name}: the guard is not in p4.qnt once`)
    const file = join(dir, 'p4.qnt')
    writeFileSync(file, source.replace(m.from, m.to))
    const typed = quint(['typecheck', file])
    if (typed.code !== 0) throw Error(`${m.name}: does not typecheck\n${typed.out}`)
    let caught = ''
    // Scenarios: an expectation that no longer holds (QNT508, QNT511, QNT513).
    const tests = quint(['test', file])
    if (tests.code !== 0) {
      const codes = [...tests.out.matchAll(/Error \[(QNT\d+)\]/g)].map((c) => c[1])
      if (!codes.length || !codes.every((c) => ['QNT508', 'QNT511', 'QNT513'].includes(c)))
        throw Error(`${m.name}: quint test failed for another reason\n${tests.out}`)
      caught = 'a scenario'
    }
    if (!caught) {
      const sim = quint(['run', file, '--invariant', 'SAFETY', '--max-samples', '20000', '--max-steps', '30'])
      if (/\[violation\]/.test(sim.out)) caught = 'random runs'
      else if (sim.code !== 0) throw Error(`${m.name}: quint run failed\n${sim.out}`)
    }
    // The bounds CI checks each window to (README, Bounded checks).
    for (const [init, steps] of caught ? [] : [['initAdmitted', '2'], ['initCut', '3']]) {
      const v = quint(['verify', file, '--init', init, '--step', 'windowStep', '--invariant', 'SAFETY', '--max-steps', steps])
      if (/\[violation\]/.test(v.out) && !/deadlock/i.test(v.out)) {
        caught = `the ${init} window`
        break
      }
      if (v.code !== 0) throw Error(`${m.name}: quint verify failed\n${v.out}`)
    }
    console.log(`${caught ? 'caught' : 'SURVIVED'}: ${m.name}${caught ? ` (by ${caught})` : ''}`)
    if (!caught) survived++
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}
if (survived) {
  console.error(`${survived} of ${MUTANTS.length} mutants survived`)
  process.exit(1)
}
console.log(`All ${MUTANTS.length} mutants caught`)
