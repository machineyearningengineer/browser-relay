import assert from 'node:assert/strict'
import { chmodSync, existsSync, lstatSync, renameSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const lstat = path => { try { return lstatSync(path) } catch { return undefined } }
import { MARK, checkRelease, publish, readyToEnforce, refuseDowngrade, refuseForeign, sameFiles } from './install-local.mjs'

// A stub build writes the files the real package step produces; no npm or cargo runs.
const stub = (dest, version = '0.1.0', cli = '', enforcesGrants = false) => {
  mkdirSync(join(dest, 'dist'), { recursive: true })
  writeFileSync(join(dest, 'dist', 'cli.js'), '#!/usr/bin/env node\n' + cli)
  writeFileSync(join(dest, 'package.json'), JSON.stringify({ name: 'browser-relay', version, ...(enforcesGrants && { browserRelay: { enforcesGrants } }) }))
  writeFileSync(join(dest, MARK), '')
}
const enforcing = (cli = '') => dest => stub(dest, '0.1.0', cli, true)

function sandbox() {
  const temp = mkdtempSync(join(tmpdir(), 'relay-install-'))
  return { temp, home: join(temp, 'share', 'browser-relay'), bin: join(temp, 'bin'), cleanup: () => rmSync(temp, { recursive: true, force: true }) }
}

const install = (env, name, options = {}) => publish({ home: env.home, bin: env.bin, name, build: stub, listProcesses: () => [], verify: () => {}, ...options })
const broken = () => { throw new Error('does not run') }
const versions = env => readdirSync(join(env.home, 'versions')).sort()
const link = (env, name) => readlinkSync(join(env.home, name))

test('one install points current, previous and the bin link at the new version', () => {
  const env = sandbox()
  try {
    const { dest } = install(env, '0.1.0-aaaaaaa')
    assert.equal(dest, join(env.home, 'versions', '0.1.0-aaaaaaa'))
    assert.equal(link(env, 'current'), dest)
    assert.equal(lstat(join(env.home, 'previous')), undefined)
    assert.equal(readlinkSync(join(env.bin, 'browser-relay')), join(dest, 'dist', 'cli.js'))
    assert.deepEqual(versions(env), ['0.1.0-aaaaaaa'])
  } finally { env.cleanup() }
})

test('running twice from the same commit reuses the install and keeps the earlier previous', () => {
  const env = sandbox()
  try {
    install(env, 'a')
    install(env, 'b')
    writeFileSync(join(env.home, 'versions', 'b', 'marker'), 'live')
    const again = install(env, 'b', { build: () => { throw new Error('rebuilt') }, listProcesses: () => ['1 node anything'] })
    assert.deepEqual(again.stale, [])
    assert.equal(readFileSync(join(env.home, 'versions', 'b', 'marker'), 'utf8'), 'live')
    assert.deepEqual(versions(env), ['a', 'b'])
    assert.equal(link(env, 'current'), join(env.home, 'versions', 'b'))
    assert.equal(link(env, 'previous'), join(env.home, 'versions', 'a'))
  } finally { env.cleanup() }
})

test('older versions are kept and listed, never deleted', () => {
  const env = sandbox()
  try {
    install(env, 'a')
    install(env, 'b')
    const { older } = install(env, 'c')
    assert.deepEqual(older, ['a'])
    assert.deepEqual(versions(env), ['a', 'b', 'c'])
    assert.equal(link(env, 'current'), join(env.home, 'versions', 'c'))
    assert.equal(link(env, 'previous'), join(env.home, 'versions', 'b'))
  } finally { env.cleanup() }
})

test('a failed build changes nothing and leaves no staging directory', () => {
  const env = sandbox()
  try {
    install(env, 'a')
    assert.throws(() => install(env, 'b', { build: () => { throw new Error('boom') } }), /boom/)
    assert.equal(link(env, 'current'), join(env.home, 'versions', 'a'))
    assert.deepEqual(versions(env), ['a'])
    assert.deepEqual(readdirSync(join(env.temp, 'share')), ['browser-relay'])
    assert.deepEqual(readdirSync(env.bin), ['browser-relay'])
  } finally { env.cleanup() }
})

test('reports the ids of processes started before the update, without touching them', () => {
  const env = sandbox()
  try {
    install(env, 'a')
    const running = [
      `101 node ${join(env.home, 'versions', 'a', 'dist', 'cli.js')} serve`,
      `102 node ${join(env.home, 'current', 'dist', 'cli.js')} serve`,
      `103 node ${join(env.bin, 'browser-relay')} serve`,
      `104 node ${join(env.home, 'versions', 'b', 'dist', 'cli.js')} serve`,
      '105 node /elsewhere/other.js',
      `106 node /elsewhere/other.js --token=secret ${join(env.home, 'versions', 'a', 'dist', 'cli.js')}`,
      `107 vim ${join(env.home, 'versions', 'a', 'dist', 'cli.js')}`,
      `108 ${join(env.home, 'versions', 'a', 'bin', 'node')} ${join(env.home, 'versions', 'a', 'dist', 'cli.js')} serve`,
    ]
    const { stale } = install(env, 'b', { listProcesses: () => running })
    assert.deepEqual(stale, [101, 102, 103, 108])
    // Switching back to a version already installed checks too.
    const back = install(env, 'a', { listProcesses: () => [`109 node ${join(env.home, 'versions', 'b', 'dist', 'cli.js')}`] })
    assert.deepEqual(back.stale, [109])
  } finally { env.cleanup() }
})

test('a package with a launcher links the bin to it, so its bundled Node runs', () => {
  const env = sandbox()
  try {
    const { dest } = install(env, '0.2.0', {
      build: dest => {
        stub(dest)
        mkdirSync(join(dest, 'bin'))
        writeFileSync(join(dest, 'bin', 'browser-relay'), '#!/bin/sh\n')
      },
    })
    assert.equal(readlinkSync(join(env.bin, 'browser-relay')), join(dest, 'bin', 'browser-relay'))
  } finally { env.cleanup() }
})

test('a linked versions directory is refused and left alone', () => {
  const env = sandbox()
  try {
    const outside = join(env.temp, 'outside')
    mkdirSync(join(outside, 'keep'), { recursive: true })
    mkdirSync(env.home, { recursive: true })
    symlinkSync(outside, join(env.home, 'versions'))
    assert.throws(() => install(env, 'a'), /is a link/)
    assert.deepEqual(readdirSync(outside), ['keep'])
  } finally { env.cleanup() }
})

test('an incomplete version is not reused', () => {
  const env = sandbox()
  try {
    install(env, 'a')
    mkdirSync(join(env.home, 'versions', 'b'))
    assert.throws(() => install(env, 'b'), /incomplete/)
    assert.equal(link(env, 'current'), join(env.home, 'versions', 'a'))
  } finally { env.cleanup() }
})

test('one install at a time', () => {
  const env = sandbox()
  try {
    mkdirSync(`${env.home}.lock`, { recursive: true })
    assert.throws(() => install(env, 'a'), /Another install is running/)
    assert.equal(existsSync(env.home), false)
    writeFileSync(join(`${env.home}.lock`, 'pid'), '999999')
    assert.throws(() => install(env, 'a'), /pid 999999\) stopped without finishing.*remove/)
    rmSync(`${env.home}.lock`, { recursive: true })
    // Two homes that share a bin directory take the same bin lock.
    mkdirSync(join(env.bin, '.browser-relay.lock'), { recursive: true })
    assert.throws(() => install({ ...env, home: join(env.temp, 'other') }, 'a'), /Another install is running/)
    assert.equal(existsSync(join(env.temp, 'other')), false)
  } finally { env.cleanup() }
})

