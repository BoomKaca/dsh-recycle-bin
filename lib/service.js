import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { summarizeEvidence } from './scanner.js'
import { availabilityOf, cleanupSelection, inspectPath, retryCleanupTask } from './files.js'

const HOUR = 60 * 60 * 1000
const PREVIEW_TTL = 10 * 60 * 1000
const CONFIRM_TTL = 2 * 60 * 1000
const WINDOWS = process.platform === 'win32'

function pathKey(value) {
  return WINDOWS ? value.toLowerCase() : value
}

function messageText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => typeof block === 'string' ? block : (block?.text || block?.content || ''))
    .filter(Boolean)
    .join(' ')
}

function fallbackTitle(member) {
  for (const event of member.events || []) {
    if (event.type !== 'user/message') continue
    const text = messageText(event.data?.content).replace(/\s+/g, ' ').trim()
    if (text) return text.length > 42 ? `${text.slice(0, 42)}…` : text
  }
  return '未命名对话'
}

/** The same root-plus-(subagent|side) rule DSH uses for a permanent deletion. */
export function collectDeletionSet(rootId, headers) {
  const children = new Map()
  for (const header of headers) {
    if (!header.parentSession) continue
    if (header.origin !== 'subagent' && header.origin !== 'side') continue
    const list = children.get(header.parentSession) || []
    list.push(header.id)
    children.set(header.parentSession, list)
  }
  const result = [rootId]
  const seen = new Set(result)
  for (let index = 0; index < result.length; index += 1) {
    for (const child of children.get(result[index]) || []) {
      if (seen.has(child)) continue
      seen.add(child)
      result.push(child)
    }
  }
  return result
}

export class RecycleService {
  constructor({ store, dsh, scanner, clock = () => Date.now(), retentionMs = 72 * HOUR, logger = console, includeReferencedFiles = false }) {
    this.store = store
    this.dsh = dsh
    this.scanner = scanner
    this.clock = clock
    this.retentionMs = retentionMs
    this.logger = logger
    this.includeReferencedFiles = includeReferencedFiles === true
    this.queue = Promise.resolve()
    this.previews = new Map()
    this.confirmations = new Map()
    this.titleCache = new Map()
  }

  _run(operation) {
    const run = this.queue.then(operation)
    this.queue = run.catch(() => {})
    return run
  }

  async _idle() {
    await this.queue.catch(() => {})
  }

  async init() {
    return this._run(async () => {
      await this.store.init()
      await this._recover()
      await this._reconcileRecentRestores()
    })
  }

  async _reconcileRecentRestores() {
    const cutoff = this.clock() - 7 * 24 * HOUR
    const seen = new Set()
    for (const log of this.store.getState().logs) {
      if (log.action !== 'restore' || log.status !== 'success' || !log.sessionId || log.time < cutoff) continue
      if (seen.has(log.sessionId)) continue
      seen.add(log.sessionId)
      try {
        await this.dsh.publishRestoredSession?.(log.sessionId)
      } catch {
        // A missing preset or controller must not prevent the plugin from loading.
      }
    }
  }

  async _recover() {
    for (const id of await this.store.listEntryIds()) {
      const meta = await this.store.readMeta(id)
      if (!meta) continue
      if (meta.status === 'pending-delete') {
        let exists = false
        try {
          exists = await this.dsh.exists(meta.rootSessionId)
        } catch {
          exists = true
        }
        if (exists) {
          await this.store.removeEntry(id)
        } else {
          meta.status = 'trashed'
          await this.store.writeMeta(id, meta)
          this._log('trash', 'warning', meta.title, '上次移入回收站时程序中断；已保留该条目，仍可恢复。', { entryId: id })
        }
      } else if (meta.status === 'restoring') {
        const present = []
        for (const member of meta.members || []) {
          if (await this.dsh.exists(member.id)) present.push(member.id)
        }
        if (present.length === (meta.members || []).length) {
          await this.store.removeEntry(id)
          this._log('restore', 'success', meta.title, '上次恢复已完成，已移除回收站中的临时记录。', { entryId: id })
        } else {
          meta.status = 'trashed'
          meta.restoreWarning = present.length > 0 ? '上次恢复只完成了部分对话，已保留回收站中的记录供检查。' : undefined
          await this.store.writeMeta(id, meta)
          this._log('restore', 'warning', meta.title, meta.restoreWarning || '上次恢复中断，该对话仍在回收站，可以再次恢复。', { entryId: id })
        }
      }
    }
    await this.store.saveState()
  }

