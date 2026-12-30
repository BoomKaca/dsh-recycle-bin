import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readdir, readFile, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { RecycleService, collectDeletionSet } from '../lib/service.js'
import { TrashStore } from '../lib/store.js'
import { scanCandidates } from '../lib/scanner.js'
import { buildActivityWindows, scanHistoricalWindows } from '../lib/history.js'
import { WorkspaceWatchRegistry } from '../lib/watch.js'
import { candidateId, cleanupSelection, inspectPath } from '../lib/files.js'
import { releaseAgentLifecycle } from '../index.js'

const HOUR = 60 * 60 * 1000

class FakeDsh {
  constructor() {
    this.sessions = new Map()
    this.workspaces = new Map()
    this.archived = []
    this.pinned = []
    this.running = new Set()
    this.titles = new Map()
    this.failDelete = null
    this.failCreate = null
    this.published = []
  }

  addSession(id, { cwd, events = [], parentSession, origin, archived = false, pinned = false, workspaceId = 'w1', title = id } = {}) {
    const header = { version: 4, id, createdAt: Date.now(), cwd, isSeeded: false, ...(parentSession ? { parentSession } : {}), ...(origin ? { origin } : {}) }
    this.sessions.set(id, { id, header, inheritedEventCount: 0, events })
    this.titles.set(id, { title, updatedAt: Date.now() })
    if (!this.workspaces.has(workspaceId)) this.workspaces.set(workspaceId, { id: workspaceId, title: '测试工作区', sessionIds: [] })
    if (!this.workspaces.get(workspaceId).sessionIds.includes(id)) this.workspaces.get(workspaceId).sessionIds.push(id)
    if (archived) this.archived.push(id)
    if (pinned) this.pinned.push(id)
    return header
  }

  async listSessions() {
    return [...this.sessions.values()].map((session) => ({ header: session.header, live: false, persisted: true }))
  }
  async readSession(id) {
    const session = this.sessions.get(id)
    if (!session) throw new Error('not found')
    return JSON.parse(JSON.stringify({ session: session.header, inheritedEventCount: session.inheritedEventCount, events: session.events }))
  }
  async exists(id) { return this.sessions.has(id) }
  async deleteSession(id) {
    if (this.failDelete) throw this.failDelete
    const headers = [...this.sessions.values()].map((item) => item.header)
    const ids = collectDeletionSet(id, headers)
    for (const member of ids) {
      if (!this.sessions.has(member)) continue
      this.sessions.delete(member)
      this.archived = this.archived.filter((value) => value !== member)
      this.pinned = this.pinned.filter((value) => value !== member)
      for (const workspace of this.workspaces.values()) workspace.sessionIds = workspace.sessionIds.filter((value) => value !== member)
    }
    return ids
  }
  async createSession(member) {
    if (this.failCreate) {
      const error = this.failCreate
      this.failCreate = null
      throw error
    }
    if (this.sessions.has(member.id)) throw new Error('exists')
    this.sessions.set(member.id, JSON.parse(JSON.stringify(member)))
  }
  async titleFor(id) { return this.titles.get(id) }
  isRunning(id) { return this.running.has(id) }
  archivedIds() { return this.archived }
  pinnedIds() { return this.pinned }
  isArchived(id) { return this.archived.includes(id) }
  workspaceOf(id) { for (const workspace of this.workspaces.values()) if (workspace.sessionIds.includes(id)) return workspace }
  workspaceById(id) { return this.workspaces.get(id) }
  async findWorkspaceForDirectory() { return undefined }
  async attachSession(workspaceId, sessionId) {
    const workspace = this.workspaces.get(workspaceId)
    if (!workspace.sessionIds.includes(sessionId)) workspace.sessionIds.push(sessionId)
  }
  async reorderSession(workspaceId, sessionId, beforeId) {
    const workspace = this.workspaces.get(workspaceId)
    workspace.sessionIds = workspace.sessionIds.filter((id) => id !== sessionId)
    const index = beforeId === undefined ? workspace.sessionIds.length : workspace.sessionIds.indexOf(beforeId)
    workspace.sessionIds.splice(index < 0 ? workspace.sessionIds.length : index, 0, sessionId)
  }
  async archiveSession(id) {
    this.pinned = this.pinned.filter((value) => value !== id)
    if (!this.archived.includes(id)) this.archived.push(id)
  }
  async pinSession(id) {
    this.archived = this.archived.filter((value) => value !== id)
    if (!this.pinned.includes(id)) this.pinned.unshift(id)
  }
  liveWorkspaceCaptures() { return [] }
  async publishRestoredSession(id) {
    this.published.push(id)
    return { published: true }
  }
}

async function fixture(options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-chat-recycle-bin-'))
  const work = path.join(root, 'work')
  await mkdir(work, { recursive: true })
  const dsh = new FakeDsh()
  const store = new TrashStore(path.join(root, 'data'))
  let now = Date.now()
  const service = new RecycleService({ store, dsh, scanner: { scanCandidates }, clock: () => now, retentionMs: 72 * HOUR, logger: { info() {}, warn() {} }, includeReferencedFiles: options.includeReferencedFiles === true })
  await service.init()
  return {
    root, work, dsh, store, service,
    advance(ms) { now += ms },
    now() { return now },
    async cleanup() { await rm(root, { recursive: true, force: true }) },
  }
}

function toolCall(seq, name, args, cwd) {
  return [
    { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
    { type: 'tool/call', seq, time: seq, data: { turn: 1, step: 1, callId: `call-${seq}`, name, arguments: JSON.stringify(args) } },
    { type: 'tool/result', seq: seq * 10000 + 1, time: seq, data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: `call-${seq}`, isError: false, content: [] } } },
  ]
}

async function write(target, content) {
  await mkdir(path.dirname(target), { recursive: true })
  await writeFile(target, content)
}

test('extended discovery lists reads, command references and message mentions as uncertain candidates', async () => {
  const f = await fixture({ includeReferencedFiles: true })
  try {
    const summary = path.join(f.work, 'report', 'summary.md')
    const script = path.join(f.work, 'scripts', 'gen.js')
    const notes = path.join(f.work, 'notes.md')
    const empty = path.join(f.work, 'empty-out')
    await write(summary, 'summary')
    await write(script, 'console.log("x")')
    await write(notes, 'notes')
    await mkdir(empty)
    f.dsh.addSession('s1', {
      cwd: f.work,
      events: [
        { type: 'user/message', seq: 0, time: 0, data: { content: [{ type: 'text', text: `请创建空目录 ${empty}；然后读取脚本。` }] } },
        ...toolCall(1, 'write', { path: summary, content: 'summary' }, f.work),
        ...toolCall(2, 'read', { path: notes }, f.work),
        ...toolCall(3, 'bash', { command: '"C:\\Program Files\\nodejs\\node.exe" scripts/gen.js empty-out' }, f.work),
      ],
    })
    const preview = await f.service.previewTrash('s1')
    const paths = preview.candidates.map((candidate) => candidate.path)
    assert.ok(paths.includes(summary))
    assert.ok(paths.includes(script))
    assert.ok(paths.includes(notes))
    assert.ok(paths.includes(empty))
    assert.ok(preview.candidates.every((candidate) => !candidate.selected))
    const summaryCandidate = preview.candidates.find((candidate) => candidate.path === summary)
    assert.ok(summaryCandidate.evidenceLabels.some((label) => label.includes('写入')))
    assert.equal(summaryCandidate.uncertain, false)
    assert.equal(summaryCandidate.defaultSelected, true)
    for (const referenced of [script, notes, empty]) {
      const candidate = preview.candidates.find((item) => item.path === referenced)
      assert.equal(candidate.uncertain, true)
      assert.equal(candidate.defaultSelected, false)
    }
  } finally { await f.cleanup() }
})

