/* Startup takeover: discover existing OpenCode sessions, materialize one DSH
 * native Session per OpenCode root, then seed the ACP route's durable session
 * map so DSH messages resume the SAME `ses_*` session.
 */

import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { createOpenCodeClient, openCodeSessionSummary, readOpenCodeService } from './source.js'
import { mergeDiscovered, loadSessionMap, saveSessionMap, acpRecordFor } from './session-map.js'
import { openCodeDisplayTitle } from './label.js'
import { materializeNativeSession } from './native-materialize.js'
import { withSessionMapLock } from './map-lock.js'
import { traceImport } from './trace.js'
import { variantEffortForKey } from './model-variants.js'
import { loadConfig, saveConfig, normalizeAgent, loadSessionRecords, saveSessionRecords, writeJsonFile, configPath, sessionStorePath } from '../acp/store.js'

export const OPEN_CODE_AGENT_ID = 'opencode'
export const OPEN_CODE_PROVIDER = `acp-${OPEN_CODE_AGENT_ID}`

export function openCodeCommand(env = process.env) {
  const configured = typeof env.DSH_OPENCODE_COMMAND === 'string' ? env.DSH_OPENCODE_COMMAND.trim() : ''
  if (configured) return configured
  const exe = join(env.USERPROFILE || homedir(), '.opencode', 'bin', 'opencode.exe')
  return existsSync(exe) ? exe : 'opencode'
}

export function openCodeAgentRecord({ env = process.env, now = Date.now() } = {}) {
  return normalizeAgent({
    id: OPEN_CODE_AGENT_ID,
    name: 'OpenCode',
    command: openCodeCommand(env),
    args: ['acp'],
    enabled: true,
    permission: 'allow',
    source: 'manual',
  }, { taken: new Set(), now })
}

/** Mirror ACP chat-provider's agentSnapshotKey without importing browser code. */
export function acpSnapshotKey(agent) {
  return createSnapshotKey(JSON.stringify([agent.command, agent.args, agent.env, agent.permission, agent.model]))
}

