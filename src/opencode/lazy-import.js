/* Fast discovery + resumable background hydration for OpenCode root sessions. */

import { ensureOpenCodeAgent, sessionDirExists } from './bootstrap.js'
import { createOpenCodeClient, openCodeSessionSummary, readOpenCodeService } from './source.js'
import { mergeDiscovered, loadSessionMap, saveSessionMap } from './session-map.js'

/**
 * Discover roots quickly and persist lightweight placeholder mappings. No
 * history is downloaded here: sessions without a native DSH materialization
 * become `hydrating`, while existing native mirrors stay reusable.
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
 * One-at-a-time hydration queue. A click moves its target to the front and
 * aborts the current fetch when possible; a partially materialized session is
 * re-queued and resumed by the normal reuse path.
 */
export function createImportQueue({ initial = [], importOne, isActive, logger = console } = {}) {
  let pending = [...new Set(initial)]
  let current = null
  let controller = null
  let running = false
  let stopped = false

  function prioritize(id) {
    if (stopped) return { queued: false, current: false }
    if (current === id) return { queued: true, current: true }
    const index = pending.indexOf(id)
    if (index < 0) return { queued: false, current: false }
    pending.splice(index, 1)
    pending.unshift(id)
    if (controller) {
      try { controller.abort() } catch { /* ignore */ }
    }
    return { queued: true, current: false }
  }

  function start() {
    if (running || stopped) return
    running = true
    void (async () => {
      try {
        while (!stopped && pending.length > 0) {
          const id = pending.shift()
          current = id
          const own = new AbortController()
          controller = own
          try {
            await importOne(id, { signal: own.signal })
          } catch (error) {
            logger.warn?.(`[opencode-native] lazy import ${id} failed: ${error instanceof Error ? error.message : String(error)}`)
          }
          if (!stopped && own.signal.aborted) {
            let active = false
            try { active = Boolean(await isActive?.(id)) } catch { active = false }
            if (!active && !pending.includes(id)) pending.push(id)
          }
          current = null
          controller = null
        }
      } finally {
        running = false
      }
    })()
  }

  function stop() {
    stopped = true
    pending = []
    try { controller?.abort() } catch { /* ignore */ }
  }

  return {
    prioritize,
    start,
    stop,
    get current() { return current },
    get pending() { return [...pending] },
  }
}