test('default discovery keeps only generated workspace files and rejects every outside reference', async () => {
  const f = await fixture()
  try {
    const generated = path.join(f.work, 'generated.txt')
    const existing = path.join(f.work, 'existing.md')
    const outside = path.join(f.root, 'outside-app.exe')
    const dshInternal = path.join(f.work, '.dsh', 'profile-state.json')
    await write(generated, 'generated')
    await write(existing, 'existing')
    await write(outside, 'outside')
    await write(dshInternal, '{}')
    f.dsh.addSession('s1', {
      cwd: f.work,
      events: [
        { type: 'user/message', seq: 0, time: 0, data: { content: [{ type: 'text', text: `检查 ${outside} 和 C:\\Windows\\explorer.exe，再读取 ${existing}` }] } },
        ...toolCall(1, 'write', { path: generated, content: `参见 ${outside} 和 ${existing}` }, f.work),
        ...toolCall(2, 'write', { path: outside, content: 'outside write' }, f.work),
        ...toolCall(3, 'write', { path: dshInternal, content: '{}' }, f.work),
        ...toolCall(4, 'read', { path: existing }, f.work),
        ...toolCall(5, 'bash', { command: `"C:\\Windows\\explorer.exe" ${existing} ${outside}` }, f.work),
        { type: 'tool/result', seq: 6, time: 6, data: { message: { content: [{ type: 'text', text: `Wrote ${outside}; mentioned C:\\Windows\\explorer.exe` }] } } },
      ],
    })
    const preview = await f.service.previewTrash('s1')
    assert.deepEqual(preview.candidates.map((candidate) => candidate.path), [generated])
    const candidate = preview.candidates[0]
    assert.equal(candidate.uncertain, false)
    assert.equal(candidate.defaultSelected, true)
    assert.ok(candidate.evidenceLabels.includes('对话写入或修改'))
  } finally { await f.cleanup() }
})

test('failed, rejected, unresolved and non-writing tool calls never become default cleanup candidates', async () => {
  const f = await fixture()
  try {
    const failed = path.join(f.work, 'failed.txt')
    const rejected = path.join(f.work, 'rejected.txt')
    const unresolved = path.join(f.work, 'unresolved.txt')
    const note = path.join(f.work, 'note.md')
    const created = path.join(f.work, 'created.txt')
    for (const file of [failed, rejected, unresolved, note, created]) await write(file, 'existing')
    f.dsh.addSession('s1', {
      cwd: f.work,
      events: [
        { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
        { type: 'tool/call', seq: 1, time: 1, data: { turn: 1, step: 1, callId: 'call-failed', name: 'write', arguments: JSON.stringify({ path: failed }) } },
        { type: 'tool/result', seq: 10, time: 10, data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'call-failed', isError: true, content: [] } } },
        { type: 'tool/call', seq: 2, time: 2, data: { turn: 1, step: 1, callId: 'call-rejected', name: 'write', arguments: JSON.stringify({ path: rejected }) } },
        { type: 'tool/result', seq: 20, time: 20, data: { turn: 1, step: 1, error: { name: 'Denied', code: 'E_DENIED', reason: 'rejected' }, message: { role: 'tool', toolCallId: 'call-rejected', isError: false, content: [] } } },
        { type: 'tool/call', seq: 3, time: 3, data: { turn: 1, step: 1, callId: 'call-unresolved', name: 'write', arguments: JSON.stringify({ path: unresolved }) } },
        { type: 'tool/call', seq: 4, time: 4, data: { turn: 1, step: 1, callId: 'call-note', name: 'create_note', arguments: JSON.stringify({ path: note }) } },
        { type: 'tool/result', seq: 40, time: 40, data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'call-note', isError: false, content: [] } } },
        { type: 'tool/call', seq: 5, time: 5, data: { turn: 1, step: 1, callId: 'call-created', name: 'create_file', arguments: JSON.stringify({ path: created }) } },
        { type: 'tool/result', seq: 50, time: 50, data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'call-created', isError: false, content: [] } } },
      ],
    })
    const preview = await f.service.previewTrash('s1')
    const paths = preview.candidates.map((candidate) => candidate.path)
    assert.ok(paths.includes(created))
    for (const file of [failed, rejected, unresolved, note]) assert.ok(!paths.includes(file))
    assert.deepEqual(preview.candidates.filter((candidate) => candidate.defaultSelected).map((candidate) => candidate.path), [created])
  } finally { await f.cleanup() }
})

test('extended reference discovery still rejects outside and DSH-internal paths', async () => {
  const f = await fixture({ includeReferencedFiles: true })
  try {
    const existing = path.join(f.work, 'existing.md')
    const outside = path.join(f.root, 'outside-app.exe')
    const dshInternal = path.join(f.work, '.dsh', 'profile-state.json')
    await write(existing, 'existing')
    await write(outside, 'outside')
    await write(dshInternal, '{}')
    f.dsh.addSession('s1', {
      cwd: f.work,
      events: [
        { type: 'user/message', seq: 0, time: 0, data: { content: [{ type: 'text', text: `检查 ${outside}、C:\\Windows\\explorer.exe 和 ${existing}` }] } },
        ...toolCall(1, 'read', { path: existing }, f.work),
        ...toolCall(2, 'read', { path: outside }, f.work),
        ...toolCall(3, 'read', { path: dshInternal }, f.work),
        ...toolCall(4, 'bash', { command: `"C:\\Windows\\explorer.exe" ${existing} ${outside}` }, f.work),
        { type: 'tool/result', seq: 5, time: 5, data: { message: { content: [{ type: 'text', text: `Wrote ${outside}; mentioned C:\\Windows\\explorer.exe` }] } } },
      ],
    })
    const preview = await f.service.previewTrash('s1')
    assert.deepEqual(preview.candidates.map((candidate) => candidate.path), [existing])
    assert.equal(preview.candidates[0].uncertain, true)
    assert.equal(preview.candidates[0].defaultSelected, false)
    assert.ok(preview.candidates[0].evidenceLabels.includes('对话读取'))
  } finally { await f.cleanup() }
})

test('Windows excluded folder names are matched case-insensitively', { skip: process.platform !== 'win32' }, async () => {
  const f = await fixture()
  try {
    const dependency = path.join(f.work, 'Node_Modules', 'pkg', 'index.js')
    const vcs = path.join(f.work, '.GIT', 'config')
    await write(dependency, 'dependency')
    await write(vcs, 'config')
    f.dsh.addSession('s1', {
      cwd: f.work,
      events: [
        ...toolCall(1, 'write', { path: dependency }, f.work),
        ...toolCall(2, 'write', { path: vcs }, f.work),
      ],
    })
    const preview = await f.service.previewTrash('s1')
    assert.deepEqual(preview.candidates, [])
  } finally { await f.cleanup() }
})

test('case-variant write paths for the same Windows file produce one candidate', { skip: process.platform !== 'win32' }, async () => {
  const f = await fixture()
  try {
    const file = path.join(f.work, 'Case-Target.txt')
    await write(file, 'generated')
    f.dsh.addSession('s1', {
      cwd: f.work,
      events: [
        ...toolCall(1, 'write', { path: file }, f.work),
        ...toolCall(2, 'write', { path: file.toLowerCase() }, f.work),
      ],
    })
    const preview = await f.service.previewTrash('s1')
    const matches = preview.candidates.filter((candidate) => candidate.path.toLowerCase() === file.toLowerCase())
    assert.equal(matches.length, 1)
    assert.equal(matches[0].defaultSelected, true)
  } finally { await f.cleanup() }
})

test('junction directories cannot escape the workspace boundary during discovery or cleanup', { skip: process.platform !== 'win32' }, async () => {
  const f = await fixture()
  try {
    const outside = path.join(f.root, 'outside')
    const victim = path.join(outside, 'victim.txt')
    const link = path.join(f.work, 'linked-outside')
    await write(victim, 'outside data')
    await symlink(outside, link, 'junction')
    const linkedVictim = path.join(link, 'victim.txt')
    f.dsh.addSession('s1', {
      cwd: f.work,
      events: toolCall(1, 'write', { path: linkedVictim }, f.work),
    })
    const preview = await f.service.previewTrash('s1')
    assert.equal(preview.candidates.some((candidate) => candidate.path.toLowerCase() === linkedVictim.toLowerCase()), false)

    const info = await inspectPath(linkedVictim)
    assert.equal(info.kind, 'file')
    const cleanup = await cleanupSelection({
      members: [{ cwd: f.work }],
      candidates: [{
        path: linkedVictim,
        kind: 'file',
        selected: true,
        selectedFingerprint: info.fingerprint,
      }],
    })
    assert.equal(cleanup.deletedFiles.length, 0)
    assert.equal(cleanup.skipped[0].reason, 'unsafe')
    assert.equal(await readFile(victim, 'utf8'), 'outside data')
  } finally { await f.cleanup() }
})

