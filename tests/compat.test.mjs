/**
 * Compatibility-layer contract:
 *  - version parsing and comparison follow semver precedence for the subset DSH
 *    version strings use, and refuse anything else instead of guessing;
 *  - the module requirement matrix stays in sync with `caps.js`, the module
 *    files, and the declared support range in `package.json`;
 *  - one verdict per host: full only inside the measured window with every
 *    module whole, degraded for every unproven-but-usable combination, and
 *    unsupported only when the host cannot serve the plugin at all;
 *  - version detection reads the host-provided manifest first and never throws
 *    when nothing is readable;
 *  - the verdict is serializable, deterministic, and side-effect free so
 *    `/health`, diagnostics, and the write gate can reuse it.
 */
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import {
  CAPABILITY_NAMES,
  DECLARED_MAX,
  DECLARED_MIN,
  MAX_TESTED,
  MIN_SUPPORTED,
  MODULE_REQUIREMENTS,
  TESTED,
  VERSION_SOURCE,
  compareVersions,
  createCompatibility,
  detectVersion,
  evaluate,
  hasHostService,
  normalizeCapabilities,
  parseVersion,
  probeHostServices,
} from '../lib/core/compat.js'
import { makeTempHome } from './helpers.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')
const MODULE_FILES = Object.freeze({
  agents: 'lib/modules/a-agents.js',
  tools: 'lib/modules/b-tools.js',
  sessions: 'lib/modules/c-sessions.js',
  usage: 'lib/modules/d-usage.js',
  meta: 'lib/modules/e-meta.js',
  diagnostics: 'lib/modules/f-diagnostics.js',
  templates: 'lib/modules/g-templates.js',
  overview: 'lib/modules/h-overview.js',
  recovery: 'lib/modules/i-recovery.js',
})

/** @param {string} relative @returns {Promise<string>} */
async function readRepoFile(relative) {
  return readFile(path.join(ROOT, relative), 'utf8')
}

/**
 * A full capability snapshot in the shape `createCaps().snapshot()` returns.
 * @param {Record<string, { present: boolean, methods?: string[] }>} [overrides]
 * @returns {Record<string, { present: boolean, methods: string[] }>}
 */
function capabilitySnapshot(overrides = {}) {
  /** @type {Record<string, { present: boolean, methods: string[] }>} */
  const snapshot = {}
  for (const name of CAPABILITY_NAMES) snapshot[name] = { present: true, methods: [] }
  return { ...snapshot, ...overrides }
}

/**
 * A `readText` stub over an in-memory manifest map; unknown paths fail like fs.
 * @param {Record<string, string>} files
 * @param {string[]} [reads] Receives every probed path.
 */
function manifestReader(files, reads = []) {
  return (target) => {
    reads.push(target)
    const text = files[target]
    if (text === undefined) {
      const error = /** @type {NodeJS.ErrnoException} */ (new Error(`ENOENT: ${target}`))
      error.code = 'ENOENT'
      throw error
    }
    return text
  }
}

/** @param {string} name @param {string} version @returns {string} */
function manifest(name, version) {
  return JSON.stringify({ name, version })
}

/** @param {import('../lib/core/compat.js').Verdict} verdict @param {string} code */
function reasonCodes(verdict) {
  return verdict.reasons.map((reason) => reason.code)
}

/* ------------------------------------------------------------------------- */
/* Version parsing and comparison                                             */
/* ------------------------------------------------------------------------- */

test('compat: parseVersion reads rc, alpha, v-prefixed and build-suffixed strings', () => {
  const rc = parseVersion('0.2.2-rc.5')
  assert.ok(rc !== null)
  assert.equal(rc.major, 0)
  assert.equal(rc.minor, 2)
  assert.equal(rc.patch, 2)
  assert.deepEqual([...rc.prerelease], ['rc', 5])
  assert.equal(rc.version, '0.2.2-rc.5')
  assert.equal(rc.raw, '0.2.2-rc.5')

  const release = parseVersion('0.3.0')
  assert.ok(release !== null)
  assert.deepEqual([...release.prerelease], [])
  assert.equal(release.version, '0.3.0')

  const alpha = parseVersion('0.2.1-alpha.2')
  assert.ok(alpha !== null)
  assert.deepEqual([...alpha.prerelease], ['alpha', 2])

  const prefixed = parseVersion(' v1.2.3+build.7 ')
  assert.ok(prefixed !== null)
  assert.equal(prefixed.version, '1.2.3')
  assert.deepEqual([...prefixed.build], ['build', '7'])

  const hyphenated = parseVersion('2.0.0-rc-1')
  assert.ok(hyphenated !== null)
  assert.deepEqual([...hyphenated.prerelease], ['rc-1'])
})

