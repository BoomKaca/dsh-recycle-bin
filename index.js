import { spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { RecycleService } from './lib/service.js'
import { TrashStore } from './lib/store.js'
import { scanCandidates } from './lib/scanner.js'
import { WorkspaceWatchRegistry } from './lib/watch.js'

export const name = 'chat-recycle-bin'
export const inject = ['webServer', 'sessionPersistence', 'workspaceRegistry', 'sessionQuery', 'agents']

const HOUR = 60 * 60 * 1000
const ROUTE = '/api/chat-recycle-bin'

function json(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(body)
}

async function readBody(req) {
  const chunks = []
  let bytes = 0
  for await (const chunk of req) {
    bytes += chunk.length
    if (bytes > 512 * 1024) throw new Error('请求内容过大。')
    chunks.push(chunk)
  }
  if (bytes === 0) return {}
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    throw new Error('请求格式无效。')
  }
}

function revealInFileManager(target, kind) {
  const platform = process.platform
  let child
  if (platform === 'win32') {
    child = kind === 'file'
      ? spawn('explorer.exe', ['/select,', target], { detached: true, stdio: 'ignore' })
      : spawn('explorer.exe', [target], { detached: true, stdio: 'ignore' })
  } else if (platform === 'darwin') {
    child = spawn('open', kind === 'file' ? ['-R', target] : [target], { detached: true, stdio: 'ignore' })
  } else {
    child = spawn('xdg-open', [kind === 'file' ? path.dirname(target) : target], { detached: true, stdio: 'ignore' })
  }
  child.on('error', () => {})
  child.unref()
}

function profileDataRoot(ctx) {
  const profile = process.env.DSH_PROFILE_DIR
    || ctx.get?.('profileContext')?.dir
    || path.join(os.homedir(), '.dsh', 'profiles', process.env.DSH_PROFILE || 'desktop')
  return path.join(profile, 'plugin-data', 'chat-recycle-bin')
}

/**
 * DSH 0.4 keeps an Agent opened for the UI alive until its owner fiber unloads.
 * The permanent-deletion contract expects every live holder to release its
 * Agent before session persistence takes the write lock. Locate only the
 * lifecycle effect labelled for this exact Session; never unwind other Agents.
 */
export async function releaseAgentLifecycle(registry, agents, id) {
  if (!agents.get(id)) return false
  const label = `agentLoop.lifecycle(${id})`
  const effectSymbol = Symbol.for('cordis.effect')
  for (const runtime of registry.values()) {
    for (const fiber of runtime.fibers) {
      for (const dispose of fiber._disposables || []) {
        if (typeof dispose === 'function' && dispose[effectSymbol]?.label === label) {
          await dispose()
          if (agents.get(id)) throw new Error('对话的写入占用未能释放。')
          return true
        }
      }
    }
  }
  throw new Error('无法释放该对话的写入占用，请关闭该对话或重启 DSH 后重试；对话和文件均未删除。')
}

