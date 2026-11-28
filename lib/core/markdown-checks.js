/**
 * Deterministic Markdown/instruction-file checks for the AGENTS.md editor.
 *
 * Two result classes are kept strictly apart (PROMPT-FINAL 模块 A §A.2):
 * - `deterministic`: reproducible, locatable, no judgement involved. These are
 *   errors/warnings a user can act on without reviewing prose.
 * - `analysis`: heuristic (currently only suspected contradictory rule pairs),
 *   always worded "疑似冲突，请人工确认" and never reported as an error.
 *
 * No filesystem access happens here: path existence is decided by the caller,
 * which supplies the tokens worth probing (see {@link findPathReferences}).
 * @module dsh-agent-control-center/core/markdown-checks
 */
import { createHash } from 'node:crypto'
import { splitLines } from './diff.js'

/** Rule ids, in reporting order. */
export const RULES = Object.freeze({
  emptyFile: 'empty-file',
  bom: 'bom',
  mixedEol: 'mixed-eol',
  unclosedFence: 'unclosed-fence',
  headingJump: 'heading-jump',
  duplicateHeading: 'duplicate-heading',
  emptySection: 'empty-section',
  duplicateRuleLine: 'duplicate-rule-line',
  suspectedConflict: 'suspected-conflict',
  overBudget: 'over-budget',
  missingLocalPath: 'missing-local-path',
})

/** Rules whose result is a heuristic suggestion rather than a fact. */
export const ANALYSIS_RULES = Object.freeze(new Set([RULES.suspectedConflict]))

/** Opposing word pairs that can express contradictory instructions. */
const OPPOSITE_PAIRS = Object.freeze([
  ['always', 'never'],
  ['must', 'must not'],
  ['required', 'forbidden'],
  ['必须', '禁止'],
  ['总是', '绝不'],
  ['allow', 'deny'],
  ['创建', '删除'],
])

/** Words dropped before comparing the remaining tokens of two rule lines. */
const STOPWORDS = Object.freeze(new Set([
  'a', 'an', 'the', 'to', 'of', 'in', 'on', 'for', 'and', 'or', 'is', 'are', 'be', 'been', 'being',
  'this', 'that', 'these', 'those', 'it', 'its', 'with', 'from', 'as', 'at', 'by', 'when', 'while',
  'you', 'your', 'we', 'our', 'do', 'does', 'did', 'not', 'no', 'if', 'then', 'than', 'so', 'but',
  'should', 'may', 'can', 'will', 'would', 'shall', 'always', 'never', 'must', 'required', 'forbidden',
  'allow', 'deny', 'use', 'using', 'any', 'all', 'each', 'every', 'only', 'also', 'into', 'out',
  '的', '了', '和', '与', '或', '在', '是', '要', '请', '不要', '必须', '禁止', '总是', '绝不',
  '一律', '所有', '任何', '可以', '不能', '需要', '应该', '并', '且', '时', '后', '前',
]))

/** Verbs that commonly open an imperative instruction line in English. */
const IMPERATIVE_VERBS = Object.freeze(new Set([
  'add', 'avoid', 'build', 'call', 'change', 'check', 'commit', 'create', 'delete', 'do', 'ensure',
  'follow', 'keep', 'make', 'never', 'prefer', 'push', 'read', 'remove', 'run', 'set', 'stick',
  'test', 'update', 'use', 'verify', 'write',
]))

/** Leading words that make a Chinese line imperative. */
const IMPERATIVE_LEAD_INS = Object.freeze(['必须', '禁止', '总是', '绝不', '不要', '请', '务必', '不得'])

/** Multipliers that make a rule line absolute; used only for the density hint. */
const ABSOLUTE_WORDS = Object.freeze([
  'always', 'never', 'must', 'required', 'forbidden', '必须', '禁止', '总是', '绝不', '不得', '务必',
])

