/* Background mirror: OpenCode TUI/mobile-originated messages → DSH native log. */

import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { dataDir, loadSessionMap, saveSessionMap } from './session-map.js'
import { advanceCursor, canMirrorExternally, newMessagesAfterCursor } from './mirror.js'
import { appendNativeEventAt, translateOpenCodeMessages } from './native-materialize.js'
import { subscribeAcpTurns } from '../mirror-events.js'
import { backgroundCompletionHint, backgroundJobIdOf, runningBackgroundJobsFromMessage } from './background.js'
import { streamOpenCodeEvents } from './events.js'
import { confirmOpenCodeDeleted, deleteNativeSession } from './deletion.js'
import { bootstrapOpenCodeNative } from './bootstrap.js'
import { isClaimedNewSession } from './new-session.js'
import { appendSubagentCatalogEntries, importOpenCodeSubagent } from './subagents.js'
import { withSessionMapLock } from './map-lock.js'
import { traceImport } from './trace.js'

const TURN_TYPES = new Set(['turn/start', 'turn/end', 'step/start', 'step/end', 'system/message', 'assistant/message', 'tool/call', 'tool/result'])

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)) }

/** Append completed external OpenCode messages as one or more native DSH turns. */
export async function appendExternalMessages(ctx, dshSessionId, messages, { provider = 'acp-opencode' } = {}) {
  if (!ctx || !dshSessionId || !Array.isArray(messages) || messages.length === 0) return 0
  return withWritableNativeSession(ctx, dshSessionId, async (session) => {
    const maxTurn = maxTurnOf(session)
    let appended = 0
    const translated = translateOpenCodeMessages(messages, { provider })
    for (const [type, payload, opts, time] of translated) {
      // Incremental external content never adds another protected system head.
      if (type === 'system/message') continue
      let data = payload
      if (TURN_TYPES.has(type) && data && typeof data.turn === 'number') data = { ...data, turn: Math.max(1, maxTurn) + data.turn }
      appendNativeEventAt(session, type, data, opts, time)
      appended += 1
    }
    await flushNativeWrite(ctx, session)
    return appended
  })
}

function maxTurnOf(session) {
  const existing = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : []
  let maxTurn = 0
  for (const event of existing) if (event && event.type === 'turn/start' && event.data && typeof event.data.turn === 'number') maxTurn = Math.max(maxTurn, event.data.turn)
  return maxTurn
}

async function withWritableNativeSession(ctx, dshSessionId, work, keep = null) {
  const live = ctx.sessions.get(dshSessionId) || (keep && keep.has(dshSessionId) ? keep.get(dshSessionId).session : null)
  if (live) return await work(live)
  // Cold mirrored Session: append the already-validated translated events
  // directly to persisted SessionData and flush/close. It never enters the
  // SessionStore, so DSH's controller never considers it occupied and the
  // client never receives transient session/created + session/disposed rows.
  const data = await ctx.sessionData.open(dshSessionId, { mode: 'write' })
  let completed = false
  try {
    const existing = typeof data.snapshotEvents === 'function' ? data.snapshotEvents() : []
    let nextSeq = existing.reduce((max, event) => event && Number.isFinite(Number(event.seq)) ? Math.max(max, Number(event.seq)) : max, -1) + 1
    const offline = {
      id: dshSessionId,
      header: data.header,
      snapshotEvents: () => data.snapshotEvents(),
      append(type, payload, opts) {
        const event = { type, seq: nextSeq++, time: Date.now(), data: payload, ...(opts && typeof opts === 'object' ? opts : {}) }
        data.append([event])
      },
      __bridgeFlush: () => data.flush(),
    }
    const result = await work(offline)
    await data.flush()
    completed = true
    return result
  } finally {
    try { await data.close() } catch { /* release handle; completed work wins */ }
    if (!completed) { /* unflushed staged events are discarded with the handle */ }
  }
}

async function flushNativeWrite(ctx, session) {
  if (typeof session?.__bridgeFlush === 'function') return session.__bridgeFlush()
  return ctx.sessions.flush(session)
}

function releaseLiveSession(dshSessionId, keep) {
  const handle = keep?.get?.(dshSessionId)
  if (!handle) return false
  keep.delete(dshSessionId)
  try { handle.detach?.() } catch { /* already released */ }
  return true
}

