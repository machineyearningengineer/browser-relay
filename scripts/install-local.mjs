// Build this checkout into versions/<version>-<sha> and point current, previous and the bin link
// at it. Older versions are listed, never deleted. Nothing running is stopped; supervised
// services switch once idle.
import { execFileSync, spawnSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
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

// scripts/package.sh writes this into every package it makes. A marked version counts in
// the downgrade check even when its package.json cannot be read.
export const MARK = '.browser-relay-package'

// A package: a real directory with a real package.json naming browser-relay, real bin/ (if
// any) and dist/ directories and a real dist/cli.js, and no source checkout files.
export function isPackage(dir) {
  if (!lstat(dir)?.isDirectory() || !lstat(join(dir, 'package.json'))?.isFile()) return false
  if (!lstat(join(dir, 'dist'))?.isDirectory() || !lstat(join(dir, 'dist', 'cli.js'))?.isFile()) return false
  const binDir = lstat(join(dir, 'bin'))
  if (binDir && !binDir.isDirectory()) return false
  for (const source of ['.git', 'cli.ts', 'tsconfig.json', 'Cargo.toml', 'src']) if (lstat(join(dir, source))) return false
  try { return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).name === 'browser-relay' } catch { return false }
}

// For listing only: a version that cannot be read is not counted.
const seemsPackage = dir => { try { return isPackage(dir) } catch { return false } }

// A version to reuse must be a package this installer filled.
export function checkVersion(dest) {
  if (!isPackage(dest)) throw new Error(`${dest} is incomplete or not a Browser Relay package. Remove it, then install again`)
}

const MANAGED = ['versions', 'current', 'previous']
const BIN_SUFFIXES = ['/bin/browser-relay', '/dist/cli.js']

const sameDir = (a, b) => {
  if (a === b) return true
  try { return realpathSync(a) === realpathSync(b) } catch { return false }
}

// Where a link this installer manages points, or { } when it is absent. It must name
// <home>/versions/<name><suffix> plainly (no . or ..), where <home> may be spelled through
// links (an install made before the path was resolved), and if that exists, resolve to
// exactly that path with no link on the way. A link to a version that is gone is still ours.
function linkVersion(home, path, suffixes) {
  const st = lstat(path)
  if (!st) return {}
  if (!st.isSymbolicLink()) throw new Error(`${path} is not a link this installer made. Move it away first`)
  const seen = readlinkSync(path)
  const foreign = new Error(`${path} belongs to another install, or runs a version that is damaged. Update it with the tool that installed it (for Homebrew: brew upgrade browser-relay), or remove the link`)
  if (seen.split('/').some(part => part === '.' || part === '..')) throw foreign
  const full = resolve(dirname(path), seen)
  const suffix = suffixes.find(end => full.endsWith(end))
  if (suffix === undefined) throw foreign
  const named = full.slice(0, full.length - suffix.length)
  const name = basename(named)
  if (!name || basename(dirname(named)) !== 'versions' || !sameDir(dirname(dirname(named)), home)) throw foreign
  const dir = join(home, 'versions', name)
  if (!lstat(dir)) return { seen, gone: true }
  let real
  try { real = realpathSync(path) } catch { throw foreign }
  if (!isPackage(dir) || real !== join(realpathSync(home), 'versions', name) + suffix) throw foreign
  return { seen, dir }
}