test('trashing preserves the complete group and restoring returns history, workspace order, archive and pin states', async () => {
  const f = await fixture()
  try {
    const events = toolCall(1, 'write', { path: 'draft.md' }, f.work)
    f.dsh.addSession('before', { cwd: f.work, title: 'before' })
    f.dsh.addSession('root', { cwd: f.work, events, archived: true, title: '需要恢复的对话' })
    f.dsh.addSession('child', { cwd: f.work, parentSession: 'root', origin: 'subagent', events: [], title: '子任务' })
    f.dsh.addSession('after', { cwd: f.work, pinned: true, title: 'after' })
    const originalOrder = [...f.dsh.workspaces.get('w1').sessionIds]
    const preview = await f.service.previewTrash('root')
    assert.equal(preview.memberCount, 2)
    const entry = await f.service.commitTrash({ previewId: preview.previewId, selectedIds: [] })
    assert.equal(entry.status, 'trashed')
    assert.ok(!f.dsh.sessions.has('root'))
    assert.ok(!f.dsh.sessions.has('child'))
    assert.ok(!f.dsh.isArchived('root'))
    assert.equal(entry.expiresAt - entry.deletedAt, 72 * HOUR)
    const restored = await f.service.restore(entry.id)
    assert.deepEqual(restored.restoredIds, ['root', 'child'])
    assert.deepEqual(f.dsh.sessions.get('root').events, events)
    assert.deepEqual(f.dsh.workspaces.get('w1').sessionIds, originalOrder)
    assert.ok(f.dsh.isArchived('root'))
    assert.ok(f.dsh.isPinned('after'))
    assert.deepEqual([...new Set(f.dsh.published)], ['root'])
    assert.equal(await f.store.readMeta(entry.id), undefined)
  } finally { await f.cleanup() }
})

FakeDsh.prototype.isPinned = function isPinned(id) { return this.pinned.includes(id) }

test('expiry waits the full 72 hours, removes only selected files, prunes empty generated directories and stops at the workspace root', async () => {
  const f = await fixture()
  try {
    const nested = path.join(f.work, 'out', 'tmp', 'summary.md')
    const keep = path.join(f.work, 'kept.md')
    const unselected = path.join(f.work, 'out', 'keep.txt')
    await write(nested, 'generated')
    await write(keep, 'keep')
    await write(unselected, 'unselected')
    f.dsh.addSession('s1', { cwd: f.work, events: [...toolCall(1, 'write', { path: nested }, f.work), ...toolCall(2, 'write', { path: unselected }, f.work)] })
    const preview = await f.service.previewTrash('s1')
    const nestedId = preview.candidates.find((candidate) => candidate.path === nested).id
    const entry = await f.service.commitTrash({ previewId: preview.previewId, selectedIds: [nestedId] })
    f.advance(72 * HOUR - 1)
    assert.equal((await f.service.tick()).purged, 0)
    assert.equal(await readFile(nested, 'utf8'), 'generated')
    f.advance(1)
    assert.equal((await f.service.tick()).purged, 1)
    await assert.rejects(readFile(nested, 'utf8'))
    assert.equal(await readFile(unselected, 'utf8'), 'unselected')
    assert.equal(await readFile(keep, 'utf8'), 'keep')
    await assert.rejects(inspectPath(path.join(f.work, 'out', 'tmp')).then((value) => { if (value.kind === 'missing') throw new Error('ENOENT'); return value }))
    assert.equal((await inspectPath(path.join(f.work, 'out'))).kind, 'dir')
    assert.equal((await inspectPath(f.work)).kind, 'dir')
    assert.equal(await f.store.readMeta(entry.id), undefined)
  } finally { await f.cleanup() }
})

test('pruneEmptyDirs=false keeps parent directories after a purge and after a confirmed retry', async () => {
  const f = await fixture()
  try {
    const firstParent = path.join(f.work, 'first-out', 'tmp')
    const first = path.join(firstParent, 'summary.md')
    await write(first, 'generated')
    f.dsh.addSession('normal', { cwd: f.work, events: toolCall(1, 'write', { path: first }, f.work) })
    const firstPreview = await f.service.previewTrash('normal')
    const firstId = firstPreview.candidates.find((candidate) => candidate.path === first).id
    const firstEntry = await f.service.commitTrash({ previewId: firstPreview.previewId, selectedIds: [firstId] })
    await f.service.updateSelection(firstEntry.id, { selectedIds: [firstId], pruneEmptyDirs: false })
    const firstPrepared = await f.service.preparePurge({ entryIds: [firstEntry.id] })
    const firstResult = await f.service.purgeWithToken(firstPrepared.token)
    assert.equal(firstResult.results[0].deletedFiles.length, 1)
    assert.equal((await inspectPath(firstParent)).kind, 'dir')

    const secondParent = path.join(f.work, 'second-out', 'tmp')
    const second = path.join(secondParent, 'retry.md')
    await write(second, 'generated')
    f.dsh.addSession('retry', { cwd: f.work, events: toolCall(1, 'write', { path: second }, f.work) })
    const secondPreview = await f.service.previewTrash('retry')
    const secondId = secondPreview.candidates.find((candidate) => candidate.path === second).id
    const secondEntry = await f.service.commitTrash({ previewId: secondPreview.previewId, selectedIds: [secondId] })
    await f.service.updateSelection(secondEntry.id, { selectedIds: [secondId], pruneEmptyDirs: false })
    await write(second, 'changed after consent')
    const secondPrepared = await f.service.preparePurge({ entryIds: [secondEntry.id] })
    await f.service.purgeWithToken(secondPrepared.token)
    let tasks = (await f.service.listState()).tasks
    assert.equal(tasks.length, 1)
    assert.equal(tasks[0].status, 'needsReview')
    assert.equal(f.store.getState().tasks[0].pruneEmptyDirs, false)
    const retried = await f.service.retryTask(tasks[0].id, { reconfirm: true })
    assert.equal(retried.resolved, true)
    await assert.rejects(readFile(second, 'utf8'))
    assert.equal((await inspectPath(secondParent)).kind, 'dir')
    tasks = (await f.service.listState()).tasks
    assert.equal(tasks.length, 0)
  } finally { await f.cleanup() }
})

test('copies elsewhere survive; moved originals are not chased; edited files are retained for re-confirmation', async () => {
  const f = await fixture()
  try {
    const original = path.join(f.work, 'summary.md')
    const copy = path.join(f.root, 'copy.md')
    const movedFrom = path.join(f.work, 'moved.md')
    const movedTo = path.join(f.work, 'moved-target.md')
    const edited = path.join(f.work, 'edited.md')
    for (const [file, body] of [[original, 'a'], [movedFrom, 'b'], [edited, 'c']]) await write(file, body)
    f.dsh.addSession('s1', { cwd: f.work, events: [...toolCall(1, 'write', { path: original }, f.work), ...toolCall(2, 'write', { path: movedFrom }, f.work), ...toolCall(3, 'write', { path: edited }, f.work)] })
    const preview = await f.service.previewTrash('s1')
    const ids = preview.candidates.filter((candidate) => [original, movedFrom, edited].includes(candidate.path)).map((candidate) => candidate.id)
    const entry = await f.service.commitTrash({ previewId: preview.previewId, selectedIds: ids })
    await write(copy, 'a')
    await rename(movedFrom, movedTo)
    await write(edited, 'changed after consent')
    const prepared = await f.service.preparePurge({ entryIds: [entry.id] })
    const result = await f.service.purgeWithToken(prepared.token)
    await assert.rejects(readFile(original, 'utf8'))
    assert.equal(await readFile(copy, 'utf8'), 'a')
    assert.equal(await readFile(movedTo, 'utf8'), 'b')
    assert.equal(await readFile(edited, 'utf8'), 'changed after consent')
    assert.equal(result.results[0].deletedFiles.length, 1)
    const skipped = result.results[0].skipped
    assert.ok(skipped.some((item) => item.reason === 'missing' && item.path === movedFrom))
    assert.ok(skipped.some((item) => item.reason === 'changed' && item.path === edited))
    const tasks = (await f.service.listState()).tasks
    assert.equal(tasks.length, 1)
    assert.equal(tasks[0].status, 'needsReview')
    await assert.rejects(f.service.retryTask(tasks[0].id))
    const retried = await f.service.retryTask(tasks[0].id, { reconfirm: true })
    assert.equal(retried.resolved, true)
    await assert.rejects(readFile(edited, 'utf8'))
  } finally { await f.cleanup() }
})

