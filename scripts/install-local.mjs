// Build this checkout into versions/<version>-<sha>, point current, previous and the bin link at it,
// then keep only current and previous. Nothing running is stopped; supervised services switch once idle.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

// Each link is made beside its path first, so a failure to create one changes nothing.
const prepare = (path, target) => {
  rmSync(`${path}.tmp`, { force: true })
  symlinkSync(target, `${path}.tmp`)
  return () => renameSync(`${path}.tmp`, path) // rename replaces the link itself in one step
}
const link = (path, target) => prepare(path, target)()

const target = path => {
  try { return readlinkSync(path) } catch { return undefined }
}
const lstat = path => {
  try { return lstatSync(path) } catch (error) { if (error.code === 'ENOENT') return undefined; throw error }
}

// A version to reuse must be a real directory this installer filled.
export function checkVersion(dest) {
  if (!lstat(dest)?.isDirectory() || !lstat(join(dest, 'dist', 'cli.js'))?.isFile())
    throw new Error(`${dest} is incomplete or not a directory. Remove it, then install again`)
}

// Packages the checkout with the old `npm run package -- DEST` step, then swaps links.
// `build(dest)` must create a new directory dest; tests pass a stub. A version already
// installed is reused, not rebuilt, so files under running processes are never replaced.
// One install at a time: `before()` runs under the lock, before anything changes.
export function publish({ home, bin, name, build, listProcesses = psLines, check = checkVersion, before = () => {} }) {
  mkdirSync(dirname(home), { recursive: true })
  const lock = `${home}.lock`
  try {
    mkdirSync(lock)
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error(`Another install is running. If none is, remove ${lock}`)
    throw error
  }
  try {
    before()
    return publishLocked({ home, bin, name, build, listProcesses, check })
  } finally {
    rmSync(lock, { recursive: true, force: true })
  }
}

function publishLocked({ home, bin, name, build, listProcesses, check }) {
  const versions = join(home, 'versions')
  // Pruning deletes inside versions/, so it must be this install's own directory.
  for (const path of [home, versions])
    if (lstat(path)?.isSymbolicLink()) throw new Error(`${path} is a link. Point BROWSER_RELAY_HOME at a real directory`)
  const dest = join(versions, name)
  const stage = `${home}.staging-${name}`
  const fresh = !lstat(dest)
  if (fresh) {
    rmSync(stage, { recursive: true, force: true })
    try { build(stage) } catch (error) { rmSync(stage, { recursive: true, force: true }); throw error }
  } else check(dest)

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

  if (fresh) renameSync(stage, dest)

  const current = join(home, 'current')
  const previous = join(home, 'previous')
  const binLink = join(bin, 'browser-relay')
  const old = target(current) ?? migrated
  const keep = old && old !== dest ? old : target(previous)
  mkdirSync(bin, { recursive: true })
  // A package has a launcher that finds its bundled Node; older ones need Node on PATH.
  const launcher = join(dest, 'bin', 'browser-relay')
  const steps = [
    keep ? prepare(previous, keep) : () => rmSync(previous, { force: true }),
    prepare(current, dest),
    prepare(binLink, existsSync(launcher) ? launcher : join(dest, 'dist', 'cli.js')),
  ]
  try {
    for (const step of steps) step()
  } catch (error) {
    // Put current back, so it never disagrees with the bin link.
    if (old) link(current, old)
    for (const path of [previous, current, binLink]) rmSync(`${path}.tmp`, { force: true })
    throw error
  }

  // Only real directories: a link inside versions/ is removed, never followed.
  const kept = new Set([name, keep && keep.split('/').pop()])
  for (const entry of readdirSync(versions)) if (!kept.has(entry)) rmSync(join(versions, entry), { recursive: true, force: true })

  // Read-only and best effort: anything started before this install from its tree or bin
  // link runs older code.
  let stale = []
  if (fresh) {
    try {
      stale = listProcesses().filter(line => (line.includes(home + '/') || line.includes(binLink)) && !line.includes(dest))
    } catch {}
  }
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
  // scripts/install.sh: --from an unpacked release beside home, --name its version.
  const [flag, from, flag2, release] = process.argv.slice(2)
  if (flag === '--from') {
    if (flag2 !== '--name' || !SEMVER.test(release ?? '')) throw new Error('Use --from DIR --name MAJOR.MINOR.PATCH')
    const { dest, stale } = publish({
      home,
      bin,
      name: release,
      build: stage => renameSync(resolve(from), stage),
      check: dest => {
        checkVersion(dest)
        for (const file of ['bin/node', 'bin/browser-relay', 'bin/browser-relay-core'])
          if (!lstat(join(dest, file))?.isFile()) throw new Error(`${dest} is missing ${file}. Remove it, then install again`)
        if (installedVersion(dest) !== release) throw new Error(`${dest} does not hold ${release}. Remove it, then install again`)
      },
      before: () => {
        refuseForeign(home, bin)
        refuseDowngrade(home, release)
      },
    })
    report(release, dest, bin, stale)
    return
  }
  const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version
  const sha = execFileSync('git', ['-C', root, 'rev-parse', '--short=7', 'HEAD'], { encoding: 'utf8' }).trim()
  const dirty = execFileSync('git', ['-C', root, 'status', '--porcelain'], { encoding: 'utf8' }).trim()
  const name = dirty ? `${version}-${sha}-dirty-${Date.now()}` : `${version}-${sha}`

  const { dest, stale } = publish({
    home,
    bin,
    name,
    build: stage => {
      run('npm', ['ci', '--no-audit', '--no-fund'])
      run('npm', ['run', 'build'])
      run('cargo', ['build', '--locked', '--release'])
      run('npm', ['run', 'package', '--', stage])
    },
  })
  report(name, dest, bin, stale)
}