  _log(action, status, title, message, extra = {}) {
    const state = this.store.getState()
    state.logs.push({
      id: randomUUID(),
      time: this.clock(),
      action,
      status,
      title: title || '未命名对话',
      message,
      ...extra,
    })
    if (state.logs.length > 500) state.logs.splice(0, state.logs.length - 500)
  }

  _liveCaptures(member) {
    try {
      return this.dsh.liveWorkspaceCaptures?.(member) || []
    } catch {
      return []
    }
  }

  async _membersForGroup(rootId) {
    const records = await this.dsh.listSessions()
    const headers = records.map((record) => record.header)
    const ids = collectDeletionSet(rootId, headers)
    const members = []
    for (const id of ids) {
      const snapshot = await this.dsh.readSession(id)
      members.push({
        id,
        header: snapshot.session || snapshot.header,
        inheritedEventCount: snapshot.inheritedEventCount,
        events: snapshot.events,
      })
    }
    return { members, records, ids }
  }

  async _titleFor(sessionId, members) {
    try {
      const title = await this.dsh.titleFor(sessionId)
      if (title?.title) return { title: title.title, updatedAt: title.updatedAt || 0 }
    } catch {
      // Fall back to the first human message for cold or damaged titles.
    }
    return { title: fallbackTitle(members?.[0] || { events: [] }), updatedAt: 0 }
  }

  _captureFor(members) {
    const state = this.store.getState()
    const merged = {}
    for (const member of members) {
      const stored = state.captures[member.id] || []
      const live = this._liveCaptures(member).map((item) => ({ ...item, cwd: item.cwd || member.header?.cwd }))
      const seen = new Set()
      merged[member.id] = []
      for (const item of [...live, ...stored]) {
        if (!item?.path) continue
        const key = `${item.path}\0${item.turn ?? ''}`
        if (seen.has(key)) continue
        seen.add(key)
        merged[member.id].push(item)
      }
    }
    return merged
  }

  async listState() {
    await this._idle()
    const now = this.clock()
    const entries = []
    for (const id of await this.store.listEntryIds()) {
      const meta = await this.store.readMeta(id)
      if (!meta || !['trashed', 'purging', 'snapshot-pending'].includes(meta.status)) continue
      entries.push(await this._decorateEntry(meta, now))
    }
    entries.sort((a, b) => b.deletedAt - a.deletedAt)
    const archived = await this._archivedList()
    const state = this.store.getState()
    const actionable = entries.flatMap((entry) => entry.candidates.filter((candidate) => candidate.selected && (candidate.status === 'available' || candidate.status === 'changed')))
    const selectedFiles = actionable.filter((candidate) => candidate.kind === 'file')
    const selectedDirs = actionable.filter((candidate) => candidate.kind === 'dir')
    const stats = {
      trashCount: entries.length,
      archivedCount: archived.length,
      selectedFileCount: selectedFiles.length,
      selectedDirCount: selectedDirs.length,
      selectedItemCount: actionable.length,
      selectedFileBytes: selectedFiles.reduce((sum, candidate) => sum + (candidate.size || 0), 0),
      pendingTaskCount: state.tasks.length,
    }
    return {
      now,
      retentionMs: this.retentionMs,
      entries,
      archived,
      tasks: state.tasks.map((task) => ({
        id: task.id, entryId: task.entryId, title: task.title, path: task.path, kind: task.kind,
        status: task.status, error: task.error, createdAt: task.createdAt, updatedAt: task.updatedAt,
      })),
      logs: state.logs.slice(-200).reverse(),
      stats,
    }
  }

  async _archivedList() {
    const records = await this.dsh.listSessions()
    const byId = new Map(records.map((record) => [record.header.id, record]))
    const result = []
    for (const sessionId of this.dsh.archivedIds?.() || []) {
      const record = byId.get(sessionId)
      if (!record) continue
      const header = record.header
      if (header.parentSession && byId.has(header.parentSession) && (header.origin === 'subagent' || header.origin === 'side')) continue
      const title = await this._titleFor(sessionId, [])
      const workspace = this.dsh.workspaceOf(sessionId)
      result.push({
        sessionId,
        title: title.title,
        cwd: header.cwd || '',
        workspaceTitle: workspace?.title || '',
        createdAt: header.createdAt || 0,
        updatedAt: title.updatedAt || header.createdAt || 0,
      })
    }
    result.sort((a, b) => b.updatedAt - a.updatedAt)
    return result
  }

