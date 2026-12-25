/* Fast discovery + resumable background hydration for OpenCode root sessions. */

import { ensureOpenCodeAgent, sessionDirExists } from './bootstrap.js'
import { createOpenCodeClient, openCodeSessionSummary, readOpenCodeService } from './source.js'
import { mergeDiscovered, loadSessionMap, saveSessionMap } from './session-map.js'

/** Map entries that failed/were deferred and have reached their retry deadline. */
export function dueImportRetries(map, now = Date.now()) {
  const ids = []
  for (const [ocId, mapping] of map) {
    if (!mapping || mapping.kind === 'subagent') continue
    if (mapping.status === 'active') {
      // An active session still flagged mirrorHidden was archived by a plugin
      // unload and its load-time restore was dropped (a transient journal
      // block, or a reload that raced the recovery). Re-enqueue it so the
      // recovery timer restores it instead of stranding it; the restore clears
      // mirrorHidden, which ends the retry. Non-active hidden rows stay hidden.
      if (!mapping.mirrorHidden) continue
      const retryAt = mapping.nextImportAt === undefined || mapping.nextImportAt === null || mapping.nextImportAt === '' ? 0 : Number(mapping.nextImportAt)
      if (Number.isFinite(retryAt) && retryAt <= now) ids.push(ocId)
      continue
    }
    if (mapping.mirrorHidden) continue
    if (mapping.status !== 'error' && mapping.status !== 'pending' && mapping.status !== 'hydrating') continue
    // Missing nextImportAt means "no retry deadline has been set yet". Those
    // rows may have been dropped from the initial queue (for example after a
    // transient journal deferral), so they must still become due instead of
    // being excluded forever by Number(undefined) => NaN.
    const retryAt = mapping.nextImportAt === undefined || mapping.nextImportAt === null || mapping.nextImportAt === '' ? 0 : Number(mapping.nextImportAt)
    if (!Number.isFinite(retryAt) || retryAt > now) continue
    ids.push(ocId)
  }
  return ids
}

/**
 * Discover roots quickly and persist lightweight placeholder mappings. No
 * history is downloaded here: sessions without a native DSH materialization
 * become `hydrating`, while existing native mirrors remain reusable.
 */
export async function discoverLazyOpenCodeSessions({ ctx, client, agent, env = process.env, logger = ctx?.logger ?? console, discover } = {}) {
  agent = agent ?? await ensureOpenCodeAgent()
  client = client ?? createOpenCodeClient(await readOpenCodeService({ env }))
  const roots = await (typeof discover === 'function' ? discover() : client.listRootSessions())
  const summaries = (Array.isArray(roots) ? roots : []).map(openCodeSessionSummary)
  const map = mergeDiscovered(await loadSessionMap(undefined, env), summaries)
  const pending = []
  const restore = []
  for (const summary of summaries) {
    const mapping = map.get(summary.openCodeSessionId)
    if (!mapping) continue
    mapping.agentId = agent.id
    const exists = sessionDirExists(mapping.dshSessionId, env)
    if (mapping.status === 'active' && exists) {
      restore.push(summary.openCodeSessionId)
      continue
    }
    mapping.status = 'hydrating'
    delete mapping.error
    pending.push(summary.openCodeSessionId)
  }
  await saveSessionMap(map, undefined, env)
  logger.info?.(`[opencode-native] lazy discovery roots=${summaries.length} reusable=${restore.length} pending=${pending.length}`)
  return { agent, map, summaries, pending, restore }
}

/**
 * Bounded-concurrency hydration queue (default 1 for compatibility). A click
 * moves its target to the front; when all slots are busy it aborts one lower
 * priority fetch to free a slot. An aborted, not-yet-active session is
 * re-queued and resumed by the normal reuse path.
 */
export function createImportQueue({ initial = [], importOne, isActive, logger = console, concurrency = 1 } = {}) {
  const limit = Math.max(1, Math.min(32, Math.trunc(Number(concurrency)) || 1))
  let pending = [...new Set(initial)]
  const active = new Map()
  let running = false
  let stopped = false
  let completion = null

  function prioritize(id) {
    if (stopped) return { queued: false, current: false }
    if (active.has(id)) return { queued: true, current: true }
    const index = pending.indexOf(id)
    if (index < 0) return { queued: false, current: false }
    pending.splice(index, 1)
    pending.unshift(id)
    if (active.size >= limit) {
      const victim = [...active.entries()].reverse().find(([activeId]) => activeId !== id)
      if (victim) {
        try { victim[1].abort() } catch { /* ignore */ }
      }
    }
    return { queued: true, current: false }
  }

  /** Add work without preempting an in-flight import. */
  function enqueue(id) {
    if (stopped || active.has(id) || pending.includes(id)) return false
    pending.push(id)
    if (!running) start()
    return true
  }

  async function worker() {
    while (!stopped) {
      const id = pending.shift()
      if (id === undefined) break
      if (active.has(id)) continue
      const own = new AbortController()
      active.set(id, own)
      try {
        await importOne(id, { signal: own.signal })
      } catch (error) {
        if (!stopped) logger.warn?.(`[opencode-native] lazy import ${id} failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      const aborted = own.signal.aborted
      active.delete(id)
      if (!stopped && aborted) {
        let isAct = false
        try { isAct = Boolean(await isActive?.(id)) } catch { isAct = false }
        if (!isAct && !pending.includes(id) && !active.has(id)) pending.push(id)
      }
    }
  }

  function start() {
    if (running || stopped) return
    running = true
    const workers = Math.min(limit, Math.max(1, pending.length))
    completion = Promise.all(Array.from({ length: workers }, () => worker())).finally(() => {
      running = false
      completion = null
      if (!stopped && pending.length > 0) start()
    })
  }

  function stop() {
    stopped = true
    pending = []
    for (const controller of active.values()) {
      try { controller.abort() } catch { /* ignore */ }
    }
  }

  return {
    prioritize,
    enqueue,
    start,
    stop,
    async drain() {
      if (completion) await completion.catch(() => {})
    },
    get current() { return active.keys().next().value ?? null },
    get active() { return [...active.keys()] },
    get pending() { return [...pending] },
  }
}
