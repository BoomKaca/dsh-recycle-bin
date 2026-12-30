import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, realpath, rmdir, unlink } from 'node:fs/promises'
import path from 'node:path'

const WINDOWS = process.platform === 'win32'

/** Stable id for one absolute path and kind. */
export function candidateId(kind, absolutePath) {
  return createHash('sha1').update(`${kind}\0${WINDOWS ? absolutePath.toLowerCase() : absolutePath}`).digest('hex').slice(0, 20)
}

/** Convert a stored bigint stat into an ordinary JSON-safe fingerprint. */
export function fingerprintFromStats(stats) {
  return {
    dev: String(stats.dev),
    ino: String(stats.ino),
    size: String(stats.size),
    mtimeNs: String(stats.mtimeNs),
    ctimeNs: String(stats.ctimeNs),
    birthtimeNs: String(stats.birthtimeNs),
    mode: String(stats.mode),
  }
}

export function sameFingerprint(a, b) {
  if (!a || !b) return false
  return a.dev === b.dev
    && a.ino === b.ino
    && a.size === b.size
    && a.mtimeNs === b.mtimeNs
    && a.ctimeNs === b.ctimeNs
    && a.birthtimeNs === b.birthtimeNs
    && a.mode === b.mode
}

/** lstat a path without following links and classify it for cleanup decisions. */
export async function inspectPath(target) {
  try {
    const stats = await lstat(target, { bigint: true })
    if (stats.isSymbolicLink()) return { kind: 'symlink', size: 0, mtimeMs: 0 }
    if (stats.isFile()) {
      return {
        kind: 'file',
        size: Number(stats.size),
        mtimeMs: Number(stats.mtimeNs / 1000000n),
        fingerprint: fingerprintFromStats(stats),
      }
    }
    if (stats.isDirectory()) {
      return {
        kind: 'dir',
        size: 0,
        mtimeMs: Number(stats.mtimeNs / 1000000n),
        fingerprint: fingerprintFromStats(stats),
      }
    }
    return { kind: 'other', size: 0, mtimeMs: 0 }
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { kind: 'missing', size: 0, mtimeMs: 0 }
    return { kind: 'unreadable', size: 0, mtimeMs: 0, error: error?.code || error?.message || String(error) }
  }
}

/**
 * Resolve a target only when its lexical path and final real path both stay
 * inside a recorded workspace root and no intermediate component is a link or
 * junction. Deletion uses the returned real path instead of a lexical path
 * that could be redirected by a reparse point.
 */
export async function resolveSafeTarget(target, roots) {
  const resolvedTarget = path.resolve(target)
  for (const root of roots || []) {
    if (!root) continue
    const resolvedRoot = path.resolve(root)
    const relative = path.relative(resolvedRoot, resolvedTarget)
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue
    let realRoot
    let realTarget
    try {
      realRoot = await realpath(resolvedRoot)
      realTarget = await realpath(resolvedTarget)
    } catch {
      continue
    }
    const realRelative = path.relative(realRoot, realTarget)
    if (!realRelative || realRelative === '..' || realRelative.startsWith(`..${path.sep}`) || path.isAbsolute(realRelative)) continue
    const parts = relative.split(path.sep).filter(Boolean)
    let current = resolvedRoot
    let safe = true
    for (const part of parts) {
      current = path.join(current, part)
      let stats
      try {
        stats = await lstat(current)
      } catch {
        safe = false
        break
      }
      if (stats.isSymbolicLink()) {
        safe = false
        break
      }
    }
    if (safe) return { path: realTarget, root: realRoot }
  }
  return undefined
}

/** Compare a live path with the snapshot the user confirmed. */
export async function availabilityOf(candidate) {
  const current = await inspectPath(candidate.path)
  if (current.kind === 'missing') return { status: 'missing', current }
  if (current.kind === 'symlink' || current.kind === 'other' || current.kind === 'unreadable') {
    return { status: 'protected', current }
  }
  if (current.kind !== candidate.kind) return { status: 'changed', current }
  const expected = candidate.selected && candidate.selectedFingerprint
    ? candidate.selectedFingerprint
    : candidate.fingerprint
  if (!sameFingerprint(current.fingerprint, expected)) return { status: 'changed', current }
  return { status: 'available', current }
}

export function isWithin(parent, child) {
  const relative = path.relative(path.resolve(parent), path.resolve(child))
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) return false
  return true
}

