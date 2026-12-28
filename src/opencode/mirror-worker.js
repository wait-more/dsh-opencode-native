/* Background mirror: OpenCode TUI/mobile-originated messages → DSH native log. */

import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { dataDir, dshSessionIdFor, loadSessionMap, saveSessionMap } from './session-map.js'
import { advanceCursor, canMirrorExternally, newMessagesAfterCursor } from './mirror.js'
import { appendNativeEventAt, translateOpenCodeMessages } from './native-materialize.js'
import { subscribeAcpTurns } from '../mirror-events.js'
import { backgroundCompletionHint, backgroundJobIdOf, runningBackgroundJobsFromMessage } from './background.js'
import { streamOpenCodeEvents } from './events.js'
import { confirmOpenCodeDeleted, deleteNativeSession } from './deletion.js'
import { bootstrapOpenCodeNative, OPEN_CODE_PROVIDER } from './bootstrap.js'
import { isClaimedNewSession } from './new-session.js'
import { appendSubagentCatalogEntries, importOpenCodeSubagent } from './subagents.js'
import { withSessionMapLock } from './map-lock.js'
import { traceImport } from './trace.js'
import { seedVariantCatalog, variantEffortForKey } from './model-variants.js'
import { openMirrorJournal, MirrorJournalBusyError, MirrorJournalReadError, MirrorJournalUnresolvedError } from './mirror-journal.js'
import { isAtomicWriteError } from '../util/atomic-json.js'

const TURN_TYPES = new Set(['turn/start', 'turn/end', 'step/start', 'step/end', 'system/message', 'assistant/message', 'tool/call', 'tool/result'])

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)) }

/** Append completed external OpenCode messages as one or more native DSH turns. */
export async function appendExternalMessages(ctx, dshSessionId, messages, { provider = 'acp-opencode', report = false } = {}) {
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
    return report ? { value: appended, wrote: appended > 0 } : appended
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

/**
 * Warm a cold mirror Session into the live store so an in-flight external turn
 * can stream. Mirrors the bootstrap restore takeover: open(write) →
 * prepare(restore) → flush → enter → announce, then a brief settle so the
 * persistence listener attaches before events flow. The detach disposer is
 * parked in `liveSessions` for releaseLiveSession to hand back when the turn
 * settles — the Session must stay live across syncs while the native turn is
 * open, because a cold write-open would auto-close it. Returns true when the
 * Session is live afterwards (freshly warmed or already live); false on any
 * failure so the caller keeps the wait-turn-complete fallback.
 */
async function warmLiveSessionForMirror(ctx, dshSessionId, liveSessions, logger, warmSettleMs = 250) {
  if (!ctx?.sessionData || typeof ctx.sessionData.open !== 'function') return false
  const sessions = ctx?.sessions
  if (!sessions || typeof sessions.prepare !== 'function' || typeof sessions.enter !== 'function' || typeof sessions.announce !== 'function') return false
  if (sessions.get?.(dshSessionId)) return true
  let data = null
  let detach = null
  try {
    data = await ctx.sessionData.open(dshSessionId, { mode: 'write' })
    const session = sessions.prepare(data, { mode: 'restore' })
    if (typeof data.flush === 'function') await data.flush()
    detach = sessions.enter(session)
    sessions.announce(session)
    if (warmSettleMs > 0) await sleep(warmSettleMs)
    liveSessions.set(dshSessionId, { session, detach })
    return true
  } catch (error) {
    if (detach) {
      try { detach() } catch { /* store already released it */ }
    } else if (data && typeof data.close === 'function') {
      try { await data.close() } catch { /* release the write handle */ }
    }
    if (sessions.get?.(dshSessionId)) return true
    logger?.warn?.(`[opencode-native] warm live session ${dshSessionId} failed: ${error instanceof Error ? error.message : String(error)}`)
    return false
  }
}

/** detach() makes the DSH controller forget a cold row; restore the same native session in its list. */
export async function republishNativeRow(ctx, dshSessionId, logger) {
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
export async function appendExternalTurnStart(ctx, dshSessionId, userMessage, { provider = 'acp-opencode', liveSessions = null, report = false } = {}) {
  if (!ctx || !dshSessionId || !userMessage || (userMessage.type !== 'user' && userMessage.type !== 'synthetic')) return null
  return withWritableNativeSession(ctx, dshSessionId, async (session) => {
    const turn = maxTurnOf(session) + 1
    if (userMessage.type === 'synthetic') {
      // OpenCode's background job completion wakes the same session without a
      // user message. Open an empty native turn; the actual continuation
      // assistant/tool steps arrive as ordinary mirrored steps. Background
      // tasks are represented by the native jobs panel, not text hints.
      const hint = backgroundCompletionHint(userMessage)
      if (!hint) return report ? { value: null, wrote: false } : null
      appendNativeEventAt(session, 'turn/start', { turn }, undefined, userMessage.time?.created)
      await flushNativeWrite(ctx, session)
      return report ? { value: turn, wrote: true } : turn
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
    if (!wroteUser) return report ? { value: null, wrote: false } : null
    await flushNativeWrite(ctx, session)
    return report ? { value: turn, wrote: true } : turn
  }, liveSessions)
}

/** Complete the already-open native turn with one aggregated assistant message + tools. */
export async function appendExternalTurnFinish(ctx, dshSessionId, turnMessages, { turn, provider = 'acp-opencode', report = false } = {}) {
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
    return report ? { value: appended, wrote: appended > 0 } : appended
  })
}

/** Append ONE completed OpenCode assistant/tool step to the already-open native turn. */
export async function appendExternalStep(ctx, dshSessionId, assistantMessage, { turn, step, stepOpen = true, provider = 'acp-opencode', liveSessions = null, pendingBackgroundIds = [], report = false } = {}) {
  if (!ctx || !dshSessionId || !assistantMessage || assistantMessage.type !== 'assistant' || !Number.isInteger(turn) || !Number.isInteger(step)) return false
  const finish = typeof assistantMessage.finish === 'string' ? assistantMessage.finish : ''
  const isFinal = finish.length > 0 && finish !== 'tool-calls'
  return withWritableNativeSession(ctx, dshSessionId, async (session) => {
    // Race guard: the OpenCode turn may have been interrupted while this step
    // was in flight, and DSH already persisted an interrupted turn/end for it
    // (a live abort, or the auto-closer of a cold write-open). Appending any
    // step event now would land after that turn/end and corrupt the stored log
    // (SessionFormatError: step after turn/end). Detect the closed turn and
    // no-op; the streaming caller drops the stale open-turn marker so the
    // completed-turn batch path can mirror any settled messages instead.
    const prior = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : []
    for (const event of prior) {
      if (event && event.type === 'turn/end' && event.data && event.data.turn === turn) {
        return report ? { value: false, wrote: false, turnClosed: true } : false
      }
    }
    const stepStartedAt = assistantMessage.time?.created
    let wroteAny = false
    if (!stepOpen) {
      appendNativeEventAt(session, 'step/start', { turn, step }, undefined, stepStartedAt)
      wroteAny = true
    }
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
      wroteAny = true
    }
    if (!wrote && !wroteAny) return report ? { value: false, wrote: false } : false
    const finishedAt = assistantMessage.time?.completed || assistantMessage.time?.created
    appendNativeEventAt(session, 'step/end', { turn, step }, undefined, finishedAt)
    if (isFinal) appendNativeEventAt(session, 'turn/end', { turn, reason: 'completed' }, undefined, finishedAt)
    await flushNativeWrite(ctx, session)
    return report ? { value: isFinal, wrote: true } : isFinal
  }, liveSessions)
}

/** Close an external turn on OpenCode idle when no final assistant message followed. */
export async function closeExternalOpenTurn(ctx, dshSessionId, { turn, step, stepOpen = false, liveSessions = null, pendingBackgroundIds = [], report = false } = {}) {
  if (!ctx || !dshSessionId || !Number.isInteger(turn)) return report ? { value: 0, wrote: false } : 0
  return withWritableNativeSession(ctx, dshSessionId, async (session) => {
    if (stepOpen && Number.isInteger(step)) {
      session.append('step/end', { turn, step })
    }
    session.append('turn/end', { turn, reason: 'completed' })
    await flushNativeWrite(ctx, session)
    return report ? { value: 1, wrote: true } : 1
  }, liveSessions)
}

/**
 * Close a stale mirror-opened turn on a COLD session, idempotently.
 *
 * DSH auto-persists an interrupted closer for an existing open turn when a cold
 * Session is opened with mode:'write'. This helper opens the session the same
 * way but appends turn/end only when that turn is genuinely still open in the
 * resulting snapshot, so the auto-closer and an explicit close never both land
 * (a double turn/end corrupts the stored log). Used only by the cold
 * stale-open-turn reconciliation; a cold session never streams an open turn.
 */
export async function closeStaleColdOpenTurn(ctx, dshSessionId, { turn, step, stepOpen = false } = {}) {
  if (!ctx || !dshSessionId || !Number.isInteger(turn)) return false
  return withWritableNativeSession(ctx, dshSessionId, async (session) => {
    const events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : []
    for (const event of events) {
      if (event && event.type === 'turn/end' && event.data && event.data.turn === turn) return true
    }
    if (stepOpen && Number.isInteger(step)) session.append('step/end', { turn, step })
    session.append('turn/end', { turn, reason: 'completed' })
    await flushNativeWrite(ctx, session)
    return true
  })
}

/** Event types whose arrival triggers an immediate, targeted mirror sync. */
const SESSION_SYNC_EVENT_TYPES = new Set([
  'session.execution.started',
  'session.execution.succeeded',
  'session.execution.failed',
  'session.step.ended',
])

/** Shell lifecycle events; dispatched to the shell observer, not the message mirror. */
const SHELL_EVENT_TYPES = new Set(['shell.created', 'shell.exited', 'shell.deleted'])