test('selected non-empty directories are never recursively removed', async () => {
  const f = await fixture()
  try {
    const dir = path.join(f.work, 'folder')
    const child = path.join(dir, 'child.txt')
    await write(child, 'keep')
    f.dsh.addSession('s1', { cwd: f.work, events: toolCall(1, 'bash', { command: 'mkdir folder' }, f.work) })
    const preview = await f.service.previewTrash('s1')
    const dirId = candidateId('dir', dir)
    const entry = await f.service.commitTrash({ previewId: preview.previewId, selectedIds: [] })
    const current = await inspectPath(dir)
    assert.ok(entry)
    const prepared = await f.service.preparePurge({ entryIds: [entry.id] })
    await f.service.purgeWithToken(prepared.token)
    assert.equal((await inspectPath(dir)).kind, 'dir')
    assert.equal(await readFile(child, 'utf8'), 'keep')
  } finally { await f.cleanup() }
})

test('shared selected files are retained until the other consenting trash entry is purged', async () => {
  const f = await fixture()
  try {
    const shared = path.join(f.work, 'shared.md')
    await write(shared, 'shared')
    f.dsh.addSession('a', { cwd: f.work, events: toolCall(1, 'write', { path: shared }, f.work) })
    f.dsh.addSession('b', { cwd: f.work, events: toolCall(1, 'write', { path: shared }, f.work) })
    const pa = await f.service.previewTrash('a')
    const pb = await f.service.previewTrash('b')
    const ea = await f.service.commitTrash({ previewId: pa.previewId, selectedIds: pa.candidates.filter((candidate) => candidate.path === shared).map((candidate) => candidate.id) })
    const eb = await f.service.commitTrash({ previewId: pb.previewId, selectedIds: pb.candidates.filter((candidate) => candidate.path === shared).map((candidate) => candidate.id) })
    const p1 = await f.service.preparePurge({ entryIds: [ea.id] })
    const r1 = await f.service.purgeWithToken(p1.token)
    assert.equal(r1.results[0].deletedFiles.length, 0)
    assert.equal(r1.results[0].skipped[0].reason, 'shared')
    assert.equal(await readFile(shared, 'utf8'), 'shared')
    const p2 = await f.service.preparePurge({ entryIds: [eb.id] })
    const r2 = await f.service.purgeWithToken(p2.token)
    assert.equal(r2.results[0].deletedFiles.length, 1)
    await assert.rejects(readFile(shared, 'utf8'))
  } finally { await f.cleanup() }
})

test('retrying a failed cleanup still respects another trash entry selection on the same file', async () => {
  const f = await fixture()
  try {
    const shared = path.join(f.work, 'retry-shared.md')
    await write(shared, 'shared')
    f.dsh.addSession('a', { cwd: f.work, events: toolCall(1, 'write', { path: shared }, f.work) })
    f.dsh.addSession('b', { cwd: f.work, events: toolCall(1, 'write', { path: shared }, f.work) })
    const previewA = await f.service.previewTrash('a')
    const previewB = await f.service.previewTrash('b')
    const sharedId = previewA.candidates.find((candidate) => candidate.path === shared).id
    const entryA = await f.service.commitTrash({ previewId: previewA.previewId, selectedIds: [sharedId] })
    const entryB = await f.service.commitTrash({ previewId: previewB.previewId, selectedIds: [] })
    await write(shared, 'changed after consent')
    const preparedA = await f.service.preparePurge({ entryIds: [entryA.id] })
    await f.service.purgeWithToken(preparedA.token)
    let tasks = (await f.service.listState()).tasks
    assert.equal(tasks.length, 1)
    assert.equal(tasks[0].status, 'needsReview')

    await f.service.updateSelection(entryB.id, { selectedIds: [sharedId] })
    const blocked = await f.service.retryTask(tasks[0].id, { reconfirm: true })
    assert.equal(blocked.resolved, false)
    assert.equal(blocked.result.skipped[0].reason, 'shared')
    assert.equal(await readFile(shared, 'utf8'), 'changed after consent')
    tasks = (await f.service.listState()).tasks
    assert.equal(tasks.length, 1)
    assert.equal(tasks[0].status, 'failed')
    assert.match(tasks[0].error, /另一个回收站条目/)

    const preparedB = await f.service.preparePurge({ entryIds: [entryB.id] })
    const resultB = await f.service.purgeWithToken(preparedB.token)
    assert.equal(resultB.results[0].deletedFiles.length, 1)
    await assert.rejects(readFile(shared, 'utf8'))
    const later = await f.service.retryTask(tasks[0].id)
    assert.equal(later.resolved, true)
    assert.equal((await f.service.listState()).tasks.length, 0)
  } finally { await f.cleanup() }
})

test('immediate purge needs a fresh one-time confirmation token; unselected files are never removed', async () => {
  const f = await fixture()
  try {
    const file = path.join(f.work, 'keep.md')
    await write(file, 'keep')
    f.dsh.addSession('s1', { cwd: f.work, events: toolCall(1, 'write', { path: file }, f.work) })
    const preview = await f.service.previewTrash('s1')
    const entry = await f.service.commitTrash({ previewId: preview.previewId, selectedIds: [] })
    await assert.rejects(f.service.purgeWithToken('fake'), /确认已过期/)
    const prepared = await f.service.preparePurge({ entryIds: [entry.id] })
    await assert.rejects(f.service.purgeWithToken(prepared.token + 'x'), /确认已过期/)
    await f.service.purgeWithToken(prepared.token)
    await assert.rejects(f.service.purgeWithToken(prepared.token), /确认已过期/)
    assert.equal(await readFile(file, 'utf8'), 'keep')
    assert.equal(await f.store.readMeta(entry.id), undefined)
  } finally { await f.cleanup() }
})

test('a purge confirmation is rejected when the selected files change before execution', async () => {
  const f = await fixture()
  try {
    const first = path.join(f.work, 'first.txt')
    const second = path.join(f.work, 'second.txt')
    await write(first, 'first')
    await write(second, 'second')
    f.dsh.addSession('s1', {
      cwd: f.work,
      events: [...toolCall(1, 'write', { path: first }, f.work), ...toolCall(2, 'write', { path: second }, f.work)],
    })
    const preview = await f.service.previewTrash('s1')
    const firstId = preview.candidates.find((candidate) => candidate.path === first).id
    const secondId = preview.candidates.find((candidate) => candidate.path === second).id
    const entry = await f.service.commitTrash({ previewId: preview.previewId, selectedIds: [firstId] })
    const prepared = await f.service.preparePurge({ entryIds: [entry.id] })
    assert.equal(prepared.summary.selectedFiles, 1)
    await f.service.updateSelection(entry.id, { selectedIds: [firstId, secondId] })
    await assert.rejects(f.service.purgeWithToken(prepared.token), /选择.*发生了变化/)
    assert.equal(await readFile(first, 'utf8'), 'first')
    assert.equal(await readFile(second, 'utf8'), 'second')
    assert.ok(await f.store.readMeta(entry.id))
  } finally { await f.cleanup() }
})

test('running conversations and child conversations with a live parent cannot be trashed', async () => {
  const f = await fixture()
  try {
    f.dsh.addSession('running', { cwd: f.work })
    f.dsh.running.add('running')
    await assert.rejects(f.service.previewTrash('running'), /正在运行/)
    f.dsh.addSession('parent', { cwd: f.work })
    f.dsh.addSession('child', { cwd: f.work, parentSession: 'parent', origin: 'subagent' })
    await assert.rejects(f.service.previewTrash('child'), /主对话/)
    assert.ok(f.dsh.sessions.has('running'))
    assert.ok(f.dsh.sessions.has('parent'))
  } finally { await f.cleanup() }
})