/**
 * Count newline styles in one text.
 * @param {string} text
 * @returns {{
 *   eol: 'lf' | 'crlf' | 'mixed' | 'none',
 *   lf: number,
 *   crlf: number,
 *   loneCr: number,
 *   endsWithNewline: boolean,
 *   firstMixedLine: number | null,
 *   lastMixedLine: number | null,
 * }}
 */
export function analyzeNewlines(text) {
  const source = typeof text === 'string' ? text : ''
  const crlfMatches = source.match(/\r\n/g)
  const crlf = crlfMatches === null ? 0 : crlfMatches.length
  const lfMatches = source.match(/(?<!\r)\n/g)
  const lf = lfMatches === null ? 0 : lfMatches.length
  const loneCrMatches = source.match(/\r(?!\n)/g)
  const loneCr = loneCrMatches === null ? 0 : loneCrMatches.length
  /** @type {'lf' | 'crlf' | 'mixed' | 'none'} */
  let eol = 'none'
  if (crlf > 0 && lf === 0 && loneCr === 0) eol = 'crlf'
  else if (lf > 0 && crlf === 0 && loneCr === 0) eol = 'lf'
  else if (crlf + lf + loneCr > 0) eol = 'mixed'

  // Locate the first line whose terminator disagrees with the dominant style so
  // the report can point at a range instead of the whole file.
  let firstMixedLine = null
  let lastMixedLine = null
  if (eol === 'mixed') {
    const dominant = crlf > lf ? 'crlf' : 'lf'
    let line = 1
    let previousStyle = null
    let current = ''
    for (let index = 0; index < source.length; index += 1) {
      const character = source[index]
      current += character
      if (character !== '\n' && character !== '\r') continue
      if (character === '\r' && source[index + 1] === '\n') {
        current += '\n'
        index += 1
      }
      const style = current.endsWith('\r\n') ? 'crlf' : current.endsWith('\r') ? 'cr' : 'lf'
      if (previousStyle === null) previousStyle = style
      if (style !== dominant) {
        if (firstMixedLine === null) firstMixedLine = line
        lastMixedLine = line
      }
      current = ''
      line += 1
    }
  }

  return {
    eol,
    lf,
    crlf,
    loneCr,
    endsWithNewline: /(?:\r\n|\n|\r)$/.test(source),
    firstMixedLine,
    lastMixedLine,
  }
}

/**
 * Whether a decoded text starts with a UTF-8 byte-order mark.
 * @param {Uint8Array | Buffer} bytes
 * @returns {boolean}
 */
export function hasUtf8Bom(bytes) {
  return bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
}

/**
 * Count characters and lines for the editor header.
 * @param {string} text
 * @returns {{ lineCount: number, charCount: number }}
 */
export function textSize(text) {
  const source = typeof text === 'string' ? text : ''
  const { lines } = splitLines(source)
  return { lineCount: lines.length, charCount: [...source].length }
}

/**
 * Classify every line as inside a fenced code block (fence delimiters included)
 * and detect the dangling opening fence.
 * @param {string[]} lines
 * @returns {{ inside: boolean[], unclosed: { line: number, marker: string } | null }}
 */
export function scanFences(lines) {
  const inside = new Array(lines.length).fill(false)
  /** @type {{ line: number, marker: string, char: string, length: number } | null} */
  let open = null
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(lines[index])
    if (open === null) {
      if (match !== null && !(match[1][0] === '`' && match[2].includes('`'))) {
        open = { line: index + 1, marker: match[1], char: match[1][0], length: match[1].length }
        inside[index] = true
      }
      continue
    }
    inside[index] = true
    if (match !== null && match[1][0] === open.char && match[1].length >= open.length && match[2].trim().length === 0) {
      open = null
    }
  }
  return {
    inside,
    unclosed: open === null ? null : { line: open.line, marker: open.marker },
  }
}

/**
 * Parse ATX headings outside fenced code.
 * @param {string[]} lines
 * @param {boolean[]} insideFence
 * @returns {Array<{ line: number, level: number, text: string, normalized: string }>}
 */