test('a bin link that cannot be made leaves current as it was', () => {
  const env = sandbox()
  try {
    install(env, 'a')
    rmSync(env.bin, { recursive: true })
    writeFileSync(env.bin, 'not a directory')
    assert.throws(() => install(env, 'b'))
    assert.equal(link(env, 'current'), join(env.home, 'versions', 'a'))
  } finally { env.cleanup() }
})

test('a process list that fails does not fail the install', () => {
  const env = sandbox()
  try {
    const { stale } = install(env, 'a', { listProcesses: () => { throw new Error('no ps') } })
    assert.deepEqual(stale, [])
  } finally { env.cleanup() }
})

test('the release installer refuses a downgrade, unreadable versions and foreign commands', () => {
  const env = sandbox()
  const pkg = version => dest => stub(dest, version)
  try {
    refuseDowngrade(env.home, '0.1.0')
    install(env, '0.3.0', { build: pkg('0.3.0') })
    refuseDowngrade(env.home, '0.3.0')
    refuseDowngrade(env.home, '0.10.0')
    assert.throws(() => refuseDowngrade(env.home, '0.2.9'), /Refusing to downgrade/)
    writeFileSync(join(env.home, 'versions', '0.3.0', 'package.json'), '{"version":')
    assert.throws(() => refuseDowngrade(env.home, '0.4.0'), /Cannot read .*package.json\. Remove/)
    pkg('0.3.0')(join(env.home, 'versions', '0.3.0'))

    refuseForeign(env.home, env.bin)
    rmSync(join(env.bin, 'browser-relay'))
    symlinkSync('/opt/homebrew/bin/browser-relay', join(env.bin, 'browser-relay'))
    assert.throws(() => refuseForeign(env.home, env.bin), /belongs to another install/)
    rmSync(join(env.bin, 'browser-relay'))
    writeFileSync(join(env.bin, 'browser-relay'), '')
    assert.throws(() => refuseForeign(env.home, env.bin), /not a link/)
  } finally { env.cleanup() }
})

