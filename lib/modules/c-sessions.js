/**
 * C · Sessions — browse, search, archive and inspect host sessions.
 *
 * Data sources (all public host contracts):
 * - `ctx.sessionQuery` (`listSessions` / `readSession` / `listEvents` /
 *   `traceSession` / `readTitleSnapshots`) for the logical corpus, titles,
 *   event statistics and lineage;
 * - `ctx.workspaceRegistry` (`list`, `archivedSessionIds`, `pinnedSessionIds`,
 *   `archiveSession`, `unarchiveSession`) as the only authority on archive
 *   state and workspace membership;
 * - `ctx.agents` (`list` / `get`) for `status === 'running'`;
 * - `ctx.sessionPersistence` (`list` / `stat`) for artifact size and event
 *   count;
 * - `ctx.sessionProjectionCache` (`cachedSnapshot`) as a zero-I/O listing
 *   cache for titles and the host's own last-prompt recency.
 *
 * Read paths are served from a bounded snapshot: the host listing (and the
 * title index derived from it) for at most `CORPUS_TTL_MS`, its persistence
 * facts for `PERSISTENCE_TTL_MS`. A write through this module invalidates both,
 * and every response reports `cached` / `cacheAgeMs`. Archive state, pins,
 * workspace membership and live Agent status are always read fresh. A title the
 * projection cache cannot answer for is folded off the request path in bounded
 * passes; until then it stays `null`, never a placeholder.
 *
 * There is no `sessions.delete`: this DSH build exposes no public session
 * deletion capability (neither a session-query write method, nor a
 * persistence delete, nor a remote `delete` action), so C1-8 requires the
 * feature to stay hidden and the summary reports why.
 *
 * @module dsh-agent-control-center/modules/sessions
 */

import { createCache, resolveCacheTtlMs, scheduleWarmup, withCacheMeta } from '../core/cache.js'

/** Page size the client asks for by default. */
const PAGE_DEFAULT_LIMIT = 50
/** Hard per-response item cap, whatever the caller asks for. */
const PAGE_MAX_LIMIT = 500
/** Archive/unarchive items per batch; batches run in sequence. */
const ARCHIVE_BATCH_SIZE = 20
/** Response bounds required by the spec (F-A7). */
const FILE_LIST_MAX = 200
const FETCH_LIST_MAX = 50
const TOOL_USAGE_MAX = 100
const LINEAGE_MAX = 100
/** Longest `query` this module accepts. */
const SEARCH_QUERY_MAX = 200
/** Full-text search result cap when the host index is enabled. */
const SEARCH_FULLTEXT_LIMIT = 200
/** Event-log scan budget for one detail response. */
const EVENTS_SCAN_MAX = 200_000
/** Full-log detail reads are skipped above this artifact size. */
const DETAIL_MAX_LOG_BYTES = 24 * 1024 * 1024
/** Bounded title folding: only sessions this small are ever re-read for a title. */
const TITLE_FOLD_MAX_BYTES = 4 * 1024 * 1024
/** Sessions one title search may fold before matching; a cold search stays bounded. */
const SEARCH_TITLE_FOLD_MAX = 20
/** How long one folded title (or a proven missing title) is trusted. */
const TITLE_FALLBACK_TTL_MS = 5 * 60_000
/** Bound on the in-memory folded-title cache. */
const TITLE_FALLBACK_MAX_ENTRIES = 5000
/** How long one negative/positive full-text probe is trusted. */
const SEARCH_PROBE_TTL_MS = 5 * 60_000
/** How long a non-definitive probe failure is trusted before retrying. */
const SEARCH_PROBE_ERROR_TTL_MS = 15_000
/**
 * How long the host listing (and the title index derived from it) is served
 * before it is re-read. A listing is a read-only view: at most this stale, and
 * the response carries `cached` / `cacheAgeMs` so a caller can tell. `0` (via
 * `config.cacheTtlMs`) disables both caches.
 */
const CORPUS_TTL_MS = 2_000
/**
 * How long one persistence listing is served. Sizes and event counts change as
 * sessions are written, but the read is a second full store scan and a size
 * column is informational; the response reports this age in `sizeSource`.
 */
const PERSISTENCE_TTL_MS = 30_000
/** One corpus snapshot is live at a time; a forced read replaces it. */
const CORPUS_CACHE_MAX_ENTRIES = 2
/**
 * Title folding that runs after the response is served: one bounded pass, at
 * most once per cooldown, so a listing never pays for another session's log.
 */
const TITLE_FOLD_BACKGROUND_MAX = 20
const TITLE_FOLD_COOLDOWN_MS = 60_000
/**
 * Title folding is only worth a store scan when the projection cache is clearly
 * not answering for the corpus. Above this share of known titles the pending
 * sessions are the ones with no title anywhere, so a fold would read logs only
 * to prove that (measured on a 398-session corpus: 76 folded, 0 titles gained).
 */
const TITLE_FOLD_COVERAGE_MIN = 0.7
/** Workspace filter value meaning "sessions in no workspace". */
const UNGROUPED = '__ungrouped__'

/** One collator instance: the id/title tie-break runs once per sort comparison. */
const ID_COLLATOR = new Intl.Collator(undefined, { usage: 'sort' })