  async _decorateCandidate(candidate) {
    const availability = await availabilityOf(candidate)
    return {
      id: candidate.id,
      path: candidate.path,
      kind: candidate.kind,
      size: candidate.size || 0,
      mtimeMs: candidate.mtimeMs || 0,
      evidence: candidate.evidence,
      evidenceLabels: summarizeEvidence(candidate),
      uncertain: Boolean(candidate.uncertain),
      defaultSelected: candidate.defaultSelected !== false,
      status: availability.status,
      selected: Boolean(candidate.selected),
      selectedAt: candidate.selectedAt || null,
    }
  }

  async _decorateEntry(meta, now = this.clock()) {
    const candidates = []
    for (const candidate of meta.candidates || []) {
      candidates.push(await this._decorateCandidate(candidate))
    }
    const selected = candidates.filter((candidate) => candidate.selected && (candidate.status === 'available' || candidate.status === 'changed'))
    const selectedUnavailableCount = candidates.filter((candidate) => candidate.selected && !['available', 'changed'].includes(candidate.status)).length
    return {
      id: meta.id,
      title: meta.title,
      rootSessionId: meta.rootSessionId,
      createdAt: meta.createdAt,
      deletedAt: meta.deletedAt,
      expiresAt: meta.expiresAt,
      remainingMs: Math.max(0, meta.expiresAt - now),
      retentionMs: this.retentionMs,
      memberCount: meta.members?.length || 1,
      wasArchived: Boolean(meta.archived),
      workspaceTitle: meta.workspaceTitle || '',
      cwd: meta.cwd || '',
      candidates,
      candidatesTruncated: Boolean(meta.candidatesTruncated),
      selectedCount: selected.length,
      selectedFileCount: selected.filter((candidate) => candidate.kind === 'file').length,
      selectedDirCount: selected.filter((candidate) => candidate.kind === 'dir').length,
      selectedUnavailableCount,
      pruneEmptyDirs: meta.pruneEmptyDirs !== false,
      status: meta.status,
      purgeError: meta.purgeError,
      restoreWarning: meta.restoreWarning,
    }
  }

  async previewTrash(sessionId) {
    return this._run(async () => {
      if (!sessionId || typeof sessionId !== 'string') throw new Error('缺少对话编号。')
      const { members, records } = await this._membersForGroup(sessionId)
      const headers = records.map((record) => record.header)
      const target = headers.find((header) => header.id === sessionId)
      if (!target) throw new Error('找不到该对话，可能已被删除。')
      if (target.parentSession && headers.some((header) => header.id === target.parentSession)) {
        throw new Error('这是关联的子对话或分支对话，请从它的主对话一并移入回收站；它们会一起保留和恢复。')
      }
      for (const member of members) {
        if (this.dsh.isRunning(member.id)) throw new Error('对话正在运行，请先停止后再移入回收站。')
      }
      const captures = this._captureFor(members)
      const scan = await this.scanner.scanCandidates(members, captures, {
        defaultCwd: target.cwd,
        excludePaths: [this.store.root],
        includeReferencedFiles: this.includeReferencedFiles,
      })
      const title = await this._titleFor(sessionId, members)
      const workspace = this.dsh.workspaceOf(sessionId)
      const previewId = randomUUID()
      const expiresAt = this.clock() + PREVIEW_TTL
      this.previews.set(previewId, { previewId, sessionId, expiresAt, members, candidates: scan.candidates, title: title.title, createdAt: this.clock() })
      this._pruneTokens()
      return {
        previewId,
        expiresAt,
        sessionId,
        title: title.title,
        memberCount: members.length,
        cwd: target.cwd || '',
        workspaceTitle: workspace?.title || '',
        archived: this.dsh.isArchived(sessionId),
        candidates: await Promise.all(scan.candidates.map(async (candidate) => this._decorateCandidate({ ...candidate, selected: false }))),
        candidatesTruncated: scan.truncated || scan.historicalTruncated,
        totalDetected: scan.totalDetected,
        retentionMs: this.retentionMs,
      }
    })
  }

