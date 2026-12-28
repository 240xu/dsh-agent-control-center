/**
 * Storage and persistence boundary tests: serialized read-modify-write, corrupt
 * document quarantine, version gates, backup retention, the append-only audit
 * ledger (bounds + redaction), template CRUD, atomic-write failure behaviour,
 * and the filesystem path fence.
 *
 * Everything is real: real files under a temporary home, the real store and the
 * real atomic primitives.
 */
import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, stat, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import {
  exists,
  listDirSafe,
  readJsonSafe,
  readTextSafe,
  realpathSafe,
  statSafe,
  writeFileAtomic,
  writeJsonAtomic,
} from '../lib/core/atomic.js'
import { createPathFence, isInside } from '../lib/core/paths.js'
import { backupKey, createStore, slug } from '../lib/core/store.js'
import { sha256Hex } from '../lib/core/util.js'
import { makeTempHome } from './helpers.mjs'

const AUDIT_MAX_BYTES = 4 * 1024 * 1024

/** Store rooted in a fresh temp home; layout is created by the caller or not. */
async function makeStore(t, { maxBackups = 20, layout = true } = {}) {
  const home = await makeTempHome(t)
  const store = createStore({ root: path.join(home, 'acc'), maxBackups })
  if (layout) await store.ensureLayout()
  return { home, store }
}

async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'))
}

/** Directory entries matching a suffix/pattern. */
async function entriesMatching(dir, pattern) {
  const names = await readdir(dir).catch(() => [])
  return names.filter((name) => pattern.test(name))
}

// ---------------------------------------------------------------------------
// Serialized state
// ---------------------------------------------------------------------------

test('store: twenty concurrent state updates lose no increment', async (t) => {
  const { store } = await makeStore(t)
  await Promise.all(
    Array.from({ length: 20 }, () =>
      store.updateState((state) => {
        const agents = /** @type {Record<string, any>} */ (state.agents)
        agents.counter = (agents.counter ?? 0) + 1
        return state
      }),
    ),
  )
  const state = await store.readState()
  assert.equal(/** @type {Record<string, any>} */ (state.agents).counter, 20)
  assert.equal(state.version, 1)
  // The document on disk is valid JSON, not interleaved writes.
  const onDisk = await readJson(store.paths.state)
  assert.equal(onDisk.version, 1)
  assert.equal(onDisk.agents.counter, 20)
})

test('store: updateState persists exactly the document the mutator returns', async (t) => {
  const { store } = await makeStore(t)
  // Both documented forms persist: mutating the draft in place (the `void`
  // return shape) and returning a replacement document.
  await store.updateState((state) => {
    state.custom = 'in-place'
  })
  assert.equal((await store.readState()).custom, 'in-place', 'a void mutator must not discard its edit')
  const replacement = await store.updateState(() => ({ custom: 'replaced' }))
  assert.equal((await store.readState()).custom, 'replaced', 'a returned document replaces the stored one')
  assert.equal(replacement.custom, 'replaced')
})

test('store: a failed locked operation does not poison the queue', async (t) => {
  const { store } = await makeStore(t)
  await assert.rejects(
    () =>
      store.withLock('state', async () => {
        throw new Error('locked operation failed')
      }),
    /locked operation failed/,
  )
  // The same kind still runs afterwards, in call order.
  const order = []
  await store.withLock('state', async () => {
    order.push('after-failure')
  })
  await store.updateState((state) => {
    state.recovered = true
    return state
  })
  assert.deepEqual(order, ['after-failure'])
  assert.equal((await store.readState()).recovered, true)
  // A failing state update leaves the previous document readable.
  await assert.rejects(() =>
    store.updateState(() => {
      throw new Error('mutator exploded')
    }),
  )
  assert.equal((await store.readState()).recovered, true)
})

// ---------------------------------------------------------------------------
// Corrupt documents and version gates
// ---------------------------------------------------------------------------

test('store: a corrupt state.json is quarantined once and the next write succeeds', async (t) => {
  const { store } = await makeStore(t)
  await writeFile(store.paths.state, '{ not json at all', 'utf8')

  const state = await store.updateState((current) => {
    current.marker = 'after-corrupt'
    return current
  })
  assert.equal(state.marker, 'after-corrupt')
  assert.equal(state.version, 1)
  assert.equal((await readJson(store.paths.state)).marker, 'after-corrupt')

  const quarantined = await entriesMatching(store.root, /^state\.json\.corrupt\./)
  assert.equal(quarantined.length, 1, 'the corrupt document is preserved, not deleted')
  assert.equal(await readFile(path.join(store.root, quarantined[0]), 'utf8'), '{ not json at all')

  // Reading again must not quarantine again.
  await store.readState()
  assert.equal((await entriesMatching(store.root, /^state\.json\.corrupt\./)).length, 1)
})