test('a home that is not a Browser Relay install is refused and nothing in it is removed', () => {
  const env = sandbox()
  try {
    // For example BROWSER_RELAY_HOME=~/.pyenv
    mkdirSync(join(env.home, 'versions', '3.12.1', 'bin'), { recursive: true })
    writeFileSync(join(env.home, 'version'), '3.12.1')
    assert.throws(() => install(env, 'a'), /not a Browser Relay install/)
    assert.deepEqual(readdirSync(join(env.home, 'versions')), ['3.12.1'])
    assert.deepEqual(readdirSync(join(env.temp, 'share')), ['browser-relay'])
    rmSync(join(env.home, 'versions'), { recursive: true })
    assert.throws(() => install(env, 'a'), /not a Browser Relay install/)
  } finally { env.cleanup() }
})

test('an install in use updates beside other files, which stay', () => {
  const env = sandbox()
  try {
    install(env, 'a')
    mkdirSync(join(env.home, 'uploads'))
    writeFileSync(join(env.home, 'uploads', 'cv.pdf'), 'cv')
    writeFileSync(join(env.home, '.DS_Store'), '')
    install(env, 'b')
    assert.equal(link(env, 'current'), join(env.home, 'versions', 'b'))
    assert.equal(readFileSync(join(env.home, 'uploads', 'cv.pdf'), 'utf8'), 'cv')
    assert.deepEqual(readdirSync(env.home).sort(), ['.DS_Store', 'current', 'previous', 'uploads', 'versions'])
    // A current link to a version that is gone proves nothing.
    rmSync(join(env.home, 'versions', 'b'), { recursive: true })
    assert.throws(() => install(env, 'c'), /not a Browser Relay install/)
  } finally { env.cleanup() }
})

test('nothing in versions/ is removed, nor a sibling staging directory', () => {
  const env = sandbox()
  try {
    install(env, 'a')
    mkdirSync(join(env.home, 'versions', 'notes'))
    writeFileSync(join(env.home, 'versions', 'notes', 'keep'), '')
    mkdirSync(`${env.home}.staging-c`)
    writeFileSync(join(`${env.home}.staging-c`, 'keep'), '')
    install(env, 'b')
    const { older } = install(env, 'c')
    assert.deepEqual(older, ['a'])
    assert.deepEqual(versions(env), ['a', 'b', 'c', 'notes'])
    assert.ok(existsSync(join(`${env.home}.staging-c`, 'keep')))
  } finally { env.cleanup() }
})