test('trash failure leaves the original conversation intact and removes the uncommitted snapshot', async () => {
  const f = await fixture()
  try {
    f.dsh.addSession('s1', { cwd: f.work, events: [] })
    const preview = await f.service.previewTrash('s1')
    f.dsh.failDelete = new Error('locked')
    await assert.rejects(f.service.commitTrash({ previewId: preview.previewId, selectedIds: [] }), /原对话内容与文件均保持不变/)
    assert.ok(f.dsh.sessions.has('s1'))
    assert.equal((await f.store.listEntryIds()).length, 0)
  } finally { await f.cleanup() }
})

test('archived list hides companion child sessions and is available without first trashing', async () => {
  const f = await fixture()
  try {
    f.dsh.addSession('p', { cwd: f.work, archived: true, title: '父对话' })
    f.dsh.addSession('c', { cwd: f.work, parentSession: 'p', origin: 'subagent', archived: true, title: '子对话' })
    f.dsh.addSession('normal', { cwd: f.work })
    const state = await f.service.listState()
    assert.deepEqual(state.archived.map((item) => item.sessionId), ['p'])
    assert.equal(state.stats.archivedCount, 1)
  } finally { await f.cleanup() }
})

test('selection is opt-in, survives reloads, and an explicit re-confirmation creates a new safe baseline', async () => {
  const f = await fixture()
  try {
    const file = path.join(f.work, 'consent.md')
    await write(file, 'first')
    f.dsh.addSession('s1', { cwd: f.work, events: toolCall(1, 'write', { path: file }, f.work) })
    const preview = await f.service.previewTrash('s1')
    assert.ok(preview.candidates.every((candidate) => candidate.selected === false))
    const id = preview.candidates.find((candidate) => candidate.path === file).id
    const entry = await f.service.commitTrash({ previewId: preview.previewId, selectedIds: [] })
    assert.equal(entry.selectedCount, 0)
    const selected = await f.service.updateSelection(entry.id, { selectedIds: [id] })
    assert.equal(selected.entry.selectedCount, 1)
    assert.equal(selected.entry.candidates[0].selected, true)
    const reloaded = await f.service.listState()
    assert.equal(reloaded.entries[0].selectedCount, 1)
    await write(file, 'user changed it later')
    const changed = (await f.service.listState()).entries[0].candidates[0]
    assert.equal(changed.status, 'changed')
    const beforeReconfirm = await f.service.listState()
    assert.equal(beforeReconfirm.entries[0].selectedUnavailableCount, 0)
    assert.equal(beforeReconfirm.stats.selectedItemCount, 1)
    const reconfirmed = await f.service.updateSelection(entry.id, { selectedIds: [id], reconfirmIds: [id] })
    assert.equal(reconfirmed.entry.candidates[0].status, 'available')
    assert.equal((await f.service.listState()).stats.selectedItemCount, 1)
    const prepared = await f.service.preparePurge({ entryIds: [entry.id] })
    const result = await f.service.purgeWithToken(prepared.token)
    assert.equal(result.results[0].deletedFiles.length, 1)
    await assert.rejects(readFile(file, 'utf8'))
  } finally { await f.cleanup() }
})

test('missing selected paths are excluded from cleanable counts and never treated as processed files', async () => {
  const f = await fixture()
  try {
    const file = path.join(f.work, 'vanished-later.md')
    await write(file, 'temporary')
    f.dsh.addSession('s1', { cwd: f.work, events: toolCall(1, 'write', { path: file }, f.work) })
    const preview = await f.service.previewTrash('s1')
    const id = preview.candidates.find((candidate) => candidate.path === file).id
    const entry = await f.service.commitTrash({ previewId: preview.previewId, selectedIds: [id] })
    await rm(file)
    const state = await f.service.listState()
    assert.equal(state.entries[0].candidates[0].status, 'missing')
    assert.equal(state.entries[0].selectedCount, 0)
    assert.equal(state.entries[0].selectedUnavailableCount, 1)
    assert.equal(state.stats.selectedItemCount, 0)
    const prepared = await f.service.preparePurge({ entryIds: [entry.id] })
    const result = await f.service.purgeWithToken(prepared.token)
    assert.equal(result.results[0].deletedFiles.length, 0)
    assert.equal(result.results[0].skipped[0].reason, 'missing')
  } finally { await f.cleanup() }
})

test('an empty directory mentioned in the conversation is removable in extended mode, while a non-empty directory is never recursively deleted', async () => {
  const f = await fixture({ includeReferencedFiles: true })
  try {
    const empty = path.join(f.work, 'out', 'empty-out')
    const nonempty = path.join(f.work, 'out', 'nonempty-out')
    await mkdir(empty, { recursive: true })
    await write(path.join(nonempty, 'important.txt'), 'important')
    f.dsh.addSession('s1', {
      cwd: f.work,
      events: [{ type: 'user/message', seq: 0, time: 0, data: { content: [{ type: 'text', text: `创建 ${empty}；同时保留 ${nonempty}。` }] } }],
    })
    const preview = await f.service.previewTrash('s1')
    assert.ok(preview.candidates.some((candidate) => candidate.path === empty && candidate.kind === 'dir'))
    assert.ok(!preview.candidates.some((candidate) => candidate.path === nonempty))
    const id = preview.candidates.find((candidate) => candidate.path === empty).id
    assert.equal(preview.candidates.find((candidate) => candidate.path === empty).defaultSelected, false)
    const entry = await f.service.commitTrash({ previewId: preview.previewId, selectedIds: [id] })
    const prepared = await f.service.preparePurge({ entryIds: [entry.id] })
    const result = await f.service.purgeWithToken(prepared.token)
    assert.equal(result.results[0].deletedDirs.length, 1)
    assert.equal((await inspectPath(empty)).kind, 'missing')
    assert.equal(await readFile(path.join(nonempty, 'important.txt'), 'utf8'), 'important')
  } finally { await f.cleanup() }
})

test('changing a selected path into another kind of entry is retained for review instead of being deleted', async () => {
  const f = await fixture()
  try {
    const target = path.join(f.work, 'now-a-folder')
    await write(target, 'file first')
    f.dsh.addSession('s1', { cwd: f.work, events: toolCall(1, 'write', { path: target }, f.work) })
    const preview = await f.service.previewTrash('s1')
    const id = preview.candidates.find((candidate) => candidate.path === target).id
    const entry = await f.service.commitTrash({ previewId: preview.previewId, selectedIds: [id] })
    await rm(target)
    await mkdir(target)
    await write(path.join(target, 'inside.txt'), 'inside')
    const prepared = await f.service.preparePurge({ entryIds: [entry.id] })
    const result = await f.service.purgeWithToken(prepared.token)
    assert.equal(result.results[0].deletedFiles.length, 0)
    assert.equal(result.results[0].skipped[0].reason, 'changed')
    assert.equal(await readFile(path.join(target, 'inside.txt'), 'utf8'), 'inside')
    assert.equal((await f.service.listState()).tasks[0].status, 'needsReview')
  } finally { await f.cleanup() }
})

test('a preview confirmation is invalidated when a selected file changes before the move', async () => {
  const f = await fixture()
  try {
    const file = path.join(f.work, 'moving-target.md')
    await write(file, 'before preview')
    f.dsh.addSession('s1', { cwd: f.work, events: toolCall(1, 'write', { path: file }, f.work) })
    const preview = await f.service.previewTrash('s1')
    const id = preview.candidates.find((candidate) => candidate.path === file).id
    await write(file, 'after preview')
    await assert.rejects(f.service.commitTrash({ previewId: preview.previewId, selectedIds: [id] }), /发生了变化/)
    assert.ok(f.dsh.sessions.has('s1'))
    assert.equal(await readFile(file, 'utf8'), 'after preview')
    assert.equal((await f.store.listEntryIds()).length, 0)
  } finally { await f.cleanup() }
})