test('store: a corrupt ledger is quarantined and the ledger can be rewritten', async (t) => {
  const { store } = await makeStore(t)
  await writeFile(store.paths.ledger, '[[[', 'utf8')
  const ledger = await store.updateLedger((current) => {
    current.days = { '2026-11-28': { calls: 1 } }
    return current
  })
  assert.equal(ledger.version, 1)
  assert.equal(ledger.days['2026-11-28'].calls, 1)
  assert.equal((await entriesMatching(store.root, /^usage-ledger\.json\.corrupt\./)).length, 1)
})

test('store: unknown higher document versions switch to read-only failure, never overwrite', async (t) => {
  const { store } = await makeStore(t)
  await writeFile(store.paths.state, JSON.stringify({ version: 2, marker: 'future' }), 'utf8')
  const stateError = await store.readState().then(
    () => assert.fail('higher state version must not be read as current'),
    (error) => error,
  )
  assert.equal(stateError.code, 'not_supported')
  assert.equal(stateError.status, 501)
  assert.equal(await readFile(store.paths.state, 'utf8'), JSON.stringify({ version: 2, marker: 'future' }))
  await assert.rejects(
    () => store.updateState((state) => state),
    (error) => error.status === 501,
  )

  await writeFile(store.paths.ledger, JSON.stringify({ version: 3 }), 'utf8')
  await assert.rejects(
    () => store.readLedger(),
    (error) => error.code === 'not_supported' && error.status === 501,
  )
  assert.equal(await readFile(store.paths.ledger, 'utf8'), JSON.stringify({ version: 3 }))
})

test('store: version 0 and non-object documents normalise to the current version', async (t) => {
  const { store } = await makeStore(t)
  for (const document of [{ version: 0, settings: { maxBackups: 9 }, extra: 'kept' }, { version: -1 }]) {
    await writeFile(store.paths.state, JSON.stringify(document), 'utf8')
    const state = await store.readState()
    assert.equal(state.version, 1)
    assert.equal(state.createdAt !== undefined, true)
  }
  // Unknown fields survive, malformed branches fall back to defaults.
  await writeFile(store.paths.state, JSON.stringify({ version: 0, settings: { maxBackups: 9 }, agents: 'bad', extra: 'kept' }), 'utf8')
  const merged = await store.readState()
  assert.equal(merged.settings.maxBackups, undefined, 'legacy non-functional defaults are stripped on read')
  assert.equal(merged.extra, 'kept')
  assert.equal(merged.agents.ignoredIssues, undefined)

  for (const raw of ['null', '[]', '"text"', '42']) {
    await writeFile(store.paths.state, raw, 'utf8')
    const state = await store.readState()
    assert.equal(state.version, 1, `state ${raw}`)
  }

  // The write path always stamps the current version, whatever the mutator did.
  await store.updateState((state) => {
    state.version = 99
    return state
  })
  assert.equal((await store.readState()).version, 1)
})

// ---------------------------------------------------------------------------
// Backups
// ---------------------------------------------------------------------------

test('store: backup retention keeps the newest documents and prunes their metadata', async (t) => {
  const { home, store } = await makeStore(t, { maxBackups: 2 })
  const file = path.join(home, 'project', 'AGENTS.md')
  const names = []
  for (const content of ['one', 'two', 'three', 'four', 'five']) {
    names.push((await store.addBackup({ filePath: file, content, hash: sha256Hex(content) })).name)
  }
  const listed = await store.listBackups(file)
  assert.equal(listed.length, 2)
  assert.deepEqual(listed.map((entry) => entry.name).sort(), names.slice(-2).sort())
  assert.equal(await store.countBackups(), 2)

  const dir = path.dirname(path.join(store.paths.backups, backupKey(file), 'x'))
  const documents = await entriesMatching(dir, /\.md$/)
  const metadata = await entriesMatching(dir, /\.md\.meta\.json$/)
  assert.equal(documents.length, 2)
  assert.equal(metadata.length, 2, 'evicted backups must not leave orphan metadata')
  const newest = await store.readBackup(file, listed[0].name)
  assert.equal(newest.text, 'five')
  assert.equal(newest.hash, sha256Hex('five'))
})

test('store: maxBackups below one is clamped to a single retained backup', async (t) => {
  const home = await makeTempHome(t)
  for (const maxBackups of [0, -5]) {
    const store = createStore({ root: path.join(home, `acc-${maxBackups}`), maxBackups })
    await store.ensureLayout()
    const file = path.join(home, 'AGENTS.md')
    for (const content of ['a', 'b', 'c']) await store.addBackup({ filePath: file, content, hash: 'h' })
    const listed = await store.listBackups(file)
    assert.equal(listed.length, 1, `maxBackups=${maxBackups}`)
    assert.equal((await store.readBackup(file, listed[0].name)).text, 'c')
  }
})

