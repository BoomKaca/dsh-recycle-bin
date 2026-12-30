/**
 * DSH Host entry for the Chat Recycle Bin plugin.
 *
 * Host role: translates injected DSH services into the adapter consumed by
 * RecycleService, registers the `/api/chat-recycle-bin` route on the host web
 * server, and wires session/turn events and workspace watchers. The browser
 * UI (client.js) is a separate Client plugin that reaches the Host only via
 * these HTTP routes; persistence stays under the active DSH Profile's
 * `plugin-data/chat-recycle-bin` directory.
 *
 * Inputs: the Cordis/DSH `ctx` (webServer, sessionPersistence,
 * workspaceRegistry, sessionQuery, agents, plus optional workspaceChanges,
 * profileContext and sessionController) and plugin config. Outputs: HTTP
 * routes, cleanup timers, event listeners and disposable watchers; the plugin
 * makes no outbound network requests and binds no port of its own.
 *
 * Invariants: retentionHours must be >= 72 and scan intervals are clamped to
 * >= 1s; conversation and workspace mutations go through DSH host APIs; the
 * HTTP route relies solely on the DSH host's authentication and origin
 * checks; before a move into the bin only the Agent lifecycle effect labelled
 * for that exact Session is released.
 *
 * Compatibility: the `agentLoop.lifecycle(<id>)` effect label and Cordis
 * fiber/effect internals mirror DSH 0.4 and must be rechecked on upgrades.
 */
import { spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { RecycleService } from './lib/service.js'
import { TrashStore } from './lib/store.js'
import { scanCandidates } from './lib/scanner.js'
import { WorkspaceWatchRegistry } from './lib/watch.js'

/** Cordis plugin name registered with the DSH host. */
export const name = 'chat-recycle-bin'
/** Host services required before this plugin activates; optional services are read with `ctx.get()`. */
export const inject = ['webServer', 'sessionPersistence', 'workspaceRegistry', 'sessionQuery', 'agents']

const HOUR = 60 * 60 * 1000
// Mount prefix on the DSH web server; client.js uses the same path.
const ROUTE = '/api/chat-recycle-bin'

/** Send one JSON payload with no-store/nosniff headers and end the response. */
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

/**
 * Read a JSON request body, capped at 512 KiB. An empty body or a JSON value
 * that is not an object returns `{}`; malformed JSON and over-limit bodies
 * throw an Error carrying the user-facing message.
 */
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

/**
 * Open the validated target in the OS file manager, selecting the file when
 * the platform supports it (Explorer `/select`, Finder `-R`; `xdg-open` opens
 * the parent directory). The child is detached/unref'd and spawn errors are
 * ignored, so this is fire-and-forget; `target` must already have passed
 * `service.revealTarget()`'s workspace and link checks.
 */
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

/**
 * Resolve the profile-scoped data root. Precedence: DSH_PROFILE_DIR, then
 * profileContext.dir, then ~/.dsh/profiles/<DSH_PROFILE or desktop>; data is
 * kept under plugin-data/chat-recycle-bin so it stays out of workspaces and
 * survives plugin updates.
 */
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
 *
 * Matching the exact `agentLoop.lifecycle(<id>)` label matters because other
 * conversations can share the same runtime and fibers; disposing anything
 * else would close unrelated writers. The fiber/effect shape and
 * `Symbol.for('cordis.effect')` metadata are DSH 0.4 internals.
 *
 * @param {{ values(): Iterable<{ fibers: Iterable<{ _disposables?: unknown[] }> }> }} registry Cordis runtime registry from `ctx.registry`.
 * @param {{ get(id: string): unknown }} agents Live Agent map from `ctx.agents`.
 * @param {string} id Session id whose persistence writer should be released.
 * @returns {Promise<boolean>} `false` if `id` has no live Agent; `true` once the exact lifecycle effect is disposed.
 * @throws {Error} If the effect is missing, or the Agent is still live after disposal; the caller then keeps the conversation and files unchanged.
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

/**
 * Activate the plugin against one DSH host context.
 *
 * Creates the profile-scoped store and service, runs service initialization
 * (including interrupted move/restore recovery), subscribes watchers for
 * already-running turns, mounts the HTTP route and schedules cleanup. All
 * long-lived resources are registered as `ctx.effect` disposals; session
 * events are observed with `ctx.on`.
 *
 * @param {object} ctx DSH plugin context providing the injected services, `effect`, `on` and `get`.
 * @param {{ retentionHours?: number, scanIntervalSeconds?: number, includeReferencedFiles?: boolean }} [config] Plugin configuration.
 * @returns {Promise<void>} Resolves once initialization and registration are complete; cleanup is owned by the host context.
 * @throws {Error} If `retentionHours` is below 72 or plugin initialization fails.
 */
export async function apply(ctx, config = {}) {
  const logger = ctx.logger || console
  const retentionHours = Number.isFinite(config.retentionHours) ? config.retentionHours : 72
  // Reject shorter retention rather than silently clamping; 72 hours is the
  // documented minimum.
  if (retentionHours < 72) throw new Error('保留时间不能少于 72 小时。')
  const retentionMs = retentionHours * HOUR
  // Non-finite intervals fall back to 30s; valid intervals are clamped to >= 1s.
  const intervalMs = Math.max(1000, Number.isFinite(config.scanIntervalSeconds) ? config.scanIntervalSeconds * 1000 : 30_000)
  const includeReferencedFiles = config.includeReferencedFiles === true
  const persistence = ctx.sessionPersistence
  const registry = ctx.workspaceRegistry
  const query = ctx.sessionQuery
  const agents = ctx.agents
  const workspaceChanges = ctx.get('workspaceChanges')

  // Adapter boundary between RecycleService and the DSH host. All conversation
  // and workspace reads/writes go through these methods; the service never
  // reaches into host persistence or registries directly.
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
    // Native DSH deletion; the service snapshots first and releases the exact
    // live Agent before calling this so the write lock can be acquired.
    async deleteSession(id) {
      return registry.deleteSession(id)
    },
    // Restore path: create the native session with its inherited-event count,
    // append the snapshot events, flush, and always close the handle. Close
    // errors are swallowed so they cannot mask the append/flush outcome.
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
    // Release the exact live Agent before native deletion can take the session write lock.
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
    // Fallback for restore when the saved workspace id no longer exists; the
    // first path match wins and lookup failures mean "no fallback".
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
    // Best-effort publication through the optional sessionController; a missing
    // controller or a resolveAgent error result yields `published: false`
    // instead of failing restore.
    async publishRestoredSession(sessionId) {
      const controller = ctx.get('sessionController')
      if (!controller?.resolveAgent) return { published: false, reason: 'session controller unavailable' }
      const result = await controller.resolveAgent(sessionId)
      if ('error' in result) return { published: false, reason: result.error.message || String(result.error) }
      return { published: true }
    },
    // Read workspace/changes summaries from the optional workspaceChanges
    // service for a member's persisted events; each file is resolved against
    // summary.cwd. Returns [] when that service is absent.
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

  // Store lives under the active DSH Profile, outside workspaces and the
  // source tree; service.init() also recovers interrupted moves/restores.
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
  // Watcher batches are persisted through the service's serialized queue;
  // the registry is registered for disposal with the plugin context.
  const watchers = new WorkspaceWatchRegistry({
    onBatch: (sessionId, payload) => service.captureWatchBatch(sessionId, payload),
    logger,
  })
  ctx.effect(() => () => watchers.dispose())
  // Latest known cwd per Session; turn/start prefers it over a possibly stale
  // session header, and workspace-root/change updates it.
  const currentCwds = new Map()
  for (const liveAgent of agents.list?.() || []) {
    const liveCwd = liveAgent?.session?.header?.cwd
    if (!liveCwd) continue
    currentCwds.set(liveAgent.session.id, liveCwd)
    // Covers plugin activation or a hot reload while a turn is already running.
    if (liveAgent.status === 'running') watchers.start(liveAgent.session.id, liveCwd)
  }

  // The route is mounted on DSH's web server as a prefix. The host handles
  // authentication and origin checks before this handler runs; the plugin
  // adds no login and binds no separate listener. Only `state` is read via
  // GET; every mutation is POST with a JSON body.
  const routeDispose = ctx.webServer.register({
    kind: 'prefix',
    path: ROUTE,
    async handler(req, res) {
      try {
        const url = new URL(req.url || '/', 'http://127.0.0.1')
        // Drop the mount prefix and surrounding slashes; the remainder is the
        // action name (empty for the bare prefix).
        const action = url.pathname.slice(ROUTE.length).replace(/^\/+|\/+$/g, '')
        if (action === 'state' && req.method === 'GET') {
          return json(res, 200, { ok: true, data: await service.listState() })
        }
        // Apart from GET `state`, every action requires POST; any other method
        // gets 405 without reading the body.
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
            // revealTarget re-validates workspace roots and link components
            // before the OS file manager is launched with the resolved path.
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
        // Validation and host failures share one 400 response shape; the
        // message is surfaced to the UI and the detail is logged locally.
        logger.warn?.(`[chat-recycle-bin] request failed: ${error?.message || error}`)
        return json(res, 400, { ok: false, error: error?.message || '操作失败。' })
      }
    },
  })
  // Unregister the route when the plugin context is disposed.
  ctx.effect(() => routeDispose)

  // Scheduled cleanup uses an unref'd interval so it never keeps the host
  // process alive; the one-shot startup tick catches up on entries that
  // expired while DSH was not running.
  const timer = setInterval(() => {
    service.tick().catch((error) => logger.warn?.(`[chat-recycle-bin] scheduled cleanup failed: ${error?.message || error}`))
  }, intervalMs)
  timer.unref?.()
  ctx.effect(() => () => clearInterval(timer))
  setTimeout(() => {
    service.tick().catch((error) => logger.warn?.(`[chat-recycle-bin] startup cleanup failed: ${error?.message || error}`))
  }, 1200).unref?.()

  // Session events drive turn lifecycle and workspace-root changes.
  // currentCwds is updated first so turn/start uses the newest cwd even when
  // the session header still carries the old root.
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
      // finish() defers the final flush and close by settleMs so late writes
      // from the just-ended turn are still observed.
      watchers.finish(session.id)
      return
    }
    if (event.type !== 'workspace/changes') return
    // The workspace-change index is optional; without it there is no summary
    // to capture. Capture is fire-and-forget and failures are only logged.
    const summary = workspaceChanges?.summary(session.id, event.seq)
    if (!summary) return
    service.captureWorkspaceSummary(session.id, event.seq, summary).catch((error) => {
      logger.warn?.(`[chat-recycle-bin] capture failed: ${error?.message || error}`)
    })
  })
}