export function parseHeadings(lines, insideFence) {
  const headings = []
  for (let index = 0; index < lines.length; index += 1) {
    if (insideFence[index]) continue
    const match = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/.exec(lines[index])
    if (match === null) continue
    const raw = match[2] ?? ''
    // Strip an optional closing sequence of #s (CommonMark allows it).
    const text = raw.replace(/[ \t]+#+[ \t]*$/, '').trim()
    headings.push({
      line: index + 1,
      level: match[1].length,
      text,
      normalized: normalizeInline(text),
    })
  }
  return headings
}

/**
 * Collapse whitespace runs and lowercase for comparison.
 * @param {string} value
 * @returns {string}
 */
export function normalizeInline(value) {
  return String(value).replace(/\s+/g, ' ').trim().toLowerCase()
}

/**
 * Normalized identity of one rule line (blank lines and headings excluded).
 * Only whitespace is normalized: stripping punctuation here would merge
 * genuinely different lines that differ only by a path separator or an em dash.
 * @param {string} value
 * @returns {string}
 */
export function normalizeRuleLine(value) {
  return normalizeInline(value)
}

/**
 * Whether a heading section holds no content until the next same-or-higher heading.
 * @param {string[]} lines
 * @param {boolean[]} insideFence
 * @param {number} index - 0-based index of the heading line
 * @param {number} level
 * @returns {boolean}
 */
function sectionIsEmpty(lines, insideFence, index, level) {
  for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
    if (lines[cursor].trim().length === 0) continue
    if (insideFence[cursor]) return false
    const match = /^ {0,3}(#{1,6})(?:[ \t]+|$)/.exec(lines[cursor])
    if (match !== null) return match[1].length <= level
    return false
  }
  return true
}

/**
 * Whether a line reads as an imperative rule statement.
 *
 * The English side uses a closed verb list because a POS tagger is out of
 * scope; that keeps the analysis reproducible instead of model-dependent.
 * @param {string} line
 * @returns {boolean}
 */
export function isImperativeLine(line) {
  const trimmed = line.trim()
  if (trimmed.length === 0) return false
  if (/\b(MUST|SHOULD|NEVER|ALWAYS|REQUIRED|FORBIDDEN)\b/.test(trimmed)) return true
  if (IMPERATIVE_LEAD_INS.some((lead) => trimmed.startsWith(lead))) return true
  if (/^[-*+]\s+/.test(trimmed) || /^\d+[.)]\s+/.test(trimmed)) return true
  const firstWord = /^[A-Za-z]+/.exec(trimmed)
  if (firstWord !== null) {
    const lowered = firstWord[0].toLowerCase()
    if (IMPERATIVE_VERBS.has(lowered)) return true
    if (ABSOLUTE_WORDS.includes(lowered)) return true
  }
  // Chinese imperative often carries the absolute word after the verb
  // ("提交前必须运行测试"), so containment is the reproducible approximation.
  return ABSOLUTE_WORDS.some((word) => /[^\x00-\x7f]/.test(word) && trimmed.includes(word))
}

/**
 * Token set used for Jaccard similarity: Latin words plus CJK bigrams.
 * @param {string} value
 * @returns {Set<string>}
 */
export function similarityTokens(value) {
  const tokens = new Set()
  const lowered = String(value).toLowerCase()
  for (const word of lowered.match(/[a-z][a-z0-9_.:/-]{1,}/g) ?? []) {
    if (!STOPWORDS.has(word)) tokens.add(word)
  }
  const cjk = lowered.replace(/[^\u3400-\u9fff]+/g, ' ')
  for (const run of cjk.split(' ')) {
    if (run.length === 0) continue
    if (run.length === 1) tokens.add(run)
    for (let index = 0; index + 1 < run.length; index += 1) tokens.add(run.slice(index, index + 2))
  }
  for (const stop of STOPWORDS) {
    if (/[^\x00-\x7f]/.test(stop)) tokens.delete(stop)
  }
  return tokens
}

