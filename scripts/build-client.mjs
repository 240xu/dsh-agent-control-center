#!/usr/bin/env node
/**
 * Builds `client.js` from `src/client/` without a bundler.
 *
 * Concatenation order: kernel → i18n fragments (alphabetical) → components
 * (alphabetical) → pages (alphabetical) → app. Every source file is a plain script sharing one
 * closure inside the lazy-CJS factory that the DSH client module system
 * expects. The script also verifies i18n key parity (zh/en) and that no source
 * file smuggles in an ESM import/export.
 *
 * @module dsh-agent-control-center/scripts/build-client
 */
import { readdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import vm from 'node:vm'

const ROOT = path.resolve(import.meta.dirname, '..')
const SRC = path.join(ROOT, 'src', 'client')
const OUT = path.join(ROOT, 'client.js')
const MAX_CLIENT_BYTES = 1536 * 1024

/** @param {string} dir @param {string} suffix @returns {Promise<string[]>} */
async function listSources(dir, suffix) {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(suffix))
    .map((entry) => path.join(dir, entry.name))
    .sort()
}

/** @param {string} file @param {string} text */
function assertPlainScript(file, text) {
  const lines = text.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (/^\s*(import|export)\b/.test(line)) {
      throw new Error(`${path.relative(ROOT, file)}:${index + 1}: client sources must be plain scripts (no import/export)`)
    }
  }
}

/**
 * Evaluate only the i18n fragments against a stub ACC so the build can prove
 * both dictionaries carry the same keys before shipping.
 * @param {Array<{ file: string, code: string }>} fragments
 */
function collectI18n(fragments) {
  const registry = { zh: Object.create(null), en: Object.create(null) }
  const stub = {
    i18n: { zh: Object.create(null), en: Object.create(null) },
    addI18n(dictionary) {
      for (const language of ['zh', 'en']) {
        const part = dictionary[language]
        if (part === undefined) continue
        for (const [key, value] of Object.entries(part)) {
          if (typeof value !== 'string') throw new Error(`i18n ${language}.${key} must be a string`)
          if (Object.prototype.hasOwnProperty.call(registry[language], key)) {
            throw new Error(`i18n duplicate key ${language}.${key}`)
          }
          registry[language][key] = value
        }
      }
    },
  }
  const sandbox = { ACC: stub, console, React: {}, h: () => null }
  for (const fragment of fragments) {
    vm.runInNewContext(fragment.code, sandbox, { filename: fragment.file })
  }
  return registry
}

/** @param {Record<string, string>} left @param {Record<string, string>} right */
function compareKeys(left, right) {
  const leftKeys = Object.keys(left).sort()
  const rightKeys = Object.keys(right).sort()
  const missingEn = leftKeys.filter((key) => !rightKeys.includes(key))
  const missingZh = rightKeys.filter((key) => !leftKeys.includes(key))
  return { missingEn, missingZh }
}

