/**
 * Core assembly: configuration validation, plugin storage root, path fence,
 * and the capability table every module shares.
 * @module dsh-agent-control-center/core
 */
import os from 'node:os'
import path from 'node:path'
import { createCaps } from './caps.js'
import { createPathFence } from './paths.js'
import { createStore } from './store.js'
import * as errors from './errors.js'
import * as util from './util.js'

export const STORAGE_DIRNAME = 'dsh-agent-control-center'

/** @type {Readonly<Record<string, unknown>>} */
const DEFAULTS = Object.freeze({
  enabled: true,
  storageDir: '',
  exposeDelete: false,
  maxBackups: 20,
  usageRetentionDays: 180,
  usageReplaySessions: 200,
  usageReplayDays: 30,
  aiAnalysisEnabled: false,
})

/**
 * Validate the row config. Misconfiguration fails loud at load
 * (AGENTS.md: no silent defaults for deployment choices).
 * @param {unknown} raw
 * @returns {Record<string, unknown>}
 */
export function normalizeConfig(raw) {
  if (raw === undefined || raw === null) raw = {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('agent-control-center: config must be an object')
  }
  const input = /** @type {Record<string, unknown>} */ (raw)
  const config = { ...DEFAULTS }
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue
    if (!(key in DEFAULTS)) throw new Error(`agent-control-center: unknown config field "${key}"`)
    config[key] = value
  }
  const bool = (key) => {
    if (typeof config[key] !== 'boolean') throw new Error(`agent-control-center: config.${key} must be a boolean`)
  }
  const int = (key, min, max) => {
    const value = config[key]
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
      throw new Error(`agent-control-center: config.${key} must be an integer in [${min}, ${max}]`)
    }
  }
  bool('enabled')
  bool('exposeDelete')
  bool('aiAnalysisEnabled')
  if (typeof config.storageDir !== 'string') throw new Error('agent-control-center: config.storageDir must be a string')
  int('maxBackups', 1, 200)
  int('usageRetentionDays', 7, 730)
  int('usageReplaySessions', 1, 2000)
  int('usageReplayDays', 1, 365)
  if (!config.enabled) return config

  const dshHome = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh')
  if (config.storageDir.length > 0 && !path.isAbsolute(config.storageDir)) {
    throw new Error('agent-control-center: config.storageDir must be an absolute path')
  }
  config.storageRoot = config.storageDir.length > 0 ? config.storageDir : path.join(dshHome, STORAGE_DIRNAME)
  config.dshHome = dshHome
  return config
}

/**
 * @param {{
 *   ctx: { get(name: string): unknown },
 *   config: Record<string, any>,
 *   log: { info: (message: string) => void, warn: (message: string) => void, error: (message: string) => void },
 * }} options
 * @returns {Record<string, any>}
 */
export function createCore(options) {
  const { ctx, config, log } = options
  const storage = createStore({
    root: config.storageRoot,
    log: log.warn,
    maxBackups: config.maxBackups,
  })
  // Read roots include the harness install so diagnostics can read the running
  // version; write roots stay limited to the plugin home and the working tree.
  const readRoots = [config.dshHome, process.cwd()]
  if (typeof process.env.DSH_INSTALL_DIR === 'string' && process.env.DSH_INSTALL_DIR.length > 0) {
    readRoots.push(process.env.DSH_INSTALL_DIR)
  }
  const writeRoots = [config.dshHome, process.cwd()]
  const paths = createPathFence({ readRoots, writeRoots, log: log.warn })
  const caps = createCaps({ ctx, log: log.warn })
  return {
    ctx,
    config,
    log,
    storage,
    paths,
    caps,
    util,
    errors,
    startedAt: Date.now(),
    /** Plugin version, filled by the host entry so modules can report it. */
    version: '0.0.0',
  }
}