/** Tools whose `tool/call` arguments name a file they write. */
const FILE_TOOLS = new Set(['write', 'edit', 'apply_patch', 'str_replace_editor'])
/** Tools that reach the network; anything naming an http(s) url is also recorded. */
const WEB_TOOLS = new Set(['web_fetch', 'web_search'])
/** `apply_patch` encodes its targets inside the patch text. */
const APPLY_PATCH_PATH = /^\*\*\* (?:Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gm
/** Argument keys that carry a target path across the file tools. */
const PATH_KEYS = ['path', 'file_path', 'filePath', 'file']
/** Argument keys that carry a web query / url. */
const QUERY_KEYS = ['query', 'q', 'search_query']
const URL_KEYS = ['url', 'uri', 'href']

/**
 * @typedef {{ available: true } | { available: false, reason: string, hint?: string }} Availability
 * @typedef {{ id: string, title: string | null, titleAvailable: boolean, createdAt: number | null,
 *   updatedAt: number, updatedAtSource: 'last-prompt' | 'title' | 'created',
 *   sizeBytes: number | null, eventCount: number | null, formatStatus: string | null,
 *   cwd: string | null, workspace: { id: string, title: string } | null,
 *   archived: boolean, pinned: boolean, running: 'running' | 'idle' | 'not-live',
 *   live: boolean, persisted: boolean, origin: 'subagent' | null,
 *   parentSessionId: string | null, isSeeded: boolean, delegationDepth: number | null,
 *   isCurrent: boolean, matchSnippet?: string }} SessionRow
 * @typedef {{
 *   records: any[],
 *   titles: Map<string, { title: string | null, updatedAt: number, updatedAtSource: 'last-prompt' | 'title' | 'created' }>,
 *   pending: any[],
 *   foldStarted: boolean,
 *   persistence: { available: boolean, reason: string, byId: Map<string, { sizeBytes: number | null, eventCount: number | null, revision: string }> },
 * }} CorpusSnapshot
 */

/** @param {string} reason @param {string} [hint] @returns {{ available: false, reason: string, hint?: string }} */
function unavailable(reason, hint) {
  return { available: false, reason: String(reason), ...(hint === undefined ? {} : { hint: String(hint) }) }
}

/** @param {unknown} error @returns {string} a bounded, credential-free message */
function errorMessage(error) {
  const message = error instanceof Error ? error.message : String(error ?? '')
  return message.length > 240 ? `${message.slice(0, 240)}…` : message
}

/** @param {unknown} value @returns {string} */
function text(value) {
  return typeof value === 'string' ? value : ''
}

/** @param {unknown} value @returns {number | null} */
function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** @param {unknown} value @returns {boolean} */
function plainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Parse the raw JSON `arguments` string of a `tool/call`; malformed JSON is data, not an error. */
function parseArguments(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return undefined
  try {
    const parsed = JSON.parse(raw)
    return plainObject(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/** @param {Record<string, unknown>} args @param {readonly string[]} keys @returns {string | null} */
function firstString(args, keys) {
  for (const key of keys) {
    const value = args[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return null
}

/**
 * Measure attached raster/file blocks of one message event. Content blocks are
 * a merge-extensible union, so unknown block types are skipped, never guessed.
 * @param {unknown} data event data of a `user/message` / `assistant/message`
 * @returns {{ images: number, files: number }}
 */
function countAttachments(data) {
  const counts = { images: 0, files: 0 }
  if (!plainObject(data)) return counts
  const message = data.message
  const blocks = plainObject(message) ? message.content : undefined
  if (!Array.isArray(blocks)) return counts
  for (const block of blocks) {
    if (!plainObject(block)) continue
    if (block.type === 'image') counts.images += 1
    else if (block.type === 'file') counts.files += 1
  }
  return counts
}

/**
 * Collect the target paths named by one file-tool call.
 * @param {string} name tool name
 * @param {string} rawArguments raw JSON arguments string
 * @returns {string[]}
 */
function producedPaths(name, rawArguments) {
  const paths = []
  const args = parseArguments(rawArguments)
  if (args !== undefined) {
    const direct = firstString(args, PATH_KEYS)
    if (direct !== null) paths.push(direct)
  }
  if (name === 'apply_patch' && typeof rawArguments === 'string') {
    // The patch text itself names every target line-by-line.
    const input = parseArguments(rawArguments)
    const patch = typeof input?.patch === 'string' ? input.patch : typeof input?.input === 'string' ? input.input : rawArguments
    for (const match of patch.matchAll(APPLY_PATCH_PATH)) {
      const target = (match[1] ?? match[2] ?? '').trim()
      if (target.length > 0) paths.push(target)
    }
  }
  return [...new Set(paths)].slice(0, 50)
}

/** @param {string} type event type @returns {boolean} */
function isMessageEvent(type) {
  return type === 'user/message' || type === 'assistant/message'
}

/**
 * Create the sessions module.
 * @param {Record<string, any>} core shared plugin core
 */
export default function createModule(core) {
  const { util, errors } = core

  /** Host service lookup: an absent service degrades this module, it never throws. */
  function service(name) {
    try {
      return core.ctx.get(name)
    } catch {
      return undefined
    }
  }

  /** @type {{ available: boolean, reason: string, code: string, at: number, expiresAt: number } | undefined} */
  let fullTextProbe
  /** @type {Promise<{ available: boolean, reason: string, code: string, at: number, expiresAt: number }> | undefined} */
  let fullTextProbeTask
  /** Folded-title cache: stored logs are compressed, so a repeated fold is the expensive path. */
  const titleFallback = /** @type {Map<string, { title: string | null, updatedAt: number, at: number }>} */ (new Map())
  /**
   * The host listing plus the title index derived from it. Reading it costs a
   * full store scan, so a listing reuses it for {@link CORPUS_TTL_MS} and a
   * write through this module invalidates it.
   */
  const corpusCache = createCache({
    ttlMs: () => resolveCacheTtlMs(core.config, 'sessions', CORPUS_TTL_MS),
    maxEntries: CORPUS_CACHE_MAX_ENTRIES,
    label: 'sessions:corpus',
  })
  /**
   * Per-session artifact facts. They are a second full store scan with a much
   * slower change rate than the listing, so they are served longer and warmed
   * at activation: a listing then pays one scan, not two.
   */
  const persistenceCache = createCache({
    ttlMs: () => resolveCacheTtlMs(core.config, 'sessions', PERSISTENCE_TTL_MS),
    maxEntries: CORPUS_CACHE_MAX_ENTRIES,
    label: 'sessions:persistence',
  })
  /** @type {Promise<void> | undefined} */
  let titleFoldTask
  /** Wall-clock start of the last background title fold; see {@link TITLE_FOLD_COOLDOWN_MS}. */
  let lastTitleFoldAt = 0

  /* ----------------------------------------------------------------------- */
  /* Host state readers                                                      */
  /* ----------------------------------------------------------------------- */

  /** @returns {{ available: boolean, ids: Set<string>, reason: string }} */
  function archiveState() {
    const registry = service('workspaceRegistry')
    if (registry === undefined || registry === null) {
      return { available: false, ids: new Set(), reason: '宿主未提供 workspaceRegistry 服务' }
    }
    try {
      const raw = registry.archivedSessionIds
      if (!Array.isArray(raw)) return { available: false, ids: new Set(), reason: 'workspaceRegistry.archivedSessionIds 不是数组' }
      return { available: true, ids: new Set(raw.map((id) => String(id))), reason: '' }
    } catch (error) {
      return { available: false, ids: new Set(), reason: `读取归档集合失败：${errorMessage(error)}` }
    }
  }

  /** @returns {{ available: boolean, ids: Set<string>, reason: string }} */
  function pinnedState() {
    const registry = service('workspaceRegistry')
    if (registry === undefined || registry === null) return { available: false, ids: new Set(), reason: '宿主未提供 workspaceRegistry 服务' }
    try {
      const raw = registry.pinnedSessionIds
      if (!Array.isArray(raw)) return { available: false, ids: new Set(), reason: 'workspaceRegistry.pinnedSessionIds 不是数组' }
      return { available: true, ids: new Set(raw.map((id) => String(id))), reason: '' }
    } catch (error) {
      return { available: false, ids: new Set(), reason: `读取置顶集合失败：${errorMessage(error)}` }
    }
  }

  /**
   * @returns {{
   *   available: boolean,
   *   reason: string,
   *   items: Array<{ id: string, title: string, path: string | null, sessionIds: string[] }>,
   *   byId: Map<string, { id: string, title: string }>,
   *   bySession: Map<string, { id: string, title: string }>,
   * }}
   */
  function workspaceState() {
    /** @type {Map<string, { id: string, title: string }>} */
    const empty = new Map()
    const registry = service('workspaceRegistry')
    if (registry === undefined || typeof registry.list !== 'function') {
      return { available: false, reason: '宿主未提供 workspaceRegistry.list', items: [], byId: empty, bySession: empty }
    }
    let raw
    try {
      raw = registry.list()
    } catch (error) {
      return { available: false, reason: `读取工作区列表失败：${errorMessage(error)}`, items: [], byId: empty, bySession: empty }
    }
    if (!Array.isArray(raw)) return { available: false, reason: 'workspaceRegistry.list 未返回数组', items: [], byId: empty, bySession: empty }
    /** @type {Array<{ id: string, title: string, path: string | null, sessionIds: string[] }>} */
    const items = []
    /** @type {Map<string, { id: string, title: string }>} */
    const byId = new Map()
    /** @type {Map<string, { id: string, title: string }>} */
    const bySession = new Map()
    for (const workspace of raw) {
      const id = text(workspace?.id)
      if (id.length === 0) continue
      const title = text(workspace?.title).length > 0 ? text(workspace.title) : id
      const sessionIds = Array.isArray(workspace?.sessionIds) ? workspace.sessionIds.map((value) => String(value)) : []
      items.push({ id, title, path: text(workspace?.path) || null, sessionIds })
      const ref = { id, title }
      byId.set(id, ref)
      for (const sessionId of sessionIds) if (!bySession.has(sessionId)) bySession.set(sessionId, ref)
    }
    return { available: true, reason: '', items, byId, bySession }
  }

  /**
   * Live-Agent status per session. A missing session id means "not live in this
   * process", which is weaker than "not running": a session another process
   * owns cannot be observed here (documented in the response `runningSource`).
   * @returns {{ available: boolean, reason: string, bySession: Map<string, 'running' | 'idle'> }}
   */
  function agentState() {
    /** @type {Map<string, 'running' | 'idle'>} */
    const bySession = new Map()
    const agents = service('agents')
    if (agents === undefined) return { available: false, reason: '宿主未提供 agents 服务', bySession }
    try {
      if (typeof agents.list !== 'function') return { available: false, reason: 'agents.list 不可用', bySession }
      const live = agents.list()
      if (!Array.isArray(live)) return { available: false, reason: 'agents.list 未返回数组', bySession }
      for (const agent of live) {
        const id = text(agent?.id)
        if (id.length === 0) continue
        bySession.set(id, agent.status === 'running' ? 'running' : 'idle')
      }
      return { available: true, reason: '', bySession }
    } catch (error) {
      return { available: false, reason: `读取 Agent 状态失败：${errorMessage(error)}`, bySession }
    }
  }

  /**
   * Per-session persistence artifact facts (`sizeBytes` = current generation
   * file bytes; `eventCount` is backend-dependent and often absent).
   * @returns {Promise<{ available: boolean, reason: string, byId: Map<string, { sizeBytes: number | null, eventCount: number | null, revision: string }> }>}
   */
  async function persistenceState() {
    /** @type {Map<string, { sizeBytes: number | null, eventCount: number | null, revision: string }>} */
    const byId = new Map()
    const persistence = service('sessionPersistence')
    if (persistence === undefined || typeof persistence.list !== 'function') {
      return { available: false, reason: '宿主未提供 sessionPersistence.list', byId }
    }
    try {
      const snapshots = await persistence.list()
      for (const snapshot of Array.isArray(snapshots) ? snapshots : []) {
        const id = text(snapshot?.header?.id)
        if (id.length === 0) continue
        byId.set(id, {
          sizeBytes: finiteNumber(snapshot.sizeBytes),
          eventCount: finiteNumber(snapshot.eventCount),
          revision: String(snapshot.revision ?? ''),
        })
      }
      return { available: true, reason: '', byId }
    } catch (error) {
      return { available: false, reason: `读取会话持久化快照失败：${errorMessage(error)}`, byId }
    }
  }

  /**
   * One session's persistence artifact facts, or `undefined` when the backend
   * cannot answer for it.
   * @param {string} sessionId
   * @returns {Promise<{ sizeBytes: number | null, eventCount: number | null } | undefined>}
   */
  async function persistenceStat(sessionId) {
    const persistence = service('sessionPersistence')
    if (persistence === undefined || typeof persistence.stat !== 'function') return undefined
    try {
      const snapshot = await persistence.stat(sessionId)
      if (snapshot === undefined || snapshot === null) return undefined
      return { sizeBytes: finiteNumber(snapshot.sizeBytes), eventCount: finiteNumber(snapshot.eventCount) }
    } catch {
      // A stat failure degrades this one field to "unknown", never to zero.
      return undefined
    }
  }

  /* ----------------------------------------------------------------------- */
  /* Titles + recency                                                        */
  /* ----------------------------------------------------------------------- */

  /**
   * Titles and recency for a record set, read without I/O. The host projection
   * cache carries both the title text and the host list surface's own
   * `lastPromptAt` recency definition; sessions it cannot answer for are
   * returned in `pending` because folding a title means re-reading that log.
   * @param {readonly any[]} records
   * @returns {{ index: Map<string, { title: string | null, updatedAt: number, updatedAtSource: 'last-prompt' | 'title' | 'created' }>, pending: any[] }}
   */
  function readTitleIndex(records) {
    const cache = service('sessionProjectionCache')
    /** @type {Map<string, { title: string | null, updatedAt: number, updatedAtSource: 'last-prompt' | 'title' | 'created' }>} */
    const index = new Map()
    /** @type {any[]} */
    const pending = []
    const now = Date.now()
    for (const record of records) {
      const header = record?.header
      const id = text(header?.id)
      if (id.length === 0) continue
      const createdAt = finiteNumber(header?.createdAt) ?? 0
      /** @type {{ title: string | null, updatedAt: number, updatedAtSource: 'last-prompt' | 'title' | 'created' }} */
      const entry = { title: null, updatedAt: createdAt, updatedAtSource: 'created' }
      if (cache !== undefined && typeof cache.cachedSnapshot === 'function') {
        try {
          const cached = cache.cachedSnapshot(header, ['title', 'sessionListMetadata'])
          const values = plainObject(cached) ? cached.values : undefined
          if (plainObject(values)) {
            const title = values.title
            if (typeof title === 'string' && title.trim().length > 0) entry.title = title.trim()
            const metadata = values.sessionListMetadata
            const lastPromptAt = plainObject(metadata) ? finiteNumber(metadata.lastPromptAt) : null
            if (lastPromptAt !== null) {
              entry.updatedAt = Math.max(createdAt, lastPromptAt)
              entry.updatedAtSource = 'last-prompt'
            }
          }
        } catch {
          // The projection cache is an optimization: a read failure falls back.
        }
      }
      if (entry.title === null) {
        const fallback = titleFallback.get(id)
        if (fallback !== undefined && now - fallback.at < TITLE_FALLBACK_TTL_MS) {
          if (fallback.title !== null) {
            entry.title = fallback.title
            if (entry.updatedAtSource === 'created') {
              entry.updatedAt = Math.max(createdAt, fallback.updatedAt)
              entry.updatedAtSource = 'title'
            }
          }
        } else pending.push(record)
      }
      index.set(id, entry)
    }
    return { index, pending }
  }

  /**
   * Fold the latest logged title for records the projection cache could not
   * answer for, remembering each answer (positive or negative) for
   * {@link TITLE_FALLBACK_TTL_MS} so repeated list/search calls never re-read
   * the same logs. Every id goes into ONE host observation: the host re-lists
   * the corpus per call, so a second batch would pay a second scan. The session
   * cap is the bound; a record it did not reach keeps `title === null`, never a
   * placeholder, and a failed observation is never remembered as "no title".
   * @param {readonly any[]} records
   * @param {Map<string, { title: string | null, updatedAt: number, updatedAtSource: 'last-prompt' | 'title' | 'created' }>} index
   * @param {{ byId: Map<string, { sizeBytes: number | null }> }} persistence
   * @param {number} maxSessions
   * @returns {Promise<number>} how many of `records` were consumed; the caller
   *   resumes from that offset, so a capped fold never re-reads a log.
   */
  async function foldTitles(records, index, persistence, maxSessions) {
    const sessionQuery = service('sessionQuery')
    if (typeof sessionQuery?.readTitleSnapshots !== 'function') return records.length
    /** @type {any[]} */
    const batch = []
    /** @type {string[]} */
    const ids = []
    let cursor = 0
    while (cursor < records.length && batch.length < maxSessions) {
      const record = records[cursor]
      cursor += 1
      const id = text(record?.header?.id)
      if (id.length === 0) continue
      const known = finiteNumber(persistence.byId.get(id)?.sizeBytes)
      if (known !== null && known > TITLE_FOLD_MAX_BYTES) {
        // Too large to re-read: proven missing rather than read at any cost.
        rememberTitle(id, null, 0)
        continue
      }
      batch.push(record)
      ids.push(id)
    }
    if (batch.length === 0) return cursor
    let observations
    try {
      observations = await sessionQuery.readTitleSnapshots(ids)
    } catch {
      // The host refused the observation: titles stay unknown (null) and a later
      // fold retries; a failed read is never remembered as "no title".
      return cursor
    }
    if (!Array.isArray(observations)) return cursor
    for (let position = 0; position < observations.length; position += 1) {
      const record = batch[position]
      const id = text(record?.header?.id)
      if (id.length === 0) continue
      const observation = observations[position]
      const title = observation?.status === 'fulfilled' ? observation.value?.title : undefined
      const value = text(title?.title).trim()
      const titleUpdatedAt = finiteNumber(title?.updatedAt)
      if (value.length === 0) {
        rememberTitle(id, null, 0)
        continue
      }
      rememberTitle(id, value, titleUpdatedAt ?? 0)
      const entry = index.get(id)
      if (entry === undefined) continue
      entry.title = value
      if (entry.updatedAtSource === 'created' && titleUpdatedAt !== null) {
        entry.updatedAt = Math.max(finiteNumber(record.header.createdAt) ?? 0, titleUpdatedAt)
        entry.updatedAtSource = 'title'
      }
    }
    return cursor
  }

  /**
   * @param {string} id
   * @param {string | null} title
   * @param {number} updatedAt
   */
  function rememberTitle(id, title, updatedAt) {
    if (!titleFallback.has(id) && titleFallback.size >= TITLE_FALLBACK_MAX_ENTRIES) {
      // Map preserves insertion order: drop the oldest tenth instead of wiping
      // every title, which would re-read every log on the next listing.
      const drop = Math.max(1, Math.floor(TITLE_FALLBACK_MAX_ENTRIES / 10))
      let dropped = 0
      for (const key of titleFallback.keys()) {
        titleFallback.delete(key)
        if ((dropped += 1) >= drop) break
      }
    }
    // Re-insert so the map's order stays "least recently answered first".
    titleFallback.delete(id)
    titleFallback.set(id, { title, updatedAt, at: Date.now() })
  }

  /* ----------------------------------------------------------------------- */
  /* Corpus snapshot                                                         */
  /* ----------------------------------------------------------------------- */

  /**
   * The host listing plus the title index derived from it (no further I/O).
   * @returns {Promise<{ records: any[], titles: CorpusSnapshot['titles'], pending: any[], foldStarted: boolean }>}
   */
  async function buildCorpusRecords() {
    const records = await listRecords()
    const { index: titles, pending } = readTitleIndex(records)
    return { records, titles, pending, foldStarted: false }
  }

  /**
   * The cached corpus snapshot: the listing and its persistence facts, read in
   * sequence. The two reads scan the same store, and running them concurrently
   * on a cold backend was measured at 8-9 s against ~1 s serial (its listing
   * path is not read-parallel), so serial is both faster and simpler. The
   * persistence facts are cached much longer than the listing, so a repeat
   * listing usually pays one scan, not two.
   * @param {boolean} refresh
   * @returns {Promise<{ value: CorpusSnapshot, cached: boolean, ageMs: number, sizeAgeMs: number }>}
   */
  async function corpusSnapshot(refresh) {
    const records = await corpusCache.resolve('corpus', buildCorpusRecords, { force: refresh })
    const persistence = await persistenceCache.resolve('persistence', persistenceState, { force: refresh })
    const value = records.value
    value.persistence = persistence.value
    return {
      value,
      cached: records.cached || persistence.cached,
      ageMs: Math.max(records.ageMs, persistence.ageMs),
      sizeAgeMs: persistence.ageMs,
    }
  }

  /**
   * Fold titles a title/id search needs before matching: a search can only match
   * titles that are known, so one bounded observation runs on the request path.
   * The answer is remembered for every later listing.
   * @param {CorpusSnapshot} snapshot
   * @returns {Promise<void>}
   */
  async function foldTitlesForSearch(snapshot) {
    if (snapshot.pending.length === 0) return
    const attempted = await foldTitles(snapshot.pending, snapshot.titles, snapshot.persistence, SEARCH_TITLE_FOLD_MAX)
    snapshot.pending = snapshot.pending.slice(attempted)
  }

  /**
   * Fill titles after the response is served: one bounded pass per cooldown, so
   * a listing never pays for another session's log and a page load cannot start
   * an unbounded read. Failures are logged, never surfaced: a background fill
   * must not become an unhandled rejection.
   * @param {CorpusSnapshot} snapshot
   */
  function scheduleBackgroundTitleFold(snapshot) {
    if (snapshot.pending.length === 0 || snapshot.foldStarted || titleFoldTask !== undefined) return
    const now = Date.now()
    if (now - lastTitleFoldAt < TITLE_FOLD_COOLDOWN_MS) return
    snapshot.foldStarted = true
    lastTitleFoldAt = now
    titleFoldTask = foldTitles(
      snapshot.pending,
      snapshot.titles,
      snapshot.persistence,
      TITLE_FOLD_BACKGROUND_MAX,
    ).then((attempted) => {
      snapshot.pending = snapshot.pending.slice(attempted)
    }).catch((error) => {
      core.log?.warn?.(`sessions: background title fold failed: ${errorMessage(error)}`)
    }).finally(() => {
      titleFoldTask = undefined
    })
  }

  /* ----------------------------------------------------------------------- */
  /* Full-text capability                                                    */
  /* ----------------------------------------------------------------------- */

  /**
   * One capability probe. The host answers a syntactically valid request with
   * either results or a typed validation error; a disabled deployment refuses
   * it with `SESSION_QUERY_SEARCH_DISABLED`. Any other failure is transient and
   * must not pin the capability for the full positive lifetime.
   * @returns {Promise<{ available: boolean, reason: string, code: string, definitive: boolean }>}
   */
  async function probeFullText() {
    const sessionQuery = service('sessionQuery')
    if (typeof sessionQuery?.searchSessions !== 'function') {
      return { available: false, reason: '宿主未提供 sessionQuery.searchSessions', code: 'not_supported', definitive: true }
    }
    try {
      await sessionQuery.searchSessions({ query: 'acc-capability-probe', limit: 1 })
      return { available: true, reason: '', code: 'ok', definitive: true }
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : ''
      if (code === 'SESSION_QUERY_SEARCH_DISABLED') {
        return {
          available: false,
          reason: '本部署禁用了会话全文索引（session-query 配置 openAt: never），仅支持标题与会话 ID 子串匹配',
          code,
          definitive: true,
        }
      }
      if (code === 'SESSION_QUERY_INVALID_QUERY' || code === 'SESSION_QUERY_INVALID_LIMIT') {
        // The provider answered (it validated the request) — the index is live.
        return { available: true, reason: '', code: 'ok', definitive: true }
      }
      return { available: false, reason: `全文检索探测失败：${errorMessage(error)}`, code: code || 'internal', definitive: false }
    }
  }

  /**
   * Detect the host full-text provider by actually calling it: `typeof` cannot
   * distinguish "method exists" from "index disabled by deployment config"
   * (`SESSION_QUERY_SEARCH_DISABLED`). Concurrent callers share one probe, and
   * the lifetime starts when the probe settles, not when it began.
   * @returns {Promise<{ available: boolean, reason: string, code: string, at: number, expiresAt: number }>}
   */
  function fullTextState() {
    const now = Date.now()
    if (fullTextProbe !== undefined && now < fullTextProbe.expiresAt) return Promise.resolve(fullTextProbe)
    if (fullTextProbeTask !== undefined) return fullTextProbeTask
    fullTextProbeTask = probeFullText().then((probe) => {
      const settledAt = Date.now()
      fullTextProbe = {
        available: probe.available,
        reason: probe.reason,
        code: probe.code,
        at: settledAt,
        expiresAt: settledAt + (probe.definitive ? SEARCH_PROBE_TTL_MS : SEARCH_PROBE_ERROR_TTL_MS),
      }
      return fullTextProbe
    }).finally(() => {
      fullTextProbeTask = undefined
    })
    return fullTextProbeTask
  }

  /**
   * Run one bounded full-text search and collect matching session ids.
   * @param {string} query
   * @returns {Promise<{ available: boolean, reason: string, ids: Set<string>, snippets: Map<string, string>, truncated: boolean }>}
   */
  async function fullTextMatch(query) {
    const state = await fullTextState()
    if (!state.available) return { available: false, reason: state.reason, ids: new Set(), snippets: new Map(), truncated: false }
    const sessionQuery = service('sessionQuery')
    try {
      const page = await sessionQuery.searchSessions({ query, limit: SEARCH_FULLTEXT_LIMIT })
      const ids = new Set()
      const snippets = new Map()
      for (const hit of Array.isArray(page?.items) ? page.items : []) {
        const id = text(hit?.header?.id)
        if (id.length === 0) continue
        ids.add(id)
        const snippet = hit?.bestMatch?.snippet
        if (typeof snippet === 'string' && snippet.length > 0) snippets.set(id, snippet.slice(0, 160))
      }
      return { available: true, reason: '', ids, snippets, truncated: page?.nextCursor !== undefined }
    } catch (error) {
      return { available: false, reason: `全文检索失败：${errorMessage(error)}`, ids: new Set(), snippets: new Map(), truncated: false }
    }
  }

  /* ----------------------------------------------------------------------- */
  /* List                                                                    */
  /* ----------------------------------------------------------------------- */

  /** @returns {Promise<any[]>} the logical session corpus, or a typed failure */
  async function listRecords() {
    const sessionQuery = service('sessionQuery')
    if (typeof sessionQuery?.listSessions !== 'function') {
      throw errors.unsupported('宿主未提供会话查询能力（sessionQuery.listSessions）', { hint: '请确认当前 DSH profile 挂载了 session-query' })
    }
    let records
    try {
      records = await sessionQuery.listSessions()
    } catch (error) {
      throw new errors.ApiError('internal', '读取会话列表失败', { hint: errorMessage(error) })
    }
    if (!Array.isArray(records)) throw new errors.ApiError('internal', '会话查询返回了非数组结果')
    return records.filter((record) => text(record?.header?.id).length > 0)
  }

  /**
   * Build one list row. Fields the host cannot provide stay `null` so the UI
   * can say "未知" instead of showing a fabricated zero.
   * @param {any} record
   * @param {object} state
   * @returns {SessionRow}
   */
  function toRow(record, state) {
    const header = record.header
    const id = text(header.id)
    const createdAt = finiteNumber(header.createdAt)
    const title = state.titles.get(id) ?? { title: null, updatedAt: createdAt ?? 0, updatedAtSource: 'created' }
    const artifact = state.persistence.byId.get(id)
    const workspace = state.workspaces.bySession.get(id)
    const running = state.agents.bySession.get(id) ?? 'not-live'
    const snippet = state.fullText?.snippets?.get(id)
    return {
      id,
      title: title.title,
      titleAvailable: title.title !== null,
      createdAt,
      updatedAt: title.updatedAt,
      updatedAtSource: title.updatedAtSource,
      sizeBytes: artifact?.sizeBytes ?? null,
      eventCount: artifact?.eventCount ?? null,
      formatStatus: text(record.formatStatus) || null,
      cwd: text(header.cwd) || null,
      workspace: workspace === undefined ? null : { id: workspace.id, title: workspace.title },
      archived: state.archive.ids.has(id),
      pinned: state.pinned.ids.has(id),
      running,
      live: record.live === true,
      persisted: record.persisted === true,
      origin: header.origin === 'subagent' ? 'subagent' : null,
      parentSessionId: header.parentSession === undefined ? null : String(header.parentSession),
      isSeeded: header.isSeeded === true,
      delegationDepth: finiteNumber(header.delegationDepth),
      isCurrent: state.currentSessionId.length > 0 && state.currentSessionId === id,
      ...(typeof snippet === 'string' ? { matchSnippet: snippet } : {}),
    }
  }

  /**
   * `sessions.list` — paged, filterable, searchable session rows.
   *
   * The corpus (host listing, persistence facts and title index) comes from one
   * cached snapshot; archive state, pins, workspace membership and live Agent
   * status are always read fresh. The response carries `cached` / `cacheAgeMs`
   * for the snapshot and an additive `refresh` parameter forces a re-read.
   * @param {unknown} params
   * @returns {Promise<Record<string, unknown>>}
   */
  async function list(params) {
    const p = util.paramsObject(params)
    const query = util.strParam(p, 'query', { max: SEARCH_QUERY_MAX, required: false, fallback: '' }).trim()
    const page = util.numParam(p, 'page', { min: 1, max: 10_000, fallback: 1 })
    if (!Number.isInteger(page)) throw errors.badRequest('参数 page 必须是整数')
    const limit = util.numParam(p, 'limit', { min: 1, max: PAGE_MAX_LIMIT, fallback: PAGE_DEFAULT_LIMIT })
    if (!Number.isInteger(limit)) throw errors.badRequest('参数 limit 必须是整数')
    const archived = util.boolParam(p, 'archived', false)
    const refresh = util.boolParam(p, 'refresh', false)
    const workspaceFilter = util.strParam(p, 'workspace', { max: 512, required: false, fallback: '' }).trim()
    const currentSessionId = util.strParam(p, 'currentSessionId', { max: 512, required: false, fallback: '' }).trim()

    const resolved = await corpusSnapshot(refresh)
    const { records, persistence, titles } = resolved.value
    // How much of the corpus the projection cache can already title. Folding is
    // the only way to answer for the rest, but it costs a store scan, so it only
    // runs when the cache is clearly not doing its job (see the threshold).
    let corpusTitled = 0
    for (const record of records) {
      const titleEntry = titles.get(text(record.header.id))
      if (titleEntry !== undefined && titleEntry.title !== null) corpusTitled += 1
    }
    const titleCoverage = records.length === 0 ? 1 : corpusTitled / records.length
    const foldWorthwhile = titleCoverage < TITLE_FOLD_COVERAGE_MIN
    // A title/id search can only match known titles; a plain listing never waits
    // on log reads (its titles come from the projection cache and the background
    // fill, and `search.titleIndex` reports the coverage that is missing).
    if (query.length > 0 && foldWorthwhile) await foldTitlesForSearch(resolved.value)
    const archive = archiveState()
    const pinned = pinnedState()
    const workspaces = workspaceState()
    const agents = agentState()
    const fullText = query.length > 0 ? await fullTextMatch(query) : { available: false, reason: '', ids: new Set(), snippets: new Map(), truncated: false }

    // Recency and the search needle are computed once per record; the sort
    // comparator must not repeat a Map lookup and a case fold per comparison.
    const needle = query.toLowerCase()
    /** @type {Array<{ record: any, id: string, at: number }>} */
    const filtered = []
    let titleCovered = 0
    for (const record of records) {
      const id = text(record.header.id)
      if (archive.available && archive.ids.has(id) !== archived) continue
      if (archive.available === false && archived) continue
      if (workspaceFilter.length > 0) {
        const workspace = workspaces.bySession.get(id)
        if (workspaceFilter === UNGROUPED) {
          if (workspace !== undefined) continue
        } else if (workspace?.id !== workspaceFilter) continue
      }
      const titleEntry = titles.get(id)
      const title = titleEntry?.title ?? null
      if (needle.length > 0) {
        const matched =
          id.toLowerCase().includes(needle) ||
          (title !== null && title.toLowerCase().includes(needle)) ||
          fullText.ids.has(id)
        if (!matched) continue
      }
      if (title !== null) titleCovered += 1
      filtered.push({ record, id, at: titleEntry?.updatedAt ?? 0 })
    }
    filtered.sort((left, right) => right.at - left.at || ID_COLLATOR.compare(left.id, right.id))

    const offset = (page - 1) * limit
    const pageRows = filtered.slice(offset, offset + limit)

    /** @type {Record<string, { id: string, title: string, count: number }>} */
    const groupCounts = Object.create(null)
    let ungroupedCount = 0
    for (const row of filtered) {
      const workspace = workspaces.bySession.get(row.id)
      if (workspace === undefined) {
        ungroupedCount += 1
        continue
      }
      const bucket = groupCounts[workspace.id] ?? { id: workspace.id, title: workspace.title, count: 0 }
      bucket.count += 1
      groupCounts[workspace.id] = bucket
    }

    const state = {
      titles,
      archive,
      pinned,
      workspaces,
      agents,
      persistence,
      currentSessionId,
      fullText,
    }
    const items = pageRows.map((row) => toRow(row.record, state))
    const total = filtered.length
    const hasMore = offset + items.length < total
    const probe = await fullTextState()

    /** @type {Record<string, unknown>} */
    const payload = {
      available: true,
      items,
      total,
      page,
      limit,
      truncated: hasMore,
      hasMore,
      tab: { archived },
      workspaces: Object.values(groupCounts).sort((left, right) => right.count - left.count || ID_COLLATOR.compare(left.title, right.title)),
      ungrouped: { count: ungroupedCount },
      running: { source: 'agents', available: agents.available, reason: agents.reason, note: 'not-live 表示该会话不在本进程内存中，不能据此断定它绝对没有运行' },
      archive: { available: archive.available, reason: archive.reason },
      search: {
        query,
        mode: fullText.available ? 'fulltext' : 'title-id',
        fulltext: { available: probe.available, reason: fullText.reason || probe.reason, truncated: fullText.truncated === true },
        titleIndex: { covered: titleCovered, total: filtered.length, complete: titleCovered === filtered.length },
      },
      sizeSource: {
        available: persistence.available,
        reason: persistence.reason,
        cacheAgeMs: resolved.sizeAgeMs,
        note: 'sizeBytes 为当前 generation 落盘字节数；未知表示宿主未提供',
      },
      generatedAt: new Date().toISOString(),
    }
    if (foldWorthwhile) scheduleBackgroundTitleFold(resolved.value)
    return withCacheMeta({ value: payload, cached: resolved.cached, ageMs: resolved.ageMs })
  }

  /* ----------------------------------------------------------------------- */
  /* Archive / unarchive                                                     */
  /* ----------------------------------------------------------------------- */

  /** @param {unknown} error @param {string} mode @returns {{ code: string, message: string, activity?: string[] }} */
  function classifyArchiveError(error, mode) {
    const name = text(error?.name)
    const code = text(error?.code)
    const activityKinds = Array.isArray(error?.activity)
      ? error.activity.map((entry) => (plainObject(entry) ? text(entry.kind) : String(entry))).filter((kind) => kind.length > 0)
      : undefined
    if (name === 'WorkspaceUnknownSessionError' || code === 'session/not-found') {
      return { code: 'not_found', message: mode === 'archive' ? '找不到该会话（宿主中不存在）' : '找不到该会话' }
    }
    if (name === 'WorkspaceActiveSessionError' || code === 'workspace/session-active') {
      return {
        code: 'conflict',
        message: '会话仍在运行，宿主拒绝归档；请先停止该会话',
        ...(activityKinds === undefined || activityKinds.length === 0 ? {} : { activity: activityKinds }),
      }
    }
    return { code: 'internal', message: errorMessage(error) }
  }

  /**
   * Archive or unarchive exactly one session through the official registry
   * primitive, reporting a per-item outcome instead of failing the batch.
   * @param {string} id
   * @param {'archive' | 'unarchive'} mode
   * @param {boolean} stopActivity
   * @returns {Promise<Record<string, unknown>>}
   */
  async function mutateOne(id, mode, stopActivity) {
    const archive = archiveState()
    if (!archive.available) return { id, ok: false, code: 'unavailable', message: `归档能力不可用：${archive.reason}` }
    const wasArchived = archive.ids.has(id)
    if (mode === 'archive' && wasArchived) return { id, ok: true, changed: false, code: 'already_archived' }
    if (mode === 'unarchive' && !wasArchived) return { id, ok: true, changed: false, code: 'not_archived' }
    const registry = service('workspaceRegistry')
    const controller = service('workspaceController')
    try {
      if (mode === 'archive') {
        if (typeof registry?.archiveSession === 'function') {
          await registry.archiveSession(id, stopActivity ? { stopActivity: true } : {})
        } else if (typeof controller?.archiveSession === 'function') {
          await controller.archiveSession({ sessionId: id, ...(stopActivity ? { stopActivity: true } : {}) })
        } else {
          return { id, ok: false, code: 'unavailable', message: '宿主未提供 archiveSession 原语' }
        }
        return { id, ok: true, changed: true, code: 'archived' }
      }
      if (typeof registry?.unarchiveSession === 'function') {
        await registry.unarchiveSession(id)
      } else if (typeof controller?.unarchiveSession === 'function') {
        await controller.unarchiveSession({ sessionId: id })
      } else {
        return { id, ok: false, code: 'unavailable', message: '宿主未提供 unarchiveSession 原语' }
      }
      return { id, ok: true, changed: true, code: 'unarchived' }
    } catch (error) {
      return { id, ok: false, ...classifyArchiveError(error, mode) }
    }
  }

  /**
   * Shared implementation of `sessions.archive` / `sessions.unarchive`:
   * validated ids, 20-item batches, serialized through the plugin write queue,
   * per-item results that stay retryable.
   * @param {unknown} params
   * @param {object} context request context (`perm`)
   * @param {'archive' | 'unarchive'} mode
   */
  async function mutate(params, context, mode) {
    const perm = /** @type {any} */ (context)?.perm
    if (perm !== undefined && perm !== null && perm.authenticated !== true) {
      throw errors.forbidden('批量归档需要已认证的本地连接')
    }
    const p = util.paramsObject(params)
    const ids = util.strListParam(p, 'ids', { max: 500 })
    const stopActivity = util.boolParam(p, 'stopActivity', false)
    const uniqueIds = [...new Set(ids.map((id) => id.trim()).filter((id) => id.length > 0))]
    if (uniqueIds.length === 0) throw errors.badRequest('参数 ids 不能为空')

    /** @type {Array<Record<string, unknown>>} */
    const results = []
    const batches = Math.ceil(uniqueIds.length / ARCHIVE_BATCH_SIZE)
    await core.storage.withLock('sessions-write', async () => {
      for (let offset = 0; offset < uniqueIds.length; offset += ARCHIVE_BATCH_SIZE) {
        const batch = uniqueIds.slice(offset, offset + ARCHIVE_BATCH_SIZE)
        for (const id of batch) results.push(await mutateOne(id, mode, stopActivity))
        // Yield between batches so one huge request cannot monopolize the loop.
        await new Promise((resolve) => setImmediate(resolve))
      }
    })

    const ok = results.filter((entry) => entry.ok === true).length
    const failedIds = results.filter((entry) => entry.ok !== true).map((entry) => String(entry.id))
    try {
      await core.storage.audit({
        op: mode === 'archive' ? 'sessions.archive' : 'sessions.unarchive',
        target: `${uniqueIds.length} 个会话`,
        result: failedIds.length === 0 ? 'ok' : 'partial',
        detail: `ok=${ok} failed=${failedIds.length} batches=${batches}`,
      })
    } catch {
      // Auditing must never fail the operation the user asked for.
    }
    // A write may have stopped activity or changed a listing flag; the next
    // read must not serve a snapshot that predates it.
    if (results.some((entry) => entry.changed === true)) {
      corpusCache.delete('corpus')
      persistenceCache.delete('persistence')
    }
    const after = archiveState()
    return {
      available: true,
      mode,
      requested: uniqueIds.length,
      ok,
      failed: failedIds.length,
      changed: results.filter((entry) => entry.changed === true).length,
      batches,
      stoppedActivity: stopActivity,
      failedIds,
      results,
      archivedSessionIds: after.available ? [...after.ids] : null,
      archive: { available: after.available, reason: after.reason },
      generatedAt: new Date().toISOString(),
    }
  }

  /* ----------------------------------------------------------------------- */
  /* Detail                                                                  */
  /* ----------------------------------------------------------------------- */

  /**
   * Whole-log event analysis with explicit units. Every count comes from a
   * real `SessionEvent` type; unknown event types are ignored, never guessed.
   * @param {readonly any[]} events
   * @returns {{
   *   scanned: number,
   *   truncated: boolean,
   *   turns: number,
   *   steps: number,
   *   userMessages: number,
   *   humanUserMessages: number,
   *   injectedUserMessages: number,
   *   replies: number,
   *   toolCalls: number,
   *   toolResults: number,
   *   toolErrors: number,
   *   interruptedReplies: number,
   *   attachments: { available: true, images: number, files: number, total: number },
   *   toolUsage: Array<{ name: string, count: number }>,
   *   toolUsageTruncated: boolean,
   *   web: Array<{ tool: string, query: string | null, url: string | null, time: number | null }>,
   *   webTruncated: boolean,
   *   files: Array<{ path: string, tool: string, time: number | null, confirmed: boolean }>,
   *   filesTruncated: boolean,
   * }}
   */
  function analyzeEvents(events) {
    const limit = Math.min(events.length, EVENTS_SCAN_MAX)
    const summary = {
      scanned: limit,
      truncated: events.length > limit,
      turns: 0,
      steps: 0,
      userMessages: 0,
      humanUserMessages: 0,
      injectedUserMessages: 0,
      replies: 0,
      toolCalls: 0,
      toolResults: 0,
      toolErrors: 0,
      interruptedReplies: 0,
      attachments: { available: /** @type {const} */ (true), images: 0, files: 0, total: 0 },
      /** @type {Array<{ name: string, count: number }>} */
      toolUsage: [],
      toolUsageTruncated: false,
      /** @type {Array<{ tool: string, query: string | null, url: string | null, time: number | null }>} */
      web: [],
      webTruncated: false,
      /** @type {Array<{ path: string, tool: string, time: number | null, confirmed: boolean }>} */
      files: [],
      filesTruncated: false,
    }
    /** @type {Map<string, number>} */
    const usage = new Map()
    /** @type {Map<string, boolean>} */
    const resultErrors = new Map()
    /** @type {Array<{ callId: string, name: string, raw: string, time: number | null }>} */
    const calls = []

    for (let index = 0; index < limit; index += 1) {
      const event = events[index]
      if (!plainObject(event)) continue
      const type = text(event.type)
      const time = finiteNumber(event.time)
      const data = plainObject(event.data) ? event.data : undefined
      if (type === 'turn/start') summary.turns += 1
      else if (type === 'step/start') summary.steps += 1
      else if (type === 'assistant/message') {
        summary.replies += 1
        if (data?.interrupted === true) summary.interruptedReplies += 1
        const counts = countAttachments(data)
        summary.attachments.images += counts.images
        summary.attachments.files += counts.files
      } else if (type === 'user/message') {
        summary.userMessages += 1
        if (text(data?.source?.kind) === 'user') summary.humanUserMessages += 1
        else summary.injectedUserMessages += 1
        const counts = countAttachments(data)
        summary.attachments.images += counts.images
        summary.attachments.files += counts.files
      } else if (type === 'tool/call') {
        summary.toolCalls += 1
        const name = text(data?.name)
        if (name.length > 0) usage.set(name, (usage.get(name) ?? 0) + 1)
        calls.push({ callId: text(data?.callId), name, raw: text(data?.arguments), time })
      } else if (type === 'tool/result') {
        summary.toolResults += 1
        const message = plainObject(data?.message) ? data.message : undefined
        const errored = message?.isError === true
        if (errored) summary.toolErrors += 1
        // A tool result correlates with its call through the message's
        // `toolCallId`; the event itself carries no `callId`.
        const callId = text(message?.toolCallId)
        if (callId.length > 0) resultErrors.set(callId, errored)
      }
      if (isMessageEvent(type) && summary.attachments.images + summary.attachments.files > 0) {
        summary.attachments.total = summary.attachments.images + summary.attachments.files
      }
    }

    summary.toolUsage = [...usage.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((left, right) => right.count - left.count || left.name.localeCompare(right.name))
    if (summary.toolUsage.length > TOOL_USAGE_MAX) {
      summary.toolUsage = summary.toolUsage.slice(0, TOOL_USAGE_MAX)
      summary.toolUsageTruncated = true
    }

    /** @type {Map<string, { path: string, tool: string, time: number | null, confirmed: boolean }>} */
    const files = new Map()
    /** @type {Set<string>} */
    const seenWeb = new Set()
    for (const call of calls) {
      const args = parseArguments(call.raw)
      const url = args === undefined ? null : firstString(args, URL_KEYS)
      const query = args === undefined ? null : firstString(args, QUERY_KEYS)
      const webish = WEB_TOOLS.has(call.name) || (url !== null && /^https?:\/\//i.test(url))
      if (webish) {
        const key = `${call.name}\u0000${url ?? ''}\u0000${query ?? ''}\u0000${call.callId}`
        if (!seenWeb.has(key)) {
          seenWeb.add(key)
          if (summary.web.length < FETCH_LIST_MAX) {
            summary.web.push({ tool: call.name, query, url, time: call.time })
          } else {
            summary.webTruncated = true
          }
        }
      }
      if (!FILE_TOOLS.has(call.name)) continue
      // `str_replace_editor view` only reads: it never produces a file.
      if (call.name === 'str_replace_editor' && text(args?.command) === 'view') continue
      const errored = resultErrors.get(call.callId)
      if (errored === true) continue
      for (const path of producedPaths(call.name, call.raw)) {
        const known = files.get(path)
        if (known === undefined) {
          if (files.size >= FILE_LIST_MAX) {
            summary.filesTruncated = true
            continue
          }
          files.set(path, { path, tool: call.name, time: call.time, confirmed: errored === false })
        } else if (known.confirmed === false && errored === false) {
          known.confirmed = true
        }
      }
    }
    summary.files = [...files.values()]
    return summary
  }

  /**
   * Type-only counts for a session whose full log cannot be read. `listEvents`
   * carries no event data, so names, paths and attachments stay unavailable.
   * @param {string} sessionId
   * @returns {Promise<Record<string, unknown>>}
   */
  async function countsFromListEvents(sessionId) {
    const sessionQuery = service('sessionQuery')
    if (typeof sessionQuery?.listEvents !== 'function') return unavailable('宿主未提供 sessionQuery.listEvents')
    let records
    try {
      records = await sessionQuery.listEvents(sessionId)
    } catch (error) {
      return unavailable('按事件类型统计失败', errorMessage(error))
    }
    if (!Array.isArray(records)) return unavailable('会话事件列表不是数组')
    /** @type {Record<string, number>} */
    const counts = Object.create(null)
    for (const record of records) {
      const type = text(record?.type)
      if (type.length === 0) continue
      counts[type] = (counts[type] ?? 0) + 1
    }
    return {
      available: true,
      source: 'listEvents',
      turns: counts['turn/start'] ?? 0,
      steps: counts['step/start'] ?? 0,
      userMessages: counts['user/message'] ?? 0,
      replies: counts['assistant/message'] ?? 0,
      toolCalls: counts['tool/call'] ?? 0,
      toolResults: counts['tool/result'] ?? 0,
      attachments: unavailable('listEvents 不返回消息内容，无法统计附件'),
      note: '宿主拒绝完整日志读取；此处为按事件类型的精确计数，消息来源、附件、工具名与文件均不可用',
    }
  }

  /**
   * Turn/step figures from the host `sessionStats` projection — the only
   * statistics available without reading a log the size guard refused.
   * @param {any} record
   * @returns {Record<string, unknown>}
   */
  function projectionStats(record) {
    const cache = service('sessionProjectionCache')
    if (cache === undefined || typeof cache.cachedSnapshot !== 'function') return unavailable('宿主未提供会话投影缓存')
    try {
      const cached = cache.cachedSnapshot(record.header, ['sessionStats'])
      const values = plainObject(cached) ? cached.values : undefined
      const stats = plainObject(values) ? values.sessionStats : undefined
      if (!plainObject(stats) || finiteNumber(stats.turns) === null || finiteNumber(stats.steps) === null) {
        return unavailable('宿主投影未提供该会话的统计')
      }
      return {
        available: true,
        source: 'projection',
        turns: finiteNumber(stats.turns),
        steps: finiteNumber(stats.steps),
        attachments: unavailable('投影不含附件计数'),
        note: '完整日志超过响应扫描上限，轮次/步骤来自宿主 sessionStats 投影；消息、工具与文件统计未读取',
      }
    } catch (error) {
      return unavailable('读取会话投影失败', errorMessage(error))
    }
  }

  /**
   * Lineage nodes with best-effort titles (cache only — no extra log reads).
   * @param {string} sessionId
   * @param {{ archive: { ids: Set<string> }, pinned: { ids: Set<string> }, agents: { bySession: Map<string, string> }, workspaces: { bySession: Map<string, any> } }} state
   * @returns {Promise<Record<string, unknown>>}
   */
  async function lineageOf(sessionId, state) {
    const sessionQuery = service('sessionQuery')
    if (typeof sessionQuery?.traceSession !== 'function') return unavailable('宿主未提供 sessionQuery.traceSession')
    let trace
    try {
      trace = await sessionQuery.traceSession(sessionId)
    } catch (error) {
      return unavailable('读取会话谱系失败', errorMessage(error))
    }
    if (!plainObject(trace)) return unavailable('会话谱系返回了非对象结果')

    /** @type {any[]} */
    const descendants = []
    /** @param {any[]} nodes @param {number} depth */
    const walk = (nodes, depth) => {
      for (const node of Array.isArray(nodes) ? nodes : []) {
        if (descendants.length >= LINEAGE_MAX) return
        const session = node?.session
        if (!plainObject(session?.header)) continue
        descendants.push({ session, depth })
        walk(node.descendants, depth + 1)
      }
    }
    walk(trace.descendants, 1)

    const related = [trace.target, ...(Array.isArray(trace.ancestors) ? trace.ancestors : []), ...descendants.map((entry) => entry.session)].filter((record) => plainObject(record?.header))
    // Lineage titles come from the cache only: tracing a tree must not read
    // every ancestor's log.
    const { index: titles } = readTitleIndex(related)
    /** @param {any} record @param {string} kind @param {number} depth */
    const node = (record, kind, depth) => {
      const header = record?.header
      const id = text(header?.id)
      const title = titles.get(id)
      const workspace = state.workspaces.bySession.get(id)
      return {
        id,
        title: title?.title ?? null,
        titleAvailable: title?.title != null,
        kind,
        depth,
        createdAt: finiteNumber(header?.createdAt),
        origin: header?.origin === 'subagent' ? 'subagent' : null,
        isSeeded: header?.isSeeded === true,
        parentSessionId: header?.parentSession === undefined ? null : String(header.parentSession),
        running: state.agents.bySession.get(id) ?? 'not-live',
        archived: state.archive.ids.has(id),
        pinned: state.pinned.ids.has(id),
        workspace: workspace === undefined ? null : { id: workspace.id, title: workspace.title },
      }
    }
    const parents = (Array.isArray(trace.ancestors) ? trace.ancestors : []).map((record) => node(record, 'ancestor', 0))
    const children = descendants.map((entry) =>
      node(entry.session, entry.session.header?.origin === 'subagent' ? 'subagent' : entry.session.header?.isSeeded === true ? 'fork' : 'child', entry.depth),
    )
    const truncated = descendants.length >= LINEAGE_MAX
    return {
      available: true,
      complete: trace.complete === true,
      root: trace.complete === true ? node(trace.root, 'root', 0) : null,
      unresolvedParentId: trace.complete === true ? null : text(trace.unresolvedParentId) || null,
      target: node(trace.target, 'target', 0),
      parents,
      children,
      truncated,
      counts: {
        parents: parents.length,
        children: children.length,
        forks: children.filter((entry) => entry.kind === 'fork').length,
        subagents: children.filter((entry) => entry.kind === 'subagent').length,
      },
      note: '谱系来自宿主 traceSession（父链 + 后代树）；宿主未提供“被其他对话查看或召回”的跨会话引用索引',
    }
  }

  /**
   * `sessions.detail` — bounded per-session statistics and lineage.
   * @param {unknown} params
   * @returns {Promise<Record<string, unknown>>}
   */
  async function detail(params) {
    const p = util.paramsObject(params)
    const sessionId = util.strParam(p, 'sessionId', { max: 512 }).trim()
    if (sessionId.length === 0) throw errors.badRequest('参数 sessionId 不能为空')

    let resolved = await corpusSnapshot(false)
    let record = resolved.value.records.find((candidate) => text(candidate.header.id) === sessionId)
    if (record === undefined) {
      // A session created after the snapshot was taken must not become a 404.
      resolved = await corpusSnapshot(true)
      record = resolved.value.records.find((candidate) => text(candidate.header.id) === sessionId)
    }
    if (record === undefined) throw errors.notFound(`找不到会话：${sessionId}`)

    const archive = archiveState()
    const pinned = pinnedState()
    const workspaces = workspaceState()
    const agents = agentState()
    const artifact = (await persistenceStat(sessionId)) ?? { sizeBytes: null, eventCount: null }
    // The title comes from the same snapshot the listing reads: a log-only title
    // is filled by the background fold and shows up on the next read, so one
    // detail request never pays for another full store scan.
    const title = resolved.value.titles.get(sessionId) ?? { title: null, updatedAt: finiteNumber(record.header.createdAt) ?? 0, updatedAtSource: 'created' }
    const workspace = workspaces.bySession.get(sessionId)
    const session = {
      id: sessionId,
      title: title.title,
      titleAvailable: title.title !== null,
      createdAt: finiteNumber(record.header.createdAt),
      updatedAt: title.updatedAt,
      updatedAtSource: title.updatedAtSource,
      sizeBytes: artifact.sizeBytes,
      eventCount: artifact.eventCount,
      formatStatus: text(record.formatStatus) || null,
      cwd: text(record.header.cwd) || null,
      workspace: workspace === undefined ? null : { id: workspace.id, title: workspace.title },
      archived: archive.ids.has(sessionId),
      pinned: pinned.ids.has(sessionId),
      running: agents.bySession.get(sessionId) ?? 'not-live',
      agentStatusAvailable: agents.available,
      live: record.live === true,
      persisted: record.persisted === true,
      origin: record.header.origin === 'subagent' ? 'subagent' : null,
      parentSessionId: record.header.parentSession === undefined ? null : String(record.header.parentSession),
      isSeeded: record.header.isSeeded === true,
      delegationDepth: finiteNumber(record.header.delegationDepth),
    }

    const result = {
      available: true,
      session,
      stats: unavailable('尚未读取会话事件'),
      toolUsage: unavailable('尚未读取会话事件'),
      web: unavailable('尚未读取会话事件'),
      files: unavailable('尚未读取会话事件'),
      lineage: await lineageOf(sessionId, { archive, pinned, agents, workspaces }),
      references: unavailable('宿主未提供跨会话引用索引（“被其他对话查看或召回”）'),
      eventScan: { available: false, reason: '尚未读取会话事件' },
      caveats: [
        '工具使用分布、网络记录与产出文件由真实 tool/call 事件推导；bash/终端内写入以及 office 生成的文件不在列表内',
        '产出文件按工具名（write/edit/apply_patch/str_replace_editor）与参数路径识别，apply_patch 解析补丁内目标行',
      ],
      generatedAt: new Date().toISOString(),
    }

    const tooLarge = artifact.sizeBytes !== null && artifact.sizeBytes > DETAIL_MAX_LOG_BYTES
    if (tooLarge) {
      result.stats = projectionStats(record)
      result.eventScan = unavailable(
        `会话日志 ${util.formatBytes(artifact.sizeBytes)} 超过 ${util.formatBytes(DETAIL_MAX_LOG_BYTES)} 的单次扫描上限，未读取完整事件`,
        '可改用宿主自带会话视图查看该会话',
      )
      result.caveats.push('日志过大：统计来自宿主投影，工具/网络/文件明细未读取')
      return result
    }

    const sessionQuery = service('sessionQuery')
    if (typeof sessionQuery?.readSession !== 'function') {
      result.stats = unavailable('宿主未提供 sessionQuery.readSession')
      result.eventScan = unavailable('宿主未提供 sessionQuery.readSession')
      return result
    }
    let snapshot
    try {
      snapshot = await sessionQuery.readSession(sessionId)
    } catch (error) {
      result.stats = await countsFromListEvents(sessionId)
      result.eventScan = unavailable('读取会话完整日志失败', errorMessage(error))
      return result
    }
    const events = Array.isArray(snapshot?.events) ? snapshot.events : []
    const analysis = analyzeEvents(events)
    const inherited = finiteNumber(snapshot?.inheritedEventCount) ?? 0
    result.stats = {
      available: true,
      source: 'events',
      turns: analysis.turns,
      steps: analysis.steps,
      userMessages: analysis.userMessages,
      humanUserMessages: analysis.humanUserMessages,
      injectedUserMessages: analysis.injectedUserMessages,
      replies: analysis.replies,
      interruptedReplies: analysis.interruptedReplies,
      toolCalls: analysis.toolCalls,
      toolResults: analysis.toolResults,
      toolErrors: analysis.toolErrors,
      attachments: analysis.attachments,
    }
    result.toolUsage = {
      available: true,
      items: analysis.toolUsage,
      total: analysis.toolUsage.length,
      truncated: analysis.toolUsageTruncated,
    }
    result.web = {
      available: true,
      items: analysis.web,
      truncated: analysis.webTruncated,
      note: '按工具名（web_fetch/web_search）或参数中的 http(s) URL 识别；仅含前 50 条',
    }
    result.files = {
      available: true,
      items: analysis.files,
      truncated: analysis.filesTruncated,
      note: '仅列出可确认写入路径的工具调用；仅含前 200 条',
    }
    result.eventScan = {
      available: true,
      eventCount: events.length,
      inheritedEventCount: inherited,
      scanned: analysis.scanned,
      truncated: analysis.truncated,
      bound: EVENTS_SCAN_MAX,
    }
    return result
  }

  /**
   * `sessions.trace` — lineage only, for the inline detail lineage tab.
   * @param {unknown} params
   */
  async function trace(params) {
    const p = util.paramsObject(params)
    const sessionId = util.strParam(p, 'sessionId', { max: 512 }).trim()
    if (sessionId.length === 0) throw errors.badRequest('参数 sessionId 不能为空')
    const archive = archiveState()
    const pinned = pinnedState()
    const agents = agentState()
    const workspaces = workspaceState()
    return {
      available: true,
      sessionId,
      lineage: await lineageOf(sessionId, { archive, pinned, agents, workspaces }),
      references: unavailable('宿主未提供跨会话引用索引（“被其他对话查看或召回”）'),
      generatedAt: new Date().toISOString(),
    }
  }

  /* ----------------------------------------------------------------------- */
  /* Summary + probe                                                         */
  /* ----------------------------------------------------------------------- */

  /**
   * `sessions.summary` — small counts for Overview/Diagnostics and the page
   * banner. It reads the same cached corpus snapshot as `sessions.list`, so a
   * page that requests both pays for one store scan.
   */
  async function summary() {
    const archive = archiveState()
    const pinned = pinnedState()
    const workspaces = workspaceState()
    const agents = agentState()
    const fullText = await fullTextState()
    let records = []
    let sessionsReason = ''
    /** @type {{ cached: boolean, ageMs: number } | undefined} */
    let snapshot
    try {
      const resolved = await corpusSnapshot(false)
      records = resolved.value.records
      snapshot = { cached: resolved.cached, ageMs: resolved.ageMs }
    } catch (error) {
      sessionsReason = errorMessage(error)
    }
    let running = 0
    let live = 0
    let persisted = 0
    let subagents = 0
    let forks = 0
    /** @type {Record<string, number>} */
    const perWorkspace = Object.create(null)
    for (const record of records) {
      const id = text(record.header.id)
      if (agents.bySession.get(id) === 'running') running += 1
      if (record.live === true) live += 1
      if (record.persisted === true) persisted += 1
      if (record.header.origin === 'subagent') subagents += 1
      if (record.header.isSeeded === true) forks += 1
      const workspace = workspaces.bySession.get(id)
      const key = workspace === undefined ? UNGROUPED : workspace.id
      perWorkspace[key] = (perWorkspace[key] ?? 0) + 1
    }
    /** @type {Record<string, unknown>} */
    const payload = {
      available: sessionsReason.length === 0,
      ...(sessionsReason.length === 0 ? {} : { reason: sessionsReason }),
      counts: {
        total: records.length,
        archived: archive.available ? archive.ids.size : null,
        pinned: pinned.available ? pinned.ids.size : null,
        running,
        live,
        persisted,
        subagents,
        forks,
        workspaces: workspaces.available ? workspaces.items.length : null,
        ungrouped: perWorkspace[UNGROUPED] ?? 0,
      },
      workspaceCounts: workspaces.available
        ? workspaces.items.map((workspace) => ({ id: workspace.id, title: workspace.title, count: perWorkspace[workspace.id] ?? 0 }))
        : [],
      search: {
        mode: fullText.available ? 'fulltext' : 'title-id',
        fulltext: { available: fullText.available, reason: fullText.reason, code: fullText.code },
      },
      archive: {
        available: archive.available,
        reason: archive.reason,
        batchSize: ARCHIVE_BATCH_SIZE,
        stopActivitySupported: true,
      },
      delete: {
        available: false,
        reason: '宿主未提供删除会话的公开能力（SessionPersistence 只有 create/open/flush/stat/list，远程会话接口无 delete）',
        hint: '请使用宿主自带的会话管理入口；本页只提供归档',
      },
      running: { source: 'agents', available: agents.available, reason: agents.reason, note: 'not-live 表示该会话不在本进程内存中，不能据此断定它绝对没有运行' },
      sources: {
        sessionQuery: typeof service('sessionQuery') === 'object' && service('sessionQuery') !== null,
        workspaceRegistry: workspaces.available || archive.available,
        agents: agents.available,
        sessionProjectionCache: service('sessionProjectionCache') !== undefined,
      },
      generatedAt: new Date().toISOString(),
    }
    if (snapshot === undefined) return payload
    return withCacheMeta({ value: payload, cached: snapshot.cached, ageMs: snapshot.ageMs })
  }

  /** Static module self-description, reported by `/health` and the Overview page. */
  function probe() {
    const sessionQuery = service('sessionQuery')
    if (typeof sessionQuery?.listSessions !== 'function') return { state: 'BLOCKED', detail: '宿主未提供 sessionQuery.listSessions' }
    /** @type {string[]} */
    const missing = []
    const registry = service('workspaceRegistry')
    if (registry === undefined || typeof registry.list !== 'function' || !Array.isArray(registry?.archivedSessionIds)) {
      missing.push('workspaceRegistry（归档状态与工作区分组）')
    }
    const agents = service('agents')
    if (agents === undefined || typeof agents.list !== 'function') missing.push('agents（运行中状态）')
    if (missing.length > 0) return { state: 'PARTIAL', detail: `缺少能力：${missing.join('、')}` }
    return { state: 'FULL', detail: '' }
  }

  /**
   * Activation hook: warm the corpus snapshot and the full-text capability probe
   * off the request path, so the first page load pays neither the store scan nor
   * the search backend's first call. Fail-soft — a failed warm-up leaves the
   * cache cold and the first request simply reads it.
   */
  function init() {
    scheduleWarmup(() => corpusSnapshot(false).then(() => undefined, (error) => {
      core.log?.warn?.(`sessions: corpus prewarm failed: ${errorMessage(error)}`)
    }))
    scheduleWarmup(() => {
      // An absent service would cache "not supported" for the whole probe
      // lifetime, so only probe when the host actually exposes it.
      if (service('sessionQuery') === undefined) return
      return fullTextState().then(() => undefined, () => undefined)
    })
  }

  return {
    id: 'sessions',
    title: 'nav.sessions',
    order: 30,
    requires: ['sessionQuery'],
    probe,
    init,
    /** Observable cache handles: the host listing and its persistence facts. */
    caches: { corpus: corpusCache, persistence: persistenceCache },
    methods: {
      'sessions.list': (params) => list(params),
      'sessions.detail': (params) => detail(params),
      'sessions.archive': (params, context) => mutate(params, context, 'archive'),
      'sessions.unarchive': (params, context) => mutate(params, context, 'unarchive'),
      'sessions.trace': (params) => trace(params),
      'sessions.summary': () => summary(),
    },
  }
}