  _pruneTokens() {
    const now = this.clock()
    for (const [id, token] of this.previews) if (token.expiresAt <= now) this.previews.delete(id)
    for (const [id, token] of this.confirmations) if (token.expiresAt <= now) this.confirmations.delete(id)
  }

  async commitTrash({ previewId, selectedIds = [] }) {
    return this._run(async () => {
      this._pruneTokens()
      const preview = this.previews.get(previewId)
      if (!preview) throw new Error('确认已过期，请重新打开预览。')
      const selectedSet = new Set(Array.isArray(selectedIds) ? selectedIds : [])
      const knownIds = new Set(preview.candidates.map((candidate) => candidate.id))
      if ([...selectedSet].some((id) => !knownIds.has(id))) throw new Error('所选文件已不在本次预览中，请重新确认。')
      if (!(await this.dsh.exists(preview.sessionId))) {
        this.previews.delete(previewId)
        throw new Error('对话已不存在，请关闭后重试。')
      }
      for (const member of preview.members) {
        if (this.dsh.isRunning(member.id)) throw new Error('对话已开始运行，已取消移入回收站。')
      }

      const candidates = []
      for (const candidate of preview.candidates) {
        const copy = { ...candidate, evidence: [...candidate.evidence] }
        if (selectedSet.has(copy.id)) {
          const current = await inspectPath(copy.path)
          if (current.kind !== copy.kind || current.kind === 'missing' || current.kind === 'symlink') {
            throw new Error(`文件在你确认期间发生了变化，请重新确认：${copy.path}`)
          }
          if (copy.kind === 'file' && (current.size !== copy.size || current.mtimeMs !== copy.mtimeMs
            || JSON.stringify(current.fingerprint) !== JSON.stringify(copy.fingerprint))) {
            throw new Error(`文件在你确认期间发生了变化，请重新确认：${copy.path}`)
          }
          copy.selected = true
          copy.selectedFingerprint = current.fingerprint
          copy.fingerprint = current.fingerprint
          copy.size = current.size
          copy.mtimeMs = current.mtimeMs
          copy.selectedAt = this.clock()
        } else {
          copy.selected = false
          copy.selectedFingerprint = null
          copy.selectedAt = null
        }
        candidates.push(copy)
      }

      const now = this.clock()
      const id = randomUUID()
      const members = preview.members.map((member) => {
        const workspace = this.dsh.workspaceOf(member.id)
        const entity = workspace ? this.dsh.workspaceById(workspace.id) : undefined
        const order = entity?.sessionIds || []
        return {
          id: member.id,
          header: member.header,
          inheritedEventCount: member.inheritedEventCount,
          cwd: member.header?.cwd || '',
          workspaceId: workspace?.id || null,
          workspaceTitle: workspace?.title || '',
          originalIndex: order.indexOf(member.id),
          archived: (this.dsh.archivedIds?.() || []).includes(member.id),
          pinned: (this.dsh.pinnedIds?.() || []).includes(member.id),
        }
      })
      const workspaceOrders = {}
      for (const member of members) {
        if (member.workspaceId && !workspaceOrders[member.workspaceId]) {
          const entity = this.dsh.workspaceById(member.workspaceId)
          workspaceOrders[member.workspaceId] = entity?.sessionIds ? [...entity.sessionIds] : []
        }
      }
      const title = await this._titleFor(preview.sessionId, preview.members)
      const workspace = this.dsh.workspaceOf(preview.sessionId)
      const snapshotMembers = preview.members.map((member, index) => ({
        ...member,
        cwd: members[index].cwd,
        workspaceId: members[index].workspaceId,
        archived: members[index].archived,
        pinned: members[index].pinned,
      }))
      const meta = {
        version: 1,
        id,
        status: 'pending-delete',
        rootSessionId: preview.sessionId,
        title: title.title,
        createdAt: now,
        deletedAt: now,
        expiresAt: now + this.retentionMs,
        cwd: preview.members[0].header?.cwd || '',
        workspaceTitle: workspace?.title || '',
        workspaceOrders,
        archived: this.dsh.isArchived(preview.sessionId),
        members,
        candidates,
        pruneEmptyDirs: true,
        candidatesTruncated: Boolean(preview.candidatesTruncated),
      }
      try {
        await this.store.writeSnapshot(id, { version: 1, rootSessionId: preview.sessionId, members: snapshotMembers })
        await this.store.writeMeta(id, meta)
      } catch (error) {
        await this.store.removeEntry(id).catch(() => {})
        throw new Error(`无法保存对话记录，未删除任何对话：${error?.message || error}`)
      }

      let warning
      try {
        // A conversation opened in the UI can still own its persistence writer
        // even while idle. Release that exact Agent first so the native
        // deletion can take the write lock. Running turns were refused above.
        if (this.dsh.releaseLiveSession) await this.dsh.releaseLiveSession(preview.sessionId)
        await this.dsh.deleteSession(preview.sessionId)
      } catch (error) {
        const rootExists = await this.dsh.exists(preview.sessionId).catch(() => true)
        if (rootExists) {
          await this.store.removeEntry(id).catch(() => {})
          this._log('trash', 'error', title.title, `移入回收站失败，原对话内容与文件均保持不变：${error?.message || error}`)
          await this.store.saveState()
          throw new Error(`移入回收站失败，原对话内容与文件均保持不变：${error?.message || error}`)
        }
        warning = `DSH 移除对话时报告异常，但原对话已不存在；已完整保留对话记录，可稍后恢复。${error?.message || error}`
      }
      meta.status = 'trashed'
      await this.store.writeMeta(id, meta)
      this.previews.delete(previewId)
      this._log('trash', warning ? 'warning' : 'success', title.title, warning || `已移入回收站，保留至 ${new Date(meta.expiresAt).toLocaleString('zh-CN', { hour12: false })}；到期将清理已选项目 ${candidates.filter((candidate) => candidate.selected).length} 项。`, { entryId: id })
      await this.store.saveState()
      return this._decorateEntry(meta)
    })
  }