test('store: backup names are unique under rapid writes and metadata is complete', async (t) => {
  const { home, store } = await makeStore(t, { maxBackups: 50 })
  const file = path.join(home, 'project', 'AGENTS.md')
  const created = []
  for (let index = 0; index < 8; index += 1) {
    created.push(
      await store.addBackup({ filePath: file, content: `body-${index}`, hash: `hash-${index}`, note: `note-${index}` }),
    )
  }
  const names = created.map((entry) => entry.name)
  assert.equal(new Set(names).size, 8, 'same-millisecond writes must not overwrite each other')
  for (const name of names) assert.match(name, /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z(-\d+)?\.md$/)

  const listed = await store.listBackups(file)
  assert.equal(listed.length, 8)
  const bytesByName = new Map(names.map((name, index) => [name, Buffer.byteLength(`body-${index}`)]))
  for (const entry of listed) {
    assert.equal(entry.bytes, bytesByName.get(entry.name), `${entry.name}: byte size`)
    assert.match(entry.hash, /^hash-\d$/)
    assert.equal(entry.createdAt.includes('T'), true)
    assert.match(entry.note, /^note-\d$/)
  }
  const first = listed.find((entry) => entry.name === names[0])
  assert.equal(first.hash, 'hash-0')
  assert.equal(first.note, 'note-0')
  assert.equal(first.bytes, Buffer.byteLength('body-0'))
})

test('store: reading a backup rejects traversal names and reports a missing file', async (t) => {
  const { home, store } = await makeStore(t)
  const file = path.join(home, 'AGENTS.md')
  await store.addBackup({ filePath: file, content: 'x', hash: 'h' })

  for (const name of ['../escape.md', 'sub/name.md', 'name.txt', '', 'name.md.bak', '..', 'a b.md']) {
    await assert.rejects(
      () => store.readBackup(file, name),
      (error) => error.code === 'bad_request' && error.status === 400,
      `name ${JSON.stringify(name)}`,
    )
  }
  await assert.rejects(
    () => store.readBackup(file, '2000-01-01T00-00-00-000Z.md'),
    (error) => error.code === 'not_ready' && error.status === 503,
  )
  await assert.rejects(
    () => store.readBackup(file, undefined),
    (error) => error.status === 400,
  )
})

test('store: backups are isolated per source file and counted across all files', async (t) => {
  const { home, store } = await makeStore(t, { maxBackups: 5 })
  const first = path.join(home, 'a', 'AGENTS.md')
  const second = path.join(home, 'b', 'AGENTS.md')
  assert.notEqual(backupKey(first), backupKey(second), 'same basename in different directories is a different key')
  assert.equal(backupKey(first), backupKey(path.join(home, 'a', 'AGENTS.md')), 'the key is stable')

  await store.addBackup({ filePath: first, content: 'a1', hash: 'a1' })
  await store.addBackup({ filePath: second, content: 'b1', hash: 'b1' })
  await store.addBackup({ filePath: second, content: 'b2', hash: 'b2' })
  assert.equal((await store.listBackups(first)).length, 1)
  assert.equal((await store.listBackups(second)).length, 2)
  assert.equal(await store.countBackups(), 3)
})

// ---------------------------------------------------------------------------
// Audit ledger
// ---------------------------------------------------------------------------

test('store: audit appends bounded, redacted JSONL records that never carry file contents', async (t) => {
  const { store } = await makeStore(t)
  const target = path.join(store.root, 'AGENTS.md')
  await store.audit({ op: 'save', target, result: 'ok', detail: 'hash=abcd' })
  await store.audit({ op: 'o'.repeat(200), target: 'p'.repeat(400), result: 'r'.repeat(100), detail: 'z'.repeat(400) })
  await store.audit({ op: 'credential', target: 'sk_abcdefgh12345678', result: 'ok', detail: 'Bearer abcdefgh12345678 and deadbeefdeadbeefdeadbeefdeadbeef' })

  const text = await readFile(store.paths.audit, 'utf8')
  const lines = text.trim().split('\n')
  assert.equal(lines.length, 3)
  const records = lines.map((line) => JSON.parse(line))
  assert.equal(records[0].op, 'save')
  assert.equal(records[0].target, target)
  assert.equal(new Date(records[0].ts).toISOString(), records[0].ts)
  assert.equal(records[1].op.length, 80, 'op is bounded to 80 chars')
  assert.equal(records[1].target.length, 300, 'target is bounded to 300 chars')
  assert.equal(records[1].result.length, 40, 'result is bounded to 40 chars')
  assert.equal(records[1].detail.length, 200, 'detail is bounded to 200 chars')

  // Credential-shaped strings are redacted in both optional fields.
  assert.equal(text.includes('sk_abcdefgh12345678'), false)
  assert.equal(text.includes('Bearer abcdefgh12345678'), false)
  assert.equal(text.includes('deadbeefdeadbeefdeadbeefdeadbeef'), false)
  assert.equal(records[2].target, '[redacted]')

  // Contents are never stored: only op/target/result/detail keys exist.
  for (const record of records) {
    assert.deepEqual(Object.keys(record).sort(), ['op', 'result', 'target', 'ts', 'detail'].filter((key) => record[key] !== undefined).sort())
  }
  assert.equal((await stat(store.paths.audit)).mode & 0o777, 0o600)
})