/** How long a mirror's own model/selection write suppresses the DSH->OC push-back.
 * A live-session append fires session/event synchronously, so the intent marker
 * is recorded BEFORE the append and the listener recognises its own write. */
const MIRROR_MODEL_WRITE_TTL_MS = 15_000

/** An OpenCode model reference ({ providerID, id }) as its DSH projection value. */
export function openCodeModelToDshValue(model) {
  if (!model || typeof model !== 'object') return ''
  const id = typeof model.id === 'string' ? model.id.trim() : ''
  if (!id) return ''
  const providerID = typeof model.providerID === 'string' && model.providerID.trim().length > 0 ? model.providerID.trim() : 'opencode'
  return `${providerID}/${id}`
}

/** Inverse of openCodeModelToDshValue, restricted to the acp-opencode route.
 * Splits on the FIRST slash: 'openrouter/openrouter/free' -> providerID
 * 'openrouter', id 'openrouter/free' (OpenCode's own double-prefix quirk).
 * A reasoningEffort on the selection rides along as `variant` only when the
 * shared catalog positively declares it for the exact model; otherwise the
 * switch stays model-only (today's behavior). */
export function dshSelectionToOpenCodeModel(selection, env = process.env) {
  if (!selection || typeof selection !== 'object') return null
  if (selection.provider !== OPEN_CODE_PROVIDER) return null
  const model = typeof selection.model === 'string' ? selection.model : ''
  const slash = model.indexOf('/')
  if (slash <= 0 || slash === model.length - 1) return null
  const providerID = model.slice(0, slash)
  const id = model.slice(slash + 1)
  const effort = typeof selection.reasoningEffort === 'string' ? selection.reasoningEffort.trim() : ''
  const variant = effort !== '' ? variantEffortForKey(`${providerID}/${id}`, effort, env) : null
  return variant === null ? { providerID, id } : { providerID, id, variant }
}

/** Latest authoritative OpenCode model in a batch of mirrored messages:
 * an explicit model-switched record, else the model of the last settled
 * assistant reply. An unsettled (streaming) assistant is not a verdict yet. */
export function latestOpenCodeModelFromMessages(messages) {
  let model = null
  for (const message of messages || []) {
    if (!message || typeof message !== 'object') continue
    if (message.type === 'model-switched') {
      if (message.model && typeof message.model === 'object') model = message.model
    } else if (message.type === 'assistant' && message.model && typeof message.model === 'object'
        && (typeof message.finish === 'string' || (message.time && Number.isFinite(message.time.completed)))) {
      model = message.model
    }
  }
  return model
}

/** OpenCode event-bus topics that hint at a model-catalog mutation. The hint
 * only nudges a fingerprint check; the check decides whether a refresh is due.
 * These are not session-scoped, so dispatchEvent handles them before the
 * sessionID gate. */
const CATALOG_HINT_EVENT_TYPES = new Set(['config.updated', 'model.updated', 'provider.updated'])

/** Stable fingerprint of the OpenCode model catalog: sorted per-model identity
 * and availability fields. Volatile metadata (cost, limits, settings, headers)
 * is excluded — a change there is not a catalog change for the picker. Variant
 * ids ARE picker-relevant (they drive the effort selector), so they count. */
export function catalogFingerprint(models) {
  if (!Array.isArray(models)) return ''
  const entries = []
  for (const model of models) {
    if (!model || typeof model !== 'object') continue
    const providerID = typeof model.providerID === 'string' ? model.providerID : ''
    const id = typeof model.id === 'string' ? model.id : ''
    if (!id) continue
    const name = typeof model.name === 'string' ? model.name : ''
    const type = typeof model.type === 'string' ? model.type : ''
    const enabled = model.enabled === true ? '1' : '0'
    const status = typeof model.status === 'string' ? model.status : ''
    const variants = Array.isArray(model.variants)
      ? model.variants.map((v) => (v && typeof v === 'object' && typeof v.id === 'string' ? v.id : '')).filter(Boolean).sort().join(',')
      : ''
    const defaultVariant = model.experimental && typeof model.experimental === 'object' && typeof model.experimental.defaultVariant === 'string'
      ? model.experimental.defaultVariant
      : ''
    entries.push(`${providerID}/${id}\u0000${name}\u0000${type}\u0000${enabled}\u0000${status}\u0000${variants}\u0000${defaultVariant}`)
  }
  entries.sort()
  return entries.join('\u0001')
}

