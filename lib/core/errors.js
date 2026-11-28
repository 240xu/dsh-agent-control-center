/** Structured failures for the HTTP boundary. @module dsh-agent-control-center/core/errors */

/** Canonical error code to HTTP status mapping (PROMPT-FINAL §6.1). */
const STATUS = Object.freeze({
  bad_request: 400,
  forbidden: 403,
  not_found: 404,
  method_not_allowed: 405,
  conflict: 409,
  too_large: 413,
  unsupported_media_type: 415,
  unprocessable: 422,
  internal: 500,
  not_supported: 501,
  not_ready: 503,
})

/**
 * One failure crossing the plugin boundary. `message` is user-facing and must
 * never carry stack traces, credentials, or file contents.
 */
export class ApiError extends Error {
  /**
   * @param {string} code - stable machine code from {@link STATUS}.
   * @param {string} message - short user-facing explanation.
   * @param {{ hint?: string, status?: number, details?: unknown, cause?: unknown }} [options]
   */
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'ApiError'
    this.code = code
    this.hint = options.hint
    this.details = options.details
    this.status = options.status ?? STATUS[code] ?? 500
  }
}

/** @param {string} message @param {object} [options] @returns {ApiError} */
export const badRequest = (message, options) => new ApiError('bad_request', message, options)
/** @param {string} message @param {object} [options] @returns {ApiError} */
export const forbidden = (message, options) => new ApiError('forbidden', message, options)
/** @param {string} message @param {object} [options] @returns {ApiError} */
export const notFound = (message, options) => new ApiError('not_found', message, options)
/** @param {string} message @param {object} [options] @returns {ApiError} */
export const conflict = (message, options) => new ApiError('conflict', message, options)
/** @param {string} message @param {object} [options] @returns {ApiError} */
export const unsupported = (message, options) => new ApiError('not_supported', message, options)
/** @param {string} message @param {object} [options] @returns {ApiError} */
export const notReady = (message, options) => new ApiError('not_ready', message, options)
/** @param {string} message @param {object} [options] @returns {ApiError} */
export const unprocessable = (message, options) => new ApiError('unprocessable', message, options)

/**
 * An internal failure's message can name host paths or file names. The hint is
 * shown to the page, so paths and token-like strings are redacted first.
 * @param {string} message
 * @returns {string}
 */
function sanitizeHint(message) {
  return message
    .replace(/\b(?:\/[\w.@+-]+){2,}\/?/g, '[path]')
    .replace(/\b[A-Za-z0-9_-]{24,}\b/g, '[redacted]')
    .slice(0, 200)
}

/** @param {unknown} error @returns {ApiError} */
export function toApiError(error) {
  if (error instanceof ApiError) return error
  const message = error instanceof Error && error.message.length > 0 ? error.message : 'internal error'
  return new ApiError('internal', '内部错误', { hint: sanitizeHint(message), cause: error })
}

/** @param {number} status @returns {string} */
export function codeForStatus(status) {
  for (const [code, mapped] of Object.entries(STATUS)) {
    if (mapped === status) return code
  }
  return 'internal'
}