// Installs only into an empty directory or a versions/ layout that already holds a package,
// with current and previous pointing into it. Without that, other files make it someone else's.
function layout(home) {
  const st = lstat(home)
  if (!st) return {}
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`${home} is not a real directory. Point BROWSER_RELAY_HOME at a real directory`)
  const names = readdirSync(home)
  const extra = names.filter(name => !MANAGED.includes(name))
  // Files beside an install in use, such as an uploads folder or .DS_Store, are not ours and
  // stay. Only a current link to a real version proves that install.
  if (extra.length && !linkVersion(home, join(home, 'current'), ['']).dir) {
    if (!names.includes('versions') && isPackage(home))
      throw new Error(`${home} holds an install from before versions/. Move it away, then install again (docs/INSTALL.md); sessions in ~/.browser-relay stay`)
    throw new Error(`${home} holds ${extra.slice(0, 5).join(', ')}${extra.length > 5 ? ', …' : ''}, so it is not a Browser Relay install. Move those away, or set BROWSER_RELAY_HOME to a new or empty directory`)
  }
  const versions = join(home, 'versions')
  const vst = lstat(versions)
  if (vst && (vst.isSymbolicLink() || !vst.isDirectory())) throw new Error(`${versions} is a link or a file. Point BROWSER_RELAY_HOME at a real directory`)
  if (vst) {
    const entries = readdirSync(versions)
    if (entries.length && !entries.some(name => seemsPackage(join(versions, name))))
      throw new Error(`${versions} holds no Browser Relay version, so it is not a Browser Relay install. Set BROWSER_RELAY_HOME to a new or empty directory`)
  }
  return { current: linkVersion(home, join(home, 'current'), ['']), previous: linkVersion(home, join(home, 'previous'), ['']) }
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

// The installed command must answer --version, or the install is undone.
export function runVersion(command, release) {
  const result = spawnSync(command, ['--version'], { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'ignore'] })
  const out = (result.stdout ?? '').trim()
  if (result.status !== 0 || (release ? out !== `browser-relay ${release}` : !out.startsWith('browser-relay ')))
    throw new Error(`The installed command does not run (${command} --version)`)
}

// A package whose package.json says so refuses agents without a grant (SEAM handshake).
export const enforcesGrants = dir => {
  try { return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).browserRelay?.enforcesGrants === true } catch { return false }
}

// Before the first switch to a build that enforces grants, that build's `grants --ready`
// says whether every agent seen lately has a grant covering it (grants.ts readiness).
// Exit 0 is ready; anything else keeps the version in use, with what to run.
export function readyToEnforce(dir) {
  const launcher = join(dir, 'bin', 'browser-relay')
  const [command, args] = lstat(launcher) ? [launcher, []] : [process.execPath, [join(dir, 'dist', 'cli.js')]]
  const result = spawnSync(command, [...args, 'grants', '--ready'], { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] })
  if (result.status === 0) return
  const said = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim() || `${command} grants --ready did not run`
  throw new Error(`${said}\n\nKept the Browser Relay in use. This version lets in only agents with a grant, and the lines above would lose access. Run what they say, then install again. To switch anyway, set BROWSER_RELAY_ENFORCE_NOW=1.`)
}

// Packages the checkout with the old `npm run package -- DEST` step, then swaps links.
// `build(dest)` must create the new directory dest; tests pass a stub. `restore(dest)`
// gives back a directory build moved in, if the install then fails. A version already
// installed is reused, not rebuilt, so files under running processes are never replaced.
// `verify(binLink)` runs the installed command before the install counts as done.
// One install at a time per home and per bin directory: `before()` runs under both locks,
// before anything changes. Nothing is ever deleted from versions/. `ready(dir)` runs when
// the new version enforces grants and the one in use does not, and throws to keep it.
export function publish({ home, bin, name, build, restore, listProcesses = psLines, check = checkVersion, verify = command => runVersion(command), before = () => {}, ready = readyToEnforce }) {
  mkdirSync(dirname(home), { recursive: true })
  mkdirSync(bin, { recursive: true })
  const unlockHome = lock(`${home}.lock`)
  try {
    const unlockBin = lock(join(bin, '.browser-relay.lock'))
    try {
      before()
      return publishLocked({ home, bin, name, build, restore, listProcesses, check, verify, ready })
    } finally { unlockBin() }
  } finally { unlockHome() }
}

