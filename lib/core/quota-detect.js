/**
 * Auto-detection for the quota module.
 *
 * The user should not have to re-type every key into a quota panel: the model
 * providers are already configured, so their names, endpoints and credential
 * references are enough to decide "is this a vendor whose plan reports its own
 * windows or balance?".
 *
 * Sources, all read-only and none of them secret-bearing:
 * - the active profile's composition (`cordis.patch.yml`, then `cordis.yml`):
 *   only `providers.<name>.baseURL` and `.apiKeyEnv` are extracted. No other
 *   value is read, and a provider with an inline `apiKey` is skipped rather than
 *   read.
 * - credential references are resolved by the host's own `credentials` service
 *   (`resolve(ref)`), so the plugin never opens a credential file itself.
 * - local logins (Claude / Codex / Gemini / `gh` / Command Code) whose files
 *   already exist.
 *
 * Mapping is a documented heuristic over host and reference name. An endpoint we
 * cannot classify is reported as unmapped with the reason, never guessed; an
 * endpoint whose vendor has no usage API is skipped with that reason attached.
 *
 * @module dsh-agent-control-center/core/quota-detect
 */
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { isLoopbackUrl, originOf } from './quota.js'

/**
 * Relay endpoints that can be identified by asking them: a Sub2API relay answers
 * `GET /v1/usage` with `mode`/`quota`/`rate_limits`, a New-API family relay
 * answers `GET /api/user/self` with `{success, data.quota}`. Cheap, idempotent
 * GETs used only when the host/ref heuristics cannot decide.
 * @type {ReadonlyArray<{ flavor: string, path: string, looksRight: (payload: any) => boolean }>}
 */
export const FINGERPRINTS = Object.freeze([
  {
    flavor: 'sub2api',
    path: '/v1/usage',
    looksRight: (payload) => payload !== null && typeof payload === 'object'
      && (typeof payload.mode === 'string' || payload.quota !== undefined || Array.isArray(payload.rate_limits) || payload.subscription !== undefined),
  },
  {
    flavor: 'new-api',
    path: '/api/user/self',
    looksRight: (payload) => payload !== null && typeof payload === 'object'
      && payload.data !== null && typeof payload.data === 'object'
      && (payload.data.quota !== undefined || payload.data.used_quota !== undefined),
  },
])

/**
 * @typedef {object} DetectedProvider
 * @property {string} id
 * @property {string} flavor
 * @property {string} label
 * @property {string | null} baseUrl
 * @property {string | null} apiKeyEnv
 * @property {string} source
 * @property {string} detail
 */

/**
 * Endpoint / reference heuristics, most specific first. `flavor` is the catalog
 * entry; `reason` documents why a recognised vendor is not queried;
 * @type {ReadonlyArray<{ test: RegExp, flavor?: string, reason?: string, label?: string }>}
 */
export const HOST_RULES = Object.freeze([
  { test: /(^|\.)opencode\.ai$/, flavor: 'opencode-go' },
  { test: /(^|\.)api\.z\.ai$|(^|\.)open\.bigmodel\.cn$/, flavor: 'zai-coding-plan' },
  { test: /(^|\.)api\.deepseek\.com$/, flavor: 'deepseek' },
  { test: /(^|\.)openrouter\.ai$/, flavor: 'openrouter' },
  { test: /(^|\.)api\.moonshot\.(cn|ai)$/, flavor: 'moonshot', label: 'Moonshot / Kimi API' },
  { test: /(^|\.)api\.x\.ai$/, flavor: 'xai' },
  { test: /(^|\.)api\.minimaxi?\.(com|io)$/, flavor: 'minimax-coding-plan' },
  { test: /(^|\.)api\.xiaomimimo\.com$/, flavor: 'xiaomi-mimo' },
  { test: /(^|\.)zenmux\.ai$/, flavor: 'zenmux' },
  { test: /(^|\.)api\.commandcode\.ai$/, flavor: 'command-code' },
  { test: /(^|\.)api\.github\.com$/, flavor: 'github-copilot' },
  { test: /(^|\.)api\.anthropic\.com$/, reason: 'API key 端没有订阅窗口（窗口接口只认 Claude Code 登录态）' },
  { test: /(^|\.)api\.openai\.com$/, reason: 'API key 端没有余额/窗口接口' },
  { test: /(^|\.)cloudcode-pa\.googleapis\.com$/, reason: '需要 Gemini CLI 登录态，API key 不够' },
  // The AMR gateway answers `/v1/models` only. Its quota comes from the control
  // plane with the account's control key, which the device-authorization flow
  // stores; a local daemon is not a supported source.
  { test: /(^|\.)(amr-link|amr-api)\.open-design\.ai$/, flavor: 'opendesign-vela-cloud', label: 'OpenDesign' },
  { test: /(^|\.)straitapi\.com$/, reason: '未知中转站：没有可核实的额度端点' },
])