test('a preview is invalidated when new child sessions or events appear before the move', async () => {
  const f = await fixture()
  try {
    f.dsh.addSession('root', { cwd: f.work, title: '主对话' })
    f.dsh.addSession('oldchild', { cwd: f.work, parentSession: 'root', origin: 'subagent', title: '旧子任务' })
    const firstPreview = await f.service.previewTrash('root')
    f.dsh.addSession('newchild', { cwd: f.work, parentSession: 'root', origin: 'subagent', title: '新子任务' })
    await assert.rejects(f.service.commitTrash({ previewId: firstPreview.previewId, selectedIds: [] }), /发生了变化/)
    assert.ok(f.dsh.sessions.has('root'))
    assert.ok(f.dsh.sessions.has('oldchild'))
    assert.ok(f.dsh.sessions.has('newchild'))
    assert.equal((await f.store.listEntryIds()).length, 0)

    const secondPreview = await f.service.previewTrash('root')
    f.dsh.sessions.get('root').events.push({ type: 'user/message', seq: 99, time: Date.now(), data: { content: [{ type: 'text', text: 'new event after preview' }] } })
    await assert.rejects(f.service.commitTrash({ previewId: secondPreview.previewId, selectedIds: [] }), /发生了变化/)
    assert.ok(f.dsh.sessions.has('root'))
    assert.ok(f.dsh.sessions.has('oldchild'))
    assert.ok(f.dsh.sessions.has('newchild'))
    assert.equal((await f.store.listEntryIds()).length, 0)
  } finally { await f.cleanup() }
})

test('restore never overwrites a conflicting conversation and keeps the snapshot for a later retry', async () => {
  const f = await fixture()
  try {
    const originalEvents = toolCall(1, 'write', { path: 'a.md' }, f.work)
    f.dsh.addSession('s1', { cwd: f.work, events: originalEvents })
    const preview = await f.service.previewTrash('s1')
    const entry = await f.service.commitTrash({ previewId: preview.previewId, selectedIds: [] })
    f.dsh.addSession('s1', { cwd: f.work, events: [{ type: 'user/message', seq: 0, time: 1, data: { content: [{ type: 'text', text: 'new conversation with the same id' }] } }] })
    await assert.rejects(f.service.restore(entry.id), /编号已存在/)
    assert.equal(f.dsh.sessions.get('s1').events[0].type, 'user/message')
    assert.ok(await f.store.readMeta(entry.id))
    await f.dsh.deleteSession('s1')
    const restored = await f.service.restore(entry.id)
    assert.deepEqual(restored.restoredIds, ['s1'])
    assert.deepEqual(f.dsh.sessions.get('s1').events, originalEvents)
  } finally { await f.cleanup() }
})

test('a corrupt state.json is preserved and does not block plugin startup', async () => {
  const f = await fixture()
  try {
    const original = '{This is not valid JSON'
    await writeFile(f.store.stateFile, original)
    const store2 = new TrashStore(path.join(f.root, 'data'))
    const service2 = new RecycleService({ store: store2, dsh: f.dsh, scanner: { scanCandidates }, clock: f.now, retentionMs: 72 * HOUR, logger: { info() {}, warn() {} } })
    await service2.init()
    const state = await service2.listState()
    assert.equal(state.entries.length, 0)
    const files = await readdir(path.join(f.root, 'data'))
    const backup = files.find((name) => /^state\.json\.corrupt-.*\.json$/.test(name))
    assert.ok(backup)
    assert.equal(await readFile(path.join(f.root, 'data', backup), 'utf8'), original)
    assert.ok(state.logs.some((log) => log.message.includes('state.json')))
    assert.equal(JSON.parse(await readFile(f.store.stateFile, 'utf8')).version, 1)
  } finally {
    await f.cleanup()
  }
})

test('a corrupt meta.json is quarantined while the plugin starts and keeps the snapshot for inspection', async () => {
  const f = await fixture()
  try {
    f.dsh.addSession('s1', { cwd: f.work, events: [] })
    const preview = await f.service.previewTrash('s1')
    const entry = await f.service.commitTrash({ previewId: preview.previewId, selectedIds: [] })
    const metaFile = path.join(f.store.entryDir(entry.id), 'meta.json')
    await writeFile(metaFile, '{broken metadata')
    const store2 = new TrashStore(path.join(f.root, 'data'))
    const service2 = new RecycleService({ store: store2, dsh: f.dsh, scanner: { scanCandidates }, clock: f.now, retentionMs: 72 * HOUR, logger: { info() {}, warn() {} } })
    await service2.init()
    const state = await service2.listState()
    assert.equal(state.entries.length, 0)
    assert.ok(state.logs.some((log) => log.action === 'trash' && log.status === 'error' && log.message.includes(entry.id)))
    const files = await readdir(f.store.entryDir(entry.id))
    const backup = files.find((name) => /^meta\.json\.corrupt-.*\.json$/.test(name))
    assert.ok(backup)
    assert.equal(await readFile(path.join(f.store.entryDir(entry.id), backup), 'utf8'), '{broken metadata')
    assert.ok(await f.store.readSnapshot(entry.id))
  } finally {
    await f.cleanup()
  }
})

test('a corrupt snapshot does not block startup recovery or restore and leaves sessions untouched', async () => {
  const f = await fixture()
  try {
    f.dsh.addSession('s1', { cwd: f.work, events: [] })
    const preview = await f.service.previewTrash('s1')
    const entry = await f.service.commitTrash({ previewId: preview.previewId, selectedIds: [] })
    const meta = await f.store.readMeta(entry.id)
    meta.status = 'restoring'
    await f.store.writeMeta(entry.id, meta)
    await writeFile(path.join(f.store.entryDir(entry.id), 'snapshot.json'), '{broken snapshot')
    const store2 = new TrashStore(path.join(f.root, 'data'))
    const service2 = new RecycleService({ store: store2, dsh: f.dsh, scanner: { scanCandidates }, clock: f.now, retentionMs: 72 * HOUR, logger: { info() {}, warn() {} } })
    await service2.init()
    assert.equal(f.dsh.sessions.has('s1'), false)
    const state = await service2.listState()
    assert.equal(state.entries.length, 1)
    assert.ok(state.entries[0].restoreWarning)
    await assert.rejects(service2.restore(entry.id), /记录已损坏/)
    assert.equal(f.dsh.sessions.has('s1'), false)
  } finally {
    await f.cleanup()
  }
})

test('pending-delete snapshots are recovered on restart when the native conversation disappeared', async () => {
  const f = await fixture()
  try {
    f.dsh.addSession('s1', { cwd: f.work, events: [] })
    const preview = await f.service.previewTrash('s1')
    const entry = await f.service.commitTrash({ previewId: preview.previewId, selectedIds: [] })
    const pending = await f.store.readMeta(entry.id)
    pending.status = 'pending-delete'
    await f.store.writeMeta(entry.id, pending)
    const store2 = new TrashStore(path.join(f.root, 'data'))
    const service2 = new RecycleService({ store: store2, dsh: f.dsh, scanner: { scanCandidates }, clock: f.now, retentionMs: 72 * HOUR, logger: { info() {}, warn() {} } })
    await service2.init()
    const state = await service2.listState()
    assert.equal(state.entries.length, 1)
    assert.equal(state.entries[0].status, 'trashed')
  } finally { await f.cleanup() }
})

test('pending-delete recovery keeps the snapshot when session existence cannot be verified', async () => {
  const f = await fixture()
  try {
    f.dsh.addSession('s1', { cwd: f.work, events: [] })
    const preview = await f.service.previewTrash('s1')
    const entry = await f.service.commitTrash({ previewId: preview.previewId, selectedIds: [] })
    const pending = await f.store.readMeta(entry.id)
    pending.status = 'pending-delete'
    await f.store.writeMeta(entry.id, pending)
    const originalExists = f.dsh.exists.bind(f.dsh)
    f.dsh.exists = async () => { throw new Error('storage temporarily unavailable') }

    const store2 = new TrashStore(path.join(f.root, 'data'))
    const service2 = new RecycleService({ store: store2, dsh: f.dsh, scanner: { scanCandidates }, clock: f.now, retentionMs: 72 * HOUR, logger: { info() {}, warn() {} } })
    await service2.init()
    const state = await service2.listState()
    assert.equal(state.entries.length, 1)
    assert.equal(state.entries[0].status, 'trashed')
    const stored = await f.store.readMeta(entry.id)
    assert.equal(stored.restoreIncomplete, true)
    assert.ok(await f.store.readSnapshot(entry.id))

    f.dsh.exists = originalExists
    const restored = await service2.restore(entry.id)
    assert.deepEqual(restored.restoredIds, ['s1'])
    assert.ok(f.dsh.sessions.has('s1'))
    assert.equal(await f.store.readMeta(entry.id), undefined)
  } finally { await f.cleanup() }
})