test('store: audit redacts every api-key prefix the host actually uses', async (t) => {
  const { store } = await makeStore(t)
  const secret = 'sk-abcdefghijklmnopqrstuvwxyz012345'
  await store.audit({ op: 'diagnostics.fix', target: '/tmp/x', result: 'failed', detail: `provider error with key ${secret}` })
  const text = await readFile(store.paths.audit, 'utf8')
  assert.equal(text.includes(secret), false, 'a DeepSeek-style sk- key must not reach the audit log')
})

test('store: audit rotates once the log passes 4 MiB, keeping the newest trail', async (t) => {
  const { store } = await makeStore(t)
  // Exactly at the cap: no rotation yet, the record is appended.
  await writeFile(store.paths.audit, 'x'.repeat(AUDIT_MAX_BYTES), 'utf8')
  await store.audit({ op: 'at-cap', result: 'ok' })
  const atCap = await stat(store.paths.audit)
  assert.ok(atCap.size > AUDIT_MAX_BYTES, 'a log at exactly the cap is appended to, not rotated')

  // Now over the cap: the next append rotates first, leaving one fresh record.
  await store.audit({ op: 'over-cap', result: 'ok' })
  const rotated = await stat(store.paths.audit)
  assert.ok(rotated.size < 1024, 'rotation drops the old trail')
  const lines = (await readFile(store.paths.audit, 'utf8')).trim().split('\n')
  assert.equal(lines.length, 1)
  assert.equal(JSON.parse(lines[0]).op, 'over-cap')
})

// ---------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------

test('store: templates round-trip, overwrite and delete inside the plugin directory', async (t) => {
  const { store } = await makeStore(t)
  await store.writeTemplate('alpha', { version: 1, body: 'a' })
  await store.writeTemplate('beta', { version: 1, body: 'b' })
  assert.deepEqual((await store.listTemplateFiles()).map((entry) => entry.name), ['alpha', 'beta'])
  assert.deepEqual((await store.readTemplate('alpha')).document, { version: 1, body: 'a' })

  await store.writeTemplate('alpha', { version: 2, body: 'a2' })
  assert.deepEqual((await store.readTemplate('alpha')).document, { version: 2, body: 'a2' })

  await store.deleteTemplate('alpha')
  assert.deepEqual((await store.listTemplateFiles()).map((entry) => entry.name), ['beta'])
  await assert.rejects(
    () => store.readTemplate('alpha'),
    (error) => error.code === 'not_ready' && error.status === 503,
  )
  // Deleting a missing template is idempotent.
  await store.deleteTemplate('alpha')
})

test('store: template names reject traversal and length overflows but stay inside the directory', async (t) => {
  const { store } = await makeStore(t)
  for (const name of ['', '../escape', 'a/b', 'a b', '中文', 'x'.repeat(81)]) {
    await assert.rejects(
      () => store.writeTemplate(name, { version: 1 }),
      (error) => error.code === 'bad_request' && error.status === 400,
      `name ${JSON.stringify(name)}`,
    )
    await assert.rejects(() => store.readTemplate(name), (error) => error.status === 400)
    await assert.rejects(() => store.deleteTemplate(name), (error) => error.status === 400)
  }
  assert.equal((await store.listTemplateFiles()).length, 0)

  // `..` matches the allow-list but the appended extension keeps it in place.
  await store.writeTemplate('..', { version: 1, body: 'dots' })
  const dotted = path.join(store.paths.templates, '...json')
  assert.equal(await exists(dotted), true)
  assert.equal(isInside(store.paths.templates, dotted), true)
  assert.deepEqual((await store.readTemplate('..')).document, { version: 1, body: 'dots' })

  // Boundary length 80 is accepted.
  const longName = 'n'.repeat(80)
  await store.writeTemplate(longName, { version: 1 })
  assert.equal((await store.readTemplate(longName)).name, longName)
})

test('store: template files are written atomically with private modes', async (t) => {
  const { store } = await makeStore(t)
  await store.writeTemplate('atomic', { version: 1 })
  const file = path.join(store.paths.templates, 'atomic.json')
  assert.equal((await stat(file)).mode & 0o777, 0o600)
  const raw = await readFile(file, 'utf8')
  assert.equal(raw.endsWith('\n'), true)
  assert.deepEqual(JSON.parse(raw), { version: 1 })
  assert.deepEqual(await entriesMatching(store.paths.templates, /\.tmp\./), [], 'no temporary residue')
})

// ---------------------------------------------------------------------------
// Atomic primitives
// ---------------------------------------------------------------------------

