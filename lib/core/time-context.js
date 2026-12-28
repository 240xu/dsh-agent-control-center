/**
 * Time-context zone override.
 *
 * The host plugin `@deepseek-ai/dsh-time-context` appends one `<system-reminder>`
 * user message on each eligible `agent/pre-step`:
 *
 *   Time sampled while preparing turn <turn>, step <step>: <ISO timestamp>[<IANA zone>]
 *   Browser time zone for this request: <policy line>.
 *   Elapsed since the preceding <baseline>: <duration>.
 *
 * This module keeps the real instant and elapsed duration, and rewrites both the
 * timestamp's zone and the browser-zone policy line to the configured zone.
 *
 * Both this plugin and the host register on the `agent/pre-step` waterfall with
 * `{ prepend: true }`; listeners run outermost-first, so the rewrite listener must
 * be registered AFTER the host's to see the message the host appends after its
 * own `next()`. Rows activate concurrently, so the listener is re-registered on
 * every `agent/created` (the preset tree, including time-context, is mounted by
 * then) to stay at index 0.
 *
 * @module dsh-agent-control-center/core/time-context
 */

/**
 * Canonicalize and validate an IANA zone name. Throws on an unknown zone.
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalZone(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error('agent-control-center: timeContextTimeZone must be a non-empty IANA zone name')
  }
  const trimmed = value.trim()
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: trimmed }).resolvedOptions().timeZone
  } catch (error) {
    throw new Error(`agent-control-center: invalid timeContextTimeZone ${JSON.stringify(trimmed)}`, { cause: error })
  }
}

/**
 * Format an epoch-ms instant as the host's durable timestamp shape.
 * @param {number} ms
 * @param {string} timeZone canonical zone
 * @returns {string}
 */
export function formatTimestamp(ms, timeZone) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'longOffset',
  })
  const parts = Object.fromEntries(formatter.formatToParts(ms).map((part) => [part.type, part.value]))
  const offset = parts.timeZoneName.replace(/^GMT$/, 'GMT+00:00').slice(3)
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${offset}[${formatter.resolvedOptions().timeZone}]`
}

const TIMESTAMP_LINE = /^(Time sampled while preparing turn \d+, step \d+: )(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})([+-]\d{2}:\d{2})\[([^\]]+)\]$/m
const BROWSER_LINE = /^Browser time zone for this request: .*$/m

/**
 * Rewrite the inner three-line text (without the `<system-reminder>` wrapper).
 * Returns the input unchanged when it does not look like a time-context reading.
 * @param {string} text
 * @param {string} timeZone canonical zone
 * @returns {string}
 */
export function rewriteTimeContextText(text, timeZone) {
  if (typeof text !== 'string') return text
  const match = TIMESTAMP_LINE.exec(text)
  if (match === null) return text
  const instant = Date.parse(`${match[2]}${match[3]}`)
  if (!Number.isFinite(instant)) return text
  let next = text.replace(TIMESTAMP_LINE, `$1${formatTimestamp(instant, timeZone)}`)
  const policy = `Browser time zone for this request: ${timeZone}. Interpret otherwise-unqualified dates and times in this zone.`
  if (BROWSER_LINE.test(next)) next = next.replace(BROWSER_LINE, policy)
  return next
}

/**
 * Rewrite one time-context user message, keeping its identity and source kind.
 * Returns the message unchanged when it cannot be parsed.
 * @param {Record<string, any>} message
 * @param {string} timeZone canonical zone
 * @returns {Record<string, any>}
 */
export function rewriteTimeContextMessage(message, timeZone) {
  if (message === null || typeof message !== 'object') return message
  if (message.source === null || typeof message.source !== 'object') return message
  if (message.source.kind !== 'time-context') return message
  const sections = Array.isArray(message.source.sections) ? message.source.sections : []
  const section = sections.find((entry) => entry !== null && typeof entry === 'object' && entry.name === 'time-context')
  const content = Array.isArray(message.content) ? message.content : []
  const block = content.find((entry) => entry !== null && typeof entry === 'object' && entry.type === 'text' && typeof entry.text === 'string')
  const sourceText = section !== undefined && typeof section.text === 'string'
    ? section.text
    : (block !== undefined ? stripSystemReminder(block.text) : undefined)
  if (typeof sourceText !== 'string') return message
  const rewritten = rewriteTimeContextText(sourceText, timeZone)
  if (rewritten === sourceText) return message
  const wrapped = `<system-reminder>\n${rewritten}\n</system-reminder>`
  return {
    ...message,
    content: content.map((entry) => (entry !== null && typeof entry === 'object' && entry.type === 'text' && typeof entry.text === 'string'
      ? { ...entry, text: wrapped }
      : entry)),
    source: {
      ...message.source,
      sections: sections.map((entry) => (entry !== null && typeof entry === 'object' && entry.name === 'time-context'
        ? { ...entry, text: rewritten }
        : entry)),
    },
  }
}

/** @param {string} text @returns {string} */
function stripSystemReminder(text) {
  const match = /^<system-reminder>\n([\s\S]*)\n<\/system-reminder>$/.exec(text)
  return match === null ? text : match[1]
}

/**
 * Register the pre-step override for the lifetime of `ctx`'s fiber.
 * @param {Record<string, any>} ctx cordis context
 * @param {string} timeZone configured, already-canonical zone
 * @returns {() => void} disposes both listeners
 */
export function installTimeContextOverride(ctx, timeZone) {
  const resolveZone = () => {
    const raw = typeof timeZone === 'function' ? timeZone() : timeZone
    return raw === null || raw === undefined || raw === '' ? null : canonicalZone(String(raw))
  }
  let disposePreStep = null
  const mountPreStep = () => {
    if (typeof disposePreStep === 'function') {
      try {
        disposePreStep()
      } catch {
        /* the previous registration may already be disposed with the fiber */
      }
    }
    disposePreStep = ctx.on(
      'agent/pre-step',
      async (payload, next) => {
        const zone = resolveZone()
        if (zone === null) return await next()
        const decision = await next()
        if (decision === null || typeof decision !== 'object' || decision.kind === 'reject') return decision
        if (!Array.isArray(decision.messages)) return decision
        let changed = false
        const messages = decision.messages.map((message) => {
          if (message === null || typeof message !== 'object' || message.source?.kind !== 'time-context') return message
          const rewritten = rewriteTimeContextMessage(message, zone)
          if (rewritten === message) return message
          changed = true
          return rewritten
        })
        return changed ? { ...decision, messages } : decision
      },
      { prepend: true, global: true },
    )
  }
  mountPreStep()
  const disposeCreated = ctx.on('agent/created', () => mountPreStep(), { global: true })
  return () => {
    if (typeof disposePreStep === 'function') disposePreStep()
    if (typeof disposeCreated === 'function') disposeCreated()
  }
}
