/**
 * Line-level text comparison for the AGENTS.md editor: a bounded exact LCS over
 * the differing middle of two files plus a unified-diff formatter. Bounded so a
 * pathological pair of huge files degrades to a coarse (still truthful) hunk
 * instead of allocating an unbounded matrix.
 * @module dsh-agent-control-center/core/diff
 */

/** Largest `middleA * middleB` product for which the exact LCS table is built. */
const MAX_LCS_CELLS = 4_000_000
/** Context lines included around every change in unified output. */
const DEFAULT_CONTEXT = 3
/** Guard against emitting a single enormous diff payload to the browser. */
const MAX_DIFF_LINES = 20_000

/**
 * Split text into lines without inventing a phantom empty last line.
 * @param {string} text
 * @returns {{ lines: string[], endsWithNewline: boolean }}
 */
export function splitLines(text) {
  const source = typeof text === 'string' ? text : ''
  if (source.length === 0) return { lines: [], endsWithNewline: false }
  const endsWithNewline = /(?:\r\n|\n|\r)$/.test(source)
  const lines = source.split(/\r\n|\n|\r/)
  if (endsWithNewline) lines.pop()
  return { lines, endsWithNewline }
}

/**
 * One run of equal / deleted / inserted lines. `aStart`/`bStart` are 0-based
 * indexes into the before/after line arrays.
 * @typedef {{ type: 'equal' | 'delete' | 'insert', aStart: number, bStart: number, count: number }} DiffOp
 */

/**
 * Longest common subsequence length table for two line arrays.
 * @param {string[]} left
 * @param {string[]} right
 * @returns {Uint32Array}
 */
function lcsTable(left, right) {
  const rows = left.length + 1
  const columns = right.length + 1
  const table = new Uint32Array(rows * columns)
  for (let row = left.length - 1; row >= 0; row -= 1) {
    const rowBase = row * columns
    const nextBase = (row + 1) * columns
    for (let column = right.length - 1; column >= 0; column -= 1) {
      table[rowBase + column] =
        left[row] === right[column]
          ? table[nextBase + column + 1] + 1
          : Math.max(table[nextBase + column], table[rowBase + column + 1])
    }
  }
  return table
}

/**
 * Append one run to the operation list, merging with an adjacent same-type run.
 * @param {DiffOp[]} ops
 * @param {DiffOp['type']} type
 * @param {number} aStart
 * @param {number} bStart
 * @param {number} count
 */
function pushOp(ops, type, aStart, bStart, count) {
  if (count <= 0) return
  const last = ops[ops.length - 1]
  if (last !== undefined && last.type === type) {
    const aEnd = last.type === 'insert' ? last.aStart : last.aStart + last.count
    const bEnd = last.type === 'delete' ? last.bStart : last.bStart + last.count
    if (aEnd === aStart && bEnd === bStart) {
      last.count += count
      return
    }
  }
  ops.push({ type, aStart, bStart, count })
}

/**
 * Compare two line arrays.
 *
 * The exact LCS covers only the differing middle after trimming the common
 * prefix and suffix, so a one-line edit stays a one-line diff and a huge
 * unrelated pair falls back to a single replacement run.
 * @param {string[]} left
 * @param {string[]} right
 * @returns {{ ops: DiffOp[], exact: boolean }}
 */
export function diffLineArrays(left, right) {
  /** @type {DiffOp[]} */
  const ops = []
  let prefix = 0
  while (prefix < left.length && prefix < right.length && left[prefix] === right[prefix]) prefix += 1
  if (prefix > 0) pushOp(ops, 'equal', 0, 0, prefix)

  let leftEnd = left.length
  let rightEnd = right.length
  while (leftEnd > prefix && rightEnd > prefix && left[leftEnd - 1] === right[rightEnd - 1]) {
    leftEnd -= 1
    rightEnd -= 1
  }
  const middleLeft = left.slice(prefix, leftEnd)
  const middleRight = right.slice(prefix, rightEnd)

  if (middleLeft.length === 0 && middleRight.length === 0) {
    pushOp(ops, 'equal', leftEnd, rightEnd, left.length - leftEnd)
    return { ops, exact: true }
  }

  let exact = true
  if (middleLeft.length === 0) {
    pushOp(ops, 'insert', prefix, prefix, middleRight.length)
  } else if (middleRight.length === 0) {
    pushOp(ops, 'delete', prefix, prefix, middleLeft.length)
  } else if (middleLeft.length * middleRight.length > MAX_LCS_CELLS) {
    pushOp(ops, 'delete', prefix, prefix, middleLeft.length)
    pushOp(ops, 'insert', leftEnd, prefix, middleRight.length)
    exact = false
  } else {
    const table = lcsTable(middleLeft, middleRight)
    const columns = middleRight.length + 1
    let a = 0
    let b = 0
    while (a < middleLeft.length && b < middleRight.length) {
      if (middleLeft[a] === middleRight[b]) {
        pushOp(ops, 'equal', prefix + a, prefix + b, 1)
        a += 1
        b += 1
      } else if (table[(a + 1) * columns + b] >= table[a * columns + b + 1]) {
        pushOp(ops, 'delete', prefix + a, prefix + b, 1)
        a += 1
      } else {
        pushOp(ops, 'insert', prefix + a, prefix + b, 1)
        b += 1
      }
    }
    if (a < middleLeft.length) pushOp(ops, 'delete', prefix + a, prefix + b, middleLeft.length - a)
    if (b < middleRight.length) pushOp(ops, 'insert', prefix + a, prefix + b, middleRight.length - b)
  }

  pushOp(ops, 'equal', leftEnd, rightEnd, left.length - leftEnd)
  return { ops, exact }
}