test('compat: parseVersion refuses malformed versions instead of normalizing them', () => {
  for (const text of [
    undefined,
    null,
    42,
    {},
    [],
    '',
    '   ',
    'v',
    'abc',
    '0.2',
    '0.2.',
    '1.2.3.4',
    '0.2.2-',
    '0.2.2-rc..1',
    '0.2.2-rc.01',
    '0.2.2 rc.5',
    '00.2.2',
    '0.02.2',
    '0.2.02',
    '1.2.3-+build',
  ]) {
    assert.equal(parseVersion(text), null, `expected rejection for ${JSON.stringify(text)}`)
  }
})

test('compat: compareVersions applies semver precedence', () => {
  assert.equal(compareVersions('0.2.2', '0.2.2'), 0)
  assert.equal(compareVersions('0.2.2+a', '0.2.2+b'), 0, 'build metadata is ignored')
  assert.equal(compareVersions('0.2.1', '0.2.2'), -1)
  assert.equal(compareVersions('0.3.0', '0.2.9'), 1)
  assert.equal(compareVersions('1.0.0-rc.2', '1.0.0-rc.5'), -1)
  assert.equal(compareVersions('0.2.2-rc.5', '0.2.2'), -1, 'prerelease sorts before its release')
  assert.equal(compareVersions('0.2.2', '0.2.3-alpha.1'), -1)
  assert.equal(compareVersions('1.0.0-1', '1.0.0-alpha'), -1, 'numeric identifiers sort first')
  assert.equal(compareVersions('1.0.0-alpha', '1.0.0-alpha.1'), -1, 'shorter identifier set sorts first')
  assert.equal(compareVersions('1.0.0-alpha.1', '1.0.0-alpha.beta'), -1)
  assert.equal(compareVersions('1.0.0-rc', '1.0.0-rc.1'), -1)

  const chain = ['0.2.1-alpha.2', '0.2.1-rc.1', '0.2.2-rc.5', '0.2.2', '0.3.0']
  for (let index = 1; index < chain.length; index += 1) {
    assert.equal(compareVersions(chain[index - 1], chain[index]), -1, `${chain[index - 1]} < ${chain[index]}`)
    assert.equal(compareVersions(chain[index], chain[index - 1]), 1, 'antisymmetric')
  }
})

test('compat: compareVersions accepts parsed records and reports incomparable inputs as null', () => {
  const parsed = parseVersion('0.2.2-rc.5')
  assert.ok(parsed !== null)
  assert.equal(compareVersions(parsed, '0.2.2-rc.5'), 0)
  assert.equal(compareVersions('0.2.1', parsed), -1)
  assert.equal(compareVersions({ version: '0.3.0', source: 'profileContext' }, '0.2.2'), 1)
  // Incomparable is not "older": callers must degrade, never block on this.
  assert.equal(compareVersions('garbage', '0.2.2'), null)
  assert.equal(compareVersions(undefined, '0.2.2'), null)
  assert.equal(compareVersions('0.2.2', null), null)
  assert.equal(compareVersions({}, 1), null)
})

/* ------------------------------------------------------------------------- */
/* Windows, matrix, and drift guards                                          */
/* ------------------------------------------------------------------------- */

test('compat: support windows are ordered and internally consistent', () => {
  assert.equal(compareVersions(MIN_SUPPORTED, DECLARED_MIN), -1, 'the compat floor is looser than the declared floor')
  assert.equal(compareVersions(DECLARED_MIN, MAX_TESTED), -1)
  assert.equal(compareVersions(MAX_TESTED, DECLARED_MAX), -1)
  assert.equal(TESTED.length > 0, true)
  assert.equal(TESTED[TESTED.length - 1], MAX_TESTED)
  for (const version of TESTED) {
    const parsed = parseVersion(version)
    assert.ok(parsed !== null, `TESTED entry ${version} must parse`)
    assert.equal(compareVersions(parsed, MIN_SUPPORTED) >= 0, true)
    assert.equal(compareVersions(parsed, MAX_TESTED) <= 0, true)
  }
  for (let index = 1; index < TESTED.length; index += 1) {
    assert.equal(compareVersions(TESTED[index - 1], TESTED[index]), -1, 'TESTED is ascending')
  }
})

test('compat: package.json declares the same support window as the compat constants', async () => {
  const pkg = JSON.parse(await readRepoFile('package.json'))
  const range = pkg.dsh.compatibility.dsh
  assert.equal(typeof range, 'string')
  assert.equal(range.includes(`>=${DECLARED_MIN}`), true, `range ${range} must carry the declared floor`)
  assert.equal(range.includes(`<${DECLARED_MAX}`), true, `range ${range} must carry the declared ceiling`)
  assert.equal(pkg.engines.dsh, range)
})