  async restore(entryId) {
    return this._run(async () => {
      const meta = await this.store.readMeta(entryId)
      if (!meta) throw new Error('回收站中没有这个条目，可能已恢复或删除。')
      if (!['trashed', 'purging'].includes(meta.status)) throw new Error('该对话正在清理或恢复，请稍后再试。')
      const snapshot = await this.store.readSnapshot(entryId)
      if (!snapshot || !Array.isArray(snapshot.members)) throw new Error('回收站中的记录已损坏，未执行恢复。')
      for (const member of snapshot.members) {
        if (await this.dsh.exists(member.id)) throw new Error('目标对话编号已存在，为避免覆盖，没有执行恢复。')
      }
      meta.status = 'restoring'
      await this.store.writeMeta(entryId, meta)
      const created = []
      const notes = []
      try {
        for (const member of snapshot.members) {
          await this.dsh.createSession(member)
          created.push(member.id)
        }
        for (const member of snapshot.members) {
          let workspaceId = member.workspaceId
          if (workspaceId && !this.dsh.workspaceById(workspaceId)) {
            const fallback = await this.dsh.findWorkspaceForDirectory(member.cwd)
            workspaceId = fallback?.id || null
            if (fallback) notes.push(`原工作区已不存在，已恢复到路径匹配的工作区“${fallback.title}”。`)
            else notes.push('原工作区已不存在，对话已恢复，但未归入工作区。')
          }
          if (workspaceId && this.dsh.workspaceById(workspaceId)) {
            await this.dsh.attachSession(workspaceId, member.id)
          }
        }
        for (const [workspaceId, order] of Object.entries(meta.workspaceOrders || {})) {
          if (!this.dsh.workspaceById(workspaceId)) continue
          const existing = new Set(this.dsh.workspaceById(workspaceId).sessionIds || [])
          const desired = order.filter((id) => existing.has(id))
          for (let index = desired.length - 1; index >= 0; index -= 1) {
            try {
              await this.dsh.reorderSession(workspaceId, desired[index], desired[index + 1])
            } catch {
              notes.push('对话已恢复，但列表顺序未能完全恢复。')
              break
            }
          }
        }
        for (const member of snapshot.members) {
          if (meta.members?.find((item) => item.id === member.id)?.archived) await this.dsh.archiveSession(member.id)
          else if (meta.members?.find((item) => item.id === member.id)?.pinned) await this.dsh.pinSession(member.id)
        }
        try {
          const publication = await this.dsh.publishRestoredSession?.(snapshot.members[0].id)
          if (publication && publication.published === false) {
            notes.push('对话记录已恢复，但 DSH 界面需要刷新或重启后才能显示。')
          }
        } catch {
          notes.push('对话记录已恢复，但 DSH 界面需要刷新或重启后才能显示。')
        }
        await this.store.removeEntry(entryId)
        this._log('restore', 'success', meta.title, notes.length ? `已恢复到移入回收站前的状态。${[...new Set(notes)].join(' ')}` : '已恢复到移入回收站前的状态。', { entryId, sessionId: snapshot.members[0].id })
        await this.store.saveState()
        return { restoredIds: created, title: meta.title, notes: [...new Set(notes)] }
      } catch (error) {
        for (const id of created) {
          try {
            if (await this.dsh.exists(id)) await this.dsh.deleteSession(id)
          } catch {
            // Keep the snapshot; the operator can retry or inspect the partial state.
          }
        }
        meta.status = 'trashed'
        await this.store.writeMeta(entryId, meta).catch(() => {})
        this._log('restore', 'error', meta.title, `恢复失败：${error?.message || error}`, { entryId })
        await this.store.saveState()
        throw new Error(`恢复失败：${error?.message || error}`)
      }
    })
  }

