#!/usr/bin/env node
/**
 * Compat matrix: boot the plugin against every installed DSH host and record
 * what actually answers.
 *
 * The compatibility layer can only compare a version string against the window it
 * was told about. That window is a claim until something exercises it, and a
 * claim that quietly expires is how a release ships "supported" and breaks. This
 * script turns the claim into evidence: for each host it creates an isolated
 * profile, installs this package, starts a real web host, authenticates with the
 * host's own pairing token, and asks the plugin for its verdict and its core
 * reads.
 *
 * Usage:
 *   node scripts/compat-matrix.mjs [--tarball <path>] [--hosts <dir,...>] [--json <path>] [--allow-degraded]
 *
 * With no `--hosts`, it scans `/opt/dsh-*` for directories that contain
 * `node_modules/@deepseek-ai/dsh/package.json`. Exits non-zero when any host
 * fails to answer or reports a verdict worse than degraded, so CI can gate on it.
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'

/** Methods every host must answer for the plugin to be useful at all. */
const PROBES = ['health.compat', 'tools.list', 'sessions.list', 'usage.overview', 'recovery.resumePlan']

/** Wall-clock budget for one host: install, boot, authenticate and probe. */
const HOST_TIMEOUT_MS = 240_000

/** @param {string} message */
function log(message) {
  process.stdout.write(`${message}\n`)
}

/**
 * `--key value` pairs, plus bare `--flag` switches.
 * @returns {{ tarball?: string, hosts?: string, json?: string, 'allow-degraded'?: boolean }}
 */
function parseArgs(argv) {
  /** @type {Record<string, any>} */
  const out = {}
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (!arg.startsWith('--')) continue
    const key = arg.slice(2)
    if (key === 'allow-degraded') { out[key] = true; continue }
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('--')) throw new Error(`missing value for ${arg}`)
    out[key] = value
    index += 1
  }
  return out
}

/**
 * Hosts installed under `/opt`, newest first by directory name.
 * @returns {Promise<Array<{ dir: string, version: string, bin: string }>>}
 */
async function discoverHosts() {
  const roots = (await readdir('/opt', { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('dsh-'))
    .map((entry) => path.join('/opt', entry.name))
  const hosts = []
  for (const dir of roots) {
    const manifest = path.join(dir, 'node_modules/@deepseek-ai/dsh/package.json')
    const bin = path.join(dir, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
    if (!existsSync(manifest) || !existsSync(bin)) continue
    const version = JSON.parse(await readFile(manifest, 'utf8')).version
    hosts.push({ dir, version, bin })
  }
  return hosts.sort((a, b) => a.version.localeCompare(b.version))
}


/**
 * Resolve explicit `--hosts` directories into the same shape as discovery.
 * @param {string[]} dirs
 * @returns {Promise<Array<{ dir: string, version: string, bin: string }>>}
 */
async function hostsFromDirs(dirs) {
  return await Promise.all(dirs.map(async (dir) => ({
    dir,
    version: JSON.parse(await readFile(`${dir}/node_modules/@deepseek-ai/dsh/package.json`, 'utf8')).version,
    bin: `${dir}/node_modules/@deepseek-ai/dsh/lib/bin.js`,
  })))
}

/**
 * Free TCP port by binding and releasing one. A fixed port would collide with
 * whatever else this machine runs.
 * @returns {Promise<number>}
 */
async function freePort() {
  const { createServer } = await import('node:net')
  return await new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => (port > 0 ? resolve(port) : reject(new Error('no free port'))))
    })
  })
}

/**
 * Run one command to completion, collecting stdout/stderr.
 * @param {string} command @param {string[]} argv @param {{ cwd?: string, env?: Record<string, string>, timeoutMs?: number }} options
 */