test('compat: the nine modules each declare their requirements explicitly', () => {
  assert.deepEqual(Object.keys(MODULE_REQUIREMENTS), Object.keys(MODULE_FILES))
  assert.equal(Object.isFrozen(MODULE_REQUIREMENTS), true)
  for (const [id, spec] of Object.entries(MODULE_REQUIREMENTS)) {
    assert.equal(Object.isFrozen(spec), true, `${id} requirement record is frozen`)
    assert.equal(Object.isFrozen(spec.required), true)
    assert.equal(Object.isFrozen(spec.blocking), true)
    assert.equal(Object.isFrozen(spec.hostServices), true)
    assert.equal(typeof spec.note, 'string')
    assert.ok(spec.note.length > 0, `${id} explains why it degrades`)
    assert.ok(parseVersion(spec.minVersion) !== null, `${id} minVersion parses`)
    assert.equal(compareVersions(spec.minVersion, MIN_SUPPORTED) >= 0, true)
    assert.equal(new Set(spec.required).size, spec.required.length, `${id} has no duplicate requirements`)
    for (const name of spec.required) {
      assert.equal(CAPABILITY_NAMES.includes(name), true, `${id} requires a known capability (${name})`)
    }
    for (const name of spec.blocking) {
      assert.equal(spec.required.includes(name), true, `${id}: blocking ${name} must also be required`)
    }
    for (const name of spec.hostServices) {
      // Host services are not capabilities: `caps.js` does not probe them, so
      // they are passed separately and only downgrade a module.
      assert.equal(CAPABILITY_NAMES.includes(name), false, `${id}: ${name} is not a capability`)
      assert.equal(spec.blocking.includes(name), false, `${id}: ${name} may not block`)
    }
  }
})

test('compat: the matrix is a superset of every module file requires list', async () => {
  for (const [id, relative] of Object.entries(MODULE_FILES)) {
    const source = await readRepoFile(relative)
    const match = /requires: \[([^\]]*)\]/.exec(source)
    assert.ok(match !== null, `${relative} declares requires`)
    const declared = [...match[1].matchAll(/'([^']+)'/g)].map((entry) => entry[1])
    const matrix = MODULE_REQUIREMENTS[id].required
    for (const name of declared) {
      assert.equal(matrix.includes(name), true, `${id}: module requires ${name} but compat does not`)
    }
  }
})

