/**
 * Historical file discovery for conversations that predate the live watcher.
 *
 * Inputs: session members with headers and durable events (supplied by the
 * DSH host through the service) plus scan limits/exclusions. Outputs: activity
 * windows and candidate paths whose mtime falls inside a real turn window
 * under the cwd recorded for that turn. This module only reads local
 * directories; it does not write or delete files or call the network.
 *
 * Invariants: windows come from actual turn events (with a 2-minute margin)
 * when present; only plausible epoch-millisecond times are used and every
 * window cwd is path.resolve'd. Scanning is best-effort: unreadable
 * directories and vanished entries are skipped, symlinks are not followed,
 * excluded dependency/VCS/dsh directory names are skipped (case-insensitively
 * on Windows), and at most `maxEntries` directory entries are visited.
 *
 * Tradeoff: mtime-only inference cannot prove which process created a file,
 * so the service marks these candidates uncertain and never selects them by
 * default. A blank Session's creation time is not used as a catch-all range.
 */
import { lstat, readdir } from 'node:fs/promises'
import path from 'node:path'

const WINDOWS = process.platform === 'win32'
// Directory names that are never scanned: dependency, VCS and DSH-internal
// trees produce noise, not conversation output. Windows compares names
// case-insensitively because its filesystems do.
const EXCLUDED = new Set(['.git', '.hg', '.svn', 'node_modules', '.venv', 'venv', '__pycache__', '.dsh'])
// Reject seconds-precision or missing timestamps; a valid millisecond epoch is
// far above 1e11 (early 1973) and would otherwise create bogus windows.
const EPOCH_FLOOR = 100_000_000_000
// Two minutes on each side absorb filesystem mtime/event-time skew; the entry
// cap bounds the worst-case traversal of a large workspace tree.
const DEFAULT_MARGIN_MS = 120_000
const DEFAULT_MAX_ENTRIES = 20_000

// Only finite millisecond timestamps after the floor are trusted; older or
// seconds-based values would create windows spanning the whole disk.
function validTime(value) {
  return Number.isFinite(value) && value > EPOCH_FLOOR
}

/**
 * Derive activity windows from actual durable turns. This avoids using a
 * blank Session's creation time as a large catch-all range.
 *
 * Each `turn/start` opens a window under the cwd in effect at that point and
 * `turn/end` closes it; an unterminated turn stays open through the last valid
 * event. `workspace-root/change` updates the cwd for later turns. When a
 * member has usable event times but no explicit turn pair, the span from the
 * first to the last usable event becomes its fallback window.
 *
 * @param {Array<{ id: string, header?: { cwd?: string }, events?: Array<{ type: string, time?: number, data?: { cwd?: string } }> }>} members
 * @param {number} [marginMs] Padding added to both ends of each window (default 120000ms).
 * @returns {Array<{ cwd: string, start: number, end: number, memberId: string }>} Windows with resolved cwd and padded bounds; members without a valid cwd/time are dropped.
 */
export function buildActivityWindows(members, marginMs = DEFAULT_MARGIN_MS) {
  const windows = []
  for (const member of members) {
    let cwd = member.header?.cwd
    let open
    let first
    let last
    let fallbackCwd = cwd
    for (const event of member.events || []) {
      // Root changes apply even if this event's own time is unusable, so later
      // turns are attributed to the newest working directory.
      if (event.type === 'workspace-root/change' && event.data?.cwd) {
        cwd = event.data.cwd
        continue
      }
      if (!validTime(event.time)) continue
      if (first === undefined) {
        first = event.time
        fallbackCwd = cwd
      }
      last = Math.max(last || 0, event.time)
      if (event.type === 'turn/start') {
        open = { cwd, start: event.time, end: event.time, memberId: member.id }
        continue
      }
      if (open) open.end = Math.max(open.end, event.time)
      if (event.type === 'turn/end' && open) {
        windows.push(open)
        open = undefined
      }
    }
    if (open) windows.push(open)
    // Some old Sessions have no explicit turn markers; still expose their real
    // event span, but never the Session creation/header time.
    if (!windows.some((window) => window.memberId === member.id) && first !== undefined) {
      windows.push({ cwd: fallbackCwd, start: first, end: last || first, memberId: member.id })
    }
  }
  return windows
    .filter((window) => window.cwd && validTime(window.start) && validTime(window.end))
    .map((window) => ({
      cwd: path.resolve(window.cwd),
      start: window.start - marginMs,
      end: window.end + marginMs,
      memberId: window.memberId,
    }))
}