/** detach() makes the DSH controller forget a cold row; restore the same native session in its list. */
async function republishNativeRow(ctx, dshSessionId, logger) {
  try {
    await sleep(20)
    const sc = typeof ctx?.get === 'function' ? ctx.get('sessionController') : null
    if (!sc || typeof sc.list !== 'function') return
    const listed = await sc.list({}, AbortSignal.timeout(30000))
    const items = Array.isArray(listed && listed.items) ? listed.items : (Array.isArray(listed) ? listed : [])
    const item = items.find((row) => row && String(row.sessionId) === dshSessionId)
    if (item) ctx.emit('api-session/added', item)
  } catch (error) {
    logger?.warn?.(`[opencode-native] republish ${dshSessionId} failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Externally started long turn: make the user's message visible immediately as
 * an OPEN native turn (no step/turn end yet). This keeps DSH live without
 * emitting one "completed" row per internal OpenCode tool step.
 */
export async function appendExternalTurnStart(ctx, dshSessionId, userMessage, { provider = 'acp-opencode', liveSessions = null } = {}) {
  if (!ctx || !dshSessionId || !userMessage || (userMessage.type !== 'user' && userMessage.type !== 'synthetic')) return null
  return withWritableNativeSession(ctx, dshSessionId, async (session) => {
    const turn = maxTurnOf(session) + 1
    if (userMessage.type === 'synthetic') {
      // OpenCode's background job completion wakes the same session without a
      // user message. Open an empty native turn; the actual continuation
      // assistant/tool steps arrive as ordinary mirrored steps. Background
      // tasks are represented by the native jobs panel, not text hints.
      const hint = backgroundCompletionHint(userMessage)
      if (!hint) return null
      appendNativeEventAt(session, 'turn/start', { turn }, undefined, userMessage.time?.created)
      await flushNativeWrite(ctx, session)
      return turn
    }
    const translated = translateOpenCodeMessages([userMessage, { type: 'idle', time: { created: Date.now() } }], { provider })
    const allowed = new Set(['turn/start', 'step/start', 'user/message'])
    let wroteUser = false
    for (const [type, payload, opts, time] of translated) {
      if (!allowed.has(type)) continue
      let data = payload
      if (data && typeof data.turn === 'number') data = { ...data, turn }
      appendNativeEventAt(session, type, data, opts, time)
      if (type === 'user/message') wroteUser = true
    }
    if (!wroteUser) return null
    await flushNativeWrite(ctx, session)
    return turn
  }, liveSessions)
}

/** Complete the already-open native turn with one aggregated assistant message + tools. */
export async function appendExternalTurnFinish(ctx, dshSessionId, turnMessages, { turn, provider = 'acp-opencode' } = {}) {
  if (!ctx || !dshSessionId || !Number.isInteger(turn) || !Array.isArray(turnMessages) || turnMessages.length === 0) return 0
  return withWritableNativeSession(ctx, dshSessionId, async (session) => {
    const translated = translateOpenCodeMessages(turnMessages, { provider })
    const skip = new Set(['system/message', 'turn/start', 'step/start', 'user/message'])
    let appended = 0
    for (const [type, payload, opts, time] of translated) {
      if (skip.has(type)) continue
      let data = payload
      if (TURN_TYPES.has(type) && data && typeof data.turn === 'number') data = { ...data, turn }
      appendNativeEventAt(session, type, data, opts, time)
      appended += 1
    }
    await flushNativeWrite(ctx, session)
    return appended
  })
}

/** Append ONE completed OpenCode assistant/tool step to the already-open native turn. */
export async function appendExternalStep(ctx, dshSessionId, assistantMessage, { turn, step, stepOpen = true, provider = 'acp-opencode', liveSessions = null, pendingBackgroundIds = [] } = {}) {
  if (!ctx || !dshSessionId || !assistantMessage || assistantMessage.type !== 'assistant' || !Number.isInteger(turn) || !Number.isInteger(step)) return false
  const finish = typeof assistantMessage.finish === 'string' ? assistantMessage.finish : ''
  const isFinal = finish.length > 0 && finish !== 'tool-calls'
  return withWritableNativeSession(ctx, dshSessionId, async (session) => {
    const stepStartedAt = assistantMessage.time?.created
    if (!stepOpen) appendNativeEventAt(session, 'step/start', { turn, step }, undefined, stepStartedAt)
    const translated = translateOpenCodeMessages([assistantMessage], { provider })
    const keep = new Set(['assistant/message', 'tool/call', 'tool/result'])
    let wrote = false
    for (const [type, payload, opts, time] of translated) {
      if (!keep.has(type)) continue
      let data = payload
      if (data && typeof data.turn === 'number') data = { ...data, turn, step }
      else if (data && typeof data === 'object' && type === 'assistant/message') data = { ...data, turn, step }
      appendNativeEventAt(session, type, data, opts, time)
      wrote = true
    }
    if (!wrote) return false
    const finishedAt = assistantMessage.time?.completed || assistantMessage.time?.created
    appendNativeEventAt(session, 'step/end', { turn, step }, undefined, finishedAt)
    if (isFinal) appendNativeEventAt(session, 'turn/end', { turn, reason: 'completed' }, undefined, finishedAt)
    await flushNativeWrite(ctx, session)
    return isFinal
  }, liveSessions)
}

/** Close an external turn on OpenCode idle when no final assistant message followed. */
export async function closeExternalOpenTurn(ctx, dshSessionId, { turn, step, stepOpen = false, liveSessions = null, pendingBackgroundIds = [] } = {}) {
  if (!ctx || !dshSessionId || !Number.isInteger(turn)) return 0
  return withWritableNativeSession(ctx, dshSessionId, async (session) => {
    if (stepOpen && Number.isInteger(step)) {
      session.append('step/end', { turn, step })
    }
    session.append('turn/end', { turn, reason: 'completed' })
    await flushNativeWrite(ctx, session)
    return 1
  }, liveSessions)
}

export function createMirrorWorker({
  ctx, client, env = process.env, logger = ctx?.logger ?? console, intervalMs = 1500, mapFile,
  append = appendExternalMessages,
  openTurn = appendExternalTurnStart,
  finishTurn = appendExternalTurnFinish,
  appendStep = appendExternalStep,
  closeOpenTurn = closeExternalOpenTurn,
  deleteNative = deleteNativeSession,
  eventSource = streamOpenCodeEvents,
  importSession = (context, openCodeSessionId, options) => bootstrapOpenCodeNative(context, { ...options, only: [openCodeSessionId], limit: 1, mapLockHeld: true }),
  importSubagent = (options) => importOpenCodeSubagent({ ctx, client, env, logger, ...options }),
  appendSubagentCatalogs = appendSubagentCatalogEntries,
  reconcileIntervalMs = 60000,
  childDiscoveryIntervalMs = 10000,
  childImportConcurrency = 1,
  childPollEveryTicks = 4,
  eventRetryMs = 3000,
  pendingImportRetryMs = 2000,
}) {
  let timer = null
  let running = false
  const idleWaiters = []
  let disposed = false
  let eventAbort = null
  let reconcileRequested = true
  let lastReconcile = 0
  let childDiscoveryRequested = true
  let lastChildDiscovery = 0
  let pollRound = 0
  const pendingDeletions = new Set()
  const pendingImports = new Map()
  const pendingChildImports = new Map()
  const activeChildImports = new Map()
  const liveSessions = new Map()
  const acpActive = new Set()
  const skipDshTurn = new Map()
  const unsubscribe = subscribeAcpTurns((event) => {
    const id = typeof event?.dshSessionId === 'string' ? event.dshSessionId : ''
    if (!id) return
    if (event.phase === 'started') { acpActive.add(id); skipDshTurn.delete(id) }
    else if (event.phase === 'settled') {
      acpActive.delete(id)
      skipDshTurn.set(id, typeof event.openCodeCursorId === 'string' && event.openCodeCursorId ? event.openCodeCursorId : null)
    }
  })

  async function removeMirroredSession(map, ocId, mapping) {
    const dshId = mapping.dshSessionId
    // A removed OpenCode root owns its subagent children in DSH as well.
    if (mapping.kind !== 'subagent') {
      for (const [childOcId, childMapping] of [...map]) {
        if (!childMapping || childMapping.kind !== 'subagent') continue
        if (childMapping.parentOpenCodeSessionId !== ocId && childMapping.parentDshSessionId !== dshId) continue
        await removeMirroredSession(map, childOcId, childMapping)
      }
    }
    // Drop our own live mirror handle first; deleteNativeSession then safely
    // cancels/evicts an idle or running DSH Agent and detaches the Session.
    releaseLiveSession(dshId, liveSessions)
    acpActive.delete(dshId)
    skipDshTurn.delete(dshId)
    pendingDeletions.delete(ocId)
    pendingImports.delete(ocId)
    pendingChildImports.delete(ocId)
    await deleteNative(ctx, mapping, { env, logger })
    map.delete(ocId)
    logger.info?.(`[opencode-native] OpenCode session deleted; removed DSH mirror ${ocId} -> ${dshId}`)
  }

  async function runEventLoop() {
    while (!disposed) {
      const ac = new AbortController()
      eventAbort = ac
      reconcileRequested = true
      try {
        for await (const event of eventSource({ signal: ac.signal, env })) {
          if (!event || !event.sessionID) continue
          if (event.type === 'session.deleted') pendingDeletions.add(event.sessionID)
          else if (event.type === 'session.created') {
            if (!event.parentID) pendingImports.set(event.sessionID, 0)
            else childDiscoveryRequested = true
          }
        }
      } catch (error) {
        if (!disposed && !ac.signal.aborted) logger.warn?.(`[opencode-native] event stream disconnected: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (disposed) break
      reconcileRequested = true
      await sleep(eventRetryMs)
    }
  }

  async function discoverChildSessions(map) {
    if (typeof client.listSessions !== 'function') { childDiscoveryRequested = false; return }
    try {
      const all = await client.listSessions()
      for (const child of all || []) {
        if (!child || typeof child.id !== 'string' || !child.parentID) continue
        const parent = map.get(child.parentID)
        if (!parent || parent.status !== 'active' || parent.mirrorHidden || !parent.dshSessionId) continue
        const existing = map.get(child.id)
        if (existing && existing.status === 'active') continue
        const previous = pendingChildImports.get(child.id)
        pendingChildImports.set(child.id, {
          ...(previous || {}),
          due: previous?.due ?? Date.now(),
          parentOpenCodeSessionId: child.parentID,
          session: child,
          priority: previous?.priority === true,
          hint: previous?.hint || null,
        })
      }
    } catch (error) {
      logger.warn?.(`[opencode-native] subagent discovery deferred: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      childDiscoveryRequested = false
      lastChildDiscovery = Date.now()
    }
  }

  function queueBackgroundChild(job, parentOpenCodeSessionId) {
    if (!job || job.kind !== 'subagent' || typeof job.id !== 'string' || !job.id) return
    const previous = pendingChildImports.get(job.id)
    pendingChildImports.set(job.id, {
      ...(previous || {}),
      due: Date.now(),
      parentOpenCodeSessionId,
      hint: job,
      priority: true,
    })
  }

  async function recoverStaleOpenTurn(mapping) {
    if (!Number.isInteger(mapping?.mirrorOpenTurn) || typeof ctx?.sessionData?.open !== 'function') return false
    let events = []
    try {
      const data = await ctx.sessionData.open(mapping.dshSessionId, { mode: 'read' })
      const snapshot = typeof data.snapshotEvents === 'function' ? data.snapshotEvents() : []
      // openRead appends synthetic interrupted closers in memory. Those are
      // not evidence that the persisted mirror-owned turn is stale; only the
      // stored prefix may decide whether to drop mirrorOpenTurn.
      events = typeof data.persistedEventCount === 'number' ? snapshot.slice(0, data.persistedEventCount) : snapshot
      if (typeof data.close === 'function') await data.close()
    } catch { return false }
    const turn = mapping.mirrorOpenTurn
    let sawEnd = false
    for (const event of events) {
      if (!event || !event.data || event.data.turn !== turn) continue
      if (event.type === 'turn/end') sawEnd = true
    }
    // Only a turn explicitly ended in the native log is stale. A turn that is
    // not yet visible in a read snapshot (for example after the writer is
    // still flushing or the session was recreated) must be kept: dropping it
    // here loses the assistant step forever and opens empty replacement turns.
    if (!sawEnd) return false
    // The read-side sessionData snapshot can lag or disagree with the live
    // Session about an open turn. If the live session still has this exact
    // turn open, keep the mirror mapping: deleting it makes nativeOpen stay
    // true while mirrorOpenTurn is gone, so every later tick yields forever.
    if (liveOpenTurnNumber(mapping.dshSessionId) === turn) {
      traceImport(env, 'mirror.recover.keep-live-open', { ocId: mapping.openCodeSessionId, dshId: mapping.dshSessionId, turn })
      return false
    }
    const seen = Array.isArray(mapping.mirrorOpenSeen) ? mapping.mirrorOpenSeen.filter((id) => typeof id === 'string' && id.length > 0) : []
    if (seen.length > 0) mapping.lastMirroredMessageId = seen[seen.length - 1]
    delete mapping.mirrorOpenTurn
    delete mapping.mirrorOpenStep
    delete mapping.mirrorStepOpen
    delete mapping.mirrorOpenSeen
    return true
  }

  async function inspectNativeOpenTurn(dshSessionId) {
    let events = []
    let live = null
    try { live = ctx?.sessions?.get?.(dshSessionId) ?? null } catch { live = null }
    if (live && typeof live.snapshotEvents === 'function') {
      events = live.snapshotEvents()
    } else if (typeof ctx?.sessionData?.open === 'function') {
      const data = await ctx.sessionData.open(dshSessionId, { mode: 'read' })
      events = typeof data.snapshotEvents === 'function' ? data.snapshotEvents() : []
      if (typeof data.close === 'function') await data.close()
    }
    let openTurn = 0
    let step = 0
    let stepOpen = false
    let startedAt = 0
    let sawStep = false
    for (const event of events) {
      if (!event || !event.data || typeof event.data.turn !== 'number') continue
      const turn = event.data.turn
      if (event.type === 'turn/start') {
        if (turn > openTurn) {
          openTurn = turn
          step = 0
          stepOpen = false
          sawStep = false
          startedAt = Number(event.time) || startedAt
        }
        continue
      }
      if (event.type === 'turn/end') {
        if (turn === openTurn && openTurn > 0) openTurn = 0
        continue
      }
      if (event.type === 'step/start') {
        if (turn === openTurn && event.data.step > step) {
          step = event.data.step
          stepOpen = true
          sawStep = true
        }
        continue
      }
      if (event.type === 'step/end' && turn === openTurn && sawStep && event.data.step === step) {
        stepOpen = false
      }
    }
    if (openTurn <= 0) return null
    return { openTurn, step: step > 0 ? step : 1, stepOpen, startedAt, bare: !sawStep }
  }

  async function adoptOpenExternalTurn(mapping, dshSessionId, recent) {
    if (Number.isInteger(mapping.mirrorOpenTurn) || typeof ctx?.sessionData?.open !== 'function') return false
    const agents = typeof ctx?.get === 'function' ? ctx.get('agents') : ctx?.agents
    const open = await inspectNativeOpenTurn(dshSessionId)
    if (!open) return false
    // A live DSH Agent owns its own turn. It is safe to adopt only a bare
    // mirror-opened turn when that Agent is idle: DSH writes step/user content
    // synchronously at turn start, while mirror synthetic wakes are turn/start
    // only. Without this an idle Agent plus a lost mapping leaves the native
    // turn open forever and the mirror yields on every tick.
    const liveAgent = agents?.get?.(dshSessionId)
    if (liveAgent !== undefined && !(liveAgent?.phase?.kind === 'idle' && open.bare === true)) return false
    const chronological = Array.isArray(recent) ? recent.slice().reverse() : []
    let cursor = null
    for (const message of chronological.reverse()) {
      if (!message || !message.id) continue
      if (message.type !== 'user' && message.type !== 'synthetic') continue
      const created = message.time && Number.isFinite(message.time.created) ? message.time.created : Number.MAX_SAFE_INTEGER
      if (open.startedAt && created <= open.startedAt) { cursor = message.id; break }
    }
    mapping.mirrorOpenTurn = open.openTurn
    mapping.mirrorOpenStep = open.step
    mapping.mirrorStepOpen = open.stepOpen
    mapping.mirrorOpenSeen = []
    if (cursor && cursor !== mapping.lastMirroredMessageId) {
      const found = recent.find((message) => message && message.id === cursor)
      mapping.lastMirroredMessageId = cursor
      mapping.lastMirroredAt = found && found.time && Number.isFinite(found.time.created) ? found.time.created : Date.now()
    }
    traceImport(env, 'mirror.adopt-open-turn', { ocId: mapping.openCodeSessionId, dshId: dshSessionId, turn: open.openTurn, step: open.step, cursor: mapping.lastMirroredMessageId })
    return true
  }

  /** True when the live native Session currently has an unfinished turn (DSH Agent/hydrator/import). */
  function nativeSessionHasOpenTurn(dshSessionId) {
    let session = null
    try { session = ctx?.sessions?.get?.(dshSessionId) ?? null } catch { session = null }
    if (!session) return false
    let events
    try { events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : [] } catch { return false }
    let open = false
    for (const event of events) {
      if (!event) continue
      if (event.type === 'turn/start') open = true
      else if (event.type === 'turn/end') open = false
    }
    return open
  }

  function liveOpenTurnNumber(dshSessionId) {
    let session = null
    try { session = ctx?.sessions?.get?.(dshSessionId) ?? null } catch { session = null }
    if (!session || typeof session.snapshotEvents !== 'function') return 0
    let events = []
    try { events = session.snapshotEvents() } catch { return 0 }
    let openTurn = 0
    for (const event of events) {
      if (!event || !event.data || typeof event.data.turn !== 'number') continue
      if (event.type === 'turn/start') openTurn = event.data.turn
      else if (event.type === 'turn/end' && event.data.turn === openTurn) openTurn = 0
    }
    return openTurn
  }

  async function flushPendingSubagentCatalogs(map) {
    const groups = new Map()
    for (const [childOcId, mapping] of map) {
      if (!mapping || mapping.kind !== 'subagent' || mapping.catalogPending !== true) continue
      if (!mapping.parentDshSessionId || !mapping.dshSessionId) continue
      // Only a parent already open in DSH may receive catalog events here.
      // Cold-opening it would announce and detach (remove) the parent row.
      if (!ctx?.sessions?.get?.(mapping.parentDshSessionId)) continue
      let group = groups.get(mapping.parentDshSessionId)
      if (!group) { group = []; groups.set(mapping.parentDshSessionId, group) }
      group.push({
        mapping,
        entry: { childDshSessionId: mapping.dshSessionId, childCreatedAt: mapping.createdAt, label: mapping.title },
      })
    }
    let changed = 0
    for (const [parentDshSessionId, group] of groups) {
      try {
        const result = await appendSubagentCatalogs(ctx, parentDshSessionId, group.map((item) => item.entry), { logger })
        if (result === 'deferred') continue
        for (const item of group) {
          if (!item.mapping.catalogPending) continue
          delete item.mapping.catalogPending
          changed += 1
        }
      } catch (error) {
        logger.warn?.(`[opencode-native] pending subagent catalog ${parentDshSessionId}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return changed
  }

  function kickChildImports(map) {
    if (disposed || typeof importSubagent !== 'function') return
    const limit = Math.max(1, Math.min(16, Math.trunc(Number(childImportConcurrency)) || 1))
    if (activeChildImports.size >= limit) return
    // Child fetches/materialization may run in parallel, but never compete
    // with the initial root hydration pass for disk/CPU.
    if ([...map.values()].some((mapping) => mapping && mapping.kind !== 'subagent' && mapping.status === 'hydrating')) return
    const now = Date.now()
    const candidates = [...pendingChildImports.entries()]
      .filter(([childId, item]) => item && (item.due || 0) <= now && !map.get(childId) && !pendingDeletions.has(childId) && !activeChildImports.has(childId))
      .sort((a, b) => Number(b[1].priority === true) - Number(a[1].priority === true) || (a[1].due || 0) - (b[1].due || 0))
    for (const [childId, item] of candidates) {
      if (activeChildImports.size >= limit) break
      const parentId = item.parentOpenCodeSessionId
      const parent = map.get(parentId)
      if (!parent || parent.status !== 'active' || parent.mirrorHidden) {
        if (parent && !parent.mirrorHidden) item.due = Date.now() + pendingImportRetryMs
        else pendingChildImports.delete(childId)
        continue
      }
      pendingChildImports.delete(childId)
      const controller = new AbortController()
      const task = (async () => {
        let childMapping = null
        let cleanup = false
        try {
          let childSession = item.session || null
          if (!childSession && typeof client.getSession === 'function') childSession = await client.getSession(childId, controller.signal)
          if (!childSession) return
          if (disposed || controller.signal.aborted) return
          childMapping = await importSubagent({
            childSession,
            parentMapping: parent,
            hint: item.hint || null,
            env,
            logger,
            signal: controller.signal,
          })
          if (disposed || controller.signal.aborted) {
            cleanup = true
            return
          }
          await withSessionMapLock(async () => {
            if (disposed) { cleanup = true; return }
            const fresh = await loadSessionMap(mapFile, env)
            const freshParent = fresh.get(parentId)
            if (!freshParent || freshParent.status !== 'active' || freshParent.mirrorHidden) {
              cleanup = true
              return
            }
            fresh.set(childId, childMapping)
            await saveSessionMap(fresh, mapFile, env)
          })
          if (cleanup) return
          logger.info?.(`[opencode-native] imported OpenCode subagent ${childId} -> ${childMapping.dshSessionId} (parent ${parent.openCodeSessionId})`)
        } catch (error) {
          if (disposed || controller.signal.aborted || error?.name === 'AbortError') return
          if (error && error.status === 404) return
          const previous = pendingChildImports.get(childId) || item
          pendingChildImports.set(childId, {
            ...previous,
            due: Date.now() + (error && error.code === 'opencode-native/subagent-empty' ? pendingImportRetryMs : 5000),
          })
          logger.warn?.(`[opencode-native] subagent import ${childId} deferred: ${error instanceof Error ? error.message : String(error)}`)
        } finally {
          if (cleanup && childMapping) {
            try { await deleteNative(ctx, childMapping, { env, logger }) } catch { /* best effort for cancelled import */ }
          }
          activeChildImports.delete(childId)
        }
      })()
      activeChildImports.set(childId, { task, controller })
    }
  }

  async function mirrorFullRange(mapping, dshId, ocId, liveSessions) {
    if (typeof client.fetchAllMessages !== 'function') return false
    let all
    try { all = await client.fetchAllMessages(ocId) } catch (error) {
      traceImport(env, 'mirror.full-resync.error', { ocId, dshId, message: error instanceof Error ? error.message : String(error) })
      logger.warn?.(`[opencode-native] full resync fetch ${ocId} failed: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
    traceImport(env, 'mirror.full-resync.fetched', { ocId, dshId, count: Array.isArray(all) ? all.length : -1 })
    if (!Array.isArray(all) || all.length === 0) return false
    const cursor = mapping.lastMirroredMessageId
    const found = cursor ? all.findIndex((message) => message && message.id === cursor) : -1
    if (found < 0) {
      // The cursor was pruned from OpenCode's page window. Fall back to the
      // last mirrored OpenCode timestamp recorded in the native log.
      const boundary = await lastMirroredOpenCodeTime(dshId)
      if (boundary > 0) {
      // Choose the newest already-mirrored message at or before the boundary.
      // newMessagesAfterCursor then returns every message after that cursor.
      const boundaryMessage = all.find((message) => message && message.time && Number.isFinite(Number(message.time.created)) && Number(message.time.created) <= boundary)
      if (boundaryMessage) mapping.lastMirroredMessageId = boundaryMessage.id
      } else {
        mapping.lastMirroredMessageId = all[all.length - 1]?.id ?? cursor
      }
    }
    const fresh = newMessagesAfterCursor(all, mapping.lastMirroredMessageId)
    traceImport(env, 'mirror.full-resync.fresh', { ocId, dshId, cursor: mapping.lastMirroredMessageId, fresh: Array.isArray(fresh) ? fresh.length : null, found: found >= 0 })
    if (fresh === null) return false
    traceImport(env, 'mirror.full-resync', { ocId, dshId, cursor: mapping.lastMirroredMessageId, fresh: fresh.length })
    if (fresh.length > 0) {
      const result = advanceCursor(all, mapping.lastMirroredMessageId)
      if (result.messages && result.messages.length > 0) {
        await append(ctx, dshId, result.messages, { provider: 'acp-opencode' })
        mapping.lastMirroredMessageId = result.cursor
        if (result.lastMirroredAt) mapping.lastMirroredAt = result.lastMirroredAt
        return true
      }
    }
    const starter = Array.isArray(fresh) ? fresh.find((message) => message && (message.type === 'user' || (message.type === 'synthetic' && backgroundCompletionHint(message)))) : null
    if (starter) {
      const syntheticWake = starter.type === 'synthetic'
      const turn = await openTurn(ctx, dshId, starter, { provider: 'acp-opencode', liveSessions })
      if (Number.isInteger(turn)) {
        mapping.mirrorOpenTurn = turn
        mapping.mirrorOpenStep = 1
        mapping.mirrorStepOpen = !syntheticWake
        mapping.mirrorOpenSeen = []
        traceImport(env, 'mirror.full-resync.open', { ocId, dshId, turn, starter: starter.id })
        return true
      }
    }
    return false
  }

  async function lastMirroredOpenCodeTime(dshSessionId) {
    let events = []
    try {
      const data = await ctx.sessionData.open(dshSessionId, { mode: 'read' })
      events = typeof data.snapshotEvents === 'function' ? data.snapshotEvents() : []
      if (typeof data.close === 'function') await data.close()
    } catch { return 0 }
    const kinds = new Set(['assistant/message', 'user/message', 'tool/result'])
    let max = 0
    for (const event of events) {
      if (!event || !kinds.has(event.type)) continue
      const time = Number(event.time)
      if (Number.isFinite(time) && time > max) max = time
    }
    return max
  }

  async function tick() {
    if (running || disposed) return
    running = true
    traceImport(env, 'mirror.tick.begin', {})
    try {
      await withSessionMapLock(async () => {
      let map = await loadSessionMap(mapFile, env)
      traceImport(env, 'mirror.lock.acquired', { size: map.size })
      let dirty = false
      pollRound += 1
      if (typeof client.listSessions === 'function' && (childDiscoveryRequested || Date.now() - lastChildDiscovery >= childDiscoveryIntervalMs)) {
        await discoverChildSessions(map)
      }
      if (typeof client.getSession === 'function' && (reconcileRequested || Date.now() - lastReconcile >= reconcileIntervalMs)) {
        reconcileRequested = false
        lastReconcile = Date.now()
        if (typeof client.listRootSessions === 'function') {
          try {
            const roots = await client.listRootSessions()
            for (const root of roots || []) {
              if (!root || typeof root.id !== 'string') continue
              const existing = map.get(root.id)
              if (!existing || existing.status === 'pending') pendingImports.set(root.id, 0)
            }
          } catch (error) {
            reconcileRequested = true
            logger.warn?.(`[opencode-native] session discovery reconciliation deferred: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
        for (const [ocId, mapping] of [...map]) {
          if (!mapping || mapping.mirrorHidden || (mapping.status !== 'active' && mapping.status !== 'pending')) continue
          try {
            const check = await confirmOpenCodeDeleted(client, ocId)
            if (check.confirmed) { await removeMirroredSession(map, ocId, mapping); dirty = true }
            else if (check.error) logger.warn?.(`[opencode-native] deletion reconciliation deferred for ${ocId}: ${check.error instanceof Error ? check.error.message : String(check.error)}`)
          } catch (error) { logger.warn?.(`[opencode-native] deletion cleanup ${ocId} failed: ${error instanceof Error ? error.message : String(error)}`) }
        }
      }
      for (const ocId of [...pendingDeletions]) {
        const mapping = map.get(ocId)
        pendingDeletions.delete(ocId)
        if (!mapping || mapping.mirrorHidden || (mapping.status !== 'active' && mapping.status !== 'pending')) continue
        try {
          const check = await confirmOpenCodeDeleted(client, ocId)
          if (check.confirmed) { await removeMirroredSession(map, ocId, mapping); dirty = true }
          else if (check.error) { reconcileRequested = true; logger.warn?.(`[opencode-native] deletion event for ${ocId} not confirmed yet: ${check.error instanceof Error ? check.error.message : String(check.error)}`) }
        } catch (error) { logger.warn?.(`[opencode-native] deletion cleanup ${ocId} failed: ${error instanceof Error ? error.message : String(error)}`) }
      }
      if (typeof importSession === 'function' && typeof client.getRecentMessages === 'function') {
        for (const [ocId, due] of [...pendingImports]) {
          if (disposed || due > Date.now() || pendingDeletions.has(ocId)) continue
          const existing = map.get(ocId)
          if (existing && existing.status === 'active') { pendingImports.delete(ocId); continue }
          try {
            // A DSH-originated prompt is already creating/binding this root to
            // its existing native Session. Never import it as a second Session.
            const fresh = (await loadSessionMap(mapFile, env)).get(ocId)
            if (fresh && fresh.status === 'active') { pendingImports.delete(ocId); continue }
            if (await isClaimedNewSession(env, ocId, client)) { pendingImports.delete(ocId); continue }
          } catch { /* fall through to normal discovery; binding remains durable */ }
          try {
            // A newly created OpenCode session is often empty or still streaming
            // its first answer. Wait for one complete turn boundary, then
            // materialize the whole snapshot and switch to live mirroring.
            const recent = await client.getRecentMessages(ocId, { limit: 20 })
            if (disposed) break
            const ready = advanceCursor(recent, null).messages
            if (!Array.isArray(ready) || ready.length === 0) { pendingImports.set(ocId, Date.now() + pendingImportRetryMs); continue }
            if (dirty) { await saveSessionMap(map, mapFile, env); dirty = false }
            const result = await importSession(ctx, ocId, { client, env, logger })
            if (disposed) break
            map = await loadSessionMap(mapFile, env)
            const state = map.get(ocId)
            if (state && state.status === 'active') {
              pendingImports.delete(ocId)
              logger.info?.(`[opencode-native] imported new OpenCode session ${ocId} -> ${state.dshSessionId}`)
            } else pendingImports.set(ocId, Date.now() + pendingImportRetryMs)
          } catch (error) {
            if (error && error.status === 404) { pendingImports.delete(ocId); pendingDeletions.add(ocId) }
            else {
              pendingImports.set(ocId, Date.now() + pendingImportRetryMs)
              logger.warn?.(`[opencode-native] new-session import ${ocId} deferred: ${error instanceof Error ? error.message : String(error)}`)
            }
          }
        }
      }
      for (const [ocId, mapping] of map) {
        if (disposed) break
        if (!mapping || mapping.status !== 'active' || mapping.mirrorHidden) continue
        if (mapping.kind === 'subagent' && pollRound % Math.max(1, childPollEveryTicks) !== 0) {
          const parent = map.get(mapping.parentOpenCodeSessionId)
          const runningBackground = Array.isArray(parent?.mirrorBackgroundJobs) && parent.mirrorBackgroundJobs.includes(ocId)
          if (!runningBackground) continue
        }
        traceImport(env, 'mirror.mapping.enter', { ocId, dshId: mapping.dshSessionId, status: mapping.status, mirrorHidden: Boolean(mapping.mirrorHidden), mirrorOpenTurn: mapping.mirrorOpenTurn ?? null, skipDsh: skipDshTurn.has(mapping.dshSessionId) })
        const liveAtEntry = Boolean(ctx?.sessions?.get?.(mapping.dshSessionId))
        if (Number.isInteger(mapping.mirrorOpenTurn) && !liveAtEntry) {
          // Opening a cold Session through sessionData.open(mode:'write')
          // persists synthetic interrupted closers for an existing open turn.
          // Never write into a cold open mirror turn; wait for DSH to attach.
          traceImport(env, 'mirror.open-turn.wait-live', { ocId, dshId: mapping.dshSessionId, mirrorOpenTurn: mapping.mirrorOpenTurn })
          continue
        }
        if (await recoverStaleOpenTurn(mapping)) {
          dirty = true
          logger.warn?.(`[opencode-native] dropped stale open mirror turn for ${ocId}`)
        }
        traceImport(env, 'mirror.mapping.recovered', { ocId, dshId: mapping.dshSessionId, recovered: mapping.mirrorOpenTurn === undefined })
        const dshId = mapping.dshSessionId
        try {
          // DSH-originated ACP turn: DSH already wrote its own transcript.
          // Advance past the OpenCode messages it produced, never mirror them.
          if (skipDshTurn.has(dshId)) {
            const expectedCursorId = skipDshTurn.get(dshId)
            traceImport(env, 'mirror.skip-dsh', { ocId, dshId, expectedCursorId: expectedCursorId ?? null, mirrorOpenTurn: mapping.mirrorOpenTurn ?? null })
            const recent = await client.getRecentMessages(ocId, { limit: 20 })
            for (const message of recent || []) {
              for (const job of runningBackgroundJobsFromMessage(message)) queueBackgroundChild(job, ocId)
            }
            // Prefer the exact idle observed by the original-server transport.
            // newer messages may already be OpenCode's background-task wake-up
            // and must remain eligible for normal external mirroring.
            const cursorId = expectedCursorId || (recent && recent[0] && recent[0].id) || null
            if (cursorId && cursorId !== mapping.lastMirroredMessageId) {
              const found = Array.isArray(recent) ? recent.find((message) => message && message.id === cursorId) : null
              mapping.lastMirroredMessageId = cursorId
              mapping.lastMirroredAt = found && found.time && Number.isFinite(found.time.created) ? found.time.created : Date.now()
              dirty = true
            }
            skipDshTurn.delete(dshId)
            continue
          }
          const agents = typeof ctx?.get === 'function' ? ctx.get('agents') : ctx?.agents
          const dshAgent = agents?.get?.(dshId) ?? null
          const phase = dshAgent?.phase?.kind
          const live = Boolean(ctx?.sessions?.get?.(dshId))
          const mirrorAllowed = () => canMirrorExternally({
            agentPhase: agents?.get?.(dshId)?.phase?.kind,
            dshSessionLive: Boolean(ctx?.sessions?.get?.(dshId)),
            activeAcpTurn: acpActive.has(dshId),
          })
          traceImport(env, 'mirror.allowance', {
            ocId, dshId,
            agentPhase: dshAgent?.phase?.kind ?? null,
            activeAcp: acpActive.has(dshId),
            dshLive: Boolean(ctx?.sessions?.get?.(dshId)),
            nativeOpen: nativeSessionHasOpenTurn(dshId),
            mirrorOpenTurn: mapping.mirrorOpenTurn ?? null,
            cursor: mapping.lastMirroredMessageId,
          })
          if (!mirrorAllowed()) continue
          traceImport(env, 'mirror.openturn.enter', { ocId, dshId, mirrorOpenTurn: mapping.mirrorOpenTurn, nativeOpen: nativeSessionHasOpenTurn(dshId), agentPhase: dshAgent?.phase?.kind, activeAcp: acpActive.has(dshId), dshLive: Boolean(ctx?.sessions?.get?.(dshId)) })
          const recent = await client.getRecentMessages(ocId, { limit: 200 })
          if (disposed) break
          // The fetch above is an await point. Re-check immediately before any
          // write: a phone/desktop message may have started a DSH Agent turn
          // while the HTTP request was in flight. Writing then would collide
          // on the same native turn number.
          if (!mirrorAllowed()) continue
          if (!Number.isInteger(mapping.mirrorOpenTurn) && (dshAgent === null || dshAgent?.phase?.kind === 'idle')) {
            const adopted = await adoptOpenExternalTurn(mapping, dshId, recent)
            traceImport(env, 'mirror.adopt-attempt', { ocId, dshId, adopted })
            if (adopted) dirty = true
          }
          if (Number.isInteger(mapping.mirrorOpenTurn)) {
            const fresh = newMessagesAfterCursor(recent, mapping.lastMirroredMessageId)
            if (fresh === null) {
              traceImport(env, 'mirror.openturn.cursor-null', { ocId, dshId, cursor: mapping.lastMirroredMessageId, mirrorOpenTurn: mapping.mirrorOpenTurn })
                traceImport(env, 'mirror.cursor-out-of-window', { ocId, dshId, cursor: mapping.lastMirroredMessageId })
                await closeOpenTurn(ctx, dshId, { turn: mapping.mirrorOpenTurn, step: mapping.mirrorOpenStep, stepOpen: mapping.mirrorStepOpen === true, liveSessions })
              if (releaseLiveSession(dshId, liveSessions)) await republishNativeRow(ctx, dshId, logger)
              delete mapping.mirrorOpenTurn
              delete mapping.mirrorOpenStep
              delete mapping.mirrorStepOpen
              delete mapping.mirrorOpenSeen
              if (await mirrorFullRange(mapping, dshId, ocId, liveSessions)) dirty = true
              continue
            }
            const seen = new Set(Array.isArray(mapping.mirrorOpenSeen) ? mapping.mirrorOpenSeen : [])
            const backgroundJobs = new Set(Array.isArray(mapping.mirrorBackgroundJobs) ? mapping.mirrorBackgroundJobs : [])
            let openStep = Number.isInteger(mapping.mirrorOpenStep) ? mapping.mirrorOpenStep : 1
            let stepOpen = mapping.mirrorStepOpen === true
            for (const message of fresh) {
              if (!message || typeof message !== 'object') continue
              if (message.type === 'assistant' && typeof message.id === 'string' && !seen.has(message.id)) {
                const settled = Boolean(message.finish || (message.time && message.time.completed))
                if (!settled) continue
                for (const job of runningBackgroundJobsFromMessage(message)) {
                  backgroundJobs.add(job.id)
                  queueBackgroundChild(job, ocId)
                }
                mapping.mirrorBackgroundJobs = [...backgroundJobs]
                dirty = true
            const isFinal = await appendStep(ctx, dshId, message, { turn: mapping.mirrorOpenTurn, step: openStep, stepOpen, provider: 'acp-opencode', liveSessions, pendingBackgroundIds: [...backgroundJobs] })
                seen.add(message.id)
                mapping.mirrorOpenSeen = [...seen]
                dirty = true
                if (isFinal) {
                  mapping.lastMirroredMessageId = message.id
                  mapping.lastMirroredAt = message.time && Number.isFinite(message.time.created) ? message.time.created : Date.now()
                  delete mapping.mirrorOpenTurn
                  delete mapping.mirrorOpenStep
                  delete mapping.mirrorStepOpen
                  delete mapping.mirrorOpenSeen
                  logger.info?.(`[opencode-native] final mirrored step ${openStep} closed turn ${mapping.mirrorOpenTurn} ${ocId} -> ${dshId}`)
                  if (releaseLiveSession(dshId, liveSessions)) await republishNativeRow(ctx, dshId, logger)
                  break
                }
                openStep += 1
                stepOpen = false
                mapping.mirrorOpenStep = openStep
                mapping.mirrorStepOpen = false
                logger.info?.(`[opencode-native] live mirrored tool step -> turn ${mapping.mirrorOpenTurn} step ${openStep - 1} ${ocId} -> ${dshId}`)
              } else if (message.type === 'idle') {
            await closeOpenTurn(ctx, dshId, { turn: mapping.mirrorOpenTurn, step: openStep, stepOpen, liveSessions, pendingBackgroundIds: [...backgroundJobs] })
                if (releaseLiveSession(dshId, liveSessions)) await republishNativeRow(ctx, dshId, logger)
                mapping.lastMirroredMessageId = message.id
                mapping.lastMirroredAt = message.time && Number.isFinite(message.time.created) ? message.time.created : Date.now()
                delete mapping.mirrorOpenTurn
                delete mapping.mirrorOpenStep
                delete mapping.mirrorStepOpen
                delete mapping.mirrorOpenSeen
                dirty = true
                logger.info?.(`[opencode-native] idle closed live mirrored turn ${ocId} -> ${dshId}`)
                break
              }
            }
            continue
          }
          // A DSH-originated turn (user input on desktop/mobile) or a live
          // history import may already have opened its native turn before
          // acpActive/agentPhase reflects it. Never append a second turn or
          // turn/start under an open native turn — both the completed-message
          // append path and the streaming openTurn path must yield; later ticks
          // retry after the native turn closes.
          if (nativeSessionHasOpenTurn(dshId)) {
            traceImport(env, 'mirror.yield-open-turn', { ocId, dshId })
            continue
          }
          let result = advanceCursor(recent, mapping.lastMirroredMessageId)
          if (result.messages === null) {
            // Cursor fell out of the recent window. Never jump to the newest
            // message; use the full history to mirror everything after the old
            // cursor (including assistant replies that are already settled).
            if (await mirrorFullRange(mapping, dshId, ocId, liveSessions)) dirty = true
            continue
          }
          if (result.messages.length > 0) {
            for (const message of result.messages) {
              for (const job of runningBackgroundJobsFromMessage(message)) queueBackgroundChild(job, ocId)
            }
            await append(ctx, dshId, result.messages, { provider: 'acp-opencode' })
            mapping.lastMirroredMessageId = result.cursor
            if (result.lastMirroredAt) mapping.lastMirroredAt = result.lastMirroredAt
            dirty = true
            logger.info?.(`[opencode-native] mirrored ${result.messages.length} external messages ${ocId} -> ${dshId}`)
          } else {
            const fresh = newMessagesAfterCursor(recent, mapping.lastMirroredMessageId)
            const starter = Array.isArray(fresh)
              ? fresh.find((message) => message && (message.type === 'user' || (message.type === 'synthetic' && backgroundCompletionHint(message))))
              : null
            // Only open a live native turn while the model has not produced any
            // assistant message yet. If assistant/tool content already exists
            // (settled or streaming), wait for advanceCursor to emit a complete
            // turn or its explicit open-turn path; opening a bare user turn here
            // leaves an empty native turn that DSH later marks as interrupted.
            const hasAssistant = Array.isArray(fresh) && fresh.some((message) => message && message.type === 'assistant' && Boolean(message.finish || (message.time && message.time.completed)))
            // A cold Session opened with mode:'write' auto-closes any existing
            // open turn as interrupted. Only stream an open native turn while
            // DSH has this Session live; a cold external turn is written once
            // as a completed turn after OpenCode reaches a settled boundary.
            const liveForOpenTurn = Boolean(ctx?.sessions?.get?.(dshId))
            if (starter && (starter.type === 'synthetic' || !hasAssistant) && liveForOpenTurn) {
              const syntheticWake = starter.type === 'synthetic'
              if (syntheticWake) {
                const completedId = backgroundJobIdOf(starter)
                if (completedId && Array.isArray(mapping.mirrorBackgroundJobs)) {
                  const remaining = mapping.mirrorBackgroundJobs.filter((id) => id !== completedId)
                  if (remaining.length > 0) mapping.mirrorBackgroundJobs = remaining
                  else delete mapping.mirrorBackgroundJobs
                }
              }
              const turn = await openTurn(ctx, dshId, starter, { provider: 'acp-opencode', liveSessions })
              if (Number.isInteger(turn)) {
                mapping.mirrorOpenTurn = turn
                mapping.mirrorOpenStep = 1
                mapping.mirrorStepOpen = !syntheticWake
                mapping.mirrorOpenSeen = []
                dirty = true
                logger.info?.(`[opencode-native] opened live mirrored ${syntheticWake ? 'background continuation' : 'turn'} ${turn} ${ocId} -> ${dshId}`)
              }
            } else if (starter && !liveForOpenTurn) {
              traceImport(env, 'mirror.cold.wait-turn-complete', { ocId, dshId })
            }
          }
        } catch (error) {
          if (disposed) break
          const detail = error instanceof Error ? `${error.message}\n${error.stack || ''}` : String(error)
          logger.warn?.(`[opencode-native] mirror ${ocId} failed: ${error instanceof Error ? error.message : String(error)}`)
          try {
            const dir = dataDir(env)
            mkdirSync(dir, { recursive: true })
            appendFileSync(join(dir, 'mirror-errors.log'), `[${new Date().toISOString()}] ${ocId} ${dshId}\n${detail}\n\n`)
          } catch { /* diagnostics must not break the loop */ }
        }
      }
      if (!disposed) {
        const catalogued = await flushPendingSubagentCatalogs(map)
        if (catalogued > 0) dirty = true
      }
      if (dirty && !disposed) {
        await saveSessionMap(map, mapFile, env)
        traceImport(env, 'mirror.saved', { size: map.size })
        dirty = false
      }
      kickChildImports(map)
      })
    } finally {
      running = false
      traceImport(env, 'mirror.tick.end', {})
      for (const resolve of idleWaiters.splice(0)) resolve()
    }
  }

  return {
    tick,
    async releaseNativeSession(dshSessionId) {
      if (!releaseLiveSession(dshSessionId, liveSessions)) return false
      await republishNativeRow(ctx, dshSessionId, logger)
      return true
    },
    async drain() {
      await Promise.allSettled([...activeChildImports.values()].map((entry) => entry.task))
    },
    start() {
      if (timer !== null || disposed) return
      timer = setInterval(() => { void tick() }, intervalMs)
      timer.unref?.()
      void runEventLoop()
      void tick()
    },
    stop() {
      disposed = true
      if (timer !== null) clearInterval(timer)
      timer = null
      unsubscribe()
      try { eventAbort?.abort() } catch { /* ignore */ }
      for (const id of [...liveSessions.keys()]) releaseLiveSession(id, liveSessions)
      for (const entry of activeChildImports.values()) {
        try { entry.controller.abort() } catch { /* ignore */ }
      }
    },
    async stopAndWait() {
      this.stop()
      if (running) await new Promise((resolve) => idleWaiters.push(resolve))
    },
  }
}
