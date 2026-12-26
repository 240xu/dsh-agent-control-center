/**
 * G · Template center — built-in templates shipped with the package, user
 * templates in the plugin's own directory, and an apply path that delegates the
 * only host write to module A's save pipeline (backup + optimistic lock).
 *
 * Built-in documents live in `<package>/templates/*.json` and are read-only.
 * User documents live in `$DSH_HOME/dsh-agent-control-center/templates/` and are
 * the only templates this module may create, update or delete.
 * Templates are data: `{{name}}` placeholders are substituted as text and any
 * document carrying executable content is rejected by schema validation.
 *
 * @module dsh-agent-control-center/modules/templates
 */
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { listDirSafe, readTextSafe } from '../core/atomic.js'
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../core/errors.js'
import { capList, isPlainObject, localDayKey, nowIso, paramsObject, sha256Hex, strParam } from '../core/util.js'

/** Directory holding the shipped templates (this file is `lib/modules/`). */
const BUILTIN_DIR = path.resolve(import.meta.dirname, '..', '..', 'templates')
/** Template document schema version. */
const SCHEMA_VERSION = 1
/** Hard caps that keep one template a document, not a payload drop. */
const MAX_CONTENT_BYTES = 64 * 1024
const MAX_RENDER_BYTES = 256 * 1024
const MAX_VARIABLES = 30
const MAX_TEMPLATES = 200
/** Template categories, in display order. */
const CATEGORIES = Object.freeze(['agents', 'convention', 'persona', 'tooling', 'diagnostics'])
const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,39}$/
const ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,79}$/
const PLACEHOLDER_PATTERN = /\{\{\s*([A-Za-z_][A-Za-z0-9_]{0,39})\s*\}\}/g
/** Variables the host fills when the user supplies none. */
const AUTO_VARIABLES = Object.freeze(['date', 'today', 'timestamp'])
/**
 * Executable-content denylist. Templates are plain text documents; a template
 * that could be evaluated (Cordis `!!js`, an inline script, eval, a function
 * constructor, an event-handler attribute) is rejected at the boundary.
 */