/** Reference-name heuristics for providers whose `baseURL` is the default one. */
export const REF_RULES = Object.freeze([
  { test: /OPENCODE(_GO)?_API_KEY|^ZEN_API_KEY$/, flavor: 'opencode-go' },
  { test: /ZAI_|ZHIPU|BIGMODEL|GLM_/, flavor: 'zai-coding-plan' },
  { test: /DEEPSEEK/, flavor: 'deepseek' },
  { test: /OPENROUTER/, flavor: 'openrouter' },
  { test: /MOONSHOT|KIMI/, flavor: 'moonshot' },
  { test: /XAI_|^GROK_/, flavor: 'xai' },
  { test: /MINIMAX/, flavor: 'minimax-coding-plan' },
  { test: /XIAOMI|MIMO_/, flavor: 'xiaomi-mimo' },
  { test: /COMMAND_?CODE/, flavor: 'command-code' },
  { test: /COPILOT|GITHUB_TOKEN|^GH_TOKEN$/, flavor: 'github-copilot' },
  { test: /ZENMUX/, flavor: 'zenmux' },
  { test: /LITELLM/, flavor: 'litellm' },
])

/**
 * Parse the `providers:` mappings out of a composition document. This is a
 * deliberately narrow reader for one documented structure, not a YAML parser:
 * it recognises a `providers:` line and the `name:` entries two spaces deeper,
 * then takes only `baseURL` / `apiKeyEnv` from each. Anything else is ignored.
 * @param {string} text
 * @returns {Array<{ name: string, baseURL: string | null, apiKeyEnv: string | null, hasInlineKey: boolean }>}
 */
