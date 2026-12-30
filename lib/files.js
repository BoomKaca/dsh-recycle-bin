/**
 * Filesystem safety primitives for recycle-bin cleanup.
 *
 * Responsibilities: classify paths with lstat, build stable ids and JSON-safe
 * fingerprints, re-verify a recorded confirmation against the live filesystem,
 * and delete only explicitly selected files or empty directories inside
 * recorded workspace roots. This module never persists entries, decides what
 * to offer, or manages shared-path policy; service.js owns workflow,
 * confirmation and shared-path decisions, and store.js owns durable records.
 *
 * Inputs are plain entry/candidate/task objects produced by service.js and
 * loaded from the store, plus live paths. Outputs are JSON-safe descriptors and
 * per-item result buckets ({ deletedFiles, deletedDirs, skipped, failed }).
 * The only side effects are unlink and non-recursive rmdir of the selected
 * paths themselves (and empty parents when pruning is enabled).
 *
 * Key invariants: deletion is non-recursive, never follows a link, rejects a
 * target whose lexical or real path escapes its root, rejects any intermediate
 * symlink or Windows junction, and only deletes when the live fingerprint still
 * matches the confirmed snapshot. Expected per-item failures are returned as
 * data (skipped/failed/needsReview); unexpected lstat/rmdir errors during
 * parent pruning propagate to the caller's per-item failure handling.
 *
 * Security/compatibility: realpath resolves the final location while a
 * component-wise lstat walk refuses links that could redirect it, so paths are
 * normalized to the resolved real path before deletion. Bigint stat fields are
 * stringified for JSON storage; Windows path ids and comparisons fold case.
 */
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, realpath, rmdir, unlink } from 'node:fs/promises'
import path from 'node:path'

const WINDOWS = process.platform === 'win32'

/**
 * Build a stable, collision-resistant id for one absolute path and kind.
 * Windows paths are lowercased first so the same target keeps one id.
 *
 * @param {string} kind Candidate kind ('file' or 'dir').
 * @param {string} absolutePath Resolved absolute path.
 * @returns {string} First 20 hex characters of the SHA-1 digest.
 */
export function candidateId(kind, absolutePath) {
  return createHash('sha1').update(`${kind}\0${WINDOWS ? absolutePath.toLowerCase() : absolutePath}`).digest('hex').slice(0, 20)
}

/**
 * Convert bigint lstat fields into an ordinary JSON-safe fingerprint.
 * Every field is stringified so persisted snapshots survive JSON round-trips
 * without losing precision; a missing field becomes "undefined" rather than
 * throwing.
 *
 * @param {import('node:fs').BigIntStats} stats Result of lstat with bigint.
 * @returns {{dev: string, ino: string, size: string, mtimeNs: string, ctimeNs: string, birthtimeNs: string, mode: string}}
 */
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

/**
 * Compare two fingerprints field by field. A missing fingerprint never
 * matches, and a difference in any field (including mode and ctime/birthtime)
 * counts as a change that requires re-confirmation.
 *
 * @param {object|undefined|null} a First fingerprint.
 * @param {object|undefined|null} b Second fingerprint.
 * @returns {boolean} True only when both exist and all seven fields are equal.
 */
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

/**
 * lstat a path without following links and classify it for cleanup decisions.
 * Links, special files and unreadable paths get no fingerprint so callers treat
 * them as protected; only regular files and directories are deletable kinds.
 *
 * @param {string} target Path to inspect.
 * @returns {Promise<{kind: 'symlink'|'file'|'dir'|'other'|'missing'|'unreadable', size: number, mtimeMs: number, fingerprint?: object, error?: string}>}
 *   ENOENT/ENOTDIR becomes 'missing'; any other lstat error becomes
 *   'unreadable' with the error code. Never rejects.
 */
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
 *
 * The lexical check alone is insufficient because a symlink or Windows
 * junction inside the root can point elsewhere; realpath alone is insufficient
 * because the lexical path used for the delete could still traverse a link.
 * Requiring both, plus lstat on each relative component (Node reports
 * junctions as symbolic links), ensures every traversed directory is a real
 * directory under the root. A target equal to the root itself is refused.
 *
 * @param {string} target Path to validate.
 * @param {string[]} roots Allowed workspace roots.
 * @returns {Promise<{path: string, root: string}|undefined>} Resolved real
 *   target and real root, or undefined when no root accepts the target. Never
 *   rejects: realpath/lstat failures just skip the root or component.
 */
