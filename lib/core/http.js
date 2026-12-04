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

/** Loopback names a browser can use to reach this machine. */
const LOOPBACK_HOSTNAMES = new Set(['localhost', '::1', '127.0.0.1'])

/** @param {string} name @returns {boolean} */
function isLoopbackHostname(name) {
  const host = name.toLowerCase()
  return LOOPBACK_HOSTNAMES.has(host) || host.endsWith('.localhost') || host.startsWith('127.')
}

/** @param {string} value @returns {'http:' | 'https:' | undefined} */
function asScheme(value) {
  const scheme = value.trim().toLowerCase()
  if (scheme === 'http' || scheme === 'http:') return 'http:'
  if (scheme === 'https' || scheme === 'https:') return 'https:'
  return undefined
}

/** @param {Record<string, unknown>} headers @param {string} name @returns {string} */
function headerOf(headers, name) {
  const value = headers[name] ?? headers[name.toLowerCase()]
  if (Array.isArray(value)) return value.length > 0 ? String(value[0]) : ''
  return value === undefined || value === null ? '' : String(value)
}

/**
 * The scheme a browser actually used, which differs from the socket when a
 * proxy terminates TLS in front of the listener.
 * @param {Record<string, unknown>} headers
 * @param {boolean} encrypted
 * @returns {'http:' | 'https:'}
 */
function requestScheme(headers, encrypted) {
  const forwarded = headerOf(headers, 'x-forwarded-proto').split(',')[0]
  return asScheme(forwarded) ?? (encrypted ? 'https:' : 'http:')
}

/** @param {string} authority @param {'http:' | 'https:'} scheme @returns {URL | undefined} */
function parseAuthorityUrl(authority, scheme) {
  if (authority.length === 0) return undefined
  try {
    const url = new URL(`${scheme}//${authority}`)
    return url.hostname.length > 0 ? url : undefined
  } catch {
    return undefined
  }
}

/** @param {string} origin @returns {URL | undefined} */
function parseOriginUrl(origin) {
  try {
    const url = new URL(origin)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    return url
  } catch {
    return undefined
  }
}

/** Compare an allowed origin's authority with the request host, ignoring the scheme. */
function authorityMatches(allowedOrigin, hostUrl) {
  const allowed = parseOriginUrl(allowedOrigin)
  if (allowed === undefined) return false
  return allowed.host === hostUrl.host
}

/** Same-authority check with the Origin's own scheme, as the host does. */
function originMatchesHost(origin, hostHeader) {
  const originUrl = parseOriginUrl(origin)
  if (originUrl === undefined) return false
  const hostUrl = parseAuthorityUrl(hostHeader, originUrl.protocol)
  return hostUrl !== undefined && originUrl.host === hostUrl.host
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
  /** Binary download: the workspace package archive. */
  const packPath = `${prefix}/pack`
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
        // The host already ran its own admission for this route; a broken
        // hand-off must not turn into a second, stricter decision.
        log(`connection.requestRejection failed: ${String(error?.message ?? error)}`)
        return undefined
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
        return undefined
      }
    }
    return undefined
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

    if (path !== apiPath && path !== healthPath && path !== packPath) {
      sendText(response, 404, 'not found')
      return
    }

    const rejection = rejectionOf(request)
    const connectionAvailable = options.getConnection?.() !== undefined
    try {
      options.onRequest?.({
        path,
        method,
        status: rejection,
        // Source trust belongs to the host: the plugin never decides on Host or
        // Origin, so a refusal here is always the host connection's own 401/403.
        layer: connectionAvailable ? 'host' : 'none',
        code: rejection === undefined ? 'admitted' : 'host-rejected',
        host: String(request.headers.host ?? '').slice(0, 200),
        origin: String(request.headers.origin ?? '').slice(0, 200),
        site: String(request.headers['sec-fetch-site'] ?? '').slice(0, 40),
        address: String(request.socket?.remoteAddress ?? ''),
        probe: request.headers['x-acc-probe'] === '1',
      })
    } catch {
      /* recording must never turn a request into an error */
    }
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

    if (path === packPath) {
      if (method !== 'GET') {
        sendJson(response, 405, { ok: false, error: { code: 'method_not_allowed', message: '只支持 GET' } })
        return
      }
      // Delegated so the archive streams instead of being buffered by this layer.
      await options.download?.(request, response, url)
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
