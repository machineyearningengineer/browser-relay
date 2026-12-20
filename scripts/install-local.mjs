// Build this checkout into versions/<version>-<sha>, point current, previous and the bin link at it,
// then keep only current and previous. Nothing running is stopped; supervised services switch once idle.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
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

// A directory this installer made: a real directory holding Browser Relay's package.json.
export function isRelay(dir) {
  if (!lstat(dir)?.isDirectory()) return false
  try { return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).name === 'browser-relay' } catch { return false }
}

// A version to reuse must be a Browser Relay package this installer filled.
export function checkVersion(dest) {
  if (!isRelay(dest) || !lstat(join(dest, 'dist', 'cli.js'))?.isFile())
    throw new Error(`${dest} is incomplete or not a Browser Relay package. Remove it, then install again`)
}

// Installs only into an empty directory, a flat package (migrated to versions/legacy) or a
// versions/ layout that already holds a Browser Relay package. Anything else is someone else's.
function layout(home) {
  const st = lstat(home)
  if (!st) return 'empty'
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`${home} is not a real directory. Point BROWSER_RELAY_HOME at a real directory`)
  const versions = join(home, 'versions')
  const vst = lstat(versions)
  if (vst?.isSymbolicLink()) throw new Error(`${versions} is a link. Point BROWSER_RELAY_HOME at a real directory`)
  for (const name of ['current', 'previous']) {
    const path = join(home, name)
    if (lstat(path) && !lstat(path).isSymbolicLink()) throw new Error(`${path} is not a link this installer made. Move it away first`)
  }
  if (!readdirSync(home).length) return 'empty'
  if (vst?.isDirectory()) {
    const names = readdirSync(versions)
    if (!names.length || names.some(name => isRelay(join(versions, name)))) return 'versions'
  } else if (!vst && isRelay(home)) return 'legacy'
  throw new Error(`${home} holds files that are not a Browser Relay install. Set BROWSER_RELAY_HOME to a new or empty directory`)
}

function lock(path) {
  try {
    mkdirSync(path)
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    let pid
    try { pid = Number(readFileSync(join(path, 'pid'), 'utf8')) } catch {}
    let alive = false
    if (pid > 0) try { process.kill(pid, 0); alive = true } catch (e) { alive = e.code === 'EPERM' }
    const who = !pid ? 'Another install is running' : alive ? `Another install (pid ${pid}) is running` : `An install (pid ${pid}) stopped without finishing`
    throw new Error(`${who}. If none is running, remove ${path}`)
  }
  writeFileSync(join(path, 'pid'), String(process.pid))
  return () => rmSync(path, { recursive: true, force: true })
}

// Packages the checkout with the old `npm run package -- DEST` step, then swaps links.
// `build(dest)` must create the new directory dest; tests pass a stub. A version already
// installed is reused, not rebuilt, so files under running processes are never replaced.
// One install at a time per home and per bin directory: `before()` runs under both locks,
// before anything changes.
export function publish({ home, bin, name, build, listProcesses = psLines, check = checkVersion, before = () => {} }) {
  mkdirSync(dirname(home), { recursive: true })
  mkdirSync(bin, { recursive: true })
  const unlockHome = lock(`${home}.lock`)
  try {
    const unlockBin = lock(join(bin, '.browser-relay.lock'))
    try {
      before()
      return publishLocked({ home, bin, name, build, listProcesses, check })
    } finally { unlockBin() }
  } finally { unlockHome() }
}

