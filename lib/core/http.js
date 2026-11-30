/**
 * The plugin's only browser transport: one loopback-fenced prefix route that
 * answers `GET <prefix>/health` and `POST <prefix>/api`, with a JSON envelope,
 * a method whitelist, a request-body cap, and explicit status codes
 * (PROMPT-FINAL §6.1).
 * @module dsh-agent-control-center/core/http
 */
import { ApiError, badRequest, forbidden, notFound, toApiError } from './errors.js'

const MAX_BODY_BYTES = 1024 * 1024
/** Extra bytes read after a refusal so the client can see the status. */
const MAX_DRAIN_BYTES = 4 * 1024 * 1024

const BODY_TIMEOUT_MS = 10_000

/** @param {string} pathname @returns {string} */
function normalise(pathname) {
  if (pathname.length > 1 && pathname.endsWith('/')) return pathname.slice(0, -1)
  return pathname
}

/** @param {import('node:http').ServerResponse} response */
function baseHeaders(response) {
  response.setHeader('Cache-Control', 'no-store')
  response.setHeader('X-Content-Type-Options', 'nosniff')
}

/**
 * @param {import('node:http').ServerResponse} response
 * @param {number} status
 * @param {unknown} value
 */
function sendJson(response, status, value) {
  const body = `${JSON.stringify(value)}\n`
  baseHeaders(response)
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  })
  response.end(body)
}

/**
 * @param {import('node:http').ServerResponse} response
 * @param {number} status
 * @param {string} message
 */
function sendText(response, status, message) {
  baseHeaders(response)
  response.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' })
  response.end(message)
}

/**
 * Read the JSON request body under a byte cap and a time budget.
 *
 * Both limits answer the caller before closing the connection: an over-cap body
 * is refused as soon as the cap is crossed (`413`, `Connection: close`), and a
 * body that stops arriving is answered `408` rather than being reset — a reset
 * leaves the client with no status at all.
 *
 * @param {import('node:http').IncomingMessage} request
 * @param {import('node:http').ServerResponse} response
 * @returns {Promise<string>}
 */
function readBody(request, response) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let tooLarge = false
    let settled = false
    /** Answer now, then stop reading: the rest of the body is not wanted. */
    const refuse = (error, status, message) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      // Keep reading only far enough that a client still uploading receives the
      // status instead of a reset, then stop: the answer says `Connection: close`
      // and the socket is dropped once the remaining budget is spent.
      let drained = 0
      request.on('data', (chunk) => {
        drained += chunk.length
        if (drained > MAX_DRAIN_BYTES) request.destroy()
      })
      request.resume()
      response.once('finish', () => setImmediate(() => request.destroy()))
      try {
        if (!response.headersSent) {
          response.setHeader('Connection', 'close')
          sendJson(response, status, { ok: false, error: { code: String(error.code), message } })
        } else {
          response.end()
        }
      } catch {
        request.destroy()
      }
      reject(error)
    }
    const timer = setTimeout(() => {
      refuse(new ApiError('body_timeout', '请求体读取超时'), 408, '请求体读取超时')
    }, BODY_TIMEOUT_MS)
    const finish = (callback) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      callback()
    }
    request.on('data', (chunk) => {
      if (tooLarge) return
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        tooLarge = true
        chunks.length = 0
        // Refuse at the crossing point instead of reading the whole upload: a
        // 64 MiB body used to be consumed in 125 ms before the 413 went out.
        refuse(new ApiError('too_large', `请求体超过 ${MAX_BODY_BYTES} 字节`), 413, `请求体超过 ${MAX_BODY_BYTES} 字节`)
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () =>
      finish(() => {
        if (tooLarge) reject(new ApiError('too_large', `请求体超过 ${MAX_BODY_BYTES} 字节`))
        else resolve(Buffer.concat(chunks).toString('utf8'))
      }),
    )
    request.on('error', (error) => finish(() => reject(error)))
    request.on('aborted', () => finish(() => reject(badRequest('请求被中断'))))
  })
}

/**
 * Fallback trust check used only when the host provides no `connection`
 * service: loopback peer, no cross-site fetch metadata, and a same-origin
 * `Origin` when present.
 * @param {import('node:http').IncomingMessage} request
 * @returns {401 | 403 | undefined}
 */
function fallbackRejection(request) {
  const address = request.socket?.remoteAddress ?? ''
  const loopback =
    address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1' || address.startsWith('127.')
  if (!loopback) return 403
  // DNS rebinding: a page on evil.example keeps its own Host and Origin while
  // the address now points at loopback, so the Host must name this machine.
  const hostHeader = String(request.headers.host ?? '')
  if (hostHeader.length > 0) {
    const hostname = hostHeader.replace(/:[0-9]+$/, '').replace(/^\[|\]$/g, '').toLowerCase()
    const loopbackHost =
      hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === '::1' || hostname === '127.0.0.1' || hostname.startsWith('127.')
    if (!loopbackHost) return 403
  }
  const site = String(request.headers['sec-fetch-site'] ?? '').toLowerCase()
  if (site === 'cross-site') return 403
  const origin = request.headers.origin
  if (typeof origin === 'string' && origin.length > 0) {
    try {
      const parsed = new URL(origin)
      const host = String(request.headers.host ?? '')
      if (host.length > 0 && parsed.host !== host) return 403
    } catch {
      return 403
    }
  }
  return undefined
}