test('store: a failing rename leaves neither a temporary file nor a half-written target', async (t) => {
  const { home } = await makeStore(t)
  const workDir = path.join(home, 'atomic')
  await mkdir(workDir)

  // A directory target makes rename() fail (EISDIR) after the temp file is written.
  const directoryTarget = path.join(workDir, 'target')
  await mkdir(directoryTarget)
  await assert.rejects(() => writeFileAtomic(directoryTarget, 'payload'), (error) => error.code === 'EISDIR')
  assert.deepEqual(await entriesMatching(workDir, /\.tmp\./), [], 'the temp file is removed on failure')
  assert.equal((await stat(directoryTarget)).isDirectory(), true, 'the original target is untouched')
  await assert.rejects(() => writeJsonAtomic(directoryTarget, { a: 1 }), (error) => error.code === 'EISDIR')
  assert.deepEqual(await entriesMatching(workDir, /\.tmp\./), [])

  // A file where a directory is needed fails before any temp file exists.
  const fileAsDirectory = path.join(workDir, 'plain')
  await writeFile(fileAsDirectory, 'i am a file', 'utf8')
  await assert.rejects(() => writeFileAtomic(path.join(fileAsDirectory, 'child'), 'x'))
  assert.equal(await readFile(fileAsDirectory, 'utf8'), 'i am a file')
  assert.deepEqual(await entriesMatching(workDir, /\.tmp\./), [])
})

test('store: atomic writes create parents, honour modes and replace content whole', async (t) => {
  const { home } = await makeStore(t)
  const nested = path.join(home, 'deep', 'deeper', 'file.txt')
  await writeFileAtomic(nested, 'first', { mode: 0o600 })
  assert.equal(await readFile(nested, 'utf8'), 'first')
  assert.equal((await stat(nested)).mode & 0o777, 0o600)
  assert.deepEqual(await entriesMatching(path.dirname(nested), /\.tmp\./), [])

  await writeFileAtomic(nested, 'second', { mode: 0o644 })
  assert.equal(await readFile(nested, 'utf8'), 'second')
  assert.equal((await stat(nested)).mode & 0o777, 0o644)

  const jsonFile = path.join(home, 'deep', 'document.json')
  await writeJsonAtomic(jsonFile, { nested: { value: [1, 2] } })
  const raw = await readFile(jsonFile, 'utf8')
  assert.equal(raw, `${JSON.stringify({ nested: { value: [1, 2] } }, null, 2)}\n`)
  assert.deepEqual(await entriesMatching(path.dirname(jsonFile), /\.tmp\./), [])
})

test('store: ensureLayout is idempotent and creates private directories', async (t) => {
  const home = await makeTempHome(t)
  const store = createStore({ root: path.join(home, 'acc') })
  await store.ensureLayout()
  await store.ensureLayout()

  for (const dir of [store.root, store.paths.backups, store.paths.templates, store.paths.cache, store.paths.tmp]) {
    assert.equal((await stat(dir)).isDirectory(), true, dir)
    assert.equal((await stat(dir)).mode & 0o777, 0o700, dir)
  }
  await store.audit({ op: 'startup', result: 'ok' })
  assert.equal((await stat(store.paths.audit)).mode & 0o777, 0o600)
})

test('store: clearTmp removes files and nested directories', async (t) => {
  const { store } = await makeStore(t)
  await writeFile(path.join(store.paths.tmp, 'stray.txt'), 'x', 'utf8')
  await mkdir(path.join(store.paths.tmp, 'nested', 'deeper'), { recursive: true })
  await writeFile(path.join(store.paths.tmp, 'nested', 'deeper', 'file'), 'y', 'utf8')
  await store.clearTmp()
  assert.deepEqual(await readdir(store.paths.tmp), [])
  await store.clearTmp()
})

// ---------------------------------------------------------------------------
// Tolerant readers
// ---------------------------------------------------------------------------

test('store: tolerant readers distinguish missing, corrupt and present documents', async (t) => {
  const { home } = await makeStore(t)
  const fallback = { marker: true }
  const missing = await readJsonSafe(path.join(home, 'absent.json'), { fallback })
  assert.equal(missing.value, fallback)
  assert.equal(missing.missing, true)
  assert.equal(missing.corrupted, false)

  const corruptFile = path.join(home, 'corrupt.json')
  await writeFile(corruptFile, '{nope', 'utf8')
  const logged = []
  const corrupt = await readJsonSafe(corruptFile, { fallback, log: (message) => logged.push(message) })
  assert.equal(corrupt.corrupted, true)
  assert.equal(corrupt.value, fallback)
  assert.equal(await exists(corruptFile), false, 'the corrupt document is moved aside')
  assert.equal((await entriesMatching(home, /^corrupt\.json\.corrupt\./)).length, 1)
  assert.equal(logged.length, 1)

  const textFile = path.join(home, 'text.txt')
  await writeFile(textFile, 'héllo', 'utf8')
  const text = await readTextSafe(textFile)
  assert.equal(text.exists, true)
  assert.equal(text.text, 'héllo')
  assert.equal(text.bytes, Buffer.byteLength('héllo'))
  assert.equal(text.hash, sha256Hex(Buffer.from('héllo')))
  assert.deepEqual(await readTextSafe(path.join(home, 'absent.txt')), { exists: false })

  assert.equal(await statSafe(path.join(home, 'absent.txt')), null)
  const info = await statSafe(textFile)
  assert.equal(info.isFile, true)
  assert.equal(info.size, Buffer.byteLength('héllo'))
  assert.deepEqual(await listDirSafe(path.join(home, 'absent-dir')), [])
  assert.equal(await exists(textFile), true)
  assert.equal(await realpathSafe(path.join(home, 'absent.txt')), undefined)
})