function publishLocked({ home, bin, name, build, restore, listProcesses, check, verify, ready }) {
  const { current: cur = {}, previous: prev = {} } = layout(home)
  const versions = join(home, 'versions')
  const dest = join(versions, name)
  const current = join(home, 'current')
  const previous = join(home, 'previous')
  const binLink = join(bin, 'browser-relay')
  const binNow = linkVersion(home, binLink, BIN_SUFFIXES)
  const fresh = !lstat(dest)
  // A unique directory beside home: same filesystem for the renames, never shared.
  const stage = mkdtempSync(`${home}.staging-`)
  const pkg = join(stage, 'pkg')
  const made = []
  const backups = []
  const undo = []
  const failures = []

  // Each link is checked again just before it changes, since other tools may write in the bin
  // directory without our lock. An absent link is created in place, so it never replaces a
  // file made meanwhile; an existing one is replaced only while it still holds what was seen.
  const commit = (path, to, seen) => {
    const now = lstat(path)
    if (seen === undefined ? now : !now?.isSymbolicLink() || readlinkSync(path) !== seen)
      throw new Error(`${path} changed while installing. Run the install again`)
    // Undoing checks the link still holds what this run wrote; anything else is kept.
    const ours = () => {
      if (to ? target(path) !== to : lstat(path)) throw new Error(`${path} changed after the switch; kept it`)
    }
    if (seen === undefined) {
      if (!to) return
      symlinkSync(to, path)
      undo.push(() => { ours(); rmSync(path) })
      return
    }
    // A copy of the replaced link exists before anything changes, so undoing is a rename.
    const backup = tempLink(path, seen)
    backups.push(backup)
    if (to) {
      const next = tempLink(path, to)
      made.push(next)
      renameSync(next, path)
    } else rmSync(path)
    undo.push(() => { ours(); renameSync(backup, path) })
  }

  try {
    if (fresh) build(pkg)
    check(fresh ? pkg : dest)
    // The version in use: current, or the one the bin link runs if current is gone.
    const active = cur.dir ?? binNow.dir
    // With none in use, the account may still hold sessions from an install since moved away.
    if (enforcesGrants(fresh ? pkg : dest) && !(active && enforcesGrants(active)) && process.env.BROWSER_RELAY_ENFORCE_NOW !== '1')
      ready(fresh ? pkg : dest)
    // A package has a launcher that finds its bundled Node; older ones need Node on PATH.
    const command = lstat(join(fresh ? pkg : dest, 'bin', 'browser-relay')) ? join(dest, 'bin', 'browser-relay') : join(dest, 'dist', 'cli.js')
    mkdirSync(versions, { recursive: true })
    if (fresh) {
      renameSync(pkg, dest)
      // Moved back, so a directory handed in is given back. Kept if a link could not be
      // put back, since it may still point here.
      undo.push(() => { if (!failures.length) renameSync(dest, pkg) })
    }
    const keep = active && active !== dest ? active : prev.dir
    commit(previous, keep, prev.seen)
    commit(current, dest, cur.seen)
    commit(binLink, command, binNow.seen)
    verify(binLink)
    undo.length = 0

    // Reported only: one that cannot be read is left out.
    const older = readdirSync(versions).filter(entry => ![dest, keep].includes(join(versions, entry)) && seemsPackage(join(versions, entry))).sort()
    // Read-only and best effort, and only process ids are reported: a Browser Relay command
    // or a Node or shell running one, started from an older tree or the bin link.
    let stale = []
    if (active !== dest) {
      try {
        // Paths may hold spaces, so each is matched at the start of the rest of the command.
        const old = rest => rest === binLink || rest.startsWith(binLink + ' ') ||
          ((rest.startsWith(versions + sep) || rest.startsWith(current + sep)) && !rest.startsWith(dest + sep))
        const runs = command => old(command) ||
          [...command.matchAll(/ +/g)].some(m => RUNTIMES.includes(basename(command.slice(0, m.index))) && old(command.slice(m.index + m[0].length)))
        for (const line of listProcesses()) {
          const row = /^\s*(\d+)\s+(.*\S)/.exec(line)
          if (row && runs(row[2])) stale.push(Number(row[1]))
        }
      } catch {}
    }
    return { dest, stale, older }
  } catch (error) {
    for (const step of undo.reverse()) try { step() } catch (e) { failures.push(e.message) }
    if (failures.length)
      error.message += `. Could not undo everything (${failures.join('; ')}): check ${home} and ${binLink}; earlier links are saved beside them as *.tmp`
    else if (undo.length) error.message += '. The earlier install was put back'
    throw error
  } finally {
    for (const tmp of [...made, ...(failures.length ? [] : backups)]) if (lstat(tmp)?.isSymbolicLink()) rmSync(tmp)
    if (lstat(pkg)) {
      if (restore) try { restore(pkg) } catch {}
      else rmSync(pkg, { recursive: true, force: true })
    }
    try { rmdirSync(stage) } catch { console.error(`Kept ${stage}`) }
  }
}

