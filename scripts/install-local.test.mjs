import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { checkRelease, publish, refuseDowngrade, refuseForeign } from './install-local.mjs'

// A stub build writes the files the real package step produces; no npm or cargo runs.
const stub = (dest, version = '0.1.0') => {
  mkdirSync(join(dest, 'dist'), { recursive: true })
  writeFileSync(join(dest, 'dist', 'cli.js'), '#!/usr/bin/env node\n')
  writeFileSync(join(dest, 'package.json'), JSON.stringify({ name: 'browser-relay', version }))
}

function sandbox() {
  const temp = mkdtempSync(join(tmpdir(), 'relay-install-'))
  return { temp, home: join(temp, 'share', 'browser-relay'), bin: join(temp, 'bin'), cleanup: () => rmSync(temp, { recursive: true, force: true }) }
}

const install = (env, name, options = {}) => publish({ home: env.home, bin: env.bin, name, build: stub, listProcesses: () => [], ...options })
const versions = env => readdirSync(join(env.home, 'versions')).sort()
const link = (env, name) => readlinkSync(join(env.home, name))

test('one install points current, previous and the bin link at the new version', () => {
  const env = sandbox()
  try {
    const { dest } = install(env, '0.1.0-aaaaaaa')
    assert.equal(dest, join(env.home, 'versions', '0.1.0-aaaaaaa'))
    assert.equal(link(env, 'current'), dest)
    assert.equal(existsSync(join(env.home, 'previous')), false)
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

test('a third version prunes everything except the new and the previous one', () => {
  const env = sandbox()
  try {
    install(env, 'a')
    install(env, 'b')
    install(env, 'c')
    assert.deepEqual(versions(env), ['b', 'c'])
    assert.equal(link(env, 'current'), join(env.home, 'versions', 'c'))
    assert.equal(link(env, 'previous'), join(env.home, 'versions', 'b'))
  } finally { env.cleanup() }
})

test('a plain package directory is migrated to versions/legacy and becomes previous', () => {
  const env = sandbox()
  try {
    stub(env.home)
    writeFileSync(join(env.home, 'old-marker'), 'old')
    install(env, 'new')
    assert.deepEqual(versions(env), ['legacy', 'new'])
    assert.equal(readFileSync(join(env.home, 'versions', 'legacy', 'old-marker'), 'utf8'), 'old')
    assert.equal(link(env, 'previous'), join(env.home, 'versions', 'legacy'))
    assert.equal(link(env, 'current'), join(env.home, 'versions', 'new'))
    assert.equal(existsSync(join(env.home, 'dist')), false)
    install(env, 'newer')
    assert.deepEqual(versions(env), ['new', 'newer'])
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

test('reports processes started before the update, without touching them', () => {
  const env = sandbox()
  try {
    install(env, 'a')
    const running = [
      `101 node ${join(env.home, 'versions', 'a', 'dist', 'cli.js')} serve`,
      `102 node ${join(env.home, 'current', 'dist', 'cli.js')} serve`,
      `103 node ${join(env.bin, 'browser-relay')} serve`,
      `104 node ${join(env.home, 'versions', 'b', 'dist', 'cli.js')} serve`,
      '105 node /elsewhere/other.js',
    ]
    const { stale } = install(env, 'b', { listProcesses: () => running })
    assert.deepEqual(stale, running.slice(0, 3))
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

test('a linked versions directory is refused before anything is pruned', () => {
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
    assert.throws(() => refuseDowngrade(env.home, '0.4.0'), /Cannot read the installed version/)

    refuseForeign(env.home, env.bin)
    rmSync(join(env.bin, 'browser-relay'))
    symlinkSync('/opt/homebrew/bin/browser-relay', join(env.bin, 'browser-relay'))
    assert.throws(() => refuseForeign(env.home, env.bin), /belongs to another install/)
    rmSync(join(env.bin, 'browser-relay'))
    writeFileSync(join(env.bin, 'browser-relay'), '')
    assert.throws(() => refuseForeign(env.home, env.bin), /not a link/)
  } finally { env.cleanup() }
})

test('a legacy flat install is checked for downgrade too', () => {
  const env = sandbox()
  try {
    stub(env.home)
    writeFileSync(join(env.home, 'package.json'), JSON.stringify({ name: 'browser-relay', version: '0.5.0' }))
    assert.throws(() => refuseDowngrade(env.home, '0.4.0'), /from 0.5.0 to 0.4.0/)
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

test('pruning removes only Browser Relay packages and never a sibling staging directory', () => {
  const env = sandbox()
  try {
    install(env, 'a')
    mkdirSync(join(env.home, 'versions', 'notes'))
    writeFileSync(join(env.home, 'versions', 'notes', 'keep'), '')
    mkdirSync(`${env.home}.staging-c`)
    writeFileSync(join(`${env.home}.staging-c`, 'keep'), '')
    install(env, 'b')
    install(env, 'c')
    assert.deepEqual(versions(env), ['b', 'c', 'notes'])
    assert.ok(existsSync(join(`${env.home}.staging-c`, 'keep')))
  } finally { env.cleanup() }
})

test('a legacy install survives a bin directory that refuses the link, and a retry keeps it', () => {
  const env = sandbox()
  try {
    stub(env.home)
    writeFileSync(join(env.home, 'old-marker'), 'old')
    writeFileSync(env.bin, 'not a directory')
    assert.throws(() => install(env, 'new'))
    assert.equal(readFileSync(join(env.home, 'old-marker'), 'utf8'), 'old')
    assert.equal(existsSync(join(env.home, 'versions')), false)
    assert.deepEqual(readdirSync(join(env.temp, 'share')), ['browser-relay'])
    rmSync(env.bin)
    // Fails after the migration, when the bin link replaces a directory: the migration is undone.
    mkdirSync(join(env.bin, 'browser-relay', 'x'), { recursive: true })
    assert.throws(() => install(env, 'new'))
    assert.equal(readFileSync(join(env.home, 'old-marker'), 'utf8'), 'old')
    assert.deepEqual(readdirSync(env.home).sort(), ['dist', 'old-marker', 'package.json'])
    assert.deepEqual(readdirSync(join(env.temp, 'share')), ['browser-relay'])
    rmSync(join(env.bin, 'browser-relay'), { recursive: true })
    install(env, 'new')
    assert.equal(readFileSync(join(env.home, 'versions', 'legacy', 'old-marker'), 'utf8'), 'old')
    assert.equal(link(env, 'previous'), join(env.home, 'versions', 'legacy'))
  } finally { env.cleanup() }
})

test('a failed link switch puts back every link, absent ones included', () => {
  const env = sandbox()
  try {
    // First install: the bin link cannot replace a directory, so current must not appear.
    mkdirSync(join(env.bin, 'browser-relay', 'x'), { recursive: true })
    assert.throws(() => install(env, 'a'))
    assert.equal(existsSync(join(env.home, 'current')), false)
    assert.deepEqual(readdirSync(join(env.home, 'versions')), [])
    rmSync(join(env.bin, 'browser-relay'), { recursive: true })

    install(env, 'a')
    install(env, 'b')
    rmSync(join(env.bin, 'browser-relay'))
    mkdirSync(join(env.bin, 'browser-relay', 'x'), { recursive: true })
    assert.throws(() => install(env, 'c'))
    assert.equal(link(env, 'current'), join(env.home, 'versions', 'b'))
    assert.equal(link(env, 'previous'), join(env.home, 'versions', 'a'))
    assert.deepEqual(versions(env), ['a', 'b'])
  } finally { env.cleanup() }
})

test('a bin link counts as this install only when it runs one of its packages exactly', () => {
  const env = sandbox()
  try {
    install(env, '0.3.0', { build: dest => stub(dest, '0.3.0') })
    const binLink = join(env.bin, 'browser-relay')
    for (const foreign of [join(env.home, 'other', 'cli.js'), join(env.home, 'versions', '0.3.0', 'evil'), `${env.home}-evil/dist/cli.js`, join(env.home, 'versions', 'missing', 'dist', 'cli.js')]) {
      rmSync(binLink)
      symlinkSync(foreign, binLink)
      assert.throws(() => refuseForeign(env.home, env.bin), /belongs to another install/, foreign)
    }
    rmSync(binLink)
    symlinkSync(join(env.home, 'versions', '0.3.0', 'dist', 'cli.js'), binLink)
    refuseForeign(env.home, env.bin)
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
    for (const file of ['node', 'browser-relay', 'browser-relay-core']) writeFileSync(join(dir, 'bin', file), '', { mode: 0o755 })
    const files = ['bin/node', 'bin/browser-relay', 'bin/browser-relay-core', 'dist/cli.js', 'dist/cdp.js']
    assert.throws(() => checkRelease(dir, '0.4.0', files), /missing dist\/cdp.js/)
    writeFileSync(join(dir, 'dist', 'cdp.js'), '')
    checkRelease(dir, '0.4.0', files)
    assert.throws(() => checkRelease(dir, '0.4.1', files), /does not hold 0.4.1/)
    chmodSync(join(dir, 'bin', 'browser-relay-core'), 0o644)
    assert.throws(() => checkRelease(dir, '0.4.0', files), /not executable/)
  } finally { env.cleanup() }
})
