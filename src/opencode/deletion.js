/* Delete a DSH native mirror only after OpenCode authoritatively reports the
 * source session deleted. OpenCode remains the source of truth; this module
 * cleans the derived DSH session through the same lifecycle steps used by the
 * official DSH session manager (cancel/evict Agent, detach Session, detach
 * workspace/archive membership, remove files and projections, notify clients).
 */

import { existsSync } from 'node:fs'
import { readdir, rm, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { loadConfig, loadSessionRecords, saveConfig, saveSessionRecords } from '../acp/store.js'
import { dataDir, loadSessionMap, saveSessionMap } from './session-map.js'

/** A source session is deleted only on an explicit 404 from GET /session/{id}.
 * On success the fetched session is returned alongside, so a caller that
 * already holds the object (the reconcile loop) can reuse it — e.g. to
 * converge a stale model projection — without a second HTTP round trip. */
export async function confirmOpenCodeDeleted(client, openCodeSessionId) {
  try {
    const session = await client.getSession(openCodeSessionId)
    return { confirmed: false, ...(session === null ? { reason: 'empty-response' } : { session }) }
  } catch (error) {
    if (error && (error.status === 404 || error.name === 'OpenCodeHttpError' && error.status === 404)) return { confirmed: true }
    return { confirmed: false, error }
  }
}

function dshHome(env) {
  return env.DSH_HOME || join(env.USERPROFILE || homedir(), '.dsh')
}

async function findSessionDirectories(root, id) {
  const found = []
  if (!existsSync(root)) return found
  async function walk(dir, depth) {
    let entries
    try { entries = await readdir(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const full = join(dir, entry.name)
      if (entry.name === id) { found.push(full); continue }
      if (depth < 3 && !/^[0-9a-f]{8}-/i.test(entry.name)) await walk(full, depth + 1)
    }
  }
  await walk(root, 0)
  return found
}

async function settle(promise, ms, label) {
  let timer
  try {
    await Promise.race([
      Promise.resolve(promise),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms) }),
    ])
  } finally { clearTimeout(timer) }
}

