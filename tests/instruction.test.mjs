/**
 * Module J (instruction preview) contract: the files view is an approximation
 * clearly labelled as such, the session view returns the durable
 * `agent-instructions` blocks the host actually wrote (byte-for-byte), and both
 * views degrade to `{available:false, reason}` instead of fabricating text.
 * Nothing here writes an instruction file.
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'
import { createCore, normalizeConfig } from '../lib/core/index.js'
import createInstructionModule from '../lib/modules/j-instruction.js'
import { fakeCtx, makeTempHome, testConfig } from './helpers.mjs'

const NOW = 1_800_000_000_000
const REMINDER = '<system-reminder>'

/** One discovery payload shaped like `agents.files`. */
function filesValue(overrides = {}) {
  return {
    available: true,
    cwd: '/work/proj',
    projectRoot: '/work/proj',
    cwdSource: 'session',
    budget: { maxBytes: 65536, source: 'config-editor' },
    chains: {
      userGlobal: { bytes: 1200, renderedBytes: 1400, maxBytes: 65536, files: 1, omitted: [], truncated: [], fits: true },
      project: { bytes: 900, renderedBytes: 1100, maxBytes: 65536, files: 1, omitted: [], truncated: [], fits: true },
    },
    items: [
      {
        path: '/home/u/.dsh/AGENTS.md',
        displayPath: '~/.dsh/AGENTS.md',
        source: 'user-global',
        bytes: 1200,
        hash: 'a'.repeat(64),
        inEffectiveChain: true,
        deduped: false,
        dedupedBy: null,
        budgetOmitted: false,
        budgetTruncated: false,
      },
      {
        path: '/work/proj/AGENTS.md',
        displayPath: 'AGENTS.md',
        source: 'project',
        bytes: 900,
        hash: 'b'.repeat(64),
        inEffectiveChain: true,
        deduped: false,
        dedupedBy: null,
        budgetOmitted: false,
        budgetTruncated: false,
      },
      {
        path: '/work/proj/CLAUDE.md',
        displayPath: 'CLAUDE.md',
        source: 'project',
        bytes: 900,
        hash: 'b'.repeat(64),
        inEffectiveChain: false,
        deduped: true,
        dedupedBy: '/work/proj/AGENTS.md',
        budgetOmitted: false,
        budgetTruncated: false,
      },
    ],
    warnings: [],
    ...overrides,
  }
}

/** One rendered payload shaped like `agents.render`. */
function renderValue(overrides = {}) {
  const text = `${REMINDER}\nThe following workspace instructions may be relevant.\n\nInstructions from: AGENTS.md\n\n- be nice\n</system-reminder>`
  return {
    available: true,
    mode: 'files',
    exact: true,
    cwd: '/work/proj',
    projectRoot: '/work/proj',
    text,
    bytes: Buffer.byteLength(text, 'utf8'),
    budget: { maxBytes: 65536, source: 'config-editor', userGlobal: {}, project: {} },
    sections: [{ displayPath: 'AGENTS.md', bytes: 10 }],
    omitted: [],
    truncated: [],
    note: '文件侧近似文本',
    warnings: [],
    ...overrides,
  }
}

/** @param {{ home: string, services?: Record<string, unknown>, siblings?: Record<string, Function> }} options */
function build(options) {
  const ctx = fakeCtx({ services: options.services ?? {} })
  const config = normalizeConfig(testConfig({ storageDir: path.join(options.home, 'acc') }))
  const core = createCore({ ctx, config, log: { info() {}, warn() {}, error() {} } })
  core.version = '0.0.0-test'
  core.registry = {
    list: () => [],
    dispatch: async (method) => {
      const handler = options.siblings?.[method]
      if (handler === undefined) {
        const error = new Error(`未知方法：${method}`)
        error.code = 'not_found'
        throw error
      }
      return handler()
    },
  }
  return { core, mod: createInstructionModule(core) }
}

