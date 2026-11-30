/**
 * Shared test helpers: a throwaway storage home and a fake Cordis context.
 * Tests never touch the real `$DSH_HOME`.
 * @module dsh-agent-control-center/tests/helpers
 */
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

/**
 * @param {{ after?: (fn: () => Promise<void>) => void }} [test]
 * @returns {Promise<string>} an absolute temporary directory
 */
export async function makeTempHome(test) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'acc-test-'))
  if (test !== undefined && typeof test.after === 'function') {
    test.after(async () => {
      // A background replay can still be finishing a write when the test ends;
      // retry the removal instead of failing the suite on a racing rmdir.
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    })
  }
  return dir
}

/**
 * A Cordis-shaped context exposing only the services a test provides.
 * @param {{ services?: Record<string, unknown> }} [options]
 */
export function fakeCtx(options = {}) {
  const services = options.services ?? {}
  const logLines = []
  return {
    logLines,
    get(name) {
      if (Object.prototype.hasOwnProperty.call(services, name)) return services[name]
      throw new Error(`service not available: ${name}`)
    },
    logger: {
      info: (message) => logLines.push(`info ${message}`),
      warn: (message) => logLines.push(`warn ${message}`),
      error: (message) => logLines.push(`error ${message}`),
    },
    effect(factory) {
      return factory()
    },
    inject(_deps, callback) {
      return callback(this)
    },
  }
}

/**
 * Build a host-config object with the fields {@link normalizeConfig} expects.
 * @param {Record<string, unknown>} [overrides]
 * @returns {Record<string, unknown>}
 */
export function testConfig(overrides = {}) {
  return {
    enabled: true,
    storageDir: '',
    exposeDelete: false,
    maxBackups: 3,
    usageRetentionDays: 30,
    usageReplaySessions: 10,
    usageReplayDays: 7,
    aiAnalysisEnabled: false,
    ...overrides,
  }
}