test('an installed command that does not run puts back every link, absent ones included', () => {
  const env = sandbox()
  try {
    assert.throws(() => install(env, 'a', { verify: broken }), /does not run/)
    for (const path of [join(env.home, 'current'), join(env.home, 'previous'), join(env.bin, 'browser-relay')]) assert.equal(lstat(path), undefined)
    assert.deepEqual(readdirSync(join(env.home, 'versions')), [])

    install(env, 'a')
    install(env, 'b')
    assert.throws(() => install(env, 'c', { verify: broken }), /does not run.*put back/)
    assert.equal(link(env, 'current'), join(env.home, 'versions', 'b'))
    assert.equal(link(env, 'previous'), join(env.home, 'versions', 'a'))
    assert.equal(readlinkSync(join(env.bin, 'browser-relay')), join(env.home, 'versions', 'b', 'dist', 'cli.js'))
    assert.deepEqual(versions(env), ['a', 'b'])
    assert.deepEqual(readdirSync(env.bin), ['browser-relay'])
  } finally { env.cleanup() }
})

test('a bin link counts as this install only when it runs one of its packages exactly', () => {
  const env = sandbox()
  try {
    install(env, '0.3.0', { build: dest => stub(dest, '0.3.0') })
    const binLink = join(env.bin, 'browser-relay')
    // foo leads elsewhere, so foo/.. is not the version directory.
    mkdirSync(join(env.temp, 'elsewhere', 'bin'), { recursive: true })
    symlinkSync(join(env.temp, 'elsewhere', 'bin'), join(env.home, 'versions', '0.3.0', 'foo'))
    for (const foreign of [join(env.home, 'other', 'cli.js'), join(env.home, 'versions', '0.3.0', 'evil'), `${env.home}-evil/dist/cli.js`, `${env.home}/versions/0.3.0/foo/../dist/cli.js`, 'cli.js']) {
      rmSync(binLink)
      symlinkSync(foreign, binLink)
      assert.throws(() => refuseForeign(env.home, env.bin), /belongs to another install/, foreign)
    }
    rmSync(binLink)
    symlinkSync(join(env.home, 'versions', '0.3.0', 'dist', 'cli.js'), binLink)
    refuseForeign(env.home, env.bin)
    rmSync(join(env.home, 'versions', '0.3.0', 'foo'))
    // A link to a version that is gone is still this install's.
    rmSync(binLink)
    symlinkSync(join(env.home, 'versions', 'missing', 'dist', 'cli.js'), binLink)
    refuseForeign(env.home, env.bin)
    rmSync(binLink)
    symlinkSync(join(env.home, 'versions', '0.3.0', 'dist', 'cli.js'), binLink)
    // Without current, the package the bin link runs still blocks a downgrade.
    rmSync(join(env.home, 'current'))
    assert.throws(() => refuseDowngrade(env.home, '0.2.0', env.bin), /from 0.3.0 to 0.2.0/)
    refuseDowngrade(env.home, '0.3.1', env.bin)
  } finally { env.cleanup() }
})

test('a release is checked against its own file list and executable bits', () => {
  const env = sandbox()
  try {
    const dir = join(env.temp, 'pkg')
    stub(dir, '0.4.0')
    mkdirSync(join(dir, 'bin'))
    for (const file of ['node', 'browser-relay', 'browser-relay-core', 'browser-relay-luau']) writeFileSync(join(dir, 'bin', file), '', { mode: 0o755 })
    const files = ['bin/node', 'bin/browser-relay', 'bin/browser-relay-core', 'bin/browser-relay-luau', 'dist/cli.js', 'dist/cdp.js']
    assert.throws(() => checkRelease(dir, '0.4.0', files), /missing dist\/cdp.js/)
    writeFileSync(join(dir, 'dist', 'cdp.js'), '')
    assert.throws(() => checkRelease(dir, '0.4.0', files), /cdp.js is not executable/)
    chmodSync(join(dir, 'dist', 'cdp.js'), 0o755)
    checkRelease(dir, '0.4.0', files)
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'browser-relay', version: '0.4.0', dependencies: { ws: '^8' } }))
    assert.throws(() => checkRelease(dir, '0.4.0', files), /missing the ws dependency/)
    mkdirSync(join(dir, 'node_modules', 'ws'), { recursive: true })
    writeFileSync(join(dir, 'node_modules', 'ws', 'package.json'), '{}')
    checkRelease(dir, '0.4.0', files)
    assert.throws(() => checkRelease(dir, '0.4.1', files), /does not hold 0.4.1/)
    chmodSync(join(dir, 'bin', 'browser-relay-core'), 0o644)
    assert.throws(() => checkRelease(dir, '0.4.0', files), /not executable/)
  } finally { env.cleanup() }
})

