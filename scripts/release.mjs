#!/usr/bin/env node
/**
 * Release helper: bump the version, run every gate, pack, tag, push, and
 * publish to npm — refusing to continue when a gate fails.
 *
 * Usage:
 *   node scripts/release.mjs patch|minor|major [--dry-run] [--notes "text"]
 *
 * Steps: tests → verify → build → `npm version` (no git tag yet) → pack →
 * git commit + tag → push branch and tag → `npm publish`. The script stops at
 * the first failure so a half-released version cannot land.
 *
 * @module dsh-agent-control-center/scripts/release
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const NPM_REGISTRY = 'https://registry.npmjs.org'

/**
 * @param {string} command
 * @param {readonly string[]} args
 * @param {{ capture?: boolean }} [options]
 * @returns {string}
 */
function run(command, args, options = {}) {
  const stdio = options.capture === true ? 'pipe' : 'inherit'
  const result = execFileSync(command, args, { cwd: ROOT, stdio, encoding: 'utf8' })
  return typeof result === 'string' ? result.trim() : ''
}

/** @param {string} message */
function fail(message) {
  process.stderr.write(`release: ${message}\n`)
  process.exit(1)
}

const argv = process.argv.slice(2)
const bump = argv.find((argument) => ['patch', 'minor', 'major'].includes(argument))
const dryRun = argv.includes('--dry-run')
const notesIndex = argv.indexOf('--notes')
const notes = notesIndex === -1 ? '' : (argv[notesIndex + 1] ?? '')
if (bump === undefined) fail('usage: node scripts/release.mjs patch|minor|major [--dry-run] [--notes "text"]')

const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
process.stdout.write(`release: ${pkg.name} ${pkg.version} -> ${bump}${dryRun ? ' (dry run)' : ''}\n`)

/** @param {string} label @param {string} command @param {string[]} args */
function gate(label, command, args) {
  process.stdout.write(`release: ${label} …\n`)
  try {
    run(command, args)
  } catch {
    fail(`${label} failed; nothing was published`)
  }
}

gate('build client bundle', process.execPath, ['scripts/build-client.mjs'])
gate('full test suite', process.execPath, ['--test'])
gate('contract gate', process.execPath, ['scripts/verify.mjs'])

if (dryRun) {
  process.stdout.write('release: dry run complete (no version bump, no push, no publish)\n')
  process.exit(0)
}

const nextVersion = run('npm', ['version', bump, '--no-git-tag-version']).replace(/^v/, '')
process.stdout.write(`release: version ${nextVersion}\n`)

// index.js carries its own VERSION literal for /health; keep it in lockstep.
const indexPath = path.join(ROOT, 'index.js')
const indexSource = readFileSync(indexPath, 'utf8')
const nextIndex = indexSource.replace(/export const VERSION = '[^']+'/, `export const VERSION = '${nextVersion}'`)
if (nextIndex === indexSource) fail('index.js VERSION literal not found; bump it by hand')
writeFileSync(indexPath, nextIndex, 'utf8')
gate('rebuild client after version bump', process.execPath, ['scripts/build-client.mjs'])
gate('version-sync verify', process.execPath, ['scripts/verify.mjs'])

const packed = run('npm', ['pack', '--silent'])
const tarball = packed.split('\n').filter(Boolean).pop()
if (tarball === undefined) fail('npm pack produced no file')

run('git', ['add', '-A'])
run('git', ['commit', '-m', `release: v${nextVersion}${notes.length > 0 ? `\n\n${notes}` : ''}`])
run('git', ['tag', '-a', `v${nextVersion}`, '-m', `v${nextVersion}`])
run('git', ['push', 'origin', 'HEAD', '--tags'])
run('npm', ['publish', '--registry', NPM_REGISTRY])
process.stdout.write(`release: published ${pkg.name}@${nextVersion} (${tarball})\n`)