import { createHash } from 'node:crypto'
function createSnapshotKey(value) {
  return createHash('sha256').update(value).digest('hex').slice(0, 16)
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Ensure an already materialized native session carries the OC marker in its
 * own DSH title event. OpenCode's original title remains untouched in
 * OpenCode and in the mapping; only the DSH presentation title is prefixed.
 */
async function ensureOpenCodeTitleMarker(ctx, mapping, summary, logger) {
  const titles = ctx?.sessionTitle
  if (!titles || typeof titles.rename !== 'function' || typeof titles.get !== 'function') return false
  const desired = openCodeDisplayTitle(mapping.title)
  let session = ctx.sessions.get(mapping.dshSessionId) || null
  let detach = null
  let opened = false
  if (!session) {
    const data = await ctx.sessionData.open(mapping.dshSessionId, { mode: 'write' })
    session = ctx.sessions.prepare(data, { mode: 'restore' })
    await data.flush()
    detach = ctx.sessions.enter(session)
    ctx.sessions.announce(session)
    await wait(250)
    opened = true
  }
  try {
    // A reasoningEffort on the selection is kept only when the model's variant
    // catalog positively declares it — an undeclared effort (e.g. the "max"
    // that earlier builds copied from OpenCode variants) would be rejected by
    // DSH's call validation, so it is stripped by appending a fresh selection
    // for the same route/model. Declared efforts now survive: the picker
    // advertises OpenCode variants as effort options.
    let latestSelection = null
    const snapshotEvents = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : []
    for (const event of snapshotEvents) if (event && event.type === 'model/selection') latestSelection = event.data
    const canonicalModel = summary?.model?.id
      ? `${summary.model.providerID || 'opencode'}/${summary.model.id}`
      : null
    if (latestSelection && canonicalModel) {
      const latestEffort = typeof latestSelection.reasoningEffort === 'string' && latestSelection.reasoningEffort.length > 0
        ? latestSelection.reasoningEffort
        : null
      const effortDeclared = latestEffort !== null && variantEffortForKey(canonicalModel, latestEffort) !== null
      const needsFix =
        latestSelection.provider !== OPEN_CODE_PROVIDER ||
        latestSelection.model !== canonicalModel ||
        (latestEffort !== null && !effortDeclared)
      if (needsFix) {
        session.append('model/selection', { provider: OPEN_CODE_PROVIDER, model: canonicalModel })
        await ctx.sessions.flush(session)
        logger.info?.(`[opencode-native] normalized DSH model selection for ${mapping.openCodeSessionId} to ${canonicalModel}${latestEffort !== null && !effortDeclared ? `; dropped undeclared effort ${latestEffort}` : ''}`)
      }
      // Record the agreement so the mirror's model sync starts from the
      // projection's current value instead of appending a redundant selection.
      mapping.mirrorModel = canonicalModel
      mapping.mirrorEffort = needsFix ? null : latestEffort
    }
    const snapshot = titles.get(session)
    const current = typeof snapshot === 'string' ? snapshot : (snapshot && typeof snapshot.title === 'string' ? snapshot.title : '')
    if (current === desired) return false
    titles.rename(session, desired)
    await ctx.sessions.flush(session)
    return true
  } catch (error) {
    logger.warn?.(`[opencode-native] title marker ${mapping.openCodeSessionId}: ${error instanceof Error ? error.message : String(error)}`)
    return false
  } finally {
    if (opened && detach) detach()
  }
}

function listedSummaryTitle(item) {
  const value = item?.projections?.values?.title
  return typeof value === 'string' ? value : ''
}

/**
 * Coalesce startup UI publications into throttled full-list reads. Polling the
 * whole Session list once per imported mapping made large libraries O(n²).
 */
function createStartupPublisher(ctx, { logger, env = process.env, isCancelled = () => false, minIntervalMs = 1500, pollMs = 200 } = {}) {
  const pending = new Map()
  let lastListAt = 0
  const controller = () => (ctx && typeof ctx.get === 'function' ? ctx.get('sessionController') : null)

  async function readList() {
    const sc = controller()
    if (!sc || typeof sc.list !== 'function') return null
    try {
      const listed = await sc.list({}, AbortSignal.timeout(30000))
      lastListAt = Date.now()
      return Array.isArray(listed?.items) ? listed.items : []
    } catch {
      lastListAt = Date.now()
      return null
    }
  }

  function emitMatching(items, { allowStale = false } = {}) {
    let emitted = 0
    for (const mapping of pending.values()) {
      if (isCancelled()) return emitted
      const item = items.find((row) => row && String(row.sessionId) === mapping.dshSessionId)
      if (!item) continue
      const desired = openCodeDisplayTitle(mapping.title)
      if (!allowStale && desired && listedSummaryTitle(item) !== desired) continue
      ctx.emit('api-session/added', item)
      pending.delete(mapping.openCodeSessionId)
      emitted += 1
    }
    return emitted
  }

  return {
    add(mapping) { pending.set(mapping.openCodeSessionId, mapping) },
    /** Non-forced flush is rate-limited so quick sessions coalesce into one list read. */
    async flush(force = false) {
      if (pending.size === 0 || isCancelled()) return
      if (!force && Date.now() - lastListAt < minIntervalMs) return
      const items = await readList()
      if (items) emitMatching(items)
    },
    async finish({ attempts = 25 } = {}) {
      for (let attempt = 0; attempt < attempts && pending.size > 0 && !isCancelled(); attempt += 1) {
        const items = await readList()
        if (items) emitMatching(items)
        if (pending.size > 0) await wait(pollMs)
      }
      if (pending.size > 0 && !isCancelled()) {
        const items = await readList()
        if (items) emitMatching(items, { allowStale: true })
      }
    },
    /** Re-emit every active row once at the end to cover events sent before the client connected. */
    async republishAll(map, { rootsOnly = false } = {}) {
      if (isCancelled()) return 0
      const items = await readList()
      if (!items) return 0
      traceImport(env, 'publisher.list', { total: items.length })
      let emitted = 0
      for (const mapping of map.values()) {
        if (isCancelled()) return emitted
        if (!mapping || mapping.status !== 'active' || mapping.mirrorHidden) continue
        if (rootsOnly && mapping.kind === 'subagent') continue
        const item = items.find((row) => row && String(row.sessionId) === mapping.dshSessionId)
        if (item) {
          ctx.emit('api-session/added', item)
          emitted += 1
        } else {
          traceImport(env, 'publisher.missing', { ocId: mapping.openCodeSessionId, dshId: mapping.dshSessionId })
        }
      }
      traceImport(env, 'publisher.republished', { emitted })
      return emitted
    },
    get size() { return pending.size },
  }
}

export async function ensureOpenCodeAgent() {
  const config = await loadConfig()
  let agent = config.agents.find((entry) => entry.id === OPEN_CODE_AGENT_ID)
  if (!agent) {
    agent = openCodeAgentRecord()
    config.agents.push(agent)
  }
  if (config.defaultAgent === null) config.defaultAgent = OPEN_CODE_AGENT_ID
  await saveConfig(config)
  return agent
}

export function sessionDirExists(dshSessionId, env = process.env) {
  const root = join(env.DSH_HOME || join(env.USERPROFILE || homedir(), '.dsh'), 'sessions')
  if (!existsSync(root)) return false
  const stack = [root]
  while (stack.length > 0) {
    const dir = stack.pop()
    try {
      for (const entry of requireDirents(dir)) {
        if (!entry.isDirectory()) continue
        if (entry.name === dshSessionId) return true
        if (!/^[0-9a-f]{8}-/i.test(entry.name)) stack.push(join(dir, entry.name))
      }
    } catch { /* inaccessible directory is not evidence of absence */ }
  }
  return false
}

import { readdirSync } from 'node:fs'
function requireDirents(dir) { return readdirSync(dir, { withFileTypes: true }) }

/**
 * Synchronize discovery/mapping/native sessions and the ACP resume map.
 * `discover`/`materialize` are injectable for unit tests.
 */
export async function bootstrapOpenCodeNative(ctx, options = {}) {
  const env = options.env ?? process.env
  const logger = options.logger ?? ctx?.logger ?? console
  const agent = options.agent ?? await ensureOpenCodeAgent(env)
  const client = options.client ?? createOpenCodeClient(options.service ?? await readOpenCodeService({ env }))
  const discover = options.discover ?? (() => client.listRootSessions())
  const materialize = options.materialize ?? ((args) => materializeNativeSession(ctx, args))
  const sessionsExist = options.sessionExists ?? ((id) => Boolean(ctx?.sessions?.get?.(id)) || sessionDirExists(id, env))
  const roots = await discover()
  const summaries = roots.map(openCodeSessionSummary)
  let map = mergeDiscovered(await loadSessionMap(options.mapFile, env), summaries)
  const snapshotKey = acpSnapshotKey(agent)
  const acpRecords = await loadSessionRecords()
  const results = { discovered: summaries.length, materialized: 0, reused: 0, restored: 0, failed: 0, deferred: 0 }
  const limit = Number.isInteger(options.limit) ? options.limit : summaries.length
  const only = options.only ? new Set(options.only) : null
  const externalCancelled = typeof options.isCancelled === 'function' ? options.isCancelled : () => false
  const signal = options.signal
  const isCancelled = () => externalCancelled() || Boolean(signal && signal.aborted)
  const touched = new Set()
  async function persistProgress() {
    if (touched.size === 0) return
    const commit = async () => {
      const latest = await loadSessionMap(options.mapFile, env)
      for (const openCodeSessionId of touched) {
        const current = map.get(openCodeSessionId)
        if (current) {
          const latestEntry = latest.get(openCodeSessionId)
          // A mirror tick may have advanced the cursor or opened a turn after
          // this bootstrap downloaded its snapshot. Do not replace those
          // fields with stale local state (that lost mirrorOpenTurn and made
          // the mirror yield on the orphaned native turn forever).
          if (latestEntry && latestEntry.status === 'active' && latestEntry.lastMirroredMessageId) {
            const merged = { ...current }
            for (const field of ['lastMirroredMessageId', 'lastMirroredAt', 'mirrorOpenTurn', 'mirrorOpenStep', 'mirrorStepOpen', 'mirrorOpenSeen', 'mirrorBackgroundJobs']) {
              if (latestEntry[field] !== undefined) merged[field] = latestEntry[field]
              else delete merged[field]
            }
            latest.set(openCodeSessionId, merged)
          } else {
            latest.set(openCodeSessionId, current)
          }
        }
      }
      await saveSessionMap(latest, options.mapFile, env, options.writeOptions)
      const latestRecords = await loadSessionRecords()
      for (const openCodeSessionId of touched) {
        const current = map.get(openCodeSessionId)
        if (!current) continue
        const record = acpRecords.get(current.dshSessionId)
        if (record) latestRecords.set(current.dshSessionId, record)
      }
      await saveSessionRecords(latestRecords, options.acpWriteOptions)
    }
    if (options.mapLockHeld === true) await commit()
    else await withSessionMapLock(commit)
  }
  const publisher = ctx && !options.noPublish
    ? createStartupPublisher(ctx, {
      logger,
      env,
      isCancelled,
      minIntervalMs: options.publishMinIntervalMs,
      pollMs: options.publishDelayMs,
    })
    : null
  let processed = 0

  for (const summary of summaries) {
    if (isCancelled()) break
    const mapping = map.get(summary.openCodeSessionId)
    if (!mapping) continue
    let materializedNow = false
    mapping.agentId = agent.id
    if (only && !only.has(summary.openCodeSessionId)) continue
    if (processed >= limit) { results.deferred += 1; continue }
    processed += 1
    touched.add(summary.openCodeSessionId)
    traceImport(env, 'root.begin', { id: summary.openCodeSessionId, title: summary.title })
    try {
      if (sessionsExist(mapping.dshSessionId)) {
        mapping.status = 'active'
        delete mapping.error
        if (mapping.mirrorHidden) {
          try {
            const registry = typeof ctx?.get === 'function' ? ctx.get('workspaceRegistry') : null
            if (typeof registry?.unarchiveSession === 'function') await registry.unarchiveSession(mapping.dshSessionId)
            delete mapping.mirrorHidden
            results.restored += 1
          } catch (error) {
            logger.warn?.(`[opencode-native] uninstall-hide restore ${mapping.openCodeSessionId}: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
        if (!mapping.lastMirroredMessageId) {
          // Existing materialization predating the mirror cursor: anchor at the
          // current OpenCode tail so history already rendered in DSH is never
          // mirrored a second time.
          const tail = typeof client.getRecentMessages === 'function' ? await client.getRecentMessages(summary.openCodeSessionId, { limit: 1, ...(signal ? { signal } : {}) }) : []
          if (isCancelled()) break
          if (tail && tail[0] && tail[0].id) {
            mapping.lastMirroredMessageId = tail[0].id
            mapping.lastMirroredAt = tail[0].time && Number.isFinite(tail[0].time.created) ? tail[0].time.created : Date.now()
          }
        }
        results.reused += 1
      } else {
        traceImport(env, 'root.fetch.start', { id: summary.openCodeSessionId })
        const newestFirst = typeof client.fetchAllMessages === 'function' ? await client.fetchAllMessages(summary.openCodeSessionId, signal ? { signal } : undefined) : []
        traceImport(env, 'root.fetch.done', { id: summary.openCodeSessionId, count: Array.isArray(newestFirst) ? newestFirst.length : -1 })
        if (isCancelled()) break
        const chronological = newestFirst.slice().reverse()
        if (chronological.length === 0) {
          mapping.status = 'pending'
          delete mapping.error
          results.deferred += 1
          if (!options.noPersistPerItem) {
            await persistProgress()
          }
          continue
        }
        traceImport(env, 'root.materialize.start', { id: summary.openCodeSessionId, dshId: mapping.dshSessionId })
        await materialize({
          dshSessionId: mapping.dshSessionId,
          messages: chronological,
        title: openCodeDisplayTitle(summary.title || mapping.title),
          cwd: summary.cwd || mapping.cwd,
          ...(summary.createdAt ? { createdAt: summary.createdAt } : {}),
          provider: OPEN_CODE_PROVIDER,
          model: summary.model ? { provider: OPEN_CODE_PROVIDER, model: `${summary.model.providerID || 'opencode'}/${summary.model.id}` } : undefined,
        })
        traceImport(env, 'root.materialize.done', { id: summary.openCodeSessionId })
        if (isCancelled()) break
        materializedNow = true
        mapping.status = 'active'
        delete mapping.error
        delete mapping.mirrorHidden
        mapping.lastMirroredMessageId = newestFirst[0] && newestFirst[0].id ? newestFirst[0].id : mapping.lastMirroredMessageId
        mapping.lastMirroredAt = newestFirst[0] && newestFirst[0].time && Number.isFinite(newestFirst[0].time.created) ? newestFirst[0].time.created : mapping.lastMirroredAt
        results.materialized += 1
      }
      const acpRecord = acpRecordFor(mapping, { snapshotKey })
      if (acpRecord && acpRecord.cwd) {
        acpRecord.updatedAt = Date.now()
        acpRecords.set(mapping.dshSessionId, acpRecord)
      }
      // Native DSH workspace membership is what places the row under its real
      // workspace instead of the ungrouped bucket. Reuse an existing workspace
      // by exact cwd; never create arbitrary new workspaces during import.
      if (mapping.status === 'active' && ctx && !options.noWorkspaceAttach) {
        traceImport(env, 'root.workspace.start', { id: summary.openCodeSessionId, cwd: mapping.cwd })
        try {
          const registry = typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : null
          const workspaces = registry && typeof registry.list === 'function' ? registry.list() : []
          const cwd = mapping.cwd
          let workspace = cwd ? workspaces.find((entry) => entry && entry.path === cwd) : null
          if (!workspace && cwd && registry && typeof registry.resolveByPath === 'function') {
            try { workspace = await registry.resolveByPath(cwd) } catch { /* not an accessible directory */ }
          }
          if (!workspace && cwd && registry && typeof registry.create === 'function') {
            try {
              const title = cwd.split(/[\\/]/).filter(Boolean).pop() || undefined
              workspace = await registry.create(cwd, title)
            } catch (error) {
              logger.warn?.(`[opencode-native] workspace create ${mapping.openCodeSessionId}: ${error instanceof Error ? error.message : String(error)}`)
            }
          }
          if (workspace && typeof workspace.attachSession === 'function') {
            await workspace.attachSession(mapping.dshSessionId)
          }
        } catch (error) {
          logger.warn?.(`[opencode-native] workspace attach ${mapping.openCodeSessionId}: ${error instanceof Error ? error.message : String(error)}`)
        }
        traceImport(env, 'root.workspace.done', { id: summary.openCodeSessionId })
      }
      if (mapping.status === 'active' && ctx && !options.noTitleMarker && !materializedNow) {
        try { await ensureOpenCodeTitleMarker(ctx, mapping, summary, logger) } catch (error) {
          logger.warn?.(`[opencode-native] title marker ${mapping.openCodeSessionId}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      if (mapping.status === 'active' && publisher) {
        publisher.add(mapping)
        traceImport(env, 'root.publish.start', { id: summary.openCodeSessionId })
        await publisher.flush()
        traceImport(env, 'root.publish.done', { id: summary.openCodeSessionId })
      }
    } catch (error) {
      traceImport(env, 'root.error', { id: summary.openCodeSessionId, error: error instanceof Error ? error.message : String(error) })
      if (isCancelled()) break
      mapping.status = 'error'
      mapping.error = error instanceof Error ? error.message : String(error)
      results.failed += 1
      logger.warn?.(`[opencode-native] ${summary.openCodeSessionId}: ${mapping.error}`)
    }
    map.set(summary.openCodeSessionId, mapping)
    if (isCancelled()) break
    if (!options.noPersistPerItem) {
      // Keep progress durable per session: a later large/failing history must
      // not hide the mappings and ACP resume records already materialized.
      traceImport(env, 'root.persist.start', { id: summary.openCodeSessionId, status: mapping.status })
      await persistProgress()
      traceImport(env, 'root.persist.done', { id: summary.openCodeSessionId, status: mapping.status })
    }
  }
  traceImport(env, 'root.loop.exit', { processed, cancelled: isCancelled(), results })
  if (isCancelled()) return { results, map, agent, acpRecords }
  await persistProgress()
  if (publisher) {
    traceImport(env, 'root.publisher.finish.start', { processed })
    await publisher.finish({ attempts: options.publishAttempts })
    await publisher.republishAll(map)
    traceImport(env, 'root.publisher.finish.done', { processed })
  }
  return { results, map, agent, acpRecords }
}

/**
 * Re-announce active mirrored rows to the Host API/client. The initial import
 * can finish before a reloaded desktop/mobile client has subscribed, and DSH
 * removes rows on session/disposed; periodic republication is the self-heal
 * that keeps the sidebar complete without manual hot reloads.
 */
export async function republishActiveSessions(ctx, { env = process.env, logger = console, map = null } = {}) {
  if (!ctx || typeof ctx.emit !== 'function') return 0
  const records = map ?? await loadSessionMap(undefined, env)
  const publisher = createStartupPublisher(ctx, { logger, env })
  return publisher.republishAll(records, { rootsOnly: true })
}
