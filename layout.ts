// Session layout: Identity names and the one profile each Identity owns.
import {
  existsSync,
  lstatSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { basename, join } from 'node:path'

// An Identity is its session directory's name. Latch routes it as browser-<name>
// and joins route parts with `__`, so a name must never contain `__`.
export function validName(name: string) {
  return /^[A-Za-z0-9_-]{1,48}$/.test(name) && !name.includes('__')
}
export function checkName(name: string) {
  if (!validName(name))
    throw Error(
      'Invalid session name. Use 1 to 48 letters, digits, - or _, without __.',
    )
  return name
}

// `engine` records which browser owns `profile`: shell or full (Chromium) or
// chrome (installed Chrome, --passkeys). They encrypt saved logins under
// different keys, so a profile never changes owner.
export type Owner = 'shell' | 'full' | 'chrome'

export function owner(dir: string): Owner | undefined {
  try {
    const value = readFileSync(join(dir, 'engine'), 'utf8').trim()
    if (value === 'shell' || value === 'full' || value === 'chrome')
      return value
    throw Error('Invalid saved engine in ' + join(dir, 'engine'))
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw e
  }
}

export function setOwner(dir: string, value: Owner) {
  writeFileSync(join(dir, 'engine.tmp'), value + '\n', { mode: 0o600 })
  renameSync(join(dir, 'engine.tmp'), join(dir, 'engine'))
}

const exists = (path: string) => {
  try {
    return !!lstatSync(path)
  } catch {
    return false
  }
}

// The profile for this start, after moving an older layout into place. Earlier
// versions kept installed Chrome's profile in native-profile beside profile.
// Nothing is merged or deleted: two profiles stop the start until a person
// chooses (see doctor).
export function profile(dir: string, chrome: boolean) {
  const one = join(dir, 'profile')
  const legacy = join(dir, 'native-profile')
  const name = basename(dir)
  if (exists(legacy)) {
    if (exists(one))
      throw Error(
        `Session ${name} has two profiles, profile and native-profile. Run browser-relay doctor.`,
      )
    if (!chrome)
      throw Error(
        `Session ${name} belongs to installed Chrome. Start it with --passkeys, or choose a new session name.`,
      )
    renameSync(legacy, one)
    setOwner(dir, 'chrome')
    return one
  }
  const saved = owner(dir)
  if (chrome) {
    // A profile without an owner predates the engine marker: Chromium made it.
    if (exists(one) && saved !== 'chrome')
      throw Error(
        `Session ${name} belongs to Chromium. Choose a new session name for --passkeys.`,
      )
    if (!saved) setOwner(dir, 'chrome')
  } else if (saved === 'chrome')
    throw Error(
      `Session ${name} belongs to installed Chrome. Start it with --passkeys, or choose a new session name.`,
    )
  return one
}

// What doctor reports about one session directory.
export function inspect(dir: string) {
  const problems: string[] = []
  const name = basename(dir)
  if (!validName(name))
    problems.push(
      `name ${name} is not allowed: rename ~/.browser-relay/${name} without __ while it is stopped`,
    )
  if (existsSync(join(dir, 'native-profile')) && existsSync(join(dir, 'profile')))
    problems.push(
      `two profiles: keep one. To keep both, stop the session and move native-profile to a new session's profile, with "chrome" in its engine file`,
    )
  try {
    owner(dir)
  } catch (e) {
    problems.push((e as Error).message)
  }
  return problems
}
