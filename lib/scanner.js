/**
 * Conversation scanner that discovers recycle-bin cleanup candidates.
 *
 * Responsibilities: derive workspace roots from sessions and captures, parse
 * explicit tool arguments and opt-in text for path-like tokens, classify tools
 * into write/read/shell/reference evidence, optionally add historical
 * time-window guesses from history.js, and return filtered, sorted candidate
 * records with live fingerprints. It never deletes, selects, confirms or
 * persists anything: service.js calls scanCandidates/summarizeEvidence and owns
 * workflow and persistence, store.js owns durable records, and files.js owns
 * filesystem safety checks used here.
 *
 * Inputs: DSH session members (header plus events), runtime capture records
 * keyed by member id, and options (defaultCwd, excludePaths,
 * includeReferencedFiles, historicalScan, historyMaxEntries). Output:
 * { candidates, truncated, historicalTruncated, totalDetected, roots }.
 * Candidates are never selected initially (selected=false,
 * selectedFingerprint=null) and carry evidence, an uncertainty flag and a
 * fingerprint snapshot.
 *
 * Key invariants: a candidate must be strictly inside a recorded workspace
 * root, must not pass through a link or junction, and must currently exist as
 * a regular file or an empty directory. DSH_HOME, VCS/dependency/cache
 * directories and filesystem roots are excluded. Only successful explicit
 * write/patch paths and watch/changed captures are strong evidence; read
 * paths, shell/command references, tool output, message text and historical
 * time windows are opt-in references or guesses and stay unselected by
 * default. Candidates are sorted by kind then path and capped at
 * MAX_CANDIDATES with a truncation flag.
 *
 * Security/compatibility: free-form file contents are never interpreted as
 * paths, non-file URL schemes are ignored, and only bounded local path tokens
 * are accepted. Windows paths are deduplicated case-insensitively and tool
 * names are matched in lowercase.
 */
import os from 'node:os'
import path from 'node:path'
import { candidateId, inspectPath, resolveSafeTarget } from './files.js'
import { buildActivityWindows, scanHistoricalWindows } from './history.js'

