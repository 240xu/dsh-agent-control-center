/**
 * Module A · AGENTS.md editor contract tests.
 *
 * Covers the offline part of the PROMPT-FINAL §13.3 / 附录 C.3 matrix
 * (AG-01…AG-12) against throwaway directories only: nothing here reads or
 * writes the real `$DSH_HOME`, the real `~/.agents`, or any real AGENTS.md.
 * Host services are faked at their real shapes (fs with version tokens,
 * sessionQuery, sandboxPolicy, configEditor).
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import path from 'node:path'
import { test } from 'node:test'
import { unifiedDiff } from '../lib/core/diff.js'
import { createCore, normalizeConfig } from '../lib/core/index.js'
import createAgentsModule from '../lib/modules/a-agents.js'
import { fakeCtx, makeTempHome, testConfig } from './helpers.mjs'

/** @param {string | Uint8Array} value */
function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

/** @param {string} file */
async function fileHash(file) {
  return sha256(await readFile(file))
}

/**
 * Minimal `ctx.fs` provider with real version-guard semantics: the version
 * token changes on every write and `replaceIfVersion` rejects a stale token
 * with `FS_STALE_VERSION`, exactly like `dsh-fs-local`.
 * @param {{ onBeforeWrite?: (target: any) => Promise<void> }} [hooks]
 */
function createFakeFs(hooks = {}) {
  const versions = new Map()
  let counter = 0
  const nextVersion = () => {
    counter += 1
    return `version-${counter}`
  }
  const fs = {
    async resolve(target) {
      return { targetKey: typeof target === 'string' ? target : target.targetKey, displayPath: String(target) }
    },
    async stat(target) {
      let info
      try {
        info = await stat(target.targetKey)
      } catch {
        return undefined
      }
      if (!info.isFile()) return undefined
      if (!versions.has(target.targetKey)) versions.set(target.targetKey, nextVersion())
      return { version: versions.get(target.targetKey), type: 'file', size: info.size }
    },
    async readBytes(target, _signal, maxBytes) {
      const buffer = await readFile(target.targetKey)
      if (buffer.byteLength > maxBytes) {
        const error = new Error('too large')
        error.code = 'FS_TOO_LARGE'
        throw error
      }
      return buffer
    },
    async readText(target) {
      return readFile(target.targetKey, 'utf8')
    },
    async writeText(target, content, expected) {
      if (typeof hooks.onBeforeWrite === 'function') {
        await hooks.onBeforeWrite(target, () => {
          const bumped = nextVersion()
          versions.set(target.targetKey, bumped)
          return bumped
        })
      }
      const current = versions.get(target.targetKey)
      if (expected !== undefined && expected.kind === 'replaceIfVersion' && expected.version !== current) {
        const error = new Error(`stale version for ${target.targetKey}`)
        error.code = 'FS_STALE_VERSION'
        throw error
      }
      const before = await readFile(target.targetKey, 'utf8').catch(() => null)
      await writeFile(target.targetKey, content)
      const version = nextVersion()
      versions.set(target.targetKey, version)
      return { operation: before === null ? 'create' : 'update', version, before, after: content }
    },
  }
  return fs
}

/** @param {string} file @param {string} body */
async function writeFixture(file, body) {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, body)
  return file
}

/**
 * Build one isolated workspace: a throwaway `$DSH_HOME`, a throwaway shared
 * agents root, a session working directory inside a git-marked project, and the
 * plugin core on top of faked host services.
 * @param {any} t
 * @param {{
 *   sessionCwd?: 'cwd' | 'root',
 *   files?: (paths: Record<string, string>) => Record<string, string | null>,
 *   services?: Record<string, unknown>,
 *   maxBytes?: number,
 *   gitMarker?: 'dir' | 'file' | 'absent',
 *   withFs?: boolean,
 *   fsHooks?: Record<string, any>,
 * }} [options]
 */
async function setup(t, options = {}) {
  const home = await makeTempHome(t)
  const dshHome = path.join(home, 'dshhome')
  const agentsHome = path.join(home, 'agentshome')
  const project = path.join(home, 'proj')
  const cwd = options.sessionCwd === 'root' ? project : path.join(project, 'sub')
  const pathsByName = { home, dshHome, agentsHome, project, cwd }

  await mkdir(dshHome, { recursive: true })
  await mkdir(agentsHome, { recursive: true })
  const marker = options.gitMarker ?? 'dir'
  if (marker === 'dir') await mkdir(path.join(project, '.git'), { recursive: true })
  else if (marker === 'file') await writeFixture(path.join(project, '.git'), 'gitdir: /tmp/worktree\n')

  const defaultFiles = () => ({
    [path.join(dshHome, 'AGENTS.md')]: '# Global rules\n\n- always keep the global rule here\n',
    [path.join(project, 'AGENTS.md')]: '# Project\n\n## Rules\n\n- keep the line\n',
    [path.join(project, 'CLAUDE.md')]: '# Project\n\n## Rules\n\n- keep the line\n',
    [path.join(project, 'AGENTS.local.md')]: '# Local overlay\n\n- local only note\n',
    [path.join(cwd, 'AGENTS.md')]: '# Sub\n\n- most specific note\n',
  })
  const files = options.files === undefined ? defaultFiles() : options.files(pathsByName)
  for (const [file, body] of Object.entries(files)) {
    if (body === null || body === undefined) continue
    await writeFixture(file, body)
  }

  const previous = {
    DSH_HOME: process.env.DSH_HOME,
    DSH_AGENTS_HOME: process.env.DSH_AGENTS_HOME,
    DSH_PROFILE: process.env.DSH_PROFILE,
  }
  process.env.DSH_HOME = dshHome
  process.env.DSH_AGENTS_HOME = agentsHome
  delete process.env.DSH_PROFILE
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  const services = {
    sessionQuery: { listSessions: async () => [{ header: { id: 'session-1', cwd, createdAt: 1 } }] },
    sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access', workspaceRoot: project }) },
    ...(options.withFs === false ? {} : { fs: createFakeFs(options.fsHooks) }),
    ...(options.maxBytes === undefined
      ? {}
      : {
        configEditor: {
          configuration: () => [{
            entry: { options: { id: 'agent-instructions', name: '@deepseek-ai/dsh-agent-instructions', config: {} } },
            inherited: { maxBytes: options.maxBytes },
            override: {},
          }],
        },
      }),
    ...(options.services ?? {}),
  }
  const ctx = fakeCtx({ services })
  const config = normalizeConfig(testConfig({ storageDir: path.join(home, 'acc') }))
  const core = createCore({ ctx, config, log: { info() {}, warn() {}, error() {} } })
  await core.storage.ensureLayout()
  const module = createAgentsModule(core)
  const auth = { perm: { authenticated: true, loopback: true, readOnly: false } }
  return { ...pathsByName, core, ctx, module, auth, files }
}