function publishLocked({ home, bin, name, build, listProcesses, check }) {
  const kind = layout(home)
  const versions = join(home, 'versions')
  const dest = join(versions, name)
  const current = join(home, 'current')
  const previous = join(home, 'previous')
  const binLink = join(bin, 'browser-relay')
  const fresh = !lstat(dest)
  // A unique directory beside home: same filesystem for the renames, never shared.
  const stage = mkdtempSync(`${home}.staging-`)
  const undo = []
  try {
    const pkg = join(stage, 'pkg')
    if (fresh) build(pkg)
    check(fresh ? pkg : dest)
    // A package has a launcher that finds its bundled Node; older ones need Node on PATH.
    const command = existsSync(join(fresh ? pkg : dest, 'bin', 'browser-relay')) ? join(dest, 'bin', 'browser-relay') : join(dest, 'dist', 'cli.js')
    // The bin link is prepared first: a bin directory that refuses it stops the install here.
    const commitBin = prepare(binLink, command)
    undo.push(() => rmSync(`${binLink}.tmp`, { force: true }))

    // Migrate a flat package directory into versions/legacy, undone on any later failure.
    let migrated
    if (kind === 'legacy') {
      renameSync(home, join(stage, 'legacy'))
      undo.push(() => {
        for (const dir of [versions, home]) try { rmdirSync(dir) } catch {}
        renameSync(join(stage, 'legacy'), home)
      })
      mkdirSync(versions, { recursive: true })
      renameSync(join(stage, 'legacy'), join(versions, 'legacy'))
      undo.push(() => renameSync(join(versions, 'legacy'), join(stage, 'legacy')))
      migrated = join(versions, 'legacy')
    }
    mkdirSync(versions, { recursive: true })
    if (fresh) {
      renameSync(pkg, dest)
      undo.push(() => rmSync(dest, { recursive: true, force: true }))
    }

    // Every link goes back to exactly what it was, absent ones included.
    const saved = [current, previous, binLink].map(path => [path, target(path)])
    undo.push(() => {
      for (const [path, was] of saved) {
        rmSync(`${path}.tmp`, { force: true })
        if (was) link(path, was)
        else rmSync(path, { force: true })
      }
    })
    const old = target(current) ?? migrated
    const keep = old && old !== dest ? old : target(previous)
    const steps = [keep ? prepare(previous, keep) : () => rmSync(previous, { force: true }), prepare(current, dest), commitBin]
    for (const step of steps) step()
    undo.length = 0

    // Only Browser Relay packages are removed: anything else in versions/ stays, and a link
    // there is never followed.
    const kept = new Set([name, keep && keep.split('/').pop()])
    for (const entry of readdirSync(versions))
      if (!kept.has(entry) && isRelay(join(versions, entry))) rmSync(join(versions, entry), { recursive: true, force: true })

    // Read-only and best effort: anything started before this install from its tree or bin
    // link runs older code.
    let stale = []
    if (fresh) {
      try {
        stale = listProcesses().filter(line => (line.includes(home + '/') || line.includes(binLink)) && !line.includes(dest))
      } catch {}
    }
    return { dest, stale }
  } catch (error) {
    for (const step of undo.reverse()) try { step() } catch {}
    throw error
  } finally {
    // A legacy install that could not be put back stays in the staging directory.
    rmSync(join(stage, 'pkg'), { recursive: true, force: true })
    try { rmdirSync(stage) } catch { console.error(`Kept ${stage}: it holds the earlier install`) }
  }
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
    // The release lists its own files; an earlier copy of this version must hold them all.
    const files = packageFiles(resolve(from))
    const { dest, stale } = publish({
      home,
      bin,
      name: release,
      build: stage => renameSync(resolve(from), stage),
      check: dir => checkRelease(dir, release, files),
      before: () => {
        refuseForeign(home, bin)
        refuseDowngrade(home, release, bin)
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

const EXECUTABLES = ['bin/node', 'bin/browser-relay', 'bin/browser-relay-core']

export function packageFiles(dir) {
  const list = readFileSync(join(dir, 'scripts', 'package', 'files'), 'utf8')
  return [...EXECUTABLES, 'scripts/package/files', ...list.split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#'))]
}

export function checkRelease(dir, release, files) {
  checkVersion(dir)
  for (const file of files) {
    const st = lstat(join(dir, file))
    if (!st?.isFile()) throw new Error(`${dir} is missing ${file}. Remove it, then install again`)
    if (EXECUTABLES.includes(file) && !(st.mode & 0o100)) throw new Error(`${dir}/${file} is not executable. Remove ${dir}, then install again`)
  }
  if (installedVersion(dir) !== release) throw new Error(`${dir} does not hold ${release}. Remove it, then install again`)
}

// The package a bin link runs: exactly versions/X/bin/browser-relay, versions/X/dist/cli.js
// (X a real directory) or a flat install's dist/cli.js. Anything else is not this install's.
function ownPackage(home, path) {
  const rel = relative(home, resolve(dirname(path), readlinkSync(path)))
  if (rel === join('dist', 'cli.js')) return home
  const match = /^versions\/([^/]+)\/(?:bin\/browser-relay|dist\/cli\.js)$/.exec(rel.split('\\').join('/'))
  if (match && match[1] !== '..' && lstat(join(home, 'versions', match[1]))?.isDirectory()) return join(home, 'versions', match[1])
}

// The bin link must be one this installer made, or absent.
export function refuseForeign(home, bin) {
  const path = join(bin, 'browser-relay')
  const stat = lstat(path)
  if (!stat) return
  if (!stat.isSymbolicLink()) throw new Error(`${path} is not a link this installer made. Move it away first`)
  if (!ownPackage(home, path))
    throw new Error(`${path} belongs to another install. Update it with the tool that installed it (for Homebrew: brew upgrade browser-relay)`)
}

// Fails closed: an install whose version cannot be read is not overwritten. Both current
// and the package the bin link runs count, so a missing current does not hide a newer one.
export function refuseDowngrade(home, release, bin) {
  const dirs = new Set()
  if (lstat(join(home, 'current'))) dirs.add(join(home, 'current'))
  else if (existsSync(join(home, 'dist', 'cli.js'))) dirs.add(home)
  const binLink = bin && join(bin, 'browser-relay')
  if (binLink && lstat(binLink)?.isSymbolicLink()) {
    const own = ownPackage(home, binLink)
    if (own) dirs.add(own)
  }
  for (const dir of dirs) {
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