const SEMVER = /^\d+\.\d+\.\d+$/

function installedVersion(dir) {
  const version = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:[-+].*)?$/.test(version)) throw new Error(`Unrecognized version in ${dir}/package.json`)
  return version
}

// The bin link must be one this installer made, or absent.
export function refuseForeign(home, bin) {
  const path = join(bin, 'browser-relay')
  const stat = lstat(path)
  if (!stat) return
  if (!stat.isSymbolicLink()) throw new Error(`${path} is not a link this installer made. Move it away first`)
  if (!resolve(bin, readlinkSync(path)).startsWith(home + '/'))
    throw new Error(`${path} belongs to another install. Update it with the tool that installed it (for Homebrew: brew upgrade browser-relay)`)
}

// Fails closed: an install whose version cannot be read is not overwritten.
export function refuseDowngrade(home, release) {
  const dir = lstat(join(home, 'current')) ? join(home, 'current') : existsSync(join(home, 'dist', 'cli.js')) ? home : undefined
  if (!dir) return
  let installed
  try {
    installed = installedVersion(dir)
  } catch (error) {
    throw new Error(`Cannot read the installed version in ${dir} (${error.message}). Remove ${home} to install afresh`)
  }
  const [a, b] = [installed, release].map(v => v.split(/[-+]/)[0].split('.').map(Number))
  const order = a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
  if (order > 0) throw new Error(`Refusing to downgrade Browser Relay from ${installed} to ${release}. The previous version stays in ${join(home, 'previous')}`)
}

function report(name, dest, bin, stale) {
  console.log(`installed ${name} at ${dest}`)
  console.log(`bin: ${join(bin, 'browser-relay')}`)
  if (stale.length) {
    console.log('started before this update (not stopped; a supervised serve switches once idle, restart the rest):')
    for (const line of stale) console.log(`  ${line}`)
  }
}

// Compare real paths: Node resolves links such as macOS /tmp in import.meta.url.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main()
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