test('a source checkout is never taken for an install, nor a package.json that is a link', () => {
  const env = sandbox()
  try {
    stub(env.home)
    mkdirSync(join(env.home, '.git'))
    writeFileSync(join(env.home, 'cli.ts'), 'work in progress')
    assert.throws(() => install(env, 'a'), /not a Browser Relay install/)
    assert.equal(readFileSync(join(env.home, 'cli.ts'), 'utf8'), 'work in progress')
    assert.equal(existsSync(join(env.home, 'versions')), false)
    // Even with an empty versions/ added.
    mkdirSync(join(env.home, 'versions'))
    assert.throws(() => install(env, 'a'), /not a Browser Relay install/)
    assert.deepEqual(readdirSync(join(env.home, 'versions')), [])

    const other = sandbox()
    try {
      install(other, 'a')
      const real = join(other.temp, 'manifest.json')
      writeFileSync(real, JSON.stringify({ name: 'browser-relay' }))
      mkdirSync(join(other.home, 'versions', 'mine', 'dist'), { recursive: true })
      writeFileSync(join(other.home, 'versions', 'mine', 'dist', 'cli.js'), '')
      symlinkSync(real, join(other.home, 'versions', 'mine', 'package.json'))
      install(other, 'b')
      install(other, 'c')
      assert.deepEqual(versions(other), ['a', 'b', 'c', 'mine'])
    } finally { other.cleanup() }
  } finally { env.cleanup() }
})

test('a directory handed in to install is given back when the install fails', () => {
  const env = sandbox()
  try {
    const source = join(env.temp, 'checkout')
    stub(source)
    writeFileSync(join(source, 'notes.txt'), 'mine')
    assert.throws(() => install(env, 'a', {
      build: stage => renameSync(source, stage),
      restore: stage => renameSync(stage, source),
      check: () => { throw new Error('not a release') },
    }), /not a release/)
    assert.equal(readFileSync(join(source, 'notes.txt'), 'utf8'), 'mine')
  } finally { env.cleanup() }
})

test('files that happen to share a temporary name are left alone', () => {
  const env = sandbox()
  try {
    install(env, 'a')
    writeFileSync(join(env.bin, 'browser-relay.tmp'), 'keep')
    install(env, 'b')
    assert.equal(readFileSync(join(env.bin, 'browser-relay.tmp'), 'utf8'), 'keep')
    assert.deepEqual(readdirSync(env.bin).sort(), ['browser-relay', 'browser-relay.tmp'])
    assert.deepEqual(readdirSync(env.home).sort(), ['current', 'previous', 'versions'])
  } finally { env.cleanup() }
})

test('another product or a package whose dist leads elsewhere is not this install', () => {
  const env = sandbox()
  try {
    install(env, 'a')
    const binLink = join(env.bin, 'browser-relay')
    const other = join(env.home, 'versions', 'other')
    mkdirSync(join(other, 'dist'), { recursive: true })
    writeFileSync(join(other, 'dist', 'cli.js'), '')
    writeFileSync(join(other, 'package.json'), JSON.stringify({ name: 'other-product', version: '9.0.0' }))
    rmSync(binLink)
    symlinkSync(join(other, 'dist', 'cli.js'), binLink)
    assert.throws(() => refuseForeign(env.home, env.bin), /belongs to another install/)

    const outside = join(env.temp, 'outside')
    mkdirSync(outside)
    writeFileSync(join(outside, 'cli.js'), '')
    const sneaky = join(env.home, 'versions', 'sneaky')
    mkdirSync(join(sneaky, 'dist'), { recursive: true })
    writeFileSync(join(sneaky, 'dist', 'cli.js'), '')
    writeFileSync(join(sneaky, 'package.json'), JSON.stringify({ name: 'browser-relay', version: '0.1.0' }))
    mkdirSync(join(sneaky, 'bin'))
    symlinkSync(join(outside, 'cli.js'), join(sneaky, 'bin', 'browser-relay'))
    rmSync(binLink)
    symlinkSync(join(sneaky, 'bin', 'browser-relay'), binLink)
    assert.throws(() => refuseForeign(env.home, env.bin), /belongs to another install/)
  } finally { env.cleanup() }
})

