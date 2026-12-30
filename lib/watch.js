import { lstatSync, watch as fsWatch } from 'node:fs'
import path from 'node:path'

const WINDOWS = process.platform === 'win32'
const EXCLUDED = new Set(['.git', '.hg', '.svn', 'node_modules', '.venv', 'venv', '__pycache__', '.dsh'])

function isExcluded(target) {
  return target.split(/[\\/]+/).some((part) => EXCLUDED.has(WINDOWS ? part.toLowerCase() : part))
}

/**
 * Lightweight per-turn workspace observer. It watches only the Session's
 * working directory while a turn is active, filters dependency/VCS folders,
 * and batches newly observed paths into the plugin's durable captures.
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
    this.warnings = new Set()
  }

  start(sessionId, cwd) {
    if (!cwd) return
    const existing = this.sessions.get(sessionId)
    if (existing) {
      if (existing.cwd === cwd) {
        if (existing.finishTimer) {
          clearTimeout(existing.finishTimer)
          existing.finishTimer = undefined
        }
        return
      }
      this.flush(sessionId)
      this.close(sessionId)
    }
    const state = { cwd, pending: new Set(), flushTimer: undefined, finishTimer: undefined, watcher: undefined }
    this.sessions.set(sessionId, state)
    try {
      state.watcher = this.watchImpl(cwd, { recursive: true, persistent: false }, (_eventType, filename) => {
        this._observe(sessionId, filename)
      })
      state.watcher.on?.('error', (error) => {
        const code = error?.code || error?.message || 'watch-error'
        if (!this.warnings.has(code)) {
          this.warnings.add(code)
          this.logger.warn?.(`[chat-recycle-bin] workspace watcher stopped: ${code}`)
        }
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

  updateCwd(sessionId, cwd) {
    const state = this.sessions.get(sessionId)
    if (!state || !cwd || state.cwd === cwd) return
    this.flush(sessionId)
    this.close(sessionId)
    this.start(sessionId, cwd)
  }

  _observe(sessionId, filename) {
    const state = this.sessions.get(sessionId)
    if (!state || !filename) return
    const target = path.resolve(state.cwd, filename.toString())
    if (isExcluded(target)) return
    let stats
    try {
      stats = this.statSync(target, { throwIfNoEntry: false })
    } catch {
      return
    }
    if (!stats || stats.isSymbolicLink?.()) return
    if (!stats.isFile?.() && !stats.isDirectory?.()) return
    // Empty folders are useful candidates; non-empty directories are pruned
    // later only after selected files inside them are removed.
    if (stats.isDirectory?.()) {
      try {
        const fs = requireStatFs()
        if (fs.readdirSync(target).length > 0) return
      } catch {
        return
      }
    }
    state.pending.add(target)
    if (state.pending.size >= 80) {
      this.flush(sessionId)
      return
    }
    if (!state.flushTimer) {
      state.flushTimer = setTimeout(() => {
        state.flushTimer = undefined
        this.flush(sessionId)
      }, this.flushMs)
      state.flushTimer.unref?.()
    }
  }

  flush(sessionId) {
    const state = this.sessions.get(sessionId)
    if (!state) return
    if (state.flushTimer) {
      clearTimeout(state.flushTimer)
      state.flushTimer = undefined
    }
    if (state.pending.size === 0) return
    const paths = [...state.pending]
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

  finish(sessionId) {
    const state = this.sessions.get(sessionId)
    if (!state) return
    if (state.finishTimer) clearTimeout(state.finishTimer)
    state.finishTimer = setTimeout(() => {
      state.finishTimer = undefined
      this.flush(sessionId)
      this.close(sessionId)
    }, this.settleMs)
    state.finishTimer.unref?.()
  }

  close(sessionId) {
    const state = this.sessions.get(sessionId)
    if (!state) return
    if (state.flushTimer) clearTimeout(state.flushTimer)
    if (state.finishTimer) clearTimeout(state.finishTimer)
    try { state.watcher?.close?.() } catch { /* already closed */ }
    this.sessions.delete(sessionId)
  }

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
    // A synchronous directory check is only needed for directory events.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    fsPromises = process.getBuiltinModule('node:fs')
  }
  return fsPromises
}