async function run(command, argv, options = {}) {
  return await new Promise((resolve) => {
    const child = spawn(command, argv, {
      cwd: options.cwd ?? process.cwd(),
      env: { ...process.env, ...options.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += String(chunk) })
    child.stderr.on('data', (chunk) => { stderr += String(chunk) })
    const timer = setTimeout(() => { child.kill('SIGKILL') }, options.timeoutMs ?? HOST_TIMEOUT_MS)
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
  })
}

/**
 * Boot the web host and wait for the pairing token it prints on startup.
 * @param {{ bin: string, home: string, port: number, logPath: string }} input
 * @returns {Promise<{ token: string, child: import('node:child_process').ChildProcess }>}
 */
async function bootHost(input) {
  const { createWriteStream } = await import('node:fs')
  // One stream for both pipes: two Writable streams over one FileHandle are not
  // supported and silently produced an empty log, which read as "no token".
  const out = createWriteStream(input.logPath, { flags: 'w' })
  const child = spawn(process.execPath, [input.bin, 'web', '--no-open', '--host', '127.0.0.1', '--port', String(input.port)], {
    env: { ...process.env, DSH_HOME: input.home, DSH_PROFILE: 'web' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.pipe(out)
  child.stderr.pipe(out)
  const deadline = Date.now() + 90_000
  let token = null
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 500))
    const text = await readFile(input.logPath, 'utf8').catch(() => '')
    const match = /token=([A-Za-z0-9_-]+)/u.exec(text)
    if (match !== null) { token = match[1]; break }
    if (child.exitCode !== null) break
  }
  if (token === null) {
    child.kill('SIGKILL')
    throw new Error('the host never printed a pairing token')
  }
  return { token, child }
}

/**
 * Pair with the host: the token URL answers 303 and mints the `dsh-auth` cookie.
 * @param {number} port @param {string} token
 * @returns {Promise<string>}
 */
async function pair(port, token) {
  const url = `http://127.0.0.1:${port}/?token=${token}`
  const response = await fetch(url, { redirect: 'manual' })
  const cookies = readSetCookies(response.headers)
  const auth = cookies.find((cookie) => cookie.startsWith('dsh-auth-'))
  if (auth === undefined) throw new Error('pairing did not mint a dsh-auth cookie')
  return auth.split(';')[0]
}

/**
 * Read every Set-Cookie value, including the ones some runtimes merge into a
 * single comma-joined header.
 * @param {Headers} headers
 * @returns {string[]}
 */
function readSetCookies(headers) {
  const all = headers.getSetCookie?.() ?? []
  if (all.length > 0) return all
  const joined = headers.get('set-cookie')
  if (joined === null) return []
  // A cookie's Expires attribute may contain a comma, so split on the attribute
  // boundary rather than on every comma.
  return joined.split(/,(?=[^;]+=[^;]+)/u).map((entry) => entry.trim())
}

/**
 * Ask the plugin one method over authenticated HTTP.
 * @param {number} port @param {string} cookie @param {string} method
 * @returns {Promise<{ status: number, ok: boolean, value: any, error: any }>}
 */
async function callPlugin(port, cookie, method) {
  const response = await fetch(`http://127.0.0.1:${port}/__agent-control-center/api`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ method, params: {} }),
  })
  /** @type {any} */
  let body = null
  try { body = await response.json() } catch { body = null }
  return { status: response.status, ok: body?.ok === true, value: body?.value ?? null, error: body?.error ?? null }
}

/**
 * Measure one host.
 * @param {{ dir: string, version: string, bin: string }} host
 * @param {{ tarball: string, work: string }} context
 */
async function measureHost(host, context) {
  const slug = `compat-${host.version}-${createHash('sha256').update(host.dir).digest('hex').slice(0, 6)}`
  const home = path.join(context.work, slug)
  const logPath = path.join(context.work, `${slug}.log`)
  await mkdir(home, { recursive: true })
  const port = await freePort()
  const result = { host: host.dir, version: host.version, port, verdict: null, probes: {}, note: null }
  try {
    const install = await run(process.execPath, [host.bin, 'plugin', '--profile', 'web', 'add', context.tarball], {
      env: { DSH_HOME: home, DSH_PROFILE: 'web' },
      timeoutMs: 120_000,
    })
    if (install.code !== 0) {
      result.note = `install failed: ${(install.stderr || install.stdout).trim().split('\n').slice(-1)[0]}`
      return result
    }
    const booted = await bootHost({ bin: host.bin, home, port, logPath })
    try {
      const cookie = await pair(port, booted.token)
      for (const method of PROBES) {
        const answer = await callPlugin(port, cookie, method)
        result.probes[method] = answer.ok ? { ok: true } : { ok: false, status: answer.status, code: answer.error?.code ?? null }
        if (method === 'health.compat' && answer.ok) result.verdict = answer.value
      }
    } finally {
      booted.child.kill('SIGTERM')
      await new Promise((resolve) => setTimeout(resolve, 1_500))
      if (booted.child.exitCode === null) booted.child.kill('SIGKILL')
    }
  } catch (error) {
    result.note = String(/** @type {Error} */ (error)?.message ?? error)
  }
  return result
}

