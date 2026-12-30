/**
 * Per-turn workspace observer for runtime file discovery.
 *
 * Inputs: session id, workspace cwd and fs.watch callbacks; outputs: batched
 * `onBatch(sessionId, { cwd, paths, at })` calls into the plugin's durable
 * captures. The watcher only observes local directories under the Session's
 * working directory; it does not read file contents or call the network, and
 * index.js forwards the DSH Session events that start and finish each turn.
 *
 * Invariants: at most one active watcher per session id; a watcher exists only
 * while a turn is active (or during the short settle window after turn/end);
 * dependency/VCS/dsh directory names are filtered, case-insensitively on
 * Windows; symlinks and special files are ignored, and only regular files or
 * empty directories are reported. Watcher startup failures disable watching
 * for that session rather than failing the turn.
 *
 * Compatibility: recursive non-persistent fs.watch is best-effort and
 * platform-dependent; events may be missed or duplicated, so captures are a
 * supplement to explicit evidence, not a correctness guarantee.
 */
import { lstatSync, watch as fsWatch } from 'node:fs'
import path from 'node:path'

const WINDOWS = process.platform === 'win32'
// Dependency, VCS and DSH data trees are never candidate sources. Any matching
// path segment is skipped; on Windows the comparison is case-insensitive so
// `Node_Modules` or `.GIT` cannot bypass the filter on a case-insensitive volume.
const EXCLUDED = new Set(['.git', '.hg', '.svn', 'node_modules', '.venv', 'venv', '__pycache__', '.dsh'])

function isExcluded(target) {
  return target.split(/[\\/]+/).some((part) => EXCLUDED.has(WINDOWS ? part.toLowerCase() : part))
}

/**
 * Lightweight per-turn workspace observer. It watches only the Session's
 * working directory while a turn is active, filters dependency/VCS folders,
 * and batches newly observed paths into the plugin's durable captures.
 *
 * @param {object} options
 * @param {(sessionId: string, payload: { cwd: string, paths: string[], at: number }) => unknown} options.onBatch Receives each flushed batch; a returned promise is observed only for error logging.
 * @param {{ warn?: (message: string) => void }} [options.logger]
 * @param {Function} [options.watchImpl] fs.watch-compatible implementation, injectable for tests.
 * @param {Function} [options.statSync] lstatSync-compatible implementation, injectable for tests.
 * @param {number} [options.flushMs] Debounce before a partial batch is flushed (default 280ms).
 * @param {number} [options.settleMs] Grace period after turn/end before the final flush and close (default 650ms).
 */
export class WorkspaceWatchRegistry {
  constructor({ onBatch, logger = console, watchImpl = fsWatch, statSync = lstatSync, flushMs = 280, settleMs = 650 } = {}) {
    this.onBatch = onBatch
    this.logger = logger
    this.watchImpl = watchImpl
    this.statSync = statSync
    this.flushMs = flushMs
    this.settleMs = settleMs
    this.sessions = new Map()
    // Warn once per distinct failure code so missing/failed watchers cannot
    // flood the host log.
    this.warnings = new Set()
  }

  /**
   * Start (or keep) the watcher for an active turn. Starting the same session
   * with the same cwd cancels a pending finish and reuses the watcher; a new
   * cwd flushes and replaces the old watcher. No-op when `cwd` is empty.
   *
   * @param {string} sessionId
   * @param {string} cwd
   * @returns {void}
   * @remarks A thrown watch error is logged once per code and removes only this session's watcher.
   */
  start(sessionId, cwd) {
    if (!cwd) return
    const existing = this.sessions.get(sessionId)
    if (existing) {
      if (existing.cwd === cwd) {
        // A repeated turn/start (or activation during the settle window) must
        // not tear down the live watcher; just cancel the pending close.
        if (existing.finishTimer) {
          clearTimeout(existing.finishTimer)
          existing.finishTimer = undefined
        }
        return
      }
      // Flush pending paths against the old cwd before switching so they are
      // not attributed to the new working directory.
      this.flush(sessionId)
      this.close(sessionId)
    }
    const state = { cwd, pending: new Set(), flushTimer: undefined, finishTimer: undefined, watcher: undefined }
    this.sessions.set(sessionId, state)
    try {
      // Non-persistent so watching never keeps the host process alive.
      state.watcher = this.watchImpl(cwd, { recursive: true, persistent: false }, (_eventType, filename) => {
        this._observe(sessionId, filename)
      })
      state.watcher.on?.('error', (error) => {
        const code = error?.code || error?.message || 'watch-error'
        if (!this.warnings.has(code)) {
          this.warnings.add(code)
          this.logger.warn?.(`[chat-recycle-bin] workspace watcher stopped: ${code}`)
        }
        // The OS watch is usually gone; keep what was collected, then drop
        // only this session's watcher.
        this.flush(sessionId)
        this.close(sessionId)
      })
    } catch (error) {
      const code = error?.code || error?.message || 'watch-unavailable'
      if (!this.warnings.has(code)) {
        this.warnings.add(code)
        this.logger.warn?.(`[chat-recycle-bin] cannot watch workspace: ${code}`)
      }
      this.sessions.delete(sessionId)
    }
  }