test('partially deleted pending-delete groups keep their snapshot and can resume a complete restore', async () => {
  const f = await fixture()
  try {
    f.dsh.addSession('root', { cwd: f.work, archived: true, title: '需要恢复的对话' })
    f.dsh.addSession('child', { cwd: f.work, parentSession: 'root', origin: 'subagent', title: '子任务' })
    const originalOrder = [...f.dsh.workspaces.get('w1').sessionIds]
    const preview = await f.service.previewTrash('root')
    const entry = await f.service.commitTrash({ previewId: preview.previewId, selectedIds: [] })
    const pending = await f.store.readMeta(entry.id)
    pending.status = 'pending-delete'
    await f.store.writeMeta(entry.id, pending)
    const snapshot = await f.store.readSnapshot(entry.id)
    await f.dsh.createSession(snapshot.members[0])

    const store2 = new TrashStore(path.join(f.root, 'data'))
    const service2 = new RecycleService({ store: store2, dsh: f.dsh, scanner: { scanCandidates }, clock: f.now, retentionMs: 72 * HOUR, logger: { info() {}, warn() {} } })
    await service2.init()
    const state = await service2.listState()
    assert.equal(state.entries.length, 1)
    assert.equal(state.entries[0].status, 'trashed')
    assert.equal((await f.store.readMeta(entry.id)).restoreIncomplete, true)
    assert.equal(f.dsh.sessions.has('root'), true)
    assert.equal(f.dsh.sessions.has('child'), false)

    const restored = await service2.restore(entry.id)
    assert.deepEqual(restored.restoredIds, ['root', 'child'])
    assert.equal(f.dsh.sessions.has('child'), true)
    assert.deepEqual(f.dsh.workspaces.get('w1').sessionIds, originalOrder)
    assert.ok(f.dsh.isArchived('root'))
    assert.equal(await f.store.readMeta(entry.id), undefined)
  } finally { await f.cleanup() }
})

test('an interrupted restore resumes missing members and completes workspace, archive and publication state', async () => {
  const f = await fixture()
  try {
    f.dsh.addSession('before', { cwd: f.work, title: 'before' })
    f.dsh.addSession('root', { cwd: f.work, archived: true, title: '需要恢复的对话' })
    f.dsh.addSession('child', { cwd: f.work, parentSession: 'root', origin: 'subagent', title: '子任务' })
    const originalOrder = [...f.dsh.workspaces.get('w1').sessionIds]
    const preview = await f.service.previewTrash('root')
    const entry = await f.service.commitTrash({ previewId: preview.previewId, selectedIds: [] })
    const meta = await f.store.readMeta(entry.id)
    meta.status = 'restoring'
    await f.store.writeMeta(entry.id, meta)
    const snapshot = await f.store.readSnapshot(entry.id)
    await f.dsh.createSession(snapshot.members[0])

    const store2 = new TrashStore(path.join(f.root, 'data'))
    const service2 = new RecycleService({ store: store2, dsh: f.dsh, scanner: { scanCandidates }, clock: f.now, retentionMs: 72 * HOUR, logger: { info() {}, warn() {} } })
    await service2.init()

    const state = await service2.listState()
    assert.equal(state.entries.length, 0)
    assert.ok(f.dsh.sessions.has('root'))
    assert.deepEqual(f.dsh.sessions.get('child').events, [])
    assert.deepEqual(f.dsh.workspaces.get('w1').sessionIds, originalOrder)
    assert.ok(f.dsh.isArchived('root'))
    assert.deepEqual([...new Set(f.dsh.published)], ['root'])
    assert.ok(state.logs.some((log) => log.action === 'restore' && log.status === 'success'))
  } finally { await f.cleanup() }
})

test('a restore interrupted after recreating all members still completes archive state and removes the snapshot', async () => {
  const f = await fixture()
  try {
    f.dsh.addSession('root', { cwd: f.work, archived: true, title: '已归档对话' })
    const preview = await f.service.previewTrash('root')
    const entry = await f.service.commitTrash({ previewId: preview.previewId, selectedIds: [] })
    const meta = await f.store.readMeta(entry.id)
    meta.status = 'restoring'
    await f.store.writeMeta(entry.id, meta)
    const snapshot = await f.store.readSnapshot(entry.id)
    for (const member of snapshot.members) await f.dsh.createSession(member)

    const store2 = new TrashStore(path.join(f.root, 'data'))
    const service2 = new RecycleService({ store: store2, dsh: f.dsh, scanner: { scanCandidates }, clock: f.now, retentionMs: 72 * HOUR, logger: { info() {}, warn() {} } })
    await service2.init()

    const state = await service2.listState()
    assert.equal(await f.store.readMeta(entry.id), undefined)
    assert.deepEqual(f.dsh.workspaces.get('w1').sessionIds, ['root'])
    assert.ok(f.dsh.isArchived('root'))
    assert.deepEqual([...new Set(f.dsh.published)], ['root'])
    assert.ok(state.logs.some((log) => log.action === 'restore' && log.status === 'success'))
  } finally { await f.cleanup() }
})

test('a failed resume keeps the remaining snapshot visible and a later retry continues without overwriting existing members', async () => {
  const f = await fixture()
  try {
    f.dsh.addSession('root', { cwd: f.work, archived: true, title: '需要恢复的对话' })
    f.dsh.addSession('child', { cwd: f.work, parentSession: 'root', origin: 'subagent', title: '子任务' })
    const originalOrder = [...f.dsh.workspaces.get('w1').sessionIds]
    const preview = await f.service.previewTrash('root')
    const entry = await f.service.commitTrash({ previewId: preview.previewId, selectedIds: [] })
    const meta = await f.store.readMeta(entry.id)
    meta.status = 'restoring'
    await f.store.writeMeta(entry.id, meta)
    const snapshot = await f.store.readSnapshot(entry.id)
    await f.dsh.createSession(snapshot.members[0])
    f.dsh.failCreate = new Error('simulated write failure')

    const store2 = new TrashStore(path.join(f.root, 'data'))
    const service2 = new RecycleService({ store: store2, dsh: f.dsh, scanner: { scanCandidates }, clock: f.now, retentionMs: 72 * HOUR, logger: { info() {}, warn() {} } })
    await service2.init()

    const paused = await service2.listState()
    assert.equal(paused.entries.length, 1)
    assert.equal(paused.entries[0].status, 'trashed')
    assert.equal(paused.entries[0].restoreWarning, '上次恢复未完成，已保留回收站中的记录；可以再次尝试恢复。')
    const stored = await f.store.readMeta(entry.id)
    assert.equal(stored.restoreIncomplete, true)
    assert.equal(f.dsh.sessions.has('root'), true)
    assert.equal(f.dsh.sessions.has('child'), false)

    const resumed = await service2.restore(entry.id)
    assert.deepEqual(resumed.restoredIds, ['root', 'child'])
    assert.deepEqual(f.dsh.workspaces.get('w1').sessionIds, originalOrder)
    assert.ok(f.dsh.isArchived('root'))
    assert.equal(await f.store.readMeta(entry.id), undefined)
  } finally { await f.cleanup() }
})

test('purging clears captured file paths and the activity log can be reset by an explicit management action', async () => {
  const f = await fixture()
  try {
    await f.service.captureWorkspaceSummary('s1', 2, { turn: 1, cwd: f.work, files: [{ path: 'ghost.md' }] })
    f.dsh.addSession('s1', { cwd: f.work, events: [] })
    const preview = await f.service.previewTrash('s1')
    const entry = await f.service.commitTrash({ previewId: preview.previewId, selectedIds: [] })
    const prepared = await f.service.preparePurge({ entryIds: [entry.id] })
    await f.service.purgeWithToken(prepared.token)
    assert.equal(f.store.getState().captures.s1, undefined)
    assert.ok((await f.service.listState()).logs.length > 0)
    await f.service.clearLogs()
    assert.equal((await f.service.listState()).logs.length, 0)
  } finally { await f.cleanup() }
})