/** Hash every fixture file so a read-only call can be proved side-effect free. */
async function hashFixtures(files) {
  const out = {}
  for (const file of Object.keys(files)) {
    try {
      out[file] = await fileHash(file)
    } catch {
      out[file] = 'missing'
    }
  }
  return out
}

/* -------------------------------------------------------------------------- */
/* AG-01 · discovery + read consistency                                       */
/* -------------------------------------------------------------------------- */

test('AG-01 discovery: user-global, project chain order, CLAUDE.md dedup, local overlays', async (t) => {
  const env = await setup(t)
  const result = await env.module.methods['agents.files']({})
  assert.equal(result.available, true)
  assert.equal(result.cwd, env.cwd)
  assert.equal(result.projectRoot, env.project)
  assert.equal(result.cwdSource, 'session')

  assert.deepEqual(result.items.map((item) => item.path), [
    path.join(env.dshHome, 'AGENTS.md'),
    path.join(env.project, 'AGENTS.md'),
    path.join(env.project, 'CLAUDE.md'),
    path.join(env.project, 'AGENTS.local.md'),
    path.join(env.cwd, 'AGENTS.md'),
  ])
  assert.deepEqual(result.items.map((item) => item.source), ['user-global', 'project', 'project', 'project-local', 'project'])
  assert.deepEqual(result.items.map((item) => item.displayPath), ['~/dshhome/AGENTS.md', 'AGENTS.md', 'CLAUDE.md', 'AGENTS.local.md', 'sub/AGENTS.md'])

  const claude = result.items[2]
  assert.equal(claude.deduped, true)
  assert.equal(claude.dedupedBy, path.join(env.project, 'AGENTS.md'))
  assert.equal(claude.inEffectiveChain, false)
  assert.equal(claude.inScope, true)
  assert.equal(result.items[1].inEffectiveChain, true)
  assert.equal(result.items[0].hash, await fileHash(path.join(env.dshHome, 'AGENTS.md')))

  // Byte budgets stay chain-scoped, like the host budgets them.
  assert.equal(result.chains.userGlobal.bytes > 0, true)
  assert.equal(result.chains.project.bytes > 0, true)
  assert.equal(result.budget.maxBytes, null)
  assert.equal(result.budget.source, 'unknown')
  assert.equal(result.discovery.instructionFileCandidates.join(','), 'AGENTS.md,CLAUDE.md')
  assert.equal(result.discovery.localInstructionFileCandidates.join(','), 'AGENTS.local.md,CLAUDE.local.md')
  assert.equal(result.discovery.projectRootMarkers.join(','), '.git')
})

test('AG-01 read: hash/bytes/eol/lineCount agree with the bytes on disk', async (t) => {
  const env = await setup(t)
  const target = path.join(env.project, 'AGENTS.md')
  const doc = await env.module.methods['agents.read']({ path: target })
  const disk = await readFile(target)
  assert.equal(doc.hash, sha256(disk))
  assert.equal(doc.bytes, disk.byteLength)
  assert.equal(doc.text, disk.toString('utf8'))
  assert.equal(doc.encoding, 'utf8')
  assert.equal(doc.bom, false)
  assert.equal(doc.eol, 'lf')
  assert.equal(doc.endsWithNewline, true)
  assert.equal(doc.lineCount, 5)
  assert.equal(doc.guard, 'host-version')
})

test('AG-01 read: CRLF + BOM are reported, the editable text stays BOM-free', async (t) => {
  const env = await setup(t)
  const real = path.join(env.project, 'AGENTS.local.md')
  await writeFile(real, '\uFEFF# Local\r\n\r\n- crlf note\r\n')
  const doc = await env.module.methods['agents.read']({ path: real })
  assert.equal(doc.bom, true)
  assert.equal(doc.encoding, 'utf8-bom')
  assert.equal(doc.eol, 'crlf')
  assert.equal(doc.text.startsWith('\uFEFF'), false)
  assert.equal(doc.newlineCounts.crlf >= 3, true)
})

test('AG-01 read: non-candidate names and out-of-chain paths are refused', async (t) => {
  const env = await setup(t)
  const outside = await writeFixture(path.join(env.project, 'notes.md'), '# notes\n')
  await assert.rejects(() => env.module.methods['agents.read']({ path: outside }), (error) => error.code === 'forbidden')
  const sibling = await writeFixture(path.join(env.home, 'AGENTS.md'), '# outside chain\n')
  await assert.rejects(() => env.module.methods['agents.read']({ path: sibling }), (error) => error.code === 'forbidden')
})

/* -------------------------------------------------------------------------- */
/* AG-02 · save round-trip, AG-07 · formatting preservation                    */
/* -------------------------------------------------------------------------- */