test('without current, the version the bin link runs stays and still blocks a downgrade', () => {
  const env = sandbox()
  const pkg = version => dest => stub(dest, version)
  try {
    install(env, '0.1.0', { build: pkg('0.1.0') })
    install(env, '0.2.0', { build: pkg('0.2.0') })
    rmSync(join(env.home, 'current'))
    install(env, '0.3.0', { build: pkg('0.3.0') })
    assert.deepEqual(versions(env), ['0.1.0', '0.2.0', '0.3.0'])
    assert.equal(link(env, 'previous'), join(env.home, 'versions', '0.2.0'))
    rmSync(join(env.home, 'current'))
    assert.throws(() => refuseDowngrade(env.home, '0.2.5', join(env.temp, 'elsewhere')), /from 0.3.0 to 0.2.5/)
  } finally { env.cleanup() }
})

test('a flat install from before versions/ is refused and left as it is', () => {
  const env = sandbox()
  try {
    stub(env.home)
    writeFileSync(join(env.home, 'old-marker'), 'old')
    assert.throws(() => install(env, 'new'), /from before versions/)
    assert.deepEqual(readdirSync(env.home).sort(), [MARK, 'dist', 'old-marker', 'package.json'])
    assert.deepEqual(readdirSync(join(env.temp, 'share')), ['browser-relay'])
  } finally { env.cleanup() }
})

test('a failed install after the switch gives a handed-in directory back', () => {
  const env = sandbox()
  try {
    install(env, 'a')
    const source = join(env.temp, 'release')
    stub(source)
    writeFileSync(join(source, 'notes.txt'), 'mine')
    assert.throws(() => install(env, 'b', { verify: broken, build: stage => renameSync(source, stage), restore: stage => renameSync(stage, source) }))
    assert.equal(readFileSync(join(source, 'notes.txt'), 'utf8'), 'mine')
    assert.deepEqual(versions(env), ['a'])
    assert.equal(link(env, 'current'), join(env.home, 'versions', 'a'))
  } finally { env.cleanup() }
})

test('a file another tool puts at the bin path during the install is kept, and the install undone', () => {
  const env = sandbox()
  const binLink = join(env.bin, 'browser-relay')
  try {
    // No link yet: one made meanwhile is never replaced.
    assert.throws(() => install(env, 'a', { build: dest => { stub(dest); writeFileSync(binLink, 'theirs') } }), /changed while installing/)
    assert.equal(readFileSync(binLink, 'utf8'), 'theirs')
    assert.equal(lstat(join(env.home, 'current')), undefined)
    rmSync(binLink)

    install(env, 'a')
    assert.throws(() => install(env, 'b', { build: dest => { stub(dest); rmSync(binLink); writeFileSync(binLink, 'theirs') } }), /changed while installing.*put back/)
    assert.equal(readFileSync(binLink, 'utf8'), 'theirs')
    assert.equal(link(env, 'current'), join(env.home, 'versions', 'a'))
    assert.deepEqual(versions(env), ['a'])
  } finally { env.cleanup() }
})

test('current or previous leading outside this home is refused and left as it is', () => {
  const env = sandbox()
  try {
    install(env, 'a')
    install(env, 'b')
    for (const name of ['current', 'previous']) {
      const was = link(env, name)
      rmSync(join(env.home, name))
      symlinkSync(join(env.temp, 'elsewhere'), join(env.home, name))
      assert.throws(() => install(env, 'c'), /belongs to another install/)
      assert.equal(link(env, name), join(env.temp, 'elsewhere'))
      rmSync(join(env.home, name))
      symlinkSync(was, join(env.home, name))
    }
    assert.deepEqual(versions(env), ['a', 'b'])
  } finally { env.cleanup() }
})

