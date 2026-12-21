/* Native DSH subagent sessions for OpenCode child sessions. */

import { materializeNativeSession } from './native-materialize.js'
import { dshSessionIdFor } from './session-map.js'
import { openCodeDisplayTitle } from './label.js'

const OPEN_CODE_PROVIDER = 'acp-opencode'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function emitNativeSummary(ctx, dshSessionId, { desiredTitle = '', attempts = 1, delayMs = 100 } = {}) {
  let sc = null
  try { sc = ctx && typeof ctx.get === 'function' ? ctx.get('sessionController') : null } catch { sc = null }
  if (!sc || typeof sc.list !== 'function' || typeof ctx?.emit !== 'function') return false
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const listed = await sc.list({}, AbortSignal.timeout(30000))
      const item = Array.isArray(listed?.items) ? listed.items.find((row) => row && String(row.sessionId) === dshSessionId) : null
      if (item) {
        const title = item.projections && item.projections.values ? item.projections.values.title : ''
        if (!desiredTitle || title === desiredTitle || attempt + 1 >= attempts) {
          ctx.emit('api-session/added', item)
          return true
        }
      }
    } catch { /* client publication is best-effort */ }
    if (attempt + 1 < attempts) await sleep(delayMs)
  }
  return false
}

/**
 * Append durable one-shot local-child catalog entries to a parent that is
 * already open in DSH. Never cold-open/announce/detach a parent just to edit
 * its log: a published Session's detach emits `session/disposed`, which the
 * API turns into `api-session/removed` and makes the sidebar row flicker.
 * Cold parents return 'deferred'; their entries are persisted on the child
 * mapping and flushed in one batch when the parent becomes live.
 */
export async function appendSubagentCatalogEntries(ctx, parentDshSessionId, entries, { logger = console } = {}) {
  const session = ctx?.sessions?.get?.(parentDshSessionId) || null
  if (!session) return 'deferred'
  try {
    const existing = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : []
    const already = new Set(existing.filter((event) => event && event.type === 'subagent/catalog' && event.data).map((event) => event.data.childId))
    const missing = (Array.isArray(entries) ? entries : []).filter((entry) => entry && entry.childDshSessionId && !already.has(entry.childDshSessionId))
    if (missing.length === 0) {
      await emitNativeSummary(ctx, parentDshSessionId)
      return 'present'
    }
    for (const entry of missing) {
      session.append('subagent/catalog', {
        version: 1,
        childId: entry.childDshSessionId,
        childCreatedAt: Number.isFinite(Number(entry.childCreatedAt)) ? Number(entry.childCreatedAt) : Date.now(),
        mode: 'one-shot',
        label: typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim() : 'OpenCode subagent',
      })
    }
    await ctx.sessions.flush(session)
    await emitNativeSummary(ctx, parentDshSessionId)
    return 'added'
  } catch (error) {
    logger.warn?.(`[opencode-native] subagent catalog ${parentDshSessionId}: ${error instanceof Error ? error.message : String(error)}`)
    return 'deferred'
  }
}

/** Append one catalog entry; returns 'added' | 'present' | 'deferred'. */
export async function appendSubagentCatalogEntry(ctx, parentDshSessionId, entry, options = {}) {
  return appendSubagentCatalogEntries(ctx, parentDshSessionId, [entry], options)
}

/**
 * Materialize one OpenCode child session as a native one-shot DSH subagent
 * session and register it in its parent's subagent catalog.
 */
export async function importOpenCodeSubagent({
  ctx, client, env = process.env, logger = console, childSession, parentMapping, hint = null, signal = null,
  materialize = materializeNativeSession,
  appendCatalog = appendSubagentCatalogEntry,
}) {
  const ocId = childSession && typeof childSession.id === 'string' ? childSession.id : hint && typeof hint.id === 'string' ? hint.id : ''
  if (!ocId) throw new Error('OpenCode subagent id is required')
  if (!parentMapping || typeof parentMapping.dshSessionId !== 'string') throw new Error('parent DSH session mapping is required')
  if (signal?.aborted) throw Object.assign(new Error('OpenCode subagent import aborted'), { name: 'AbortError' })
  const messages = await client.fetchAllMessages(ocId, signal ? { signal } : undefined)
  if (signal?.aborted) throw Object.assign(new Error('OpenCode subagent import aborted'), { name: 'AbortError' })
  if (!Array.isArray(messages) || messages.length === 0) {
    const error = new Error('OpenCode subagent has no messages yet')
    error.code = 'opencode-native/subagent-empty'
    throw error
  }
  const newestFirst = messages.slice()
  const title = openCodeDisplayTitle(childSession?.title || hint?.description || 'OpenCode 子 agent')
  const cwd = childSession?.location?.directory || parentMapping.cwd || ''
  const createdAt = Number.isFinite(Number(childSession?.time?.created)) ? Number(childSession.time.created) : Date.now()
  const updatedAt = Number.isFinite(Number(childSession?.time?.updated)) ? Number(childSession.time.updated) : createdAt
  const agent = typeof childSession?.agent === 'string' ? childSession.agent : (typeof hint?.agent === 'string' ? hint.agent : '')
  const dshSessionId = dshSessionIdFor(ocId)
  const model = childSession?.model && childSession.model.providerID && childSession.model.id
    ? { provider: OPEN_CODE_PROVIDER, model: `${childSession.model.providerID}/${childSession.model.id}` }
    : undefined
  await materialize(ctx, {
    dshSessionId,
    messages: newestFirst.slice().reverse(),
    title,
    cwd,
    createdAt,
    provider: OPEN_CODE_PROVIDER,
    ...(model ? { model } : {}),
    headerMeta: {
      ...(cwd ? { cwd } : {}),
      parentSession: parentMapping.dshSessionId,
      origin: 'subagent',
      delegationDepth: 1,
    },
    descriptor: { version: 3, mode: 'one-shot', provider: 'opencode', label: title },
  })
  await emitNativeSummary(ctx, dshSessionId, { desiredTitle: title, attempts: 12, delayMs: 150 })
  let catalogPending = false
  try {
    const catalogResult = await appendCatalog(ctx, parentMapping.dshSessionId, {
      childDshSessionId: dshSessionId,
      childCreatedAt: createdAt,
      label: title,
      logger,
    })
    catalogPending = catalogResult === 'deferred'
  } catch (error) {
    catalogPending = true
    logger.warn?.(`[opencode-native] defer subagent catalog ${parentMapping.dshSessionId} <- ${dshSessionId}: ${error instanceof Error ? error.message : String(error)}`)
  }
  return {
    openCodeSessionId: ocId,
    acpSessionId: ocId,
    dshSessionId,
    title,
    agentId: 'opencode',
    kind: 'subagent',
    parentOpenCodeSessionId: parentMapping.openCodeSessionId,
    parentDshSessionId: parentMapping.dshSessionId,
    ...(agent ? { agent } : {}),
    cwd,
    createdAt,
    updatedAt,
    status: 'active',
    ...(catalogPending ? { catalogPending: true } : {}),
    ...(newestFirst[0] && typeof newestFirst[0].id === 'string' ? { lastMirroredMessageId: newestFirst[0].id } : {}),
    ...(newestFirst[0] && newestFirst[0].time && Number.isFinite(newestFirst[0].time.created) ? { lastMirroredAt: newestFirst[0].time.created } : {}),
  }
}