  async updateSelection(entryId, { selectedIds = [], reconfirmIds = [], pruneEmptyDirs } = {}) {
    return this._run(async () => {
      const meta = await this.store.readMeta(entryId)
      if (!meta || meta.status !== 'trashed') throw new Error('该对话已不能更改要删除的文件。')
      const wanted = new Set(Array.isArray(selectedIds) ? selectedIds : [])
      const reconfirm = new Set(Array.isArray(reconfirmIds) ? reconfirmIds : [])
      const rejected = []
      for (const candidate of meta.candidates || []) {
        const wasSelected = Boolean(candidate.selected)
        if (!wanted.has(candidate.id)) {
          candidate.selected = false
          candidate.selectedFingerprint = null
          candidate.selectedAt = null
          continue
        }
        const current = await inspectPath(candidate.path)
        if (current.kind !== candidate.kind || current.kind === 'missing' || current.kind === 'symlink' || current.kind === 'other' || current.kind === 'unreadable') {
          candidate.selected = false
          candidate.selectedFingerprint = null
          candidate.selectedAt = null
          rejected.push(candidate.path)
          continue
        }
        if (!wasSelected || reconfirm.has(candidate.id)) {
          candidate.selected = true
          candidate.selectedFingerprint = current.fingerprint
          candidate.fingerprint = current.fingerprint
          candidate.size = current.size
          candidate.mtimeMs = current.mtimeMs
          candidate.selectedAt = this.clock()
        } else {
          candidate.selected = true
        }
      }
      if (typeof pruneEmptyDirs === 'boolean') meta.pruneEmptyDirs = pruneEmptyDirs
      await this.store.writeMeta(entryId, meta)
      const selected = meta.candidates.filter((candidate) => candidate.selected).length
      this._log('selection', 'info', meta.title, `已更新选择：已选 ${selected} 项${rejected.length ? `；${rejected.length} 项当前无法删除` : ''}。`, { entryId })
      await this.store.saveState()
      return { entry: await this._decorateEntry(meta), rejected }
    })
  }

  async preparePurge({ entryIds = [], all = false } = {}) {
    return this._run(async () => {
      this._pruneTokens()
      const entries = []
      for (const id of await this.store.listEntryIds()) {
        const meta = await this.store.readMeta(id)
        if (!meta || !['trashed', 'purging', 'snapshot-pending'].includes(meta.status)) continue
        if (all || entryIds.includes(id)) entries.push(meta)
      }
      if (entries.length === 0) throw new Error('回收站中没有可删除的对话。')
      const token = randomUUID()
      const expiresAt = this.clock() + CONFIRM_TTL
      const selectedFiles = entries.reduce((sum, entry) => sum + (entry.candidates || []).filter((candidate) => candidate.selected && candidate.kind === 'file').length, 0)
      const selectedDirs = entries.reduce((sum, entry) => sum + (entry.candidates || []).filter((candidate) => candidate.selected && candidate.kind === 'dir').length, 0)
      const bytes = entries.reduce((sum, entry) => sum + (entry.candidates || []).filter((candidate) => candidate.selected && candidate.kind === 'file').reduce((inner, candidate) => inner + (candidate.size || 0), 0), 0)
      this.confirmations.set(token, { token, type: 'purge', entryIds: entries.map((entry) => entry.id), expiresAt })
      return {
        token,
        expiresAt,
        summary: {
          entryCount: entries.length,
          titles: entries.map((entry) => entry.title),
          selectedFiles,
          selectedDirs,
          bytes,
        },
      }
    })
  }