test('a marked version whose version cannot be read blocks the release installer', () => {
  const env = sandbox()
  try {
    install(env, '0.3.0', { build: dest => stub(dest, '0.3.0') })
    const newer = join(env.home, 'versions', '0.9.0')
    mkdirSync(newer)
    writeFileSync(join(newer, MARK), '')
    assert.throws(() => refuseDowngrade(env.home, '0.4.0'), /Cannot read .*0\.9\.0.*Remove/)
    writeFileSync(join(newer, 'package.json'), JSON.stringify({ name: 'browser-relay', version: '0.9.0' }))
    assert.throws(() => refuseDowngrade(env.home, '0.4.0'), /from 0.9.0 to 0.4.0/)
  } finally { env.cleanup() }
})

test('undoing never replaces a file another tool put at a link after the switch', () => {
  const env = sandbox()
  const binLink = join(env.bin, 'browser-relay')
  try {
    install(env, 'a')
    const verify = () => { rmSync(binLink); writeFileSync(binLink, 'theirs'); throw new Error('does not run') }
    assert.throws(() => install(env, 'b', { verify }), /Could not undo everything.*changed after the switch/)
    assert.equal(readFileSync(binLink, 'utf8'), 'theirs')
    assert.equal(link(env, 'current'), join(env.home, 'versions', 'a'))
  } finally { env.cleanup() }
})

test('a version already installed must match the release file for file, dependencies included', () => {
  const env = sandbox()
  try {
    const [a, b] = [join(env.temp, 'a'), join(env.temp, 'b')]
    for (const dir of [a, b]) {
      mkdirSync(join(dir, 'bin'), { recursive: true })
      mkdirSync(join(dir, 'node_modules', 'dep'), { recursive: true })
      writeFileSync(join(dir, 'bin', 'core'), 'binary', { mode: 0o755 })
      writeFileSync(join(dir, 'node_modules', 'dep', 'package.json'), '{}')
      writeFileSync(join(dir, 'node_modules', 'dep', 'index.js'), 'module.exports = 1')
    }
    // A browser downloaded into the installed version is not in the release, and is fine.
    mkdirSync(join(a, 'bin', '160.0'))
    sameFiles(a, b)
    writeFileSync(join(a, 'bin', 'core'), '')
    assert.throws(() => sameFiles(a, b), /bin\/core differs from the release/)
    writeFileSync(join(a, 'bin', 'core'), 'binary')
    chmodSync(join(a, 'bin', 'core'), 0o644)
    assert.throws(() => sameFiles(a, b), /bin\/core differs from the release/)
    chmodSync(join(a, 'bin', 'core'), 0o755)
    rmSync(join(a, 'node_modules', 'dep', 'index.js'))
    assert.throws(() => sameFiles(a, b), /dep\/index.js differs from the release/)
  } finally { env.cleanup() }
})

test('links an earlier install wrote through a linked parent of home still count as this install', () => {
  const env = sandbox()
  try {
    // ~/.local/share is a link: links written with that spelling, then an install that
    // passes the physical path, as scripts/install.sh does.
    mkdirSync(join(env.temp, 'real'))
    symlinkSync(join(env.temp, 'real'), join(env.temp, 'share'))
    install(env, 'a')
    assert.ok(link(env, 'current').startsWith(join(env.temp, 'share') + '/'))
    const physical = { ...env, home: join(env.temp, 'real', 'browser-relay') }
    refuseForeign(physical.home, env.bin)
    const { dest } = install(physical, 'b')
    assert.equal(dest, join(physical.home, 'versions', 'b'))
    assert.equal(readlinkSync(join(physical.home, 'previous')), join(physical.home, 'versions', 'a'))
    // And the other way round.
    install(env, 'c')
    assert.equal(link(env, 'previous'), join(env.home, 'versions', 'b'))
    assert.equal(link(env, 'current'), join(env.home, 'versions', 'c'))
  } finally { env.cleanup() }
})

test('an older version that cannot be read is left out of the report, after a finished switch', { skip: process.getuid?.() === 0 }, () => {
  const env = sandbox()
  try {
    install(env, 'a')
    install(env, 'b')
    install(env, 'c')
    chmodSync(join(env.home, 'versions', 'a', 'dist'), 0)
    const { older } = install(env, 'd')
    assert.deepEqual(older, ['b'])
    assert.equal(link(env, 'current'), join(env.home, 'versions', 'd'))
  } finally {
    chmodSync(join(env.home, 'versions', 'a', 'dist'), 0o755)
    env.cleanup()
  }
})