test('AG-02 save: exactly one line changes on disk and the backup holds the previous content', async (t) => {
  const env = await setup(t)
  const target = path.join(env.project, 'AGENTS.md')
  const before = await readFile(target, 'utf8')
  const doc = await env.module.methods['agents.read']({ path: target })
  const edited = doc.text.replace('- keep the line', '- keep the edited line')
  const saved = await env.module.methods['agents.save']({ path: target, content: edited, expectedHash: doc.hash, note: 'unit test' }, env.auth)

  const after = await readFile(target, 'utf8')
  const diff = unifiedDiff(before, after)
  assert.equal(diff.added, 1)
  assert.equal(diff.removed, 1)
  assert.equal(saved.hash, sha256(Buffer.from(after, 'utf8')))
  assert.equal(saved.bytes, Buffer.byteLength(after, 'utf8'))
  assert.equal(saved.previousHash, doc.hash)
  assert.equal(saved.guard, 'host-version')

  const backups = await env.module.methods['agents.backups']({ path: target })
  assert.equal(backups.total, 1)
  assert.equal(backups.items[0].name, saved.backup.name)
  assert.equal(backups.items[0].hash, doc.hash)
  assert.equal(backups.items[0].note, 'unit test')
  const stored = await env.core.storage.readBackup(target, saved.backup.name)
  assert.equal(stored.text, before)
})

test('AG-02 save: repeated saves each create their own backup and return a fresh hash', async (t) => {
  const env = await setup(t)
  const target = path.join(env.project, 'AGENTS.md')
  let doc = await env.module.methods['agents.read']({ path: target })
  const first = await env.module.methods['agents.save']({ path: target, content: `${doc.text}- first\n`, expectedHash: doc.hash }, env.auth)
  doc = await env.module.methods['agents.read']({ path: target })
  const second = await env.module.methods['agents.save']({ path: target, content: `${doc.text}- second\n`, expectedHash: doc.hash }, env.auth)
  assert.notEqual(first.hash, second.hash)
  const backups = await env.module.methods['agents.backups']({ path: target })
  assert.equal(backups.total, 2)
  assert.equal((await readFile(target, 'utf8')).endsWith('- second\n'), true)
})

test('AG-07 formatting: CRLF, missing trailing newline and BOM all survive a save', async (t) => {
  const env = await setup(t)
  const target = path.join(env.project, 'AGENTS.local.md')
  await writeFile(target, '\uFEFF# Local\r\n\r\n- line a\r\n- line b')
  const doc = await env.module.methods['agents.read']({ path: target })
  assert.equal(doc.eol, 'crlf')
  assert.equal(doc.endsWithNewline, false)
  assert.equal(doc.bom, true)

  const saved = await env.module.methods['agents.save']({ path: target, content: doc.text.replace('- line b', '- line B'), expectedHash: doc.hash }, env.auth)
  const text = (await readFile(target)).toString('utf8')
  assert.equal(text.startsWith('\uFEFF'), true, 'BOM must be preserved')
  assert.equal(text.includes('\r\n'), true, 'CRLF must be preserved')
  assert.equal(text.includes('line B'), true)
  assert.equal(text.endsWith('\n'), false, 'the missing trailing newline stays missing')
  assert.equal(saved.eol, 'crlf')
  assert.equal(saved.trailingNewline, false)
  assert.equal(saved.applied.eol, 'kept')
})

test('AG-07 formatting: an LF file stays LF even when the editor sends CRLF', async (t) => {
  const env = await setup(t)
  const target = path.join(env.project, 'AGENTS.local.md')
  await writeFile(target, '# Local\n\n- note\n')
  const doc = await env.module.methods['agents.read']({ path: target })
  const saved = await env.module.methods['agents.save']({ path: target, content: '# Local\r\n\r\n- note\r\n', expectedHash: doc.hash }, env.auth)
  assert.equal((await readFile(target, 'utf8')).includes('\r'), false)
  assert.equal(saved.applied.eol, 'converted-to-lf')
})

/* -------------------------------------------------------------------------- */
/* AG-03 · external conflict, AG-04 · overwrite                               */
/* -------------------------------------------------------------------------- */

test('AG-03 conflict: 409 with both hashes, disk untouched, no backup created', async (t) => {
  const env = await setup(t)
  const target = path.join(env.project, 'AGENTS.md')
  const doc = await env.module.methods['agents.read']({ path: target })
  const external = '# Project\n\n## Rules\n\n- changed by another editor\n'
  await writeFile(target, external)
  const externalHash = await fileHash(target)

  await assert.rejects(
    () => env.module.methods['agents.save']({ path: target, content: `${doc.text}- mine\n`, expectedHash: doc.hash }, env.auth),
    (error) => {
      assert.equal(error.code, 'conflict')
      assert.equal(error.status, 409)
      assert.match(String(error.hint), new RegExp(doc.hash.slice(0, 12)))
      assert.match(String(error.hint), new RegExp(externalHash.slice(0, 12)))
      return true
    },
  )
  assert.equal(await fileHash(target), externalHash, 'disk must not be overwritten')
  const backups = await env.module.methods['agents.backups']({ path: target })
  assert.equal(backups.total, 0)
})

test('AG-04 overwrite: force saves and backs up the externally changed content first', async (t) => {
  const env = await setup(t)
  const target = path.join(env.project, 'AGENTS.md')
  const doc = await env.module.methods['agents.read']({ path: target })
  const external = '# Project\n\n## Rules\n\n- changed by another editor\n'
  await writeFile(target, external)

  const saved = await env.module.methods['agents.save']({
    path: target,
    content: `${doc.text}- mine\n`,
    expectedHash: doc.hash,
    force: true,
  }, env.auth)
  assert.equal(saved.forced, true)
  assert.equal(await readFile(target, 'utf8'), `${doc.text}- mine\n`)
  const backups = await env.module.methods['agents.backups']({ path: target })
  assert.equal(backups.total, 1)
  const stored = await env.core.storage.readBackup(target, saved.backup.name)
  assert.equal(stored.text, external, 'the overwritten content is what got backed up')
})