function isInsideOrEqual(parent, child) {
  const relative = path.relative(path.resolve(parent), path.resolve(child))
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

function normalizeForCompare(value) {
  return WINDOWS ? value.toLowerCase() : value
}

/** Remove only empty directories between a deleted file and its recorded session directory. */
export async function pruneEmptyParents(filePath, cwdCandidates, removedDirs, resolvedFile) {
  const parent = path.dirname(filePath)
  let realFile = resolvedFile
  if (!realFile) {
    try {
      realFile = await realpath(filePath)
    } catch {
      return
    }
  }
  for (const cwd of cwdCandidates || []) {
    if (!cwd) continue
    try {
      const realCwd = await realpath(cwd)
      if (!isWithin(realCwd, realFile)) continue
      if (!isWithin(cwd, parent)) continue
      let current = parent
      while (isWithin(cwd, current)) {
        let stats
        try {
          stats = await lstat(current, { bigint: true })
        } catch (error) {
          if (error?.code === 'ENOENT') break
          throw error
        }
        if (stats.isSymbolicLink() || !stats.isDirectory()) break
        const realCurrent = await realpath(current)
        if (!isInsideOrEqual(realCwd, realCurrent)) break
        try {
          await rmdir(current)
          removedDirs.push(current)
        } catch (error) {
          if (error?.code === 'ENOENT') {
            current = path.dirname(current)
            continue
          }
          if (error?.code === 'ENOTEMPTY' || error?.code === 'EEXIST') break
          throw error
        }
        current = path.dirname(current)
      }
      return
    } catch {
      // A missing or unresolvable workspace boundary simply disables pruning.
    }
  }
}

function errorCode(error) {
  return error?.code || error?.message || String(error)
}

/**
 * Delete only paths explicitly selected and still identical to the confirmed
 * snapshot. The operation never recurses, never follows a link, and never
 * chases a file to a new location.
 */
export async function cleanupSelection(entry, { isShared = () => false, pruneEmptyDirs = true } = {}) {
  const result = { deletedFiles: [], deletedDirs: [], skipped: [], failed: [] }
  const cwds = [...new Set([...(entry.roots || []), ...(entry.members || []).map((member) => member.cwd)].filter(Boolean))]
  const files = entry.candidates.filter((candidate) => candidate.selected && candidate.kind === 'file')
  const dirs = entry.candidates.filter((candidate) => candidate.selected && candidate.kind === 'dir')

  for (const candidate of files) {
    if (isShared(candidate.path)) {
      result.skipped.push({ path: candidate.path, kind: 'file', reason: 'shared', reasonText: '另一个回收站条目也选择了这个文件。' })
      continue
    }
    const availability = await availabilityOf(candidate)
    if (availability.status === 'missing') {
      result.skipped.push({ path: candidate.path, kind: 'file', reason: 'missing', reasonText: '原位置已不存在，可能已被移动或删除。' })
      continue
    }
    if (availability.status === 'protected') {
      result.skipped.push({ path: candidate.path, kind: 'file', reason: 'protected', reasonText: '无法删除：它现在是链接、特殊文件，或无法读取。' })
      continue
    }
    if (availability.status !== 'available') {
      result.skipped.push({ path: candidate.path, kind: 'file', reason: 'changed', reasonText: '文件有变化，未自动删除。' })
      result.failed.push({
        path: candidate.path,
        kind: 'file',
        status: 'needsReview',
        error: '文件或文件夹与确认时不同，需要重新确认后再删除。',
        fingerprint: candidate.selectedFingerprint,
        cwds,
      })
      continue
    }
    const safeTarget = await resolveSafeTarget(candidate.path, cwds)
    if (!safeTarget) {
      result.skipped.push({ path: candidate.path, kind: 'file', reason: 'unsafe', reasonText: '原路径不在允许的工作区内，或经过了链接、联接点，未删除。' })
      continue
    }
    try {
      const resolvedFile = safeTarget.path
      await unlink(resolvedFile)
      result.deletedFiles.push(candidate.path)
      if (pruneEmptyDirs) {
        try {
          await pruneEmptyParents(candidate.path, cwds, result.deletedDirs, resolvedFile)
        } catch (error) {
          result.skipped.push({ path: path.dirname(candidate.path), kind: 'dir', reason: 'prune-failed', reasonText: `文件已删除，但空文件夹未能移除：${errorCode(error)}` })
        }
      }
    } catch (error) {
      const reason = errorCode(error)
      result.failed.push({
        path: candidate.path,
        kind: 'file',
        status: 'failed',
        error: reason,
        fingerprint: candidate.selectedFingerprint,
        cwds,
      })
    }
  }

  for (const candidate of dirs) {
    if (isShared(candidate.path)) {
      result.skipped.push({ path: candidate.path, kind: 'dir', reason: 'shared', reasonText: '另一个回收站条目也选择了这个文件夹。' })
      continue
    }
    const current = await inspectPath(candidate.path)
    if (current.kind === 'missing') {
      if (!result.deletedDirs.includes(candidate.path)) {
        result.skipped.push({ path: candidate.path, kind: 'dir', reason: 'missing', reasonText: '文件夹已不存在。' })
      }
      continue
    }
    if (current.kind === 'symlink' || current.kind !== 'dir') {
      result.skipped.push({ path: candidate.path, kind: 'dir', reason: 'protected', reasonText: '无法删除：它现在是链接或特殊文件，或无法读取。' })
      continue
    }
    const safeTarget = await resolveSafeTarget(candidate.path, cwds)
    if (!safeTarget) {
      result.skipped.push({ path: candidate.path, kind: 'dir', reason: 'unsafe', reasonText: '原路径不在允许的工作区内，或经过了链接、联接点，未删除。' })
      continue
    }
    try {
      const resolvedDir = safeTarget.path
      await rmdir(resolvedDir)
      result.deletedDirs.push(candidate.path)
      if (pruneEmptyDirs) await pruneEmptyParents(candidate.path, cwds, result.deletedDirs, resolvedDir)
    } catch (error) {
      const reason = errorCode(error)
      if (reason === 'ENOTEMPTY' || reason === 'EEXIST') {
        result.skipped.push({ path: candidate.path, kind: 'dir', reason: 'nonempty', reasonText: '文件夹中仍有其他内容，已保留。' })
      } else {
        result.failed.push({
          path: candidate.path,
          kind: 'dir',
          status: 'failed',
          error: reason,
          fingerprint: candidate.selectedFingerprint,
          cwds,
        })
      }
    }
  }
  return result
}

export async function retryCleanupTask(task, { isShared = () => false } = {}) {
  const result = { deletedFiles: [], deletedDirs: [], skipped: [], failed: [] }
  const roots = [...new Set([...(task.roots || []), ...(task.cwds || [])].filter(Boolean))]
  const pruneEmptyDirs = task.pruneEmptyDirs !== false
  const current = await inspectPath(task.path)
  if (current.kind === 'missing') {
    result.skipped.push({ path: task.path, kind: task.kind, reason: 'missing', reasonText: '原位置已不存在。' })
    return { result, resolved: true }
  }
  if (current.kind === 'symlink' || current.kind === 'other' || current.kind === 'unreadable' || current.kind !== task.kind) {
    return {
      result,
      resolved: false,
      task: { ...task, status: 'needsReview', error: '原位置的文件或文件夹有变化，请重新确认。' },
    }
  }
  if (task.kind === 'file' && !sameFingerprint(current.fingerprint, task.fingerprint)) {
    return {
      result,
      resolved: false,
      task: { ...task, status: 'needsReview', error: '文件有变化，请重新确认。' },
    }
  }
  const safeTarget = await resolveSafeTarget(task.path, roots)
  if (!safeTarget) {
    return {
      result,
      resolved: false,
      task: { ...task, status: 'needsReview', error: '原路径不在允许的工作区内，或经过了链接、联接点，请重新确认' },
    }
  }
  if (isShared(task.path)) {
    result.skipped.push({ path: task.path, kind: task.kind, reason: 'shared', reasonText: '另一个回收站条目也选择了这个文件或文件夹，需先处理另一个条目。' })
    return {
      result,
      resolved: false,
      task: { ...task, status: 'failed', error: '另一个回收站条目也选择了这个文件或文件夹，需先处理另一个条目。' },
    }
  }
  try {
    if (task.kind === 'file') {
      const resolvedFile = safeTarget.path
      await unlink(resolvedFile)
      result.deletedFiles.push(task.path)
      if (pruneEmptyDirs) await pruneEmptyParents(task.path, task.cwds || [], result.deletedDirs, resolvedFile)
    } else {
      const resolvedDir = safeTarget.path
      await rmdir(resolvedDir)
      result.deletedDirs.push(task.path)
      if (pruneEmptyDirs) await pruneEmptyParents(task.path, task.cwds || [], result.deletedDirs, resolvedDir)
    }
    return { result, resolved: true }
  } catch (error) {
    const reason = errorCode(error)
    if (task.kind === 'dir' && (reason === 'ENOTEMPTY' || reason === 'EEXIST')) {
      result.skipped.push({ path: task.path, kind: 'dir', reason: 'nonempty', reasonText: '文件夹中仍有其他内容。' })
      return { result, resolved: true }
    }
    return {
      result,
      resolved: false,
      task: { ...task, status: 'failed', error: reason },
    }
  }
}

export const fsConstants = constants