const RUNTIMES = ['node', 'sh', 'bash', 'dash', 'zsh']

function psLines() {
  return execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' }).split('\n').map(line => line.trim()).filter(Boolean)
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', ...options })
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed with ${result.status ?? result.signal}`)
}

function main() {
  // Physical paths, as scripts/install.sh passes them, so both write links the same way.
  const physical = path => { try { return realpathSync(path) } catch { return path } }
  const given = resolve(process.env.BROWSER_RELAY_HOME ?? join(homedir(), '.local', 'share', 'browser-relay'))
  const home = join(physical(dirname(given)), basename(given))
  const bin = physical(resolve(process.env.BIN_DIR ?? join(homedir(), '.local', 'bin')))
  // scripts/install.sh: --from an unpacked release beside home, --name its version.
  const [flag, from, flag2, release] = process.argv.slice(2)
  if (flag === '--from') {
    if (flag2 !== '--name' || !SEMVER.test(release ?? '')) throw new Error('Use --from DIR --name MAJOR.MINOR.PATCH')
    // The release lists its own files. It is checked where it is, before it is moved, and
    // moved back if the install fails.
    const source = resolve(from)
    const files = packageFiles(source)
    checkRelease(source, release, files)
    const { dest, stale, older } = publish({
      home,
      bin,
      name: release,
      build: stage => renameSync(source, stage),
      restore: stage => renameSync(stage, source),
      // A version already installed is reused only if it still holds this release file for
      // file, dependencies included. When the release is new, build has moved it, so there is nothing to compare.
      check: dir => {
        checkRelease(dir, release, files)
        if (lstat(source)) sameFiles(dir, source)
      },
      verify: command => runVersion(command, release),
      before: () => {
        refuseForeign(home, bin)
        refuseDowngrade(home, release)
      },
    })
    report(release, dest, bin, stale, older)
    return
  }
  const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version
  const sha = execFileSync('git', ['-C', root, 'rev-parse', '--short=7', 'HEAD'], { encoding: 'utf8' }).trim()
  const dirty = execFileSync('git', ['-C', root, 'status', '--porcelain'], { encoding: 'utf8' }).trim()
  const name = dirty ? `${version}-${sha}-dirty-${Date.now()}` : `${version}-${sha}`

  const { dest, stale, older } = publish({
    home,
    bin,
    name,
    before: () => refuseForeign(home, bin),
    // The checkout's package, which uses the Node on PATH.
    check: dir => checkRelease(dir, undefined, packageFiles(dir).filter(file => file !== 'bin/node')),
    build: stage => {
      run('npm', ['ci', '--no-audit', '--no-fund'])
      run('npm', ['run', 'build'])
      run('cargo', ['build', '--locked', '--release'])
      run('npm', ['run', 'package', '--', stage])
    },
  })
  report(name, dest, bin, stale, older)
}

const SEMVER = /^\d+\.\d+\.\d+$/

// Fixed messages: a parse error would quote the file.
function installedVersion(dir) {
  let version
  try { version = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version } catch { throw new Error(`Cannot read ${dir}/package.json`) }
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:[-+].*)?$/.test(version)) throw new Error(`Unrecognized version in ${dir}/package.json`)
  return version
}

const EXECUTABLES = ['bin/node', 'bin/browser-relay', 'bin/browser-relay-core', 'bin/browser-relay-luau']
// The core runs the driver directly.
const RUN = [...EXECUTABLES, 'dist/cdp.js']

export function packageFiles(dir) {
  const list = readFileSync(join(dir, 'scripts', 'package', 'files'), 'utf8')
  return [...EXECUTABLES, MARK, 'scripts/package/files', ...list.split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#'))]
}

// Every listed file, every production dependency and the executable bits. Each file must be
// a real file at its own path, with no link along the way. `release` undefined skips the
// version check (a checkout's package).
export function checkRelease(dir, release, files) {
  checkVersion(dir)
  const real = realpathSync(dir)
  for (const file of files) {
    const st = lstat(join(dir, file))
    let inside = false
    try { inside = realpathSync(join(dir, file)) === join(real, file) } catch {}
    if (!st?.isFile() || !inside) throw new Error(`${dir} is missing ${file}. Remove it, then install again`)
    if (RUN.includes(file) && !(st.mode & 0o100)) throw new Error(`${dir}/${file} is not executable. Remove ${dir}, then install again`)
  }
  const { version, dependencies = {} } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  for (const name of Object.keys(dependencies))
    if (!lstat(join(dir, 'node_modules', name, 'package.json'))?.isFile()) throw new Error(`${dir} is missing the ${name} dependency. Remove it, then install again`)
  if (release !== undefined && version !== release) throw new Error(`${dir} does not hold ${release}. Remove it, then install again`)
}

// Every file, link and executable bit of the release, node_modules included, must be in dir
// as it is in source. Files dir has beyond those (a downloaded browser) are left alone.
export function sameFiles(dir, source) {
  for (const entry of readdirSync(source, { recursive: true, withFileTypes: true })) {
    const file = join(entry.parentPath ?? entry.path, entry.name).slice(source.length + 1)
    const want = lstatSync(join(source, file))
    const have = lstat(join(dir, file))
    const same = !have ? false
      : want.isSymbolicLink() ? have.isSymbolicLink() && readlinkSync(join(dir, file)) === readlinkSync(join(source, file))
      : want.isDirectory() ? have.isDirectory()
      : have.isFile() && (have.mode & 0o111) === (want.mode & 0o111) && readFileSync(join(dir, file)).equals(readFileSync(join(source, file)))
    if (!same) throw new Error(`${dir}/${file} differs from the release. Remove ${dir}, then install again`)
  }
}

// The bin link must be one this installer made, or absent.
export function refuseForeign(home, bin) {
  linkVersion(home, join(bin, 'browser-relay'), BIN_SUFFIXES)
}

// Fails closed: a marked version whose version cannot be read is not overwritten. Every
// version in this home counts, so a missing current or another BIN_DIR does not hide a newer one.
export function refuseDowngrade(home, release) {
  const versions = join(home, 'versions')
  if (!lstat(versions)?.isDirectory()) return
  for (const entry of readdirSync(versions)) {
    const dir = join(versions, entry)
    if (!lstat(dir)?.isDirectory() || (!lstat(join(dir, MARK)) && !isPackage(dir))) continue
    let installed
    try {
      installed = installedVersion(dir)
    } catch (error) {
      throw new Error(`${error.message}. Remove ${dir} if you do not need it, then install again`)
    }
    const [a, b] = [installed, release].map(v => v.split(/[-+]/)[0].split('.').map(Number))
    const order = a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
    if (order > 0) throw new Error(`Refusing to downgrade Browser Relay from ${installed} to ${release}. To install an older version, move ${home} aside first, or set BROWSER_RELAY_HOME and BIN_DIR to new directories`)
  }
}

function report(name, dest, bin, stale, older) {
  console.log(`installed ${name} at ${dest}`)
  console.log(`bin: ${join(bin, 'browser-relay')}`)
  if (older.length)
    console.log(`Older versions in ${dirname(dest)}: ${older.join(', ')}. Remove one only when no other link or running process uses it`)
  if (stale.length)
    console.log(`Started before this update, still on older code (not stopped; a supervised serve switches once idle, restart the rest): pid ${stale.join(', ')}`)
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