test('version guard: a race between read and write is reported as a conflict', async (t) => {
  const env = await setup(t, {
    fsHooks: {
      // Simulate another writer landing between the plugin's read and its write.
      onBeforeWrite: async (target, bumpVersion) => {
        const current = await readFile(target.targetKey, 'utf8')
        await writeFile(target.targetKey, `${current}- racer\n`)
        bumpVersion()
      },
    },
  })
  const target = path.join(env.project, 'AGENTS.md')
  const doc = await env.module.methods['agents.read']({ path: target })
  await assert.rejects(
    () => env.module.methods['agents.save']({ path: target, content: `${doc.text}- mine\n`, expectedHash: doc.hash }, env.auth),
    (error) => error.code === 'conflict' && error.status === 409,
  )
  assert.equal((await readFile(target, 'utf8')).includes('- mine'), false, 'the raced write wins; no silent overwrite')
})

/* -------------------------------------------------------------------------- */
/* AG-05 · backup failure / rollback                                          */
/* -------------------------------------------------------------------------- */

test('AG-05 backup failure: the save is refused and the original file is unchanged', async (t) => {
  const env = await setup(t)
  const target = path.join(env.project, 'AGENTS.md')
  const before = await fileHash(target)
  const doc = await env.module.methods['agents.read']({ path: target })
  const originalAddBackup = env.core.storage.addBackup
  env.core.storage.addBackup = async () => {
    throw Object.assign(new Error('backup directory is read-only'), { code: 'EACCES' })
  }
  try {
    await assert.rejects(
      () => env.module.methods['agents.save']({ path: target, content: `${doc.text}- nope\n`, expectedHash: doc.hash }, env.auth),
      (error) => error.code === 'not_ready' && error.status === 503,
    )
  } finally {
    env.core.storage.addBackup = originalAddBackup
  }
  assert.equal(await fileHash(target), before, 'disk must be byte-identical')
})

test('rollback: a read-back mismatch restores the previous content from the backup', async (t) => {
  const env = await setup(t)
  const target = path.join(env.project, 'AGENTS.md')
  const before = await readFile(target, 'utf8')
  const beforeHash = await fileHash(target)
  const doc = await env.module.methods['agents.read']({ path: target })

  const fs = env.ctx.get('fs')
  const originalWriteText = fs.writeText
  let writes = 0
  fs.writeText = async (target_, content, expected) => {
    writes += 1
    if (writes === 1) {
      // Simulate a backend publishing something other than what it was given.
      return originalWriteText.call(fs, target_, `${content}\n- corrupted by backend\n`, expected)
    }
    return originalWriteText.call(fs, target_, content, expected)
  }
  try {
    await assert.rejects(
      () => env.module.methods['agents.save']({ path: target, content: `${doc.text}- verify me\n`, expectedHash: doc.hash }, env.auth),
      (error) => error.code === 'internal' && String(error.message).includes('回滚'),
    )
  } finally {
    fs.writeText = originalWriteText
  }
  assert.equal(await fileHash(target), beforeHash, 'the original bytes are restored')
  assert.equal(await readFile(target, 'utf8'), before)
})

/* -------------------------------------------------------------------------- */
/* AG-06 · backup restore, diffs                                              */
/* -------------------------------------------------------------------------- */

test('AG-06 restore: content comes back and the pre-restore content is backed up too', async (t) => {
  const env = await setup(t)
  const target = path.join(env.project, 'AGENTS.md')
  const original = await readFile(target, 'utf8')
  const doc = await env.module.methods['agents.read']({ path: target })
  const first = await env.module.methods['agents.save']({ path: target, content: `${doc.text}- v2\n`, expectedHash: doc.hash }, env.auth)
  await env.module.methods['agents.save']({ path: target, content: `${doc.text}- v3\n`, expectedHash: first.hash }, env.auth)

  const restored = await env.module.methods['agents.restore']({ path: target, name: first.backup.name }, env.auth)
  assert.equal(await readFile(target, 'utf8'), original)
  assert.equal(restored.hash, sha256(Buffer.from(original, 'utf8')))
  assert.equal(restored.restoredFrom, first.backup.name)
  const backups = await env.module.methods['agents.backups']({ path: target })
  assert.equal(backups.total, 3, 'one backup per save plus the restore')
  const preRestore = await env.core.storage.readBackup(target, restored.backupOfCurrent.name)
  assert.equal(preRestore.text, `${doc.text}- v3\n`)
})

test('diff: current vs backup is a unified diff, inline content is compared too', async (t) => {
  const env = await setup(t)
  const target = path.join(env.project, 'AGENTS.md')
  const doc = await env.module.methods['agents.read']({ path: target })
  const saved = await env.module.methods['agents.save']({ path: target, content: `${doc.text}- new tail\n`, expectedHash: doc.hash }, env.auth)

  const fromBackup = await env.module.methods['agents.diff']({ path: target, from: saved.backup.name })
  assert.equal(fromBackup.stats.added, 1)
  assert.equal(fromBackup.stats.removed, 0)
  assert.match(fromBackup.diff, /^--- /)
  assert.match(fromBackup.diff, /\+- new tail/)

  const inline = await env.module.methods['agents.diff']({ path: target, content: `${doc.text}- editor only\n` })
  assert.equal(inline.to, 'editor-content')
  assert.match(inline.diff, /\+- editor only/)
})

