/**
 * K · Read-only session export — turns one recorded session into text the user
 * can take away (Markdown or JSON). It never writes, deletes, archives or
 * resumes anything: the only inputs are the host's own session-query records,
 * and the only output is a response body.
 *
 * Rendering rules:
 * - events are appended one at a time and the export stops **before** an event
 *   that would push the response past `maxBytes`, so a truncated export never
 *   contains a half-written event;
 * - tool results keep their `isError` flag and a bounded preview, not the raw
 *   payload, and the token counters come from the host's `usage`, never a guess;
 * - fences inside a message are escaped so the Markdown cannot be broken by
 *   content the model or a tool produced.
 *
 * @module dsh-agent-control-center/modules/export
 */

/** Default response budget for one export. */
const DEFAULT_MAX_BYTES = 256 * 1024
/** Hard ceiling, whatever the caller asks for. */
const MAX_MAX_BYTES = 1024 * 1024
/** Sibling calls share one deadline so a slow host cannot hang the page. */
const SIBLING_TIMEOUT_MS = 5000
/** Longest single text block kept verbatim before it is clipped. */
const MAX_BLOCK_CHARS = 8192
/** Tool arguments are shown clipped; their bodies can be enormous. */
const MAX_ARGUMENT_CHARS = 400
/** Tool result preview length. */
const MAX_RESULT_CHARS = 600
const MAX_TITLE_CHARS = 200
const MAX_SESSIONS = 200
const FORMATS = Object.freeze(['markdown', 'json'])

const SIBLING_TIMEOUT = Symbol('sibling-timeout')

/**
 * @param {unknown} value
 * @returns {string}
 */
function text(value) {
  return typeof value === 'string' ? value : ''
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** @param {unknown} error @returns {string} */
function errorMessage(error) {
  if (plainObject(error) && typeof /** @type {Record<string, unknown>} */ (error).message === 'string') {
    return /** @type {string} */ (/** @type {Record<string, unknown>} */ (error).message)
  }
  return String(error)
}

/** @param {number} value @returns {string} */
function isoTime(value) {
  try {
    return new Date(value).toISOString()
  } catch {
    return 'invalid-date'
  }
}

/**
 * Flatten one message's `content` into plain text. Content blocks are the
 * model-facing representation; non-text blocks are named instead of dropped so
 * an export never silently loses an attachment.
 * @param {unknown} content
 * @returns {string}
 */
function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  /** @type {string[]} */
  const parts = []
  for (const block of content) {
    if (!plainObject(block)) continue
    const type = text(/** @type {Record<string, unknown>} */ (block).type)
    if (type === 'text') {
      parts.push(text(/** @type {Record<string, unknown>} */ (block).text))
      continue
    }
    if (type.length > 0) parts.push(`[${type}]`)
  }
  return parts.join('\n\n')
}

/** @param {string} value @param {number} max @returns {string} */
function clip(value, max) {
  return value.length <= max ? value : `${value.slice(0, max)}…（已截断 ${value.length - max} 字符）`
}

/**
 * Keep a value from ending a fenced block early.
 * @param {string} value
 * @returns {string}
 */