export async function resolveSafeTarget(target, roots) {
  const resolvedTarget = path.resolve(target)
  for (const root of roots || []) {
    if (!root) continue
    const resolvedRoot = path.resolve(root)
    const relative = path.relative(resolvedRoot, resolvedTarget)
    // Refuse targets outside the root or equal to it before touching the disk.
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
    // Symlinks or junctions along the way can move the real target out of root.
    if (!realRelative || realRelative === '..' || realRelative.startsWith(`..${path.sep}`) || path.isAbsolute(realRelative)) continue
    const parts = relative.split(path.sep).filter(Boolean)
    let current = resolvedRoot
    let safe = true
    // Walk the lexical path one component at a time; any link/junction or
    // vanished component invalidates this root.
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

/**
 * Compare a live path with the snapshot the user confirmed. A selection made
 * later uses selectedFingerprint; otherwise the original preview fingerprint is
 * the reference. Links, special files and unreadable paths are always
 * protected, and a kind or fingerprint change is reported as changed.
 *
 * @param {object} candidate Stored candidate with path, kind and fingerprint(s).
 * @returns {Promise<{status: 'missing'|'protected'|'changed'|'available', current: object}>}
 *   Never rejects; inspectPath returns errors as data.
 */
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

/**
 * Purely lexical containment test: true only when child is strictly inside
 * parent after path.resolve, with no filesystem access and no symlink
 * resolution. Used to keep cleanup and pruning inside workspace boundaries.
 *
 * @param {string} parent Boundary directory.
 * @param {string} child Candidate path.
 * @returns {boolean} False when child equals parent or lies outside it.
 */
export function isWithin(parent, child) {
  const relative = path.relative(path.resolve(parent), path.resolve(child))
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) return false
  return true
}

/** Like isWithin but also accepts equal paths. */
function isInsideOrEqual(parent, child) {
  const relative = path.relative(path.resolve(parent), path.resolve(child))
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

/** Case-fold only on Windows, matching the platform's path semantics. */
function normalizeForCompare(value) {
  return WINDOWS ? value.toLowerCase() : value
}

/**
 * Remove only empty directories between a deleted file and its recorded session
 * directory. rmdir is non-recursive, so any directory still holding other
 * entries is left intact and stops the walk. Every removed directory is pushed
 * to removedDirs so callers can report and skip it later as already deleted.
 *
 * Both the lexical parent and its real path must remain inside the candidate
 * cwd, which prevents pruning through a link, junction or a path that resolves
 * outside the workspace. Missing cwd boundaries simply disable pruning.
 *
 * @param {string} filePath Lexical path of the file or directory just deleted.
 * @param {string[]} cwdCandidates Recorded workspace roots for this entry.
 * @param {string[]} removedDirs Output array mutated with each removed path.
 * @param {string} [resolvedFile] Real path of the deleted target, when known.
 * @returns {Promise<void>}
 * @throws {Error} Unexpected lstat/rmdir errors other than ENOENT/ENOTEMPTY/EEXIST
 *   propagate; unreadable or missing boundaries stop pruning silently.
 */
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
      // The deleted target must really be inside this cwd, and the lexical
      // parent must be too; either check failing means this cwd cannot prune.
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
        // Never rmdir a link or non-directory, and re-check the real path
        // before each removal.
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
          // A non-empty directory means another writer still owns the folder.
          if (error?.code === 'ENOTEMPTY' || error?.code === 'EEXIST') break
          throw error
        }
        current = path.dirname(current)
      }
      // The first cwd containing the deleted target owns the boundary; stop
      // even when the walk removed nothing.
      return
    } catch {
      // A missing or unresolvable workspace boundary simply disables pruning.
    }
  }
}

/** Normalize an unknown thrown value to a code or message string. */
function errorCode(error) {
  return error?.code || error?.message || String(error)
}

