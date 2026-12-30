/**
 * @file Recycle bin service for DSH sessions.
 *
 * Orchestrates the lifecycle of trashed sessions: previewing candidates,
 * moving sessions into the trash, restoring them, and purging selected files
 * and expired entries. Inputs arrive as session, entry, preview, task, and
 * confirmation ids; outputs are plain DTOs consumed by the plugin UI.
 *
 * Boundaries:
 * - TrashStore persists state.json, per-entry meta.json, and snapshot.json.
 *   This module owns their lifecycle and ordering but never writes those files
 *   directly; TrashStore provides atomic JSON writes and quarantine.
 * - DSH Host (this.dsh) owns sessions, workspaces, archive/pin flags, running
 *   state, and UI publication. All session mutations go through its methods.
 * - The scanner only proposes candidates with evidence; this module decides
 *   safety, selection state, and deletion readiness.
 *
 * Invariants:
 * - Public mutations run through one serial queue so store state, in-memory
 *   tokens, and multi-step operations never interleave.
 * - A snapshot is durable before meta, and an entry is durable before the
 *   original session is removed. Restore removes the entry only after every
 *   member has been recreated.
 * - Confirmation tokens are short-lived, single-use, and bound to the exact
 *   selection plan; previews expire and are revalidated before deletion.
 * - Only explicitly selected, workspace-contained, non-link targets whose
 *   identity still matches the confirmed snapshot may be deleted.
 * - Unparseable or conflicting records are quarantined or left in place; one
 *   damaged entry must never cause unrelated sessions or files to be deleted.
 */
import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import { summarizeEvidence } from './scanner.js'
import { availabilityOf, cleanupSelection, inspectPath, resolveSafeTarget, retryCleanupTask } from './files.js'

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

/**
 * Collect a session and every descendant DSH deletes together with it.
 *
 * The same root-plus-(subagent|side) rule DSH uses for a permanent deletion:
 * only headers whose `origin` is `subagent` or `side` with a `parentSession`
 * are followed. The root comes first, traversal is breadth-first, and each id
 * appears once even if headers contain duplicates or cycles.
 *
 * @param {string} rootId Session id to delete.
 * @param {Array<{id: string, parentSession?: string, origin?: string}>} headers Session headers from DSH.
 * @returns {string[]} Root id followed by its deletable descendants.
 */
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

/**
 * Coordinates trash operations between the plugin store, DSH Host, and scanner.
 *
 * Every public mutation is serialized through `_run`, and reads that inspect
 * persisted state wait for that queue first. Preview and confirmation tokens
 * live only in memory and expire against the injected clock, so a restart
 * invalidates outstanding confirmations.
 */
export class RecycleService {
  /**
   * @param {object} options
   * @param {import('./store.js').TrashStore} options.store Durable trash storage.
   * @param {object} options.dsh DSH Host adapter for session/workspace reads and mutations.
   * @param {{scanCandidates: Function}} options.scanner Candidate scanner.
   * @param {() => number} [options.clock] Injectable clock for token and retention expiry.
   * @param {number} [options.retentionMs] How long a trashed entry is kept before expiry.
   * @param {Console} [options.logger] Logger for startup warnings.
   * @param {boolean} [options.includeReferencedFiles] Opt in to referenced-file candidates from scans.
   */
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

  /**
   * Queue an operation behind all earlier queued operations.
   *
   * `queue` always settles to a fulfilled promise, so one rejected operation
   * cannot poison later work, while the returned `run` still rejects to the
   * caller with the original error.
   *
   * @template T
   * @param {() => Promise<T>} operation
   * @returns {Promise<T>}
   */
  _run(operation) {
    const run = this.queue.then(operation)
    this.queue = run.catch(() => {})
    return run
  }

  /**
   * Wait for all previously queued work to settle without rethrowing its failure.
   * @returns {Promise<void>}
   */
  async _idle() {
    await this.queue.catch(() => {})
  }