  /**
   * Follow a workspace-root change for an already watched session. Flushes and
   * closes the old watcher, then starts one for the new cwd. No-op when the
   * session is not watched, `cwd` is empty, or `cwd` is unchanged.
   *
   * @param {string} sessionId
   * @param {string} cwd
   * @returns {void}
   */
  updateCwd(sessionId, cwd) {
    const state = this.sessions.get(sessionId)
    if (!state || !cwd || state.cwd === cwd) return
    this.flush(sessionId)
    this.close(sessionId)
    this.start(sessionId, cwd)
  }

  /**
   * Filter one fs.watch notification and queue the resolved path for the next
   * batch. Event names are relative to the watched cwd and may arrive as
   * Buffers; missing, vanished, linked or special entries are dropped.
   *
   * @param {string} sessionId
   * @param {string | Buffer} filename
   * @returns {void}
   */
  _observe(sessionId, filename) {
    const state = this.sessions.get(sessionId)
    if (!state || !filename) return
    const target = path.resolve(state.cwd, filename.toString())
    // Filter before touching the filesystem so dependency churn costs no stat.
    if (isExcluded(target)) return
    let stats
    try {
      // lstat (not stat) so links are detected and skipped instead of followed
      // to targets outside the workspace.
      stats = this.statSync(target, { throwIfNoEntry: false })
    } catch {
      return
    }
    // Only regular files and directories can become candidates.
    if (!stats || stats.isSymbolicLink?.()) return
    if (!stats.isFile?.() && !stats.isDirectory?.()) return
    // Empty folders are useful candidates; non-empty directories are pruned
    // later only after selected files inside them are removed.
    if (stats.isDirectory?.()) {
      try {
        const fs = requireStatFs()
        // A directory that still has children is not reported as a whole;
        // unreadable directories are dropped rather than guessed about.
        if (fs.readdirSync(target).length > 0) return
      } catch {
        return
      }
    }
    state.pending.add(target)
    // Bound an unbounded burst: flush at 80 pending paths instead of waiting
    // for the debounce timer.
    if (state.pending.size >= 80) {
      this.flush(sessionId)
      return
    }
    if (!state.flushTimer) {
      // Debounce within the turn so one script writing many files produces
      // fewer durable state saves. unref'd so it cannot keep the host alive.
      state.flushTimer = setTimeout(() => {
        state.flushTimer = undefined
        this.flush(sessionId)
      }, this.flushMs)
      state.flushTimer.unref?.()
    }
  }

  /**
   * Deliver and clear the session's pending paths as one batch. Cancels the
   * debounce timer and is a no-op when nothing is pending.
   *
   * @param {string} sessionId
   * @returns {void}
   * @remarks `onBatch` may return a promise; synchronous throws and rejections are logged and never propagated.
   */
  flush(sessionId) {
    const state = this.sessions.get(sessionId)
    if (!state) return
    if (state.flushTimer) {
      clearTimeout(state.flushTimer)
      state.flushTimer = undefined
    }
    if (state.pending.size === 0) return
    const paths = [...state.pending]
    // Copy and clear before invoking onBatch so re-entrant events queue for
    // the next batch and a throwing callback cannot replay the same paths.
    state.pending.clear()
    try {
      const result = this.onBatch(sessionId, { cwd: state.cwd, paths, at: Date.now() })
      Promise.resolve(result).catch((error) => {
        this.logger.warn?.(`[chat-recycle-bin] watcher capture failed: ${error?.message || error}`)
      })
    } catch (error) {
      this.logger.warn?.(`[chat-recycle-bin] watcher capture failed: ${error?.message || error}`)
    }
  }

  /**
   * Mark a turn as ended. Waits `settleMs` before the final flush and close so
   * filesystem events for the just-finished turn still arrive and are
   * captured. Calling finish again restarts the settle timer.
   *
   * @param {string} sessionId
   * @returns {void}
   */
  finish(sessionId) {
    const state = this.sessions.get(sessionId)
    if (!state) return
    if (state.finishTimer) clearTimeout(state.finishTimer)
    state.finishTimer = setTimeout(() => {
      state.finishTimer = undefined
      // Final flush first, then drop the watcher and session state.
      this.flush(sessionId)
      this.close(sessionId)
    }, this.settleMs)
    state.finishTimer.unref?.()
  }

  /**
   * Stop one session's watcher immediately, cancelling both timers and deleting
   * the session state. Pending paths are NOT flushed here; callers that need
   * them must call `flush()` first. Watcher close errors are ignored because
   * the handle may already be closed by the OS.
   *
   * @param {string} sessionId
   * @returns {void}
   */
  close(sessionId) {
    const state = this.sessions.get(sessionId)
    if (!state) return
    if (state.flushTimer) clearTimeout(state.flushTimer)
    if (state.finishTimer) clearTimeout(state.finishTimer)
    try { state.watcher?.close?.() } catch { /* already closed */ }
    this.sessions.delete(sessionId)
  }

  /**
   * Flush every watched session and close all watchers. Idempotent; index.js
   * wires this to the plugin context's disposal so unplugging the plugin does
   * not leave OS watchers behind.
   *
   * @returns {Promise<void>} Resolves after all batches have been handed to `onBatch` (not necessarily persisted).
   */
  async dispose() {
    for (const id of [...this.sessions.keys()]) {
      this.flush(id)
      this.close(id)
    }
  }
}

let fsPromises
function requireStatFs() {
  if (!fsPromises) {
    // A synchronous directory check is only needed for directory events, so
    // the builtin is resolved on first use.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    fsPromises = process.getBuiltinModule('node:fs')
  }
  return fsPromises
}
