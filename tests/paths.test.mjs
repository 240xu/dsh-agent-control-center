/**
 * The path fence is the only gate in front of every filesystem read/write, so its
 * containment rules are tested directly: lexical and resolved spellings, symlinked
 * roots (this checkout lives behind one), escapes through symlinks, and denies.
 */
import assert from 'node:assert/strict'
import { mkdir, realpath, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { createPathFence, isInside } from '../lib/core/paths.js'
import { forbidden } from '../lib/core/errors.js'
import { makeTempHome } from './helpers.mjs'

test('paths: isInside is a strict prefix check on resolved paths', () => {
  assert.equal(isInside('/a/b', '/a/b'), true)
  assert.equal(isInside('/a/b', '/a/b/c'), true)
  assert.equal(isInside('/a/b', '/a/bc'), false)
  assert.equal(isInside('/a/b', '/a'), false)
})

test('paths: reads outside the roots and denied paths are refused', async (t) => {
  const home = await makeTempHome(t)
  const root = path.join(home, 'root')
  await mkdir(root, { recursive: true })
  await writeFile(path.join(root, 'AGENTS.md'), 'x\n')
  const fence = createPathFence({
    readRoots: [root],
    writeRoots: [root],
    deny: (absolute) => (absolute.includes('blocked') ? '该路径属于宿主凭据/密钥' : null),
  })
  await assert.rejects(() => fence.resolveRead(path.join(home, 'elsewhere.md')), /不在允许范围内/)
  const blocked = path.join(root, 'blocked.md')
  await writeFile(blocked, 'x\n')
  await assert.rejects(() => fence.resolveRead(blocked), /宿主凭据/)
  await assert.rejects(() => fence.resolveRead(''), /路径为空/)
  await assert.rejects(() => fence.resolveRead('with\0nul'), /非法字符/)
  await assert.rejects(() => fence.resolveWrite(path.join(root, 'other.md'), new Set()), /不在允许写入的清单内/)
})


test('paths: a root that is a symlink still admits its subtree', async (t) => {
  // This checkout lives behind a symlink, so a lexical root vs resolved target
  // comparison used to reject every file under such a root.
  const home = await makeTempHome(t)
  const realDir = path.join(home, 'real-root')
  const linkedDir = path.join(home, 'linked-root')
  await mkdir(realDir, { recursive: true })
  const file = path.join(realDir, 'AGENTS.md')
  await writeFile(file, 'hello\n')
  await symlink(realDir, linkedDir, 'dir')

  const fence = createPathFence({ readRoots: [linkedDir], writeRoots: [linkedDir] })
  const viaLink = await fence.resolveRead(path.join(linkedDir, 'AGENTS.md'))
  assert.equal(viaLink.absolute, await realpath(file))
  const viaReal = await fence.resolveRead(file)
  assert.equal(viaReal.absolute, await realpath(file))

  // A symlink inside the root that points outside must still be rejected.
  const outside = path.join(home, 'outside')
  await mkdir(outside, { recursive: true })
  const secret = path.join(outside, 'secret.md')
  await writeFile(secret, 'x\n')
  await symlink(secret, path.join(realDir, 'escape.md'))
  await assert.rejects(() => fence.resolveRead(path.join(linkedDir, 'escape.md')), /不在允许范围内/)
})