function escapeFence(value) {
  return value.replace(/```/g, '`​``')
}

/**
 * Normalize one recorded event into the export row shape. Unknown event types
 * are reported by name, never invented as content.
 * @param {Record<string, unknown>} event
 * @param {number} index
 * @returns {Record<string, unknown> | null}
 */
function toRow(event, index) {
  const type = text(event.type)
  const time = finiteNumber(event.time)
  const data = plainObject(event.data) ? /** @type {Record<string, unknown>} */ (event.data) : {}
  const seq = finiteNumber(event.seq) ?? index
  if (type === 'user/message') {
    const source = plainObject(data.source) ? /** @type {Record<string, unknown>} */ (data.source) : {}
    return {
      seq,
      at: time === null ? null : isoTime(time),
      type,
      role: 'user',
      injected: text(source.kind).length > 0 && text(source.kind) !== 'user' ? text(source.kind) : null,
      text: clip(contentText(data.content), MAX_BLOCK_CHARS),
    }
  }
  if (type === 'assistant/message') {
    const usage = plainObject(data.usage) ? /** @type {Record<string, unknown>} */ (data.usage) : null
    return {
      seq,
      at: time === null ? null : isoTime(time),
      type,
      role: 'assistant',
      interrupted: data.interrupted === true,
      text: clip(contentText(data.content), MAX_BLOCK_CHARS),
      usage: usage === null
        ? null
        : {
            inputTokens: finiteNumber(usage.inputTokens),
            outputTokens: finiteNumber(usage.outputTokens),
            cacheReadTokens: finiteNumber(usage.cacheReadTokens),
            cacheWriteTokens: finiteNumber(usage.cacheWriteTokens),
          },
    }
  }
  if (type === 'tool/call') {
    return {
      seq,
      at: time === null ? null : isoTime(time),
      type,
      role: 'tool',
      toolCallId: text(data.callId),
      name: text(data.name),
      arguments: clip(text(data.arguments), MAX_ARGUMENT_CHARS),
    }
  }
  if (type === 'tool/result') {
    const message = plainObject(data.message) ? /** @type {Record<string, unknown>} */ (data.message) : {}
    return {
      seq,
      at: time === null ? null : isoTime(time),
      type,
      role: 'tool',
      toolCallId: text(message.toolCallId),
      isError: message.isError === true,
      text: clip(contentText(message.content), MAX_RESULT_CHARS),
    }
  }
  if (type === 'turn/start' || type === 'turn/end' || type === 'step/start' || type === 'step/end') {
    return { seq, at: time === null ? null : isoTime(time), type, role: 'system' }
  }
  return null
}

/**
 * @param {Record<string, unknown>} session
 * @param {Array<Record<string, unknown>>} rows
 * @param {boolean} includeToolResults
 * @returns {string}
 */
function renderMarkdown(session, rows, includeToolResults) {
  /** @type {string[]} */
  const lines = []
  const title = text(session.title).length > 0 ? clip(text(session.title), MAX_TITLE_CHARS) : `Session ${text(session.id).slice(0, 8)}`
  lines.push(`# ${escapeFence(title)}`, '')
  lines.push(`- Session: \`${text(session.id)}\``)
  if (text(session.cwd).length > 0) lines.push(`- Working directory: \`${escapeFence(text(session.cwd))}\``)
  if (typeof session.createdAt === 'number') lines.push(`- Created: ${isoTime(session.createdAt)}`)
  if (typeof session.updatedAt === 'number') lines.push(`- Updated: ${isoTime(session.updatedAt)}`)
  lines.push(`- Events exported: ${rows.length}`, '', '---', '')
  let pendingCalls = 0
  for (const row of rows) {
    const at = row.at === null ? '' : ` · ${/** @type {string} */ (row.at)}`
    if (row.type === 'user/message') {
      const label = row.injected === null || row.injected === undefined ? 'User' : `User (${row.injected})`
      lines.push(`## ${label}${at}`, '', escapeFence(/** @type {string} */ (row.text)), '')
      continue
    }
    if (row.type === 'assistant/message') {
      const interrupted = row.interrupted === true ? ' · interrupted' : ''
      lines.push(`## Assistant${at}${interrupted}`, '', escapeFence(/** @type {string} */ (row.text)), '')
      const usage = plainObject(row.usage) ? /** @type {Record<string, unknown>} */ (row.usage) : null
      if (usage !== null && typeof usage.outputTokens === 'number') {
        lines.push(
          '<details><summary>Token usage</summary>',
          '',
          `- input (uncached): ${String(usage.inputTokens)}`,
          `- output: ${String(usage.outputTokens)}`,
          `- cache read: ${String(usage.cacheReadTokens)}`,
          `- cache write: ${String(usage.cacheWriteTokens)}`,
          '',
          '</details>',
          '',
        )
      }
      continue
    }
    if (row.type === 'tool/call') {
      pendingCalls += 1
      lines.push(`### Tool call: ${text(row.name) || '(unknown tool)'}${at}`, '')
      if (text(row.arguments).length > 0) {
        lines.push('```json', escapeFence(text(row.arguments)), '```', '')
      }
      continue
    }
    if (row.type === 'tool/result') {
      if (includeToolResults !== true) continue
      const failed = row.isError === true ? ' (error)' : ''
      const preview = text(row.text).length > 0 ? escapeFence(clip(text(row.text), MAX_RESULT_CHARS)) : '(no content)'
      lines.push(`> Result${failed}${at}`, '>', ...preview.split('\n').map((line) => `> ${line}`), '')
      continue
    }
    if (row.type === 'turn/end') {
      lines.push(`_Turn ended${at}_`, '')
    }
  }
  if (pendingCalls > 0 && includeToolResults !== true) lines.push('_Tool results are omitted in this export._', '')
  return lines.join('\n').replace(/\n{3,}/g, '\n\n')
}

const createModule = (core) => {
  const { util, errors } = core

  /**
   * Call a sibling module method through the registry.
   * @param {string} method @param {Record<string, unknown>} params @returns {Promise<Record<string, any>>}
   */
  async function sibling(method, params = {}) {
    const registry = core.registry
    if (registry === undefined || typeof registry.dispatch !== 'function') {
      return { ok: false, code: 'not_ready', reason: '模块注册表尚未就绪' }
    }
    try {
      const value = await Promise.race([
        registry.dispatch(method, params, { internal: true }),
        new Promise((resolve) => {
          const timer = setTimeout(() => resolve(SIBLING_TIMEOUT), SIBLING_TIMEOUT_MS)
          if (typeof timer.unref === 'function') timer.unref()
        }),
      ])
      if (value === SIBLING_TIMEOUT) return { ok: false, code: 'not_ready', reason: '兄弟模块响应超时', hint: method }
      return { ok: true, value }
    } catch (error) {
      return {
        ok: false,
        code: plainObject(error) && typeof /** @type {Record<string, unknown>} */ (error).code === 'string'
          ? /** @type {string} */ (/** @type {Record<string, unknown>} */ (error).code)
          : 'internal',
        reason: errorMessage(error),
        hint: method,
      }
    }
  }

  /** @returns {Record<string, any> | undefined} */
  function service(name) {
    try {
      return /** @type {Record<string, any> | undefined} */ (core.ctx.get(name))
    } catch {
      return undefined
    }
  }

  /** @returns {{ available: boolean, reason?: string, hint?: string, supportsRead: boolean }} */
  function capability() {
    const query = service('sessionQuery')
    if (query === undefined || query === null) {
      return { available: false, supportsRead: false, reason: '宿主未提供 sessionQuery 服务', hint: '该部署无法读取会话记录，导出不可用' }
    }
    if (typeof query.readSession !== 'function') {
      return { available: false, supportsRead: false, reason: 'sessionQuery 缺少 readSession，无法读取事件本体', hint: 'listEvents 只返回摘要，不能作为导出内容' }
    }
    return { available: true, supportsRead: true }
  }

  /**
   * Read one session's events.
   * @param {string} sessionId @returns {Promise<{ ok: true, snapshot: Record<string, any>, events: any[] } | { ok: false, code: string, reason: string, hint?: string }>}
   */
  async function readSession(sessionId) {
    const cap = capability()
    if (!cap.available) return { ok: false, code: 'not_supported', reason: cap.reason ?? '不可用', hint: cap.hint }
    try {
      const snapshot = await service('sessionQuery').readSession(sessionId)
      const events = Array.isArray(snapshot?.events) ? snapshot.events : []
      return { ok: true, snapshot: plainObject(snapshot) ? snapshot : {}, events }
    } catch (error) {
      return { ok: false, code: 'internal', reason: '读取会话日志失败', hint: errorMessage(error) }
    }
  }

  /**
   * Session metadata from the sessions module (titles/archive state live there).
   * @param {string} sessionId @returns {Promise<Record<string, any> | null>}
   */
  async function sessionRow(sessionId) {
    const listed = await sibling('sessions.list', { page: 1, limit: 500, query: '', archived: false })
    if (!listed.ok) {
      const archived = await sibling('sessions.list', { page: 1, limit: 500, query: '', archived: true })
      if (!archived.ok) return null
      return findRow(archived.value, sessionId)
    }
    return findRow(listed.value, sessionId) ?? findRowFromArchived(sessionId)
  }

  /** @param {Record<string, any>} value @param {string} id @returns {Record<string, any> | null} */
  function findRow(value, id) {
    const rows = Array.isArray(value?.rows) ? value.rows : Array.isArray(value?.items) ? value.items : []
    for (const row of rows) {
      if (text(row?.id) === id) return row
    }
    return null
  }

  /** @param {string} id @returns {Promise<Record<string, any> | null>} */
  async function findRowFromArchived(id) {
    const archived = await sibling('sessions.list', { page: 1, limit: 500, query: '', archived: true })
    return archived.ok ? findRow(archived.value, id) : null
  }

  /**
   * Render rows within the byte budget.
   * @param {Record<string, any>} session
   * @param {Array<Record<string, unknown>>} rows
   * @param {'markdown' | 'json'} format
   * @param {number} maxBytes
   * @param {boolean} includeToolResults
   */
  function renderWithin(session, rows, format, maxBytes, includeToolResults) {
    const build = (/** @type {Array<Record<string, unknown>>} */ kept) => {
      if (format === 'markdown') return renderMarkdown(session, kept, includeToolResults)
      return `${JSON.stringify({ version: 1, session, events: kept }, null, 2)}\n`
    }
    const totalBytes = Buffer.byteLength(build(rows), 'utf8')
    if (totalBytes <= maxBytes) {
      return { text: build(rows), bytes: totalBytes, totalBytes, omittedEvents: 0, truncated: false }
    }
    /** @type {Array<Record<string, unknown>>} */
    const kept = []
    for (const row of rows) {
      const candidate = [...kept, row]
      if (Buffer.byteLength(build(candidate), 'utf8') > maxBytes) break
      kept.push(row)
    }
    const text = build(kept)
    return {
      text,
      bytes: Buffer.byteLength(text, 'utf8'),
      totalBytes,
      omittedEvents: rows.length - kept.length,
      truncated: true,
    }
  }

  return {
    id: 'export',
    title: 'nav.export',
    order: 110,
    requires: ['sessionQuery'],

    async init() {},

    probe: () => {
      const cap = capability()
      if (!cap.available) return { state: 'BLOCKED', detail: cap.reason ?? '不可用' }
      // A FULL module carries no detail: the read-only guarantee is stated by
      // `export.diagnostics().policy` instead.
      return { state: 'FULL', detail: '' }
    },

    methods: {
      /** Capability and limit self-description for the page header. */
      'export.diagnostics': async () => ({
        available: capability().available,
        formats: [...FORMATS],
        limits: { defaultBytes: DEFAULT_MAX_BYTES, maxBytes: MAX_MAX_BYTES },
        includeToolResultsDefault: true,
        source: 'plugin',
        policy: {
          readOnly: true,
          writesSessionLog: false,
          deletesSessions: false,
          archivesSessions: false,
          externalNetwork: false,
          note: '导出只从宿主已记录的会话读取，不修改、不删除、不上传。',
        },
      }),

      /**
       * Export statistics for one session, before rendering anything.
       * @param {unknown} params
       */
      'export.summary': async (params) => {
        const p = util.paramsObject(params)
        const id = util.strParam(p, 'id', { max: 200 })
        const cap = capability()
        if (!cap.available) return { available: false, reason: cap.reason, hint: cap.hint }
        const read = await readSession(id)
        if (!read.ok) return { available: false, reason: read.reason, hint: read.hint }
        const rows = read.events.map(toRow).filter((row) => row !== null)
        /** @type {Record<string, number>} */
        const counts = { events: read.events.length, userMessages: 0, assistantMessages: 0, toolCalls: 0, toolResults: 0, toolErrors: 0, errors: 0 }
        for (const row of rows) {
          if (row.type === 'user/message') counts.userMessages += 1
          else if (row.type === 'assistant/message') counts.assistantMessages += 1
          else if (row.type === 'tool/call') counts.toolCalls += 1
          else if (row.type === 'tool/result') {
            counts.toolResults += 1
            if (row.isError === true) counts.toolErrors += 1
          }
          if (row.isError === true) counts.errors += 1
        }
        const row = await sessionRow(id)
        return {
          available: true,
          sessionId: id,
          title: text(row?.title) || null,
          source: 'plugin',
          counts,
          estimatedBytes: {
            markdown: Buffer.byteLength(renderMarkdown({ id }, rows, true), 'utf8'),
            json: Buffer.byteLength(JSON.stringify({ version: 1, session: { id }, events: rows }, null, 2), 'utf8'),
          },
          formats: [...FORMATS],
          limits: { defaultBytes: DEFAULT_MAX_BYTES, maxBytes: MAX_MAX_BYTES },
          warnings: read.events.length !== rows.length ? [`${read.events.length - rows.length} 个事件类型不在导出范围内（如 turn/step 之外的内部事件）`] : [],
        }
      },

      /**
       * Render one session.
       * @param {unknown} params
       */
      'export.session': async (params) => {
        const p = util.paramsObject(params)
        const id = util.strParam(p, 'id', { max: 200 })
        const format = util.strParam(p, 'format', { max: 16, required: false, fallback: 'markdown' })
        if (!FORMATS.includes(format)) {
          throw errors.badRequest(`format 只支持 ${FORMATS.join(' / ')}`, { hint: `收到 ${format}` })
        }
        const maxBytes = Math.trunc(util.numParam(p, 'maxBytes', { min: 1024, max: MAX_MAX_BYTES, fallback: DEFAULT_MAX_BYTES }))
        const includeToolResults = util.boolParam(p, 'includeToolResults', true)
        const cap = capability()
        if (!cap.available) {
          return { available: false, reason: cap.reason, hint: cap.hint, format, sessionId: id }
        }
        const read = await readSession(id)
        if (!read.ok) return { available: false, reason: read.reason, hint: read.hint, format, sessionId: id }
        const rows = read.events.map(toRow).filter((row) => row !== null)
        const row = await sessionRow(id)
        const session = {
          id,
          title: text(row?.title) || null,
          cwd: text(row?.cwd) || null,
          createdAt: finiteNumber(row?.createdAt),
          updatedAt: finiteNumber(row?.updatedAt),
          eventCount: read.events.length,
        }
        const rendered = renderWithin(session, rows, /** @type {'markdown' | 'json'} */ (format), maxBytes, includeToolResults)
        return {
          available: true,
          sessionId: id,
          format,
          source: 'plugin',
          text: rendered.text,
          bytes: rendered.bytes,
          totalBytes: rendered.totalBytes,
          truncated: rendered.truncated,
          omittedEvents: rendered.omittedEvents,
          includeToolResults,
          limits: { maxBytes, defaultBytes: DEFAULT_MAX_BYTES },
          generatedAt: new Date().toISOString(),
          warnings: rendered.truncated
            ? [`超出 ${maxBytes} 字节上限，已省略 ${rendered.omittedEvents} 个事件（按事件边界截断，不含半个事件）`]
            : [],
        }
      },

      /**
       * Sessions available for export, newest first.
       * @param {unknown} params
       */
      'export.sessions': async (params) => {
        const p = util.paramsObject(params)
        const limit = Math.trunc(util.numParam(p, 'limit', { min: 1, max: MAX_SESSIONS, fallback: 50 }))
        const query = util.strParam(p, 'query', { max: 200, required: false, fallback: '' }).trim()
        const listed = await sibling('sessions.list', { page: 1, limit, query })
        if (!listed.ok) return { available: false, reason: listed.reason, hint: listed.hint, items: [] }
        const rows = Array.isArray(listed.value?.items) ? listed.value.items : Array.isArray(listed.value?.rows) ? listed.value.rows : []
        return {
          available: true,
          total: listed.value?.total ?? rows.length,
          items: rows.slice(0, limit).map((row) => ({
            id: text(row?.id),
            title: text(row?.title) || null,
            updatedAt: finiteNumber(row?.updatedAt),
            eventCount: finiteNumber(row?.eventCount),
            archived: row?.archived === true,
            origin: text(row?.origin) || null,
            sizeBytes: finiteNumber(row?.sizeBytes),
          })),
        }
      },
    },
  }
}

export default createModule