export function parseProviderBlocks(text) {
  /** @type {Array<{ name: string, baseURL: string | null, apiKeyEnv: string | null, hasInlineKey: boolean }>} */
  const found = []
  if (typeof text !== 'string' || text.length === 0) return found
  const lines = text.split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const header = /^(\s*)providers:\s*$/.exec(lines[index])
    if (header === null) continue
    const base = header[1].length
    let current = null
    for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
      const line = lines[cursor]
      if (line.trim() === '' || line.trim().startsWith('#')) continue
      const indent = line.length - line.trimStart().length
      if (indent <= base) break
      const entry = new RegExp(`^\\s{${base + 2}}([A-Za-z0-9._-]+):\\s*$`).exec(line)
      if (entry !== null) {
        current = { name: entry[1], baseURL: null, apiKeyEnv: null, hasInlineKey: false }
        found.push(current)
        continue
      }
      if (current === null) continue
      const baseUrl = /^\s*baseURL:\s*(\S+)\s*$/.exec(line)
      if (baseUrl !== null) current.baseURL = baseUrl[1].replace(/^["']|["']$/g, '')
      const ref = /^\s*apiKeyEnv:\s*(\S+)\s*$/.exec(line)
      if (ref !== null) current.apiKeyEnv = ref[1].replace(/^["']|["']$/g, '')
      if (/^\s*apiKey:\s*\S+/.test(line)) current.hasInlineKey = true
    }
  }
  return found
}

/**
 * Classify one configured provider.
 * @param {{ name: string, baseURL: string | null, apiKeyEnv: string | null, hasInlineKey: boolean }} provider
 * @returns {{ flavor: string, label?: string } | { skip: string } | { unknown: string }}
 */
export function classifyProvider(provider) {
  let host = ''
  if (typeof provider.baseURL === 'string' && provider.baseURL.length > 0) {
    try {
      const parsed = new URL(provider.baseURL)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { skip: `不支持的协议 ${parsed.protocol}` }
      host = parsed.hostname
    } catch {
      return { skip: 'baseURL 不是合法 URL' }
    }
  }
  if (host.length > 0) {
    for (const rule of HOST_RULES) {
      if (!rule.test.test(host)) continue
      if (rule.flavor !== undefined) return { flavor: rule.flavor, ...(rule.label === undefined ? {} : { label: rule.label }) }
      return { skip: rule.reason ?? '该端点没有额度接口' }
    }
  }
  const ref = typeof provider.apiKeyEnv === 'string' ? provider.apiKeyEnv : ''
  if (host.length === 0 && ref.length > 0) {
    // No baseURL means the vendor's own default endpoint, so the reference name
    // is trustworthy evidence; with a custom relay host it is not.
    for (const rule of REF_RULES) {
      if (rule.test.test(ref)) return { flavor: rule.flavor }
    }
  }
  // A provider with a local baseURL is a self-hosted relay; it cannot be
  // classified without asking it.
  if (host.length > 0 && isLoopbackUrl(`http://${host}`)) return { unknown: `本机端点 ${host}（需指纹识别）` }
  if (host.length === 0) return { unknown: `provider "${provider.name}" 没有 baseURL，无法判断端点` }
  return { unknown: `未识别的端点 ${host}（可显式配置 flavor）` }
}

/**
 * The base a known vendor's quota endpoint is built from, given the model
 * provider's `baseURL`.
 *
 * A vendor's quota path is documented against the vendor root, while a model
 * provider's `baseURL` may carry any API subpath (`/v1`, `/api/v1`,
 * `/api/coding/paas/v4`). The origin drops that subpath cleanly; trimming only
 * `/v1` turned `https://openrouter.ai/api/v1` into `https://openrouter.ai/api`
 * and the catalog appended `/api/v1/credits` a second time. An unparsable value
 * falls back to the OpenAI-compatible `/v1` trim.
 * @param {string | null} baseURL
 * @returns {string | null}
 */
export function vendorQuotaBase(baseURL) {
  if (typeof baseURL !== 'string' || baseURL === '') return null
  return originOf(baseURL) ?? baseURL.replace(/\/v1\/?$/, '')
}

/**
 * Credential references the detector is allowed to report / use. A reference is
 * a name, never a value.
 * @param {unknown} value
 * @returns {string | null}
 */
export function validRefName(value) {
  return typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_]{1,64}$/.test(value) ? value : null
}

/**
 * Read the active profile's composition documents.
 * @param {{ dshHome: string, profile?: string, documentPath?: string | null }} context
 * @returns {Promise<{ files: string[], text: string, errors: string[] }>}
 */
export async function readComposition(context) {
  /** @type {string[]} */
  const files = []
  const profile = typeof context.profile === 'string' && context.profile.length > 0 ? context.profile : 'web'
  if (typeof context.documentPath === 'string' && context.documentPath.length > 0) files.push(context.documentPath)
  const dir = path.join(context.dshHome, 'profiles', profile)
  for (const name of ['cordis.yml', 'cordis.patch.yml']) {
    const candidate = path.join(dir, name)
    if (!files.includes(candidate)) files.push(candidate)
  }
  let text = ''
  const errors = []
  for (const file of files) {
    try {
      text += `\n${await readFile(file, 'utf8')}`
    } catch (error) {
      if (error?.code !== 'ENOENT') errors.push(`读取 ${path.basename(file)} 失败（${String(error?.code ?? error)}）`)
    }
  }
  return { files, text, errors }
}