/**
 * Jaccard similarity of two token sets; 0 when either side is empty.
 * @param {Set<string>} left
 * @param {Set<string>} right
 * @returns {number}
 */
export function jaccard(left, right) {
  if (left.size === 0 || right.size === 0) return 0
  let intersection = 0
  for (const token of left) if (right.has(token)) intersection += 1
  const union = left.size + right.size - intersection
  return union === 0 ? 0 : intersection / union
}

/**
 * Concrete objects mentioned by a line: backticked spans and path-like tokens.
 * Two lines that name the same object are compared with the looser threshold.
 * @param {string} line
 * @returns {string[]}
 */
export function mentionedObjects(line) {
  const objects = new Set()
  for (const match of line.matchAll(/`([^`]{1,120})`/g)) objects.add(match[1].trim().toLowerCase())
  for (const match of line.matchAll(/(?:^|\s)(\.{0,2}\/[A-Za-z0-9_@./-]{1,120}|[A-Za-z0-9_@-]+\/[A-Za-z0-9_@./-]{1,120})/g)) {
    objects.add(match[1].toLowerCase())
  }
  for (const match of line.matchAll(/\b[A-Za-z0-9_@-]+\.(?:md|json|ya?ml|js|mjs|ts|py|sh|toml|txt)\b/gi)) {
    objects.add(match[0].toLowerCase())
  }
  return [...objects]
}

/**
 * Detect suspected contradictory rule pairs, per PROMPT-FINAL 模块 A §A.2:
 * opposite-word pairs, imperative lines only, Jaccard >= 0.5 (0.3 when both
 * lines name the same concrete object), fixed wording, never an error.
 * @param {string[]} lines
 * @param {boolean[]} insideFence
 * @param {{ threshold?: number, sameObjectThreshold?: number, maxPairs?: number, maxIssues?: number }} [options]
 * @returns {Array<Record<string, unknown>>}
 */
export function findSuspectedConflicts(lines, insideFence, options = {}) {
  const threshold = options.threshold ?? 0.5
  const sameObjectThreshold = options.sameObjectThreshold ?? 0.3
  const maxPairs = Math.max(1, Math.trunc(options.maxPairs ?? 20_000))
  const maxIssues = Math.max(1, Math.trunc(options.maxIssues ?? 50))

  /** @type {Array<{ line: number, text: string, tokens: Set<string>, objects: string[] }>} */
  const candidates = []
  for (let index = 0; index < lines.length; index += 1) {
    if (insideFence[index]) continue
    const text = lines[index].trim()
    if (text.length < 4 || text.startsWith('#')) continue
    if (!isImperativeLine(text)) continue
    candidates.push({ line: index + 1, text, tokens: similarityTokens(text), objects: mentionedObjects(text) })
  }

  const issues = []
  let pairs = 0
  for (let left = 0; left < candidates.length; left += 1) {
    for (let right = left + 1; right < candidates.length; right += 1) {
      if (pairs >= maxPairs || issues.length >= maxIssues) return issues
      pairs += 1
      const a = candidates[left]
      const b = candidates[right]
      const pair = findOppositePair(a.text, b.text)
      if (pair === null) continue
      const sameObject = a.objects.some((object) => b.objects.includes(object))
      const similarity = jaccard(a.tokens, b.tokens)
      const limit = sameObject ? sameObjectThreshold : threshold
      if (similarity < limit) continue
      issues.push({
        line: a.line,
        lineEnd: b.line,
        type: RULES.suspectedConflict,
        severity: 'warn',
        category: 'analysis',
        reason: `疑似冲突，请人工确认：第 ${a.line} 行与第 ${b.line} 行使用对立词（${pair.left} / ${pair.right}），内容相似度 ${similarity.toFixed(2)}（阈值 ${limit}）`,
        fix: '确认两行是否真的互斥；若都要保留，请写清适用条件与优先级',
        detail: {
          left: { line: a.line, text: a.text.slice(0, 160) },
          right: { line: b.line, text: b.text.slice(0, 160) },
          similarity: Number(similarity.toFixed(3)),
          threshold: limit,
          sameObject,
        },
      })
    }
  }
  return issues
}

/**
 * Find the opposite-word pair expressed across two lines, if any.
 * @param {string} leftText
 * @param {string} rightText
 * @returns {{ left: string, right: string } | null}
 */
function findOppositePair(leftText, rightText) {
  const left = leftText.toLowerCase()
  const right = rightText.toLowerCase()
  for (const [first, second] of OPPOSITE_PAIRS) {
    const a = first.toLowerCase()
    const b = second.toLowerCase()
    if (containsWord(left, a) && containsWord(right, b)) return { left: first, right: second }
    if (containsWord(left, b) && containsWord(right, a)) return { left: second, right: first }
  }
  return null
}

/**
 * Whole-word (Latin) or plain substring (CJK) containment.
 * @param {string} haystack
 * @param {string} needle
 * @returns {boolean}
 */
function containsWord(haystack, needle) {
  if (/^[a-z ]+$/.test(needle)) {
    const pattern = new RegExp(`(?:^|[^a-z])${needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:[^a-z]|$)`)
    return pattern.test(haystack)
  }
  return haystack.includes(needle)
}

/**
 * Local path references worth probing for existence.
 * @param {string[]} lines
 * @param {boolean[]} insideFence
 * @returns {Array<{ line: number, token: string }>}
 */
export function findPathReferences(lines, insideFence) {
  const found = []
  const seen = new Set()
  for (let index = 0; index < lines.length; index += 1) {
    if (insideFence[index]) continue
    const line = lines[index]
    const pattern = /(?:^|[\s([{`'"（【:：])((?:\.{1,2}\/[A-Za-z0-9_@.+-][A-Za-z0-9_@./+-]*)|(?:[A-Za-z0-9_@-]+\/)[A-Za-z0-9_@./+-]*\.(?:md|mjs|cjs|js|jsx|ts|tsx|json|ya?ml|toml|py|sh|rs|go|java|txt|css|html))(?=$|[\s)\]}`'"）】,，。;；:：])/g
    for (const match of line.matchAll(pattern)) {
      const token = match[1].replace(/[.,;:]+$/, '')
      if (token.length === 0 || token.includes('<') || token.includes('>') || token.includes('*') || token.includes('$')) continue
      if (token.endsWith('/')) continue
      const key = `${index + 1}\u0000${token}`
      if (seen.has(key)) continue
      seen.add(key)
      found.push({ line: index + 1, token })
    }
  }
  return found
}