test('diff engine: hunk headers keep their own a/b offsets after an earlier insertion', () => {
  const before = `${Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join('\n')}\n`
  const after = [
    'line 1',
    'NEW A',
    'NEW B',
    'NEW C',
    'line 2',
    'line 3',
    'line 4',
    'line 5',
    'line 6 CHANGED',
    'line 7',
    'line 8',
    'line 9',
    'line 10',
    '',
  ].join('\n')
  const diff = unifiedDiff(before, after, { context: 1 })
  assert.match(diff.text, /@@ -5,3 \+8,3 @@/, 'the second hunk starts at b=8, not b=5')
  assert.equal(diff.added, 4)
  assert.equal(diff.removed, 1)
  assert.equal(unifiedDiff(before, before).text.includes('@@'), false)
})

/* -------------------------------------------------------------------------- */
/* AG-08 · AG-09 · AG-10 · validation                                          */
/* -------------------------------------------------------------------------- */

test('AG-08/AG-09: every deterministic rule locates its own line', async (t) => {
  const env = await setup(t)
  const target = path.join(env.project, 'AGENTS.local.md')
  const body = [
    '# Title',
    '',
    '## Empty section',
    '',
    '## Next section',
    '',
    '- duplicated rule line here',
    '',
    '- duplicated rule line here',
    '',
    '#### Level jump',
    '',
    '```markdown',
    'fenced content is not a heading',
    '```',
    '',
    '```js',
    'const unclosed = true',
    '',
  ].join('\n')
  await writeFile(target, body)
  const report = await env.module.methods['agents.validate']({ path: target })
  assert.equal(report.available, true)
  const byType = new Map(report.items.filter((item) => item.category === 'deterministic').map((item) => [item.type, item]))
  assert.equal(byType.get('empty-section').line, 3)
  assert.equal(byType.get('duplicate-rule-line').line, 9)
  assert.equal(byType.get('heading-jump').line, 11)
  assert.equal(byType.get('unclosed-fence').line, 17)
  assert.equal(byType.get('unclosed-fence').severity, 'error')
  for (const issue of report.items) {
    assert.equal(typeof issue.line, 'number')
    assert.equal(issue.file, target)
    assert.equal(issue.rule, issue.type)
    assert.match(issue.fingerprint, /^[0-9a-f]{16}$/)
    assert.equal(typeof issue.reason, 'string')
    assert.equal(typeof issue.fix, 'string')
  }
  assert.equal(report.counts.error >= 1, true)
})

test('validation: empty file, BOM and mixed line endings are deterministic findings', async (t) => {
  const env = await setup(t)
  const empty = path.join(env.project, 'AGENTS.local.md')
  await writeFile(empty, '   \n\n')
  const emptyReport = await env.module.methods['agents.validate']({ path: empty })
  const emptyIssue = emptyReport.items.find((item) => item.type === 'empty-file')
  assert.equal(emptyIssue.severity, 'error')
  assert.equal(emptyIssue.line, 1)

  const mixed = path.join(env.cwd, 'AGENTS.md')
  await writeFile(mixed, '# Sub\r\n\r\n- crlf line\n- lf line\r\n')
  const mixedReport = await env.module.methods['agents.validate']({ path: mixed })
  const mixedIssue = mixedReport.items.find((item) => item.type === 'mixed-eol')
  assert.equal(mixedIssue.severity, 'warn')
  assert.equal(mixedIssue.line >= 1, true)

  const bom = path.join(env.project, 'AGENTS.md')
  await writeFile(bom, '\uFEFF# Project\n\n- rule\n')
  const bomReport = await env.module.methods['agents.validate']({ path: bom })
  assert.equal(bomReport.items.some((item) => item.type === 'bom' && item.severity === 'warn'), true)
})

test('suspected conflict: heuristic pair is analysis-only with the fixed wording', async (t) => {
  const env = await setup(t)
  const target = path.join(env.project, 'AGENTS.local.md')
  await writeFile(target, [
    '# Local',
    '',
    'always use pnpm for installs in this repo',
    '',
    'never use pnpm for installs in this repo',
    '',
  ].join('\n'))
  const report = await env.module.methods['agents.validate']({ path: target })
  const conflict = report.items.find((item) => item.type === 'suspected-conflict')
  assert.equal(conflict.category, 'analysis')
  assert.equal(conflict.severity, 'warn')
  assert.match(conflict.reason, /疑似冲突，请人工确认/)
  assert.equal(conflict.line, 3)
  assert.equal(conflict.lineEnd, 5)
  assert.equal(report.deterministic.every((item) => item.type !== 'suspected-conflict'), true)
  assert.equal(report.analysisCounts.warn, 1)
})

test('AG-10 over budget: real maxBytes from the config editor drives an error', async (t) => {
  const env = await setup(t, { maxBytes: 120 })
  const files = await env.module.methods['agents.files']({})
  assert.equal(files.budget.maxBytes, 120)
  assert.equal(files.budget.source, 'config-editor')
  assert.equal(files.items.filter((item) => item.budgetOmitted === true).length > 0, true, 'the host drops broad files first')

  const report = await env.module.methods['agents.validate']({})
  const over = report.items.find((item) => item.type === 'over-budget')
  assert.equal(over.severity, 'error')
  assert.equal(report.budget.overBudget, true)
  assert.match(over.reason, /120/)
  assert.equal(typeof over.detail.chainBytes, 'number')
  assert.equal(report.budget.maxBytes, 120)
})

test('budget unknown: no over-budget claim without a real maxBytes', async (t) => {
  const env = await setup(t)
  const report = await env.module.methods['agents.validate']({})
  assert.equal(report.budget.maxBytes, null)
  assert.equal(report.budget.source, 'unknown')
  assert.equal(report.items.some((item) => item.type === 'over-budget'), false)
  assert.match(String(report.note), /maxBytes/)
})

