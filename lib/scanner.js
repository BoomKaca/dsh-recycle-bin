import os from 'node:os'
import path from 'node:path'
import { candidateId, inspectPath } from './files.js'
import { buildActivityWindows, scanHistoricalWindows } from './history.js'

const WINDOWS = process.platform === 'win32'
const MAX_TEXT = 400_000
const PATH_KEYS = new Set([
  'path', 'paths', 'file', 'files', 'filepath', 'file_path', 'filename', 'source', 'destination',
  'target', 'targets', 'cwd', 'workdir', 'workingdirectory', 'working_directory', 'directory', 'dir',
])
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i
const MAX_CANDIDATES = 5000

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

function looksLikePath(text) {
  if (!text || text.length > 2048 || /[\r\n]/.test(text)) return false
  if (URL_SCHEME.test(text) || text.startsWith('dsh-resource:')) return false
  if (/^[A-Za-z]:[\\/]/.test(text) || text.startsWith('\\\\') || text.startsWith('/') || text.startsWith('./') || text.startsWith('../') || text.startsWith('.\\') || text.startsWith('..\\')) return true
  if (text.startsWith('~/') || text.startsWith('~\\')) return true
  if (/^[A-Za-z0-9_.-]+$/.test(text)) return false
  return /[\\/]/.test(text) && (/[\\/][^\\/]+$/.test(text) || /\.[A-Za-z0-9]{1,12}$/.test(text))
}

function addCandidate(map, raw, cwd, evidence) {
  const absolute = normalizeAbsolute(raw, cwd)
  if (!absolute) return
  // Never propose a filesystem root as a removable item.
  if (path.dirname(absolute) === absolute) return
  const existing = map.get(absolute)
  if (existing) {
    if (existing.evidence.length < 8 && !existing.evidence.some((item) => item.type === evidence.type && item.tool === evidence.tool && item.seq === evidence.seq)) {
      existing.evidence.push(evidence)
    }
    return
  }
  map.set(absolute, { path: absolute, evidence: [{ ...evidence }] })
}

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

function scanArgs(value, cwd, add, key) {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (key && PATH_KEYS.has(key.toLowerCase()) && trimmed.length <= 4096 && !trimmed.includes('\n')) {
      const absolute = normalizeAbsolute(trimmed, cwd)
      if (absolute) add(absolute)
    }
    const simple = typeof key === 'string' && ['command', 'cmd', 'script', 'scriptpath', 'script_path'].includes(key.toLowerCase())
    scanText(value, cwd, add, simple)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) scanArgs(item, cwd, add, key)
    return
  }
  if (value && typeof value === 'object') {
    for (const [childKey, childValue] of Object.entries(value)) scanArgs(childValue, cwd, add, childKey)
  }
}

function scanPatch(argumentsText, cwd, add) {
  for (const match of argumentsText.matchAll(/^\*\*\* (?:Add|Update|Delete) File:\s*(.+)$/gm)) {
    add(match[1].trim())
  }
  for (const match of argumentsText.matchAll(/^\*\*\* Move to:\s*(.+)$/gm)) {
    add(match[1].trim())
  }
}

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

function resultText(data) {
  return contentText(data?.message?.content)
}

function classifyTool(name) {
  const lower = String(name || '').toLowerCase()
  if (lower.includes('patch') || lower.includes('edit') || lower.includes('write') || lower.includes('str_replace') || lower.includes('create')) return 'write'
  if (lower.includes('read') || lower.includes('view') || lower.includes('open')) return 'read'
  if (lower.includes('bash') || lower.includes('shell') || lower.includes('power') || lower.includes('command') || lower.includes('exec') || lower.includes('terminal')) return 'shell'
  return 'reference'
}

function shouldIgnoreCandidate(absolute, cwd) {
  const normalized = path.resolve(absolute)
  const base = path.basename(normalized).toLowerCase()
  if (normalized.split(/[\\/]/).some((part) => part === '.git')) return true
  if (normalized.split(/[\\/]/).some((part) => part === 'node_modules') && !normalized.toLowerCase().startsWith(path.resolve(cwd).toLowerCase())) return true
  if (base === 'node_modules' || base === '.git') return true
  return false
}

/**
 * Extract file candidates that appear anywhere in the conversation's durable
 * tool history, plus live workspace-change summaries captured by the plugin.
 * Extraction is intentionally broad; deletion is always opt-in per candidate.
 */
export async function scanCandidates(members, captures = {}, options = {}) {
  const map = new Map()
  const addAt = (cwd, defaultEvidence) => (raw, evidence = defaultEvidence) => addCandidate(map, raw, cwd, evidence)

  for (const member of members) {
    let cwd = member.header?.cwd || options.defaultCwd || os.homedir()
    for (const event of member.events || []) {
      const seq = Number(event.seq)
      if (event.type === 'workspace-root/change' && event.data?.cwd) {
        cwd = event.data.cwd
        continue
      }
      if (event.type === 'tool/call') {
        const tool = event.data?.name || 'tool'
        const kind = classifyTool(tool)
        const evidence = { type: kind, tool, seq, memberId: member.id }
        const add = addAt(cwd, evidence)
        const rawArgs = event.data?.arguments
        let parsed
        try {
          parsed = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : rawArgs
        } catch {
          parsed = undefined
        }
        if (parsed !== undefined) scanArgs(parsed, cwd, add)
        else if (typeof rawArgs === 'string') scanText(rawArgs, cwd, add)
        if (typeof rawArgs === 'string' && (tool.includes('patch') || rawArgs.includes('*** Begin Patch'))) {
          scanPatch(rawArgs, cwd, add)
        }
        continue
      }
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
      const absolute = normalizeAbsolute(item.path, item.cwd || member.header?.cwd || options.defaultCwd || os.homedir())
      if (absolute) addCandidate(map, absolute, item.cwd || member.header?.cwd || os.homedir(), { type: item.source === 'watch' ? 'watch' : 'changed', seq: item.seq })
    }
  }

  let historicalTruncated = false
  if (options.historicalScan !== false) {
    const windows = buildActivityWindows(members)
    if (windows.length > 0) {
      const historical = await scanHistoricalWindows(windows, {
        maxEntries: options.historyMaxEntries,
        excludePaths: options.excludePaths,
      })
      historicalTruncated = historical.truncated
      for (const item of historical.found) {
        const absolute = path.resolve(item.path)
        const existing = map.get(absolute)
        if (existing) {
          if (!existing.evidence.some((evidence) => evidence.type === 'time-window')) {
            existing.evidence.push({ type: 'time-window', seq: 0 })
          }
        } else {
          map.set(absolute, { path: absolute, evidence: [{ type: 'time-window', seq: 0 }] })
        }
      }
    }
  }

  const candidates = []
  let truncated = false
  for (const [absolute, record] of map) {
    const memberCwd = members.find((member) => member.header?.cwd)?.header?.cwd || options.defaultCwd
    if (shouldIgnoreCandidate(absolute, memberCwd)) continue
    const info = await inspectPath(absolute)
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
    if (options.excludePaths?.some((prefix) => absolute === prefix || absolute.startsWith(prefix + path.sep))) continue
    const uncertain = record.evidence.every((evidence) => evidence.type === 'time-window')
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
  candidates.sort((a, b) => a.kind.localeCompare(b.kind) || a.path.localeCompare(b.path))
  if (candidates.length > MAX_CANDIDATES) {
    candidates.length = MAX_CANDIDATES
    truncated = true
  }
  return { candidates, truncated, historicalTruncated, totalDetected: map.size }
}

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