/**
 * Count absolute-wording occurrences; exposed as a pure statistic.
 * @param {string} text
 * @returns {number}
 */
export function countAbsoluteWording(text) {
  const lowered = String(text).toLowerCase()
  let count = 0
  for (const word of ABSOLUTE_WORDS) {
    if (/[^\x00-\x7f]/.test(word)) {
      count += lowered.split(word).length - 1
    } else {
      const pattern = new RegExp(`(?:^|[^a-z])${word}(?:[^a-z]|$)`, 'g')
      count += (lowered.match(pattern) ?? []).length
    }
  }
  return count
}

/**
 * Stable identifier for one issue, so a user can ignore it and the ignore
 * survives a page reload. Line numbers participate, so editing above an
 * ignored issue surfaces it again rather than hiding an unrelated finding.
 * @param {string} filePath
 * @param {string} type
 * @param {number} line
 * @param {string} [anchor]
 * @returns {string}
 */
export function issueFingerprint(filePath, type, line, anchor = '') {
  const seed = `${filePath}\u0000${type}\u0000${line}\u0000${anchor.slice(0, 80)}`
  // Non-cryptographic is not acceptable for a stable id; reuse node crypto.
  return sha256Hex(seed).slice(0, 16)
}

/** @param {string} input @returns {string} */
function sha256Hex(input) {
  return createHash('sha256').update(input, 'utf8').digest('hex')
}

