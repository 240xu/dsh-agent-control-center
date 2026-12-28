#!/usr/bin/env node
/**
 * Static contract self-check for the plugin source tree: file presence, no
 * forbidden client capabilities, i18n parity, and the module manifest.
 * Prints a report and exits non-zero when a hard rule is violated.
 * @module dsh-agent-control-center/scripts/verify
 */
import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { RULES } from '../lib/core/markdown-checks.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const problems = []
const notes = []

/** @param {string} relative */
async function exists(relative) {
  try {
    await stat(path.join(ROOT, relative))
    return true
  } catch {
    return false
  }
}

/** @param {string} relative @returns {Promise<string>} */
async function text(relative) {
  return readFile(path.join(ROOT, relative), 'utf8')
}

/** Client-loaders seed modules: the only specifiers a plugin bundle may require. */
const ALLOWED_REQUIRES = new Set([
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  'zod',
  '@tanstack/react-virtual',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
])

/** Strip block and line comments so prose never trips a source gate. */
function stripComments(source) {
  let out = ''
  let index = 0
  let mode = 'code'
  while (index < source.length) {
    const two = source.slice(index, index + 2)
    if (mode === 'code') {
      if (two === '/*') { mode = 'block'; index += 2; continue }
      if (two === '//') { mode = 'line'; index += 2; continue }
      out += source[index]
      index += 1
      continue
    }
    if (mode === 'block') {
      if (two === '*/') { mode = 'code'; index += 2; continue }
      index += 1
      continue
    }
    if (source[index] === '\n') { mode = 'code'; out += '\n' }
    index += 1
  }
  return out
}

const REQUIRED = [
  'package.json',
  'cordis.patch.yml',
  'index.js',
  'client.js',
  'icon.svg',
  'locale/zh.json',
  'locale/en.json',
  'lib/core/index.js',
  'lib/core/http.js',
  'lib/core/registry.js',
  'lib/core/store.js',
  'lib/core/atomic.js',
  'lib/core/paths.js',
  'lib/core/caps.js',
  'lib/core/errors.js',
  'lib/core/util.js',
  'lib/core/cache.js',
  'lib/core/compat.js',
  'scripts/build-client.mjs',
  'src/client/kernel.js',
  'src/client/app.js',
  'src/client/i18n/common.js',
  'src/client/pages/more.js',
  'src/client/i18n/more.js',
  'src/client/i18n/templates.js',
]
// The host entry declares its own VERSION literal; a release that bumps one and
// not the other would report a wrong version in /health.
const pkgVersion = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8')).version
const entryVersion = /export const VERSION = '([^']+)'/.exec(await readFile(path.join(ROOT, 'index.js'), 'utf8'))?.[1]
if (pkgVersion !== entryVersion) {
  problems.push(`index.js VERSION (${entryVersion}) must equal package.json version (${pkgVersion})`)
}

for (const relative of REQUIRED) {
  if (!(await exists(relative))) problems.push(`missing required file: ${relative}`)
}

const MODULES = [
  // Host module + the client page / i18n / test that surface it. Several host
  // modules share one compact page ("more" hub or diagnostics/usage), which is
  // intentional: one home per user-facing capability, not one page per module.
  ['agents', 'lib/modules/a-agents.js', 'src/client/pages/agents.js', 'src/client/i18n/agents.js', 'tests/agents.test.mjs'],
  ['usage', 'lib/modules/d-usage.js', 'src/client/pages/usage.js', 'src/client/i18n/usage.js', 'tests/usage.test.mjs'],
  ['quota', 'lib/modules/m-quota.js', 'src/client/pages/usage.js', 'src/client/i18n/usage.js', 'tests/quota.test.mjs'],
  ['diagnostics', 'lib/modules/f-diagnostics.js', 'src/client/pages/diagnostics.js', 'src/client/i18n/diagnostics.js', 'tests/diagnostics.test.mjs'],
  ['overview', 'lib/modules/h-overview.js', 'src/client/pages/about.js', 'src/client/i18n/about.js', 'tests/overview.test.mjs'],
  ['tools', 'lib/modules/b-tools.js', 'src/client/pages/more.js', 'src/client/i18n/more.js', 'tests/tools.test.mjs'],
  ['sessions', 'lib/modules/c-sessions.js', 'src/client/pages/more.js', 'src/client/i18n/more.js', 'tests/sessions.test.mjs'],
  ['meta', 'lib/modules/e-meta.js', 'src/client/pages/more.js', 'src/client/i18n/more.js', 'tests/meta.test.mjs'],
  ['templates', 'lib/modules/g-templates.js', 'src/client/pages/agents.js', 'src/client/i18n/templates.js', 'tests/templates.test.mjs'],
  ['instruction', 'lib/modules/j-instruction.js', 'src/client/pages/agents.js', 'src/client/i18n/agents.js', 'tests/instruction.test.mjs'],
  ['workspace', 'lib/modules/k-workspace.js', 'src/client/pages/more.js', 'src/client/i18n/more.js', 'tests/workspace.test.mjs'],
  ['health', 'lib/modules/l-health.js', 'src/client/pages/diagnostics.js', 'src/client/i18n/diagnostics.js', 'tests/health-check.test.mjs'],
  ['remote', 'lib/modules/n-remote.js', 'src/client/pages/more.js', 'src/client/i18n/more.js', 'tests/remote.test.mjs'],
  ['temperature', 'lib/modules/o-temperature.js', 'src/client/pages/about.js', 'src/client/i18n/about.js', 'tests/temperature.test.mjs'],
  ['timezone', 'lib/modules/p-timezone.js', 'src/client/pages/about.js', 'src/client/i18n/about.js', 'tests/timezone.test.mjs'],
  ['prefs', 'lib/modules/q-prefs.js', 'src/client/pages/about.js', 'src/client/i18n/about.js', 'tests/prefs.test.mjs'],
]