test('compat: CAPABILITY_NAMES mirrors the caps.js REQUIRED table', async () => {
  assert.equal(CAPABILITY_NAMES.length, 21)
  assert.equal(new Set(CAPABILITY_NAMES).size, CAPABILITY_NAMES.length)
  const source = await readRepoFile('lib/core/caps.js')
  const tableStart = source.indexOf('const REQUIRED')
  const tableEnd = source.indexOf('})', tableStart)
  assert.ok(tableStart >= 0 && tableEnd > tableStart, 'caps.js REQUIRED table is discoverable')
  const table = source.slice(tableStart, tableEnd)
  const probed = [...table.matchAll(/^ {2}([a-zA-Z][a-zA-Z0-9]*): \[/gm)].map((match) => match[1])
  assert.deepEqual([...probed].sort(), [...CAPABILITY_NAMES].sort(), 'update CAPABILITY_NAMES when caps.js changes')
})

/* ------------------------------------------------------------------------- */
/* Capability normalization                                                   */
/* ------------------------------------------------------------------------- */

test('compat: normalizeCapabilities accepts every representation in use', () => {
  const fromSnapshot = normalizeCapabilities({
    fs: { present: true, methods: ['readText', 'writeText'], detail: '' },
    tools: { present: false, methods: [], detail: '宿主未提供该服务' },
  })
  assert.deepEqual(fromSnapshot.fs, { present: true, methods: ['readText', 'writeText'], detail: '' })
  assert.deepEqual(fromSnapshot.tools, { present: false, methods: [], detail: '宿主未提供该服务' })

  assert.deepEqual(normalizeCapabilities({ fs: true }).fs, { present: true, methods: [] })
  assert.deepEqual(normalizeCapabilities({ fs: false }).fs, { present: false, methods: [] })
  assert.deepEqual(normalizeCapabilities({ fs: ['readText'] }).fs, { present: true, methods: ['readText'] })
  assert.deepEqual(normalizeCapabilities(['fs', 'tools']).tools, { present: true, methods: [] })
  assert.deepEqual(normalizeCapabilities({ fs: { available: false, methods: ['x'] } }).fs, { present: false, methods: ['x'] })
  assert.deepEqual(normalizeCapabilities({ fs: {} }).fs, { present: true, methods: [] })
  assert.deepEqual(normalizeCapabilities({ fs: null }).fs, { present: false, methods: [] })
  assert.deepEqual(normalizeCapabilities(new Map([['fs', { present: true, methods: [] }]])).fs, {
    present: true,
    methods: [],
  })
  assert.deepEqual(normalizeCapabilities({ sandboxPolicy: false }).sandboxPolicy, { present: false, methods: [] })
  assert.deepEqual(normalizeCapabilities(undefined), {})

  const services = { fs: { readText() {} } }
  const fromCaps = normalizeCapabilities({
    get(name) {
      if (name === 'tools') throw new Error('service not available')
      return services[name]
    },
  })
  assert.equal(fromCaps.fs.present, true)
  assert.equal(fromCaps.tools.present, false, 'an unavailable service reads as absent')
  assert.equal(Object.keys(fromCaps).length, CAPABILITY_NAMES.length)
})

test('compat: hasHostService and probeHostServices never throw', () => {
  assert.equal(hasHostService({ get: (name) => (name === 'sandboxPolicy' ? {} : undefined) }, 'sandboxPolicy'), true)
  assert.equal(hasHostService({ get: () => undefined }, 'sandboxPolicy'), false)
  assert.equal(
    hasHostService(
      {
        get() {
          throw new Error('service not available')
        },
      },
      'sandboxPolicy',
    ),
    false,
  )
  assert.equal(hasHostService(undefined, 'sandboxPolicy'), false)
  const probed = probeHostServices({ get: (name) => (name === 'sandboxPolicy' ? { resolve() {} } : undefined) })
  assert.deepEqual(probed, { sandboxPolicy: true })
  assert.deepEqual(probeHostServices(undefined), { sandboxPolicy: false })
})

/* ------------------------------------------------------------------------- */
/* evaluate                                                                   */
/* ------------------------------------------------------------------------- */

test('compat: every capability present on a measured version is a full verdict', () => {
  const capabilities = capabilitySnapshot()
  const verdict = evaluate({ version: '0.2.2-rc.5', versionSource: 'profileContext', capabilities })
  assert.equal(verdict.level, 'full')
  assert.equal(verdict.version, '0.2.2-rc.5')
  assert.equal(verdict.versionKnown, true)
  assert.equal(verdict.tested, true)
  assert.equal(verdict.readOnly, false)
  assert.deepEqual(verdict.reasons, [])
  assert.equal(verdict.versionSource, 'profileContext')
  assert.equal(verdict.modules.length, 9)
  assert.equal(verdict.modules.every((module) => module.state === 'full'), true)
  assert.equal(verdict.capabilities.total, 21)
  assert.deepEqual(verdict.capabilities.present, [...CAPABILITY_NAMES])
  assert.deepEqual(verdict.capabilities.missing, [])
  assert.deepEqual(verdict.limits, {
    minSupported: MIN_SUPPORTED,
    maxTested: MAX_TESTED,
    declaredMin: DECLARED_MIN,
    declaredMax: DECLARED_MAX,
    tested: [...TESTED],
  })
  const withHostServices = evaluate({
    version: '0.2.2-rc.5',
    capabilities,
    hostServices: { sandboxPolicy: true },
  })
  assert.equal(withHostServices.level, 'full')
})

test('compat: a missing capability blocks only the modules whose core needs it', () => {
  const verdict = evaluate({
    version: '0.2.2-rc.5',
    capabilities: capabilitySnapshot({ sessionQuery: { present: false, methods: [] } }),
  })
  assert.equal(verdict.level, 'degraded')
  assert.equal(verdict.tested, true)
  assert.equal(verdict.readOnly, false)
  const states = Object.fromEntries(verdict.modules.map((module) => [module.id, module.state]))
  assert.equal(states.sessions, 'blocked')
  assert.equal(states.usage, 'blocked')
  assert.equal(states.recovery, 'blocked')
  assert.equal(states.agents, 'degraded', 'sessionQuery degrades agents but does not block it')
  assert.equal(states.tools, 'degraded')
  assert.equal(states.overview, 'full')
  const sessions = verdict.modules.find((module) => module.id === 'sessions')
  assert.deepEqual(sessions.missing, ['sessionQuery'])
  assert.deepEqual(sessions.missingBlocking, ['sessionQuery'])
  assert.equal(sessions.versionOk, true)
  assert.equal(reasonCodes(verdict).includes('modules-blocked'), true)
  const blockedReason = verdict.reasons.find((reason) => reason.code === 'modules-blocked')
  assert.match(blockedReason.text, /sessions/)
  assert.match(blockedReason.text, /sessionQuery/)
})

test('compat: a degradation-only capability degrades without blocking', () => {
  const verdict = evaluate({
    version: '0.2.2-rc.5',
    capabilities: capabilitySnapshot({ sessionPersistence: { present: false, methods: [] } }),
  })
  assert.equal(verdict.level, 'degraded')
  const usage = verdict.modules.find((module) => module.id === 'usage')
  assert.equal(usage.state, 'degraded')
  assert.deepEqual(usage.missing, ['sessionPersistence'])
  assert.deepEqual(usage.missingBlocking, [])
  assert.equal(reasonCodes(verdict).includes('modules-degraded'), true)
  assert.equal(reasonCodes(verdict).includes('modules-blocked'), false)
})

test('compat: an absent host service degrades the modules that write through it', () => {
  const verdict = evaluate({
    version: '0.2.2-rc.5',
    capabilities: capabilitySnapshot(),
    hostServices: { sandboxPolicy: false },
  })
  assert.equal(verdict.level, 'degraded')
  const states = Object.fromEntries(verdict.modules.map((module) => [module.id, module.state]))
  assert.equal(states.agents, 'degraded')
  assert.equal(states.templates, 'degraded')
  assert.equal(states.sessions, 'full')
  const agents = verdict.modules.find((module) => module.id === 'agents')
  assert.deepEqual(agents.missing, [])
  assert.deepEqual(agents.missingHostServices, ['sandboxPolicy'])
  // An unreported host service is unknown, not absent: no penalty.
  assert.equal(evaluate({ version: '0.2.2-rc.5', capabilities: capabilitySnapshot() }).level, 'full')
})

test('compat: a version below the minimum is unsupported and read-only', () => {
  const verdict = evaluate({ version: '0.1.9', capabilities: capabilitySnapshot() })
  assert.equal(verdict.level, 'unsupported')
  assert.equal(verdict.readOnly, true)
  assert.equal(verdict.tested, false)
  assert.equal(reasonCodes(verdict).includes('version-below-minimum'), true)
  assert.equal(verdict.modules.every((module) => module.state === 'blocked'), true)
  assert.equal(verdict.modules.every((module) => module.versionOk === false), true)
  assert.match(verdict.reasons.find((reason) => reason.code === 'version-below-minimum').text, /0\.1\.9/)
})

test('compat: an untested but declared-range version is degraded, not read-only', () => {
  // `0.2.3-alpha.1` is still unmeasured: only the exact alpha.3 build was
  // exercised end to end.
  for (const version of ['0.2.0', '0.2.1-rc.1', '0.2.2', '0.2.3-alpha.1']) {
    const verdict = evaluate({ version, capabilities: capabilitySnapshot() })
    assert.equal(verdict.level, 'degraded', `${version} degrades`)
    assert.equal(verdict.tested, false, `${version} is not measured`)
    assert.equal(verdict.readOnly, false, `${version} stays writable`)
    assert.equal(verdict.modules.every((module) => module.state === 'full'), true)
  }
  assert.equal(reasonCodes(evaluate({ version: '0.2.0', capabilities: capabilitySnapshot() })).includes('version-below-declared'), true)
  assert.equal(reasonCodes(evaluate({ version: '0.2.2', capabilities: capabilitySnapshot() })).includes('version-untested'), true)
  // Above the measured ceiling but still inside the declared range. The ceiling
  // moves as hosts get measured (`TESTED`), so this names the next alpha rather
  // than a fixed 0.2.x that may fall below it later.
  assert.equal(reasonCodes(evaluate({ version: '0.3.0-alpha.2', capabilities: capabilitySnapshot() })).includes('version-above-tested'), true)
  assert.equal(reasonCodes(evaluate({ version: '0.2.9', capabilities: capabilitySnapshot() })).includes('version-untested'), true)
  assert.equal(reasonCodes(evaluate({ version: '0.2.3-alpha.1', capabilities: capabilitySnapshot() })).includes('version-untested'), true)
  assert.equal(reasonCodes(evaluate({ version: '0.2.3-alpha.3', capabilities: capabilitySnapshot() })).includes('version-untested'), false)
  assert.equal(evaluate({ version: '0.2.3-alpha.3', capabilities: capabilitySnapshot() }).tested, true)
})

test('compat: a version past the declared range is degraded and read-only', () => {
  const verdict = evaluate({ version: '0.3.0', capabilities: capabilitySnapshot() })
  assert.equal(verdict.level, 'degraded', 'a future version is never declared unsupported')
  assert.equal(verdict.readOnly, true)
  assert.equal(verdict.tested, false)
  assert.equal(reasonCodes(verdict).includes('version-above-declared'), true)
  assert.equal(verdict.modules.every((module) => module.state === 'full'), true)
  assert.match(verdict.reasons.find((reason) => reason.code === 'version-above-declared').text, /0\.3\.0/)
})

test('compat: an unknown version degrades to read-only without blocking', () => {
  for (const version of [undefined, null, '', 'garbage', { version: null }]) {
    const verdict = evaluate({ version, capabilities: capabilitySnapshot() })
    assert.equal(verdict.level, 'degraded')
    assert.equal(verdict.versionKnown, false)
    assert.equal(verdict.tested, false)
    assert.equal(verdict.readOnly, true, 'writes are withheld when the version cannot be proven')
    assert.equal(reasonCodes(verdict)[0], 'version-unknown')
    assert.equal(verdict.modules.every((module) => module.state === 'full'), true)
    assert.equal(verdict.modules.every((module) => module.versionOk === null), true)
  }
  const echoed = evaluate({ version: '0.3', capabilities: capabilitySnapshot() })
  assert.equal(echoed.version, '0.3', 'the unparsable text is echoed for diagnostics')
  assert.match(echoed.reasons[0].text, /0\.3/)
})

test('compat: an empty capability answer is unsupported with readable reasons', () => {
  const verdict = evaluate({ version: '0.2.2-rc.5', capabilities: {} })
  assert.equal(verdict.level, 'unsupported')
  assert.equal(verdict.readOnly, true)
  assert.deepEqual(verdict.capabilities.present, [])
  assert.equal(verdict.capabilities.missing.length, 21)
  assert.equal(reasonCodes(verdict).includes('capabilities-empty'), true)
  assert.equal(verdict.reasons.every((reason) => typeof reason.text === 'string' && reason.text.length > 0), true)
  assert.equal(verdict.reasons.every((reason) => ['info', 'warn', 'error'].includes(reason.severity)), true)
  assert.equal(
    evaluate({ version: '0.2.2-rc.5', capabilities: normalizeCapabilities(undefined) }).level,
    'unsupported',
  )
})

test('compat: a per-module version floor blocks only that module', () => {
  const requirements = {
    only: {
      required: [],
      blocking: [],
      hostServices: [],
      minVersion: '0.2.2-rc.6',
      note: 'test floor',
    },
    plain: {
      required: [],
      blocking: [],
      hostServices: [],
      minVersion: MIN_SUPPORTED,
      note: 'no floor',
    },
  }
  const verdict = evaluate({
    version: '0.2.2-rc.5',
    capabilities: capabilitySnapshot(),
    requirements,
  })
  assert.equal(verdict.level, 'degraded')
  const only = verdict.modules.find((module) => module.id === 'only')
  assert.equal(only.state, 'blocked')
  assert.equal(only.versionOk, false)
  assert.deepEqual(only.missingBlocking, [])
  assert.match(verdict.reasons.find((reason) => reason.code === 'modules-blocked').text, /版本 < 0\.2\.2-rc\.6/)
  assert.equal(verdict.modules.find((module) => module.id === 'plain').state, 'full')
})

test('compat: accept a detectVersion result and keep the verdict serializable', () => {
  const detection = { version: '0.2.2-rc.5', source: VERSION_SOURCE.PROFILE_CONTEXT, path: '/x/package.json', attempts: [], warnings: [] }
  const verdict = evaluate({ version: detection, capabilities: capabilitySnapshot() })
  assert.equal(verdict.level, 'full')
  assert.equal(verdict.versionSource, VERSION_SOURCE.PROFILE_CONTEXT)
  assert.deepEqual(JSON.parse(JSON.stringify(verdict)), verdict, 'the verdict survives the JSON envelope')
})

test('compat: evaluate is deterministic and does not mutate its inputs', () => {
  const capabilities = capabilitySnapshot({ sessionQuery: { present: false, methods: [] } })
  const before = JSON.stringify(capabilities)
  const requirementsBefore = JSON.stringify(MODULE_REQUIREMENTS)
  const first = evaluate({ version: '0.2.2-rc.5', capabilities, hostServices: { sandboxPolicy: false } })
  const second = evaluate({ version: '0.2.2-rc.5', capabilities, hostServices: { sandboxPolicy: false } })
  assert.deepEqual(first, second)
  assert.equal(JSON.stringify(capabilities), before)
  assert.equal(JSON.stringify(MODULE_REQUIREMENTS), requirementsBefore)
  // The matrix is shared state: a caller must not be able to poison it.
  assert.equal(
    evaluate({ version: '0.2.2-rc.5', capabilities: capabilitySnapshot() }).level,
    'full',
  )
})

/* ------------------------------------------------------------------------- */
/* detectVersion                                                              */
/* ------------------------------------------------------------------------- */

test('compat: detectVersion prefers the profileContext manifest', async () => {
  const anchor = '/opt/dsh-test/node_modules/@deepseek-ai/dsh/package.json'
  const detection = await detectVersion({
    ctx: { get: () => ({ name: 'web', installAnchor: anchor }) },
    env: {},
    argv: ['/usr/bin/node'],
    readText: manifestReader({ [anchor]: manifest('@deepseek-ai/dsh', '0.2.2-rc.5') }),
  })
  assert.equal(detection.version, '0.2.2-rc.5')
  assert.equal(detection.source, VERSION_SOURCE.PROFILE_CONTEXT)
  assert.equal(detection.path, anchor)
  assert.deepEqual(detection.warnings, [])
  const first = detection.attempts[0]
  assert.equal(first.source, VERSION_SOURCE.PROFILE_CONTEXT)
  assert.equal(first.error, null)
})

test('compat: detectVersion falls back to the process entry manifest', async () => {
  const entry = '/srv/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js'
  const entryManifest = path.resolve(path.dirname(entry), '..', 'package.json')
  const detection = await detectVersion({
    ctx: { get: () => undefined },
    env: {},
    argv: ['/usr/bin/node', entry],
    readText: manifestReader({ [entryManifest]: manifest('@deepseek-ai/dsh', '0.2.3-alpha.1') }),
  })
  assert.equal(detection.version, '0.2.3-alpha.1')
  assert.equal(detection.source, VERSION_SOURCE.PROCESS_ENTRY)
  assert.equal(detection.path, entryManifest)
})

test('compat: detectVersion rejects an unrelated manifest reached by the entry heuristic', async () => {
  const entry = '/srv/app/lib/bin.js'
  const unrelated = path.resolve(path.dirname(entry), '..', 'package.json')
  const nested = path.resolve(path.dirname(entry), '..', 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
  const detection = await detectVersion({
    ctx: { get: () => undefined },
    env: {},
    argv: ['/usr/bin/node', entry],
    readText: manifestReader({
      [unrelated]: manifest('my-app', '9.9.9'),
      [nested]: manifest('@deepseek-ai/dsh', '0.2.2-rc.5'),
    }),
  })
  assert.equal(detection.version, '0.2.2-rc.5')
  assert.equal(detection.source, VERSION_SOURCE.PROCESS_ENTRY)
  const rejected = detection.attempts.find((attempt) => attempt.path === unrelated)
  assert.ok(rejected !== undefined)
  assert.match(rejected.error, /不是 DSH 包/)
})

test('compat: detectVersion reads DSH_INSTALL_DIR, preferring the bundled package manifest', async () => {
  const installDir = '/opt/dsh-install'
  const discovery = await detectVersion({
    env: { DSH_INSTALL_DIR: installDir },
    argv: ['/usr/bin/node'],
    readText: manifestReader({
      [path.join(installDir, 'package.json')]: JSON.stringify({ private: true, dependencies: {} }),
      [path.join(installDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')]: manifest('@deepseek-ai/dsh', '0.2.2-rc.5'),
    }),
  })
  assert.equal(discovery.version, '0.2.2-rc.5')
  assert.equal(discovery.source, VERSION_SOURCE.INSTALL_DIR)
  const attempts = discovery.attempts.filter((attempt) => attempt.source === VERSION_SOURCE.INSTALL_DIR)
  assert.equal(attempts.length, 2)
  assert.match(attempts[0].error, /version/)
  assert.equal(attempts[1].version, '0.2.2-rc.5')
})

test('compat: detectVersion records every probe in source order', async () => {
  const detection = await detectVersion({
    ctx: { get: () => undefined },
    env: {},
    argv: ['/usr/bin/node'],
    readText: manifestReader({}),
  })
  assert.equal(detection.version, null)
  assert.equal(detection.source, VERSION_SOURCE.UNKNOWN)
  assert.equal(detection.path, null)
  assert.equal(detection.warnings.length, 1)
  const priority = Object.values(VERSION_SOURCE)
  for (let index = 1; index < detection.attempts.length; index += 1) {
    assert.equal(
      priority.indexOf(detection.attempts[index - 1].source) <= priority.indexOf(detection.attempts[index].source),
      true,
      'attempts list probes in probe order',
    )
  }
  assert.equal(detection.attempts.every((attempt) => typeof attempt.error === 'string'), true)
})

test('compat: detectVersion never throws when the host has nothing readable', async () => {
  const alwaysMissing = () => {
    const error = /** @type {NodeJS.ErrnoException} */ (new Error('missing'))
    error.code = 'ENOENT'
    throw error
  }
  const detection = await detectVersion({
    ctx: {
      get() {
        throw new Error('service not available')
      },
    },
    env: {},
    argv: [],
    readText: alwaysMissing,
  })
  assert.equal(detection.version, null)
  assert.equal(detection.source, VERSION_SOURCE.UNKNOWN)
  assert.equal(detection.attempts.some((attempt) => attempt.source === VERSION_SOURCE.PROFILE_CONTEXT), true)
  assert.equal(
    detection.attempts.some((attempt) => /service not available/.test(attempt.error)),
    true,
  )
})

test('compat: detectVersion skips malformed manifests and unparsable versions', async () => {
  const installDir = '/opt/dsh-bad'
  const detection = await detectVersion({
    env: { DSH_INSTALL_DIR: installDir },
    argv: ['/usr/bin/node'],
    readText: manifestReader({
      [path.join(installDir, 'package.json')]: '{ not json',
      [path.join(installDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')]: manifest('@deepseek-ai/dsh', '0.2'),
    }),
  })
  assert.equal(detection.version, null)
  const errors = detection.attempts.filter((attempt) => attempt.source === VERSION_SOURCE.INSTALL_DIR).map((attempt) => attempt.error)
  assert.equal(errors.length, 2)
  assert.match(errors[0], /JSON/)
  assert.match(errors[1], /0\.2/)
})

test('compat: detectVersion reads a real manifests tree from disk', async (t) => {
  const home = await makeTempHome(t)
  const installDir = path.join(home, 'install')
  await mkdir(path.join(installDir, 'node_modules', '@deepseek-ai', 'dsh'), { recursive: true })
  await writeFile(path.join(installDir, 'package.json'), JSON.stringify({ private: true }), 'utf8')
  await writeFile(
    path.join(installDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
    manifest('@deepseek-ai/dsh', '0.2.2-rc.5'),
    'utf8',
  )
  const detection = await detectVersion({ env: { DSH_INSTALL_DIR: installDir }, argv: ['/usr/bin/node'] })
  assert.equal(detection.version, '0.2.2-rc.5')
  assert.equal(detection.source, VERSION_SOURCE.INSTALL_DIR)
  assert.equal(detection.path, path.join(installDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
})

/* ------------------------------------------------------------------------- */
/* createCompatibility                                                        */
/* ------------------------------------------------------------------------- */

/**
 * Build a compatibility monitor over a mutable capability snapshot.
 * @param {{ reads?: string[], capabilities?: () => unknown, sandboxPolicy?: unknown, readText?: (target: string) => string }} [options]
 */
function monitor(options = {}) {
  const reads = options.reads ?? []
  const anchor = '/opt/dsh-test/node_modules/@deepseek-ai/dsh/package.json'
  const snapshot = options.capabilities ?? (() => capabilitySnapshot())
  const ctx = {
    get(name) {
      if (name === 'profileContext') return { installAnchor: anchor }
      if (name === 'sandboxPolicy') {
        // The measured host mounts `@deepseek-ai/dsh-sandbox-policy`; a caller
        // that wants the absent branch passes `sandboxPolicy: undefined`.
        return 'sandboxPolicy' in options ? options.sandboxPolicy : { resolve() {} }
      }
      return undefined
    },
  }
  return createCompatibility({
    ctx,
    caps: { snapshot },
    readText: options.readText ?? manifestReader({ [anchor]: manifest('@deepseek-ai/dsh', '0.2.2-rc.5') }, reads),
    log: () => {},
  })
}

test('compat: createCompatibility detects once and re-evaluates on every read', async () => {
  const reads = []
  let current = capabilitySnapshot()
  const compat = monitor({ reads, capabilities: () => current })
  const detection = await compat.ensure()
  assert.equal(detection.version, '0.2.2-rc.5')
  await compat.ensure()
  assert.equal(reads.length, 1, 'the manifest is read once')
  assert.equal(compat.current().level, 'full')
  current = capabilitySnapshot({ sessionQuery: { present: false, methods: [] } })
  assert.equal(compat.current().level, 'degraded', 'a capability mounted or lost after boot is re-read')
  assert.equal(compat.current().modules.find((module) => module.id === 'sessions').state, 'blocked')
})

test('compat: createCompatibility is read-only until detection settles', () => {
  const compat = monitor()
  const verdict = compat.current()
  assert.equal(verdict.level, 'degraded')
  assert.equal(verdict.readOnly, true)
  assert.equal(verdict.versionKnown, false)
  assert.equal(reasonCodes(verdict).includes('version-unknown'), true)
})

test('compat: createCompatibility degrades when sandboxPolicy is absent from the host', async () => {
  const compat = monitor({ sandboxPolicy: undefined })
  await compat.ensure()
  const verdict = compat.current()
  assert.equal(verdict.level, 'degraded')
  assert.equal(verdict.modules.find((module) => module.id === 'agents').state, 'degraded')

  const writable = monitor({ sandboxPolicy: { resolve() {} } })
  await writable.ensure()
  assert.equal(writable.current().level, 'full')
})

test('compat: createCompatibility survives a failed detection', async () => {
  const compat = createCompatibility({
    ctx: {
      get() {
        throw new Error('service not available')
      },
    },
    caps: { snapshot: () => capabilitySnapshot() },
    readText: () => {
      throw new Error('boom')
    },
    log: () => {},
  })
  const detection = await compat.ensure()
  assert.equal(detection.version, null)
  assert.equal(detection.source, VERSION_SOURCE.UNKNOWN)
  const verdict = compat.current()
  assert.equal(verdict.readOnly, true)
  assert.equal(verdict.level, 'degraded')
})