const WINDOWS = process.platform === 'win32'
// Input text and candidate lists are bounded so hostile or huge sessions cannot
// exhaust memory or produce an unbounded cleanup index.
const MAX_TEXT = 400_000
const MAX_CANDIDATES = 5000
// Argument keys that denote explicit filesystem paths (lowercased).
const PATH_KEYS = new Set([
  'path', 'paths', 'file', 'files', 'filepath', 'file_path', 'filename', 'source', 'destination',
  'target', 'targets', 'cwd', 'workdir', 'workingdirectory', 'working_directory', 'directory', 'dir',
])
// Free-form command/script text is only scanned when references are enabled.
const TEXT_COMMAND_KEYS = new Set(['command', 'cmd', 'script', 'scriptpath', 'script_path'])
// Directories that hold tool/VCS/cache internals, never user cleanup targets.
const EXCLUDED_DIRS = new Set(['.git', '.hg', '.svn', 'node_modules', '.venv', 'venv', '__pycache__', '.dsh'])
// Evidence kinds that justify default selection; references and time windows
// are deliberately absent from this set.
const STRONG_EVIDENCE = new Set(['write', 'changed', 'watch'])
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i
// The plugin's own home is excluded from candidates by default.
const DSH_HOME = path.resolve(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'))

/**
 * Normalize a raw token into an absolute path, or return undefined when it is
 * not a usable local path. Strips surrounding quotes and trailing punctuation,
 * decodes file:// URLs, expands ~, rejects other URL schemes and multiline or
 * oversized input, and resolves relative tokens against cwd.
 *
 * @param {string} value Raw token.
 * @param {string} cwd Working directory used for relative paths.
 * @returns {string|undefined} Resolved absolute path, or undefined if rejected.
 */
function normalizeAbsolute(value, cwd) {
  let text = value.trim().replace(/^["'`]|["'`]$/g, '')
  if (!text || text.length > 4096 || text.includes('\n') || text.includes('\r')) return undefined
  if (text.startsWith('file://')) {
    try {
      text = decodeURIComponent(new URL(text).pathname)
      if (WINDOWS && /^\/[A-Za-z]:/.test(text)) text = text.slice(1)
    } catch {
      return undefined
    }
  } else if (URL_SCHEME.test(text) || text.startsWith('dsh-resource:')) {
    return undefined
  }
  if (text === '~' || text.startsWith('~/') || text.startsWith('~\\')) text = path.join(os.homedir(), text.slice(1))
  text = text.replace(/[),;，。；：）]+$/u, '')
  if (!text) return undefined
  if (WINDOWS) text = text.replace(/\//g, '\\')
  try {
    return path.resolve(cwd, text)
  } catch {
    return undefined
  }
}

/**
 * Cheap shape test used to decide whether a token should be parsed as a path.
 * Deliberately rejects bare words and URL schemes so prose and identifiers are
 * not mistaken for files.
 */
function looksLikePath(text) {
  if (!text || text.length > 2048 || /[\r\n]/.test(text)) return false
  if (URL_SCHEME.test(text) || text.startsWith('dsh-resource:')) return false
  if (/^[A-Za-z]:[\\/]/.test(text) || text.startsWith('\\\\') || text.startsWith('/') || text.startsWith('./') || text.startsWith('../') || text.startsWith('.\\') || text.startsWith('..\\')) return true
  if (text.startsWith('~/') || text.startsWith('~\\')) return true
  if (/^[A-Za-z0-9_.-]+$/.test(text)) return false
  return /[\\/]/.test(text) && (/[\\/][^\\/]+$/.test(text) || /\.[A-Za-z0-9]{1,12}$/.test(text))
}

/**
 * Insert one path into the candidate map, deduplicating by platform-normalized
 * key. Filesystem roots are refused, and evidence is capped per candidate with
 * duplicate (type, tool, seq) entries ignored so one tool call cannot flood
 * the list.
 */
function addCandidate(map, raw, cwd, evidence) {
  const absolute = normalizeAbsolute(raw, cwd)
  if (!absolute) return
  // Never propose a filesystem root as a removable item.
  if (path.dirname(absolute) === absolute) return
  const key = pathKey(absolute)
  const existing = map.get(key)
  if (existing) {
    if (existing.evidence.length < 8 && !existing.evidence.some((item) => item.type === evidence.type && item.tool === evidence.tool && item.seq === evidence.seq)) {
      existing.evidence.push(evidence)
    }
    return
  }
  map.set(key, { path: absolute, evidence: [{ ...evidence }] })
}

/**
 * Extract path-like tokens from opt-in text and pass them to add. Quoted
 * strings are scanned separately so paths with spaces survive; simple names are
 * only accepted when includeSimpleNames is set (shell commands). The scan is
 * bounded by MAX_TEXT and has no filesystem side effects.
 */
function scanText(text, cwd, add, includeSimpleNames = false) {
  if (typeof text !== 'string' || !text) return
  const bounded = text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text
  // Quoted strings preserve paths containing spaces.
  const quoted = /"([^"\r\n]{1,2048})"|'([^'\r\n]{1,2048})'|`([^`\r\n]{1,2048})`/g
  for (const match of bounded.matchAll(quoted)) {
    const value = match[1] || match[2] || match[3]
    if (looksLikePath(value)) add(value)
  }
  // Unquoted command arguments and absolute paths.
  for (const match of bounded.matchAll(/[^\s"'`<>|;,()\[\]{}，。；：！？、（）【】《》]+/g)) {
    const token = match[0]
    const simpleName = includeSimpleNames && /^[A-Za-z0-9_.-]+$/.test(token)
      && token.length > 1 && !token.startsWith('-')
    if (looksLikePath(token) || simpleName) add(token)
  }
}

/**
 * Only explicit path arguments can create write candidates. Free-form file
 * contents are never interpreted as paths, so code or markdown written by a
 * conversation cannot pull unrelated paths into the cleanup index.
 */
function scanArgs(value, cwd, addPath, addReference, includeReferences, key) {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    const lower = key ? key.toLowerCase() : ''
    // Only explicitly named path fields can become candidates. This is what
    // keeps arbitrary argument prose out of the cleanup index.
    if (key && PATH_KEYS.has(lower) && trimmed.length <= 4096 && !trimmed.includes('\n')) {
      const absolute = normalizeAbsolute(trimmed, cwd)
      if (absolute) addPath(absolute)
    }
    if (includeReferences && key && TEXT_COMMAND_KEYS.has(lower)) {
      scanText(value, cwd, addReference, true)
    }
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) scanArgs(item, cwd, addPath, addReference, includeReferences, key)
    return
  }
  if (value && typeof value === 'object') {
    for (const [childKey, childValue] of Object.entries(value)) scanArgs(childValue, cwd, addPath, addReference, includeReferences, childKey)
  }
}

/**
 * Extract paths from patch-style arguments: Add/Update/Delete File headers and
 * Move to destinations. Patch bodies are never scanned for paths.
 */
function scanPatchText(argumentsText, cwd, add) {
  for (const match of argumentsText.matchAll(/^\*\*\* (?:Add|Update|Delete) File:\s*([^\r\n]+)$/gm)) {
    add(match[1].trim())
  }
  for (const match of argumentsText.matchAll(/^\*\*\* Move to:\s*([^\r\n]+)$/gm)) {
    add(match[1].trim())
  }
}

/** Recursively look for patch text in string leaves of tool arguments. */
function scanPatchArgs(value, cwd, add) {
  if (typeof value === 'string') {
    if (value.includes('*** Begin Patch') || /^\*\*\* (?:Add|Update|Delete) File:/m.test(value)) scanPatchText(value, cwd, add)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) scanPatchArgs(item, cwd, add)
    return
  }
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) scanPatchArgs(child, cwd, add)
  }
}