  async purgeWithToken(token) {
    return this._run(async () => {
      this._pruneTokens()
      const confirmation = this.confirmations.get(token)
      if (!confirmation || confirmation.type !== 'purge') throw new Error('确认已过期，请重新发起删除。')
      this.confirmations.delete(token)
      const results = []
      for (const id of confirmation.entryIds) {
        const meta = await this.store.readMeta(id)
        if (!meta) continue
        results.push(await this._purgeEntry(meta, 'manual'))
      }
      await this.store.saveState()
      return { results }
    })
  }

  _upsertTask(task) {
    const state = this.store.getState()
    const existing = state.tasks.find((item) => item.path === task.path && item.entryId === task.entryId)
    const now = this.clock()
    if (existing) {
      Object.assign(existing, task, { updatedAt: now })
    } else {
      state.tasks.push({ id: randomUUID(), createdAt: now, updatedAt: now, ...task })
    }
  }

  async _purgeEntry(meta, reason) {
    const title = meta.title
    if (meta.status === 'snapshot-pending') {
      try {
        await this.store.removeEntry(meta.id)
        this._log('purge', 'success', title, '已删除上次未能移除的回收站记录。', { entryId: meta.id, reason })
        return { entryId: meta.id, title, deletedFiles: [], deletedDirs: [], skipped: [], failed: [] }
      } catch (error) {
        meta.purgeError = error?.message || String(error)
        await this.store.writeMeta(meta.id, meta)
        this._log('purge', 'error', title, `回收站记录仍无法删除：${meta.purgeError}`, { entryId: meta.id, reason })
        return { entryId: meta.id, title, deletedFiles: [], deletedDirs: [], skipped: [], failed: [{ path: this.store.entryDir(meta.id), kind: 'snapshot', error: meta.purgeError }] }
      }
    }
    meta.status = 'purging'
    await this.store.writeMeta(meta.id, meta)
    const shared = new Set()
    for (const id of await this.store.listEntryIds()) {
      if (id === meta.id) continue
      const other = await this.store.readMeta(id)
      if (!other || other.status === 'snapshot-pending') continue
      for (const candidate of other.candidates || []) {
        if (candidate.selected) shared.add(pathKey(candidate.path))
      }
    }
    const cleanup = await cleanupSelection(meta, { isShared: (target) => shared.has(pathKey(target)) })
    for (const failed of cleanup.failed) {
      this._upsertTask({
        entryId: meta.id,
        title,
        path: failed.path,
        kind: failed.kind,
        status: failed.status,
        error: failed.error,
        fingerprint: failed.fingerprint,
        cwds: failed.cwds,
      })
    }
    let snapshotRemoved = false
    try {
      await this.store.removeEntry(meta.id)
      snapshotRemoved = true
      const state = this.store.getState()
      for (const member of meta.members || []) delete state.captures[member.id]
    } catch (error) {
      meta.status = 'snapshot-pending'
      meta.purgeError = error?.message || String(error)
      await this.store.writeMeta(meta.id, meta).catch(() => {})
    }
    const counts = `${cleanup.deletedFiles.length} 个文件、${cleanup.deletedDirs.length} 个空文件夹`
    const tail = cleanup.failed.length ? `；${cleanup.failed.length} 项未删除，已保留待处理` : ''
    const status = !snapshotRemoved || cleanup.failed.length ? 'warning' : 'success'
    this._log('purge', status, title, `${reason === 'expired' ? '到期自动删除' : '手动删除'}：已删除 ${counts}${tail}。`, {
      entryId: meta.id,
      reason,
      deletedFiles: cleanup.deletedFiles.length,
      deletedDirs: cleanup.deletedDirs.length,
      skipped: cleanup.skipped.length,
      failed: cleanup.failed.length,
    })
    return {
      entryId: meta.id,
      title,
      deletedFiles: cleanup.deletedFiles,
      deletedDirs: cleanup.deletedDirs,
      skipped: cleanup.skipped,
      failed: cleanup.failed,
      snapshotRemoved,
    }
  }