/** Remove the DSH-side mirror and its integration records. Idempotent. */
export async function deleteNativeSession(ctx, mapping, { env = process.env, logger = console } = {}) {
  const dshId = mapping && mapping.dshSessionId
  if (!/^(?:session-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(dshId || '')) throw new Error('invalid DSH session id for deletion')
  const warnings = []
  const note = (message) => { warnings.push(message); logger.warn?.(`[opencode-native] delete ${dshId}: ${message}`) }

  const agents = typeof ctx.get === 'function' ? ctx.get('agents') : ctx.agents
  const agent = agents?.get?.(dshId) ?? null
  if (agent) {
    try { if (typeof agent.cancel === 'function') await settle(agent.cancel({ kind: 'disposed' }), 8000, 'cancel agent') } catch (error) { note(`cancel agent: ${error.message}`) }
    try { if (typeof agent.whenIdle === 'function') await settle(agent.whenIdle(), 8000, 'agent idle') } catch (error) { note(`wait agent: ${error.message}`) }
    try {
      const entry = agents?.store?.get?.(dshId)
      if (entry?.agent === agent && typeof agents.detachEntered === 'function') agents.detachEntered(entry)
      else if (!entry || entry === agent || entry.agent === agent) agents?.store?.delete?.(dshId)
    } catch (error) { note(`evict agent: ${error.message}`) }
  }

  const session = ctx.sessions?.get?.(dshId)
  if (session) {
    try { await settle(ctx.sessions.flush(session), 8000, 'flush session') } catch (error) { note(`flush: ${error.message}`) }
    try {
      const entry = ctx.sessions?.store?.get?.(dshId)
      if (entry && typeof entry.detach === 'function') await settle(entry.detach(), 8000, 'detach session')
      else if (typeof entry === 'function') await settle(entry(), 8000, 'detach session')
    } catch (error) { note(`detach: ${error.message}`) }
  }

  const registry = typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : null
  try { await registry?.unarchiveSession?.(dshId) } catch (error) { note(`unarchive: ${error.message}`) }
  try {
    for (const workspace of registry?.list?.() ?? []) {
      if (Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(dshId)) await workspace.detachSession(dshId)
    }
  } catch (error) { note(`detach workspace: ${error.message}`) }

  const home = dshHome(env)
  const sessionsRoot = resolve(home, 'sessions')
  let filesRemoved = 0
  for (const dir of await findSessionDirectories(sessionsRoot, dshId)) {
    if (resolve(dir).startsWith(sessionsRoot + sep) === false) throw new Error('refusing to remove directory outside sessions root')
    await rm(dir, { recursive: true, force: true })
    filesRemoved += 1
  }
  try { await rm(join(home, 'storages', 'session_projcache', 'sessions', `${dshId}.json`), { force: true }) } catch (error) { note(`projection cache: ${error.message}`) }

  try {
    const records = await loadSessionRecords()
    if (records.delete(dshId)) await saveSessionRecords(records)
  } catch (error) { note(`ACP record: ${error.message}`) }

  try { ctx.emit?.('api-session/removed', dshId) } catch (error) { note(`remove notification: ${error.message}`) }
  return { deleted: true, filesRemoved, warnings }
}

/** Stop live handles and archive one native Session without removing any data. */
export async function hideNativeSession(ctx, mapping, { logger = console } = {}) {
  const dshId = mapping && mapping.dshSessionId
  if (!/^(?:session-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(dshId || '')) throw new Error('invalid DSH session id for hiding')
  const warnings = []
  const note = (message) => { warnings.push(message); logger.warn?.(`[opencode-native] hide ${dshId}: ${message}`) }
  const agents = typeof ctx.get === 'function' ? ctx.get('agents') : ctx.agents
  const agent = agents?.get?.(dshId) ?? null
  if (agent) {
    try { if (typeof agent.cancel === 'function') await settle(agent.cancel({ kind: 'disposed' }), 8000, 'cancel agent') } catch (error) { note(`cancel agent: ${error.message}`) }
    try { if (typeof agent.whenIdle === 'function') await settle(agent.whenIdle(), 8000, 'agent idle') } catch (error) { note(`wait agent: ${error.message}`) }
    try {
      const entry = agents?.store?.get?.(dshId)
      if (entry?.agent === agent && typeof agents.detachEntered === 'function') agents.detachEntered(entry)
      else if (!entry || entry === agent || entry.agent === agent) agents?.store?.delete?.(dshId)
    } catch (error) { note(`evict agent: ${error.message}`) }
  }
  const session = ctx.sessions?.get?.(dshId)
  if (session) {
    try { await settle(ctx.sessions.flush(session), 8000, 'flush session') } catch (error) { note(`flush: ${error.message}`) }
    try {
      const entry = ctx.sessions?.store?.get?.(dshId)
      if (entry && typeof entry.detach === 'function') await settle(entry.detach(), 8000, 'detach session')
      else if (typeof entry === 'function') await settle(entry(), 8000, 'detach session')
    } catch (error) { note(`detach: ${error.message}`) }
  }
  const registry = typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : null
  const archivedIds = registry?.archivedSessionIds
  const wasArchived = Array.isArray(archivedIds)
    ? archivedIds.includes(dshId)
    : archivedIds instanceof Set
      ? archivedIds.has(dshId)
      : false
  try {
    if (!wasArchived) {
      if (typeof registry?.archiveSession === 'function') await registry.archiveSession(dshId, { stopActivity: true })
      else if (typeof registry?.setSessionArchived === 'function') await registry.setSessionArchived(dshId, true)
      else note('workspace archive API unavailable')
    }
  } catch (error) { note(`archive: ${error.message}`) }
  try { ctx.emit?.('api-session/removed', dshId) } catch (error) { note(`hide notification: ${error.message}`) }
  return { hidden: !wasArchived, alreadyArchived: wasArchived, warnings }
}

/** Hide all derived mirrors for a temporary plugin disable, preserving all data. */
export async function hideAllNativeMirrors({ ctx, env = process.env, logger = console } = {}) {
  if (env.DSH_OPENCODE_NATIVE_KEEP_MIRRORS === '1') return { hidden: 0, skipped: true }
  const map = await loadSessionMap(undefined, env)
  let hidden = 0
  for (const mapping of map.values()) {
    if (!mapping || mapping.kind === 'subagent' || mapping.status !== 'active' || !mapping.dshSessionId || mapping.mirrorHidden) continue
    try {
      const result = await hideNativeSession(ctx, mapping, { logger })
      if (result.hidden) {
        mapping.mirrorHidden = true
        hidden += 1
      }
    } catch (error) {
      logger.warn?.(`[opencode-native] hide ${mapping.openCodeSessionId ?? 'unknown'} failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (hidden > 0) await saveSessionMap(map, undefined, env)
  return { hidden }
}

/**
 * Remove the plugin's own ACP agent registration from the shared config and
 * clear a default that points at it. saveConfig re-points a null default at
 * the first remaining agent, so no ghost agent survives an uninstall.
 */
async function removePluginAgentRegistration({ agentId, logger }) {
  try {
    const config = await loadConfig()
    const agents = config.agents.filter((entry) => !entry || entry.id !== agentId)
    const removedAgent = agents.length !== config.agents.length
    const defaultCleared = config.defaultAgent === agentId
    if (!removedAgent && !defaultCleared) return false
    await saveConfig({ ...config, agents, defaultAgent: defaultCleared ? null : config.defaultAgent })
    return true
  } catch (error) {
    logger.warn?.(`[opencode-native] uninstall agent registration removal failed: ${error instanceof Error ? error.message : String(error)}`)
    return false
  }
}

/**
 * Clear every DSH-side mirror this plugin created when the plugin is unloaded.
 *
 * OpenCode remains the source of truth and is never touched here: this removes
 * the derived DSH Sessions, mappings, ACP records, cache entries and plugin
 * state so an uninstalled plugin leaves no hidden OpenCode session shell.
 */
export async function cleanupAllNativeMirrors({ ctx, env = process.env, logger = console, agentId = 'opencode' } = {}) {
  // The default uninstall behavior is to remove the plugin-derived mirrors.
  // This escape hatch preserves them when a user only wants to disable the
  // plugin temporarily, because DSH also disposes the plugin on disable.
  if (env.DSH_OPENCODE_NATIVE_KEEP_MIRRORS === '1') {
    return { cleared: 0, skipped: true }
  }
  const records = await loadSessionMap(undefined, env)
  const entries = [...records.values()].filter((mapping) => mapping && mapping.dshSessionId)
  const results = []
  for (const mapping of entries) {
    try {
      results.push(await deleteNativeSession(ctx, mapping, { env, logger }))
    } catch (error) {
      logger.warn?.(`[opencode-native] uninstall cleanup ${mapping?.openCodeSessionId ?? 'unknown'} failed: ${error instanceof Error ? error.message : String(error)}`)
      results.push({ deleted: false, warnings: [error instanceof Error ? error.message : String(error)] })
    }
  }

  const agentRegistrationRemoved = await removePluginAgentRegistration({ agentId, logger })
  await saveSessionMap(new Map(), undefined, env)
  try { await unlink(join(dataDir(env), 'new-sessions.json')) } catch (error) { /* already absent or cleanup locked */ }
  return { cleared: entries.length, results, agentRegistrationRemoved }
}

/**
 * Delete the plugin's entire state directory: session map, mirror journal,
 * import traces, error logs and stray atomic-write temporaries. Call only
 * after the journal cleanup effect has settled so its final receipt lands
 * first; tracing after this point is a no-op because the trace flag file is
 * gone with the directory.
 */
export async function removePluginStateDir({ env = process.env, logger = console } = {}) {
  const dir = dataDir(env)
  try {
    await rm(dir, { recursive: true, force: true })
    return { removed: true }
  } catch (error) {
    logger.warn?.(`[opencode-native] state directory removal failed: ${error instanceof Error ? error.message : String(error)}`)
    return { removed: false, error: error instanceof Error ? error.message : String(error) }
  }
}