// Endpoints are inclusive; the windows already include the margin.
function inAnyWindow(mtimeMs, windows) {
  return windows.some((window) => mtimeMs >= window.start && mtimeMs <= window.end)
}

/**
 * Conservative historical fallback for conversations that predate the live
 * watcher. Files are listed only when their mtime falls inside an actual turn
 * window under that turn's recorded working directory. They are tagged as
 * uncertain and are not selected by default in the UI.
 *
 * Traversal groups windows by cwd and walks each tree without following
 * symlinks. Excluded dependency/VCS/dsh directory names, explicit
 * `excludePaths` subtrees (such as the plugin's own data root), special files
 * and non-empty directories are not reported; non-empty directories are still
 * traversed so their files can be considered. Empty directories are reported
 * only when their mtime is inside a window, and unreadable entries are ignored.
 *
 * @param {Array<{ cwd: string, start: number, end: number }>} windows Activity windows from `buildActivityWindows`.
 * @param {{ marginMs?: number, maxEntries?: number, excludePaths?: string[] }} [options]
 * @param {number} [options.marginMs] Accepted for caller compatibility; windows are already padded, so this value is not applied again.
 * @param {number} [options.maxEntries] Maximum number of directory entries visited before truncating (default 20000).
 * @param {string[]} [options.excludePaths] Path prefixes to skip; a path is skipped when it equals the prefix or is under `prefix + path.sep`.
 * @returns {Promise<{ found: Array<{ path: string, cwd: string, kind: 'file' | 'dir' }>, truncated: boolean, visited: number }>}
 */
export async function scanHistoricalWindows(windows, options = {}) {
  const marginMs = options.marginMs ?? DEFAULT_MARGIN_MS
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES
  const excludePaths = options.excludePaths || []
  // Windows from buildActivityWindows are already padded; keep the option in
  // the signature for compatibility, but applying it again would double it.
  void marginMs
  const groups = new Map()
  // Group ranges by cwd so each directory tree is walked once even when a
  // conversation has many turns there.
  for (const window of windows) {
    const list = groups.get(window.cwd) || []
    list.push(window)
    groups.set(window.cwd, list)
  }
  const found = []
  let visited = 0
  let truncated = false
  for (const [cwd, ranges] of groups) {
    // Iterative DFS avoids call-stack limits on deep workspace trees.
    const stack = [cwd]
    while (stack.length > 0 && !truncated) {
      const dir = stack.pop()
      let entries
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (truncated) break
        // Match directory names case-insensitively on Windows and skip the
        // whole tree without descending into it.
        if (EXCLUDED.has(WINDOWS ? entry.name.toLowerCase() : entry.name)) continue
        // Count every non-excluded entry against the scan cap before statting
        // it, so a huge tree stops promptly.
        if (visited >= maxEntries) {
          truncated = true
          break
        }
        visited += 1
        const full = path.join(dir, entry.name)
        // Compare at a path boundary so `/work/foo` does not exclude `/work/foobar`.
        if (excludePaths.some((prefix) => full === prefix || full.startsWith(prefix + path.sep))) continue
        let stats
        try {
          // lstat avoids following links; linked targets are never inspected.
          stats = await lstat(full)
        } catch {
          continue
        }
        if (stats.isSymbolicLink()) continue
        if (stats.isDirectory()) {
          let children
          try {
            children = await readdir(full)
          } catch {
            continue
          }
          if (children.length === 0 && inAnyWindow(stats.mtimeMs, ranges)) {
            found.push({ path: full, cwd, kind: 'dir' })
          }
          // Only empty directories are candidates; non-empty ones are
          // traversed so their files can be considered, never reported whole.
          if (children.length > 0) stack.push(full)
          continue
        }
        if (!stats.isFile()) continue
        // mtime is the only signal available for old conversations, which is
        // why the service marks these candidates uncertain.
        if (inAnyWindow(stats.mtimeMs, ranges)) found.push({ path: full, cwd, kind: 'file' })
      }
    }
  }
  return { found, truncated, visited }
}
