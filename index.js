/**
 * dsh-session-delete — Host half.
 *
 * One exact POST route that permanently deletes a session:
 *  - a session this process does not hold is deleted immediately;
 *  - a session still resident in this process (opened earlier, idle) cannot be
 *    unlinked safely, so it is recorded as pending and removed on the next
 *    start, before anything attaches it again.
 *  - a session whose log is already gone (a row left over from an earlier
 *    delete) only needs its list accounting cleared.
 *
 * Removing the log files is not enough on its own: a session whose log is
 * missing still counts as workspace membership (its id stays in the workspace
 * record and keeps being listed), so every successful path also detaches the
 * session from the durable list surfaces before announcing the removal.
 *
 * A running agent is never touched.
 */

import { mkdir, readFile, readdir, rm, rmdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'

/** Loader row name; the bundle patch uses the same id. */
export const name = 'dsh-session-delete'

/** Route namespace owned by this plugin. */
const ROUTE_BASE = '/api/dsh-session-delete/v1'

/**
 * One stored log file of a session generation: `session.jsonl`,
 * `session.jsonl.zstd`, `session.v4.jsonl`, `session.v4.jsonl.zstd`, ...
 */
const SESSION_LOG_FILE = /^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/

/** How long after activation the pending queue is drained. */
const DRAIN_DELAY_MS = 3000

/**
 * Register the delete route and the start-up drain.
 * @param ctx - Host context; `connection` is the browser-facing wire layer.
 */
export function apply(ctx) {
  ctx.inject(['connection'], (scope) => {
    const connection = scope.connection
    const register = connection?.fetch?.register
    if (typeof register !== 'function') {
      ctx.logger?.warn?.('[dsh-session-delete] connection has no fetch registry; the route is not served')
      return
    }
    scope.effect(() => register.call(connection.fetch, {
      path: `${ROUTE_BASE}/delete`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: request => handleDelete(ctx, request),
    }), 'dsh-session-delete: delete route')
  })
  // Nothing is attached yet at startup, so this is the moment a deferred
  // deletion can safely reach the disk.
  ctx.inject(['sessionPersistence'], (scope) => {
    const timer = setTimeout(() => {
      void drainPending(ctx).catch(error => {
        ctx.logger?.warn?.(`[dsh-session-delete] pending drain failed: ${messageOf(error)}`)
      })
    }, DRAIN_DELAY_MS)
    scope.effect(() => () => { clearTimeout(timer) }, 'dsh-session-delete: startup drain timer')
  })
}

/**
 * Answer one delete request.
 * @param ctx - Host context.
 * @param request - buffered Fetch request carrying `{ sessionId }`.
 * @returns a JSON response.
 */
async function handleDelete(ctx, request) {
  let payload
  try {
    payload = await request.json()
  } catch {
    return reply(400, { ok: false, code: 'bad-request', message: '请求内容不是有效的 JSON。' })
  }
  const sessionId = payload?.sessionId
  if (typeof sessionId !== 'string' || sessionId.trim() === '') {
    return reply(400, { ok: false, code: 'bad-request', message: '缺少有效的 sessionId。' })
  }
  if (isRunning(ctx, sessionId)) {
    return reply(409, {
      ok: false,
      code: 'session-running',
      message: '这个会话还在运行中，请先停止它再删除。',
    })
  }
  const persistence = ctx.get('sessionPersistence')
  if (persistence === undefined || typeof persistence.stat !== 'function') {
    return reply(503, { ok: false, code: 'unavailable', message: '这个部署没有挂载会话存储，无法删除。' })
  }
  // A failed `stat` means persistence does not know the session at all, which
  // is the same situation as a session that was never materialized: there is
  // nothing to unlink, only leftover list accounting to clear.
  let snapshot
  let stored = false
  try {
    snapshot = await persistence.stat(sessionId)
    stored = snapshot?.location !== undefined && snapshot.location !== null
  } catch {
    stored = false
  }
  const resident = isResident(ctx, sessionId)
  if (!stored) {
    // Nothing on disk to defer or unlink, so no queue entry is written: only the
    // stale list accounting is cleared.
    await detachFromLists(ctx, sessionId)
    forget(ctx, sessionId)
    return reply(200, { ok: true, queued: false, removed: 0, cleared: true })
  }
  // Resident in this process: unlink would fight the live write handle and the
  // session would come straight back from memory. Defer to the next start.
  if (resident) {
    await enqueue(sessionId)
    await detachFromLists(ctx, sessionId)
    forget(ctx, sessionId)
    return reply(200, { ok: true, queued: true })
  }
  const result = await deleteStoredSession(persistence, snapshot)
  if (!result.ok) {
    // The log vanished between `stat` and the unlink: the row is already stale,
    // so clear the accounting instead of reporting a delete failure.
    if (result.code === 'no-log') {
      await detachFromLists(ctx, sessionId)
      forget(ctx, sessionId)
      return reply(200, { ok: true, queued: false, removed: 0, cleared: true })
    }
    return reply(result.status, result)
  }
  await detachFromLists(ctx, sessionId)
  forget(ctx, sessionId)
  return reply(200, { ok: true, queued: false, removed: result.removed })
}

/**
 * Drop the session from the durable surfaces that keep listing it: workspace
 * membership and the pin set. Workspace membership is what resurrects a
 * deleted conversation — a session whose log is gone still satisfies
 * `candidateMatches`, so its id would be served to every client again.
 * @param ctx - Host context.
 * @param sessionId - the session to unlist.
 */
async function detachFromLists(ctx, sessionId) {
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined || typeof registry.list !== 'function') return
  try {
    for (const workspace of registry.list()) {
      const ids = workspace?.sessionIds
      if (!Array.isArray(ids) || !ids.includes(sessionId)) continue
      await workspace.detachSession(sessionId)
    }
    if (typeof registry.unpinSession === 'function') await registry.unpinSession(sessionId)
  } catch (error) {
    ctx.logger?.warn?.(`[dsh-session-delete] list cleanup failed: ${messageOf(error)}`)
  }
}