export async function apply(ctx, config = {}) {
  const logger = ctx.logger || console
  const retentionHours = Number.isFinite(config.retentionHours) ? config.retentionHours : 72
  if (retentionHours < 72) throw new Error('保留时间不能少于 72 小时。')
  const retentionMs = retentionHours * HOUR
  const intervalMs = Math.max(1000, Number.isFinite(config.scanIntervalSeconds) ? config.scanIntervalSeconds * 1000 : 30_000)
  const includeReferencedFiles = config.includeReferencedFiles === true
  const persistence = ctx.sessionPersistence
  const registry = ctx.workspaceRegistry
  const query = ctx.sessionQuery
  const agents = ctx.agents
  const workspaceChanges = ctx.get('workspaceChanges')

  const dsh = {
    async listSessions() {
      return query.listSessions()
    },
    async readSession(id) {
      return query.readSession(id)
    },
    async exists(id) {
      return (await persistence.stat(id)) !== undefined
    },
    async deleteSession(id) {
      return registry.deleteSession(id)
    },
    async createSession(member) {
      const handle = await persistence.create(member.header, {
        inheritedEventCount: member.inheritedEventCount,
      })
      try {
        await handle.append(member.events)
        await handle.flush()
      } finally {
        await handle.close().catch(() => {})
      }
    },
    async titleFor(id) {
      const snapshot = await query.readTitle(id)
      return snapshot ? { title: snapshot.title, updatedAt: snapshot.updatedAt } : undefined
    },
    isRunning(id) {
      return agents.get(id)?.status === 'running'
    },
    async releaseLiveSession(id) {
      return releaseAgentLifecycle(ctx.registry, agents, id)
    },
    archivedIds() {
      return registry.archivedSessionIds || []
    },
    pinnedIds() {
      return registry.pinnedSessionIds || []
    },
    isArchived(id) {
      return (registry.archivedSessionIds || []).includes(id)
    },
    workspaceOf(id) {
      return registry.resolveBySession(id)
    },
    workspaceById(id) {
      return registry.get(id)
    },
    async findWorkspaceForDirectory(directory) {
      if (!directory) return undefined
      try {
        const matches = await registry.findByMainDirectory(directory)
        return matches[0]
      } catch {
        return undefined
      }
    },
    async attachSession(workspaceId, sessionId) {
      await registry.get(workspaceId).attachSession(sessionId)
    },
    async reorderSession(workspaceId, sessionId, beforeSessionId) {
      await registry.get(workspaceId).insertSessionBefore(sessionId, beforeSessionId)
    },
    async archiveSession(sessionId) {
      await registry.archiveSession(sessionId)
    },
    async pinSession(sessionId) {
      await registry.pinSession(sessionId)
    },
    async publishRestoredSession(sessionId) {
      const controller = ctx.get('sessionController')
      if (!controller?.resolveAgent) return { published: false, reason: 'session controller unavailable' }
      const result = await controller.resolveAgent(sessionId)
      if ('error' in result) return { published: false, reason: result.error.message || String(result.error) }
      return { published: true }
    },
    liveWorkspaceCaptures(member) {
      if (!workspaceChanges) return []
      const captured = []
      for (const event of member.events || []) {
        if (event.type !== 'workspace/changes') continue
        const summary = workspaceChanges.summary(member.id, event.seq)
        if (!summary) continue
        for (const file of summary.files || []) {
          captured.push({ path: path.resolve(summary.cwd, file.path), cwd: summary.cwd, turn: summary.turn, seq: event.seq })
        }
      }
      return captured
    },
  }

  const store = new TrashStore(profileDataRoot(ctx))
  const service = new RecycleService({
    store,
    dsh,
    scanner: { scanCandidates },
    retentionMs,
    logger,
    includeReferencedFiles,
  })
  await service.init()
  const watchers = new WorkspaceWatchRegistry({
    onBatch: (sessionId, payload) => service.captureWatchBatch(sessionId, payload),
    logger,
  })
  ctx.effect(() => () => watchers.dispose())
  const currentCwds = new Map()
  for (const liveAgent of agents.list?.() || []) {
    const liveCwd = liveAgent?.session?.header?.cwd
    if (!liveCwd) continue
    currentCwds.set(liveAgent.session.id, liveCwd)
    // Covers plugin activation or a hot reload while a turn is already running.
    if (liveAgent.status === 'running') watchers.start(liveAgent.session.id, liveCwd)
  }

  const routeDispose = ctx.webServer.register({
    kind: 'prefix',
    path: ROUTE,
    async handler(req, res) {
      try {
        const url = new URL(req.url || '/', 'http://127.0.0.1')
        const action = url.pathname.slice(ROUTE.length).replace(/^\/+|\/+$/g, '')
        if (action === 'state' && req.method === 'GET') {
          return json(res, 200, { ok: true, data: await service.listState() })
        }
        if (req.method !== 'POST') return json(res, 405, { ok: false, error: '不支持此请求方式。' })
        const body = await readBody(req)
        let data
        switch (action) {
          case 'preview':
            data = await service.previewTrash(body.sessionId)
            break
          case 'trash':
            data = await service.commitTrash({ previewId: body.previewId, selectedIds: body.selectedIds })
            break
          case 'restore':
            data = await service.restore(body.entryId)
            break
          case 'selection':
            data = await service.updateSelection(body.entryId, {
              selectedIds: body.selectedIds,
              reconfirmIds: body.reconfirmIds,
              pruneEmptyDirs: body.pruneEmptyDirs,
            })
            break
          case 'prepare-purge':
            data = await service.preparePurge({ entryIds: body.entryIds || [], all: body.all === true })
            break
          case 'purge':
            data = await service.purgeWithToken(body.token)
            break
          case 'reveal': {
            const target = await service.revealTarget({ entryId: body.entryId, previewId: body.previewId, candidateId: body.candidateId })
            revealInFileManager(target.path, target.kind)
            data = { opened: true }
            break
          }
          case 'retry':
            data = await service.retryTask(body.taskId, { reconfirm: body.reconfirm === true })
            break
          case 'dismiss-task':
            data = await service.dismissTask(body.taskId)
            break
          case 'clear-logs':
            data = await service.clearLogs()
            break
          default:
            return json(res, 404, { ok: false, error: '未知操作。' })
        }
        return json(res, 200, { ok: true, data })
      } catch (error) {
        logger.warn?.(`[chat-recycle-bin] request failed: ${error?.message || error}`)
        return json(res, 400, { ok: false, error: error?.message || '操作失败。' })
      }
    },
  })
  ctx.effect(() => routeDispose)

  const timer = setInterval(() => {
    service.tick().catch((error) => logger.warn?.(`[chat-recycle-bin] scheduled cleanup failed: ${error?.message || error}`))
  }, intervalMs)
  timer.unref?.()
  ctx.effect(() => () => clearInterval(timer))
  setTimeout(() => {
    service.tick().catch((error) => logger.warn?.(`[chat-recycle-bin] startup cleanup failed: ${error?.message || error}`))
  }, 1200).unref?.()

  ctx.on('session/event', (session, event) => {
    if (event.type === 'workspace-root/change' && event.data?.cwd) {
      currentCwds.set(session.id, event.data.cwd)
      watchers.updateCwd(session.id, event.data.cwd)
      return
    }
    if (event.type === 'turn/start') {
      const cwd = currentCwds.get(session.id) || session.header?.cwd
      if (cwd) watchers.start(session.id, cwd)
      return
    }
    if (event.type === 'turn/end') {
      watchers.finish(session.id)
      return
    }
    if (event.type !== 'workspace/changes') return
    const summary = workspaceChanges?.summary(session.id, event.seq)
    if (!summary) return
    service.captureWorkspaceSummary(session.id, event.seq, summary).catch((error) => {
      logger.warn?.(`[chat-recycle-bin] capture failed: ${error?.message || error}`)
    })
  })
}