test('store: directory listing is sorted and skips dangling symlinks', async (t) => {
  const { home } = await makeStore(t)
  const dir = path.join(home, 'listing')
  await mkdir(dir)
  await writeFile(path.join(dir, 'b.txt'), 'b', 'utf8')
  await writeFile(path.join(dir, 'a.txt'), 'a', 'utf8')
  await mkdir(path.join(dir, 'c-dir'))
  await symlink(path.join(dir, 'missing-target'), path.join(dir, 'dangling'))

  const entries = await listDirSafe(dir)
  assert.deepEqual(entries.map((entry) => entry.name), ['a.txt', 'b.txt', 'c-dir'])
  assert.equal(entries[0].isFile, true)
  assert.equal(entries[2].isDirectory, true)
  for (const entry of entries) assert.ok(entry.path.startsWith(dir))
})

// ---------------------------------------------------------------------------
// Document defaults and ledger concurrency
// ---------------------------------------------------------------------------

test('store: default state, ledger and paths match the documented layout', async (t) => {
  const home = await makeTempHome(t)
  const relativeRoot = createStore({ root: path.join(home, 'acc') })
  assert.equal(path.isAbsolute(relativeRoot.root), true)
  for (const key of ['state', 'ledger', 'audit', 'backups', 'templates', 'cache', 'tmp']) {
    assert.ok(relativeRoot.paths[key].startsWith(`${relativeRoot.root}${path.sep}`), key)
  }

  await relativeRoot.ensureLayout()
  const state = await relativeRoot.readState()
  assert.equal(state.version, 1)
  assert.equal(typeof state.createdAt, 'string')
  assert.equal(state.agents.ignoredIssues, undefined)
  assert.equal(state.agents.chainOverrides, undefined)
  assert.equal(state.remote, undefined)
  assert.deepEqual({ ...state.templates }, {})
  assert.equal(state.settings.exposeDelete, undefined)
  assert.equal(state.settings.usageRetentionDays, undefined)
  assert.equal(state.settings.aiAnalysisEnabled, undefined)

  const ledger = await relativeRoot.readLedger()
  assert.equal(ledger.version, 1)
  assert.deepEqual({ ...ledger.days }, {})
  assert.deepEqual({ ...ledger.cursor }, {})
  assert.equal(typeof ledger.updatedAt, 'string')
})

test('store: concurrent ledger updates are serialized', async (t) => {
  const { store } = await makeStore(t)
  await Promise.all(
    Array.from({ length: 10 }, () =>
      store.updateLedger((ledger) => {
        ledger.days.counter = (ledger.days.counter ?? 0) + 1
        return ledger
      }),
    ),
  )
  const ledger = await store.readLedger()
  assert.equal(ledger.days.counter, 10)
  assert.equal(ledger.version, 1)
  // Monotonic clock: each write stamps updatedAt; the file must stay parseable.
  assert.equal(typeof (await readJson(store.paths.ledger)).updatedAt, 'string')
})

