/**
 * Templates module contract:
 *  - built-in templates ship with the package (>= 5, all categories present) and
 *    are read-only;
 *  - `{{name}}` variables render with explicit missing/auto/ignored reporting;
 *  - executable content is rejected in template documents, imports and values;
 *  - apply previews the diff first and delegates the only host write to module A,
 *    degrading to `not_supported` when module A is absent;
 *  - user-template CRUD only ever touches the plugin's own directory.
 */
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { createCore, normalizeConfig } from '../lib/core/index.js'
import createTemplatesModule from '../lib/modules/g-templates.js'
import { localDayKey, sha256Hex } from '../lib/core/util.js'
import { fakeCtx, makeTempHome, testConfig } from './helpers.mjs'

const AUTH = { perm: { authenticated: true } }

/**
 * @param {import('node:test').TestContext} t
 * @param {{ saves?: Record<string, unknown>, saveError?: any, withRegistry?: boolean }} [options]
 */
async function setup(t, options = {}) {
  const home = await makeTempHome(t)
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const ctx = fakeCtx({ services: options.services ?? {} })
  const config = normalizeConfig(testConfig({ storageDir: path.join(home, 'acc') }))
  const core = createCore({ ctx, config, log: { info() {}, warn() {}, error() {} } })
  core.version = '0.1.0-test'
  /** @type {Array<{ method: string, params: Record<string, unknown> }>} */
  const calls = []
  if (options.withRegistry !== false) {
    core.registry = {
      list: () => [],
      dispatch: async (method, params, context) => {
        calls.push({ method, params, context })
        if (options.saveError !== undefined) throw options.saveError
        if (method === 'agents.save') {
          return options.saves ?? {
            path: params.path,
            hash: 'b'.repeat(64),
            bytes: String(params.content).length,
            writtenAt: new Date().toISOString(),
            backup: { name: '2026-11-28T21-00-00-000Z.md', createdAt: new Date().toISOString() },
            eol: 'lf',
            trailingNewline: true,
            bom: false,
            applied: true,
          }
        }
        const error = new Error(`未知方法：${method}`)
        error.code = 'not_found'
        throw error
      },
    }
  }
  const module = createTemplatesModule(core)
  await core.storage.ensureLayout()
  await module.init()
  return { home, core, module, calls }
}

test('templates: built-ins ship with every category and are read-only', async (t) => {
  const { module } = await setup(t)
  const listed = await module.methods['templates.list']({})
  assert.ok(listed.builtin >= 5, 'at least five built-in templates are required')
  assert.equal(listed.total, listed.items.length)
  assert.equal(listed.truncated, false)
  assert.equal(listed.problem, null)
  const categories = new Set(listed.items.filter((item) => item.source === 'builtin').map((item) => item.category))
  for (const category of ['agents', 'convention', 'persona', 'tooling', 'diagnostics']) {
    assert.ok(categories.has(category), `built-in category missing: ${category}`)
  }
  for (const item of listed.items) {
    assert.equal(item.source, 'builtin')
    assert.equal(typeof item.title.zh, 'string')
    assert.equal(typeof item.title.en, 'string')
    assert.ok(item.bytes > 0)
    assert.ok(item.valid !== false)
  }

  const persona = await module.methods['templates.list']({ category: 'persona' })
  assert.equal(persona.items.length, 1)
  assert.ok(persona.items.every((item) => item.category === 'persona'))

  const searched = await module.methods['templates.list']({ query: 'skeleton' })
  assert.ok(searched.items.length >= 2)
  assert.ok(searched.items.every((item) => `${item.id} ${item.title.en}`.toLowerCase().includes('skeleton')))

  await assert.rejects(() => module.methods['templates.list']({ category: 'nope' }), (error) => error.code === 'bad_request')

  const detail = await module.methods['templates.get']({ id: 'agents-md-skeleton' })
  assert.equal(detail.builtin, true)
  assert.match(detail.content, /\{\{projectName\}\}/)
  assert.ok(detail.placeholders.some((entry) => entry.name === 'projectName' && entry.declared === true))
  assert.ok(detail.placeholders.some((entry) => entry.name === 'date' && entry.auto === true))
  await assert.rejects(() => module.methods['templates.get']({ id: 'missing-template' }), (error) => error.code === 'not_found')
})