export function createMirrorWorker({
  ctx, client, env = process.env, logger = ctx?.logger ?? console, intervalMs = 30000, mapFile, mapOptions = {}, journalOptions = {}, journal = true,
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
  eventSyncDebounceMs = 200,
  heartbeatTimeoutMs = 45000,
  warmSettleMs = 250,
  coldStaleQuietMs = 900000,
  catalogCheckIntervalMs = 60000,
  onCatalogChanged = null,
  onShellEvent = null,
  onSessionLifecycle = null,
  catalogCleanup = null,
}) {
  let timer = null
  let running = false
  let tickPromise = null
  let eventLoopPromise = null
  let eventWake = null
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
  // Event-driven immediate sync: OpenCode sessions that emitted a mirror-relevant
  // event and await a targeted syncSession call. Debounced per burst; the sync
  // shares syncSession and the map lock with the reconcile tick.
  const pendingEventSync = new Set()
  let eventSyncTimer = null
  let eventSyncRunning = false
  // Model projection sync (OpenCode -> DSH): sessions whose model changed
  // (session.model.selected) and await a projection append. Debounced per
  // burst; shares the map lock with the reconcile tick and event sync.
  const pendingModelSyncs = new Map()
  let modelSyncTimer = null
  let modelSyncRunning = false
  // DSH -> OpenCode: model/selection appends observed on live sessions await a
  // push to OpenCode. recentMirrorWrites suppresses the echo of selections the
  // mirror itself wrote moments ago (a live-session append fires session/event
  // synchronously, before mapping.mirrorModel is updated).
  const pendingModelPushes = new Map()
  const recentMirrorWrites = new Map()
  let modelPushRunning = false
  let nativeSessionOff = null
  // Model-catalog watcher: OpenCode's /api/model is the upstream source of the
  // DSH picker. A fingerprint comparison detects catalog mutations; a change
  // triggers onCatalogChanged, which the plugin wires to a manager re-probe
  // (fresh agent process -> fresh catalog -> noteModels -> cache + persistence
  // + llm/models-updated).
  let catalogTimer = null
  let catalogRunning = false
  let catalogCheckFailed = false
  let lastCatalogFingerprint = null
  const unsubscribe = subscribeAcpTurns((event) => {
    const id = typeof event?.dshSessionId === 'string' ? event.dshSessionId : ''
    if (!id) return
    if (event.phase === 'started') {
      acpActive.add(id); skipDshTurn.delete(id)
      // A DSH-originated turn is taking this Session over: release any
      // bridge-warmed handle so the store is not held occupied. The ACP turn
      // runs on the original service and does not need the live Session.
      if (releaseLiveSession(id, liveSessions)) void republishNativeRow(ctx, id, logger)
    }
    else if (event.phase === 'settled') {
      acpActive.delete(id)
      skipDshTurn.set(id, typeof event.openCodeCursorId === 'string' && event.openCodeCursorId ? event.openCodeCursorId : null)
    }
  })

  const journalEnabled = journal !== false
  let journalObject = journal && typeof journal === 'object' ? journal : null
  let journalPromise = null
  let lastPersistenceError = null
  let journalBlocked = false
  let journalBlockedReason = null

  function markJournalFatal(error) {
    if (error && typeof error === 'object') {
      try { error.journalFatal = true } catch { /* frozen errors still abort this tick */ }
    }
    return error
  }

  function isJournalBlocking(error) {
    return Boolean(error && (error.journalFatal || error instanceof MirrorJournalReadError || error instanceof MirrorJournalUnresolvedError))
  }

  async function loadJournal() {
    if (!journalEnabled) return null
    if (journalObject) return journalObject
    if (!journalPromise) {
      journalPromise = openMirrorJournal({ env, ...mapOptions, ...journalOptions }).catch((error) => {
        journalPromise = null
        throw error
      })
    }
    return journalPromise
  }

  async function recoverJournal(map) {
    const journal = await loadJournal()
    if (!journal) return
    await journal.load()
    let pruned = []
    try {
      pruned = await journal.pruneDeadIntents()
    } catch (error) {
      logger.warn?.(`[opencode-native] stale journal intent prune failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    let mapChanged = false
    for (const intent of pruned) {
      if (intent.type !== 'import-root' || typeof intent.dshId !== 'string' || !intent.dshId) continue
      // The intent has no receipt, so its materialization never committed. The
      // session it left behind is a partial transcript that the next import
      // would otherwise "reuse" as complete (bootstrap's sessionsExist check),
      // silently dropping the unwritten history. Remove it so the retry
      // materializes fresh from OpenCode, the authoritative source.
      try {
        await deleteNative(ctx, { dshSessionId: intent.dshId }, { env, logger })
      } catch (error) {
        logger.warn?.(`[opencode-native] pruned import residue cleanup failed for ${intent.dshId}: ${error instanceof Error ? error.message : String(error)}`)
      }
      // A hydrating/pending/error mapping is already retry-eligible and will
      // re-import now that the residue is gone. An 'active' mapping would be
      // skipped as already imported, so drop it to force rediscovery.
      const mapping = map.get(intent.ocId)
      if (mapping && mapping.status === 'active') {
        map.delete(intent.ocId)
        mapChanged = true
      }
    }
    const recovered = journal.recover(map)
    if (recovered.changed || mapChanged) await saveSessionMap(map, mapFile, env, mapOptions)
    const fresh = await loadSessionMap(mapFile, env)
    await journal.ack(journal.pendingReceiptIds(), fresh)
  }

  function applyReceiptToMap(receipt, map) {
    for (const snapshot of receipt.snapshots) {
      if (snapshot.draft === null) { map.delete(snapshot.ocId); continue }
      const existing = map.get(snapshot.ocId)
      if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
        for (const key of Object.keys(existing)) if (!Object.hasOwn(snapshot.draft, key)) delete existing[key]
        Object.assign(existing, structuredClone(snapshot.draft))
      } else {
        map.set(snapshot.ocId, structuredClone(snapshot.draft))
      }
    }
  }

  /**
   * Put one native effect behind the durable protocol. The effect must only
   * report wrote:true after the corresponding native flush has succeeded.
   * Unknown failures deliberately leave the intent in place: recovery fences
   * all later effects instead of guessing whether a replay is safe.
   */
  async function journaledEffect({ type, ocId, dshId, detail = null, effect, noEffectError, wrote, unknown, snapshots, map }) {
    if (!journalEnabled) return effect()
    const journal = await loadJournal()
    // Event-driven sync bypasses the tick's recoverJournal preamble, so make the
    // journal self-sufficient here. load() is memoized: a no-op once the tick
    // (or an earlier effect) has already loaded it.
    await journal.load()
    let tx
    try {
      tx = await journal.begin({ type, ocId, dshId, detail })
    } catch (error) {
      // Another in-process effect holds the single-writer transaction. This is
      // contention, not an unknown native outcome: defer instead of fencing.
      if (error instanceof MirrorJournalBusyError) throw error
      throw markJournalFatal(error)
    }
    let outcome
    try {
      outcome = await effect()
    } catch (error) {
      if (noEffectError && noEffectError(error)) {
        try { await journal.noop(tx) } catch (journalError) { throw markJournalFatal(journalError) }
        throw error
      }
      throw markJournalFatal(error)
    }
    if (unknown && unknown(outcome)) {
      throw markJournalFatal(new MirrorJournalUnresolvedError(`${type} for ${ocId} returned a partial/unknown native outcome; automatic writes are fenced`, { ocId, dshId }))
    }
    if (!wrote(outcome)) {
      try { await journal.noop(tx) } catch (error) { throw markJournalFatal(error) }
      return outcome
    }
    let receipt
    try {
      receipt = await journal.applied(tx, snapshots(outcome))
      applyReceiptToMap(receipt, map)
      await saveSessionMap(map, mapFile, env, mapOptions)
      const fresh = await loadSessionMap(mapFile, env)
      await journal.ack([receipt.id], fresh)
    } catch (error) {
      throw markJournalFatal(error)
    }
    traceImport(env, 'mirror.journal.applied', { id: tx.id, type, ocId, dshId })
    return outcome
  }

  function reportedWrote(result) {
    return Boolean(result && typeof result === 'object' && typeof result.wrote === 'boolean') ? result.wrote : undefined
  }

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
    await journaledEffect({
      type: 'delete',
      ocId,
      dshId,
      effect: async () => {
        // Drop our own live mirror handle first; deleteNativeSession then safely
        // cancels/evicts an idle or running DSH Agent and detaches the Session.
        releaseLiveSession(dshId, liveSessions)
        acpActive.delete(dshId)
        skipDshTurn.delete(dshId)
        pendingDeletions.delete(ocId)
        pendingImports.delete(ocId)
        pendingChildImports.delete(ocId)
        return deleteNative(ctx, mapping, { env, logger })
      },
      unknown: (outcome) => Boolean(outcome && typeof outcome === 'object' && Array.isArray(outcome.warnings) && outcome.warnings.length > 0),
      wrote: (outcome) => outcome === undefined || (outcome && typeof outcome === 'object' ? outcome.deleted !== false : Boolean(outcome)),
      snapshots: () => [{ ocId, draft: null }],
      map,
    })
    logger.info?.(`[opencode-native] OpenCode session deleted; removed DSH mirror ${ocId} -> ${dshId}`)
    // The core catalog is append-only: retire this child's entry in its
    // parent's log so the parent's subagent tree loses the dead row.
    if (catalogCleanup && mapping.kind === 'subagent' && mapping.parentDshSessionId) {
      catalogCleanup.schedule(mapping.parentDshSessionId, dshId)
    }
    if (catalogCleanup) {
      void catalogCleanup.dropRecord(dshId).catch(() => { /* derived cache loss is never fatal */ })
    }
  }

  function waitForEventRetry(ms) {
    return new Promise((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (eventWake === done) eventWake = null
        resolve()
      }
      const timer = setTimeout(done, ms)
      timer.unref?.()
      eventWake = done
    })
  }

  /**
   * Schedule a debounced, targeted sync of sessions that emitted mirror-relevant
   * events. A burst (e.g. step.ended adjacent to execution.succeeded) collapses
   * into one sync per session; the sync shares syncSession and the map lock with
   * the reconcile tick, so it can never write a session concurrently with it.
   */
  function scheduleEventSync() {
    if (disposed || eventSyncTimer !== null) return
    eventSyncTimer = setTimeout(() => {
      eventSyncTimer = null
      void runEventSync()
    }, eventSyncDebounceMs)
    eventSyncTimer.unref?.()
  }

  async function runEventSync() {
    if (eventSyncRunning || disposed || pendingEventSync.size === 0) return
    eventSyncRunning = true
    try {
      await withSessionMapLock(async () => {
        const map = await loadSessionMap(mapFile, env)
        const state = { map, dirty: false }
        const batch = [...pendingEventSync]
        pendingEventSync.clear()
        for (const ocId of batch) {
          if (disposed) break
          const mapping = map.get(ocId)
          if (!mapping) continue
          if (await syncSession(ocId, mapping, state, true) === 'stop') break
        }
        if (state.dirty && !disposed) await saveSessionMap(map, mapFile, env, mapOptions)
      })
    } catch (error) {
      // Best-effort: anything a failed event sync misses is recovered by the
      // reconcile tick, so this path never escalates to journal-blocking errors.
      if (!isJournalBlocking(error) && !isAtomicWriteError(error)) {
        logger.warn?.(`[opencode-native] event sync failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    } finally {
      eventSyncRunning = false
      if (pendingEventSync.size > 0 && !disposed) scheduleEventSync()
    }
  }

  function scheduleModelSync() {
    if (disposed || modelSyncTimer !== null) return
    modelSyncTimer = setTimeout(() => {
      modelSyncTimer = null
      void runModelSync()
    }, eventSyncDebounceMs)
    modelSyncTimer.unref?.()
  }

  /**
   * Project an OpenCode model switch into the DSH session's model/selection
   * event so the DSH selector follows the OpenCode side in real time. A
   * declared variant rides along as reasoningEffort — validated against the
   * shared catalog, because an effort the model does not declare would be
   * rejected by DSH's call validation. `mapping.mirrorModel`/`mirrorEffort`
   * record the pair both sides last agreed on; a legacy mapping without
   * mirrorEffort seeds from the projection's current selection instead of
   * appending blindly. The append goes through withWritableNativeSession
   * (live handle, or an offline cold write that never enters the store) and
   * deliberately bypasses the journal: a model append is idempotent in the
   * projection fold and must never be able to block message mirroring.
   */
  async function syncModelProjection(ocId, mapping, state, ocModel, source) {
    const dshValue = openCodeModelToDshValue(ocModel)
    if (!dshValue || !mapping || mapping.status !== 'active' || mapping.mirrorHidden) return false
    const dshId = mapping.dshSessionId
    if (!dshId) return false
    const rawVariant = ocModel && typeof ocModel === 'object' && typeof ocModel.variant === 'string' ? ocModel.variant.trim() : ''
    const effort = rawVariant !== '' && variantEffortForKey(dshValue, rawVariant, env) !== null ? rawVariant : null
    if (mapping.mirrorModel === dshValue && (mapping.mirrorEffort ?? null) === effort) return false
    // Record the write intent BEFORE appending: a live-session append fires
    // session/event synchronously, and the push-back listener must not treat
    // the mirror's own write as a fresh DSH selection.
    recentMirrorWrites.set(dshId, { model: dshValue, effort, at: Date.now() })
    let appended = false
    try {
      await withWritableNativeSession(ctx, dshId, async (session) => {
        if (mapping.mirrorModel === undefined) {
          // Legacy mapping: seed from the projection's current selection so a
          // first convergence never appends a redundant model/selection.
          const events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : []
          let latest = null
          for (const event of events) if (event && event.type === 'model/selection' && event.data) latest = event.data
          if (latest && latest.provider === OPEN_CODE_PROVIDER && latest.model === dshValue) {
            const latestEffort = typeof latest.reasoningEffort === 'string' && latest.reasoningEffort.length > 0 ? latest.reasoningEffort : null
            if (latestEffort === effort) return
          }
        }
        session.append('model/selection', {
          provider: OPEN_CODE_PROVIDER,
          model: dshValue,
          ...(effort === null ? {} : { reasoningEffort: effort }),
        })
        await flushNativeWrite(ctx, session)
        appended = true
      }, liveSessions)
    } catch (error) {
      recentMirrorWrites.delete(dshId)
      logger.warn?.(`[opencode-native] model projection sync failed for ${ocId}: ${error instanceof Error ? error.message : String(error)}`)
      traceImport(env, 'mirror.model-sync-failed', { ocId, dshId, model: dshValue, effort, error: error instanceof Error ? error.message : String(error) })
      return false
    }
    mapping.mirrorModel = dshValue
    mapping.mirrorEffort = effort
    if (state) state.dirty = true
    traceImport(env, appended ? 'mirror.model-synced' : 'mirror.model-seeded', { ocId, dshId, model: dshValue, effort, source })
    if (appended) logger.info?.(`[opencode-native] synced model selection ${ocId} -> ${dshValue}${effort === null ? '' : ` (${effort})`}`)
    return appended
  }

  async function runModelSync() {
    if (modelSyncRunning || disposed || pendingModelSyncs.size === 0) return
    modelSyncRunning = true
    try {
      await withSessionMapLock(async () => {
        const map = await loadSessionMap(mapFile, env)
        const state = { map, dirty: false }
        for (const [ocId, model] of [...pendingModelSyncs]) {
          if (disposed) break
          pendingModelSyncs.delete(ocId)
          const mapping = map.get(ocId)
          if (!mapping) continue
          await syncModelProjection(ocId, mapping, state, model, 'event')
        }
        if (state.dirty && !disposed) await saveSessionMap(map, mapFile, env, mapOptions)
      })
    } catch (error) {
      // Best-effort: a sync this path misses is recovered by the message-flow
      // backstop in syncSession and by bootstrap normalization at startup, so
      // it never escalates to journal-blocking errors.
      if (!isJournalBlocking(error) && !isAtomicWriteError(error)) {
        logger.warn?.(`[opencode-native] model sync failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    } finally {
      modelSyncRunning = false
      if (pendingModelSyncs.size > 0 && !disposed) scheduleModelSync()
    }
  }

  /**
   * Observe DSH-side model selections on live sessions and push them to
   * OpenCode, so the OpenCode side follows the DSH selector in real time.
   * The mirror's own projection writes are suppressed via recentMirrorWrites
   * — suppression matches model AND effort, so a user effort change on the
   * same model is never swallowed by an older same-model echo. A failed push
   * only logs: the prompt-time resolveOpenCodeModel path still carries the
   * DSH selection to OpenCode, so this accelerates agreement, it is never
   * the single point where it happens.
   */
  function onNativeSessionEvent(session, event) {
    if (disposed || !session || !event || event.type !== 'model/selection') return
    const dshId = typeof session.id === 'string' ? session.id : ''
    if (!dshId) return
    const data = event.data
    if (!data || typeof data !== 'object' || typeof data.provider !== 'string' || typeof data.model !== 'string') return
    const effort = typeof data.reasoningEffort === 'string' && data.reasoningEffort.length > 0 ? data.reasoningEffort : null
    const echo = recentMirrorWrites.get(dshId)
    if (echo && echo.model === data.model && (echo.effort ?? null) === effort && Date.now() - echo.at < MIRROR_MODEL_WRITE_TTL_MS) return
    pendingModelPushes.set(dshId, { provider: data.provider, model: data.model, effort, at: Date.now() })
    void processPendingModelPushes()
  }

  async function processPendingModelPushes() {
    if (modelPushRunning || disposed || pendingModelPushes.size === 0) return
    modelPushRunning = true
    try {
      await withSessionMapLock(async () => {
        const map = await loadSessionMap(mapFile, env)
        let dirty = false
        const now = Date.now()
        for (const [dshId, pending] of [...pendingModelPushes]) {
          if (disposed) break
          pendingModelPushes.delete(dshId)
          const latest = pendingModelPushes.get(dshId)
          if (latest && latest.at > pending.at) {
            // A newer selection arrived mid-flight; the next round pushes it.
            pendingModelPushes.set(dshId, latest)
            continue
          }
          for (const [id, echo] of recentMirrorWrites) {
            if (now - echo.at >= MIRROR_MODEL_WRITE_TTL_MS) recentMirrorWrites.delete(id)
          }
          let mapping = null
          for (const candidate of map.values()) {
            if (candidate && candidate.dshSessionId === dshId) { mapping = candidate; break }
          }
          if (!mapping || mapping.status !== 'active' || mapping.mirrorHidden) continue
          const pendingEffort = pending.effort && variantEffortForKey(pending.model, pending.effort, env) !== null ? pending.effort : null
          if (mapping.mirrorModel === pending.model && (mapping.mirrorEffort ?? null) === pendingEffort) continue
          const ocModel = dshSelectionToOpenCodeModel({
            provider: pending.provider,
            model: pending.model,
            ...(pendingEffort === null ? {} : { reasoningEffort: pendingEffort }),
          }, env)
          if (!ocModel || typeof client.setSessionModel !== 'function') continue
          try {
            await client.setSessionModel(mapping.openCodeSessionId, ocModel)
            mapping.mirrorModel = pending.model
            mapping.mirrorEffort = pendingEffort
            dirty = true
            traceImport(env, 'mirror.model-pushed', { ocId: mapping.openCodeSessionId, dshId, model: pending.model, effort: pendingEffort })
            logger.info?.(`[opencode-native] pushed DSH model selection ${pending.model}${pendingEffort === null ? '' : ` (${pendingEffort})`} to OpenCode ${mapping.openCodeSessionId}`)
          } catch (error) {
            traceImport(env, 'mirror.model-push-failed', { ocId: mapping.openCodeSessionId, dshId, model: pending.model, effort: pendingEffort, error: error instanceof Error ? error.message : String(error) })
            logger.warn?.(`[opencode-native] model push to OpenCode failed for ${mapping.openCodeSessionId}: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
        if (dirty && !disposed) await saveSessionMap(map, mapFile, env, mapOptions)
      })
    } catch (error) {
      logger.warn?.(`[opencode-native] model push processing failed: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      modelPushRunning = false
      if (pendingModelPushes.size > 0 && !disposed) void processPendingModelPushes()
    }
  }

  /**
   * Compare OpenCode's current model catalog against the last seen one. The
   * first successful check establishes the baseline (the startup model refresh
   * owns the initial cache); a later mutation invokes onCatalogChanged. An
   * empty catalog is never a change (OpenCode serves nothing while it boots),
   * and a failed check stays quiet after the first warning so an OpenCode
   * outage cannot spam the log.
   */
  async function checkCatalog() {
    if (disposed || catalogRunning || typeof client.getModels !== 'function') return
    catalogRunning = true
    try {
      const models = await client.getModels()
      if (disposed) return
      catalogCheckFailed = false
      const fingerprint = catalogFingerprint(models)
      if (!fingerprint) return
      // Feed the shared variant catalog whenever the catalog moved (variant
      // ids are part of the fingerprint): the effort selector in resolveModel
      // and both sync validation gates read it.
      if (fingerprint !== lastCatalogFingerprint) {
        try { await seedVariantCatalog(models, { env, logger }) } catch { /* additive metadata; the watcher keeps running */ }
        // Effort validation just became (more) accurate: converge existing
        // session projections through the reconcile pass now instead of
        // waiting out the reconcile timer. The backfill no-ops for sessions
        // already in agreement, so an unchanged catalog costs one cheap tick.
        reconcileRequested = true
        requestTick()
      }
      if (lastCatalogFingerprint === null) {
        lastCatalogFingerprint = fingerprint
        traceImport(env, 'catalog.baseline', { models: models.length })
        return
      }
      if (fingerprint === lastCatalogFingerprint) return
      lastCatalogFingerprint = fingerprint
      traceImport(env, 'catalog.changed', { models: models.length })
      logger.info?.('[opencode-native] OpenCode model catalog changed; refreshing the DSH model cache')
      if (typeof onCatalogChanged === 'function') {
        try { onCatalogChanged(fingerprint) } catch (error) {
          logger.warn?.(`[opencode-native] catalog change observer failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    } catch (error) {
      if (!catalogCheckFailed) {
        catalogCheckFailed = true
        logger.warn?.(`[opencode-native] catalog check failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    } finally {
      catalogRunning = false
    }
  }

  function startCatalogWatch() {
    if (disposed || catalogTimer !== null || !(catalogCheckIntervalMs > 0)) return
    catalogTimer = setInterval(() => { void checkCatalog() }, catalogCheckIntervalMs)
    catalogTimer.unref?.()
  }

  function stopCatalogWatch() {
    if (catalogTimer !== null) { clearInterval(catalogTimer); catalogTimer = null }
  }

  /** Wake the reconcile tick immediately (lifecycle events, connect, reconnect). */
  function requestTick() {
    if (disposed) return Promise.resolve()
    const pending = Promise.resolve().then(() => tick())
    tickPromise = pending
    void pending.catch((error) => {
      lastPersistenceError = error
      logger.warn?.(`[opencode-native] background mirror tick failed: ${error instanceof Error ? error.message : String(error)}`)
    }).finally(() => {
      if (tickPromise === pending) tickPromise = null
    })
    return pending
  }

  function notifySessionLifecycle() {
    if (typeof onSessionLifecycle !== 'function') return
    try { onSessionLifecycle() } catch { /* observer cannot break the event loop */ }
  }

  function dispatchEvent(event) {
    if (!event || typeof event.type !== 'string') return
    const type = event.type
    if (SHELL_EVENT_TYPES.has(type)) {
      if (typeof onShellEvent === 'function') {
        try { onShellEvent(event) } catch { /* observer cannot break the event loop */ }
      }
      return
    }
    if (CATALOG_HINT_EVENT_TYPES.has(type)) {
      // Not session-scoped: nudge the catalog fingerprint check immediately.
      void checkCatalog()
      return
    }
    const sessionID = typeof event.sessionID === 'string' ? event.sessionID : ''
    if (!sessionID) return
    if (type === 'session.deleted') {
      pendingDeletions.add(sessionID)
      requestTick()
      notifySessionLifecycle()
    } else if (type === 'session.created') {
      if (!event.parentID) pendingImports.set(sessionID, 0)
      else childDiscoveryRequested = true
      requestTick()
      notifySessionLifecycle()
    } else if (type === 'session.model.selected') {
      // The event itself carries the new model; sync the projection directly
      // instead of waiting for the model-switched message to cross a turn
      // boundary (a lone model-switched record never creates one).
      const data = event.payload && typeof event.payload.data === 'object' && event.payload.data !== null ? event.payload.data : event.payload
      const model = data && typeof data.model === 'object' && data.model !== null ? data.model : null
      if (model && typeof model.id === 'string' && model.id.length > 0) {
        pendingModelSyncs.set(sessionID, model)
        scheduleModelSync()
      }
    } else if (SESSION_SYNC_EVENT_TYPES.has(type)) {
      pendingEventSync.add(sessionID)
      scheduleEventSync()
    }
  }

  async function runEventLoop() {
    while (!disposed) {
      const ac = new AbortController()
      eventAbort = ac
      reconcileRequested = true
      let lastFrameAt = Date.now()
      // Dead-connection detection: OpenCode heartbeats (~15s, `: heartbeat`).
      // A connection silent past heartbeatTimeoutMs is reaped and reconnected;
      // we never fall back to fast polling while the stream is down.
      const watchdog = setInterval(() => {
        if (!disposed && Date.now() - lastFrameAt > heartbeatTimeoutMs) {
          try { ac.abort() } catch { /* already aborted */ }
        }
      }, 10000)
      watchdog.unref?.()
      try {
        for await (const event of eventSource({
          types: null,
          signal: ac.signal,
          env,
          onActivity: () => { lastFrameAt = Date.now() },
          onReady: () => { reconcileRequested = true; requestTick(); void checkCatalog() },
        })) {
          lastFrameAt = Date.now()
          dispatchEvent(event)
        }
      } catch (error) {
        if (!disposed && !ac.signal.aborted) logger.warn?.(`[opencode-native] event stream disconnected: ${error instanceof Error ? error.message : String(error)}`)
      } finally {
        clearInterval(watchdog)
      }
      if (disposed) break
      reconcileRequested = true
      await waitForEventRetry(eventRetryMs)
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

  /**
   * Cold Session carrying an open mirror turn: decide whether that turn is
   * genuinely in flight or stale. OpenCode processes a session's turns one at a
   * time, so an `idle` newest message means nothing is running and the mirror's
   * open turn can only be a leftover (its OpenCode turn settled, or an
   * interrupted-operation phantom). Stale turns are closed cold-safe (idempotent)
   * and the marker dropped so the normal path mirrors pending content as
   * completed turns; a still-running turn keeps waiting for DSH to attach.
   * Returns true when a stale turn was reconciled.
   */
  async function reconcileColdStaleOpenTurn(ocId, mapping, state) {
    const turn = mapping.mirrorOpenTurn
    let recent = []
    try {
      recent = await client.getRecentMessages(ocId, { limit: 20 })
    } catch {
      return false
    }
    const newest = Array.isArray(recent) && recent.length > 0 ? recent[0] : null
    if (!newest || newest.type !== 'idle') {
      // The OpenCode turn has not emitted an idle marker. It may still be in
      // flight (recent activity), or it may have ended or been interrupted
      // without one — which would strand the mirrorOpenTurn marker forever,
      // because the wait-live gate only cold-reconciles a turn whose OpenCode
      // side already settled at idle. Cold-close once the session has been
      // quiet long enough that the turn can no longer plausibly be running;
      // otherwise keep waiting exactly as before. An actively producing turn
      // keeps refreshing `newest`, so this never splits a live turn.
      const newestAt = newest && newest.time && Number.isFinite(newest.time.created) ? newest.time.created : 0
      const quietMs = newestAt > 0 ? Date.now() - newestAt : Number.POSITIVE_INFINITY
      if (quietMs < coldStaleQuietMs) return false
      traceImport(env, 'mirror.open-turn.cold-stale-quiet', { ocId, dshId: mapping.dshSessionId, turn: mapping.mirrorOpenTurn, quietMs: Math.round(quietMs) })
    }
    try {
      await closeStaleColdOpenTurn(ctx, mapping.dshSessionId, {
        turn,
        step: Number.isInteger(mapping.mirrorOpenStep) ? mapping.mirrorOpenStep : undefined,
        stepOpen: mapping.mirrorStepOpen === true,
      })
    } catch (error) {
      logger.warn?.(`[opencode-native] cold stale-open-turn reconcile failed for ${ocId}: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
    delete mapping.mirrorOpenTurn
    delete mapping.mirrorOpenStep
    delete mapping.mirrorStepOpen
    delete mapping.mirrorOpenSeen
    state.dirty = true
    traceImport(env, 'mirror.open-turn.cold-reconciled', { ocId, dshId: mapping.dshSessionId, turn })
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
      const primary = group[0].mapping
      try {
        await journaledEffect({
          type: 'subagent-catalog',
          ocId: primary.openCodeSessionId,
          dshId: primary.dshSessionId,
          detail: { parentDshSessionId, count: group.length },
          effect: async () => {
            const outcome = await appendSubagentCatalogs(ctx, parentDshSessionId, group.map((item) => item.entry), { logger })
            if (outcome !== 'deferred') {
              for (const item of group) {
                if (!item.mapping.catalogPending) continue
                delete item.mapping.catalogPending
                changed += 1
              }
            }
            return outcome
          },
          unknown: (outcome) => outcome === 'deferred',
          wrote: (outcome) => outcome === undefined || outcome === 'added' || outcome === 'present',
          snapshots: () => group.map((item) => ({ ocId: item.mapping.openCodeSessionId, draft: item.mapping })),
          map,
        })
      } catch (error) {
        if (isJournalBlocking(error) || isAtomicWriteError(error)) throw error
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
          if (!journalEnabled) {
            childMapping = await importSubagent({
              childSession,
              parentMapping: parent,
              hint: item.hint || null,
              env,
              logger,
              signal: controller.signal,
            })
            if (disposed || controller.signal.aborted) { cleanup = true; return }
            await withSessionMapLock(async () => {
              if (disposed) { cleanup = true; return }
              const fresh = await loadSessionMap(mapFile, env)
              const freshParent = fresh.get(parentId)
              if (!freshParent || freshParent.status !== 'active' || freshParent.mirrorHidden) { cleanup = true; return }
              fresh.set(childId, childMapping)
              await saveSessionMap(fresh, mapFile, env, mapOptions)
            })
            if (cleanup) return
            logger.info?.(`[opencode-native] imported OpenCode subagent ${childId} -> ${childMapping.dshSessionId} (parent ${parent.openCodeSessionId})`)
            return
          }
          await withSessionMapLock(async () => {
            if (disposed || controller.signal.aborted) return
            const fresh = await loadSessionMap(mapFile, env)
            const freshParent = fresh.get(parentId)
            if (!freshParent || freshParent.status !== 'active' || freshParent.mirrorHidden) return
            await journaledEffect({
              type: 'import-subagent',
              ocId: childId,
              dshId: dshSessionIdFor(childId),
              effect: async () => {
                const outcome = await importSubagent({
                  childSession,
                  parentMapping: freshParent,
                  hint: item.hint || null,
                  env,
                  logger,
                  signal: controller.signal,
                })
                if (!outcome || typeof outcome !== 'object' || typeof outcome.dshSessionId !== 'string') {
                  throw new Error('OpenCode subagent import returned no durable mapping')
                }
                childMapping = outcome
                return outcome
              },
              wrote: () => true,
              noEffectError: (error) => error?.code === 'opencode-native/subagent-empty' || error?.status === 404,
              snapshots: () => [{ ocId: childId, draft: childMapping }],
              map: fresh,
            })
            if (disposed || controller.signal.aborted) cleanup = true
          })
          if (cleanup) return
          logger.info?.(`[opencode-native] imported OpenCode subagent ${childId} -> ${childMapping.dshSessionId} (parent ${parent.openCodeSessionId})`)
        } catch (error) {
          if (isJournalBlocking(error) || isAtomicWriteError(error)) {
            lastPersistenceError = error
            if (error instanceof MirrorJournalUnresolvedError || error instanceof MirrorJournalReadError) {
              journalBlocked = true
              journalBlockedReason = error instanceof Error ? error.message : String(error)
            }
            logger.error?.(`[opencode-native] subagent import ${childId} persistence suspended: ${error instanceof Error ? error.message : String(error)}`)
            return
          }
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
            try {
              await withSessionMapLock(async () => {
                const fresh = await loadSessionMap(mapFile, env)
                await journaledEffect({
                  type: 'delete',
                  ocId: childId,
                  dshId: childMapping.dshSessionId,
                  effect: () => deleteNative(ctx, childMapping, { env, logger }),
                  unknown: (outcome) => Boolean(outcome && typeof outcome === 'object' && Array.isArray(outcome.warnings) && outcome.warnings.length > 0),
                  wrote: (outcome) => outcome === undefined || (outcome && typeof outcome === 'object' ? outcome.deleted !== false : Boolean(outcome)),
                  snapshots: () => [{ ocId: childId, draft: null }],
                  map: fresh,
                })
              })
            } catch (error) { lastPersistenceError = error }
          }
          activeChildImports.delete(childId)
        }
      })()
      activeChildImports.set(childId, { task, controller })
    }
  }

  async function mirrorFullRange(mapping, dshId, ocId, liveSessions, map) {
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
        const appendOutcome = await journaledEffect({
          type: 'append',
          ocId,
          dshId,
          effect: async () => {
            const outcome = await append(ctx, dshId, result.messages, { provider: 'acp-opencode', report: true })
            if (reportedWrote(outcome) !== false) {
              mapping.lastMirroredMessageId = result.cursor
              if (result.lastMirroredAt) mapping.lastMirroredAt = result.lastMirroredAt
            }
            return outcome
          },
          wrote: (outcome) => {
            const explicit = reportedWrote(outcome)
            if (explicit !== undefined) return explicit
            return !(outcome === 0 || outcome === false || outcome === null)
          },
          snapshots: () => [{ ocId, draft: mapping }],
          map,
        })
        if (reportedWrote(appendOutcome) === false) {
          // Pure metadata batch during a full resync: no receipt was created,
          // so consume the boundary here as well. Same safety argument as the
          // incremental append path: a failed save only repeats a no-op.
          mapping.lastMirroredMessageId = result.cursor
          if (result.lastMirroredAt) mapping.lastMirroredAt = result.lastMirroredAt
        }
        return true
      }
    }
    const starter = Array.isArray(fresh) ? fresh.find((message) => message && (message.type === 'user' || (message.type === 'synthetic' && backgroundCompletionHint(message)))) : null
    if (starter) {
      const syntheticWake = starter.type === 'synthetic'
      let turn = null
      await journaledEffect({
        type: 'open-turn',
        ocId,
        dshId,
        effect: async () => {
          const outcome = await openTurn(ctx, dshId, starter, { provider: 'acp-opencode', liveSessions, report: true })
          const value = outcome && typeof outcome === 'object' && 'value' in outcome ? outcome.value : outcome
          if (Number.isInteger(value)) {
            turn = value
            mapping.mirrorOpenTurn = value
            mapping.mirrorOpenStep = 1
            mapping.mirrorStepOpen = !syntheticWake
            mapping.mirrorOpenSeen = []
          }
          return outcome
        },
        wrote: (outcome) => {
          const explicit = reportedWrote(outcome)
          if (explicit !== undefined) return explicit
          const value = outcome && typeof outcome === 'object' && 'value' in outcome ? outcome.value : outcome
          return Number.isInteger(value)
        },
        snapshots: () => [{ ocId, draft: mapping }],
        map,
      })
      if (Number.isInteger(turn)) {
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

  /**
   * Per-session mirror sync, extracted verbatim from the tick map loop.
   * Shared by the reconcile tick and the event-driven immediate sync; both
   * call it under withSessionMapLock. `state` carries the tick-local { map,
   * dirty }; every other dependency closes over createMirrorWorker scope.
   * Returns 'stop' when disposed mid-work so the caller breaks its loop.
   */
  async function syncSession(ocId, mapping, state, fromEvent = false) {
    const map = state.map
    if (disposed) return 'stop'
    if (!mapping || mapping.status !== 'active' || mapping.mirrorHidden) return
    // Subagent poll gating is a reconcile-tick load-shedding measure. Event-driven
    // sync is already targeted (the subagent emitted the event), so it bypasses it.
    if (!fromEvent && mapping.kind === 'subagent' && pollRound % Math.max(1, childPollEveryTicks) !== 0) {
      const parent = map.get(mapping.parentOpenCodeSessionId)
      const runningBackground = Array.isArray(parent?.mirrorBackgroundJobs) && parent.mirrorBackgroundJobs.includes(ocId)
      if (!runningBackground) return
    }
    traceImport(env, 'mirror.mapping.enter', { ocId, dshId: mapping.dshSessionId, status: mapping.status, mirrorHidden: Boolean(mapping.mirrorHidden), mirrorOpenTurn: mapping.mirrorOpenTurn ?? null, skipDsh: skipDshTurn.has(mapping.dshSessionId) })
    const liveAtEntry = Boolean(ctx?.sessions?.get?.(mapping.dshSessionId))
    if (Number.isInteger(mapping.mirrorOpenTurn) && !liveAtEntry) {
      // Opening a cold Session through sessionData.open(mode:'write') persists a
      // synthetic interrupted-closer for an existing open turn, so never stream
      // into a cold open mirror turn. But a turn whose OpenCode side already
      // settled at idle is stale, not in flight: reconcile it cold-safe (idempotent
      // close + drop the marker) instead of waiting forever for DSH to attach.
      if (!(await reconcileColdStaleOpenTurn(ocId, mapping, state))) {
        traceImport(env, 'mirror.open-turn.wait-live', { ocId, dshId: mapping.dshSessionId, mirrorOpenTurn: mapping.mirrorOpenTurn })
        return
      }
    }
    if (await recoverStaleOpenTurn(mapping)) {
      state.dirty = true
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
          state.dirty = true
        }
        skipDshTurn.delete(dshId)
        return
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
      if (!mirrorAllowed()) return
      traceImport(env, 'mirror.openturn.enter', { ocId, dshId, mirrorOpenTurn: mapping.mirrorOpenTurn, nativeOpen: nativeSessionHasOpenTurn(dshId), agentPhase: dshAgent?.phase?.kind, activeAcp: acpActive.has(dshId), dshLive: Boolean(ctx?.sessions?.get?.(dshId)) })
      const recent = await client.getRecentMessages(ocId, { limit: 200 })
      if (disposed) return 'stop'
      // The fetch above is an await point. Re-check immediately before any
      // write: a phone/desktop message may have started a DSH Agent turn
      // while the HTTP request was in flight. Writing then would collide
      // on the same native turn number.
      if (!mirrorAllowed()) return
      if (!Number.isInteger(mapping.mirrorOpenTurn) && (dshAgent === null || dshAgent?.phase?.kind === 'idle')) {
        const adopted = await adoptOpenExternalTurn(mapping, dshId, recent)
        traceImport(env, 'mirror.adopt-attempt', { ocId, dshId, adopted })
        if (adopted) state.dirty = true
      }
      if (Number.isInteger(mapping.mirrorOpenTurn)) {
        const fresh = newMessagesAfterCursor(recent, mapping.lastMirroredMessageId)
        if (fresh === null) {
          traceImport(env, 'mirror.openturn.cursor-null', { ocId, dshId, cursor: mapping.lastMirroredMessageId, mirrorOpenTurn: mapping.mirrorOpenTurn })
            traceImport(env, 'mirror.cursor-out-of-window', { ocId, dshId, cursor: mapping.lastMirroredMessageId })
            await journaledEffect({
              type: 'close-turn',
              ocId,
              dshId,
              effect: async () => {
                const outcome = await closeOpenTurn(ctx, dshId, { turn: mapping.mirrorOpenTurn, step: mapping.mirrorOpenStep, stepOpen: mapping.mirrorStepOpen === true, liveSessions, report: true })
                if (reportedWrote(outcome) !== false) {
                  delete mapping.mirrorOpenTurn
                  delete mapping.mirrorOpenStep
                  delete mapping.mirrorStepOpen
                  delete mapping.mirrorOpenSeen
                }
                return outcome
              },
              wrote: (outcome) => {
                const explicit = reportedWrote(outcome)
                return explicit === undefined ? true : explicit
              },
              snapshots: () => [{ ocId, draft: mapping }],
              map,
            })
          if (releaseLiveSession(dshId, liveSessions)) await republishNativeRow(ctx, dshId, logger)
          state.dirty = true
          if (await mirrorFullRange(mapping, dshId, ocId, liveSessions, map)) state.dirty = true
          return
        }
        // Backstop for a missed session.model.selected event: the in-flight
        // batch can carry a model-switched record or a settled assistant reply
        // whose model differs from the projection; converge (a no-op when the
        // two sides already agree).
        const inFlightModel = latestOpenCodeModelFromMessages(fresh)
        if (inFlightModel) await syncModelProjection(ocId, mapping, state, inFlightModel, 'messages')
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
            state.dirty = true
            let isFinal = false
            let turnClosed = false
            await journaledEffect({
              type: 'append-step',
              ocId,
              dshId,
              effect: async () => {
                const outcome = await appendStep(ctx, dshId, message, { turn: mapping.mirrorOpenTurn, step: openStep, stepOpen, provider: 'acp-opencode', liveSessions, pendingBackgroundIds: [...backgroundJobs], report: true })
                const value = outcome && typeof outcome === 'object' && 'value' in outcome ? outcome.value : outcome
                isFinal = Boolean(value)
                turnClosed = Boolean(outcome && typeof outcome === 'object' && outcome.turnClosed === true)
                if (turnClosed) return outcome
                seen.add(message.id)
                mapping.mirrorOpenSeen = [...seen]
                if (isFinal) {
                  mapping.lastMirroredMessageId = message.id
                  mapping.lastMirroredAt = message.time && Number.isFinite(message.time.created) ? message.time.created : Date.now()
                  delete mapping.mirrorOpenTurn
                  delete mapping.mirrorOpenStep
                  delete mapping.mirrorStepOpen
                  delete mapping.mirrorOpenSeen
                } else {
                  openStep += 1
                  stepOpen = false
                  mapping.mirrorOpenStep = openStep
                  mapping.mirrorStepOpen = false
                }
                return outcome
              },
              wrote: (outcome) => {
                const explicit = reportedWrote(outcome)
                return explicit === undefined ? true : explicit
              },
              snapshots: () => [{ ocId, draft: mapping }],
              map,
            })
            state.dirty = true
            if (turnClosed) {
              // The native turn was closed (interrupted) while this step was in
              // flight; appendStep no-oped to keep the stored log valid. Drop
              // the stale open-turn marker so the next sync mirrors any settled
              // messages through the completed-turn batch path instead of
              // streaming into a closed turn forever.
              const closedTurn = mapping.mirrorOpenTurn
              delete mapping.mirrorOpenTurn
              delete mapping.mirrorOpenStep
              delete mapping.mirrorStepOpen
              delete mapping.mirrorOpenSeen
              traceImport(env, 'mirror.openturn.closed-race', { ocId, dshId, turn: Number.isInteger(closedTurn) ? closedTurn : null })
              logger.info?.(`[opencode-native] native turn ${closedTurn} closed mid-stream for ${ocId}; dropped stale open-turn marker`)
              break
            }
            if (isFinal) {
              logger.info?.(`[opencode-native] final mirrored step ${mapping.mirrorOpenStep ?? openStep} closed turn ${ocId} -> ${dshId}`)
              if (releaseLiveSession(dshId, liveSessions)) await republishNativeRow(ctx, dshId, logger)
              break
            }
            logger.info?.(`[opencode-native] live mirrored tool step -> turn ${mapping.mirrorOpenTurn} step ${openStep - 1} ${ocId} -> ${dshId}`)
          } else if (message.type === 'idle') {
            await journaledEffect({
              type: 'close-turn',
              ocId,
              dshId,
              effect: async () => {
                const outcome = await closeOpenTurn(ctx, dshId, { turn: mapping.mirrorOpenTurn, step: openStep, stepOpen, liveSessions, pendingBackgroundIds: [...backgroundJobs], report: true })
                if (reportedWrote(outcome) !== false) {
                  mapping.lastMirroredMessageId = message.id
                  mapping.lastMirroredAt = message.time && Number.isFinite(message.time.created) ? message.time.created : Date.now()
                  delete mapping.mirrorOpenTurn
                  delete mapping.mirrorOpenStep
                  delete mapping.mirrorStepOpen
                  delete mapping.mirrorOpenSeen
                }
                return outcome
              },
              wrote: (outcome) => {
                const explicit = reportedWrote(outcome)
                return explicit === undefined ? true : explicit
              },
              snapshots: () => [{ ocId, draft: mapping }],
              map,
            })
            if (releaseLiveSession(dshId, liveSessions)) await republishNativeRow(ctx, dshId, logger)
            state.dirty = true
            logger.info?.(`[opencode-native] idle closed live mirrored turn ${ocId} -> ${dshId}`)
            break
          }
        }
        return
      }
      // A DSH-originated turn (user input on desktop/mobile) or a live
      // history import may already have opened its native turn before
      // acpActive/agentPhase reflects it. Never append a second turn or
      // turn/start under an open native turn — both the completed-message
      // append path and the streaming openTurn path must yield; later ticks
      // retry after the native turn closes.
      if (nativeSessionHasOpenTurn(dshId)) {
        traceImport(env, 'mirror.yield-open-turn', { ocId, dshId })
        return
      }
      let result = advanceCursor(recent, mapping.lastMirroredMessageId)
      if (result.messages === null) {
        // Cursor fell out of the recent window. Never jump to the newest
        // message; use the full history to mirror everything after the old
        // cursor (including assistant replies that are already settled).
        if (await mirrorFullRange(mapping, dshId, ocId, liveSessions, map)) state.dirty = true
        return
      }
      if (result.messages.length > 0) {
        for (const message of result.messages) {
          for (const job of runningBackgroundJobsFromMessage(message)) queueBackgroundChild(job, ocId)
        }
        const appendOutcome = await journaledEffect({
          type: 'append',
          ocId,
          dshId,
          effect: async () => {
            const outcome = await append(ctx, dshId, result.messages, { provider: 'acp-opencode', report: true })
            if (reportedWrote(outcome) !== false) {
              mapping.lastMirroredMessageId = result.cursor
              if (result.lastMirroredAt) mapping.lastMirroredAt = result.lastMirroredAt
            }
            return outcome
          },
          wrote: (outcome) => {
            const explicit = reportedWrote(outcome)
            if (explicit !== undefined) return explicit
            return !(outcome === 0 || outcome === false || outcome === null)
          },
          snapshots: () => [{ ocId, draft: mapping }],
          map,
        })
        if (reportedWrote(appendOutcome) === false) {
          // A pure metadata batch (e.g. a lone `idle`) translates to zero
          // native events: the journaled effect reports wrote:false and no
          // receipt is created, so the in-effect cursor update above never
          // runs. Consume the metadata boundary here so the cursor does not
          // stall re-processing the same batch forever. This advance is safe
          // even if persistence fails: the next round repeats a harmless
          // no-op, never a duplicated native write.
          mapping.lastMirroredMessageId = result.cursor
          if (result.lastMirroredAt) mapping.lastMirroredAt = result.lastMirroredAt
        }
        state.dirty = true
        logger.info?.(`[opencode-native] mirrored ${result.messages.length} external messages ${ocId} -> ${dshId}`)
        // Backstop for a missed session.model.selected event: the settled batch
        // carries the authoritative OpenCode model; converge the projection
        // (a no-op when the two sides already agree). Runs before the release
        // so a warmed live handle is still available for the append.
        const settledModel = latestOpenCodeModelFromMessages(result.messages)
        if (settledModel) await syncModelProjection(ocId, mapping, state, settledModel, 'messages')
        // The turn reached a settled boundary and is mirrored as a completed
        // turn, so a warmed live handle is no longer needed for streaming.
        // Release it: otherwise a Session warmed for a turn whose open-turn was
        // deferred (e.g. journal busy during a rebuild) would stay live in the
        // store forever once the turn settled through this completed-turn path.
        // appendExternalMessages has already flushed, so detach loses nothing.
        if (releaseLiveSession(dshId, liveSessions)) await republishNativeRow(ctx, dshId, logger)
      } else {
        const fresh = newMessagesAfterCursor(recent, mapping.lastMirroredMessageId)
        const starter = Array.isArray(fresh)
          ? fresh.find((message) => message && (message.type === 'user' || (message.type === 'synthetic' && backgroundCompletionHint(message))))
          : null
        // This branch only runs while advanceCursor has no settled boundary
        // (an external turn is still in flight). Open the live native turn
        // now with the user message; settled assistant steps are backfilled
        // into that single open turn via appendStep on following ticks, so
        // the turn streams in real time instead of batching at idle. Even a
        // turn whose first assistant settled before this tick saw it is
        // replayed as steps inside the open turn — never duplicated, never
        // split into extra completed rows.
        // A cold Session opened with mode:'write' auto-closes any existing open
        // turn as interrupted, so streaming an open native turn requires the
        // Session to be live. Warm a cold Session carrying an in-flight turn
        // into the live store; if warming fails, fall back to writing the turn
        // once as a completed turn after OpenCode reaches a settled boundary.
        let liveForOpenTurn = Boolean(ctx?.sessions?.get?.(dshId))
        if (starter && !liveForOpenTurn) {
          liveForOpenTurn = await warmLiveSessionForMirror(ctx, dshId, liveSessions, logger, warmSettleMs)
          if (liveForOpenTurn) traceImport(env, 'mirror.cold.warmed', { ocId, dshId })
        }
        if (starter && liveForOpenTurn) {
          const syntheticWake = starter.type === 'synthetic'
          if (syntheticWake) {
            const completedId = backgroundJobIdOf(starter)
            if (completedId && Array.isArray(mapping.mirrorBackgroundJobs)) {
              const remaining = mapping.mirrorBackgroundJobs.filter((id) => id !== completedId)
              if (remaining.length > 0) mapping.mirrorBackgroundJobs = remaining
              else delete mapping.mirrorBackgroundJobs
            }
          }
          let turn = null
          await journaledEffect({
            type: 'open-turn',
            ocId,
            dshId,
            effect: async () => {
              const outcome = await openTurn(ctx, dshId, starter, { provider: 'acp-opencode', liveSessions, report: true })
              const value = outcome && typeof outcome === 'object' && 'value' in outcome ? outcome.value : outcome
              if (Number.isInteger(value)) {
                turn = value
                mapping.mirrorOpenTurn = value
                mapping.mirrorOpenStep = 1
                mapping.mirrorStepOpen = !syntheticWake
                mapping.mirrorOpenSeen = []
              }
              return outcome
            },
            wrote: (outcome) => {
              const explicit = reportedWrote(outcome)
              if (explicit !== undefined) return explicit
              const value = outcome && typeof outcome === 'object' && 'value' in outcome ? outcome.value : outcome
              return Number.isInteger(value)
            },
            snapshots: () => [{ ocId, draft: mapping }],
            map,
          })
          if (Number.isInteger(turn)) {
            state.dirty = true
            logger.info?.(`[opencode-native] opened live mirrored ${syntheticWake ? 'background continuation' : 'turn'} ${turn} ${ocId} -> ${dshId}`)
          }
        } else if (starter) {
          traceImport(env, 'mirror.cold.wait-turn-complete', { ocId, dshId })
        } else if (liveForOpenTurn && releaseLiveSession(dshId, liveSessions)) {
          // No in-flight turn to open and no open turn to stream, but a warmed
          // handle is parked: return the Session to cold instead of leaking it
          // live in the store (which would keep the controller occupied).
          await republishNativeRow(ctx, dshId, logger)
        }
      }
    } catch (error) {
      if (disposed) return 'stop'
      if (isJournalBlocking(error) || isAtomicWriteError(error)) throw error
      const detail = error instanceof Error ? `${error.message}\n${error.stack || ''}` : String(error)
      logger.warn?.(`[opencode-native] mirror ${ocId} failed: ${error instanceof Error ? error.message : String(error)}`)
      try {
        const dir = dataDir(env)
        mkdirSync(dir, { recursive: true })
        appendFileSync(join(dir, 'mirror-errors.log'), `[${new Date().toISOString()}] ${ocId} ${dshId}\n${detail}\n\n`)
      } catch { /* diagnostics must not break the loop */ }
    }
  }

  async function tick() {
    if (running || disposed) return
    running = true
    traceImport(env, 'mirror.tick.begin', {})
    try {
      await withSessionMapLock(async () => {
      let map = await loadSessionMap(mapFile, env)
      const journalState = await loadJournal()
      // A direct root import is currently executing under this same shared
      // journal. Its intent is in flight, not unresolved; skip this tick and
      // let the importer finish before attempting recovery again.
      if (journalState?.busy()) {
        traceImport(env, 'mirror.tick.defer-busy-journal', {})
        return
      }
      await recoverJournal(map)
      journalBlocked = false
      journalBlockedReason = null
      lastPersistenceError = null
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
        const modelBackfillState = { map, dirty: false }
        for (const [ocId, mapping] of [...map]) {
          if (!mapping || mapping.mirrorHidden || (mapping.status !== 'active' && mapping.status !== 'pending')) continue
          try {
            const check = await confirmOpenCodeDeleted(client, ocId)
            if (check.confirmed) { await removeMirroredSession(map, ocId, mapping); dirty = true }
            else if (check.error) logger.warn?.(`[opencode-native] deletion reconciliation deferred for ${ocId}: ${check.error instanceof Error ? check.error.message : String(check.error)}`)
            else if (mapping.status === 'active' && check.session && typeof check.session.model === 'object' && check.session.model !== null) {
              // Backfill: sessions that existed before their last model event
              // (or before the effort feature) never saw a model/selection for
              // their current variant. The deletion probe already holds the
              // session object; converge the projection at zero extra HTTP
              // cost. syncModelProjection no-ops while model AND effort agree.
              await syncModelProjection(ocId, mapping, modelBackfillState, check.session.model, 'reconcile')
            }
          } catch (error) {
            if (isJournalBlocking(error) || isAtomicWriteError(error)) throw error
            logger.warn?.(`[opencode-native] deletion cleanup ${ocId} failed: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
        if (modelBackfillState.dirty) dirty = true
      }
      for (const ocId of [...pendingDeletions]) {
        const mapping = map.get(ocId)
        pendingDeletions.delete(ocId)
        if (!mapping || mapping.mirrorHidden || (mapping.status !== 'active' && mapping.status !== 'pending')) continue
        try {
          const check = await confirmOpenCodeDeleted(client, ocId)
          if (check.confirmed) { await removeMirroredSession(map, ocId, mapping); dirty = true }
          else if (check.error) { reconcileRequested = true; logger.warn?.(`[opencode-native] deletion event for ${ocId} not confirmed yet: ${check.error instanceof Error ? check.error.message : String(check.error)}`) }
        } catch (error) {
          if (isJournalBlocking(error) || isAtomicWriteError(error)) throw error
          logger.warn?.(`[opencode-native] deletion cleanup ${ocId} failed: ${error instanceof Error ? error.message : String(error)}`)
        }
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
            if (dirty) { await saveSessionMap(map, mapFile, env, mapOptions); dirty = false }
            await journaledEffect({
              type: 'import-root',
              ocId,
              dshId: map.get(ocId)?.dshSessionId || dshSessionIdFor(ocId),
              effect: async () => {
                const outcome = await importSession(ctx, ocId, { client, env, logger })
                const latest = await loadSessionMap(mapFile, env)
                map.clear()
                for (const [id, value] of latest) map.set(id, value)
                return outcome
              },
              unknown: (outcome) => Boolean(outcome && outcome.results && outcome.results.failed > 0),
              wrote: (outcome) => outcome !== null && outcome !== false,
              snapshots: () => [{ ocId, draft: map.get(ocId) }],
              map,
            })
            if (disposed) break
            const state = map.get(ocId)
            if (state && state.status === 'active') {
              pendingImports.delete(ocId)
              logger.info?.(`[opencode-native] imported new OpenCode session ${ocId} -> ${state.dshSessionId}`)
            } else pendingImports.set(ocId, Date.now() + pendingImportRetryMs)
          } catch (error) {
            if (isJournalBlocking(error) || isAtomicWriteError(error)) throw error
            if (error && error.status === 404) { pendingImports.delete(ocId); pendingDeletions.add(ocId) }
            else {
              pendingImports.set(ocId, Date.now() + pendingImportRetryMs)
              logger.warn?.(`[opencode-native] new-session import ${ocId} deferred: ${error instanceof Error ? error.message : String(error)}`)
            }
          }
        }
      }
      const syncState = { map, dirty: false }
      for (const [ocId, mapping] of map) {
        if (disposed) break
        if (await syncSession(ocId, mapping, syncState) === 'stop') break
      }
      if (syncState.dirty) dirty = true
      if (!disposed) {
        const catalogued = await flushPendingSubagentCatalogs(map)
        if (catalogued > 0) dirty = true
      }
      if (dirty && !disposed) {
        await saveSessionMap(map, mapFile, env, mapOptions)
        traceImport(env, 'mirror.saved', { size: map.size })
        dirty = false
      }
      kickChildImports(map)
      })
      // Retry queue items that landed while a cleanup pass was in flight
      // (cold parents only; live parents wait for the cleanup timer).
      if (catalogCleanup && !disposed) {
        void catalogCleanup.processDeferred({ allowLive: false }).catch(() => { /* contained per item */ })
      }
    } catch (error) {
      if (error instanceof MirrorJournalBusyError) {
        traceImport(env, 'mirror.tick.defer-busy-journal', {})
        return
      }
      if (!isJournalBlocking(error) && !isAtomicWriteError(error)) throw error
      lastPersistenceError = error
      if (error instanceof MirrorJournalUnresolvedError || error instanceof MirrorJournalReadError) {
        journalBlocked = true
        journalBlockedReason = error instanceof Error ? error.message : String(error)
      }
      try {
        const message = error instanceof Error ? error.message : String(error)
        logger.error?.(`[opencode-native] mirror persistence suspended: ${message}`)
        logger.warn?.(`[opencode-native] mirror persistence suspended: ${message}`)
      } catch { /* diagnostics must not mask the recovery state */ }
    } finally {
      running = false
      traceImport(env, 'mirror.tick.end', {})
      for (const resolve of idleWaiters.splice(0)) resolve()
    }
  }

  return {
    tick,
    journalStatus() {
      return {
        enabled: journalEnabled,
        blocked: journalBlocked,
        reason: journalBlockedReason,
        lastPersistenceError: lastPersistenceError instanceof Error ? lastPersistenceError.message : lastPersistenceError,
        lastPersistenceCode: lastPersistenceError && typeof lastPersistenceError === 'object' ? lastPersistenceError.code ?? null : null,
      }
    },
    async runRootImport(openCodeSessionId, effect) {
      if (!journalEnabled) return effect()
      try {
        const map = await loadSessionMap(mapFile, env)
        const outcome = await journaledEffect({
          type: 'import-root',
          ocId: openCodeSessionId,
          dshId: map.get(openCodeSessionId)?.dshSessionId || dshSessionIdFor(openCodeSessionId),
          effect: async () => {
            const effectOutcome = await effect()
            const latest = await loadSessionMap(mapFile, env)
            map.clear()
            for (const [id, value] of latest) map.set(id, value)
            return effectOutcome
          },
          unknown: (outcome) => Boolean(outcome && outcome.results && outcome.results.failed > 0),
          wrote: (outcome) => outcome !== null && outcome !== false,
          snapshots: () => [{ ocId: openCodeSessionId, draft: map.get(openCodeSessionId) }],
          map,
        })
        journalBlocked = false
        journalBlockedReason = null
        return outcome
      } catch (error) {
        lastPersistenceError = error
        if (isJournalBlocking(error) || isAtomicWriteError(error)) {
          journalBlocked = true
          journalBlockedReason = error instanceof Error ? error.message : String(error)
          logger.error?.(`[opencode-native] root import ${openCodeSessionId} persistence suspended: ${journalBlockedReason}`)
        }
        throw error
      }
    },
    async runCleanupEffect(effect) {
      if (!journalEnabled) return effect()
      try {
        const before = await loadSessionMap(mapFile, env)
        const entries = [...before.values()]
        if (entries.length === 0) return effect()
        return await journaledEffect({
          type: 'cleanup',
          ocId: entries[0].openCodeSessionId,
          dshId: entries[0].dshSessionId,
          effect: async () => effect(),
          unknown: (outcome) => Boolean(outcome && Array.isArray(outcome.results) && outcome.results.some((result) => result && (result.deleted === false || (Array.isArray(result.warnings) && result.warnings.length > 0)))),
          wrote: (outcome) => !(outcome && outcome.skipped === true),
          snapshots: () => entries.map((mapping) => ({ ocId: mapping.openCodeSessionId, draft: null })),
          map: new Map(),
        })
      } catch (error) {
        lastPersistenceError = error
        if (isJournalBlocking(error) || isAtomicWriteError(error)) {
          journalBlocked = true
          journalBlockedReason = error instanceof Error ? error.message : String(error)
          logger.error?.(`[opencode-native] uninstall cleanup persistence suspended: ${journalBlockedReason}`)
        }
        throw error
      }
    },
    async releaseNativeSession(dshSessionId) {
      if (!releaseLiveSession(dshSessionId, liveSessions)) return false
      await republishNativeRow(ctx, dshSessionId, logger)
      return true
    },
    async drain() {
      while (activeChildImports.size > 0) {
        const tasks = [...activeChildImports.values()].map((entry) => entry.task)
        await Promise.allSettled(tasks)
      }
    },
    start() {
      if (timer !== null || disposed) return
      // While the worker runs, catalog cleanup must never rewrite a Session
      // this worker actively mirrors (warm handle or in-flight ACP turn).
      if (catalogCleanup) catalogCleanup.setWorker(true, (id) => liveSessions.has(id) || acpActive.has(id))
      timer = setInterval(() => { void requestTick() }, intervalMs)
      timer.unref?.()
      startCatalogWatch()
      if (nativeSessionOff === null && typeof ctx?.on === 'function') {
        try {
          nativeSessionOff = ctx.on('session/event', (session, event) => {
            try { onNativeSessionEvent(session, event) } catch { /* observer cannot break the session append path */ }
          })
        } catch { /* event registry unavailable */ }
      }
      const loop = runEventLoop()
      eventLoopPromise = loop
      void loop.catch((error) => {
        lastPersistenceError = error
        logger.warn?.(`[opencode-native] event loop stopped: ${error instanceof Error ? error.message : String(error)}`)
      }).finally(() => {
        if (eventLoopPromise === loop) eventLoopPromise = null
      })
      void requestTick()
    },
    stop() {
      disposed = true
      if (catalogCleanup) catalogCleanup.setWorker(false)
      if (timer !== null) clearInterval(timer)
      timer = null
      if (eventSyncTimer !== null) { clearTimeout(eventSyncTimer); eventSyncTimer = null }
      if (modelSyncTimer !== null) { clearTimeout(modelSyncTimer); modelSyncTimer = null }
      stopCatalogWatch()
      if (nativeSessionOff !== null) {
        try { nativeSessionOff() } catch { /* already removed */ }
        nativeSessionOff = null
      }
      unsubscribe()
      try { eventAbort?.abort() } catch { /* ignore */ }
      try { eventWake?.() } catch { /* ignore */ }
      for (const id of [...liveSessions.keys()]) releaseLiveSession(id, liveSessions)
      for (const entry of activeChildImports.values()) {
        try { entry.controller.abort() } catch { /* ignore */ }
      }
    },
    async stopAndWait() {
      this.stop()
      if (tickPromise) await tickPromise.catch(() => {})
      if (eventLoopPromise) await eventLoopPromise.catch(() => {})
      await this.drain()
    },
  }
}