test('missing local path: info finding only when the path can be safely stat-ed', async (t) => {
  const env = await setup(t)
  const target = path.join(env.project, 'AGENTS.local.md')
  await writeFixture(path.join(env.project, 'docs', 'exists.md'), '# exists\n')
  await writeFile(target, '# Local\n\nSee ./docs/exists.md and ./docs/missing.md for details.\n')
  const report = await env.module.methods['agents.validate']({ path: target })
  const missing = report.items.filter((item) => item.type === 'missing-local-path')
  assert.equal(missing.length, 1)
  assert.equal(missing[0].line, 3)
  assert.match(missing[0].reason, /docs\/missing\.md/)
})

/* -------------------------------------------------------------------------- */
/* Ignore list, summary, aliases                                              */
/* -------------------------------------------------------------------------- */

test('agents.ignored: ignoring removes a finding from the counts, unignore restores it', async (t) => {
  const env = await setup(t)
  const target = path.join(env.project, 'AGENTS.local.md')
  await writeFile(target, '# Local\n\n- duplicated rule line here\n\n- duplicated rule line here\n')
  const before = await env.module.methods['agents.validate']({ path: target })
  const issue = before.items.find((item) => item.type === 'duplicate-rule-line')
  assert.equal(issue.ignored, false)

  const added = await env.module.methods['agents.ignored']({ path: target, fingerprint: issue.fingerprint }, env.auth)
  assert.equal(added.total, 1)
  assert.equal(added.items[0].fingerprint, issue.fingerprint)

  const after = await env.module.methods['agents.validate']({ path: target })
  const ignoredIssue = after.items.find((item) => item.fingerprint === issue.fingerprint)
  assert.equal(ignoredIssue.ignored, true)
  assert.equal(after.counts.ignored, 1)
  assert.equal(after.counts.warn, before.counts.warn - 1)

  const removed = await env.module.methods['agents.ignored']({ path: target, fingerprint: issue.fingerprint, remove: true }, env.auth)
  assert.equal(removed.total, 0)
  const restored = await env.module.methods['agents.validate']({ path: target })
  assert.equal(restored.counts.warn, before.counts.warn)
})

test('agents.summary: real counts for the overview, explicit unavailable when it fails', async (t) => {
  const env = await setup(t)
  const summary = await env.module.methods['agents.summary']()
  assert.equal(summary.available, true)
  assert.equal(summary.files.total, 5)
  assert.equal(summary.files.deduped, 1)
  assert.equal(summary.files.effective, 4)
  assert.equal(summary.bytes.total > 0, true)
  assert.equal(summary.bytes.maxBytes, null)
  assert.equal(summary.backups, 0)
  assert.equal(typeof summary.issues.error, 'number')
})

test('agents.list: alias returns the same instruction-chain payload', async (t) => {
  const env = await setup(t)
  const files = await env.module.methods['agents.files']({})
  const list = await env.module.methods['agents.list']({})
  assert.deepEqual(list.items.map((item) => item.path), files.items.map((item) => item.path))
  assert.equal(list.total, files.total)
})

/* -------------------------------------------------------------------------- */
/* Degradation, authorization, parameter hygiene                              */
/* -------------------------------------------------------------------------- */

test('degradation: without the host fs service every write is hash-only and reported as such', async (t) => {
  const env = await setup(t, { withFs: false })
  assert.equal(env.module.probe().state, 'PARTIAL')
  assert.match(env.module.probe().detail, /fs/)
  const target = path.join(env.project, 'AGENTS.md')
  const doc = await env.module.methods['agents.read']({ path: target })
  assert.equal(doc.guard, 'hash-only')
  const saved = await env.module.methods['agents.save']({ path: target, content: `${doc.text}- offline\n`, expectedHash: doc.hash }, env.auth)
  assert.equal(saved.guard, 'hash-only')
  assert.equal((await readFile(target, 'utf8')).includes('- offline'), true)
})

test('authorization: cwd, content and method parameters are validated', async (t) => {
  const env = await setup(t)
  await assert.rejects(() => env.module.methods['agents.files']({ cwd: env.home }), (error) => error.code === 'forbidden')
  const target = path.join(env.project, 'AGENTS.md')
  const doc = await env.module.methods['agents.read']({ path: target })
  await assert.rejects(
    () => env.module.methods['agents.save']({ path: target, content: 'x', expectedHash: 'not-a-hash' }, env.auth),
    (error) => error.code === 'bad_request',
  )
  await assert.rejects(
    () => env.module.methods['agents.save']({ path: target, content: 'x', expectedHash: doc.hash }, { perm: { authenticated: false } }),
    (error) => error.code === 'forbidden',
  )
  await assert.rejects(
    () => env.module.methods['agents.read'](JSON.parse(`{"__proto__":{"hacked":true},"path":${JSON.stringify(target)}}`)),
    (error) => error.code === 'bad_request',
  )
})

test('AG-12/AG-11: read-only methods never touch a file; validation never writes', async (t) => {
  const env = await setup(t)
  const before = await hashFixtures(env.files)
  await env.module.methods['agents.files']({})
  await env.module.methods['agents.validate']({})
  await env.module.methods['agents.summary']()
  const target = path.join(env.project, 'AGENTS.md')
  await env.module.methods['agents.read']({ path: target })
  await env.module.methods['agents.backups']({ path: target })
  await env.module.methods['agents.diff']({ path: target })
  assert.deepEqual(await hashFixtures(env.files), before, 'no fixture file may change')
})

test('project root marker: a `.git` file marks the root exactly like a directory does', async (t) => {
  const env = await setup(t, { gitMarker: 'file' })
  const files = await env.module.methods['agents.files']({})
  assert.equal(files.projectRoot, env.project)
  assert.deepEqual(files.items.map((item) => item.displayPath), ['~/dshhome/AGENTS.md', 'AGENTS.md', 'CLAUDE.md', 'AGENTS.local.md', 'sub/AGENTS.md'])
})