/** Flatten string/message content blocks while staying under MAX_TEXT. */
function contentText(blocks) {
  if (typeof blocks === 'string') return blocks
  if (!Array.isArray(blocks)) return ''
  let text = ''
  for (const block of blocks) {
    if (typeof block === 'string') text += `\n${block}`
    else if (block && typeof block.text === 'string') text += `\n${block.text}`
    else if (block && typeof block.content === 'string') text += `\n${block.content}`
    if (text.length >= MAX_TEXT) break
  }
  return text
}

/** Read text from a tool-result message's content blocks. */
function resultText(data) {
  return contentText(data?.message?.content)
}

/**
 * Map a tool name onto an evidence class. Order matters: patch/write tools are
 * checked first (their names may also contain 'read' or 'open'), then read
 * tools, then shell-like tools; everything else is only a reference.
 */
function classifyTool(name) {
  const lower = String(name || '').toLowerCase()
  if (lower.includes('patch') || lower.includes('str_replace') || lower.includes('overwrite')
    || /(^|[_\-\/.])(write|edit|create_file|file_write|file_edit|replace_file)([_\-\/.]|$)/.test(lower)) return 'write'
  if (lower.includes('read') || lower.includes('view') || lower.includes('open')) return 'read'
  if (lower.includes('bash') || lower.includes('shell') || lower.includes('power') || lower.includes('command') || lower.includes('exec') || lower.includes('terminal')) return 'shell'
  return 'reference'
}

/** Normalize a path for map keys and boundary checks; fold case on Windows. */
function pathKey(value) {
  return WINDOWS ? value.toLowerCase() : value
}

/** Lexical relative path between root and target, or null if resolution fails. */
function relativeToRoot(root, target) {
  try {
    const from = pathKey(root)
    const to = pathKey(target)
    return path.relative(from, to)
  } catch {
    return null
  }
}

