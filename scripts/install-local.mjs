// Build this checkout into versions/<version>-<sha>, point current, previous and the bin link at it,
// then keep only current and previous. Nothing running is stopped; supervised services switch once idle.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const lstat = path => {
  try { return lstatSync(path) } catch (error) { if (error.code === 'ENOENT') return undefined; throw error }
}
const target = path => {
  try { return readlinkSync(path) } catch { return undefined }
}

// A new link beside path, under a name nobody else uses. symlink fails rather than
// replace anything, so this run only ever removes links it made itself.
let serial = 0
function tempLink(path, to) {
  const tmp = `${path}.${process.pid}-${++serial}.tmp`
  symlinkSync(to, tmp)
  return tmp
}

// A package this installer, or the older one before it, made: a real directory with a
// real package.json naming browser-relay and a real dist/cli.js, and no source checkout
// files. Only these are ever migrated or removed.
export function isPackage(dir) {
  if (!lstat(dir)?.isDirectory() || !lstat(join(dir, 'package.json'))?.isFile()) return false
  if (!lstat(join(dir, 'dist'))?.isDirectory() || !lstat(join(dir, 'dist', 'cli.js'))?.isFile()) return false
  for (const source of ['.git', 'cli.ts', 'tsconfig.json', 'Cargo.toml', 'src']) if (lstat(join(dir, source))) return false
  try { return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).name === 'browser-relay' } catch { return false }
}

// A version to reuse must be a package this installer filled.
export function checkVersion(dest) {
  if (!isPackage(dest)) throw new Error(`${dest} is incomplete or not a Browser Relay package. Remove it, then install again`)
}

// Installs only into an empty directory, a flat package (migrated to versions/legacy) or a
// versions/ layout that already holds a package. Anything else is someone else's.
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
    if (!names.length || names.some(name => isPackage(join(versions, name)))) return 'versions'
  } else if (!vst && isPackage(home)) return 'legacy'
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
  const unlock = () => rmSync(path, { recursive: true, force: true })
  try { writeFileSync(join(path, 'pid'), String(process.pid)) } catch (error) { unlock(); throw error }
  return unlock
}

// Packages the checkout with the old `npm run package -- DEST` step, then swaps links.
// `build(dest)` must create the new directory dest; tests pass a stub. `restore(dest)`
// gives back a directory build moved in, if the install then fails. A version already
// installed is reused, not rebuilt, so files under running processes are never replaced.
// One install at a time per home and per bin directory: `before()` runs under both locks,
// before anything changes.
export function publish({ home, bin, name, build, restore, listProcesses = psLines, check = checkVersion, before = () => {} }) {
  mkdirSync(dirname(home), { recursive: true })
  mkdirSync(bin, { recursive: true })
  const unlockHome = lock(`${home}.lock`)
  try {
    const unlockBin = lock(join(bin, '.browser-relay.lock'))
    try {
      before()
      return publishLocked({ home, bin, name, build, restore, listProcesses, check })
    } finally { unlockBin() }
  } finally { unlockHome() }
}