/**
 * Count added and removed lines without materialising diff text.
 * @param {DiffOp[]} ops
 * @returns {{ added: number, removed: number }}
 */
export function diffStats(ops) {
  let added = 0
  let removed = 0
  for (const op of ops) {
    if (op.type === 'insert') added += op.count
    else if (op.type === 'delete') removed += op.count
  }
  return { added, removed }
}

/**
 * Flatten operations into prefixed lines for unified rendering.
 * @param {DiffOp[]} ops
 * @param {string[]} left
 * @param {string[]} right
 * @returns {Array<{ kind: ' ' | '-' | '+', a: number, b: number, text: string }>}
 */
function flattenOps(ops, left, right) {
  const flat = []
  for (const op of ops) {
    for (let offset = 0; offset < op.count; offset += 1) {
      if (op.type === 'equal') flat.push({ kind: ' ', a: op.aStart + offset, b: op.bStart + offset, text: left[op.aStart + offset] ?? '' })
      else if (op.type === 'delete') flat.push({ kind: '-', a: op.aStart + offset, b: op.bStart, text: left[op.aStart + offset] ?? '' })
      else flat.push({ kind: '+', a: op.aStart, b: op.bStart + offset, text: right[op.bStart + offset] ?? '' })
    }
  }
  return flat
}

/**
 * Build a unified diff between two texts.
 * @param {string} beforeText
 * @param {string} afterText
 * @param {{ context?: number, maxLines?: number, fromLabel?: string, toLabel?: string }} [options]
 * @returns {{
 *   text: string,
 *   added: number,
 *   removed: number,
 *   hunkCount: number,
 *   truncated: boolean,
 *   exact: boolean,
 * }}
 */
export function unifiedDiff(beforeText, afterText, options = {}) {
  const context = Math.max(0, Math.trunc(options.context ?? DEFAULT_CONTEXT))
  const maxLines = Math.max(1, Math.trunc(options.maxLines ?? MAX_DIFF_LINES))
  const before = splitLines(beforeText)
  const after = splitLines(afterText)
  const { ops, exact } = diffLineArrays(before.lines, after.lines)
  const stats = diffStats(ops)
  const flat = flattenOps(ops, before.lines, after.lines)

  /** @type {Array<[number, number]>} */
  const groups = []
  let groupStart = -1
  let groupEnd = -1
  for (let index = 0; index < flat.length; index += 1) {
    if (flat[index].kind === ' ') continue
    if (groupStart < 0) {
      groupStart = index
      groupEnd = index
      continue
    }
    if (index - groupEnd <= context * 2 + 1) {
      groupEnd = index
    } else {
      groups.push([groupStart, groupEnd])
      groupStart = index
      groupEnd = index
    }
  }
  if (groupStart >= 0) groups.push([groupStart, groupEnd])

  const out = [`--- ${options.fromLabel ?? 'before'}`, `+++ ${options.toLabel ?? 'after'}`]
  let truncated = false
  for (const [start, end] of groups) {
    const from = Math.max(0, start - context)
    const to = Math.min(flat.length, end + context + 1)
    const slice = flat.slice(from, to)
    let aCount = 0
    let bCount = 0
    for (const line of slice) {
      if (line.kind !== '+') aCount += 1
      if (line.kind !== '-') bCount += 1
    }
    const aStart = slice[0].a + 1
    const bStart = slice[0].b + 1
    if (out.length >= maxLines) {
      truncated = true
      break
    }
    out.push(`@@ -${aStart},${aCount} +${bStart},${bCount} @@`)
    for (const line of slice) {
      if (out.length >= maxLines) {
        truncated = true
        break
      }
      out.push(`${line.kind}${line.text}`)
    }
    if (truncated) break
  }
  if (groups.length === 0) out.push('(无差异)')
  if (before.endsWithNewline !== after.endsWithNewline) {
    out.push(`\\ 末尾换行不同：before=${before.endsWithNewline ? '有' : '无'} after=${after.endsWithNewline ? '有' : '无'}`)
  }
  return { text: out.join('\n'), added: stats.added, removed: stats.removed, hunkCount: groups.length, truncated, exact }
}
