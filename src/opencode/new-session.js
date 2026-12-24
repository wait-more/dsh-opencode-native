/* DSH-originated new OpenCode sessions.
 *
 * The New Session row option only stores an intent (and switches the DSH model route).
 * The first actual prompt lazily creates one root session in the original
 * OpenCode service. OpenCode generates the session id: custom client ids are
 * accepted by POST /api/session but break its provider/free-limit runtime.
 * Retry idempotency uses a durable creation id in OpenCode session metadata.
 */

import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { dataDir, loadSessionMap, saveSessionMap, normalizeMapping, acpRecordFor } from './session-map.js'
import { withSessionMapLock } from './map-lock.js'
import { isAtomicWriteError, writeTextAtomic } from '../util/atomic-json.js'
import { readOpenCodeService, createOpenCodeClient } from './source.js'
import { OPEN_CODE_PROVIDER } from './bootstrap.js'

const STATE_VERSION = 1
const CONVERSATION_EVENTS = new Set(['user/message', 'assistant/message', 'turn/start', 'turn/end', 'tool/call', 'tool/result'])
let writeChain = Promise.resolve()
const inFlight = new Map()

function text(value) { return typeof value === 'string' ? value.trim() : '' }

/** DSH itself names ordinary sessions `session-<uuid>`; imported mirrors use a bare UUID. */
export function isDshSessionId(value) {
  return typeof value === 'string' && /^(?:session-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
}

export function newSessionStatePath(env = process.env) {
  return join(dataDir(env), 'new-sessions.json')
}

const CREATION_MARKER = 'dshOpencodeNative'

/** Earlier builds supplied ses_dsh<24 hex> ids; OpenCode runtime rejects them at model call time. */
export function isLegacyCustomSessionId(value) {
  return typeof value === 'string' && /^ses_dsh[0-9a-f]{24}$/.test(value)
}

function creationMarker(dshSessionId, creationId) {
  return { [CREATION_MARKER]: { dshSessionId, creationId } }
}

function markedCreationId(session) {
  const marker = session && session.metadata && typeof session.metadata === 'object' ? session.metadata[CREATION_MARKER] : null
  return marker && typeof marker === 'object' ? { dshSessionId: text(marker.dshSessionId), creationId: text(marker.creationId) } : null
}

function normalizeState(raw) {
  const sessions = raw && typeof raw === 'object' && raw.sessions && typeof raw.sessions === 'object' && !Array.isArray(raw.sessions)
    ? raw.sessions : {}
  return { version: STATE_VERSION, sessions: { ...sessions } }
}

export async function readNewSessionState(env = process.env) {
  const file = newSessionStatePath(env)
  try {
    return normalizeState(JSON.parse(await readFile(newSessionStatePath(env), 'utf8')))
  } catch (error) {
    if (error && error.code === 'ENOENT') return normalizeState(null)
    if (error instanceof SyntaxError) {
      throw Object.assign(new Error(`new-session state ${file} is unreadable; original bytes left untouched: ${error.message}`, { cause: error }), { code: 'ERR_OPENCODE_NATIVE_NEW_SESSION_READ', path: file })
    }
    throw error
  }
}

async function writeState(state, env, options) {
  const file = newSessionStatePath(env)
  await writeTextAtomic(file, JSON.stringify({ version: STATE_VERSION, sessions: state.sessions }, null, 2) + '\n', options)
}

function mutateNewSessionState(env, mutate, options) {
  const operation = writeChain.then(async () => {
    const state = await readNewSessionState(env)
    await mutate(state.sessions)
    await writeState(state, env, options)
    return state
  })
  writeChain = operation.catch(() => {})
  return operation
}

export function stripModelSelection(selection) {
  if (!selection || typeof selection !== 'object') return null
  const provider = text(selection.provider)
  const model = text(selection.model)
  if (!provider || !model) return null
  return {
    provider,
    model,
    ...(typeof selection.reasoningEffort === 'string' && selection.reasoningEffort.length > 0 ? { reasoningEffort: selection.reasoningEffort } : {}),
  }
}

export function isBlankDshSession(ctx, sessionId, explicitSession = null) {
  let session = explicitSession
  if (!session) {
    try { session = ctx?.sessions?.get?.(sessionId) ?? null } catch { session = null }
  }
  if (!session) return false
  let events
  try { events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : (Array.isArray(session.events) ? session.events : []) } catch { return false }
  return !events.some((event) => event && CONVERSATION_EVENTS.has(event.type))
}

/** At the first model call DSH has already logged the user message; no assistant turn exists yet. */
function isFirstDshTurn(ctx, sessionId, explicitSession = null) {
  let session = explicitSession
  if (!session) {
    try { session = ctx?.sessions?.get?.(sessionId) ?? null } catch { session = null }
  }
  if (!session) return false
  let events
  try { events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : (Array.isArray(session.events) ? session.events : []) } catch { return false }
  if (events.some((event) => event && ['assistant/message', 'tool/call', 'tool/result', 'turn/end'].includes(event.type))) return false
  // DSH appends runtime-context/PTC/skill/time reminders as role:"user"
  // messages too. Only source.kind === 'user' (or unsourced test messages)
  // represent the actual first prompt.
  const genuine = events.filter((event) => {
    if (!event || event.type !== 'user/message') return false
    const kind = event.data && event.data.source && event.data.source.kind
    return kind === undefined || kind === 'user'
  })
  return genuine.length === 1
}

async function resolveAgent(ctx, sessionId) {
  let agent = null
  try { agent = ctx?.get?.('agents')?.get?.(sessionId) ?? null } catch { agent = null }
  if (agent) return agent
  const controller = ctx?.get?.('sessionController')
  if (controller && typeof controller.resolveAgent === 'function') {
    const result = await controller.resolveAgent(sessionId)
    agent = result && typeof result === 'object' && result.agent && typeof result.agent === 'object' ? result.agent : result
  }
  if (!agent || typeof agent !== 'object') throw new Error('DSH session is not active')
  return agent
}

/** Prefer the last discovered OpenCode model, then the first advertised one. */
export async function chooseOpenCodeDefaultModel(manager) {
  if (!manager || typeof manager.listModels !== 'function') throw new Error('OpenCode model catalog is unavailable')
  const selectableModels = async () => (await manager.listModels(OPEN_CODE_PROVIDER))
    .map((entry) => text(entry && (entry.id ?? entry.value)))
    .filter((id) => id.length > 0 && id !== 'default')
  let probeError = ''
  let probed = false
  if (typeof manager.refreshModels === 'function') {
    probed = true
    try {
      const refreshed = await manager.refreshModels(OPEN_CODE_PROVIDER)
      if (refreshed && refreshed.ok === false) probeError = text(refreshed.error) || 'OpenCode probe failed'
    } catch (error) {
      probeError = error instanceof Error ? error.message : String(error)
    }
  }
  let models = await selectableModels()
  if (models.length === 0 && !probed && typeof manager.testAgent === 'function') {
    // A fresh installation advertises only the synthetic "default" route
    // until ACP has been probed or opened once. The new-session toggle is the
    // first OpenCode interaction for many users, so discover lazily here
    // instead of dead-locking on an empty catalog.
    try {
      const result = await manager.testAgent('opencode')
      if (result && result.test && result.test.ok === false) probeError = text(result.test.error) || 'OpenCode probe failed'
    } catch (error) {
      probeError = error instanceof Error ? error.message : String(error)
    }
    models = await selectableModels()
  }
  if (models.length === 0) {
    throw new Error(probeError ? `OpenCode model discovery failed: ${probeError}` : 'OpenCode model catalog is empty')
  }
  let preferred = ''
  try {
    const listed = await manager.listAgents()
    const agent = (listed?.agents ?? []).find((entry) => entry && entry.id === 'opencode')
    const configOptions = Array.isArray(agent?.lastTest?.configOptions) ? agent.lastTest.configOptions : []
    const model = configOptions.find((entry) => entry && (entry.category === 'model' || entry.id === 'model'))
    preferred = text(agent?.model) || text(model?.currentValue)
    if (!models.includes(preferred)) {
      const discovered = (Array.isArray(agent?.lastTest?.models) ? agent.lastTest.models : []).map((entry) => text(entry && entry.value))
      preferred = discovered.find((id) => models.includes(id)) ?? ''
    }
  } catch { /* fall through to catalog order */ }
  return models.includes(preferred) ? preferred : models[0]
}

/** Persist/clear the per-draft intent selected above the DSH composer. */
export async function setNewSessionIntent({ ctx, manager, sessionId, enabled, env = process.env }) {
  const id = text(sessionId)
  if (!isDshSessionId(id)) throw new Error('invalid DSH session id')
  const agent = await resolveAgent(ctx, id)
  if (!isBlankDshSession(ctx, id, agent.session)) throw new Error('only a blank DSH session that has not sent a message can choose OpenCode')
  const current = stripModelSelection(agent.model?.current?.())
  if (enabled) {
    if (current?.provider === OPEN_CODE_PROVIDER) return { enabled: true, selection: current, changed: false }
    const model = await chooseOpenCodeDefaultModel(manager)
    const selection = { provider: OPEN_CODE_PROVIDER, model }
    const llm = ctx?.get?.('llm')
    if (llm && typeof llm.resolveCallConfig === 'function') await llm.resolveCallConfig(selection)
    if (typeof agent.model?.select !== 'function') throw new Error('DSH session model selection is unavailable')
    await Promise.resolve(agent.model.select(selection))
    await mutateNewSessionState(env, (sessions) => {
      const old = sessions[id] && typeof sessions[id] === 'object' ? sessions[id] : {}
      sessions[id] = { ...old, previous: current ?? old.previous ?? null, model, enabledAt: Date.now() }
    })
    return { enabled: true, selection, changed: true }
  }
  if (current?.provider !== OPEN_CODE_PROVIDER) return { enabled: false, selection: current, changed: false }
  const state = await readNewSessionState(env)
  const previous = stripModelSelection(state.sessions[id]?.previous)
  if (!previous) throw new Error('the previous DSH model selection is unavailable; choose a model in the model picker')
  if (typeof agent.model?.select !== 'function') throw new Error('DSH session model selection is unavailable')
  await Promise.resolve(agent.model.select(previous))
  await mutateNewSessionState(env, (sessions) => {
    const old = sessions[id]
    if (!old) return
    if (old.creating) { delete old.previous; delete old.model; delete old.enabledAt }
    else delete sessions[id]
    if (sessions[id] && Object.keys(old).length === 0) delete sessions[id]
  })
  return { enabled: false, selection: previous, changed: true }
}

export async function isClaimedNewSession(env, openCodeSessionId, client = null) {
  const state = await readNewSessionState(env)
  const pending = Object.values(state.sessions).filter((entry) => entry && entry.creating && entry.creating.creationId)
  if (pending.some((entry) => entry.creating.openCodeSessionId === openCodeSessionId)) return true
  if (pending.length === 0 || !client || typeof client.getSession !== 'function') return false
  try {
    const marker = markedCreationId(await client.getSession(openCodeSessionId))
    return Boolean(marker && pending.some((entry) => entry.creating.creationId === marker.creationId))
  } catch {
    return false
  }
}

async function clearNewSessionEntry(env, dshSessionId, options) {
  await mutateNewSessionState(env, (sessions) => { delete sessions[dshSessionId] }, options)
}

async function findClaimedOpenCodeSession(client, dshSessionId, creationId) {
  if (typeof client.listRootSessions !== 'function') return null
  const roots = await client.listRootSessions({ limit: 500 })
  return roots.find((session) => {
    const marker = markedCreationId(session)
    return marker && marker.dshSessionId === dshSessionId && marker.creationId === creationId
  }) ?? null
}

async function bindOnce({ ctx, agent, sessionId, cwd, snapshotKey, readSessionRecord, rememberSession, env, logger, client: suppliedClient }) {
  if (!isDshSessionId(sessionId)) return null
  let map = await loadSessionMap(undefined, env)
  const state = await readNewSessionState(env)
  let existing = [...map.values()].find((mapping) => mapping && mapping.dshSessionId === sessionId && mapping.openCodeSessionId)
  const legacyId = existing && isLegacyCustomSessionId(existing.openCodeSessionId) ? existing.openCodeSessionId : ''
  if (existing && !legacyId) {
    const currentRecord = typeof readSessionRecord === 'function' ? readSessionRecord(sessionId) : null
    if (existing.status === 'active' && currentRecord?.acpSessionId !== existing.openCodeSessionId && typeof rememberSession === 'function') {
      const record = acpRecordFor({ ...existing, cwd: existing.cwd || cwd }, { snapshotKey })
      if (record) await Promise.resolve(rememberSession(sessionId, record))
    }
    if (existing.status === 'active') {
      if (state.sessions[sessionId]) await clearNewSessionEntry(env, sessionId)
      return { openCodeSessionId: existing.openCodeSessionId, dshSessionId: sessionId, existing: true }
    }
  }
  const intent = state.sessions[sessionId]
  if (!legacyId) {
    if (!intent || (!intent.enabledAt && !intent.creating)) return null
    if (!isFirstDshTurn(ctx, sessionId, agent?.session)) return null
  }

  let claim = state.sessions[sessionId]?.creating
  let creationId = text(claim?.creationId)
  if (!creationId) {
    creationId = randomUUID()
    await mutateNewSessionState(env, (sessions) => {
      const old = sessions[sessionId] && typeof sessions[sessionId] === 'object' ? sessions[sessionId] : {}
      sessions[sessionId] = { ...old, creating: { creationId, startedAt: Date.now() } }
    })
    claim = { creationId, startedAt: Date.now() }
  }
  let client = suppliedClient
  if (!client) client = createOpenCodeClient(await readOpenCodeService({ env }))

  let openCodeSessionId = text(claim?.openCodeSessionId)
  let created = null
  if (openCodeSessionId) {
    try {
      created = await client.getSession(openCodeSessionId)
      if (!created) openCodeSessionId = ''
    } catch (error) {
      if (error && error.status === 404) openCodeSessionId = ''
      else throw error
    }
  }
  if (!created && typeof client.listRootSessions === 'function') {
    const recovered = await findClaimedOpenCodeSession(client, sessionId, creationId)
    if (recovered) {
      created = recovered
      openCodeSessionId = text(recovered.id)
    }
  }
  if (!created) {
    created = await client.createSession({
      metadata: creationMarker(sessionId, creationId),
      ...(cwd ? { location: { directory: cwd } } : {}),
    })
    openCodeSessionId = text(created?.id)
  }
  if (!openCodeSessionId) throw new Error('OpenCode created a session without an id')
  if (text(claim?.openCodeSessionId) !== openCodeSessionId) {
    await mutateNewSessionState(env, (sessions) => {
      const old = sessions[sessionId] && typeof sessions[sessionId] === 'object' ? sessions[sessionId] : {}
      sessions[sessionId] = { ...old, creating: { ...(old.creating ?? { creationId }), creationId, openCodeSessionId } }
    })
  }
  const now = Date.now()
  const mapping = normalizeMapping({
    openCodeSessionId,
    acpSessionId: openCodeSessionId,
    dshSessionId: sessionId,
    agentId: agent?.id || 'opencode',
    title: typeof created?.title === 'string' ? created.title : '',
    cwd: created?.location?.directory || cwd || '',
    createdAt: Number.isFinite(created?.time?.created) ? created.time.created : now,
    updatedAt: now,
    status: 'active',
  })
  // The claim above is durable, so a failed map commit is recoverable without
  // creating or materializing another OpenCode session. Only take the map lock
  // for the fresh read/merge/save; never wait on the new-session write chain
  // while holding it. Derived bookkeeping happens strictly after the commit.
  await withSessionMapLock(async () => {
    const fresh = await loadSessionMap(undefined, env)
    fresh.set(openCodeSessionId, mapping)
    if (legacyId && legacyId !== openCodeSessionId) fresh.delete(legacyId)
    await saveSessionMap(fresh, undefined, env)
  })
  if (typeof rememberSession === 'function') {
    const record = acpRecordFor(mapping, { snapshotKey })
    if (record) await Promise.resolve(rememberSession(sessionId, record))
  }
  await clearNewSessionEntry(env, sessionId)
  if (legacyId && legacyId !== openCodeSessionId) {
    try {
      await client.deleteSession(legacyId)
      logger?.info?.(`[opencode-native] retired invalid legacy OpenCode session ${legacyId}; rebound DSH ${sessionId} to ${openCodeSessionId}`)
    } catch (error) {
      logger?.warn?.(`[opencode-native] could not retire legacy OpenCode session ${legacyId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  logger?.info?.(`[opencode-native] created original OpenCode session ${openCodeSessionId} for DSH ${sessionId}`)
  return { openCodeSessionId, dshSessionId: sessionId, existing: false, ...(legacyId ? { repairedFrom: legacyId } : {}) }
}

/** Lazily bind one blank DSH session; concurrent first prompts share one claim. */
export function bindNewOpenCodeSession(options) {
  const { sessionId } = options
  const active = inFlight.get(sessionId)
  if (active) return active
  const operation = bindOnce(options).finally(() => {
    if (inFlight.get(sessionId) === operation) inFlight.delete(sessionId)
  })
  inFlight.set(sessionId, operation)
  return operation
}