/** True when target equals root or is lexically inside it. */
function isSameOrInside(root, target) {
  const relative = relativeToRoot(root, target)
  return relative === '' || (relative !== null && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

/** True only when target is lexically inside root, never equal to it. */
function isStrictlyInside(root, target) {
  const relative = relativeToRoot(root, target)
  return relative !== null && relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

/** A drive/filesystem root is never a workspace boundary for cleanup. */
function isFilesystemRoot(value) {
  const resolved = path.resolve(value)
  return path.dirname(resolved) === resolved
}

/**
 * Collect every workspace root mentioned by the session: member header cwd,
 * workspace-root/change events, capture cwds and options.defaultCwd. Roots are
 * resolved, deduplicated (case-insensitive on Windows) and filesystem roots are
 * excluded.
 */
function collectWorkspaceRoots(members, options, captures) {
  const roots = []
  const seen = new Set()
  const add = (value) => {
    if (!value || typeof value !== 'string') return
    let resolved
    try {
      resolved = path.resolve(value)
    } catch {
      return
    }
    if (isFilesystemRoot(resolved)) return
    const key = pathKey(resolved)
    if (seen.has(key)) return
    seen.add(key)
    roots.push(resolved)
  }
  for (const member of members) {
    add(member.header?.cwd)
    for (const event of member.events || []) {
      if (event.type === 'workspace-root/change' && event.data?.cwd) add(event.data.cwd)
    }
    for (const item of captures[member.id] || []) add(item?.cwd)
  }
  add(options.defaultCwd)
  return roots
}

/**
 * Reject a candidate when any path segment is an excluded directory, when it
 * lies inside DSH_HOME/explicitly excluded roots, or when it is not strictly
 * inside at least one workspace root. Purely lexical; real-path and link checks
 * run later via resolveSafeTarget.
 */
function shouldIgnoreCandidate(absolute, roots, excludedRoots) {
  const normalized = path.resolve(absolute)
  if (normalized.split(/[\\/]+/).some((part) => EXCLUDED_DIRS.has(WINDOWS ? part.toLowerCase() : part))) return true
  if (excludedRoots.some((root) => isSameOrInside(root, normalized))) return true
  return !roots.some((root) => isStrictlyInside(root, normalized))
}

/**
 * Discover only files generated or modified during the conversation by
 * default. Explicit write/patch paths from successful tool calls, DSH workspace
 * changes and runtime-watch captures are strong evidence. Read paths, command
 * references, tool/message text and historical time-window guesses are opt-in
 * references and stay unselected.
 *
 * @param {Array<object>} members Session members with header and events.
 * @param {Object<string, Array<object>>} [captures] Runtime captures keyed by member id.
 * @param {object} [options]
 * @param {string} [options.defaultCwd] Fallback cwd when a member/capture has none.
 * @param {string[]} [options.excludePaths] Extra absolute path prefixes to exclude.
 * @param {boolean} [options.includeReferencedFiles] Also collect read/shell/tool-output/message paths as unselected references.
 * @param {boolean} [options.historicalScan] Set false to skip history windows.
 * @param {number} [options.historyMaxEntries] Entry budget for history scans.
 * @returns {Promise<{candidates: object[], truncated: boolean, historicalTruncated: boolean, totalDetected: number, roots: string[]}>}
 *   candidates sorted by kind then path and capped at MAX_CANDIDATES;
 *   totalDetected is the pre-filter candidate-map size. Unexpected
 *   filesystem errors from history.js may propagate.
 */
export async function scanCandidates(members, captures = {}, options = {}) {
  const includeReferences = options.includeReferencedFiles === true
  const roots = collectWorkspaceRoots(members, options, captures)
  // DSH_HOME and caller exclusions are always out of bounds.
  const excludedRoots = [...new Set([DSH_HOME, ...(options.excludePaths || [])].filter(Boolean).map((item) => path.resolve(item)))]
  const map = new Map()
  const addAt = (cwd, evidence) => (raw) => addCandidate(map, raw, cwd, evidence)

  for (const member of members) {
    // cwd follows workspace-root/change events while replaying the member.
    let cwd = member.header?.cwd || options.defaultCwd || os.homedir()
    const toolOutcomes = new Map()
    // First pass records which tool calls succeeded; only successful writes
    // may produce strong candidates.
    for (const event of member.events || []) {
      if (event.type !== 'tool/result') continue
      const message = event.data?.message
      if (!message?.toolCallId) continue
      toolOutcomes.set(message.toolCallId, !event.data.error && message.isError !== true)
    }
    for (const event of member.events || []) {
      const seq = Number(event.seq)
      if (event.type === 'workspace-root/change' && event.data?.cwd) {
        cwd = event.data.cwd
        continue
      }
      if (event.type === 'tool/call') {
        const tool = event.data?.name || 'tool'
        const lowerTool = String(tool).toLowerCase()
        const kind = classifyTool(tool)
        const evidence = { type: kind, tool, seq, memberId: member.id }
        const addExplicit = addAt(cwd, evidence)
        // A reference derived from a write tool is downgraded so it can never
        // become strong evidence or default-selected.
        const addReference = addAt(cwd, { ...evidence, type: kind === 'write' ? 'reference' : kind })
        const rawArgs = event.data?.arguments
        const succeeded = toolOutcomes.get(event.data?.callId) === true
        let parsed
        try {
          parsed = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : rawArgs
        } catch {
          parsed = undefined
        }
        if (kind === 'write') {
          // Failed writes did not change the workspace; do not propose them.
          if (!succeeded) continue
          // Fall back to raw text when arguments are not valid JSON.
          if (parsed !== undefined) scanArgs(parsed, cwd, addExplicit, addReference, false)
          else if (typeof rawArgs === 'string') scanArgs(rawArgs, cwd, addExplicit, addReference, false)
          // Patch headers are parsed only for patch-named tools.
          if (lowerTool.includes('patch')) scanPatchArgs(parsed !== undefined ? parsed : rawArgs, cwd, addExplicit)
        } else if (includeReferences) {
          if (parsed !== undefined) scanArgs(parsed, cwd, addExplicit, addReference, true)
          else if (typeof rawArgs === 'string') scanText(rawArgs, cwd, addReference, kind === 'shell')
        }
        continue
      }
      if (!includeReferences) continue
      // The branches below are opt-in references only; none are strong.
      if (event.type === 'tool/result') {
        const text = resultText(event.data)
        if (!text) continue
        const evidence = { type: 'reference', tool: 'result', seq, memberId: member.id }
        scanText(text, cwd, addAt(cwd, evidence))
        continue
      }
      if (event.type === 'user/message' || event.type === 'assistant/message') {
        const text = event.type === 'user/message'
          ? contentText(event.data?.content)
          : resultText(event.data)
        if (text) {
          const evidence = { type: 'reference', tool: event.type, seq, memberId: member.id }
          scanText(text, cwd, addAt(cwd, evidence))
        }
      }
    }

    for (const item of captures[member.id] || []) {
      if (!item?.path) continue
      // Runtime watch/changed captures are strong evidence recorded by DSH.
      const absolute = normalizeAbsolute(item.path, item.cwd || member.header?.cwd || options.defaultCwd || os.homedir())
      if (absolute) addCandidate(map, absolute, item.cwd || member.header?.cwd || os.homedir(), { type: item.source === 'watch' ? 'watch' : 'changed', seq: item.seq })
    }
  }

  // Historical fallback: only files whose mtime falls in an actual activity
  // window under that turn's cwd, and only when a non-root workspace exists.
  // Its evidence is time-window only, so these candidates stay uncertain.
  let historicalTruncated = false
  if (options.historicalScan !== false && roots.length > 0) {
    const windows = buildActivityWindows(members).filter((window) => !isFilesystemRoot(window.cwd))
    if (windows.length > 0) {
      const historical = await scanHistoricalWindows(windows, {
        maxEntries: options.historyMaxEntries,
        excludePaths: excludedRoots,
      })
      historicalTruncated = historical.truncated
      for (const item of historical.found) {
        const absolute = path.resolve(item.path)
        if (shouldIgnoreCandidate(absolute, roots, excludedRoots)) continue
        const key = pathKey(absolute)
        const existing = map.get(key)
        if (existing) {
          // Keep one time-window marker per path even across several windows.
          if (!existing.evidence.some((evidence) => evidence.type === 'time-window')) {
            existing.evidence.push({ type: 'time-window', seq: 0 })
          }
        } else {
          map.set(key, { path: absolute, evidence: [{ type: 'time-window', seq: 0 }] })
        }
      }
    }
  }

  const candidates = []
  let truncated = false
  for (const record of map.values()) {
    const absolute = record.path
    if (shouldIgnoreCandidate(absolute, roots, excludedRoots)) continue
    // The final check resolves links/junctions and confirms the real target
    // still sits inside a workspace root before reading any stat data.
    const safeTarget = await resolveSafeTarget(absolute, roots)
    if (!safeTarget) continue
    const info = await inspectPath(safeTarget.path)
    // Links, special files and unreadable paths are never offered.
    if (info.kind === 'symlink' || info.kind === 'other' || info.kind === 'unreadable') continue
    if (info.kind === 'dir') {
      // Directories are only candidate targets when empty; non-empty parents are
      // pruned later, only after selected files inside them are deleted.
      try {
        const fs = await import('node:fs/promises')
        if ((await fs.readdir(absolute)).length > 0) continue
      } catch {
        continue
      }
    }
    if (info.kind === 'missing') continue
    // Second prefix check on the resolved absolute path, independent of the
    // earlier excludedRoots test.
    if (options.excludePaths?.some((prefix) => {
      const key = pathKey(absolute)
      const excluded = pathKey(prefix)
      return key === excluded || key.startsWith(excluded + path.sep)
    })) continue
    // Anything without strong evidence requires explicit user confirmation and
    // remains unselected.
    const uncertain = !record.evidence.some((evidence) => STRONG_EVIDENCE.has(evidence.type))
    candidates.push({
      id: candidateId(info.kind, absolute),
      path: absolute,
      kind: info.kind,
      size: info.size,
      mtimeMs: info.mtimeMs,
      fingerprint: info.fingerprint,
      evidence: record.evidence,
      uncertain,
      defaultSelected: !uncertain,
      selected: false,
      selectedFingerprint: null,
      selectedAt: null,
    })
  }
  // Stable ordering by kind then path makes UI lists and truncation deterministic.
  candidates.sort((a, b) => a.kind.localeCompare(b.kind) || a.path.localeCompare(b.path))
  // Cap after sorting so truncation always keeps the same prefix.
  if (candidates.length > MAX_CANDIDATES) {
    candidates.length = MAX_CANDIDATES
    truncated = true
  }
  return { candidates, truncated, historicalTruncated, totalDetected: map.size, roots }
}

/**
 * Translate the evidence kinds attached to a candidate into ordered, user-facing
 * Chinese labels. Unknown or missing evidence falls back to an
 * '来源不确定' label; the candidate is not modified.
 *
 * @param {{evidence: Array<{type: string}>}} candidate Scanned candidate record.
 * @returns {string[]} Non-empty list of labels in a fixed evidence order.
 */
export function summarizeEvidence(candidate) {
  const kinds = new Set(candidate.evidence.map((item) => item.type))
  const result = []
  if (kinds.has('write')) result.push('对话写入或修改')
  if (kinds.has('read')) result.push('对话读取')
  if (kinds.has('shell')) result.push('命令中引用')
  if (kinds.has('changed')) result.push('工作区变更记录')
  if (kinds.has('watch')) result.push('运行时监听')
  if (kinds.has('time-window')) result.push('时间窗推测')
  if (kinds.has('reference')) result.push('工具输出中出现')
  if (result.length === 0) result.push('来源不确定')
  return result
}