/**
 * Delete only paths explicitly selected and still identical to the confirmed
 * snapshot. The operation never recurses, never follows a link, and never
 * chases a file to a new location.
 *
 * Files are processed before directories so empties appear before parent
 * candidates are retried. Each item is re-checked against shared-path policy,
 * availability/fingerprint, and the real-path boundary immediately before its
 * own unlink/rmdir; a skipped or failed item is reported instead of throwing.
 * A directory is only removed when empty (ENOTEMPTY/EEXIST becomes 'nonempty'
 * skipped), and a directory already removed by parent pruning is not reported
 * as missing.
 *
 * @param {object} entry Stored preview/entry with roots, members and candidates.
 * @param {object} [options]
 * @param {(path: string) => boolean} [options.isShared] Returns true when
 *   another trash entry also selected the path; such items are skipped.
 * @param {boolean} [options.pruneEmptyDirs=true] Try rmdir on emptied parents
 *   after each deletion. A file stays deleted if pruning fails, which is
 *   recorded as skipped 'prune-failed'.
 * @returns {Promise<{deletedFiles: string[], deletedDirs: string[], skipped: object[], failed: object[]}>}
 *   Paths are the original lexical candidate paths; failed entries carry the
 *   reviewed fingerprint and cwds so the task can be retried.
 */
export async function cleanupSelection(entry, { isShared = () => false, pruneEmptyDirs = true } = {}) {
  const result = { deletedFiles: [], deletedDirs: [], skipped: [], failed: [] }
  // Workspace boundaries come from entry roots and every member cwd.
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
    // Links, special files and unreadable entries are never deleted.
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
          // The file itself is already gone; only report the failed folder
          // cleanup so the caller does not retry an already-deleted file.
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
      // Parent pruning may already have removed this directory and recorded it.
      if (!result.deletedDirs.includes(candidate.path)) {
        result.skipped.push({ path: candidate.path, kind: 'dir', reason: 'missing', reasonText: '文件夹已不存在。' })
      }
      continue
    }
    // A directory candidate that is now a link or another kind is protected.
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
      // rmdir only succeeds on an empty directory, so a failure here means
      // other content arrived or the folder cannot be removed.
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

/**
 * Retry one previously failed cleanup task without re-confirming unchanged
 * paths. The same safety checks as cleanupSelection apply: kind and fingerprint
 * must still match, the real path must stay inside a recorded root, and shared
 * paths are refused. A missing path resolves the task as skipped; a changed or
 * unsafe path returns the task as needsReview instead of throwing.
 *
 * @param {object} task Stored cleanup task with path, kind, fingerprint, roots,
 *   cwds and optional pruneEmptyDirs.
 * @param {object} [options]
 * @param {(path: string) => boolean} [options.isShared] Returns true when
 *   another trash entry also selected the path.
 * @returns {Promise<{result: {deletedFiles: string[], deletedDirs: string[], skipped: object[], failed: object[]}, resolved: boolean, task?: object}>}
 *   resolved is false when the task needs review or failed again, in which
 *   case task carries the updated status and error.
 */
export async function retryCleanupTask(task, { isShared = () => false } = {}) {
  const result = { deletedFiles: [], deletedDirs: [], skipped: [], failed: [] }
  // Accepted boundaries come from both the original roots and recorded cwds.
  const roots = [...new Set([...(task.roots || []), ...(task.cwds || [])].filter(Boolean))]
  const pruneEmptyDirs = task.pruneEmptyDirs !== false
  const current = await inspectPath(task.path)
  if (current.kind === 'missing') {
    result.skipped.push({ path: task.path, kind: task.kind, reason: 'missing', reasonText: '原位置已不存在。' })
    return { result, resolved: true }
  }
  // A changed kind or file fingerprint is never auto-deleted; ask the user.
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
  // Shared paths are refused even when the target itself is unchanged.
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
      // Pruning is optional and runs only after the target is deleted.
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
    // A still-non-empty directory is not a failure to retry; keep it on disk.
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

/** Re-export of node:fs constants for consumers that share this module. */
export const fsConstants = constants