  /**
   * Initialize storage and reconcile work interrupted in a previous process.
   *
   * Store-level quarantine warnings are surfaced as trash warnings, then
   * entries are recovered and recently restored sessions are republished on a
   * best-effort basis. A failure to publish must not block plugin startup.
   *
   * @returns {Promise<void>}
   */
  async init() {
    return this._run(async () => {
      await this.store.init()
      for (const recovered of this.store.recoveredFiles || []) {
        this._log('trash', 'warning', '回收站运行记录已保留', `无法解析 ${path.basename(recovered.file)}，已改名保留为 ${path.basename(recovered.backup)} 并继续运行；回收站条目会单独读取。`)
      }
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

  /**
   * Reconcile entries left mid-transition by a previous process.
   *
   * `pending-delete` entries may have removed zero, some, or all sessions
   * before a crash, so the snapshot is kept and partial outcomes are marked
   * incomplete for a later restore to finish. `restoring` entries resume from
   * the snapshot only when it is valid; otherwise the entry returns to
   * `trashed` without touching live sessions. An unreadable meta is
   * quarantined and skipped so one damaged entry cannot hide the others.
   */
  async _recover() {
    for (const id of await this.store.listEntryIds()) {
      let meta
      try {
        meta = await this.store.readMeta(id)
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error
        // Isolate the damaged entry: move meta aside and leave its snapshot
        // and every other entry untouched.
        const backup = await this.store.quarantine(path.join(this.store.entryDir(id), 'meta.json'))
        this._log('trash', 'error', '无法读取的回收站记录', `条目 ${id} 的元数据无法解析，已改名保留为 ${path.basename(backup)}；未删除对话、文件或快照。`, { entryId: id })
        continue
      }
      if (!meta) continue
      if (meta.status === 'pending-delete') {
        // The original sessions were being removed when the process stopped.
        // Keep the snapshot in all cases and record what actually remains.
        const members = Array.isArray(meta.members) && meta.members.length > 0
          ? meta.members
          : [{ id: meta.rootSessionId }]
        const present = []
        let unknown = false
        for (const member of members) {
          try {
            if (await this.dsh.exists(member.id)) present.push(member.id)
          } catch {
            unknown = true
          }
        }
        if (unknown) {
          // Existence could not be checked; require an explicit user retry.
          meta.status = 'trashed'
          meta.restoreIncomplete = true
          meta.restoreWarning = '启动时无法确认上次移入的对话是否已删除，已保留快照；可再次尝试恢复。'
          await this.store.writeMeta(id, meta)
          this._log('trash', 'warning', meta.title, meta.restoreWarning, { entryId: id })
        } else if (present.length === members.length) {
          // Nothing was removed yet, so the interrupted move can be dropped.
          await this.store.removeEntry(id)
        } else if (present.length === 0) {
          // All sessions are gone; retain the entry as ordinary recoverable trash.
          meta.status = 'trashed'
          meta.restoreWarning = '上次移入回收站时程序中断；已保留快照，可恢复对话。'
          await this.store.writeMeta(id, meta)
          this._log('trash', 'warning', meta.title, meta.restoreWarning, { entryId: id })
        } else {
          // Some members were removed; allow resume to fill only the gaps.
          meta.status = 'trashed'
          meta.restoreIncomplete = true
          meta.restoreWarning = '上次移入回收站时部分对话可能已被移除，已保留快照；再次恢复会补齐缺失对话。'
          await this.store.writeMeta(id, meta)
          this._log('trash', 'warning', meta.title, meta.restoreWarning, { entryId: id })
        }
      } else if (meta.status === 'restoring') {
        let snapshot
        try {
          snapshot = await this.store.readSnapshot(id)
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error
          snapshot = undefined
        }
        if (!this._validSnapshot(snapshot)) {
          // A damaged snapshot cannot drive session creation; keep live data intact.
          meta.status = 'trashed'
          meta.restoreWarning = '上次恢复中断，但回收站中的记录无法读取，未覆盖现有对话。'
          await this.store.writeMeta(id, meta)
          this._log('restore', 'error', meta.title, meta.restoreWarning, { entryId: id })
          continue
        }
        try {
          await this._finishRestore(meta, snapshot, { resume: true })
        } catch {
          // The helper keeps the snapshot for another recovery attempt and records the error.
        }
      }
    }
    await this.store.saveState()
  }

  /**
   * Append one bounded operation log record to in-memory store state.
   * The caller is responsible for `saveState()`.
   */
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
      // Capture hooks are optional and best-effort; they must not block trash work.
      return []
    }
  }

  /**
   * Read the whole deletion group as DSH currently sees it, including full
   * member content used for signing and snapshots.
   */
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
      // Live captures may not be persisted yet; merge and dedupe by path and
      // turn so preview evidence does not change with persistence timing.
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

  _rootsOf(meta) {
    return [...new Set([...(meta.roots || []), ...(meta.members || []).map((member) => member.cwd)].filter(Boolean))]
  }

  _memberDigest(member) {
    // Cover everything restore depends on so any content or history change
    // invalidates a preview made from an older copy.
    return createHash('sha256').update(JSON.stringify({
      id: member.id,
      header: member.header,
      inheritedEventCount: member.inheritedEventCount,
      events: member.events,
    })).digest('hex')
  }

  _groupSignature(members) {
    // Sort by id so the signature is independent of DSH's listing order.
    return JSON.stringify(members
      .map((member) => ({ id: member.id, digest: this._memberDigest(member) }))
      .sort((a, b) => a.id.localeCompare(b.id)))
  }

  /**
   * Describe the current trash view for the UI.
   *
   * Waits for queued mutations so entries, tasks, and logs are consistent.
   * Candidate availability is rechecked against the live filesystem, expired
   * entries stay visible until `tick` purges them, and only selected
   * `available`/`changed` candidates count toward the selection totals.
   *
   * @returns {Promise<object>} Entries, archived sessions, tasks, recent logs, and stats.
   */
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
      // Archived child sessions are hidden with their parent, not listed as
      // independently restorable items.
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

  async _decorateCandidate(candidate, roots) {
    let availability = await availabilityOf(candidate)
    if (availability.status === 'available' || availability.status === 'changed') {
      // Surface workspace and link protection before selection, not only at delete time.
      const safeTarget = await resolveSafeTarget(candidate.path, roots)
      if (!safeTarget) availability = { status: 'protected' }
    }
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
    const roots = this._rootsOf(meta)
    const candidates = []
    for (const candidate of meta.candidates || []) {
      candidates.push(await this._decorateCandidate(candidate, roots))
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

  /**
   * Scan a session group and issue a short-lived preview token.
   *
   * Rejects missing sessions, running members, and subagent/side children
   * that have a live parent (their root group owns lifecycle). Scanning is
   * read-only: it gathers evidence and safe roots, never deletes. The issued
   * preview is bound to the current group content signature, excludes the
   * trash directory from candidates, and expires after PREVIEW_TTL.
   *
   * @param {string} sessionId Root session id to move to trash.
   * @returns {Promise<object>} Preview token with expiry and decorated candidates.
   */
  async previewTrash(sessionId) {
    return this._run(async () => {
      if (!sessionId || typeof sessionId !== 'string') throw new Error('缺少对话编号。')
      const { members, records } = await this._membersForGroup(sessionId)
      const headers = records.map((record) => record.header)
      const target = headers.find((header) => header.id === sessionId)
      if (!target) throw new Error('找不到该对话，可能已被删除。')
      // Subagent and side sessions are moved and restored with their root.
      if (target.parentSession && headers.some((header) => header.id === target.parentSession)) {
        throw new Error('这是关联的子对话或分支对话，请从它的主对话一并移入回收站；它们会一起保留和恢复。')
      }
      // A running turn may still be writing files or session state.
      for (const member of members) {
        if (this.dsh.isRunning(member.id)) throw new Error('对话正在运行，请先停止后再移入回收站。')
      }
      const captures = this._captureFor(members)
      // Scan evidence only proposes candidates; commit re-inspects them.
      const scan = await this.scanner.scanCandidates(members, captures, {
        defaultCwd: target.cwd,
        excludePaths: [this.store.root],
        includeReferencedFiles: this.includeReferencedFiles,
      })
      const title = await this._titleFor(sessionId, members)
      const workspace = this.dsh.workspaceOf(sessionId)
      const previewId = randomUUID()
      const expiresAt = this.clock() + PREVIEW_TTL
      // Bind the token to the full group signature so commit can detect edits
      // or membership changes that happened after the user saw the preview.
      this.previews.set(previewId, {
        previewId, sessionId, expiresAt, members, candidates: scan.candidates, roots: scan.roots,
        signature: this._groupSignature(members), title: title.title, createdAt: this.clock(),
      })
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
        candidates: await Promise.all(scan.candidates.map(async (candidate) => this._decorateCandidate({ ...candidate, selected: false }, scan.roots))),
        candidatesTruncated: scan.truncated || scan.historicalTruncated,
        totalDetected: scan.totalDetected,
        retentionMs: this.retentionMs,
      }
    })
  }

  /** Drop expired preview and confirmation tokens; use sites also recheck expiry. */
  _pruneTokens() {
    const now = this.clock()
    for (const [id, token] of this.previews) if (token.expiresAt <= now) this.previews.delete(id)
    for (const [id, token] of this.confirmations) if (token.expiresAt <= now) this.confirmations.delete(id)
  }

  /**
   * Persist a trash entry and then remove its session group from DSH.
   *
   * Validates the live preview, rejects unknown selected ids, and abandons the
   * preview if the group's content signature changed or a member is running.
   * Each selected target is re-resolved inside the recorded roots and
   * re-inspected against its preview kind, size, mtime, and fingerprint.
   * The snapshot is written before meta; only after both are durable is the
   * session deleted. If DSH throws while the root still exists, the new entry
   * is removed and the source stays untouched. If the root is already gone,
   * the entry is kept as `trashed` with a warning. The preview is consumed on
   * success and discarded when it becomes stale.
   *
   * @param {{previewId: string, selectedIds?: string[]}} input
   * @returns {Promise<object>} Decorated trash entry.
   */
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
      let fresh
      try {
        fresh = await this._membersForGroup(preview.sessionId)
      } catch {
        this.previews.delete(previewId)
        throw new Error('对话在预览后发生了变化或已不存在，请重新打开预览。')
      }
      // Force the user to review again if content or membership changed.
      if (this._groupSignature(fresh.members) !== preview.signature) {
        this.previews.delete(previewId)
        throw new Error('对话在预览后发生了变化，请重新打开预览。')
      }
      const activeMembers = fresh.members
      // Reject a turn that started while the preview was open.
      for (const member of activeMembers) {
        if (this.dsh.isRunning(member.id)) throw new Error('对话已开始运行，已取消移入回收站。')
      }

      const candidates = []
      const roots = preview.roots || activeMembers.map((member) => member.header?.cwd).filter(Boolean)
      for (const candidate of preview.candidates) {
        const copy = { ...candidate, evidence: [...candidate.evidence] }
        if (selectedSet.has(copy.id)) {
          // The workspace root or intermediate links may have changed since
          // preview; only delete the same safe target the user confirmed.
          const safeTarget = await resolveSafeTarget(copy.path, roots)
          if (!safeTarget) throw new Error(`文件不在允许的工作区内，或经过了链接、联接点，请重新确认：${copy.path}`)
          const current = await inspectPath(safeTarget.path)
          // Any identity change requires a new preview rather than deleting
          // something the user has not seen.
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
      const members = activeMembers.map((member) => {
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
      const title = await this._titleFor(preview.sessionId, activeMembers)
      const workspace = this.dsh.workspaceOf(preview.sessionId)
      const snapshotMembers = activeMembers.map((member, index) => ({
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
        cwd: activeMembers[0].header?.cwd || '',
        roots,
        workspaceTitle: workspace?.title || '',
        workspaceOrders,
        archived: this.dsh.isArchived(preview.sessionId),
        members,
        candidates,
        pruneEmptyDirs: true,
        candidatesTruncated: Boolean(preview.candidatesTruncated),
      }
      try {
        // Snapshot must be durable before meta: meta is the commit point that
        // makes the entry discoverable, and pending-delete recovery can then
        // rely on a complete snapshot.
        await this.store.writeSnapshot(id, { version: 1, rootSessionId: preview.sessionId, members: snapshotMembers })
        await this.store.writeMeta(id, meta)
      } catch (error) {
        // No session has been removed yet, so discard the half-written entry.
        await this.store.removeEntry(id).catch(() => {})
        throw new Error(`无法保存对话记录，未删除任何对话：${error?.message || error}`)
      }

      let warning
      try {
        // A conversation opened in the UI can still own its persistence writer
        // even while idle. Release that exact Agent first so the native
        // deletion can take the write lock. Running turns were refused above.
        if (this.dsh.releaseLiveSession) await this.dsh.releaseLiveSession(preview.sessionId)
        const latest = await this._membersForGroup(preview.sessionId)
        // Recheck after releasing the writer: a turn may have started or the
        // persisted content may have changed while the snapshot was written.
        if (this._groupSignature(latest.members) !== preview.signature) {
          throw new Error('检测到对话内容或成员在确认期间发生了变化，已取消移入回收站')
        }
        for (const member of latest.members) {
          if (this.dsh.isRunning(member.id)) throw new Error('对话已开始运行，已取消移入回收站')
        }
        await this.dsh.deleteSession(preview.sessionId)
      } catch (error) {
        // DSH may have removed the root and still thrown; keep the durable
        // entry for recovery in that case. Only roll back if the root exists.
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

  /**
   * Restore a trashed entry to its pre-trash sessions and list placement.
   *
   * Validates the snapshot before mutating DSH. Unless the entry was left
   * incomplete by an earlier attempt, any existing target session id aborts
   * the restore to avoid overwriting live data. A damaged snapshot aborts
   * without changes. `purging` is accepted so a user can still recover an
   * entry whose cleanup was interrupted.
   *
   * @param {string} entryId
   * @returns {Promise<{restoredIds: string[], title: string, notes: string[]}>}
   */
  async restore(entryId) {
    return this._run(async () => {
      const meta = await this.store.readMeta(entryId)
      if (!meta) throw new Error('回收站中没有这个条目，可能已恢复或删除。')
      if (!['trashed', 'purging'].includes(meta.status)) throw new Error('该对话正在清理或恢复，请稍后再试。')
      let snapshot
      try {
        snapshot = await this.store.readSnapshot(entryId)
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error
        // Treat a damaged snapshot like a missing one and refuse before writing.
        snapshot = undefined
      }
      if (!this._validSnapshot(snapshot)) throw new Error('回收站中的记录已损坏，未执行恢复。')
      if (meta.restoreIncomplete !== true) {
        // Incomplete restores already own their surviving members; otherwise an
        // id collision could overwrite a live session.
        for (const member of snapshot.members) {
          if (await this.dsh.exists(member.id)) throw new Error('目标对话编号已存在，为避免覆盖，没有执行恢复。')
        }
      }
      return this._finishRestore(meta, snapshot, { resume: meta.restoreIncomplete === true })
    })
  }

  _validSnapshot(snapshot) {
    return Boolean(snapshot && Array.isArray(snapshot.members) && snapshot.members.length > 0
      && snapshot.members.every((member) => member && typeof member.id === 'string' && member.header && typeof member.header === 'object'))
  }

  /**
   * Recreate snapshot members and delete the trash entry only on full success.
   *
   * Writes `restoring` before mutating DSH so a crash resumes from the
   * snapshot. Resume mode skips members that already exist, letting a repeat
   * restore fill gaps without recreating or overwriting them. On failure,
   * newly created members are removed best-effort, still-present members mark
   * the entry `restoreIncomplete`, and the entry plus snapshot are retained
   * for a later attempt.
   *
   * @param {object} meta Trash entry metadata.
   * @param {{members: object[]}} snapshot Validated snapshot to restore.
   * @param {{resume?: boolean}} [options] Resume an interrupted restore.
   * @returns {Promise<{restoredIds: string[], title: string, notes: string[]}>}
   */
  async _finishRestore(meta, snapshot, { resume = false } = {}) {
    meta.status = 'restoring'
    // Persist the intermediate state first so startup recovery can resume.
    await this.store.writeMeta(meta.id, meta)
    const created = []
    const notes = []
    try {
      for (const member of snapshot.members) {
        // Resume must preserve members that already exist.
        if (resume && await this.dsh.exists(member.id)) continue
        await this.dsh.createSession(member)
        created.push(member.id)
      }
      for (const member of snapshot.members) {
        let workspaceId = member.workspaceId
        if (workspaceId && !this.dsh.workspaceById(workspaceId)) {
          // Fall back to a directory match or leave unassigned rather than fail restore.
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
        // Reapply order from the tail relative to the next surviving session;
        // missing sessions or workspaces are skipped without failing restore.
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
    } catch (error) {
      for (const id of created) {
        try {
          if (await this.dsh.exists(id)) await this.dsh.deleteSession(id)
        } catch {
          // Keep the snapshot; a later recovery can resume from the remaining members.
        }
      }
      const leftovers = []
      // Record what still exists so a later restore knows whether it can resume.
      for (const member of snapshot.members) {
        try {
          if (await this.dsh.exists(member.id)) leftovers.push(member.id)
        } catch {
          leftovers.push(member.id)
        }
      }
      meta.status = 'trashed'
      meta.restoreIncomplete = leftovers.length > 0
      meta.restoreWarning = leftovers.length
        ? '上次恢复未完成，已保留回收站中的记录；可以再次尝试恢复。'
        : undefined
      await this.store.writeMeta(meta.id, meta).catch(() => {})
      this._log('restore', 'error', meta.title, `恢复失败：${error?.message || error}`, { entryId: meta.id })
      await this.store.saveState()
      throw new Error(`恢复失败：${error?.message || error}`)
    }
    await this.store.removeEntry(meta.id)
    this._log('restore', 'success', meta.title, notes.length ? `已恢复到移入回收站前的状态。${[...new Set(notes)].join(' ')}` : '已恢复到移入回收站前的状态。', { entryId: meta.id, sessionId: snapshot.members[0].id })
    await this.store.saveState()
    return { restoredIds: snapshot.members.map((member) => member.id), title: meta.title, notes: [...new Set(notes)] }
  }

  /**
   * Replace which candidates of a trashed entry are selected for purge.
   *
   * Only `trashed` entries are editable. Requested candidates are re-resolved
   * within recorded roots and re-inspected; missing, link, changed-kind, or
   * unsafe candidates are deselected and reported in `rejected`. Newly selected
   * or explicitly reconfirmed candidates store the current fingerprint, size,
   * and mtime; keeping an already selected candidate without reconfirming does
   * not refresh its confirmation. `pruneEmptyDirs` is changed only when a
   * boolean is supplied. Persists meta and logs the selection.
   *
   * @param {string} entryId
   * @param {{selectedIds?: string[], reconfirmIds?: string[], pruneEmptyDirs?: boolean}} [input]
   * @returns {Promise<{entry: object, rejected: string[]}>}
   */
  async updateSelection(entryId, { selectedIds = [], reconfirmIds = [], pruneEmptyDirs } = {}) {
    return this._run(async () => {
      const meta = await this.store.readMeta(entryId)
      if (!meta || meta.status !== 'trashed') throw new Error('该对话已不能更改要删除的文件。')
      const wanted = new Set(Array.isArray(selectedIds) ? selectedIds : [])
      const reconfirm = new Set(Array.isArray(reconfirmIds) ? reconfirmIds : [])
      const rejected = []
      const roots = this._rootsOf(meta)
      for (const candidate of meta.candidates || []) {
        const wasSelected = Boolean(candidate.selected)
        if (!wanted.has(candidate.id)) {
          candidate.selected = false
          candidate.selectedFingerprint = null
          candidate.selectedAt = null
          continue
        }
        const safeTarget = await resolveSafeTarget(candidate.path, roots)
        if (!safeTarget) {
          candidate.selected = false
          candidate.selectedFingerprint = null
          candidate.selectedAt = null
          rejected.push(candidate.path)
          continue
        }
        const current = await inspectPath(safeTarget.path)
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
          // Keep the earlier confirmation so an unnoticed change cannot be
          // approved merely by updating the selection set.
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

  /**
   * Create a short-lived, single-use token that confirms a purge selection.
   *
   * The token records the entry ids and each entry's `_purgePlan`, capturing
   * selected ids, paths, fingerprints, and the empty-directory pruning flag.
   * `purgeWithToken` rejects it if any plan differs, so edits between prepare
   * and confirm cannot delete a different set. Includes entries in trash-like
   * states only and throws when nothing is actionable. Does not delete files.
   *
   * @param {{entryIds?: string[], all?: boolean}} [input]
   * @returns {Promise<{token: string, expiresAt: number, summary: object}>}
   */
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
      const plans = new Map(entries.map((entry) => [entry.id, this._purgePlan(entry)]))
      this.confirmations.set(token, { token, type: 'purge', entryIds: entries.map((entry) => entry.id), plans, expiresAt })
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

  /**
   * Canonical description of what purge would delete for one entry.
   * Windows paths are compared case-insensitively, and sorting plus the
   * recorded fingerprints bind a confirmation to exact intent.
   */
  _purgePlan(meta) {
    const selected = (meta.candidates || [])
      .filter((candidate) => candidate.selected)
      .map((candidate) => ({
        id: candidate.id,
        kind: candidate.kind,
        path: pathKey(candidate.path),
        selectedFingerprint: candidate.selectedFingerprint || null,
      }))
      .sort((a, b) => a.id.localeCompare(b.id))
    return JSON.stringify({ pruneEmptyDirs: meta.pruneEmptyDirs !== false, selected })
  }

  /**
   * Execute a prepared purge after re-checking each entry's plan.
   *
   * The token is consumed before validation, so it is single-use even when a
   * check fails. Entry plans are compared with `_purgePlan`; the first mismatch
   * aborts the whole request before any entry is purged. Purged entries delete
   * their selected files, record cleanup failures as tasks, and then remove
   * their snapshot directory.
   *
   * @param {string} token Confirmation token from `preparePurge`.
   * @returns {Promise<{results: object[]}>} Per-entry purge results.
   */
  async purgeWithToken(token) {
    return this._run(async () => {
      this._pruneTokens()
      const confirmation = this.confirmations.get(token)
      if (!confirmation || confirmation.type !== 'purge') throw new Error('确认已过期，请重新发起删除。')
      // Consume before validation so a failed confirmation cannot be reused
      // against a plan the user has not seen.
      this.confirmations.delete(token)
      const entries = []
      for (const id of confirmation.entryIds) {
        const meta = await this.store.readMeta(id)
        if (!meta) continue
        const expected = confirmation.plans?.get(id)
        if (expected !== undefined && expected !== this._purgePlan(meta)) {
          this._log('purge', 'warning', meta.title, '确认后要删除的文件发生了变化，已取消本次删除，请重新发起。', { entryId: id })
          await this.store.saveState()
          throw new Error('要删除的文件选择在确认后发生了变化，请重新发起删除。')
        }
        entries.push(meta)
      }
      const results = []
      for (const meta of entries) {
        results.push(await this._purgeEntry(meta, 'manual'))
      }
      await this.store.saveState()
      return { results }
    })
  }

  _upsertTask(task) {
    // One task per entry and path; retries update the record in place.
    const state = this.store.getState()
    const existing = state.tasks.find((item) => item.path === task.path && item.entryId === task.entryId)
    const now = this.clock()
    if (existing) {
      Object.assign(existing, task, { updatedAt: now })
    } else {
      state.tasks.push({ id: randomUUID(), createdAt: now, updatedAt: now, ...task })
    }
  }

  /**
   * Purge one entry: delete selected paths, persist failed cleanup tasks, then
   * remove the snapshot directory. Shared selections are skipped, and a
   * snapshot that cannot be removed is left as `snapshot-pending` for retry.
   *
   * @param {object} meta Trash entry metadata.
   * @param {'manual' | 'expired'} reason Whether the purge was user-confirmed or due.
   * @returns {Promise<object>} Deleted, skipped, and failed items for this entry.
   */
  async _purgeEntry(meta, reason) {
    const title = meta.title
    if (meta.status === 'snapshot-pending') {
      // Only the metadata directory remains; retry removal without touching files.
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
    // Mark purging before touching the filesystem so a crash leaves an entry
    // that `tick` finishes instead of one that looks untouched.
    await this.store.writeMeta(meta.id, meta)
    const shared = new Set()
    // Selections still claimed by other live entries are protected so purging
    // this entry cannot delete a path another confirmed selection relies on.
    for (const id of await this.store.listEntryIds()) {
      if (id === meta.id) continue
      const other = await this.store.readMeta(id)
      if (!other || other.status === 'snapshot-pending') continue
      for (const candidate of other.candidates || []) {
        if (candidate.selected) shared.add(pathKey(candidate.path))
      }
    }
    const cleanup = await cleanupSelection(meta, {
      isShared: (target) => shared.has(pathKey(target)),
      pruneEmptyDirs: meta.pruneEmptyDirs !== false,
    })
    for (const failed of cleanup.failed) {
      // Persist retry intent before dropping the snapshot.
      this._upsertTask({
        entryId: meta.id,
        title,
        path: failed.path,
        kind: failed.kind,
        status: failed.status,
        error: failed.error,
        fingerprint: failed.fingerprint,
        cwds: failed.cwds,
        roots: meta.roots || failed.cwds,
        pruneEmptyDirs: meta.pruneEmptyDirs !== false,
      })
    }
    let snapshotRemoved = false
    try {
      await this.store.removeEntry(meta.id)
      snapshotRemoved = true
      // Drop capture history only after the snapshot directory is gone; a
      // failed removal keeps the entry recoverable as snapshot-pending.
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

  /**
   * Purge expired trash entries and converge interrupted cleanups.
   *
   * Entries still in `trashed` are due once retention expires; entries left in
   * `purging` or `snapshot-pending` are always due so earlier failures finish
   * on later ticks. Each entry goes through the same selection, fingerprint,
   * and shared-path checks as a manual purge. Serialized with other mutations.
   *
   * @returns {Promise<{purged: number, results: object[]}>}
   */
  async tick() {
    return this._run(async () => {
      this._pruneTokens()
      const now = this.clock()
      const results = []
      for (const id of await this.store.listEntryIds()) {
        const meta = await this.store.readMeta(id)
        if (!meta) continue
        // Include leftover purging/pending entries regardless of expiry so
        // interrupted cleanup eventually completes.
        const due = meta.status === 'purging' || meta.status === 'snapshot-pending'
          || (meta.status === 'trashed' && now >= meta.expiresAt)
        if (!due) continue
        results.push(await this._purgeEntry(meta, 'expired'))
      }
      if (results.length) await this.store.saveState()
      return { purged: results.length, results }
    })
  }

  /**
   * Retry one pending cleanup task, optionally accepting the file's current identity.
   *
   * `needsReview` tasks require `reconfirm: true`. Reconfirm re-inspects the
   * path and adopts the current fingerprint only when it is still a regular
   * file or directory, not a link, special file, or unreadable path. Targets
   * still selected by another non-pending entry are not retried, preserving
   * that entry's claim. On success the task is removed; otherwise its error
   * and update time are stored. Throws if the task is missing or needs review.
   *
   * @param {string} taskId
   * @param {{reconfirm?: boolean}} [options]
   * @returns {Promise<{resolved: boolean, result: object | undefined, task: object | null}>}
   */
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
      const shared = new Set()
      // Respect selections owned by other live entries; the user must resolve
      // that entry first instead of this retry consuming its target.
      for (const id of await this.store.listEntryIds()) {
        if (id === task.entryId) continue
        const other = await this.store.readMeta(id)
        if (!other || other.status === 'snapshot-pending') continue
        for (const item of other.candidates || []) {
          if (item.selected) shared.add(pathKey(item.path))
        }
      }
      const outcome = await retryCleanupTask(candidate, { isShared: (target) => shared.has(pathKey(target)) })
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

  /**
   * Forget a pending cleanup task without touching the file on disk.
   * Throws if the task no longer exists.
   *
   * @param {string} taskId
   * @returns {Promise<{dismissed: true}>}
   */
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

  /**
   * Clear the bounded operation log in memory and on disk.
   * @returns {Promise<{cleared: number}>} Number of removed log records.
   */
  async clearLogs() {
    return this._run(async () => {
      const count = this.store.getState().logs.length
      this.store.getState().logs = []
      await this.store.saveState()
      return { cleared: count }
    })
  }

  /**
   * Record files from a workspace summary as advisory scan evidence.
   *
   * Evidence only influences which candidates a preview proposes; it is never
   * a deletion list. Paths are resolved against the summary cwd, duplicates by
   * path and turn are skipped, and the per-session list is capped. No state is
   * touched when no files are reported; otherwise the bounded list is saved.
   *
   * @param {string} sessionId
   * @param {number} seq
   * @param {{cwd?: string, turn?: string | number, files: Array<{path: string}>}} summary
   * @returns {Promise<void>}
   */
  async captureWorkspaceSummary(sessionId, seq, summary) {
    if (!summary?.files?.length) return
    return this._run(async () => {
      const state = this.store.getState()
      const list = state.captures[sessionId] || []
      for (const file of summary.files) {
        const absolute = path.resolve(summary.cwd || '.', file.path)
        // Bound per-session evidence so long-lived sessions cannot grow state
        // without limit; the oldest record is dropped first.
        if (list.length >= 5000) list.shift()
        if (!list.some((item) => item.path === absolute && item.turn === summary.turn)) {
          list.push({ path: absolute, cwd: summary.cwd, turn: summary.turn, seq, at: this.clock() })
        }
      }
      state.captures[sessionId] = list
      await this.store.saveState()
    })
  }

  /**
   * Record paths observed by the workspace watcher as advisory scan evidence.
   *
   * Only paths not already recorded from the watcher are appended; summary
   * captures remain untouched. Input is ignored unless `paths` is a non-empty
   * array, and the bounded per-session list is persisted.
   *
   * @param {string} sessionId
   * @param {{cwd?: string, paths?: string[], at?: number}} batch
   * @returns {Promise<void>}
   */
  async captureWatchBatch(sessionId, { cwd, paths, at }) {
    if (!Array.isArray(paths) || paths.length === 0) return
    return this._run(async () => {
      const state = this.store.getState()
      const list = state.captures[sessionId] || []
      // Watcher events can repeat; dedupe by watcher-recorded path so evidence
      // does not grow from repeated notifications.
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

  /**
   * Resolve a preview or trash candidate to the real path the UI may reveal.
   *
   * Read-only. The candidate must still resolve inside the recorded workspace
   * roots without links or junctions. Throws when the candidate is missing or
   * no longer has a safe target.
   *
   * @param {{entryId?: string, previewId?: string, candidateId: string}} input
   * @returns {Promise<{path: string, kind: string}>}
   */
  async revealTarget({ entryId, previewId, candidateId }) {
    await this._idle()
    this._pruneTokens()
    let candidate
    let roots
    if (previewId) {
      const preview = this.previews.get(previewId)
      candidate = preview?.candidates.find((item) => item.id === candidateId)
      roots = preview?.roots || preview?.members?.map((member) => member.cwd)
    } else if (entryId) {
      const meta = await this.store.readMeta(entryId)
      candidate = meta?.candidates?.find((item) => item.id === candidateId)
      roots = meta ? this._rootsOf(meta) : undefined
    }
    if (!candidate) throw new Error('找不到要打开的文件或文件夹。')
    const safeTarget = await resolveSafeTarget(candidate.path, roots)
    if (!safeTarget) throw new Error('原位置已不在允许的工作区内，或经过了链接、联接点。')
    return { path: safeTarget.path, kind: candidate.kind }
  }
}