/**
 * Remove the session's own log files, then its directory when empty.
 * @param persistence - mounted persistence service.
 * @param snapshot - the session's `stat` snapshot carrying `location`.
 * @returns `{ ok: true, removed }` or a failure body with its status.
 */
async function deleteStoredSession(persistence, snapshot) {
  const location = snapshot?.location
  if (location === undefined || location === null || location.kind !== 'jsonl' || typeof location.path !== 'string') {
    return { ok: false, status: 409, code: 'not-materialized', message: '这个会话还没有写入磁盘，没有可删除的记录。' }
  }
  const directory = dirname(location.path)
  const leaf = basename(directory)
  if (leaf === '' || leaf === '.' || leaf === '..' || dirname(directory) === directory) {
    return { ok: false, status: 500, code: 'unsafe-path', message: '拒绝删除：存储路径不是会话专属目录。' }
  }
  let removed = 0
  try {
    const entries = await readdir(directory, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isFile() || !SESSION_LOG_FILE.test(entry.name)) continue
      await rm(join(directory, entry.name), { force: true })
      removed += 1
    }
    if (removed === 0) {
      return { ok: false, status: 404, code: 'no-log', message: '没有找到这个会话的日志文件。' }
    }
    const remaining = await readdir(directory)
    if (remaining.length === 0) await rmdir(directory)
  } catch (error) {
    return { ok: false, status: 500, code: 'delete-failed', message: `删除失败：${messageOf(error)}` }
  }
  return { ok: true, removed }
}

/** An agent for this session is actively working. */
function isRunning(ctx, sessionId) {
  const agents = ctx.get('agents')
  if (agents === undefined || typeof agents.get !== 'function') return false
  return agents.get(sessionId)?.status === 'running'
}

/** The session is currently loaded in this process's store. */
function isResident(ctx, sessionId) {
  const sessions = ctx.get('sessions')
  if (sessions === undefined || typeof sessions.get !== 'function') return false
  return sessions.get(sessionId) !== undefined
}

/** Tell clients the session left the list, mirroring the controller's removal feed. */
function forget(ctx, sessionId) {
  try {
    ctx.emit('api-session/removed', sessionId)
  } catch (error) {
    ctx.logger?.warn?.(`[dsh-session-delete] removal announcement failed: ${messageOf(error)}`)
  }
}

/* ------------------------------------------------------------------ queue */

/** @returns the pending-deletion file under the harness home. */
function queueFile() {
  const home = process.env?.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'session-delete-pending.json')
}

/** @returns the ids recorded for the next start. */
async function readQueue() {
  try {
    const raw = await readFile(queueFile(), 'utf8')
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter(id => typeof id === 'string' && id !== '') : []
  } catch {
    return []
  }
}

/** @param ids - full replacement list. */
async function writeQueue(ids) {
  const file = queueFile()
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, `${JSON.stringify([...new Set(ids)], null, 2)}\n`, 'utf8')
}

/** Add one id to the pending list. */
async function enqueue(sessionId) {
  const ids = await readQueue()
  if (!ids.includes(sessionId)) await writeQueue([...ids, sessionId])
}

/** Delete every queued session that is no longer resident, then rewrite the queue. */
async function drainPending(ctx) {
  const ids = await readQueue()
  if (ids.length === 0) return
  const persistence = ctx.get('sessionPersistence')
  if (persistence === undefined || typeof persistence.stat !== 'function') return
  const keep = []
  for (const sessionId of ids) {
    if (isResident(ctx, sessionId) || isRunning(ctx, sessionId)) {
      keep.push(sessionId)
      continue
    }
    try {
      const snapshot = await persistence.stat(sessionId)
      const stored = snapshot?.location !== undefined && snapshot.location !== null
      const result = stored ? await deleteStoredSession(persistence, snapshot) : { ok: true }
      if (!result.ok && result.code !== 'not-found' && result.code !== 'no-log') {
        keep.push(sessionId)
        continue
      }
      // Queues written by older builds never cleared the workspace accounting,
      // so the drain finishes that part here as well.
      await detachFromLists(ctx, sessionId)
    } catch {
      // Missing already: drop it from the queue and clear its accounting.
      await detachFromLists(ctx, sessionId)
    }
  }
  await writeQueue(keep)
}

/* ----------------------------------------------------------------- output */

/** @param status - HTTP status code. @param body - JSON body. @returns the response. */
function reply(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

/** @param error - unknown thrown value. @returns its message text. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}