/** A recorded session carrying the blocks the host wrote. */
function sessionEvents() {
  const baseline = `${REMINDER}\nInstructions from: AGENTS.md\n\nbaseline rules\n</system-reminder>`
  const change = `${REMINDER}\nInstructions from: AGENTS.md\n\nupdated rules\n</system-reminder>`
  return [
    { seq: 1, time: NOW, type: 'turn/start', data: {} },
    {
      seq: 2,
      time: NOW + 10,
      type: 'user/message',
      data: { content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } },
    },
    {
      seq: 3,
      time: NOW + 20,
      type: 'user/message',
      data: { content: [{ type: 'text', text: baseline }], source: { kind: 'agent-instructions', baseline: true } },
    },
    {
      seq: 4,
      time: NOW + 30,
      type: 'user/message',
      data: { content: [{ type: 'text', text: change }], source: { kind: 'agent-instructions' } },
    },
  ]
}

test('instruction: chain projects module A discovery with budget and dedupe state', async (t) => {
  const home = await makeTempHome(t)
  const { mod } = build({ home, siblings: { 'agents.files': () => filesValue() } })
  const chain = await mod.methods['instruction.chain']({ cwd: '/work/proj' })
  assert.equal(chain.available, true)
  assert.equal(chain.cwd, '/work/proj')
  assert.equal(chain.budget.maxBytes, 65536)
  assert.equal(chain.chains.userGlobal.fits, true)
  assert.equal(chain.files.length, 3)
  assert.deepEqual(
    chain.files.map((/** @type {any} */ file) => [file.displayPath, file.source, file.inEffectiveChain]),
    [
      ['~/.dsh/AGENTS.md', 'user-global', true],
      ['AGENTS.md', 'project', true],
      ['CLAUDE.md', 'project', false],
    ],
  )
  // The deduplicated candidate names the file that won.
  assert.equal(chain.files[2].dedupedBy, '/work/proj/AGENTS.md')
})

test('instruction: chain degrades when module A is unavailable', async (t) => {
  const home = await makeTempHome(t)
  const { mod } = build({ home, siblings: {} })
  const chain = await mod.methods['instruction.chain']({})
  assert.equal(chain.available, false)
  assert.match(chain.reason, /模块 A 不可用/)
  assert.equal(typeof chain.hint, 'string')
})

test('instruction: preview passes the host-format text through and marks the approximation', async (t) => {
  const home = await makeTempHome(t)
  const { mod } = build({ home, siblings: { 'agents.render': () => renderValue() } })
  const preview = await mod.methods['instruction.preview']({})
  assert.equal(preview.available, true)
  assert.equal(preview.mode, 'files')
  assert.equal(preview.exact, true)
  assert.match(preview.text, /^<system-reminder>/)
  assert.match(preview.text, /Instructions from: AGENTS.md/)
  assert.equal(preview.bytes, Buffer.byteLength(preview.text, 'utf8'))
})

test('instruction: an over-budget preview is not presented as exact', async (t) => {
  const home = await makeTempHome(t)
  const { mod } = build({
    home,
    siblings: {
      'agents.render': () => renderValue({
        exact: false,
        omitted: ['~/.dsh/AGENTS.md'],
        truncated: [{ displayPath: 'AGENTS.md', originalBytes: 900, includedBytes: 300 }],
        text: `${REMINDER}\nWorkspace instruction budget 65536 bytes: omitted ~/.dsh/AGENTS.md\n</system-reminder>`,
      }),
    },
  })
  const preview = await mod.methods['instruction.preview']({})
  assert.equal(preview.available, true)
  assert.equal(preview.exact, false)
  assert.deepEqual(preview.omitted, ['~/.dsh/AGENTS.md'])
  assert.equal(preview.truncated.length, 1)
})