/**
 * @param {{
 *   prefix: string,
 *   version: string,
 *   log: (message: string) => void,
 *   getConnection?: () => { requestRejection?: (request: unknown) => 401 | 403 | undefined, admit?: (request: unknown) => { rejection?: unknown } | unknown } | undefined,
 *   dispatch: (method: string, params: Record<string, unknown>, context: object) => Promise<unknown>,
 *   health: () => unknown,
 *   onRejected?: (info: { path: string, method: string, status: 401 | 403, address: string }) => void,
 * }} options
 */
export function createHttp(options) {
  const prefix = normalise(options.prefix)
  const apiPath = `${prefix}/api`
  const healthPath = `${prefix}/health`
  const log = options.log

  /** @param {import('node:http').IncomingMessage} request @returns {401 | 403 | undefined} */
  function rejectionOf(request) {
    const connection = options.getConnection?.()
    // 0.2.2 exposed `requestRejection(request)`; 0.2.3 replaced it with
    // `admit(request)`, which answers `{ rejection }` for a refusal and a peer
    // for an admitted request.
    if (connection !== undefined && typeof connection.requestRejection === 'function') {
      try {
        return connection.requestRejection(request)
      } catch (error) {
        log(`connection.requestRejection failed: ${String(error?.message ?? error)}`)
        return fallbackRejection(request)
      }
    }
    if (connection !== undefined && typeof connection.admit === 'function') {
      try {
        const admission = connection.admit(request)
        if (admission !== null && typeof admission === 'object' && 'rejection' in admission) {
          const status = /** @type {{ rejection?: unknown }} */ (admission).rejection
          return status === 401 || status === 403 ? status : 403
        }
        return undefined
      } catch (error) {
        log(`connection.admit failed: ${String(error?.message ?? error)}`)
        return fallbackRejection(request)
      }
    }
    return fallbackRejection(request)
  }

  /**
   * @param {import('node:http').IncomingMessage} request
   * @param {import('node:http').ServerResponse} response
   * @returns {Promise<void>}
   */
  async function handle(request, response) {
    const method = request.method ?? 'GET'
    const url = new URL(request.url ?? '/', 'http://localhost')
    const path = normalise(url.pathname)

    if (path !== apiPath && path !== healthPath) {
      sendText(response, 404, 'not found')
      return
    }

    const rejection = rejectionOf(request)
    if (rejection !== undefined) {
      // A refusal is security-relevant state: record it so a repeated probe
      // leaves a trail even though nothing was executed.
      try {
        options.onRejected?.({
          path,
          method,
          status: rejection,
          address: String(request.socket?.remoteAddress ?? ''),
        })
      } catch {
        /* auditing must never turn a refusal into an error */
      }
      sendText(response, rejection, rejection === 401 ? 'unauthorized' : 'forbidden')
      return
    }

    if (path === healthPath) {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(response, 405, { ok: false, error: { code: 'method_not_allowed', message: '只支持 GET' } })
        return
      }
      sendJson(response, 200, { ok: true, value: await options.health() })
      return
    }

    if (method !== 'POST') {
      sendJson(response, 405, { ok: false, error: { code: 'method_not_allowed', message: '只支持 POST' } })
      return
    }
    const mediaType = String(request.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase()
    if (mediaType !== 'application/json') {
      sendJson(response, 415, {
        ok: false,
        error: { code: 'unsupported_media_type', message: 'Content-Type 必须是 application/json' },
      })
      return
    }

    try {
      const text = await readBody(request, response)
      let parsed
      try {
        parsed = text.length === 0 ? {} : JSON.parse(text)
      } catch {
        throw badRequest('请求体不是合法 JSON')
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw badRequest('请求体必须是 JSON 对象')
      }
      const body = /** @type {Record<string, unknown>} */ (parsed)
      const methodName = body.method
      if (typeof methodName !== 'string' || methodName.length === 0) throw badRequest('缺少 method')
      if (methodName.length > 120) throw badRequest('method 超长')
      const params = body.params
      if (params !== undefined && (params === null || typeof params !== 'object' || Array.isArray(params))) {
        throw badRequest('params 必须是对象')
      }
      const perm = { loopback: true, authenticated: true, readOnly: false }
      const value = await options.dispatch(methodName, /** @type {Record<string, unknown>} */ (params ?? {}), {
        request,
        perm,
        log,
      })
      sendJson(response, 200, { ok: true, value: value === undefined ? null : value })
    } catch (error) {
      const apiError = toApiError(error)
      if (apiError.status >= 500) log(`api failure ${apiError.code}: ${apiError.hint ?? apiError.message}`)
      sendJson(response, apiError.status, {
        ok: false,
        error: {
          code: apiError.code,
          message: apiError.message,
          ...(apiError.hint === undefined ? {} : { hint: apiError.hint }),
        },
      })
    }
  }

  return {
    apiPath,
    healthPath,
    /**
     * @param {import('node:http').IncomingMessage} request
     * @param {import('node:http').ServerResponse} response
     */
    handler(request, response) {
      void handle(request, response).catch((error) => {
        log(`route failure: ${String(error?.message ?? error)}`)
        if (!response.headersSent) sendText(response, 500, 'internal error')
        else response.end()
      })
    },
  }
}

export { forbidden, notFound }
