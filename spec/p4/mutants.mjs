// Removes one guard of the P4 model at a time and fails unless the checks
// catch every removal (README, Bounded checks), as latch's P6 does. A catch is
// a scenario's own assertion failing, a SAFETY violation in random runs, or a
// SAFETY counterexample in a bounded window. A mutant that names a window
// must also be caught by that window on its own. A mutant that does not
// typecheck, an evaluator error or any other tool failure fails the script:
// it would prove nothing.
//
//   node spec/p4/mutants.mjs [name ...]   (Quint on PATH: scripts/formal-tools.sh env)
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const model = readFileSync(new URL('./p4.qnt', import.meta.url), 'utf8')

// [name, the review finding or rule it stands for, from, to, window?]. Not
// here: the control check at dispatch alone (takeover always moves the
// epoch, so removing it changes no reachable state), and #46's fix (since the
// operation log, a restart finishes a pending receipt at once, so a person's
// input can no longer meet one; the scenario and saved trace still pin it
// against Rust).
const MUTANTS = [
  ['stale-dispatch', 'dispatch without the epoch check (#74 review, P6)',
    '    p.epoch == st.epoch and st.control == Agent and not(p.peer.in(st.revoked))\n',
    '    st.control == Agent and not(p.peer.in(st.revoked))\n', 'initAdmitted'],
  ['revoked-dispatch', 'dispatch after the grant was revoked (SEAM C5)',
    '    p.epoch == st.epoch and st.control == Agent and not(p.peer.in(st.revoked))\n',
    '    p.epoch == st.epoch and st.control == Agent\n', 'initAdmitted'],
  ['question-outlives-epoch', 'a question a new epoch does not end (SEAM C3)',
    'val st = unask(old)',
    'val st = old', 'initAdmitted'],
  ['dispatch-unapproved', 'an action dispatched while its question is still open (SEAM C3)',
    'else if (fresh(st, p) and st.asked == Waiting) unask(st)',
    ''],
  ['revoked-admitted', 'an action admitted after the grant was revoked (SEAM C5)',
    'else if (role == "agent" and c.in(st.revoked)) send(st, c, Rejected(ENotGranted))',
    ''],
  ['beat-cuts-action', 'a heartbeat closes a revoked agent whose action is in flight (#102 review P1)',
    '| Busy(p) => if (p.peer == c) st else gone(st, c)',
    '| Busy(p) => gone(st, c)'],
  ['cut-lets-agent-in', 'a restart lets the agent back in after a cut (#74 review P1)',
    'control: if (st.marker or cut) Paused else Agent,',
    'control: if (st.marker) Paused else Agent,'],
  ['cut-no-marker', 'a restart keeps no marker after a cut',
    'marker: st.marker or cut,',
    'marker: st.marker,'],
  ['admitted-unknown', 'an admitted action is cut off as unknown, not refused (#74 review P1)',
    'else if (st.diskState == Admitted) Refused else st.diskState',
    'else if (st.diskState == Admitted) Unknown else st.diskState'],
  ['refusal-after-dispatch', 'a refusal after dispatching is reported as a refusal (#74 second review)',
    ' and (not(mutation) or outcomeOf == Refused)',
    ''],
  ['success-undispatched', 'success reported for an action never dispatched (#74 second review)',
    'val failed = outcome != "ok" or (mutation and outcomeOf == Unknown)',
    'val failed = outcome != "ok"'],
]

// The bounds CI checks each window to (README, Bounded checks).
const WINDOWS = { initAdmitted: '2', initCut: '3' }
const TEST_ARGS = ['--seed', '0x5eed']
const ASSERTIONS = new Set(['QNT508', 'QNT511', 'QNT513'])

