/* Mirror OpenCode background shells into DSH's native jobs registry/panel. */

import { traceImport } from './trace.js'

/**
 * Read-only bridge: OpenCode remains the process owner. Jobs are registered
 * OWNED by the mirrored DSH session so the native jobs UI shows them scoped to
 * that session instead of globally. An owned registration requires the owner's
 * live Agent, so the bridge leases it (resuming an idle one) for the job's
 * lifetime and disposes the lease when the job settles; OpenCode keeps running
 * the shell regardless. Only the explicit UI kill reason forwards DELETE to
 * OpenCode.
 */
export function createNativeShellJobBridge({ ctx, client, env = process.env, logger = console, pollIntervalMs = 1000, reconcileIntervalMs = 5000, missingGraceMs = 10_000, releaseSession = null } = {}) {
  const service = (name) => {
    try { return typeof ctx?.get === 'function' ? ctx.get(name) : undefined } catch { return undefined }
  }
  const jobs = service('jobs') ?? ctx?.jobs ?? null
  const agents = service('agents') ?? ctx?.agents ?? null
  const loadMap = async () => {
    const { loadSessionMap } = await import('./session-map.js')
    return loadSessionMap(undefined, env)
  }

  let timer = null
  let ticking = false
  let disposed = false
  let detachController = null
  let lastReconcileAt = 0
  // Shell ids from the freshest reconcile snapshot. A getShell 404 only
  // confirms disappearance when the shell is also absent from it.
  let lastRunningIds = new Set()
  const entries = new Map()
  const registering = new Set()
  const cooldown = new Map()
  const leases = new Map()
  const tasks = new Set()
  // Settlement waiters kept alive for owned jobs. The registry marks a
  // settlement `awaited` only while a waiter is registered, and dsh-tool-jobs
  // then skips its completion notice. That notice calls owner.followup() and
  // opens a DSH turn numbered from the Agent's own counter — while the mirror
  // has an open turn on the same session that collides and makes the stored
  // log invalid ("turn/start does not open the expected turn"). The wait
  // collects no output; the job stays owned by its session for the UI.
  const quietWaiters = new Set()
  function keepSettlementQuiet(jobId, dshSessionId) {
    if (typeof jobs.wait !== 'function' || typeof AbortController !== 'function') return
    const controller = new AbortController()
    quietWaiters.add(controller)
    void (async () => {
      try {
        while (!disposed && !controller.signal.aborted) {
          const view = await jobs.wait(jobId, 3_600_000, dshSessionId, controller.signal)
          if (!view || view.status === 'completed' || view.status === 'killed' || view.status === 'failed') return
        }
      } catch { /* the job or the bridge is gone */ }
      finally { quietWaiters.delete(controller) }
    })()
  }
  // Fire-and-forget task bookkeeping so async event handlers never reject and
  // tests (and stop()) can await a quiescent bridge.
  function report(operation) {
    const task = Promise.resolve().then(operation)
    tasks.add(task)
    task.finally(() => tasks.delete(task)).catch((error) => {
      if (!disposed) try { logger.warn?.(`[opencode-native] native job event failed: ${error instanceof Error ? error.message : String(error)}`) } catch { /* diagnostics cannot reject */ }
    })
    return task
  }
  async function drain() {
    while (tasks.size > 0) await Promise.allSettled([...tasks])
  }
  /**
   * Lease the owner session's live Agent: an owned job registration requires
   * it, and the native jobs UI addresses the owner session through it. A lease
   * resumes an idle Agent and disposes exactly what it resumed on release;
   * an Agent that was already live is only reference-counted.
   */
  async function acquireAgent(dshSessionId) {
    const existingLease = leases.get(dshSessionId)
    if (existingLease) { existingLease.count += 1; return }
    const existing = agents.get?.(dshSessionId)
    if (existing) { leases.set(dshSessionId, { handle: null, count: 1 }); return }
    let handle
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        handle = await agents.resume({ resumeSessionId: dshSessionId })
        break
      } catch (error) {
        const busy = /already owned by an active write handle/i.test(error instanceof Error ? error.message : String(error))
        if (!busy || typeof releaseSession !== 'function' || attempt === 2) throw error
        const released = await releaseSession(dshSessionId)
        if (!released) throw error
        await new Promise((resolve) => setTimeout(resolve, 350))
      }
    }
    leases.set(dshSessionId, { handle, count: 1 })
  }

  async function releaseAgent(dshSessionId) {
    const lease = leases.get(dshSessionId)
    if (!lease) return
    lease.count -= 1
    if (lease.count > 0) return
    leases.delete(dshSessionId)
    if (lease.handle && typeof lease.handle.dispose === 'function') {
      try { await lease.handle.dispose() } catch (error) { logger.warn?.(`[opencode-native] native job agent release: ${error instanceof Error ? error.message : String(error)}`) }
    }
  }

  function settleEntry(entry, outcome, { teardown = false } = {}) {
    if (!entry || entry.settled) return
    entry.settled = true
    entries.delete(entry.shellId)
    try { entry.resolveDone(outcome) } catch { /* already settled */ }
    if (entry.jobId) cooldown.set(entry.shellId, Date.now() + (teardown ? 5000 : 3000))
    void releaseAgent(entry.dshSessionId).catch(() => {})
  }

  async function cancelOpenCode(entry) {
    entry.cancelRequested = true
    try {
      await client.cancelShell(entry.shellId, { directory: entry.directory })
    } catch (error) {
      logger.warn?.(`[opencode-native] native job kill ${entry.shellId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async function pumpOutput(entry) {
    if (!entry.handle || entry.pumping) return
    entry.pumping = true
    for (let page = 0; page < 20 && !disposed; page += 1) {
      let data
      try {
        data = await client.getShellOutput(entry.shellId, { directory: entry.directory, cursor: entry.cursor, limit: 65536 })
      } catch { break }
      if (!data) break
      const text = typeof data.output === 'string' ? data.output : ''
      if (text.length > 0) entry.handle.append(text)
      const next = Number.isInteger(data.cursor) ? data.cursor : entry.cursor + Buffer.byteLength(text)
      if (next <= entry.cursor) break
      entry.cursor = next
      const size = Number.isInteger(data.size) ? data.size : next
      if (next >= size || text.length === 0) break
    }
    entry.pumping = false
  }

  async function registerJob(info, mapping) {
    const shellId = typeof info.shellID === 'string' ? info.shellID : (typeof info.id === 'string' ? info.id : '')
    if (!shellId || entries.has(shellId) || registering.has(shellId) || (cooldown.get(shellId) || 0) > Date.now()) return
    registering.add(shellId)
    let acquired = false
    try {
      await acquireAgent(mapping.dshSessionId)
      acquired = true
      if (disposed) { await releaseAgent(mapping.dshSessionId); acquired = false; return }
      const command = typeof info.command === 'string' && info.command.length > 0 ? info.command : (typeof info.title === 'string' ? info.title : shellId)
      // Jobs are owned by their session, so the native jobs UI already scopes
      // them to that session; the label is the command alone (no title prefix).
      const label = command
      let resolveDone
      const done = new Promise((resolve) => { resolveDone = resolve })
      // The shell's own cwd is the only location its scoped lookups accept;
      // the mapping cwd (from the session summary) can be a different path
      // form (Z: vs UNC) of the same share, which makes OpenCode answer 404
      // and used to settle-and-reregister the entry forever.
      const ownCwd = typeof info.cwd === 'string' && info.cwd.length > 0 ? info.cwd : ''
      const entry = {
        shellId, openCodeSessionID: info.sessionID, dshSessionId: mapping.dshSessionId,
        directory: ownCwd || mapping.cwd || '', command, handle: null, jobId: null, resolveDone, done,
        cursor: 0, settled: false, missingSince: undefined,
      }
      entries.set(shellId, entry)
      try {
        entry.jobId = jobs.start({
          kind: 'shell', label, owner: mapping.dshSessionId,
          run(handle) {
            entry.handle = handle
            return {
              cancel(reason) {
                if (reason === 'cancelled by the user') { void cancelOpenCode(entry) }
                else settleEntry(entry, { status: 'killed', detail: 'DSH detached from OpenCode shell' }, { teardown: true })
              },
              done,
            }
          },
        })
      } catch (error) {
        entries.delete(shellId)
        settledTrue(entry)
        await releaseAgent(mapping.dshSessionId)
        acquired = false
        throw error
      }
      keepSettlementQuiet(entry.jobId, mapping.dshSessionId)
      logger.info?.(`[opencode-native] native DSH job ${entry.jobId} mirrors OpenCode shell ${shellId} (${mapping.title || mapping.dshSessionId})`)
      traceImport(env, 'jobs.register.done', { shellId, jobId: entry.jobId, owner: mapping.dshSessionId, label: label.slice(0, 120) })
    } catch (error) {
      cooldown.set(shellId, Date.now() + 5000)
      logger.warn?.(`[opencode-native] native job attach ${shellId} deferred: ${error instanceof Error ? error.message : String(error)}`)
      traceImport(env, 'jobs.register.error', { shellId, error: error instanceof Error ? error.message : String(error) })
    } finally {
      registering.delete(shellId)
      if (acquired && !entries.has(shellId)) void releaseAgent(mapping.dshSessionId).catch(() => {})
    }
  }

  function settledTrue(entry) {
    entry.settled = true
    try { entry.resolveDone({ status: 'failed', detail: 'native job registration failed' }) } catch { /* ignore */ }
  }

  // Directory-wide scan that discovers shells whose creation event was missed
  // (bridge restart, session imported after the shell started, SSE gap).
  // Events handle the common path instantly, so this fallback runs at a
  // relaxed cadence; index.js also forces it right after a session import.
  async function reconcileShellList() {
    const map = await loadMap()
    let running = []
    const directories = new Set()
    for (const mapping of map.values()) {
      if (mapping && mapping.status === 'active' && !mapping.mirrorHidden && mapping.kind !== 'subagent' && typeof mapping.cwd === 'string' && mapping.cwd.length > 0) directories.add(mapping.cwd)
    }
    for (const directory of directories) {
      try {
        const shells = typeof client.listShells === 'function' ? await client.listShells({ directory }) : []
        for (const shell of shells) {
          const sessionID = shell?.metadata?.sessionID
          if (sessionID) running.push({ ...shell, sessionID, shellID: shell.id, kind: 'shell' })
        }
      } catch (error) { logger.warn?.(`[opencode-native] native job list ${directory}: ${error instanceof Error ? error.message : String(error)}`) }
    }
    // The directory lists are location-scoped and can 404 on path-form
    // mismatches or workspace outages, so the global shell job list is
    // always pulled: the existence snapshot below must never be partial.
    if (typeof client.listShellJobs === 'function') {
      try {
        const global = await client.listShellJobs()
        const seen = new Set()
        for (const info of running) seen.add(typeof info.shellID === 'string' ? info.shellID : info.id)
        for (const shell of global) {
          const shellId = typeof shell?.shellID === 'string' ? shell.shellID : shell?.id
          if (!shellId || seen.has(shellId)) continue
          const sessionID = shell?.sessionID ?? shell?.metadata?.sessionID
          if (typeof sessionID !== 'string' || sessionID.length === 0) continue
          seen.add(shellId)
          running.push({ ...shell, sessionID, shellID: shellId, kind: 'shell' })
        }
      } catch (error) { logger.warn?.(`[opencode-native] native job list: ${error instanceof Error ? error.message : String(error)}`) }
    }
    traceImport(env, 'jobs.tick', { running: running.length, tracked: entries.size, controllers: Boolean(detachController), start: typeof jobs.start })
    const runningIds = new Set()
    for (const info of running) {
      const shellId = typeof info.shellID === 'string' ? info.shellID : info.id
      if (!shellId) continue
      runningIds.add(shellId)
      const tracked = entries.get(shellId)
      if (tracked) {
        // Self-heal: a running shell's own cwd is the only location its
        // scoped lookups will accept; a stale or grace-marked entry recovers.
        if (typeof info.cwd === 'string' && info.cwd.length > 0) tracked.directory = info.cwd
        tracked.missingSince = undefined
        continue
      }
      if (registering.has(shellId)) continue
      const mapping = map.get(info.sessionID)
      if (!mapping || mapping.status !== 'active' || mapping.mirrorHidden || mapping.kind === 'subagent' || !mapping.dshSessionId) continue
      if (typeof mapping.cwd !== 'string' || mapping.cwd.length === 0) { mapping.cwd = '' }
      await registerJob(info, mapping)
    }
    lastRunningIds = runningIds
  }

  // Per-entry streaming: output pump plus status confirmation. Cheap (no
  // directory scans) so it keeps the responsive 1s cadence.
  async function pollEntries() {
    for (const entry of [...entries.values()]) {
        if (entry.settled || disposed) continue
        if (!entry.handle) continue
        try {
          let info = null
          try { info = await client.getShell(entry.shellId, { directory: entry.directory }) } catch (error) { if (error?.status !== 404) throw error }
          await pumpOutput(entry)
          if (!info) {
            // A 404 alone does not prove the shell is gone: the location-
            // scoped lookup misses running shells on path-form mismatches
            // and workspace outages. Settle only on a confirmed user kill,
            // or once the miss persisted past the grace window AND the
            // freshest reconcile snapshot no longer lists the shell.
            const now = Date.now()
            if (entry.missingSince === undefined) entry.missingSince = now
            const confirmedGone = entry.cancelRequested
              || (!lastRunningIds.has(entry.shellId) && now - entry.missingSince >= missingGraceMs)
            if (!confirmedGone) continue
            if (entry.cancelRequested) settleEntry(entry, { status: 'killed', detail: 'cancelled by the user' })
            else settleEntry(entry, { status: 'completed', detail: 'OpenCode shell removed', exitCode: 0 })
            continue
          }
          entry.missingSince = undefined
          if (typeof info.cwd === 'string' && info.cwd.length > 0) entry.directory = info.cwd
          if (info.status === 'running') {
            if (Number.isInteger(info.pid)) entry.handle.updateProgress(`pid ${info.pid}`)
            if (entry.cancelRequested) await cancelOpenCode(entry)
            continue
          }
          if (info.status === 'exited') settleEntry(entry, { status: 'completed', exitCode: Number.isFinite(Number(info.exit)) ? Number(info.exit) : 0 })
          else if (info.status === 'timeout') settleEntry(entry, { status: 'failed', detail: 'OpenCode shell timed out', ...(Number.isFinite(Number(info.exit)) ? { exitCode: Number(info.exit) } : {}) })
          else if (info.status === 'killed') settleEntry(entry, { status: 'killed', detail: info.signal ? `OpenCode shell killed (${info.signal})` : 'OpenCode shell killed' })
          else settleEntry(entry, { status: 'failed', detail: `OpenCode shell status: ${String(info.status)}` })
        } catch (error) {
          if (!disposed) logger.warn?.(`[opencode-native] native job poll ${entry.shellId}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
  }

  async function tick({ force = false } = {}) {
    if (ticking || disposed || !jobs || !agents || typeof jobs.start !== 'function') return
    ticking = true
    try {
      const now = Date.now()
      if (force || now - lastReconcileAt >= reconcileIntervalMs) {
        lastReconcileAt = now
        await reconcileShellList()
      }
      await pollEntries()
    } finally { ticking = false }
  }

  /**
   * Apply a shell lifecycle event (shell.created / shell.exited / shell.deleted)
   * immediately, driven by the mirror worker's OpenCode event stream via
   * index.js. The periodic tick remains the reconcile safety net for missed
   * events, output streaming and status confirmation.
   */
  function handleShellEvent(event) {
    if (disposed || !jobs || typeof event?.type !== 'string') return
    const data = event.payload && typeof event.payload.data === 'object' && event.payload.data !== null ? event.payload.data : null
    if (!data) return
    if (event.type === 'shell.created') {
      const info = data.info && typeof data.info === 'object' ? data.info : null
      if (!info) return
      const shellId = typeof info.id === 'string' && info.id ? info.id : (typeof info.shellID === 'string' ? info.shellID : '')
      const sessionID = info.metadata && typeof info.metadata.sessionID === 'string' ? info.metadata.sessionID : ''
      if (!shellId || !sessionID) return
      if (entries.has(shellId) || registering.has(shellId) || (cooldown.get(shellId) || 0) > Date.now()) return
      report(async () => {
        const map = await loadMap()
        const mapping = map.get(sessionID)
        if (!mapping || mapping.status !== 'active' || mapping.mirrorHidden || mapping.kind === 'subagent' || !mapping.dshSessionId) return
        await registerJob({ shellID: shellId, sessionID, command: info.command, title: info.title, cwd: info.cwd }, mapping)
      })
      return
    }
    if (event.type === 'shell.exited') {
      const shellId = typeof data.id === 'string' ? data.id : ''
      if (!shellId) return
      const entry = entries.get(shellId)
      if (!entry || entry.settled) return
      report(async () => {
        await pumpOutput(entry)
        if (entry.settled) return
        const status = typeof data.status === 'string' ? data.status : 'exited'
        const exit = Number.isFinite(Number(data.exit)) ? Number(data.exit) : null
        if (entry.cancelRequested || status === 'killed') settleEntry(entry, { status: 'killed', detail: entry.cancelRequested ? 'cancelled by the user' : 'OpenCode shell killed' })
        else if (status === 'exited') settleEntry(entry, { status: 'completed', exitCode: exit === null ? 0 : exit })
        else if (status === 'timeout') settleEntry(entry, { status: 'failed', detail: 'OpenCode shell timed out', ...(exit !== null ? { exitCode: exit } : {}) })
        else settleEntry(entry, { status: 'failed', detail: `OpenCode shell status: ${status}` })
      })
      return
    }
    if (event.type === 'shell.deleted') {
      const shellId = typeof data.id === 'string' ? data.id : ''
      if (!shellId) return
      const entry = entries.get(shellId)
      if (!entry || entry.settled) return
      report(() => {
        if (entry.cancelRequested) settleEntry(entry, { status: 'killed', detail: 'cancelled by the user' })
        else settleEntry(entry, { status: 'completed', detail: 'OpenCode shell removed', exitCode: 0 })
      })
    }
  }

  function start() {
    if (disposed || timer !== null) return
    if (!jobs || !agents || typeof jobs.start !== 'function' || typeof jobs.attachController !== 'function') {
      logger.warn?.('[opencode-native] native jobs unavailable; background shells will not be mirrored')
      traceImport(env, 'jobs.start.unavailable', { jobs: Boolean(jobs), agents: Boolean(agents), start: typeof jobs?.start, attach: typeof jobs?.attachController })
      return
    }
    try { detachController = jobs.attachController('opencode-native'); traceImport(env, 'jobs.start.attached', { controller: Boolean(detachController) }) } catch (error) { logger.warn?.(`[opencode-native] native job controller: ${error instanceof Error ? error.message : String(error)}`); traceImport(env, 'jobs.start.attach-error', { error: error instanceof Error ? error.message : String(error) }) }
    timer = setInterval(() => { void tick() }, pollIntervalMs)
    timer.unref?.()
    void tick()
  }

  function stop() {
    disposed = true
    if (timer !== null) clearInterval(timer)
    timer = null
    for (const entry of [...entries.values()]) {
      settleEntry(entry, { status: 'killed', detail: 'OpenCode native job bridge stopped' }, { teardown: true })
      if (entry.jobId && jobs && typeof jobs.remove === 'function') {
        const id = entry.jobId
        setTimeout(() => { try { jobs.remove(id, entry.dshSessionId) } catch { /* already removed */ } }, 0)
      }
    }
    try { detachController?.() } catch { /* ignore */ }
    detachController = null
    // Settlements run in a microtask after this synchronous loop, and the
    // registry marks one `awaited` only from the waiters registered at that
    // moment. Aborting here would drop them first, letting tool-jobs post its
    // completion notice and wake the Agent mid-turn (the corruption this
    // waiter exists to prevent). Abort any straggler after settlement ran.
    setTimeout(() => {
      for (const controller of [...quietWaiters]) { try { controller.abort() } catch { /* ignore */ } }
      quietWaiters.clear()
    }, 0).unref?.()
  }

  return { start, stop, tick, drain, handleShellEvent, get count() { return entries.size } }
}