const FORBIDDEN_CONTENT = Object.freeze([
  ['cordis-js-tag', /!!js\b/],
  ['script-tag', /<\s*\/?\s*script\b/i],
  ['javascript-uri', /javascript\s*:/i],
  ['eval-call', /\beval\s*\(/],
  ['function-constructor', /\bnew\s+Function\s*\(/i],
  ['dynamic-import', /\bimport\s*\(/],
  ['require-call', /\brequire\s*\(/],
  ['event-handler', /\bon(?:error|click|load|mouseover|focus|submit|change|input|keydown|keyup|wheel|drag|drop)\s*=/i],
  ['html-frame', /<\s*(?:iframe|object|embed)\b/i],
  ['data-html', /data\s*:\s*text\/html/i],
])

/** @param {unknown} value @returns {boolean} */
function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0
}

/**
 * @param {unknown} value
 * @param {{ required?: boolean, max?: number }} [options]
 * @returns {boolean}
 */
function isLocalized(value, options = {}) {
  const required = options.required !== false
  if (value === undefined || value === null) return required === false
  if (!isPlainObject(value)) return false
  const zh = value.zh
  const en = value.en
  if (!isNonEmptyString(zh) || !isNonEmptyString(en)) return false
  const max = options.max ?? 400
  return zh.length <= max && en.length <= max
}

/**
 * Scan one string for known executable constructs.
 * @param {string} text
 * @param {string} field
 * @param {string[]} problems
 */
function scanExecutableContent(text, field, problems) {
  for (const [name, pattern] of FORBIDDEN_CONTENT) {
    if (pattern.test(text)) problems.push(`${field}: 含可执行内容（${name}）`)
  }
}

/**
 * Validate one template document and return a normalized copy.
 * Rejects executable content, unknown categories, oversized payloads and
 * documents whose id does not match the storage name.
 * @param {unknown} raw
 * @param {{ name?: string, source: 'builtin' | 'user' }} options
 * @returns {{ ok: true, value: Record<string, any> } | { ok: false, problems: string[] }}
 */
function validateTemplate(raw, options) {
  const problems = []
  if (!isPlainObject(raw)) return { ok: false, problems: ['模板必须是 JSON 对象'] }
  const doc = raw
  if (doc.schemaVersion !== undefined && doc.schemaVersion !== SCHEMA_VERSION) {
    problems.push(`schemaVersion 必须是 ${SCHEMA_VERSION}`)
  }
  if (!isNonEmptyString(doc.id) || !ID_PATTERN.test(doc.id)) {
    problems.push('id 必须是 1-80 位小写字母/数字/._-')
  } else if (options.name !== undefined && doc.id !== options.name) {
    problems.push('id 必须与模板文件名一致')
  }
  if (!isNonEmptyString(doc.category) || !CATEGORIES.includes(doc.category)) {
    problems.push(`category 必须是 ${CATEGORIES.join('/')} 之一`)
  }
  if (!isLocalized(doc.title, { max: 200 })) problems.push('title 必须是 {zh,en} 双语字符串（≤200 字）')
  if (doc.description !== undefined && !isLocalized(doc.description, { required: false, max: 1000 })) {
    problems.push('description 必须是 {zh,en} 双语字符串（≤1000 字）')
  }
  if (doc.target !== undefined) {
    if (typeof doc.target !== 'string' || doc.target.length > 200 || path.isAbsolute(doc.target) || doc.target.split('/').includes('..')) {
      problems.push('target 必须是相对文件名（不含 ..、非绝对路径、≤200 字）')
    }
  }
  if (doc.tags !== undefined) {
    if (!Array.isArray(doc.tags) || doc.tags.length > 20) problems.push('tags 必须是最多 20 个字符串的数组')
    else if (doc.tags.some((tag) => typeof tag !== 'string' || tag.length > 40)) problems.push('tags 每个元素必须是 ≤40 字的字符串')
  }
  /** @type {Array<Record<string, any>>} */
  const variables = []
  if (doc.variables !== undefined) {
    if (!Array.isArray(doc.variables) || doc.variables.length > MAX_VARIABLES) {
      problems.push(`variables 必须是最多 ${MAX_VARIABLES} 项的数组`)
    } else {
      const seen = new Set()
      for (const item of doc.variables) {
        if (!isPlainObject(item)) {
          problems.push('variables 的每一项必须是对象')
          continue
        }
        const name = item.name
        if (typeof name !== 'string' || !NAME_PATTERN.test(name)) {
          problems.push('变量名必须是 1-40 位标识符')
          continue
        }
        if (seen.has(name)) {
          problems.push(`变量重复：${name}`)
          continue
        }
        seen.add(name)
        if (item.label !== undefined && !isLocalized(item.label, { required: false, max: 200 })) {
          problems.push(`变量 ${name} 的 label 必须是 {zh,en} 双语字符串`)
        }
        for (const field of ['default', 'example']) {
          if (item[field] === undefined) continue
          if (typeof item[field] !== 'string' || item[field].length > 500) {
            problems.push(`变量 ${name} 的 ${field} 必须是 ≤500 字的字符串`)
            continue
          }
          scanExecutableContent(item[field], `variables.${name}.${field}`, problems)
        }
        if (item.required !== undefined && typeof item.required !== 'boolean') {
          problems.push(`变量 ${name} 的 required 必须是布尔值`)
        }
        variables.push({
          name,
          ...(item.label === undefined ? {} : { label: { zh: item.label.zh, en: item.label.en } }),
          ...(item.default === undefined ? {} : { default: item.default }),
          ...(item.example === undefined ? {} : { example: item.example }),
          ...(item.required === undefined ? {} : { required: item.required }),
        })
      }
    }
  }
  if (typeof doc.content !== 'string' || doc.content.length === 0) {
    problems.push('content 必须是非空字符串')
  } else if (Buffer.byteLength(doc.content, 'utf8') > MAX_CONTENT_BYTES) {
    problems.push(`content 超过 ${MAX_CONTENT_BYTES} 字节`)
  } else {
    scanExecutableContent(doc.content, 'content', problems)
  }
  if (typeof doc.title === 'object' && doc.title !== null) {
    for (const language of ['zh', 'en']) {
      const value = doc.title[language]
      if (typeof value === 'string') scanExecutableContent(value, `title.${language}`, problems)
    }
  }
  if (problems.length > 0) return { ok: false, problems: [...new Set(problems)].slice(0, 12) }
  return {
    ok: true,
    value: {
      schemaVersion: SCHEMA_VERSION,
      id: doc.id,
      category: doc.category,
      title: { zh: doc.title.zh, en: doc.title.en },
      ...(doc.description === undefined ? {} : { description: { zh: doc.description.zh, en: doc.description.en } }),
      ...(doc.target === undefined ? {} : { target: doc.target }),
      tags: Array.isArray(doc.tags) ? doc.tags.map((tag) => String(tag)) : [],
      variables,
      content: doc.content,
      ...(typeof doc.createdAt === 'string' ? { createdAt: doc.createdAt } : {}),
      ...(typeof doc.updatedAt === 'string' ? { updatedAt: doc.updatedAt } : {}),
    },
  }
}

/**
 * Extract the distinct `{{name}}` placeholders of one document, in order.
 * @param {string} content
 * @returns {string[]}
 */
function placeholdersOf(content) {
  const out = []
  for (const match of content.matchAll(PLACEHOLDER_PATTERN)) {
    if (!out.includes(match[1])) out.push(match[1])
  }
  return out
}

/**
 * @param {Record<string, any>} template
 * @param {Record<string, string>} provided
 * @returns {{ text: string, placeholders: string[], missing: string[], autoFilled: string[], ignored: string[] }}
 */
function renderTemplate(template, provided) {
  const placeholders = placeholdersOf(template.content)
  const declared = new Map((template.variables ?? []).map((variable) => [variable.name, variable]))
  const auto = { date: localDayKey(), today: localDayKey(), timestamp: nowIso() }
  /** @type {Record<string, string>} */
  const values = {}
  const missing = []
  const autoFilled = []
  for (const name of placeholders) {
    if (typeof provided[name] === 'string') {
      values[name] = provided[name]
      continue
    }
    const declaration = declared.get(name)
    if (declaration !== undefined && typeof declaration.default === 'string') {
      values[name] = declaration.default
      continue
    }
    if (AUTO_VARIABLES.includes(name)) {
      values[name] = auto[name]
      autoFilled.push(name)
      continue
    }
    missing.push(name)
  }
  const text = template.content.replace(PLACEHOLDER_PATTERN, (match, name) => (typeof values[name] === 'string' ? values[name] : match))
  const ignored = Object.keys(provided).filter((name) => !placeholders.includes(name))
  return { text, placeholders, missing, autoFilled, ignored }
}

/**
 * Parse and validate caller-supplied variables. Values are text only.
 * @param {unknown} raw
 * @returns {Record<string, string>}
 */
function validateVariables(raw) {
  if (raw === undefined || raw === null) return {}
  if (!isPlainObject(raw)) throw badRequest('variables 必须是对象')
  const keys = Object.keys(raw)
  if (keys.length > 50) throw badRequest('variables 变量过多（>50）')
  /** @type {Record<string, string>} */
  const out = {}
  let total = 0
  for (const key of keys) {
    if (!NAME_PATTERN.test(key)) throw badRequest(`变量名非法：${key}`)
    const value = raw[key]
    if (typeof value !== 'string') throw badRequest(`变量 ${key} 的值必须是字符串`)
    if (value.length > 20_000) throw badRequest(`变量 ${key} 的值超长（>20000）`)
    total += value.length
    if (total > 100_000) throw badRequest('变量总长度超限（>100000）')
    out[key] = value
  }
  // Variable values are substituted into the rendered document, so they pass
  // the same executable-content gate as template bodies.
  const problems = []
  for (const [key, value] of Object.entries(out)) scanExecutableContent(value, `variables.${key}`, problems)
  if (problems.length > 0) throw unprocessable(`变量值含可执行内容：${[...new Set(problems)].slice(0, 6).join('；')}`)
  return out
}

/**
 * Unified diff of two texts (line-level, 3 lines of context). A bounded LCS
 * keeps this linear enough for instruction files; very large inputs fall back to
 * a whole-file replacement summary instead of hanging.
 * @param {string} before
 * @param {string} after
 * @param {{ context?: number, maxLines?: number }} [options]
 * @returns {{ diff: string, added: number, removed: number, truncated: boolean }}
 */
function unifiedDiff(before, after, options = {}) {
  const context = options.context ?? 3
  const maxLines = options.maxLines ?? 4000
  const beforeLines = before.length === 0 ? [] : before.split('\n')
  const afterLines = after.length === 0 ? [] : after.split('\n')
  if (beforeLines.length + afterLines.length > maxLines * 2) {
    return {
      diff: '',
      added: afterLines.length,
      removed: beforeLines.length,
      truncated: true,
    }
  }
  /** @type {number[][]} */
  const lcs = Array.from({ length: beforeLines.length + 1 }, () => new Array(afterLines.length + 1).fill(0))
  for (let i = beforeLines.length - 1; i >= 0; i -= 1) {
    for (let j = afterLines.length - 1; j >= 0; j -= 1) {
      lcs[i][j] = beforeLines[i] === afterLines[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1])
    }
  }
  /** @type {Array<{ kind: '+' | '-' | ' ', line: string, before: number, after: number }>} */
  const ops = []
  let i = 0
  let j = 0
  while (i < beforeLines.length && j < afterLines.length) {
    if (beforeLines[i] === afterLines[j]) {
      ops.push({ kind: ' ', line: beforeLines[i], before: i + 1, after: j + 1 })
      i += 1
      j += 1
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      ops.push({ kind: '-', line: beforeLines[i], before: i + 1, after: j })
      i += 1
    } else {
      ops.push({ kind: '+', line: afterLines[j], before: i, after: j + 1 })
      j += 1
    }
  }
  while (i < beforeLines.length) {
    ops.push({ kind: '-', line: beforeLines[i], before: i + 1, after: j })
    i += 1
  }
  while (j < afterLines.length) {
    ops.push({ kind: '+', line: afterLines[j], before: i, after: j + 1 })
    j += 1
  }
  const added = ops.filter((op) => op.kind === '+').length
  const removed = ops.filter((op) => op.kind === '-').length
  const keep = new Set()
  for (let index = 0; index < ops.length; index += 1) {
    if (ops[index].kind === ' ') continue
    for (let cursor = Math.max(0, index - context); cursor <= Math.min(ops.length - 1, index + context); cursor += 1) keep.add(cursor)
  }
  /** @type {string[]} */
  const lines = ['--- a', '+++ b']
  let lastIndex = -2
  for (let index = 0; index < ops.length; index += 1) {
    if (!keep.has(index)) continue
    if (index !== lastIndex + 1) {
      const op = ops[index]
      lines.push(`@@ -${op.before},+${op.after} @@`)
    }
    lines.push(`${ops[index].kind}${ops[index].line}`)
    lastIndex = index
  }
  if (lines.length === 2) return { diff: '', added: 0, removed: 0, truncated: false }
  return { diff: lines.join('\n'), added, removed, truncated: false }
}

/**
 * @param {Record<string, any>} core
 */
export default function createModule(core) {
  const { storage, paths } = core
  /** @type {{ builtin: Array<Record<string, any>>, problem: string | null }} */
  const state = { builtin: [], problem: null }
  /** @type {Map<string, Record<string, any>>} */
  let builtinById = new Map()

  /** @param {string} id */
  function templatePath(id) {
    return path.join(storage.paths.templates, `${id}.json`)
  }

  /** @returns {Promise<void>} */
  /**
   * Read a bundled template, retrying a transient failure once. A parallel test
   * run can exhaust file descriptors for a moment; treating that as "this
   * deployment has no templates" would be a false report about the deployment.
   * @param {string} file
   * @returns {Promise<string>}
   */
  async function readFileWithRetry(file) {
    try {
      return await readFile(file, 'utf8')
    } catch (error) {
      const code = String(error?.code ?? '')
      if (code !== 'EMFILE' && code !== 'ENFILE' && code !== 'EAGAIN') throw error
      await new Promise((resolve) => setTimeout(resolve, 25))
      return await readFile(file, 'utf8')
    }
  }

  /** @param {string} dir @returns {Promise<Array<{ name: string, path: string, isFile: boolean }>>} */
  async function listDirWithRetry(dir) {
    try {
      return await listDirSafe(dir)
    } catch (error) {
      const code = String(error?.code ?? '')
      if (code !== 'EMFILE' && code !== 'ENFILE' && code !== 'EAGAIN') throw error
      await new Promise((resolve) => setTimeout(resolve, 25))
      return await listDirSafe(dir)
    }
  }

  async function loadBuiltin() {
    // The probe re-runs this after a transient failure, and a directory listing
    // under fd pressure is exactly the failure that used to leave the module
    // PARTIAL for the rest of the process.
    const entries = await listDirWithRetry(BUILTIN_DIR)
    const files = entries.filter((entry) => entry.isFile && entry.name.endsWith('.json'))
    /** @type {Array<Record<string, any>>} */
    const loaded = []
    const problems = []
    for (const file of files) {
      const name = file.name.slice(0, -5)
      let text
      try {
        text = await readFileWithRetry(file.path)
      } catch (error) {
        problems.push(`${name}: 读取失败 ${String(error?.message ?? error)}`)
        continue
      }
      let parsed
      try {
        parsed = JSON.parse(text)
      } catch {
        problems.push(`${name}: 不是合法 JSON`)
        continue
      }
      const validated = validateTemplate(parsed, { name, source: 'builtin' })
      if (!validated.ok) {
        problems.push(`${name}: ${validated.problems.join('；')}`)
        continue
      }
      loaded.push({ ...validated.value, source: 'builtin', builtin: true, bytes: Buffer.byteLength(text, 'utf8'), updatedAt: null })
    }
    loaded.sort((left, right) => CATEGORIES.indexOf(left.category) - CATEGORIES.indexOf(right.category) || left.id.localeCompare(right.id))
    state.builtin = loaded
    state.problem = problems.length > 0 ? problems.slice(0, 5).join(' | ') : null
    builtinById = new Map(loaded.map((template) => [template.id, template]))
    if (problems.length > 0) core.log.warn(`templates: ${problems.join(' | ')}`)
  }

  /**
   * Read one user template from the plugin's own directory.
   * @param {string} id
   * @returns {Promise<Record<string, any> | null>} null when absent
   */
  async function readUser(id) {
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(id)) return null
    const read = await readTextSafe(templatePath(id))
    if (!read.exists) return null
    let parsed
    try {
      parsed = JSON.parse(read.text)
    } catch {
      return { id, source: 'user', invalid: true, reason: '不是合法 JSON', bytes: read.bytes, updatedAt: new Date(read.mtimeMs).toISOString() }
    }
    const validated = validateTemplate(parsed, { name: id, source: 'user' })
    if (!validated.ok) {
      return { id, source: 'user', invalid: true, reason: validated.problems.join('；'), bytes: read.bytes, updatedAt: new Date(read.mtimeMs).toISOString() }
    }
    return {
      ...validated.value,
      source: 'user',
      invalid: false,
      builtin: false,
      bytes: read.bytes,
      updatedAt: new Date(read.mtimeMs).toISOString(),
    }
  }

  /** @returns {Promise<Array<Record<string, any>>>} */
  async function listUser() {
    const files = await storage.listTemplateFiles()
    const out = []
    for (const file of files.slice(0, MAX_TEMPLATES)) {
      const template = await readUser(file.name)
      if (template === null) continue
      out.push(template)
    }
    out.sort((left, right) => String(right.updatedAt ?? '').localeCompare(String(left.updatedAt ?? '')) || left.id.localeCompare(right.id))
    return out
  }

  /** @returns {Promise<void>} */
  async function ensureBuiltin() {
    if (state.builtin.length === 0) await loadBuiltin()
  }

  /**
   * Resolve one template by id (built-in first, then user).
   * @param {string} id
   */
  async function findTemplate(id) {
    await ensureBuiltin()
    const builtin = builtinById.get(id)
    if (builtin !== undefined) return builtin
    const user = await readUser(id)
    if (user === null) throw notFound(`模板不存在：${id}`)
    if (user.invalid === true) throw unprocessable(`用户模板 ${id} 校验失败：${user.reason}`)
    return user
  }

  /** @param {Record<string, any>} template */
  function summaryOf(template) {
    return {
      id: template.id,
      source: template.source,
      category: template.category ?? 'agents',
      title: template.title ?? { zh: template.id, en: template.id },
      description: template.description ?? null,
      target: template.target ?? null,
      tags: template.tags ?? [],
      variableCount: Array.isArray(template.variables) ? template.variables.length : placeholdersOf(template.content ?? '').length,
      placeholders: placeholdersOf(template.content ?? ''),
      bytes: template.bytes ?? Buffer.byteLength(String(template.content ?? ''), 'utf8'),
      updatedAt: template.updatedAt ?? null,
      invalid: template.invalid === true,
    }
  }

  /**
   * Read the current target file through the fence.
   * @param {string} target
   * @returns {Promise<{ absolute: string, exists: boolean, text: string, bytes: number, mtimeMs: number | null, hash: string }>}
   */
  /**
   * Instruction file names a template is allowed to touch: the four defaults
   * plus any candidate name the host's own agent-instructions row configures.
   * Templates edit instructions, never arbitrary files: without this check the
   * diff preview would be a file-read primitive for anything inside the read
   * roots.
   * @returns {Promise<Set<string>>}
   */
  async function allowedInstructionNames() {
    const names = new Set(['AGENTS.md', 'CLAUDE.md', 'AGENTS.local.md', 'CLAUDE.local.md'])
    try {
      const editor = typeof core.ctx?.get === 'function' ? core.ctx.get('configEditor') : undefined
      if (editor === undefined || editor === null || typeof editor.configuration !== 'function') return names
      const rows = editor.configuration()
      const row = Array.isArray(rows)
        ? rows.find((candidate) => {
          const options = candidate?.entry?.options
          return options?.id === 'agent-instructions' || options?.name === '@deepseek-ai/dsh-agent-instructions'
        })
        : undefined
      if (row === undefined) return names
      const merged = { ...(row.inherited ?? {}), ...(row.override ?? {}), ...(row.entry?.options?.config ?? {}) }
      for (const field of ['instructionFileCandidates', 'localInstructionFileCandidates']) {
        const list = merged[field]
        if (!Array.isArray(list)) continue
        for (const name of list) {
          if (typeof name !== 'string' || name.length === 0 || name.length > 200) continue
          if (name === '.' || name === '..' || name.includes('/') || name.includes('\\')) continue
          names.add(name)
        }
      }
    } catch {
      // The config editor is optional; fall back to the four built-in names.
    }
    return names
  }

  async function readTarget(target) {
    if (typeof target !== 'string' || target.length === 0) throw badRequest('缺少参数：path')
    if (target.length > 4096) throw badRequest('path 超长（>4096）')
    if (target.includes('\0')) throw badRequest('path 含非法字符')
    const requestedName = path.basename(path.resolve(target))
    const allowed = await allowedInstructionNames()
    if (!allowed.has(requestedName)) {
      throw forbidden('模板只能写入指令文件（AGENTS.md / CLAUDE.md / *.local.md 或宿主配置的候选名）', { hint: `拒绝非指令文件：${requestedName.slice(0, 80)}` })
    }
    const resolved = await paths.resolveRead(target)
    if (path.basename(resolved.absolute) !== requestedName) {
      throw forbidden('目标文件是符号链接，且指向另一个文件名', { hint: '只允许真实指令文件' })
    }
    const read = await readTextSafe(resolved.absolute)
    if (!read.exists) {
      return { absolute: resolved.absolute, exists: false, text: '', bytes: 0, mtimeMs: null, hash: sha256Hex('') }
    }
    if (read.bytes > 2 * 1024 * 1024) throw unprocessable('目标文件超过 2 MiB，拒绝在浏览器内编辑')
    return { absolute: resolved.absolute, exists: true, text: read.text, bytes: read.bytes, mtimeMs: read.mtimeMs, hash: read.hash }
  }

  /** @param {string} absolute @returns {Promise<boolean>} */
  async function isWritableTarget(absolute) {
    try {
      await paths.assertInsideWriteRoots(absolute)
      return true
    } catch {
      return false
    }
  }

  /**
   * Build the diff preview for one template against one target file. Read-only:
   * nothing is written until `templates.apply` calls module A.
   * @param {{ id: string, path: string, variables?: Record<string, string> }} input
   */
  async function preview(input) {
    const template = await findTemplate(input.id)
    const provided = validateVariables(input.variables)
    const rendered = renderTemplate(template, provided)
    const renderedBytes = Buffer.byteLength(rendered.text, 'utf8')
    if (renderedBytes > MAX_RENDER_BYTES) throw unprocessable(`渲染结果超过 ${MAX_RENDER_BYTES} 字节`)
    const target = await readTarget(input.path)
    const diff = unifiedDiff(target.text, rendered.text)
    const nextHash = sha256Hex(rendered.text)
    return {
      id: template.id,
      source: template.source,
      title: template.title,
      path: target.absolute,
      exists: target.exists,
      currentHash: target.exists ? target.hash : null,
      currentBytes: target.bytes,
      nextHash,
      nextBytes: renderedBytes,
      changed: target.exists ? target.hash !== nextHash : true,
      added: diff.added,
      removed: diff.removed,
      diff: diff.diff,
      diffTruncated: diff.truncated,
      writable: await isWritableTarget(target.absolute),
      variables: { provided: Object.keys(provided), missing: rendered.missing, autoFilled: rendered.autoFilled, ignored: rendered.ignored },
      text: rendered.text.slice(0, MAX_RENDER_BYTES),
    }
  }

  /**
   * Call module A's save pipeline. A missing module degrades to a structured
   * `not_supported` answer instead of an opaque failure.
   * @param {Record<string, unknown>} params
   * @param {{ loopback?: boolean, authenticated?: boolean, readOnly?: boolean } | undefined} perm
   */
  async function saveThroughAgents(params, perm) {
    if (core.registry === undefined || typeof core.registry.dispatch !== 'function') {
      return { available: false, code: 'not_supported', reason: '模块注册表尚未就绪，无法调用模块 A 的保存管线' }
    }
    try {
      // Module A enforces its own `perm.authenticated` guard, so the caller's
      // permission context is forwarded rather than replaced.
      const value = await core.registry.dispatch('agents.save', params, { internal: true, perm })
      return { available: true, value }
    } catch (error) {
      const code = isPlainObject(error) && typeof error.code === 'string' ? error.code : 'error'
      if (code === 'not_found' || code === 'not_ready' || code === 'not_supported') {
        return {
          available: false,
          code: 'not_supported',
          reason: `模块 A（agents.save）不可用：${String(error?.message ?? error)}`,
        }
      }
      throw error
    }
  }

  /** @param {Record<string, any>} document @param {string} id */
  function withSource(document, id) {
    const { source, builtin, invalid, reason, bytes, ...rest } = document
    return { ...rest, id }
  }

  /**
   * Validate and store one user template (create or update).
   * @param {unknown} rawDocument
   * @param {{ id?: string }} options
   * @returns {Promise<Record<string, any>>}
   */
  /**
   * Write one user template. Public entry point: it owns the template lock, so a
   * caller that already holds the lock must use {@link persistUserUnlocked}.
   * @param {Record<string, unknown>} rawDocument
   * @param {{ id?: string }} options
   * @returns {Promise<Record<string, any>>}
   */
  function persistUser(rawDocument, options) {
    return storage.withLock('templates', () => persistUserUnlocked(rawDocument, options))
  }

  /** @param {Record<string, unknown>} rawDocument @param {{ id?: string }} options */
  async function persistUserUnlocked(rawDocument, options) {
    await ensureBuiltin()
    const id = options.id ?? (isPlainObject(rawDocument) ? rawDocument.id : undefined)
    if (typeof id !== 'string' || !ID_PATTERN.test(id)) throw badRequest('模板 id 非法（1-80 位小写字母/数字/._-）')
    if (builtinById.has(id)) throw conflict(`与内置模板 id 冲突：${id}`)
    const validated = validateTemplate({ ...(isPlainObject(rawDocument) ? rawDocument : {}), id }, { name: id, source: 'user' })
    if (!validated.ok) throw unprocessable(`模板校验失败：${validated.problems.join('；')}`)
    if (validated.value.content.length > MAX_CONTENT_BYTES) throw unprocessable('模板内容超长')
    // The caller holds the template lock: a concurrent writer cannot slip between
    // "read createdAt" and "write the merged document".
    const previous = await readUser(id)
    const now = nowIso()
    const document = {
      ...validated.value,
      createdAt: previous !== null && typeof previous.createdAt === 'string' ? previous.createdAt : now,
      updatedAt: now,
    }
    await storage.writeTemplate(id, document)
    return document
  }

  return {
    id: 'templates',
    title: 'nav.templates',
    order: 80,
    requires: [],
    async init() {
      await loadBuiltin()
    },
    probe: async () => {
      // A failed first load must not be sticky: re-read the package directory on
      // every probe so a transient filesystem error heals on the next pass.
      if (state.builtin.length === 0) await ensureBuiltin()
      return state.builtin.length === 0
        ? { state: 'PARTIAL', detail: state.problem === null ? '内置模板目录为空' : state.problem }
        : { state: 'FULL', detail: '' }
    },
    methods: {
      /** Built-in plus user templates, filtered by category and a free-text query. */
      'templates.list': async (params) => {
        const p = paramsObject(params)
        const category = strParam(p, 'category', { required: false, fallback: '', max: 40 })
        if (category.length > 0 && !CATEGORIES.includes(category)) throw badRequest(`未知分类：${category}`)
        const query = strParam(p, 'query', { required: false, fallback: '', max: 200 }).trim().toLowerCase()
        await ensureBuiltin()
        const builtin = state.builtin.map(summaryOf)
        const user = (await listUser()).map(summaryOf)
        /** @type {Array<Record<string, any>>} */
        const all = [...builtin, ...user]
        const filtered = all.filter((item) => {
          if (category.length > 0 && item.category !== category) return false
          if (query.length === 0) return true
          const haystack = [
            item.id,
            item.title?.zh ?? '',
            item.title?.en ?? '',
            item.description?.zh ?? '',
            item.description?.en ?? '',
            ...(Array.isArray(item.tags) ? item.tags : []),
          ].join(' ').toLowerCase()
          return haystack.includes(query)
        })
        const capped = capList(filtered, MAX_TEMPLATES)
        return {
          items: capped.items,
          total: capped.total,
          truncated: capped.truncated,
          categories: CATEGORIES.map((id) => ({ id, count: all.filter((item) => item.category === id).length })),
          builtin: builtin.length,
          user: user.length,
          problem: state.problem,
        }
      },
      /** One template: source text, declared and discovered variables, rendered preview. */
      'templates.get': async (params) => {
        const p = paramsObject(params)
        const id = strParam(p, 'id', { max: 80 })
        const template = await findTemplate(id)
        const provided = validateVariables(p.variables)
        const rendered = renderTemplate(template, provided)
        const declared = Array.isArray(template.variables) ? template.variables : []
        const declaredNames = new Set(declared.map((variable) => variable.name))
        return {
          ...summaryOf(template),
          content: template.content,
          variables: declared,
          placeholders: rendered.placeholders.map((name) => ({
            name,
            declared: declaredNames.has(name),
            auto: !declaredNames.has(name) && AUTO_VARIABLES.includes(name),
          })),
          preview: {
            text: rendered.text.slice(0, MAX_RENDER_BYTES),
            missing: rendered.missing,
            autoFilled: rendered.autoFilled,
            ignored: rendered.ignored,
          },
          builtin: template.source === 'builtin',
        }
      },
      /** Render one template with the caller's variables; missing values are listed, not invented. */
      'templates.render': async (params) => {
        const p = paramsObject(params)
        const id = strParam(p, 'id', { max: 80 })
        const template = await findTemplate(id)
        const provided = validateVariables(p.variables)
        const rendered = renderTemplate(template, provided)
        if (Buffer.byteLength(rendered.text, 'utf8') > MAX_RENDER_BYTES) throw unprocessable(`渲染结果超过 ${MAX_RENDER_BYTES} 字节`)
        return {
          id: template.id,
          source: template.source,
          text: rendered.text,
          placeholders: rendered.placeholders,
          missing: rendered.missing,
          autoFilled: rendered.autoFilled,
          ignored: rendered.ignored,
          variables: template.variables ?? [],
          bytes: Buffer.byteLength(rendered.text, 'utf8'),
        }
      },
      /** Read-only diff against the target file; `expectedHash` for apply comes from here. */
      'templates.preview': async (params) => {
        const p = paramsObject(params)
        const id = strParam(p, 'id', { max: 80 })
        const target = strParam(p, 'path', { max: 4096 })
        return preview({ id, path: target, variables: /** @type {any} */ (p.variables) })
      },
      /**
       * Apply one template through module A (backup + optimistic lock). The diff
       * must be shown first (`templates.preview` and the caller's confirmation);
       * this method does not write host files itself.
       */
      'templates.apply': async (params, context) => {
        if (context?.perm !== undefined && context.perm?.authenticated !== true) {
          throw forbidden('应用模板需要已认证的本地会话')
        }
        const p = paramsObject(params)
        const id = strParam(p, 'id', { max: 80 })
        const target = strParam(p, 'path', { max: 4096 })
        const expectedHash = p.expectedHash === null || p.expectedHash === undefined
          ? null
          : strParam(p, 'expectedHash', { max: 128 })
        const template = await findTemplate(id)
        const provided = validateVariables(p.variables)
        const rendered = renderTemplate(template, provided)
        if (Buffer.byteLength(rendered.text, 'utf8') > MAX_RENDER_BYTES) throw unprocessable(`渲染结果超过 ${MAX_RENDER_BYTES} 字节`)
        const current = await readTarget(target)
        if (!current.exists) {
          return {
            available: false,
            code: 'not_supported',
            reason: '目标文件不存在：本版本的保存管线只支持修改已存在的指令文件，不支持新建。请先创建该文件（或在「AGENTS.md」页新建）后再应用。',
            path: current.absolute,
          }
        }
        if (!(await isWritableTarget(current.absolute))) throw forbidden('目标文件不在允许写入的范围内')
        if (expectedHash === null) throw badRequest('缺少参数：expectedHash（来自 templates.preview 的 currentHash）')
        if (expectedHash !== current.hash) {
          const diff = unifiedDiff(current.text, rendered.text)
          throw conflict('文件已被外部修改，请重新加载后再应用', {
            hint: `expected=${expectedHash.slice(0, 16)}… actual=${current.hash.slice(0, 16)}… diff +${diff.added}/-${diff.removed}`,
          })
        }
        const save = await saveThroughAgents({
          path: current.absolute,
          content: rendered.text,
          expectedHash: current.hash,
          note: `template:${id}`.slice(0, 200),
        }, context?.perm)
        if (save.available === false) {
          return {
            available: false,
            code: save.code,
            reason: save.reason,
            hint: '模板已渲染完成；在模块 A（AGENTS.md）可用后可再次应用。预览与渲染结果仍可用。',
            path: current.absolute,
            renderedBytes: Buffer.byteLength(rendered.text, 'utf8'),
          }
        }
        try {
          await storage.audit({ op: 'templates.apply', target: current.absolute, result: 'ok', detail: `template=${id}` })
        } catch {
          // Audit is best effort; the save already happened.
        }
        return {
          available: true,
          applied: true,
          path: current.absolute,
          id,
          before: { hash: current.hash, bytes: current.bytes },
          after: {
            hash: isPlainObject(save.value) && typeof save.value.hash === 'string' ? save.value.hash : sha256Hex(rendered.text),
            renderedHash: sha256Hex(rendered.text),
            bytes: Buffer.byteLength(rendered.text, 'utf8'),
          },
          backup: isPlainObject(save.value) && isPlainObject(save.value.backup) ? save.value.backup : null,
          result: save.value,
          variables: { missing: rendered.missing, autoFilled: rendered.autoFilled },
        }
      },
      /** Create one user template in the plugin's own directory. */
      'templates.create': async (params, context) => {
        if (context?.perm !== undefined && context.perm?.authenticated !== true) throw forbidden('创建模板需要已认证的本地会话')
        const p = paramsObject(params)
        const document = p.template
        if (!isPlainObject(document)) throw badRequest('缺少参数：template')
        const created = await persistUser(document, {})
        try {
          await storage.audit({ op: 'templates.create', target: created.id, result: 'ok' })
        } catch {
          // best effort
        }
        return { available: true, template: { ...created, source: 'user' } }
      },
      /** Update one user template (built-in documents are read-only). */
      'templates.update': async (params, context) => {
        if (context?.perm !== undefined && context.perm?.authenticated !== true) throw forbidden('更新模板需要已认证的本地会话')
        const p = paramsObject(params)
        const id = strParam(p, 'id', { max: 80 })
        if (builtinById.has(id)) throw forbidden('内置模板只读，不能修改；可复制为自有模板后再改')
        if (!isPlainObject(p.template)) throw badRequest('缺少参数：template')
        const updated = await storage.withLock('templates', async () => {
          const previous = await readUser(id)
          if (previous === null) throw notFound(`用户模板不存在：${id}`)
          return persistUserUnlocked({ ...p.template, id }, { id })
        })
        try {
          await storage.audit({ op: 'templates.update', target: id, result: 'ok' })
        } catch {
          // best effort
        }
        return { available: true, template: { ...updated, source: 'user' } }
      },
      /** Delete one user template. Built-in documents can never be deleted. */
      'templates.delete': async (params, context) => {
        if (context?.perm !== undefined && context.perm?.authenticated !== true) throw forbidden('删除模板需要已认证的本地会话')
        const p = paramsObject(params)
        const id = strParam(p, 'id', { max: 80 })
        if (p.confirm !== true) throw badRequest('删除模板必须显式传 confirm=true')
        if (builtinById.has(id)) throw forbidden('内置模板随包分发，不能删除')
        await storage.withLock('templates', async () => {
          const previous = await readUser(id)
          if (previous === null) throw notFound(`用户模板不存在：${id}`)
          await storage.deleteTemplate(id)
        })
        try {
          await storage.audit({ op: 'templates.delete', target: id, result: 'ok' })
        } catch {
          // best effort
        }
        return { available: true, deleted: id }
      },
      /** Export one template document as JSON (importable elsewhere). */
      'templates.export': async (params) => {
        const p = paramsObject(params)
        const id = strParam(p, 'id', { max: 80 })
        const template = await findTemplate(id)
        const document = withSource(template, id)
        return {
          available: true,
          filename: `${id}.json`,
          document: { ...document, schemaVersion: SCHEMA_VERSION, source: template.source },
          provenance: { source: template.source, plugin: 'dsh-agent-control-center', exportedAt: nowIso() },
        }
      },
      /** Import one exported template after schema and provenance validation. */
      'templates.import': async (params, context) => {
        if (context?.perm !== undefined && context.perm?.authenticated !== true) throw forbidden('导入模板需要已认证的本地会话')
        const p = paramsObject(params)
        const document = p.document
        if (!isPlainObject(document)) throw badRequest('缺少参数：document')
        const source = document.source
        if (source !== undefined && source !== 'user') throw forbidden('拒绝导入：来源不是用户模板（内置模板随包分发，不接受覆盖）')
        const id = document.id
        if (typeof id !== 'string' || !ID_PATTERN.test(id)) throw badRequest('导入文档缺少合法 id')
        if (builtinById.has(id)) throw conflict(`与内置模板 id 冲突：${id}`)
        const preexisting = await readUser(id)
        if (preexisting !== null && p.overwrite !== true) throw conflict(`用户模板已存在：${id}（传 overwrite=true 覆盖）`)
        const created = await persistUser(document, { id })
        try {
          await storage.audit({ op: 'templates.import', target: id, result: 'ok', detail: 'schema-validated' })
        } catch {
          // best effort
        }
        return { available: true, imported: id, overwritten: preexisting !== null, template: { ...created, source: 'user' } }
      },
      /** Counts for the overview page and the templates navigation badge. */
      'templates.summary': async () => {
        await ensureBuiltin()
        let user = []
        try {
          user = await listUser()
        } catch {
          user = []
        }
        const invalid = user.filter((template) => template.invalid === true).length
        return {
          available: true,
          builtin: state.builtin.length,
          user: user.length,
          invalid,
          categories: CATEGORIES.map((id) => ({ id, count: state.builtin.filter((template) => template.category === id).length })),
          problem: state.problem,
        }
      },
    },
  }
}