test('store: audit works before ensureLayout by creating its root', async (t) => {
  const { store } = await makeStore(t, { layout: false })
  await store.audit({ op: 'startup', result: 'ok', detail: 'v0' })
  assert.equal((await stat(store.root)).isDirectory(), true)
  const records = (await readFile(store.paths.audit, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
  assert.equal(records.length, 1)
  assert.equal(records[0].op, 'startup')
})

// ---------------------------------------------------------------------------
// Slugs and path fence
// ---------------------------------------------------------------------------

test('store: slug and backupKey are stable, bounded and filesystem-safe', () => {
  assert.equal(slug(''), 'file')
  assert.equal(slug('--x--'), 'x')
  assert.equal(slug('a'.repeat(100)).length, 48)
  assert.equal(slug('中文 名'), 'file', 'non-latin names collapse to the placeholder')
  assert.equal(slug('../..'), '..-..')
  for (const value of ['a/b', 'a b', 'x'.repeat(200), '']) {
    assert.equal(slug(value).includes('/'), false)
    assert.equal(slug(value).includes(' '), false)
  }

  const key = backupKey('/home/user/project/AGENTS.md')
  assert.match(key, /^AGENTS\.md-[0-9a-f]{10}$/)
  assert.equal(key, backupKey('/home/user/project/AGENTS.md'))
  assert.notEqual(key, backupKey('/home/user/other/AGENTS.md'))
  assert.equal(backupKey('').length > 0, true)
})

test('path fence: reads stay inside a root and refuse symlink escapes', async (t) => {
  const home = await makeTempHome(t)
  const root = path.join(home, 'root')
  const outside = path.join(home, 'outside')
  await mkdir(root)
  await mkdir(outside)
  await writeFile(path.join(root, 'inside.txt'), 'inside', 'utf8')
  await writeFile(path.join(outside, 'secret.txt'), 'secret', 'utf8')
  await symlink(path.join(outside, 'secret.txt'), path.join(root, 'escape.txt'))
  await symlink(path.join(root, 'inside.txt'), path.join(root, 'alias.txt'))

  const fence = createPathFence({ readRoots: [root], writeRoots: [root] })
  assert.equal((await fence.resolveRead(path.join(root, 'inside.txt'))).root, root)
  assert.equal((await fence.resolveRead(path.join(root, 'alias.txt'))).absolute, path.join(root, 'inside.txt'))
  assert.equal((await fence.resolveRead(path.join(root, '..', 'root', 'inside.txt'))).absolute, path.join(root, 'inside.txt'))

  const rejected = [
    root,
    path.join(root, '..', 'outside', 'secret.txt'),
    `${root}X/inside.txt`,
    path.join(root, 'escape.txt'),
    path.join(root, 'a\0b'),
    '',
    path.join(root, '..', 'outside', 'missing.txt'),
  ]
  for (const candidate of rejected) {
    await assert.rejects(
      () => fence.resolveRead(candidate),
      (error) => error.code === 'forbidden' && error.status === 403,
      `candidate ${JSON.stringify(candidate)}`,
    )
  }
  await assert.rejects(() => fence.resolveRead(42), (error) => error.status === 403)
  // A file that does not exist yet is still validated against the root.
  assert.equal((await fence.resolveRead(path.join(root, 'future.txt'))).absolute, path.join(root, 'future.txt'))
  assert.equal(isInside(root, path.join(root, 'a', 'b')), true)
  assert.equal(isInside(root, `${root}X`), false)

  // No roots means nothing is readable.
  const empty = createPathFence({})
  await assert.rejects(() => empty.resolveRead(path.join(root, 'inside.txt')), (error) => error.status === 403)
})

test('path fence: writes need an exact allow-list entry inside a write root', async (t) => {
  const home = await makeTempHome(t)
  const root = path.join(home, 'root')
  const outside = path.join(home, 'outside')
  await mkdir(root)
  await mkdir(outside)
  await writeFile(path.join(root, 'listed.txt'), 'x', 'utf8')
  await writeFile(path.join(outside, 'outside.txt'), 'y', 'utf8')

  const fence = createPathFence({ readRoots: [root], writeRoots: [root] })
  const listed = path.join(root, 'listed.txt')
  const allowList = new Set([listed])
  assert.equal(await fence.resolveWrite(listed, allowList), listed)
  await assert.rejects(
    () => fence.resolveWrite(path.join(root, 'unlisted.txt'), allowList),
    (error) => error.code === 'forbidden' && /清单/.test(error.message),
  )
  // Listed, but outside every write root.
  await assert.rejects(
    () => fence.resolveWrite(path.join(outside, 'outside.txt'), new Set([path.join(outside, 'outside.txt')])),
    (error) => /允许写入的根内/.test(error.message),
  )
  // Relative paths resolve against the process cwd and are not allow-listed.
  await assert.rejects(
    () => fence.resolveWrite('AGENTS.md', allowList),
    (error) => error.code === 'forbidden',
  )
  await assert.rejects(() => fence.resolveWrite('', allowList), (error) => error.status === 403)

  assert.equal(await fence.assertInsideWriteRoots(listed), listed)
  await assert.rejects(
    () => fence.assertInsideWriteRoots(path.join(outside, 'outside.txt')),
    (error) => /允许写入的根内/.test(error.message),
  )

  assert.throws(() => fence.addRoot('read', 'relative/dir'), (error) => error.status === 403)
  fence.addRoot('read', outside)
  fence.addRoot('write', outside)
  assert.deepEqual(fence.describeRoots(), { read: [root, outside], write: [root, outside] })
})

test('paths: profiles/node_modules is readable, profile files and secrets are not', async (t) => {
  const home = await makeTempHome(t)
  const dshHome = path.join(home, 'dshhome')
  const pluginDir = path.join(dshHome, 'profiles', 'web', 'node_modules', 'dsh-demo')
  await mkdir(pluginDir, { recursive: true })
  await writeFile(path.join(pluginDir, 'client.js'), 'settings.section', 'utf8')
  await writeFile(path.join(dshHome, 'profiles', 'web', 'cordis.patch.yml'), 'secret: 1', 'utf8')
  await writeFile(path.join(dshHome, 'profiles', 'web', '.npmrc'), 'token: x', 'utf8')
  const fence = createPathFence({
    readRoots: [dshHome],
    writeRoots: [dshHome],
    deny: (absolute) => {
      if (!isInside(dshHome, absolute)) return null
      const relative = path.relative(dshHome, absolute)
      const parts = relative.split(path.sep)
      const top = parts[0]
      if (top === 'profiles') {
        if (parts.length >= 3 && parts[2] === 'node_modules') return null
        if (parts.length <= 2 && !path.basename(relative).includes('.')) return null
        return 'profiles: not readable'
      }
      return null
    },
  })
  const plugin = await fence.resolveRead(path.join(pluginDir, 'client.js'))
  assert.match(plugin.absolute, /node_modules[/\\]dsh-demo[/\\]client\.js$/)
  const traversed = await fence.resolveRead(path.join(dshHome, 'profiles', 'web'))
  assert.equal(traversed.absolute, path.join(dshHome, 'profiles', 'web'))
  await assert.rejects(
    () => fence.resolveRead(path.join(dshHome, 'profiles', 'web', 'cordis.patch.yml')),
    (error) => error.code === 'forbidden',
  )
  await assert.rejects(
    () => fence.resolveRead(path.join(dshHome, 'profiles', 'web', '.npmrc')),
    (error) => error.code === 'forbidden',
  )
})

test('store.audit: rotation keeps the previous generation instead of erasing history', async (t) => {
  const home = await makeTempHome(t)
  const root = path.join(home, 'acc')
  const store = createStore({ root })
  // Seed the audit file directly past the 4 MiB cap: rotation is about what
  // happens to an already-large file, not about how slowly it grew.
  await mkdir(root, { recursive: true })
  const auditPath = path.join(root, 'audit.jsonl')
  const seeded = `${JSON.stringify({ ts: '2026-01-01T00:00:00.000Z', op: 'probe', result: 'ok', detail: 'x'.repeat(200) })}\n`
  await writeFile(auditPath, seeded.repeat(21000))
  const before = await stat(auditPath)
  assert.ok(before.size > 4 * 1024 * 1024)

  await store.audit({ op: 'after-rotation', target: '/tmp/last', result: 'ok' })
  const current = await readFile(auditPath, 'utf8')
  const rotated = await readFile(`${auditPath}.1`, 'utf8')
  assert.match(current, /after-rotation/, 'the new record lands in the live file')
  assert.equal(current.trim().split('\n').length, 1, 'the live file restarts after rotation')
  assert.ok(rotated.length > 4 * 1024 * 1024, 'the previous generation survives intact')
  assert.match(rotated, /"op":"probe"/, 'the rotated file holds the earlier audit trail')
})

test('store.audit: concurrent appends all survive a rotation', async (t) => {
  const home = await makeTempHome(t)
  const root = path.join(home, 'acc')
  const store = createStore({ root })
  await mkdir(root, { recursive: true })
  const auditPath = path.join(root, 'audit.jsonl')
  const seeded = `${JSON.stringify({ ts: '2026-01-01T00:00:00.000Z', op: 'probe', result: 'ok', detail: 'x'.repeat(200) })}\n`
  await writeFile(auditPath, seeded.repeat(21000))
  // Ten requests audit at the same moment; the rotation happens inside one of
  // them. Every record must land in exactly one of the two generations.
  await Promise.all(Array.from({ length: 10 }, (_unused, index) => store.audit({ op: `concurrent-${index}`, result: 'ok' })))
  const current = await readFile(auditPath, 'utf8')
  const rotated = await readFile(`${auditPath}.1`, 'utf8')
  const all = `${rotated}\n${current}`
  for (let index = 0; index < 10; index += 1) {
    assert.match(all, new RegExp(`concurrent-${index}`), `record ${index} must survive`)
  }
})


test('store: retired state keys (remote token, trend, limits, workspacePack) are stripped and limits migrated', async (t) => {
  const { home, store } = await makeStore(t)
  const doc = {
    version: 1,
    remote: { token: 'secret-cloudflare-token' },
    trend: { rows: [1, 2, 3] },
    settings: {
      limits: { maxLogBytes: 64 * 1024 * 1024 },
      workspacePack: { ignore: ['x'] },
      configOverrides: { maxBackups: 15 },
    },
    agents: { ignoredIssues: { a: { b: 1 } }, chainOverrides: { x: 'y' } },
  }
  await writeFile(store.paths.state, JSON.stringify(doc), 'utf8')
  const state = await store.readState()
  assert.equal(state.remote, undefined, 'legacy Cloudflare token is removed from state')
  assert.equal(state.trend, undefined)
  assert.equal(state.settings.workspacePack, undefined)
  assert.equal(state.settings.limits, undefined)
  assert.equal(state.agents.ignoredIssues, undefined)
  assert.equal(state.agents.chainOverrides, undefined)
  assert.equal(state.settings.configOverrides.usageMaxLogBytes, 64 * 1024 * 1024, 'legacy maxLogBytes migrated into configOverrides')
  assert.equal(state.settings.configOverrides.maxBackups, 15)
})