/** @param {Array<{ version: string, verdict: any, probes: Record<string, any>, note: string | null }>} results */
function report(results) {
  const rows = []
  for (const row of results) {
    const level = row.verdict?.level ?? 'unavailable'
    const failed = Object.entries(row.probes).filter(([, answer]) => answer.ok !== true).map(([method]) => method)
    rows.push({
      host: row.version,
      level,
      readOnly: row.verdict?.readOnly === true,
      probes: `${Object.values(row.probes).filter((answer) => answer.ok === true).length}/${PROBES.length}`,
      detail: row.note ?? (failed.length > 0 ? `failed: ${failed.join(', ')}` : (row.verdict?.reasons ?? []).map((reason) => reason.code).join(', ')),
    })
  }
  const width = Math.max(6, ...rows.map((row) => row.host.length))
  log(`${'host'.padEnd(width)}  level      readOnly  probes  detail`)
  for (const row of rows) {
    log(`${row.host.padEnd(width)}  ${row.level.padEnd(10)} ${String(row.readOnly).padEnd(9)} ${row.probes.padEnd(7)} ${row.detail ?? ''}`)
  }
}

/**
 * Whether every row answered everything it should.
 *
 * By default only `full` passes: the point of measuring is to keep the declared
 * window honest, so a host in the range that reports `degraded` is a version to
 * add to `TESTED` (after this run proves it) or to fix. `--allow-degraded` exists
 * for an exploratory run against a host outside the declared window.
 * @param {any[]} results @param {boolean} allowDegraded
 * @returns {boolean}
 */
function healthy(results, allowDegraded) {
  return results.every((row) => {
    if (row.note !== null) return false
    if (!Object.values(row.probes).every((answer) => answer.ok === true)) return false
    const level = row.verdict?.level
    return allowDegraded ? level !== 'unavailable' && level !== 'blocked' : level === 'full'
  })
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const work = await mkdtemp(path.join(tmpdir(), 'acc-compat-'))
  let tarball = args.tarball ?? null
  let packed = false
  try {
    if (tarball === null) {
      const pack = await run('npm', ['pack', '--silent', '--pack-destination', work], { timeoutMs: 120_000 })
      const name = pack.stdout.trim().split('\n').filter(Boolean).pop()
      if (pack.code !== 0 || name === undefined) throw new Error(`npm pack failed: ${pack.stderr}`)
      tarball = path.join(work, name)
      packed = true
    }
    const hosts = args.hosts === undefined
      ? await discoverHosts()
      : await hostsFromDirs(args.hosts.split(','))
    if (hosts.length === 0) throw new Error('no installed DSH hosts found under /opt/dsh-*')
    log(`package: ${path.basename(tarball)}`)
    log(`hosts:   ${hosts.map((host) => host.version).join(', ')}`)
    const results = []
    for (const host of hosts) {
      log(`measuring ${host.version} (${host.dir})`)
      results.push(await measureHost(host, { tarball, work }))
    }
    report(results)
    if (args.json !== undefined) {
      await writeFile(args.json, `${JSON.stringify(results.map((row) => ({
        host: row.host, version: row.version, level: row.verdict?.level ?? 'unavailable',
        readOnly: row.verdict?.readOnly === true, reasons: row.verdict?.reasons ?? [], probes: row.probes, note: row.note,
      })), null, 2)}\n`)
      log(`json:    ${args.json}`)
    }
    process.exitCode = healthy(results, args['allow-degraded'] === true) ? 0 : 1
  } finally {
    await rm(work, { recursive: true, force: true })
    if (packed) await rm(tarball, { force: true })
  }
}

main().catch((error) => {
  process.stderr.write(`${String(/** @type {Error} */ (error)?.stack ?? error)}\n`)
  process.exitCode = 1
})