async function main() {
  const kernelPath = path.join(SRC, 'kernel.js')
  const appPath = path.join(SRC, 'app.js')
  const kernel = await readFile(kernelPath, 'utf8')
  const app = await readFile(appPath, 'utf8')
  assertPlainScript(kernelPath, kernel)
  assertPlainScript(appPath, app)

  const i18nFiles = await listSources(path.join(SRC, 'i18n'), '.js')
  const componentFiles = await listSources(path.join(SRC, 'components'), '.js')
  const pageFiles = await listSources(path.join(SRC, 'pages'), '.js')
  const parts = [{ file: kernelPath, code: kernel }]
  const i18nParts = []
  for (const file of i18nFiles) {
    const code = await readFile(file, 'utf8')
    assertPlainScript(file, code)
    parts.push({ file, code })
    i18nParts.push({ file, code })
  }
  for (const file of componentFiles) {
    const code = await readFile(file, 'utf8')
    assertPlainScript(file, code)
    parts.push({ file, code })
  }
  for (const file of pageFiles) {
    const code = await readFile(file, 'utf8')
    assertPlainScript(file, code)
    if (!code.includes('ACC.registerPage(')) {
      throw new Error(`${path.relative(ROOT, file)}: page source must call ACC.registerPage`)
    }
    parts.push({ file, code })
  }
  parts.push({ file: appPath, code: app })

  const i18n = collectI18n(i18nParts)
  const parity = compareKeys(i18n.zh, i18n.en)
  if (parity.missingEn.length > 0) {
    throw new Error(`i18n: missing en keys: ${parity.missingEn.join(', ')}`)
  }
  if (parity.missingZh.length > 0) {
    throw new Error(`i18n: missing zh keys: ${parity.missingZh.join(', ')}`)
  }

  const pkg = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'))
  // Every section ends with an explicit `;`: adjacent sections are concatenated
  // into one closure, and a section ending in `})` followed by a section
  // starting with `(` would otherwise parse as one call expression
  // (`ACC.addI18n({...})((function page(){...})())`), which fails at runtime
  // with "is not a function". The empty statement is harmless between sections.
  const body = parts
    .map((part) => `/* ---- ${path.relative(SRC, part.file)} ---- */\n${part.code.trimEnd()}\n;`)
    .join('\n\n')

  const output = `// Generated by scripts/build-client.mjs from src/client/ — do not edit.
// DSH client module: ${pkg.name}@${pkg.version} (${i18nFiles.length} i18n fragments, ${componentFiles.length} components, ${pageFiles.length} pages)
window.__ModuleLoader__.load({
  id: ${JSON.stringify(pkg.name)},
  factory(require) {
    'use strict'
    const React = require('react')
    const h = React.createElement
    const ACC_VERSION = ${JSON.stringify(pkg.version)}
${body}
  },
})
`

  // Fail the build on a syntax error instead of shipping a broken bundle.
  new vm.Script(output.replace(/\bwindow\.__ModuleLoader__\.load\(/, ';('), { filename: 'client.js' })

  // Execute the factory once with stand-ins for the host loader and `react`, so
  // a section-boundary or top-level mistake fails the build instead of surfacing
  // as a silent "entry did not activate" warning in the browser.
  const probe = new vm.Script(output, { filename: 'client.js' }).runInNewContext({
    window: {
      __ModuleLoader__: {
        load(spec) {
          if (spec === null || typeof spec !== 'object') throw new Error('client.js: load() requires an object')
          if (spec.id !== pkg.name) throw new Error(`client.js: load id must be ${pkg.name}`)
          if (typeof spec.factory !== 'function') throw new Error('client.js: factory must be a function')
          const hookNames = ['useState', 'useEffect', 'useMemo', 'useRef', 'useCallback', 'useTransition']
          const react = { createElement: () => null }
          for (const name of hookNames) react[name] = () => undefined
          const exports = spec.factory((request) => {
            if (request === 'react') return react
            throw new Error(`client.js: unexpected require(${JSON.stringify(request)})`)
          })
          if (exports === null || typeof exports !== 'object') throw new Error('client.js: factory must return the plugin exports')
          if (typeof exports.apply !== 'function') throw new Error('client.js: plugin exports must expose apply()')
          if (!Array.isArray(exports.inject)) throw new Error('client.js: plugin exports must declare inject[]')
        },
      },
    },
    console,
  })
  void probe
  const bytes = Buffer.byteLength(output, 'utf8')
  if (bytes > MAX_CLIENT_BYTES) {
    throw new Error(`client.js exceeds ${MAX_CLIENT_BYTES} bytes (${bytes})`)
  }
  await writeFile(OUT, output, 'utf8')
  process.stdout.write(
    `client.js written: ${bytes} bytes, components=[${componentFiles.map((file) => path.basename(file, '.js')).join(', ')}], pages=[${pageFiles.map((file) => path.basename(file, '.js')).join(', ')}], i18n keys=${Object.keys(i18n.zh).length}\n`,
  )
}

await main()