test('live conversation writer release targets only the exact Agent lifecycle effect', async () => {
  const live = new Map([['s1', { status: 'idle' }], ['other', { status: 'idle' }]])
  const disposed = []
  const makeEffect = (label, id) => {
    const dispose = async () => { disposed.push(label); live.delete(id) }
    dispose[Symbol.for('cordis.effect')] = { label }
    return dispose
  }
  const runtime = { fibers: [{ _disposables: [makeEffect('agentLoop.lifecycle(other)', 'other')] }, { _disposables: [] }] }
  const registry = { values: () => [runtime] }
  const agents = { get: (id) => live.get(id) }
  await assert.rejects(releaseAgentLifecycle(registry, agents, 's1'), /无法释放/)
  runtime.fibers[1]._disposables.push(makeEffect('agentLoop.lifecycle(s1)', 's1'))
  assert.equal(await releaseAgentLifecycle(registry, agents, 's1'), true)
  assert.deepEqual(disposed, ['agentLoop.lifecycle(s1)'])
  assert.ok(live.has('other'))
  assert.equal(await releaseAgentLifecycle(registry, agents, 'already-cold'), false)
})

test('historical discovery scans only real turn windows and excludes volatile dependency trees', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-history-window-'))
  const work = path.join(root, 'workspace')
  try {
    const base = Date.now()
    const inside = path.join(work, 'generated', 'inside.txt')
    const empty = path.join(work, 'generated', 'empty-output')
    const outside = path.join(work, 'before-window.txt')
    const dependency = path.join(work, 'node_modules', 'package', 'index.js')
    const mixedCaseDependency = path.join(work, 'Node_Modules', 'package', 'index.js')
    await write(inside, 'script output')
    await write(outside, 'older file')
    await write(dependency, 'ignored dependency')
    if (process.platform === 'win32') await write(mixedCaseDependency, 'ignored mixed-case dependency')
    await mkdir(empty)
    await utimes(inside, new Date(base), new Date(base))
    await utimes(empty, new Date(base), new Date(base))
    if (process.platform === 'win32') await utimes(mixedCaseDependency, new Date(base), new Date(base))
    await utimes(outside, new Date(base - 10 * 60 * 1000), new Date(base - 10 * 60 * 1000))
    const windows = buildActivityWindows([{
      id: 'old',
      header: { cwd: work },
      events: [
        { type: 'turn/start', time: base - 5_000 },
        { type: 'turn/end', time: base + 5_000 },
      ],
    }])
    assert.equal(windows.length, 1)
    assert.equal(windows[0].start, base - 125_000)
    assert.equal(windows[0].end, base + 125_000)
    const result = await scanHistoricalWindows(windows, { maxEntries: 100 })
    const found = result.found.map((item) => item.path)
    assert.ok(found.includes(inside))
    assert.ok(found.includes(empty))
    assert.ok(!found.includes(outside))
    assert.ok(!found.some((target) => target.includes('node_modules')))
    if (process.platform === 'win32') assert.ok(!found.some((target) => target.includes('Node_Modules')))
    assert.equal(result.truncated, false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('time-window-only candidates are uncertain and stay unselected, while watched products are selected on request', async () => {
  const f = await fixture()
  try {
    const base = f.now()
    const guessed = path.join(f.work, 'timed-output.log')
    const watched = path.join(f.work, 'watched-output.json')
    await write(guessed, 'guess')
    await write(watched, '{"watched":true}')
    await utimes(guessed, new Date(base), new Date(base))
    await utimes(watched, new Date(base), new Date(base))
    f.dsh.addSession('old', {
      cwd: f.work,
      events: [
        { type: 'turn/start', seq: 0, time: base - 1_000, data: { turn: 1 } },
        { type: 'turn/end', seq: 1, time: base + 1_000, data: { turn: 1 } },
      ],
    })
    await f.service.captureWatchBatch('old', { cwd: f.work, paths: [watched], at: base })
    const preview = await f.service.previewTrash('old')
    const guessedCandidate = preview.candidates.find((candidate) => candidate.path === guessed)
    const watchedCandidate = preview.candidates.find((candidate) => candidate.path === watched)
    assert.ok(guessedCandidate)
    assert.ok(watchedCandidate)
    assert.equal(guessedCandidate.uncertain, true)
    assert.equal(guessedCandidate.defaultSelected, false)
    assert.equal(guessedCandidate.selected, false)
    assert.ok(guessedCandidate.evidenceLabels.includes('时间窗推测'))
    assert.equal(watchedCandidate.uncertain, false)
    assert.equal(watchedCandidate.defaultSelected, true)
    assert.ok(watchedCandidate.evidenceLabels.includes('运行时监听'))
    assert.equal(preview.candidatesTruncated, false)
    const entry = await f.service.commitTrash({ previewId: preview.previewId, selectedIds: [watchedCandidate.id] })
    const storedGuess = entry.candidates.find((candidate) => candidate.path === guessed)
    const storedWatched = entry.candidates.find((candidate) => candidate.path === watched)
    assert.equal(storedGuess.selected, false)
    assert.equal(storedWatched.selected, true)
    assert.equal(entry.selectedCount, 1)
  } finally {
    await f.cleanup()
  }
})

test('runtime watcher batches active workspace changes, skips dependency folders and closes after the turn', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-runtime-watch-'))
  const work = path.join(root, 'workspace')
  try {
    await mkdir(work, { recursive: true })
    const output = path.join(work, 'generated.txt')
    const empty = path.join(work, 'empty-output')
    const next = path.join(work, 'second-output.txt')
    await write(output, 'generated')
    await mkdir(empty)
    const batches = []
    let listener
    let closed = 0
    const fakeWatch = (directory, options, callback) => {
      assert.equal(directory, work)
      assert.equal(options.recursive, true)
      listener = callback
      return { on() {}, close() { closed += 1 } }
    }
    const registry = new WorkspaceWatchRegistry({
      watchImpl: fakeWatch,
      flushMs: 20,
      settleMs: 30,
      logger: { warn() {} },
      onBatch: (sessionId, payload) => { batches.push({ sessionId, ...payload }) },
    })
    try {
      registry.start('live', work)
      assert.equal(typeof listener, 'function')
      listener('rename', 'generated.txt')
      listener('rename', 'empty-output')
      listener('rename', path.join('node_modules', 'dependency.js'))
      if (process.platform === 'win32') listener('rename', path.join('Node_Modules', 'dependency.js'))
      listener('rename', path.join('.git', 'index.lock'))
      if (process.platform === 'win32') listener('rename', path.join('.GIT', 'index.lock'))
      await waitFor(() => batches.length === 1)
      assert.deepEqual(new Set(batches[0].paths), new Set([output, empty]))
      assert.equal(batches[0].sessionId, 'live')
      assert.equal(batches[0].cwd, work)
      await write(next, 'second')
      listener('rename', 'second-output.txt')
      registry.finish('live')
      await waitFor(() => batches.length === 2)
      assert.deepEqual(batches[1].paths, [next])
      await waitFor(() => registry.sessions.size === 0)
      assert.equal(closed, 1)
      registry.flush('live')
      assert.equal(batches.length, 2)
    } finally {
      await registry.dispose()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

async function waitFor(check, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('condition was not met before timeout')
}

test('native recursive watcher reports a real file written during the active turn', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-native-watch-'))
  const work = path.join(root, 'workspace')
  try {
    await mkdir(work, { recursive: true })
    const product = path.join(work, 'script-output.txt')
    const batches = []
    const registry = new WorkspaceWatchRegistry({
      flushMs: 60,
      settleMs: 80,
      logger: { warn() {} },
      onBatch: (sessionId, payload) => { batches.push({ sessionId, ...payload }) },
    })
    try {
      registry.start('native', work)
      await new Promise((resolve) => setTimeout(resolve, 120))
      await write(product, 'written while the turn is active')
      await waitFor(() => batches.some((batch) => batch.paths.includes(product)), 5000)
      const captured = batches.find((batch) => batch.paths.includes(product))
      assert.equal(captured.sessionId, 'native')
      assert.equal(captured.cwd, work)
      registry.finish('native')
      await waitFor(() => registry.sessions.size === 0, 3000)
    } finally {
      await registry.dispose()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
