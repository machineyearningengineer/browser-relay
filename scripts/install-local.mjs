// Build this checkout into versions/<version>-<sha>, point current, previous and the bin link at it,
// then keep only current and previous. Nothing running is stopped; stale processes are only listed.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const link = (path, target) => {
  rmSync(`${path}.tmp`, { force: true })
  symlinkSync(target, `${path}.tmp`)
  renameSync(`${path}.tmp`, path) // rename replaces the link itself in one step
}

const target = path => {
  try { return readlinkSync(path) } catch { return undefined }
}

// Packages the checkout with the old `npm run package -- DEST` step, then swaps links.
// `build(dest)` must create a new directory dest; tests pass a stub.
export function publish({ home, bin, name, build, listProcesses = psLines }) {
  const versions = join(home, 'versions')
  const dest = join(versions, name)
  const stage = `${home}.staging-${name}`
  rmSync(stage, { recursive: true, force: true })
  mkdirSync(dirname(home), { recursive: true })
  try { build(stage) } catch (error) { rmSync(stage, { recursive: true, force: true }); throw error }

  // Migrate a plain package directory (dist/cli.js, no versions/) into versions/legacy.
  let migrated
  if (!existsSync(versions) && existsSync(join(home, 'dist', 'cli.js'))) {
    renameSync(home, `${home}.legacy`)
    mkdirSync(home, { recursive: true })
    mkdirSync(versions)
    renameSync(`${home}.legacy`, join(versions, 'legacy'))
    migrated = join(versions, 'legacy')
  }
  mkdirSync(versions, { recursive: true })

  rmSync(dest, { recursive: true, force: true })
  renameSync(stage, dest)

  const current = join(home, 'current')
  const previous = join(home, 'previous')
  const old = target(current) ?? migrated
  const keep = old && old !== dest ? old : target(previous)
  if (keep) link(previous, keep)
  else rmSync(previous, { force: true })
  link(current, dest)
  mkdirSync(bin, { recursive: true })
  link(join(bin, 'browser-relay'), join(dest, 'dist', 'cli.js'))

  const kept = new Set([name, keep && keep.split('/').pop()])
  for (const entry of readdirSync(versions)) if (!kept.has(entry)) rmSync(join(versions, entry), { recursive: true, force: true })

  // Read-only: processes whose command line names this install's tree but not the new version.
  const stale = listProcesses().filter(line => line.includes(home + '/') && !line.includes(join(versions, name)) && !line.includes(join(home, 'current')))
  return { dest, stale }
}

function psLines() {
  return execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' }).split('\n').map(line => line.trim()).filter(Boolean)
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', ...options })
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed with ${result.status ?? result.signal}`)
}

function main() {
  const home = resolve(process.env.BROWSER_RELAY_HOME ?? join(homedir(), '.local', 'share', 'browser-relay'))
  const bin = resolve(process.env.BIN_DIR ?? join(homedir(), '.local', 'bin'))
  const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version
  const sha = execFileSync('git', ['-C', root, 'rev-parse', '--short=7', 'HEAD'], { encoding: 'utf8' }).trim()
  const name = `${version}-${sha}`
  const dirty = execFileSync('git', ['-C', root, 'status', '--porcelain'], { encoding: 'utf8' }).trim()
  if (dirty) console.warn('warning: uncommitted changes are built but the version name is the commit only')

  run('npm', ['ci', '--no-audit', '--no-fund'])
  run('npm', ['run', 'build'])
  run('cargo', ['build', '--locked', '--release'])
  const { dest, stale } = publish({
    home,
    bin,
    name,
    build: stage => run('npm', ['run', 'package', '--', stage]),
  })
  console.log(`installed ${name} at ${dest}`)
  console.log(`bin: ${join(bin, 'browser-relay')}`)
  if (stale.length) {
    console.log('still running from a replaced version (not stopped; restart them to use the new one):')
    for (const line of stale) console.log(`  ${line}`)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