const present = []
for (const [id, host, page, i18n, test] of MODULES) {
  const files = {
    host: await exists(host),
    page: page === null ? true : await exists(page),
    i18n: i18n === null ? true : await exists(i18n),
    test: await exists(test),
  }
  const done = files.host && files.page && files.i18n && files.test
  present.push({ id, ...files, hasPage: page !== null, done })
  if (!done) notes.push(`module ${id}: ${Object.entries(files).filter(([, value]) => !value).map(([key]) => key).join(', ')} incomplete`)
}

// Every literal `t('key')` / `ACC.t('key')` in a page or the shell must exist in
// the dictionaries. A typo used to surface only as a raw key in the rendered
// panel, so this gate turns it into a build failure.
{
  const sources = [
    ...MODULES.map(([, , page]) => page).filter((page) => page !== null),
    'src/client/app.js',
  ]
  // Scan the directory, not the module table: a fragment bundled by build-client
  // must be checked for zh/en parity even before it is wired into a module row.
  const i18nFiles = (await readdir(path.join(ROOT, 'src/client/i18n'))).filter((name) => name.endsWith('.js')).sort().map((name) => `src/client/i18n/${name}`)
  const known = new Set()
  // Per-locale dictionaries: a key present in only one language renders as its
  // raw name for the other audience, which no amount of "exists somewhere"
  // checking would catch.
  const locales = { zh: new Map(), en: new Map() }
  for (const file of i18nFiles) {
    if (!(await exists(file))) continue
    const source = await text(file)
    for (const locale of ['zh', 'en']) {
      const start = source.search(new RegExp(`^\\s*${locale}:\\s*\\{`, 'm'))
      if (start < 0) {
        problems.push(`${file}: locale "${locale}" block is missing`)
        continue
      }
      // Walk braces from the opening `{` of this block to its match.
      const open = source.indexOf('{', start)
      let depth = 0
      let end = open
      for (let i = open; i < source.length; i += 1) {
        if (source[i] === '{') depth += 1
        else if (source[i] === '}') {
          depth -= 1
          if (depth === 0) { end = i; break }
        }
      }
      const block = source.slice(open, end + 1)
      // Values may be single- or double-quoted: an English string with an
      // apostrophe can only be written with double quotes.
      for (const match of block.matchAll(/'([A-Za-z0-9_.-]+)':\s*(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")/g)) {
        locales[locale].set(match[1], match[2] ?? match[3] ?? '')
        known.add(match[1])
      }
    }
  }
  // Parity: same keys, same placeholders, no source-language text in English.
  for (const key of known) {
    for (const locale of ['zh', 'en']) {
      if (!locales[locale].has(key)) problems.push(`i18n key "${key}" is missing from the ${locale} dictionary`)
    }
    const zhValue = locales.zh.get(key)
    const enValue = locales.en.get(key)
    if (zhValue === undefined || enValue === undefined) continue
    const placeholders = (value) => [...value.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((match) => match[1]).sort().join(',')
    if (placeholders(zhValue) !== placeholders(enValue)) {
      problems.push(`i18n key "${key}" uses placeholders {${placeholders(zhValue)}} in zh but {${placeholders(enValue)}} in en`)
    }
    if (/\p{Script=Han}/u.test(enValue)) problems.push(`i18n key "${key}" keeps Chinese text in the en dictionary`)
  }
  for (const file of sources) {
    if (!(await exists(file))) continue
    const code = stripComments(await text(file))
    for (const match of code.matchAll(/\bt\(\s*'([A-Za-z0-9_.-]+)'/g)) {
      const key = match[1]
      if (!known.has(key)) problems.push(`${file}: translated key "${key}" is missing from the dictionaries`)
    }
  }
  // Dynamic template keys cannot be found by the literal scan above: the
  // diagnostics page builds check/impact/action/group keys from the backend
  // manifest, and the AGENTS page builds rule keys from the check registry.
  // Every id the backend can emit must have copy in both languages.
  const requireBoth = (key, label) => {
    for (const locale of ['zh', 'en']) {
      if (!locales[locale].has(key)) problems.push(`${label}: dynamic i18n key "${key}" is missing from the ${locale} dictionary`)
    }
  }
  const diagnosticsCode = await text('lib/modules/f-diagnostics.js')
  const checkIds = new Set()
  const groupIds = new Set()
  for (const match of diagnosticsCode.matchAll(/\bid:\s*'([a-z]+\.[a-zA-Z]+)',\s*group:\s*'([a-z]+)'/g)) {
    checkIds.add(match[1])
    groupIds.add(match[2])
  }
  if (checkIds.size === 0) problems.push('diagnostics dynamic i18n gate: no check ids extracted from lib/modules/f-diagnostics.js')
  for (const id of checkIds) {
    for (const prefix of ['diagnostics.check', 'diagnostics.impact', 'diagnostics.action']) requireBoth(`${prefix}.${id}`, 'diagnostics')
  }
  for (const group of groupIds) requireBoth(`diagnostics.group.${group}`, 'diagnostics')
  for (const rule of [...Object.values(RULES), 'generic']) {
    requireBoth(`agents.rule.${rule}.reason`, 'agents')
    requireBoth(`agents.rule.${rule}.fix`, 'agents')
  }
}

if (await exists('client.js')) {
  const client = await text('client.js')
  if (!client.includes('window.__ModuleLoader__.load(')) problems.push('client.js: missing __ModuleLoader__.load registration')
  if (!client.includes('"dsh-agent-control-center"')) problems.push('client.js: module id mismatch')
  const code = stripComments(client)
  const requires = [...code.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((match) => match[1])
  for (const specifier of new Set(requires)) {
    if (!ALLOWED_REQUIRES.has(specifier)) problems.push(`client.js: forbidden external require('${specifier}')`)
  }
  // A plugin must not reach into other plugins' DOM or replace the application.
  // (Native `Modal` portals itself; we never call document.body directly.)
  for (const forbidden of ['document.body', 'document.querySelector', 'eval(', 'new Function']) {
    if (code.includes(forbidden)) problems.push(`client.js: forbidden pattern "${forbidden}"`)
  }
  const imports = client.split('\n').filter((line) => /^\s*(import|export)\b/.test(line))
  if (imports.length > 0) problems.push(`client.js: ESM import/export leaked into the bundle (${imports.length} lines)`)
}

if (await exists('index.js')) {
  const index = await text('index.js')
  for (const token of ["export const name", 'export function apply', 'createHttp', 'createRegistry', 'webServer']) {
    if (!index.includes(token)) problems.push(`index.js: missing "${token}"`)
  }
}

if (await exists('package.json')) {
  const pkg = JSON.parse(await text('package.json'))
  if (pkg.name !== 'dsh-agent-control-center') problems.push('package.json: name must be dsh-agent-control-center')
  if (pkg.dsh?.client?.platform !== 'web') problems.push('package.json: dsh.client.platform must be web')
  if (pkg.dsh?.bundle?.patch !== './cordis.patch.yml') problems.push('package.json: dsh.bundle.patch must point at cordis.patch.yml')
  if (!pkg.exports?.['./client']) problems.push('package.json: exports["./client"] missing')
}

await checkPageComponents()
process.stdout.write(`modules: ${present.map((entry) => `${entry.id}:${entry.done ? (entry.hasPage ? 'ready' : 'api') : 'incomplete'}`).join(' ')}\n`)
for (const note of notes) process.stdout.write(`note: ${note}\n`)
await checkDesignRules()

if (problems.length > 0) {
  for (const problem of problems) process.stderr.write(`ERROR ${problem}\n`)
  process.exit(1)
}
/**
 * Page files share one closure with the kernel: `ACC`, `h` and `C` come from the
 * bundle preamble. A component call must therefore go through `C` — a bare name
 * resolves to nothing at runtime and renders a blank page instead of failing a
 * gate. This caught `h(Disclosure, …)` after its local helper was removed.
 */

/**
 * Design rules this plugin holds itself to, checked mechanically because a
 * review cannot see them and a screenshot cannot prove them:
 *   - font weight never exceeds 500   (emphasis is size/ink, not weight)
 *   - no dimmed tertiary colour on text  (it fails one of the two themes)
 *   - page roots share one gap          (parallel pages agree on rhythm)
 *   - font sizes come from the existing scale  (11/12/13, plus 14/15/18/20 roles)
 * Every rule names the shared value it should use, so the error tells you what
 * to write instead.
 */
async function checkDesignRules() {
  const dir = path.join(ROOT, 'src', 'client', 'pages')
  const files = (await readdir(dir)).filter((name) => name.endsWith('.js'))
  const ALLOWED_SIZES = new Set([10, 11, 12, 13, 14, 15, 18, 20])
  const sources = [
    await readFile(path.join(ROOT, 'src', 'client', 'app.js'), 'utf8'),
    await readFile(path.join(ROOT, 'src', 'client', 'kernel.js'), 'utf8'),
  ]
  for (const name of files) sources.push(await readFile(path.join(dir, name), 'utf8'))
  const labels = ['src/client/app.js', 'src/client/kernel.js', ...files.map((name) => `src/client/pages/${name}`)]
  for (const [text, label] of sources.map((text, index) => [text, labels[index]])) {
    for (const match of text.matchAll(/font-?weight:\s*['"]?(\d{3})/gi)) {
      if (Number(match[1]) > 500) problems.push(`${label}: font-weight ${match[1]} exceeds the 500 ceiling`)
    }
    for (const match of text.matchAll(/font:\s*['"]?(\d{3})\s/g)) {
      if (Number(match[1]) > 500) problems.push(`${label}: font shorthand weight ${match[1]} exceeds the 500 ceiling`)
    }
    const lines = text.split('\n')
    lines.forEach((line, index) => {
      // A dimmed token is fine as a border/background; on text it is not.
      if (!/label-tertiary/.test(line)) return
      if (!/color:\s*['"]?var\(--dsw-alias-label-tertiary/.test(line)) return
      if (/--acc-fg-faint,/.test(line)) return
      problems.push(`${label}:${index + 1}: text uses the dimmed tertiary colour; use var(--acc-fg-faint, …)`)
    })
    for (const match of text.matchAll(/fontSize:\s*['"]?(\d+)/g)) {
      if (!ALLOWED_SIZES.has(Number(match[1])) && label !== 'src/client/app.js') {
        problems.push(`${label}: font size ${match[1]} is outside the page scale (10/11/12/13 + title roles)`)
      }
    }
  }
  // Parallel pages agree on the top-level rhythm; a single page drifting is the
  // usual symptom of a copied block that lost its context.
  for (const name of files) {
    const text = await readFile(path.join(dir, name), 'utf8')
    for (const match of text.matchAll(/const PAGE_STYLE = \{ display: 'flex', flexDirection: 'column', gap: '?(\d+)/g)) {
      if (Number(match[1]) !== 12) problems.push(`src/client/pages/${name}: PAGE_STYLE gap ${match[1]} differs from the shared 12`)
    }
  }
}

async function checkPageComponents() {
  const dir = path.join(ROOT, 'src', 'client', 'pages')
  const files = (await readdir(dir)).filter((name) => name.endsWith('.js'))
  const known = new Set(['h', 'ACC', 'C', 'String', 'Number', 'Math', 'Object', 'Array', 'Boolean', 'JSON', 'Date'])
  for (const name of files) {
    const text = await readFile(path.join(dir, name), 'utf8')
    const declared = new Set()
    for (const match of text.matchAll(/\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/g)) declared.add(match[1])
    for (const match of text.matchAll(/\bconst\s+([A-Za-z_$][\w$]*)\s*=/g)) declared.add(match[1])
    for (const match of text.matchAll(/(?:^|[^\w$.])h\(\s*([A-Z][A-Za-z0-9_$]*)\b/g)) {
      const label = match[1]
      if (declared.has(label) || known.has(label)) continue
      problems.push(`src/client/pages/${name}: h(${label}, …) is not declared in this file and is not a bundle global; call C.${label} instead`)
    }
  }
}

process.stdout.write('verify: ok\n')