function publishLocked({ home, bin, name, build, restore, listProcesses, check }) {
  const kind = layout(home)
  const versions = join(home, 'versions')
  const dest = join(versions, name)
  const current = join(home, 'current')
  const previous = join(home, 'previous')
  const binLink = join(bin, 'browser-relay')
  const fresh = !lstat(dest)
  // A unique directory beside home: same filesystem for the renames, never shared.
  const stage = mkdtempSync(`${home}.staging-`)
  const pkg = join(stage, 'pkg')
  const made = []
  const backups = []
  const undo = []
  const failures = []
  try {
    if (fresh) build(pkg)
    check(fresh ? pkg : dest)
    // A package has a launcher that finds its bundled Node; older ones need Node on PATH.
    const command = existsSync(join(fresh ? pkg : dest, 'bin', 'browser-relay')) ? join(dest, 'bin', 'browser-relay') : join(dest, 'dist', 'cli.js')
    // The bin link is made first: a bin directory that refuses it stops the install here.
    const newBin = tempLink(binLink, command)
    made.push(newBin)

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
      // Kept if a link could not be put back, since it may still point here.
      undo.push(() => { if (!failures.length) rmSync(dest, { recursive: true, force: true }) })
    }

    // The package in use: current, or the one the bin link runs if current is gone.
    const binPackage = ownPackage(home, binLink)
    const active = target(current) ?? binPackage ?? migrated
    const keep = active && active !== dest ? active : target(previous)
    // Every new link, and a copy of every link it replaces, exists before anything
    // changes, so undoing takes only renames.
    const switches = [[previous, keep], [current, dest], [binLink, command]].map(([path, to]) => {
      const next = path === binLink ? newBin : to ? tempLink(path, to) : undefined
      if (next !== newBin && next) made.push(next)
      const was = target(path)
      const backup = was ? tempLink(path, was) : undefined
      if (backup) backups.push(backup)
      return { path, next, backup }
    })
    for (const { path, next, backup } of switches) {
      if (next) renameSync(next, path) // replaces the link itself in one step
      else rmSync(path, { force: true })
      // Registered once done: a rename that fails changed nothing.
      undo.push(() => (backup ? renameSync(backup, path) : rmSync(path, { force: true })))
    }
    undo.length = 0

    // Only packages are removed: anything else in versions/ stays, and a link there is
    // never followed. The package the bin link ran stays this time too.
    const kept = new Set([dest, keep, binPackage].filter(Boolean).map(dir => dir.split('/').pop()))
    for (const entry of readdirSync(versions))
      if (!kept.has(entry) && isPackage(join(versions, entry))) rmSync(join(versions, entry), { recursive: true, force: true })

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
    for (const step of undo.reverse()) try { step() } catch (e) { failures.push(e.message) }
    if (failures.length)
      error.message += `. Could not undo everything (${failures.join('; ')}): check ${home} and ${binLink}; earlier links are saved beside them as *.tmp`
    throw error
  } finally {
    for (const tmp of [...made, ...(failures.length ? [] : backups)]) if (lstat(tmp)?.isSymbolicLink()) rmSync(tmp)
    if (lstat(pkg)) {
      if (restore) try { restore(pkg) } catch {}
      else rmSync(pkg, { recursive: true, force: true })
    }
    // A legacy install that could not be put back stays in the staging directory.
    try { rmdirSync(stage) } catch { console.error(`Kept ${stage}: it holds files from the earlier install`) }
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
    // The release lists its own files. It is checked where it is, before it is moved, and
    // moved back if the install fails.
    const source = resolve(from)
    const files = packageFiles(source)
    checkRelease(source, release, files)
    const { dest, stale } = publish({
      home,
      bin,
      name: release,
      build: stage => renameSync(source, stage),
      restore: stage => renameSync(stage, source),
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
    before: () => refuseForeign(home, bin),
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

const EXECUTABLES = ['bin/node', 'bin/browser-relay', 'bin/browser-relay-core', 'bin/browser-relay-luau']

export function packageFiles(dir) {
  const list = readFileSync(join(dir, 'scripts', 'package', 'files'), 'utf8')
  return [...EXECUTABLES, 'scripts/package/files', ...list.split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#'))]
}

// Every listed file, every production dependency and the executable bits.
export function checkRelease(dir, release, files) {
  checkVersion(dir)
  for (const file of files) {
    const st = lstat(join(dir, file))
    if (!st?.isFile()) throw new Error(`${dir} is missing ${file}. Remove it, then install again`)
    if (EXECUTABLES.includes(file) && !(st.mode & 0o100)) throw new Error(`${dir}/${file} is not executable. Remove ${dir}, then install again`)
  }
  const { version, dependencies = {} } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  for (const name of Object.keys(dependencies))
    if (!lstat(join(dir, 'node_modules', name, 'package.json'))?.isFile()) throw new Error(`${dir} is missing the ${name} dependency. Remove it, then install again`)
  if (version !== release) throw new Error(`${dir} does not hold ${release}. Remove it, then install again`)
}

// The package a bin link runs: exactly versions/X/bin/browser-relay, versions/X/dist/cli.js
// or a flat install's dist/cli.js, in a package of this home, with no link along the way
// leading out of it. Anything else is not this install's.
function ownPackage(home, path) {
  const to = target(path)
  if (to === undefined) return
  const full = resolve(dirname(path), to)
  const rel = relative(home, full).split(sep).join('/')
  const match = /^versions\/([^/]+)\/(?:bin\/browser-relay|dist\/cli\.js)$/.exec(rel)
  const dir = rel === 'dist/cli.js' ? home : match && !['.', '..'].includes(match[1]) ? join(home, 'versions', match[1]) : undefined
  if (!dir || !isPackage(dir)) return
  try {
    if (!realpathSync(full).startsWith(realpathSync(dir) + sep)) return
  } catch { return }
  return dir
}

// The bin link must be one this installer made, or absent.
export function refuseForeign(home, bin) {
  const path = join(bin, 'browser-relay')
  const stat = lstat(path)
  if (!stat) return
  if (!stat.isSymbolicLink()) throw new Error(`${path} is not a link this installer made. Move it away first`)
  if (!ownPackage(home, path))
    throw new Error(`${path} belongs to another install, or runs a version that is gone. Update it with the tool that installed it (for Homebrew: brew upgrade browser-relay), or remove the link`)
}

// Fails closed: an install whose version cannot be read is not overwritten. Every package
// this home holds counts, so a missing current or another BIN_DIR does not hide a newer one.
export function refuseDowngrade(home, release, bin) {
  const dirs = new Set()
  if (lstat(join(home, 'current'))) dirs.add(join(home, 'current'))
  if (isPackage(home)) dirs.add(home)
  const binPackage = bin && ownPackage(home, join(bin, 'browser-relay'))
  if (binPackage) dirs.add(binPackage)
  const versions = join(home, 'versions')
  if (lstat(versions)?.isDirectory())
    for (const entry of readdirSync(versions)) if (isPackage(join(versions, entry))) dirs.add(join(versions, entry))
  for (const dir of dirs) {
    let installed
    try {
      installed = installedVersion(dir)
    } catch (error) {
      throw new Error(`Cannot read the installed version in ${dir} (${error.message}). Remove ${home} to install afresh`)
    }
    const [a, b] = [installed, release].map(v => v.split(/[-+]/)[0].split('.').map(Number))
    const order = a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
    if (order > 0) throw new Error(`Refusing to downgrade Browser Relay from ${installed} to ${release}. Remove ${home} first to install an older version`)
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