const only = new Set(process.argv.slice(2))
const dir = mkdtempSync(join(tmpdir(), 'p4-mutants-'))
const survived = []
try {
  for (const [name, what, from, to, window] of MUTANTS) {
    if (only.size && !only.has(name)) continue
    const parts = model.split(from)
    if (parts.length !== 2) throw new Error(`${name}: the text to mutate occurs ${parts.length - 1} times, expected once`)
    const file = join(dir, `${name}.qnt`)
    writeFileSync(file, parts.join(to))
    let caught = check(file)
    if (!caught)
      for (const init of Object.keys(WINDOWS))
        if (verify(file, init)) {
          caught = `the ${init} window`
          break
        }
    console.log(`${caught ? 'caught  ' : 'SURVIVED'} ${name}: ${what}${caught ? ` (${caught})` : ''}`)
    if (!caught) survived.push(name)
    if (window) {
      const alone = verify(file, window)
      console.log(`${alone ? 'caught  ' : 'SURVIVED'} ${name} by the ${window} window alone`)
      if (!alone) survived.push(`${name} (${window})`)
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}
if (survived.length) {
  console.error(`::error::P4 mutants survived: ${survived.join(', ')}`)
  process.exit(1)
}
console.log('Every mutant caught')

// Returns what caught the mutant in the scenarios or random runs, or ''.
function check(file) {
  run(['typecheck', file])
  const test = quint(['test', file, ...TEST_ARGS], 'testing')
  if (test.failed.length) {
    assertions(file, test.failed)
    return `scenario ${test.failed.join(', ')}`
  }
  const sim = quint(['run', file, '--invariant', 'SAFETY', '--max-steps', '30', '--max-samples', '20000', '--n-threads', '4'], 'running')
  if (sim.status === 'violation') return 'SAFETY in random runs'
  if (sim.status !== 'ok') throw new Error(`quint run: unexpected status ${JSON.stringify(sim.status)}`)
  return ''
}

// Quint's --out lists a scenario that hit an evaluator error as failed with
// no errors, so the failed scenarios run again and each must report only
// QNT508 (an expect that does not hold), QNT511 (the scenario returned false)
// or QNT513 (a scripted step is no longer enabled). Any other code, in any
// spelling ("Error [QNT508]", "error: [QNT516]"), throws.
function assertions(file, failed) {
  let text = ''
  try {
    execFileSync('quint', ['test', file, ...TEST_ARGS, '--match', `^(${failed.join('|')})$`], {
      stdio: ['ignore', 'pipe', 'pipe'],
      cwd: dir,
    })
  } catch (e) {
    text = `${e.stdout}${e.stderr}`
  }
  const all = [...text.matchAll(/\[(QNT\d+)\]/g)].map((m) => m[1])
  if (all.some((c) => !ASSERTIONS.has(c))) {
    throw new Error(`quint test: failed with ${all.join(', ')}, not only assertions`)
  }
  for (const name of failed) {
    const at = text.indexOf(`) ${name}:\n`)
    if (at < 0) throw new Error(`quint test: no diagnostic for failed scenario ${name}`)
    const block = text.slice(at).split(/\n\s*\d+\) /)[0]
    const codes = [...block.matchAll(/\[(QNT\d+)\]/g)].map((m) => m[1])
    if (!codes.length) throw new Error(`quint test: scenario ${name} failed with no error code`)
  }
}

// True if Apalache finds a SAFETY counterexample within the window's bound.
function verify(file, init) {
  const r = quint(['verify', file, '--init', init, '--step', 'windowStep', '--invariant', 'SAFETY', '--max-steps', WINDOWS[init]], 'verifying')
  // Apalache reports a deadlock as a violation too; only a counterexample to
  // SAFETY is a catch.
  if (r.status === 'violation') {
    if (r.message === 'found a counterexample') return true
    throw new Error(`quint verify: violation that is not a SAFETY counterexample: ${JSON.stringify(r.message)}`)
  }
  if (r.status !== 'ok') throw new Error(`quint verify: unexpected status ${JSON.stringify(r.status)}`)
  return false
}

// Runs quint with --out and returns its structured result. Exit 0 or 1 with
// a result of the expected stage and no errors is an answer; anything else
// throws.
function quint(args, stage) {
  const out = join(dir, 'out.json')
  rmSync(out, { force: true })
  let status = 0
  try {
    run([...args, '--out', out])
  } catch (e) {
    if (e.status !== 1) throw e
    status = 1
  }
  const result = JSON.parse(readFileSync(out, 'utf8'))
  if (result.stage !== stage || result.errors.length) {
    throw new Error(`quint ${args[0]}: ${result.stage} with errors ${JSON.stringify(result.errors).slice(0, 500)}`)
  }
  if (stage === 'testing' && (status === 1) !== (result.failed.length > 0)) {
    throw new Error(`quint test: exit ${status} but failed ${JSON.stringify(result.failed)}`)
  }
  if (stage !== 'testing' && (status === 1) !== (result.status === 'violation')) {
    throw new Error(`quint ${args[0]}: exit ${status} but status ${JSON.stringify(result.status)}`)
  }
  return result
}

function run(args) {
  execFileSync('quint', args, { stdio: ['ignore', 'ignore', 'pipe'], cwd: dir })
}