test('project root: without any marker the session cwd is the root and ancestors do not load', async (t) => {
  const env = await setup(t, { gitMarker: 'absent' })
  const files = await env.module.methods['agents.files']({})
  assert.equal(files.projectRoot, env.cwd)
  assert.equal(files.items.some((item) => item.path === path.join(env.project, 'AGENTS.md')), false)
  assert.equal(files.items.some((item) => item.path === path.join(env.cwd, 'AGENTS.md')), true)
})

test('shared agents root: a byte-identical second global candidate collapses behind the harness home', async (t) => {
  const env = await setup(t, {
    files: (targets) => ({
      [path.join(targets.dshHome, 'AGENTS.md')]: '# Global rules\n\n- always keep the global rule here\n',
      [path.join(targets.agentsHome, 'AGENTS.md')]: '# Global rules\n\n- always keep the global rule here\n',
      [path.join(targets.project, 'AGENTS.md')]: '# Project\n\n- project rule\n',
    }),
  })
  const files = await env.module.methods['agents.files']({})
  const globals = files.items.filter((item) => item.source === 'user-global' || item.source === 'agents-home')
  assert.deepEqual(globals.map((item) => item.source), ['user-global', 'agents-home'])
  assert.equal(globals[1].deduped, true)
  assert.equal(globals[1].dedupedBy, path.join(env.dshHome, 'AGENTS.md'))
  assert.equal(globals[0].deduped, false)
})

test('symlinked CLAUDE.md stays a distinct candidate and is reported as a duplicate', async (t) => {
  const env = await setup(t, {
    files: (targets) => ({
      [path.join(targets.dshHome, 'AGENTS.md')]: '# Global\n\n- global rule\n',
      [path.join(targets.project, 'AGENTS.md')]: '# Project\n\n- project rule\n',
    }),
  })
  await symlink(path.join(env.project, 'AGENTS.md'), path.join(env.project, 'CLAUDE.md'))
  const files = await env.module.methods['agents.files']({})
  const claude = files.items.find((item) => item.fileName === 'CLAUDE.md')
  assert.ok(claude, 'the symlinked candidate is still listed')
  assert.equal(claude.path, path.join(env.project, 'CLAUDE.md'), 'the logical path is kept, not the link target')
  assert.equal(claude.deduped, true)
  assert.equal(claude.dedupedBy, path.join(env.project, 'AGENTS.md'))
  assert.equal(claude.hash, files.items.find((item) => item.path === path.join(env.project, 'AGENTS.md')).hash)
})

