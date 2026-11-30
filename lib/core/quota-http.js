/**
 * Outbound JSON GET for the subscription-quota probes.
 *
 * One request, one timeout, one byte cap. The caller supplies the credential
 * header; this module never logs or returns it. An HTTP proxy is supported
 * because hosts under a restricted egress (containers, egress-filtered
 * accounts) cannot reach provider APIs directly.
 *
 * @module dsh-agent-control-center/core/quota-http
 */
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'

/** Hard wall for one probe. A subscription endpoint answers in milliseconds. */
const DEFAULT_TIMEOUT_MS = 15_000
/** A quota payload is a few hundred bytes; anything larger is a wrong URL. */
const DEFAULT_MAX_BYTES = 64 * 1024

/** @typedef {{ http?: string, https?: string }} ProxyConfig */

/** @param {string} url @returns {ProxyConfig | undefined} */
function proxyFromEnv(url) {
  const https = process.env.HTTPS_PROXY || process.env.https_proxy
  const plain = process.env.HTTP_PROXY || process.env.http_proxy
  const pick = url.startsWith('https:') ? https || plain : plain || https
  return pick === undefined || pick.length === 0 ? undefined : { https: pick, http: pick }
}

/** @param {ProxyConfig | undefined} proxy @param {string} url @returns {string | undefined} */
function proxyFor(proxy, url) {
  if (proxy === undefined || proxy === null) return undefined
  // A caller that configures one proxy URL expects it used for every scheme;
  // silently going direct would leak the request past the configured egress.
  const preferred = url.startsWith('https:') ? proxy.https : proxy.http
  const fallback = url.startsWith('https:') ? proxy.http : proxy.https
  const value = typeof preferred === 'string' && preferred.length > 0 ? preferred : fallback
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * Build the CONNECT request for an HTTP proxy, or explain why it cannot be
 * built. Kept pure so the exact request line is testable without a proxy.
 * @param {string} targetUrl
 * @param {string} proxyUrl
 * @param {number} timeoutMs
 * @returns {{ ok: true, value: Record<string, unknown> } | { ok: false, detail: string }}
 */
export function connectOptionsFor(targetUrl, proxyUrl, timeoutMs) {
  let target
  let proxy
  try {
    target = new URL(targetUrl)
    proxy = new URL(proxyUrl)
  } catch {
    return { ok: false, detail: '代理或目标地址不是合法 URL' }
  }
  if (proxy.protocol !== 'http:') return { ok: false, detail: `代理协议不受支持：${proxy.protocol}` }
  const targetPort = target.port === '' ? (target.protocol === 'https:' ? 443 : 80) : target.port
  const targetHost = `${target.hostname}:${targetPort}`
  /** @type {Record<string, string>} */
  const headers = { Host: targetHost }
  if (proxy.username !== '') {
    const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`
    headers['Proxy-Authorization'] = `Basic ${Buffer.from(credentials).toString('base64')}`
  }
  return {
    ok: true,
    value: {
      host: proxy.hostname,
      port: proxy.port === '' ? 80 : Number(proxy.port),
      method: 'CONNECT',
      // `CONNECT` uses the authority form; anything else (e.g. a placeholder) is
      // an invalid request line and every proxy rejects it.
      path: targetHost,
      headers,
      agent: false,
      timeout: timeoutMs,
    },
  }
}

/**
 * Open a CONNECT tunnel through an HTTP proxy.
 * @param {string} targetUrl
 * @param {string} proxyUrl
 * @param {number} timeoutMs
 * @returns {Promise<import('node:stream').Duplex>}
 */
export function connectViaProxy(targetUrl, proxyUrl, timeoutMs) {
  return new Promise((resolve, reject) => {
    const options = connectOptionsFor(targetUrl, proxyUrl, timeoutMs)
    if (options.ok !== true) {
      reject(Object.assign(new Error(options.detail), { code: 'proxy_config' }))
      return
    }
    const request = http.request(options.value)
    request.on('connect', (response, socket, head) => {
      if (response.statusCode !== 200) {
        socket.destroy()
        reject(Object.assign(new Error(`代理拒绝建立隧道（HTTP ${response.statusCode}）`), { code: 'proxy_connect' }))
        return
      }
      if (head !== undefined && head.length > 0) {
        // Consume any bytes the proxy already sent so TLS starts clean.
        socket.unshift(head)
      }
      resolve(socket)
    })
    request.on('timeout', () => {
      request.destroy(Object.assign(new Error('代理连接超时'), { code: 'timeout' }))
    })
    request.on('error', (error) => reject(error))
    request.end()
  })
}

/**
 * GET one JSON document.
 * @param {string} url
 * @param {{ headers?: Record<string, string>, timeoutMs?: number, maxBytes?: number, proxy?: ProxyConfig | null, method?: 'GET' | 'POST', body?: string }} [options]
 * @returns {Promise<{ status: number, headers: Record<string, string | string[]>, body: string, bytes: number, durationMs: number }>}
 */
export async function getJson(url, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
  const proxy = options.proxy === null ? undefined : proxyFor(options.proxy ?? proxyFromEnv(url), url)
  const started = Date.now()
  let socket
  if (url.startsWith('https:') && proxy !== undefined) {
    try {
      socket = await connectViaProxy(url, proxy, timeoutMs)
    } catch (error) {
      throw error instanceof Error ? error : new Error(String(error))
    }
  }
  return await new Promise((resolve, reject) => {
    const target = new URL(url)
    const transport = target.protocol === 'https:' ? https : http
    // A plain-HTTP endpoint behind a proxy uses the absolute-URI form, with the
    // request sent *to the proxy*; otherwise the configured proxy is ignored.
    const viaProxy = socket === undefined && target.protocol === 'http:' && proxy !== undefined
    const proxyTarget = viaProxy ? new URL(proxy) : undefined
    /** @type {Record<string, string>} */
    const headers = {
      Accept: 'application/json',
      'Accept-Encoding': 'identity',
      ...options.headers,
    }
    if (viaProxy) {
      headers.Host = target.host
      if (proxyTarget !== undefined && proxyTarget.username !== '') {
        const credentials = `${decodeURIComponent(proxyTarget.username)}:${decodeURIComponent(proxyTarget.password)}`
        headers['Proxy-Authorization'] = `Basic ${Buffer.from(credentials).toString('base64')}`
      }
    }
    if (typeof options.body === 'string' && options.body.length > 0) {
      headers['Content-Length'] = String(Buffer.byteLength(options.body))
    }
    const requestOptions = {
      method: options.method ?? 'GET',
      host: viaProxy ? proxyTarget.hostname : target.hostname,
      port: viaProxy
        ? (proxyTarget.port === '' ? 80 : Number(proxyTarget.port))
        : (target.port === '' ? (target.protocol === 'https:' ? 443 : 80) : Number(target.port)),
      path: viaProxy ? url : `${target.pathname}${target.search}`,
      headers,
      timeout: timeoutMs,
    }
    // `createConnection` is only honoured when no Agent is in play, so a tunnelled
    // request must disable the default agent explicitly.
    const request = transport.request(
      socket === undefined ? requestOptions : { ...requestOptions, agent: false, createConnection: () => socket },
    )
    let settled = false
    /** A tunnelled socket is ours alone: nothing else will reuse or close it. */
    const releaseTunnel = () => {
      if (socket !== undefined) socket.destroy()
    }
    const fail = (error) => {
      if (settled) return
      settled = true
      request.destroy()
      releaseTunnel()
      reject(error)
    }
    request.on('response', (response) => {
      const chunks = []
      let size = 0
      let tooLarge = false
      response.on('data', (chunk) => {
        if (tooLarge) return
        size += chunk.length
        if (size > maxBytes) {
          tooLarge = true
          request.destroy()
          fail(Object.assign(new Error(`响应超过 ${maxBytes} 字节上限`), { code: 'too_large' }))
          return
        }
        chunks.push(chunk)
      })
      response.on('end', () => {
        if (settled) return
        settled = true
        releaseTunnel()
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks).toString('utf8'),
          bytes: size,
          durationMs: Date.now() - started,
        })
      })
      response.on('error', fail)
    })
    request.on('timeout', () => {
      fail(Object.assign(new Error(`请求超过 ${timeoutMs} ms 未完成`), { code: 'timeout' }))
    })
    request.on('error', (error) => {
      if (socket !== undefined) socket.destroy()
      fail(error)
    })
    if (typeof options.body === 'string' && options.body.length > 0) request.write(options.body)
    request.end()
  })
}

/**
 * Parse a JSON body without leaking the raw payload into an error message.
 * @param {string} body
 * @returns {{ ok: true, value: unknown } | { ok: false, code: string, detail: string }}
 */
export function parseJsonBody(body) {
  if (typeof body !== 'string' || body.trim().length === 0) {
    return { ok: false, code: 'invalid_response', detail: '响应体为空' }
  }
  try {
    return { ok: true, value: JSON.parse(body) }
  } catch {
    // A non-JSON body is usually an error page; keep only its shape, never its text.
    return { ok: false, code: 'invalid_response', detail: `响应不是 JSON（${body.length} 字节，前 16 字符已忽略）` }
  }
}