test('templates: preview renders variables with missing, auto and ignored reporting (render RPC removed)', async (t) => {
  const { module, home } = await setup(t)
  assert.equal(module.methods['templates.render'], undefined)
  const target = path.join(home, 'AGENTS.md')
  await writeFile(target, '# Old\n', 'utf8')

  const unset = await module.methods['templates.preview']({ id: 'agents-md-skeleton', path: target, variables: {} })
  assert.ok(unset.variables.missing.includes('projectName'))
  assert.ok(unset.variables.missing.includes('projectPurpose'))
  assert.deepEqual(unset.variables.autoFilled, ['date'])
  assert.match(unset.diff, /\{\{projectName\}\}/)

  const rendered = await module.methods['templates.preview']({
    id: 'agents-md-skeleton', path: target,
    variables: { projectName: 'order-service', projectPurpose: 'orders REST API' },
  })
  assert.deepEqual(rendered.variables.missing, [])
  assert.match(rendered.diff, /\+\s*# order-service|# order-service/)
  assert.match(rendered.diff, /orders REST API/)

  const extra = await module.methods['templates.preview']({
    id: 'agents-md-skeleton', path: target,
    variables: { projectName: 'x', projectPurpose: 'y', unrelated: 'z' },
  })
  assert.deepEqual(extra.variables.ignored, ['unrelated'])

  const nested = await module.methods['templates.preview']({
    id: 'agents-md-skeleton', path: target,
    variables: { projectName: '{{projectPurpose}}', projectPurpose: 'p' },
  })
  assert.match(nested.diff, /\{\{projectPurpose\}\}/, 'values are substituted as inert text')
})

test('templates: executable content is rejected in documents, imports and values', async (t) => {
  const { module, home } = await setup(t)
  const base = {
    schemaVersion: 1,
    id: 'evil',
    category: 'agents',
    title: { zh: '恶意', en: 'Evil' },
    target: 'AGENTS.md',
  }
  const payloads = [
    { ...base, content: 'run !!js process.exit(1)' },
    { ...base, content: 'hello <script>alert(1)</script>' },
    { ...base, content: 'please eval( "x" )' },
    { ...base, content: 'new Function("return 1")' },
    { ...base, content: '<img onerror="alert(1)">' },
    { ...base, content: 'see javascript:alert(1)' },
  ]
  for (const payload of payloads) {
    await assert.rejects(
      () => module.methods['templates.create']({ template: payload }, AUTH),
      (error) => error.code === 'unprocessable',
      `executable content must be rejected: ${payload.content}`,
    )
  }

  await assert.rejects(
    () => module.methods['templates.create'](
      { template: { ...base, content: 'safe text', variables: [{ name: 'x', default: 'eval(1)' }] } },
      AUTH,
    ),
    (error) => error.code === 'unprocessable',
  )

  await assert.rejects(
    () => module.methods['templates.preview']({ id: 'agents-md-skeleton', path: path.join(home, 'AGENTS.md'), variables: { projectName: '<script>x</script>' } }),
    (error) => error.code === 'unprocessable',
  )

  await assert.rejects(
    () => module.methods['templates.import']({ document: { ...base, content: '!!js x', source: 'user' } }, AUTH),
    (error) => error.code === 'unprocessable',
  )

  // The same gate rejects a built-in document that would be smuggled in by name.
  await assert.rejects(
    () => module.methods['templates.create']({ template: { ...base, id: 'agents-md-skeleton', content: 'x' } }, AUTH),
    (error) => error.code === 'conflict',
  )
})

test('templates: preview diffs the target file without writing it', async (t) => {
  const { home, module } = await setup(t)
  const target = path.join(home, 'AGENTS.md')
  await writeFile(target, '# Old\nline two\n', 'utf8')

  const preview = await module.methods['templates.preview']({
    id: 'agents-md-skeleton',
    path: target,
    variables: { projectName: 'demo', projectPurpose: 'demo purpose' },
  })
  assert.equal(preview.path, target)
  assert.equal(preview.exists, true)
  assert.equal(preview.currentHash, sha256Hex('# Old\nline two\n'))
  assert.equal(preview.currentBytes, Buffer.byteLength('# Old\nline two\n'))
  assert.equal(preview.writable, true)
  assert.equal(preview.changed, true)
  assert.ok(preview.added > 0)
  assert.ok(preview.removed > 0)
  assert.match(preview.diff, /^--- a/m)
  assert.match(preview.diff, /^\+# demo/m)
  assert.match(preview.diff, /^-# Old/m)
  assert.equal(await readFile(target, 'utf8'), '# Old\nline two\n', 'preview must not write')

  const missing = await module.methods['templates.preview']({
    id: 'agents-md-skeleton',
    path: path.join(home, 'CLAUDE.md'),
    variables: { projectName: 'demo', projectPurpose: 'demo purpose' },
  })
  assert.equal(missing.exists, false)
  assert.equal(missing.currentHash, null)
  assert.ok(missing.added > 0)
  assert.equal(missing.writable, true)

  await assert.rejects(
    () => module.methods['templates.preview']({ id: 'agents-md-skeleton', path: '/etc/passwd' }),
    (error) => error.code === 'forbidden',
  )
  // A file inside the read roots is still refused unless it is an instruction
  // file: the preview must not become a generic file-read primitive.
  const plain = path.join(home, 'notes.md')
  await writeFile(plain, 'secret\n', 'utf8')
  await assert.rejects(
    () => module.methods['templates.preview']({ id: 'agents-md-skeleton', path: plain }),
    (error) => error.code === 'forbidden',
  )
})

test('templates: apply delegates to module A with the optimistic-lock hash and a backup note', async (t) => {
  const { home, module, calls } = await setup(t)
  const target = path.join(home, 'AGENTS.md')
  await writeFile(target, '# Old\n', 'utf8')

  const preview = await module.methods['templates.preview']({
    id: 'agents-md-minimal',
    path: target,
    variables: { projectName: 'demo' },
  })
  const result = await module.methods['templates.apply'](
    { id: 'agents-md-minimal', path: target, variables: { projectName: 'demo' }, expectedHash: preview.currentHash },
    AUTH,
  )
  assert.equal(result.available, true)
  assert.equal(result.applied, true)
  assert.equal(result.path, target)
  assert.equal(result.backup.name, '2026-11-28T21-00-00-000Z.md')

  const save = calls.find((call) => call.method === 'agents.save')
  assert.ok(save !== undefined, 'apply must call agents.save')
  assert.equal(save.params.path, target)
  assert.equal(save.params.expectedHash, preview.currentHash)
  assert.equal(save.params.note, 'template:agents-md-minimal')
  assert.equal(save.context.perm.authenticated, true, 'module A permission context must be forwarded')
  assert.match(String(save.params.content), /^# demo/m)

  const audit = await readFile(coreAudit(t, home), 'utf8')
  assert.match(audit, /"op":"templates\.apply"/)
})

/** @param {import('node:test').TestContext} _t @param {string} home */
function coreAudit(_t, home) {
  return path.join(home, 'acc', 'audit.jsonl')
}

test('templates: apply maps conflicts and never writes an unchanged or missing target', async (t) => {
  const { home, module } = await setup(t)
  const target = path.join(home, 'AGENTS.md')
  await writeFile(target, '# Old\n', 'utf8')

  await assert.rejects(
    () => module.methods['templates.apply'](
      { id: 'agents-md-minimal', path: target, variables: { projectName: 'demo' }, expectedHash: 'f'.repeat(64) },
      AUTH,
    ),
    (error) => error.code === 'conflict',
  )
  assert.equal(await readFile(target, 'utf8'), '# Old\n')

  const missing = await module.methods['templates.apply'](
    { id: 'agents-md-minimal', path: path.join(home, 'CLAUDE.md'), variables: { projectName: 'demo' }, expectedHash: null },
    AUTH,
  )
  assert.equal(missing.available, false)
  assert.equal(missing.code, 'not_supported')
  assert.match(missing.reason, /不存在/)
})

test('templates: apply degrades to not_supported when module A is unavailable', async (t) => {
  const unavailable = Object.assign(new Error('未知方法：agents.save'), { code: 'not_found' })
  const { home, module } = await setup(t, { saveError: unavailable })
  const target = path.join(home, 'AGENTS.md')
  await writeFile(target, '# Old\n', 'utf8')
  const result = await module.methods['templates.apply'](
    { id: 'agents-md-minimal', path: target, variables: { projectName: 'demo' }, expectedHash: sha256Hex('# Old\n') },
    AUTH,
  )
  assert.equal(result.available, false)
  assert.equal(result.code, 'not_supported')
  assert.match(result.reason, /模块 A/)
  assert.match(result.hint, /AGENTS\.md/)
  assert.equal(await readFile(target, 'utf8'), '# Old\n', 'a blocked apply must not touch the target')

  const noRegistry = await setup(t, { withRegistry: false })
  const isolatedTarget = path.join(noRegistry.home, 'AGENTS.md')
  await writeFile(isolatedTarget, '# Old\n', 'utf8')
  const blocked = await noRegistry.module.methods['templates.apply'](
    { id: 'agents-md-minimal', path: isolatedTarget, variables: { projectName: 'demo' }, expectedHash: sha256Hex('# Old\n') },
    AUTH,
  )
  assert.equal(blocked.code, 'not_supported')
  assert.match(blocked.reason, /注册表/)
})

test('templates: a module A conflict propagates as an HTTP conflict', async (t) => {
  const conflictError = Object.assign(new Error('文件已被外部修改'), { code: 'conflict', hint: 'expected=…; actual=…' })
  const { home, module } = await setup(t, { saveError: conflictError })
  const target = path.join(home, 'AGENTS.md')
  await writeFile(target, '# Old\n', 'utf8')
  await assert.rejects(
    () => module.methods['templates.apply'](
      { id: 'agents-md-minimal', path: target, variables: { projectName: 'demo' }, expectedHash: sha256Hex('# Old\n') },
      AUTH,
    ),
    (error) => error.code === 'conflict',
  )
})

test('templates: user template CRUD stays inside the plugin directory', async (t) => {
  const { home, core, module } = await setup(t)
  const document = {
    schemaVersion: 1,
    id: 'team-notes',
    category: 'convention',
    title: { zh: '团队约定', en: 'Team conventions' },
    description: { zh: '团队补充约定', en: 'Team additions' },
    target: 'AGENTS.md',
    tags: ['team'],
    variables: [],
    content: '## 团队约定\n\n- 每个 PR 必须有一个审阅者。\n',
  }
  const created = await module.methods['templates.create']({ template: document }, AUTH)
  assert.equal(created.template.source, 'user')
  assert.equal(created.template.id, 'team-notes')
  assert.ok(created.template.createdAt)

  const listed = await module.methods['templates.list']({})
  assert.equal(listed.user, 1)
  const row = listed.items.find((item) => item.id === 'team-notes')
  assert.equal(row.source, 'user')
  assert.equal(row.category, 'convention')

  const detail = await module.methods['templates.get']({ id: 'team-notes' })
  assert.match(detail.content, /每个 PR 必须有一个审阅者/)

  const updated = await module.methods['templates.update'](
    { id: 'team-notes', template: { ...document, content: '## 团队约定\n\n- 两个审阅者。\n' } },
    AUTH,
  )
  assert.match(updated.template.content, /两个审阅者/)
  assert.equal(updated.template.createdAt, created.template.createdAt)

  await assert.rejects(
    () => module.methods['templates.update'](
      { id: 'agents-md-skeleton', template: { ...document, id: 'agents-md-skeleton' } },
      AUTH,
    ),
    (error) => error.code === 'forbidden',
  )
  await assert.rejects(
    () => module.methods['templates.delete']({ id: 'agents-md-skeleton', confirm: true }, AUTH),
    (error) => error.code === 'forbidden',
  )
  await assert.rejects(
    () => module.methods['templates.delete']({ id: 'team-notes' }, AUTH),
    (error) => error.code === 'bad_request',
  )

  // Every user document lives under the plugin's own templates directory.
  const stored = JSON.parse(await readFile(path.join(core.storage.paths.templates, 'team-notes.json'), 'utf8'))
  assert.equal(stored.id, 'team-notes')

  await module.methods['templates.delete']({ id: 'team-notes', confirm: true }, AUTH)
  await assert.rejects(() => module.methods['templates.get']({ id: 'team-notes' }), (error) => error.code === 'not_found')
  assert.equal((await module.methods['templates.list']({})).user, 0)
  assert.equal(path.dirname(path.join(core.storage.paths.templates, 'team-notes.json')).startsWith(path.resolve(home)), true)
})

test('templates: export/import round-trips a user template and validates provenance', async (t) => {
  const { module } = await setup(t)
  const document = {
    schemaVersion: 1,
    id: 'portable',
    category: 'tooling',
    title: { zh: '可移植片段', en: 'Portable snippet' },
    target: 'AGENTS.md',
    tags: [],
    variables: [],
    content: '## 工具\n\n- 只读优先。\n',
  }
  await module.methods['templates.create']({ template: document }, AUTH)
  const exported = await module.methods['templates.export']({ id: 'portable' })
  assert.equal(exported.filename, 'portable.json')
  assert.equal(exported.document.source, 'user')
  assert.equal(exported.provenance.source, 'user')
  assert.equal(exported.document.schemaVersion, 1)

  await module.methods['templates.delete']({ id: 'portable', confirm: true }, AUTH)
  const imported = await module.methods['templates.import']({ document: exported.document }, AUTH)
  assert.equal(imported.imported, 'portable')
  assert.equal(imported.overwritten, false)
  await assert.rejects(() => module.methods['templates.import']({ document: exported.document }, AUTH), (error) => error.code === 'conflict')
  const overwrite = await module.methods['templates.import']({ document: exported.document, overwrite: true }, AUTH)
  assert.equal(overwrite.overwritten, true)

  const builtinSource = { ...exported.document, id: 'copy-of-builtin', source: 'builtin' }
  await assert.rejects(() => module.methods['templates.import']({ document: builtinSource }, AUTH), (error) => error.code === 'forbidden')
  const builtinId = { ...exported.document, id: 'agents-md-skeleton' }
  await assert.rejects(() => module.methods['templates.import']({ document: builtinId }, AUTH), (error) => error.code === 'conflict')

  const list = await module.methods['templates.list']({})
  assert.ok(list.builtin >= 5)
  assert.equal(list.user, 1)
})

test('templates: invalid user documents are reported, not executed or silently dropped', async (t) => {
  const { core, module } = await setup(t)
  await writeFile(path.join(core.storage.paths.templates, 'broken.json'), '{ not json', 'utf8')
  await writeFile(
    path.join(core.storage.paths.templates, 'bad-schema.json'),
    JSON.stringify({ schemaVersion: 1, id: 'bad-schema', category: 'nope', title: { zh: 'x', en: 'x' }, content: 'x' }),
    'utf8',
  )
  const listed = await module.methods['templates.list']({})
  assert.equal(listed.user, 2)
  const broken = listed.items.find((item) => item.id === 'broken')
  assert.equal(broken.invalid, true)
  const badSchema = listed.items.find((item) => item.id === 'bad-schema')
  assert.equal(badSchema.invalid, true)
  assert.match(badSchema.title.zh, /bad-schema/)
  await assert.rejects(() => module.methods['templates.get']({ id: 'bad-schema' }), (error) => error.code === 'unprocessable')

  const list2 = await module.methods['templates.list']({})
  assert.equal(list2.items.filter((it) => it.invalid === true).length, 2)
  assert.equal(module.methods['templates.summary'], undefined)
})

test('templates: mutations require authentication', async (t) => {
  const { module } = await setup(t)
  const document = {
    schemaVersion: 1,
    id: 'needs-auth',
    category: 'agents',
    title: { zh: '认证', en: 'Auth' },
    content: 'hello',
  }
  await assert.rejects(
    () => module.methods['templates.create']({ template: document }, { perm: { authenticated: false } }),
    (error) => error.code === 'forbidden',
  )
  await assert.rejects(
    () => module.methods['templates.apply']({ id: 'agents-md-minimal', path: 'AGENTS.md' }, { perm: { authenticated: false } }),
    (error) => error.code === 'forbidden',
  )
})

test('templates: the remaining client pages render through ACC.api only', async () => {
  // The template picker now lives in the AGENTS.md page as a modal; the
  // standalone Templates page was removed from the UI. Backend methods remain.
  const root = path.resolve(import.meta.dirname, '..', 'src', 'client')
  for (const page of ['diagnostics.js', 'agents.js']) {
    const source = await readFile(path.join(root, 'pages', page), 'utf8')
    assert.match(source, /ACC\.registerPage\(/)
    assert.match(source, /ACC\.api\(/)
    assert.equal(/\bfetch\s*\(/.test(source), false, `${page} must not call fetch directly`)
    assert.equal(/\brequire\s*\(/.test(source), false, `${page} must not require host packages`)
    assert.equal(/document\.body/.test(source), false)
  }
  const agents = await readFile(path.join(root, 'pages', 'agents.js'), 'utf8')
  assert.match(agents, /C\.Modal/)
  assert.match(agents, /C\.Code/)
  assert.match(agents, /templates\.list/)
  const diagnostics = await readFile(path.join(root, 'pages', 'diagnostics.js'), 'utf8')
  assert.match(diagnostics, /C\.Notice/)
  assert.match(diagnostics, /C\.Badge/)
  assert.equal(await readFile(path.join(root, 'pages', 'templates.js'), 'utf8').then(() => true, () => false), false, 'the standalone templates page is gone')
})

test('templates: apply writes through the real AGENTS.md save pipeline (integration)', async (t) => {
  // Cross-module contract: module G renders, module A owns the only host write.
  // A missing module A file counts as an unavailable integration, not a failure.
  let createAgentsModule
  try {
    createAgentsModule = (await import('../lib/modules/a-agents.js')).default
  } catch (error) {
    t.skip(`module A unavailable: ${String(error && error.message)}`)
    return
  }
  const home = await makeTempHome(t)
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const ctx = {
    get() {
      throw new Error('no service')
    },
    logger: { info() {}, warn() {}, error() {} },
    effect(factory) {
      return factory()
    },
    inject(_deps, callback) {
      return callback(this)
    },
  }
  const config = normalizeConfig(testConfig({ storageDir: path.join(home, 'acc') }))
  const core = createCore({ ctx, config, log: { info() {}, warn() {}, error() {} } })
  core.version = '0.1.0-test'
  await core.storage.ensureLayout()
  const agents = createAgentsModule(core)
  if (typeof agents.init === 'function') await agents.init()
  const templates = createTemplatesModule(core)
  await templates.init()
  core.registry = {
    list: () => [],
    dispatch: async (method, params, context) => {
      const handler = agents.methods[method]
      if (typeof handler !== 'function') {
        const error = new Error(`未知方法：${method}`)
        error.code = 'not_found'
        throw error
      }
      return handler(params, context)
    },
  }

  const target = path.join(home, 'AGENTS.md')
  await writeFile(target, '# Existing rules\n\n- keep it short\n', 'utf8')
  const preview = await templates.methods['templates.preview']({
    id: 'agents-md-minimal',
    path: target,
    variables: { projectName: 'integrated' },
  })
  assert.equal(preview.exists, true)
  assert.equal(preview.writable, true)

  const applied = await templates.methods['templates.apply'](
    { id: 'agents-md-minimal', path: target, variables: { projectName: 'integrated' }, expectedHash: preview.currentHash },
    AUTH,
  )
  assert.equal(applied.available, true)
  assert.equal(applied.applied, true)
  assert.match(applied.after.hash, /^[0-9a-f]{64}$/)

  const onDisk = await readFile(target, 'utf8')
  assert.match(onDisk, /^# integrated/m)
  const backups = await core.storage.listBackups(target)
  assert.equal(backups.length, 1, 'module A must back up the original content before writing')
  const backup = await core.storage.readBackup(target, backups[0].name)
  assert.equal(backup.text, '# Existing rules\n\n- keep it short\n')
  const audit = await readFile(core.storage.paths.audit, 'utf8')
  assert.match(audit, /"op":"templates\.apply"/)
})

test('templates.update: concurrent updates cannot lose each other', async (t) => {
  // Two writers read the same document. With the read inside the lock the second
  // sees the first one's write, so createdAt is preserved and neither call fails;
  // without it they could interleave read and write.
  const { module, home } = await setup(t)
  const template = {
    id: 'race-doc',
    category: 'convention',
    title: { zh: '并发', en: 'race' },
    description: { zh: '并发', en: 'race' },
    content: '# v1\n',
  }
  const created = await module.methods['templates.create']({ template }, AUTH)
  const [a, b] = await Promise.all([
    module.methods['templates.update']({ id: 'race-doc', template: { ...created.template, content: '# a\n' } }, AUTH),
    module.methods['templates.update']({ id: 'race-doc', template: { ...created.template, content: '# b\n' } }, AUTH),
  ])
  assert.equal(a.template.content.length > 0, true)
  assert.equal(b.template.content.length > 0, true)
  const read = await module.methods['templates.get']({ id: 'race-doc' }, AUTH)
  // `get` returns the summary (which exposes updatedAt) plus the rendered content;
  // createdAt is checked through the stored document so the merge is observable.
  const stored = JSON.parse(await readFile(path.join(home, 'acc', 'templates', 'race-doc.json'), 'utf8'))
  assert.equal(stored.createdAt, created.template.createdAt, 'createdAt survives both writers')
  assert.match(read.content, /# [ab]\n/, 'one of the two writes is the final document')
})

test('templates: preview accepts a custom instructionFileCandidates name', async (t) => {
  const { home, module } = await setup(t, {
    services: {
      configEditor: {
        configuration: () => [{
          entry: { options: { id: 'agent-instructions', name: '@deepseek-ai/dsh-agent-instructions', config: {} } },
          inherited: { instructionFileCandidates: ['CUSTOM.md'], localInstructionFileCandidates: ['CUSTOM.local.md'] },
          override: {},
        }],
      },
    },
  })
  const target = path.join(home, 'CUSTOM.md')
  await writeFile(target, '# Old\n', 'utf8')
  const preview = await module.methods['templates.preview']({
    id: 'agents-md-minimal',
    path: target,
    variables: { projectName: 'demo' },
  })
  assert.equal(preview.path, target)
  assert.equal(preview.exists, true)
  assert.match(preview.diff, /^\+# demo/m)

  await writeFile(path.join(home, 'EVIL.md'), '# Evil\n', 'utf8')
  await assert.rejects(
    () => module.methods['templates.preview']({ id: 'agents-md-minimal', path: path.join(home, 'EVIL.md'), variables: { projectName: 'demo' } }),
    (error) => error.code === 'forbidden',
  )
  await assert.rejects(
    () => module.methods['templates.preview']({ id: 'agents-md-minimal', path: path.join(home, '..', 'CUSTOM.md'), variables: { projectName: 'demo' } }),
    (error) => error.code === 'forbidden' || error.code === 'bad_request',
  )
})