test('instruction: session returns only agent-instructions blocks, verbatim', async (t) => {
  const home = await makeTempHome(t)
  const { mod } = build({ home, services: { sessionQuery: { readSession: async () => ({ events: sessionEvents() }) } } })
  const view = await mod.methods['instruction.session']({ sessionId: 's1' })
  assert.equal(view.available, true)
  assert.equal(view.mode, 'session')
  assert.equal(view.exact, true)
  assert.equal(view.items.length, 2, 'the human message is not an instruction block')
  assert.equal(view.items[0].baseline, true)
  assert.equal(view.items[1].baseline, false, 'a later change batch is not a baseline')
  assert.match(view.items[0].text, /baseline rules/)
  // Verbatim: the returned text is the recorded text, byte for byte.
  const recorded = /** @type {any} */ (sessionEvents()[2]).data.content[0].text
  assert.equal(view.items[0].text, recorded)
  assert.equal(view.items[0].bytes, Buffer.byteLength(recorded, 'utf8'))
  assert.equal(view.items[0].seq, 3)
})

test('instruction: includeChanges=false keeps only the last baseline', async (t) => {
  const home = await makeTempHome(t)
  const { mod } = build({ home, services: { sessionQuery: { readSession: async () => ({ events: sessionEvents() }) } } })
  const view = await mod.methods['instruction.session']({ sessionId: 's1', includeChanges: false })
  assert.equal(view.items.length, 1)
  assert.equal(view.items[0].baseline, true)
})

test('instruction: session degrades without sessionQuery.readSession', async (t) => {
  const home = await makeTempHome(t)
  const { mod } = build({ home, services: {} })
  const view = await mod.methods['instruction.session']({ sessionId: 's1' })
  assert.equal(view.available, false)
  assert.equal(view.mode, 'session')
  assert.match(view.reason, /sessionQuery\.readSession/)
})

test('instruction: an unreadable session is reported as not found', async (t) => {
  const home = await makeTempHome(t)
  const { mod } = build({
    home,
    services: { sessionQuery: { readSession: async () => { throw new Error('ENOENT: log missing') } } },
  })
  await assert.rejects(
    () => mod.methods['instruction.session']({ sessionId: 'missing' }),
    (error) => {
      assert.equal(error.code, 'not_found')
      assert.match(String(error.hint), /ENOENT: log missing/)
      return true
    },
  )
})

test('instruction: compare reports byte deltas and textual equality', async (t) => {
  const home = await makeTempHome(t)
  const baselineText = `${REMINDER}\nInstructions from: AGENTS.md\n\nbaseline rules\n</system-reminder>`
  const { mod } = build({
    home,
    services: { sessionQuery: { readSession: async () => ({ events: sessionEvents() }) } },
    siblings: {
      'agents.render': () => renderValue({ text: baselineText, bytes: Buffer.byteLength(baselineText, 'utf8') }),
    },
  })
  const same = await mod.methods['instruction.compare']({ sessionId: 's1' })
  assert.equal(same.available, true)
  assert.equal(same.mode, 'compare')
  // The last baseline block equals the files-side text, so the delta is zero.
  assert.equal(same.deltaBytes, same.sessionBytes - same.filesBytes)
  assert.equal(same.sameText, true)

  const { mod: other } = build({
    home,
    services: { sessionQuery: { readSession: async () => ({ events: sessionEvents() }) } },
    siblings: { 'agents.render': () => renderValue({ text: `${REMINDER}\nother\n</system-reminder>` }) },
  })
  const differs = await other.methods['instruction.compare']({ sessionId: 's1' })
  assert.equal(differs.sameText, false)
  // A mismatch must explain itself instead of leaving the user guessing.
  assert.ok(Array.isArray(differs.explanations) && differs.explanations.length > 0)
  assert.equal(typeof differs.sessionSeq, 'number')
})

test('instruction: compare degrades when either side is missing', async (t) => {
  const home = await makeTempHome(t)
  const { mod } = build({ home, services: {}, siblings: { 'agents.render': () => renderValue() } })
  const result = await mod.methods['instruction.compare']({ sessionId: 's1' })
  assert.equal(result.available, false)
  assert.equal(typeof result.reason, 'string')
  assert.equal(typeof result.hint, 'string')
})