  async tick() {
    return this._run(async () => {
      this._pruneTokens()
      const now = this.clock()
      const results = []
      for (const id of await this.store.listEntryIds()) {
        const meta = await this.store.readMeta(id)
        if (!meta) continue
        const due = meta.status === 'purging' || meta.status === 'snapshot-pending'
          || (meta.status === 'trashed' && now >= meta.expiresAt)
        if (!due) continue
        results.push(await this._purgeEntry(meta, 'expired'))
      }
      if (results.length) await this.store.saveState()
      return { purged: results.length, results }
    })
  }

  async retryTask(taskId, { reconfirm = false } = {}) {
    return this._run(async () => {
      const state = this.store.getState()
      const task = state.tasks.find((item) => item.id === taskId)
      if (!task) throw new Error('待处理任务不存在。')
      if (task.status === 'needsReview' && !reconfirm) throw new Error('文件有变化，请先重新确认当前文件。')
      let candidate = task
      if (reconfirm) {
        const current = await inspectPath(task.path)
        if (current.kind !== task.kind || current.kind === 'missing' || current.kind === 'symlink' || current.kind === 'other' || current.kind === 'unreadable') {
          throw new Error('原位置现在不是可删除的普通文件或文件夹。')
        }
        candidate = { ...task, fingerprint: current.fingerprint, status: 'pending', error: null }
      }
      const outcome = await retryCleanupTask(candidate)
      if (outcome.resolved) {
        state.tasks = state.tasks.filter((item) => item.id !== taskId)
        this._log('retry', 'success', task.title, `已删除 ${path.basename(task.path)}${outcome.result.deletedDirs.length ? `，并移除 ${outcome.result.deletedDirs.length} 个空文件夹` : ''}。`)
      } else {
        Object.assign(task, outcome.task, { updatedAt: this.clock() })
        this._log('retry', 'warning', task.title, `删除仍未完成：${task.error}`)
      }
      await this.store.saveState()
      return { resolved: outcome.resolved, result: outcome.result, task: outcome.resolved ? null : { ...task } }
    })
  }

  async dismissTask(taskId) {
    return this._run(async () => {
      const state = this.store.getState()
      const task = state.tasks.find((item) => item.id === taskId)
      if (!task) throw new Error('待处理任务不存在。')
      state.tasks = state.tasks.filter((item) => item.id !== taskId)
      this._log('retry', 'info', task.title, `已保留文件，不再尝试删除：${task.path}。`, { path: task.path })
      await this.store.saveState()
      return { dismissed: true }
    })
  }

  async clearLogs() {
    return this._run(async () => {
      const count = this.store.getState().logs.length
      this.store.getState().logs = []
      await this.store.saveState()
      return { cleared: count }
    })
  }

  async captureWorkspaceSummary(sessionId, seq, summary) {
    if (!summary?.files?.length) return
    return this._run(async () => {
      const state = this.store.getState()
      const list = state.captures[sessionId] || []
      for (const file of summary.files) {
        const absolute = path.resolve(summary.cwd || '.', file.path)
        if (list.length >= 5000) list.shift()
        if (!list.some((item) => item.path === absolute && item.turn === summary.turn)) {
          list.push({ path: absolute, cwd: summary.cwd, turn: summary.turn, seq, at: this.clock() })
        }
      }
      state.captures[sessionId] = list
      await this.store.saveState()
    })
  }

  async captureWatchBatch(sessionId, { cwd, paths, at }) {
    if (!Array.isArray(paths) || paths.length === 0) return
    return this._run(async () => {
      const state = this.store.getState()
      const list = state.captures[sessionId] || []
      const seen = new Set(list.filter((item) => item.source === 'watch').map((item) => item.path))
      for (const target of paths) {
        if (seen.has(target)) continue
        seen.add(target)
        if (list.length >= 5000) list.shift()
        list.push({ path: target, cwd, source: 'watch', at: at || this.clock() })
      }
      state.captures[sessionId] = list
      await this.store.saveState()
    })
  }

  async revealTarget({ entryId, previewId, candidateId }) {
    await this._idle()
    this._pruneTokens()
    let candidate
    if (previewId) {
      candidate = this.previews.get(previewId)?.candidates.find((item) => item.id === candidateId)
    } else if (entryId) {
      candidate = (await this.store.readMeta(entryId))?.candidates?.find((item) => item.id === candidateId)
    }
    if (!candidate) throw new Error('找不到要打开的文件或文件夹。')
    return { path: candidate.path, kind: candidate.kind }
  }
}