/**
 * Run every deterministic check for one instruction file.
 * @param {{ filePath: string, text: string, bytes: Uint8Array | Buffer, analysis?: ReturnType<typeof analyzeNewlines> }} input
 * @returns {Array<Record<string, unknown>>}
 */
export function runDeterministicChecks(input) {
  const { filePath, text } = input
  const analysis = input.analysis ?? analyzeNewlines(text)
  const { lines } = splitLines(text)
  const { inside, unclosed } = scanFences(lines)
  const headings = parseHeadings(lines, inside)
  const issues = []
  const push = (issue) => issues.push({ ...issue, category: 'deterministic' })

  if (text.trim().length === 0) {
    push({
      line: 1,
      type: RULES.emptyFile,
      severity: 'error',
      reason: lines.length === 0 ? '文件为空（0 字节）' : '文件只有空白字符，等价于空文件',
      fix: '写入实际规则内容，或删除该文件以免占用指令链预算',
    })
  }
  if (hasUtf8Bom(input.bytes)) {
    push({
      line: 1,
      type: RULES.bom,
      severity: 'warn',
      reason: '文件包含 UTF-8 BOM（EF BB BF），BOM 会被当作内容',
      fix: '以「无 BOM 的 UTF-8」重新保存（编辑器保存时我会自动保留原状态，去 BOM 需显式操作）',
    })
  }
  if (analysis.eol === 'mixed') {
    const from = analysis.firstMixedLine ?? 1
    const to = analysis.lastMixedLine ?? from
    push({
      line: from,
      lineEnd: to,
      type: RULES.mixedEol,
      severity: 'warn',
      reason: `换行风格混用：CRLF ${analysis.crlf} 处、LF ${analysis.lf} 处${analysis.loneCr > 0 ? `、孤立 CR ${analysis.loneCr} 处` : ''}（第 ${from}${to === from ? '' : `–${to}`} 行与全文主风格不一致）`,
      fix: '统一为一种换行风格；保存时会按文件原有主风格落盘，但混用状态不会被自动改写',
    })
  }
  if (unclosed !== null) {
    push({
      line: unclosed.line,
      type: RULES.unclosedFence,
      severity: 'error',
      reason: `代码围栏未闭合（第 ${unclosed.line} 行的 ${unclosed.marker} 没有配对闭合），后续内容会被吞进代码块`,
      fix: '在该代码块末尾补一行闭合围栏（同类字符、长度不短于开启行）',
    })
  }

  let previousHeading = null
  for (const heading of headings) {
    if (previousHeading !== null && heading.level > previousHeading.level + 1) {
      push({
        line: heading.line,
        type: RULES.headingJump,
        severity: 'warn',
        reason: `标题层级跳跃：第 ${previousHeading.line} 行是 H${previousHeading.level}「${previousHeading.text}」，第 ${heading.line} 行直接是 H${heading.level}「${heading.text}」`,
        fix: `补上 H${previousHeading.level + 1} 中间层级，或把该标题改为 H${previousHeading.level + 1}/H${previousHeading.level}`,
      })
    }
    previousHeading = heading
  }

  const firstHeadingByKey = new Map()
  for (const heading of headings) {
    const key = `${heading.level}:${heading.normalized}`
    const first = firstHeadingByKey.get(key)
    if (first === undefined) {
      firstHeadingByKey.set(key, heading)
      continue
    }
    push({
      line: heading.line,
      type: RULES.duplicateHeading,
      severity: 'warn',
      reason: `重复标题：与第 ${first.line} 行同为 H${heading.level}「${heading.text}」（归一化空白后相同）`,
      fix: '合并两节内容，或把后一个标题改成有区分度的名字',
    })
  }

  for (const heading of headings) {
    if (!sectionIsEmpty(lines, inside, heading.line - 1, heading.level)) continue
    push({
      line: heading.line,
      type: RULES.emptySection,
      severity: 'info',
      reason: `空章节：「${heading.text}」下没有任何内容直到下一个同级或更高级标题`,
      fix: '补写该节内容，或删掉这个标题',
    })
  }

  const firstByRuleLine = new Map()
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index]
    const trimmed = raw.trim()
    if (trimmed.length === 0 || inside[index]) continue
    if (/^ {0,3}#{1,6}(?:[ \t]|$)/.test(raw)) continue
    if (/^ {0,3}(?:`{3,}|~{3,})/.test(raw)) continue
    if (trimmed.startsWith('|') || /^[-*_:=\s]+$/.test(trimmed)) continue
    const normalized = normalizeRuleLine(trimmed)
    if (normalized.length < 8) continue
    const first = firstByRuleLine.get(normalized)
    if (first === undefined) {
      firstByRuleLine.set(normalized, { line: index + 1, text: trimmed })
      continue
    }
    push({
      line: index + 1,
      type: RULES.duplicateRuleLine,
      severity: 'warn',
      reason: `重复规则行：与第 ${first.line} 行在归并空白后完全相同（「${first.text.slice(0, 80)}」）`,
      fix: '删除重复行，或说明两处为何必须同时存在',
      detail: { firstLine: first.line, occurrences: [first.line, index + 1] },
    })
  }

  return issues
}

/**
 * Probe-free skeleton of the over-budget issue. The caller supplies the real
 * numbers once the whole chain has been measured.
 * @param {{ line: number, chainBytes: number, maxBytes: number, overBy: number, chainLabel: string }} input
 * @returns {Record<string, unknown>}
 */
export function overBudgetIssue(input) {
  return {
    line: input.line,
    type: RULES.overBudget,
    severity: 'error',
    category: 'deterministic',
    reason: `${input.chainLabel}字节数 ${input.chainBytes} 超过宿主预算 ${input.maxBytes}（超出 ${input.overBy} 字节）`,
    fix: '精简较宽泛（更靠上层）的文件，或提高宿主 dsh-agent-instructions 的 maxBytes；否则宿主会省略较宽的文件或截断最具体的文件',
    detail: { chainBytes: input.chainBytes, maxBytes: input.maxBytes, overBy: input.overBy },
  }
}

/**
 * Build an issue for one referenced local path that does not exist.
 * @param {{ line: number, token: string, resolvedPath: string }} input
 * @returns {Record<string, unknown>}
 */
export function missingPathIssue(input) {
  return {
    line: input.line,
    type: RULES.missingLocalPath,
    severity: 'info',
    category: 'deterministic',
    reason: `引用的本地路径不存在：${input.token}（解析为 ${input.resolvedPath}）`,
    fix: '修正路径拼写，或删除这条引用',
    detail: { token: input.token, resolvedPath: input.resolvedPath },
  }
}

/**
 * Attach a fingerprint to every issue and drop ignored ones.
 * @param {Array<Record<string, unknown>>} issues
 * @param {string} filePath
 * @param {Record<string, unknown>} ignored - fingerprint -> record
 * @returns {Array<Record<string, unknown>>}
 */
export function fingerprintIssues(issues, filePath, ignored) {
  const out = []
  for (const issue of issues) {
    const line = typeof issue.line === 'number' ? issue.line : 1
    const fingerprint = issueFingerprint(filePath, String(issue.type), line, String(issue.reason ?? ''))
    const record = {
      ...issue,
      file: filePath,
      path: filePath,
      rule: issue.type,
      fingerprint,
      ignored: Object.prototype.hasOwnProperty.call(ignored, fingerprint),
    }
    out.push(record)
  }
  return out
}
