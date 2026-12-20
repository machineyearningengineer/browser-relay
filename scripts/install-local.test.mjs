import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { publish, refuseDowngrade, refuseForeign } from './install-local.mjs'

// A stub build writes the files the real package step produces; no npm or cargo runs.
const stub = dest => {
  mkdirSync(join(dest, 'dist'), { recursive: true })
  writeFileSync(join(dest, 'dist', 'cli.js'), '#!/usr/bin/env node\n')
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
  const pkg = version => dest => { stub(dest); writeFileSync(join(dest, 'package.json'), JSON.stringify({ version })) }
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
    writeFileSync(join(env.home, 'package.json'), JSON.stringify({ version: '0.5.0' }))
    assert.throws(() => refuseDowngrade(env.home, '0.4.0'), /from 0.5.0 to 0.4.0/)
  } finally { env.cleanup() }
})