test('instruction: summary reports both views and the module-A dependency', async (t) => {
  const home = await makeTempHome(t)
  const { mod } = build({
    home,
    // The real `agents.summary` reports the budget under `bytes.maxBytes`.
    siblings: { 'agents.summary': () => ({ available: true, bytes: { maxBytes: 65536, maxBytesSource: 'config-editor' } }) },
  })
  const summary = await mod.methods['instruction.summary']()
  assert.equal(summary.available, true)
  assert.equal(summary.exactView, 'session')
  assert.equal(summary.approximationView, 'files')
  assert.equal(summary.moduleA, true)
  assert.equal(summary.budgetMissing, false)
  assert.match(summary.note, /只读/)
})

test('instruction: probe reflects the fs capability and every method is namespaced', async () => {
  const home = await makeTempHome()
  void home
  const withoutFs = createInstructionModule({
    util: {},
    errors: {},
    log: {},
    storage: { root: '/tmp/unused' },
    config: {},
    ctx: { get: () => undefined },
    registry: { dispatch: async () => ({}) },
  })
  assert.equal(withoutFs.id, 'instruction')
  assert.equal(withoutFs.order, 40)
  assert.deepEqual(withoutFs.requires, ['fs'])
  assert.equal(withoutFs.probe().state, 'BLOCKED')
  for (const name of Object.keys(withoutFs.methods)) assert.match(name, /^instruction\./)
})

test('instruction: a files-side preview records one throttled size sample', async (t) => {
  const home = await makeTempHome(t)
  const { mod, core } = build({ home, siblings: { 'agents.render': () => renderValue() } })
  await mod.methods['instruction.preview']({})
  const first = await core.storage.readState()
  assert.equal(first.trend.samples.length, 1)
  const sample = first.trend.samples[0]
  assert.equal(sample.totalBytes, renderValue().bytes)
  assert.equal(sample.maxBytes, 65536)
  assert.equal(sample.exact, true)

  // A second preview inside the throttle window must not add a sample.
  await mod.methods['instruction.preview']({})
  const second = await core.storage.readState()
  assert.equal(second.trend.samples.length, 1, 'sampling is throttled per working directory')
  const trend = await mod.methods['instruction.trend']({ days: 30 })
  assert.equal(trend.available, true)
  assert.equal(trend.mode, 'trend')
  assert.equal(trend.totalSamples, 1)
  assert.equal(trend.series.length, 30)
  assert.equal(trend.lastDay, trend.series[29].day)
  assert.equal(trend.series[29].lastBytes, renderValue().bytes)
})

test('instruction: an unavailable preview records nothing and the trend stays readable', async (t) => {
  const home = await makeTempHome(t)
  const { mod, core } = build({ home, siblings: {} })
  await mod.methods['instruction.preview']({})
  const state = await core.storage.readState()
  assert.equal(state.trend, undefined, 'no sample for a failed view')
  const trend = await mod.methods['instruction.trend']({})
  assert.equal(trend.available, true)
  assert.equal(trend.totalSamples, 0)
  assert.equal(trend.recordedDays, 0)
  assert.equal(trend.deltaBytes, 0)
})

test('instruction.preview: concurrent requests share one agents.render call (no self-inflicted 4s timeouts)', async (t) => {
  const home = await makeTempHome(t)
  let renderCalls = 0
  const { mod } = build({
    home,
    siblings: {
      'agents.render': async () => {
        renderCalls += 1
        await new Promise((resolve) => setTimeout(resolve, 450))
        return renderValue()
      },
    },
  })
  await mod.init()
  const results = await Promise.all(Array.from({ length: 6 }, () => mod.methods['instruction.preview']({})))
  assert.equal(renderCalls, 1, 'six concurrent previews must share a single in-flight agents.render')
  for (const item of results) assert.equal(item.available, true, `preview must succeed: ${JSON.stringify(item.reason ?? null)}`)
})
