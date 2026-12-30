import { lstat, readdir } from 'node:fs/promises'
import path from 'node:path'

const WINDOWS = process.platform === 'win32'
const EXCLUDED = new Set(['.git', '.hg', '.svn', 'node_modules', '.venv', 'venv', '__pycache__', '.dsh'])
const EPOCH_FLOOR = 100_000_000_000
const DEFAULT_MARGIN_MS = 120_000
const DEFAULT_MAX_ENTRIES = 20_000

function validTime(value) {
  return Number.isFinite(value) && value > EPOCH_FLOOR
}

/**
 * Derive activity windows from actual durable turns. This avoids using a
 * blank Session's creation time as a large catch-all range.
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

function inAnyWindow(mtimeMs, windows) {
  return windows.some((window) => mtimeMs >= window.start && mtimeMs <= window.end)
}

/**
 * Conservative historical fallback for conversations that predate the live
 * watcher. Files are listed only when their mtime falls inside an actual turn
 * window under that turn's recorded working directory. They are tagged as
 * uncertain and are not selected by default in the UI.
 */
export async function scanHistoricalWindows(windows, options = {}) {
  const marginMs = options.marginMs ?? DEFAULT_MARGIN_MS
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES
  const excludePaths = options.excludePaths || []
  void marginMs
  const groups = new Map()
  for (const window of windows) {
    const list = groups.get(window.cwd) || []
    list.push(window)
    groups.set(window.cwd, list)
  }
  const found = []
  let visited = 0
  let truncated = false
  for (const [cwd, ranges] of groups) {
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
        if (EXCLUDED.has(WINDOWS ? entry.name.toLowerCase() : entry.name)) continue
        if (visited >= maxEntries) {
          truncated = true
          break
        }
        visited += 1
        const full = path.join(dir, entry.name)
        if (excludePaths.some((prefix) => full === prefix || full.startsWith(prefix + path.sep))) continue
        let stats
        try {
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
          if (children.length > 0) stack.push(full)
          continue
        }
        if (!stats.isFile()) continue
        if (inAnyWindow(stats.mtimeMs, ranges)) found.push({ path: full, cwd, kind: 'file' })
      }
    }
  }
  return { found, truncated, visited }
}