test('stale processes are found under paths with spaces, and a malformed row is skipped', () => {
  const env = sandbox()
  env.home = join(env.temp, 'Application Support', 'browser-relay')
  try {
    install(env, 'a')
    const old = join(env.home, 'versions', 'a', 'dist', 'cli.js')
    const running = [
      '201',
      `202 ${join(env.home, 'versions', 'a', 'bin', 'node')} ${old} serve`,
      `203 /usr/bin/node ${old}`,
      `204 /opt/My Tools/node ${old}`,
      `205 node /elsewhere/other.js ${old}`,
      'garbage',
    ]
    assert.deepEqual(install(env, 'b', { listProcesses: () => running }).stale, [202, 203, 204])
  } finally { env.cleanup() }
})

test('the first switch to a version that enforces grants waits until every agent has one', () => {
  const env = sandbox()
  const asked = []
  const notReady = dir => { asked.push(dir); throw new Error('job-harness connected to work without a grant.') }
  try {
    // With no version in use, the account may still have sessions, from an
    // install moved away: the new version is asked too.
    assert.throws(() => install(env, 'a', { build: enforcing(), ready: notReady }), /job-harness connected/)
    assert.ok(!existsSync(join(env.home, 'current')))
    assert.equal(asked.length, 1)
    asked.length = 0
    install(env, 'a', { build: enforcing(), ready: () => {} })
    install(env, 'b', { ready: notReady })
    assert.deepEqual(asked, [])
    assert.throws(() => install(env, 'c', { build: enforcing(), ready: notReady }), /job-harness connected/)
    assert.equal(asked.length, 1)
    // Nothing changed: current still runs b, and no staging is left.
    assert.equal(link(env, 'current'), join(env.home, 'versions', 'b'))
    assert.deepEqual(versions(env), ['a', 'b'])
    assert.deepEqual(readdirSync(join(env.temp, 'share')), ['browser-relay'])
  } finally { env.cleanup() }
})

test('a ready account, an enforcing version in use or BROWSER_RELAY_ENFORCE_NOW switches', () => {
  const env = sandbox()
  const asked = []
  try {
    install(env, 'a')
    install(env, 'b', { build: enforcing(), ready: dir => asked.push(dir) })
    assert.equal(asked.length, 1)
    assert.equal(link(env, 'current'), join(env.home, 'versions', 'b'))
    // From one that enforces, nothing is asked.
    install(env, 'c', { build: enforcing(), ready: () => { throw new Error('asked') } })
    assert.equal(link(env, 'current'), join(env.home, 'versions', 'c'))
    install(env, 'd')
    process.env.BROWSER_RELAY_ENFORCE_NOW = '1'
    try {
      install(env, 'e', { build: enforcing(), ready: () => { throw new Error('asked') } })
    } finally { delete process.env.BROWSER_RELAY_ENFORCE_NOW }
    assert.equal(link(env, 'current'), join(env.home, 'versions', 'e'))
  } finally { env.cleanup() }
})

test('the new version itself says whether the account is ready, and what to run if not', () => {
  const env = sandbox()
  try {
    const say = (code, line) => `if (process.argv.slice(2).join(' ') === 'grants --ready') { console.log(${JSON.stringify(line)}); process.exit(${code}) }\n`
    const ready = join(env.temp, 'ready')
    enforcing(say(0, 'Every agent seen lately has a grant that covers it.'))(ready)
    readyToEnforce(ready)
    const not = join(env.temp, 'not')
    enforcing(say(3, 'Grant it: browser-relay grant --agent job-harness'))(not)
    assert.throws(() => readyToEnforce(not), e => /grant --agent job-harness/.test(e.message) && /Kept the Browser Relay in use/.test(e.message) && /BROWSER_RELAY_ENFORCE_NOW=1/.test(e.message))
    // One that cannot answer keeps the version in use too.
    const broken = join(env.temp, 'broken')
    enforcing('process.exit(1)\n')(broken)
    assert.throws(() => readyToEnforce(broken), /grants --ready did not run/)
  } finally { env.cleanup() }
})