/* -------------------------------------------------------------------------- */
/* Client page + dictionary contract                                          */
/* -------------------------------------------------------------------------- */

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('client page: no transport escape hatch, host primitives only, real theme tokens', async () => {
  const source = await readFile(path.join(PLUGIN_ROOT, 'src/client/pages/agents.js'), 'utf8')
  assert.match(source, /ACC\.registerPage\(\{/)
  assert.match(source, /id: 'agents'/)
  assert.equal(/\brequire\s*\(/.test(source), false, 'page must not require anything')
  assert.equal(/\bfetch\s*\(/.test(source), false, 'page must not fetch directly')
  assert.match(source, /ACC\.api\(/)
  assert.match(source, /C\.Modal/)
  assert.match(source, /C\.Table/)
  assert.match(source, /C\.Notice/)
  // Shared `--acc-*` tokens defined by app.js over the host aliases
  // (COMPAT-CLIENT §4.2): no raw host aliases, no invented names, no hardcoded
  // colours and no dark branch. The unreadable tertiary label alias must not be
  // used directly; the readable `-text`/`-weak` variants carry contrast.
  assert.match(source, /--acc-fg/)
  assert.match(source, /--acc-fg-weak/)
  assert.match(source, /--acc-accent/)
  assert.match(source, /--acc-border/)
  assert.match(source, /--acc-radius-sm/)
  assert.match(source, /--acc-mono/)
  assert.match(source, /--acc-font/)
  assert.equal(/var\(--dsw-/.test(source), false, 'page must use the shared --acc-* tokens, not raw host aliases')
  assert.equal(source.includes('label-tertiary'), false, 'must not use the unreadable tertiary label alias directly')
  assert.equal(source.includes('--dsw-static-'), false)
  assert.equal(source.includes('prefers-color-scheme'), false)
  assert.equal(source.includes('--dsw-alias-text-primary'), false)
  assert.equal(source.includes('--dsw-spacing-'), false)
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(source), false, 'no hardcoded hex colours')
  // The settings column already scrolls: the page root must not claim full height.
  assert.equal(source.includes("height: '100%'"), false)
  // Native undo is preserved through insertText; Tab must not be trapped otherwise.
  assert.match(source, /insertText/)
})

test('dictionary: zh and en key sets are identical and every key belongs to this module', async () => {
  const source = await readFile(path.join(PLUGIN_ROOT, 'src/client/i18n/agents.js'), 'utf8')
  const registry = { zh: {}, en: {} }
  const stub = {
    i18n: { zh: {}, en: {} },
    addI18n(dictionary) {
      for (const language of ['zh', 'en']) {
        for (const [key, value] of Object.entries(dictionary[language] ?? {})) {
          assert.equal(typeof value, 'string')
          assert.equal(value.length > 0, true, `${language}.${key} must not be empty`)
          assert.equal(Object.prototype.hasOwnProperty.call(registry[language], key), false, `duplicate key ${language}.${key}`)
          registry[language][key] = value
        }
      }
    },
  }
  vm.runInNewContext(source, { ACC: stub }, { filename: 'i18n/agents.js' })
  const zhKeys = Object.keys(registry.zh).sort()
  const enKeys = Object.keys(registry.en).sort()
  assert.deepEqual(enKeys, zhKeys)
  assert.equal(zhKeys.length > 60, true)
  for (const key of zhKeys) {
    assert.equal(key === 'nav.agents' || key.startsWith('agents.'), true, `unexpected key namespace: ${key}`)
  }
})

test('agents.summary: a settings page targets the workspace updated most recently', async (t) => {
  // A settings page has no session of its own, so the default workspace is the
  // one the user touched last. `env.cwd` is the enumerated-first older record;
  // `fresh` is created after setup and only newer by `updatedAt`.
  let fresh = ''
  const env = await setup(t, {
    services: {
      sessionQuery: {
        listSessions: async () => [
          { header: { id: 'session-old', cwd: env.cwd, createdAt: 100, updatedAt: 100 } },
          { header: { id: 'session-fresh', cwd: fresh, createdAt: 90, updatedAt: 500 } },
        ],
      },
    },
  })
  fresh = path.join(env.home, 'fresh-workspace')
  await mkdir(fresh, { recursive: true })
  await writeFile(path.join(fresh, 'AGENTS.md'), '# Fresh\n')
  const summary = await env.module.methods['agents.summary']({})
  assert.equal(summary.cwd, fresh)
  // The older workspace stays known: an explicit `cwd` naming it is still accepted.
  const chain = await env.module.methods['agents.files']({ cwd: env.cwd })
  assert.equal(chain.cwd, env.cwd)
})

test('agents.diff returns top-level added/removed/nextBytes alongside stats', async (t) => {
  const env = await setup(t)
  const target = path.join(env.project, 'AGENTS.md')
  const doc = await env.module.methods['agents.read']({ path: target })
  const content = `${doc.text}extra line\n`
  const diff = await env.module.methods['agents.diff']({ path: doc.path, content })
  assert.equal(diff.stats.added, diff.added)
  assert.equal(diff.stats.removed, diff.removed)
  assert.equal(typeof diff.nextBytes, 'number')
  assert.equal(diff.nextBytes, Buffer.byteLength(content, 'utf8'))
})

test('agents: authorizePath works when the session cwd contains a symlinked ancestor', async (t) => {
  let sessionCwd = ''
  const env = await setup(t, {
    services: {
      sessionQuery: {
        listSessions: async () => (sessionCwd === '' ? [] : [{ header: { id: 'session-link', cwd: sessionCwd, createdAt: 1 } }]),
      },
    },
  })
  const link = path.join(env.home, 'link-proj')
  await symlink(env.project, link)
  sessionCwd = path.join(link, 'sub')
  const files = await env.module.methods['agents.files']({})
  const item = files.items.find((entry) => entry.path === path.join(sessionCwd, 'AGENTS.md'))
  assert.ok(item, `expected the symlinked cwd file in ${JSON.stringify(files.items.map((entry) => entry.path))}`)
  const doc = await env.module.methods['agents.read']({ path: item.path })
  assert.equal(doc.available, true)
})

test('agents.files marks an alias symlink candidate as not editable', async (t) => {
  const env = await setup(t, {
    files: (targets) => ({
      [path.join(targets.dshHome, 'AGENTS.md')]: '# Global\n\n- global rule\n',
      [path.join(targets.project, 'AGENTS.md')]: '# Project\n\n- project rule\n',
    }),
  })
  await symlink(path.join(env.project, 'AGENTS.md'), path.join(env.project, 'CLAUDE.md'))
  const files = await env.module.methods['agents.files']({})
  const claude = files.items.find((item) => item.fileName === 'CLAUDE.md')
  assert.ok(claude, 'the alias candidate is still listed')
  assert.equal(claude.deduped, true)
  assert.equal(claude.editable, false)
})

test('AG-02 perf: missing candidate paths skip remote fs.resolve/stat so slow sandbox fs never stalls discovery', async (t) => {
  const fsStats = []
  const slowFs = {
    async resolve(abs) {
      return { path: abs }
    },
    async stat(target) {
      const p = String(target?.path ?? target)
      fsStats.push(p)
      await new Promise((r) => setTimeout(r, 200))
      const st = await stat(p).catch((e) => e)
      if (st instanceof Error || st === null) {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      }
      return { path: p, type: 'file', version: 'v1' }
    },
    async readBytes() { throw new Error('unused') },
  }
  const env = await setup(t, { maxBytes: 65536, services: { fs: slowFs } })
  fsStats.length = 0
  const started = Date.now()
  const result = await env.module.methods['agents.render']({ cwd: env.cwd })
  const elapsed = Date.now() - started
  assert.equal(result.available, true, JSON.stringify(result).slice(0, 300))
  assert.ok(elapsed < 1200, `discovery must stay fast (took ${elapsed}ms)`)
  assert.ok(fsStats.length <= 6, `fs.stat must only run for files that exist locally, got ${fsStats.length} calls: ${fsStats.join(', ')}`)
})


test('AG-03 perf: resolveCwd caches known session directories across concurrent requests (no listSessions storm)', async (t) => {
  const env = await setup(t, { maxBytes: 65536 })
  const query = env.core.ctx.get('sessionQuery')
  let listCalls = 0
  const orig = query.listSessions.bind(query)
  query.listSessions = async (...args) => { listCalls += 1; return orig(...args) }
  const results = await Promise.all([
    env.module.methods['agents.files']({ cwd: env.cwd }),
    env.module.methods['agents.render']({ cwd: env.cwd }),
    env.module.methods['agents.files']({ cwd: env.cwd }),
  ])
  for (const r of results) assert.equal(r.available, true)
  assert.ok(listCalls <= 1, `three concurrent calls on one cwd must share cwd resolution, listSessions called ${listCalls} times`)
})
