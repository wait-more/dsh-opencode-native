/* Mirror OpenCode background shells into DSH's native jobs registry/panel. */

import { traceImport } from './trace.js'

/**
 * Read-only bridge: OpenCode remains the process owner. A DSH Agent is kept
 * alive only so the native jobs UI can address the job's owner session; a
 * teardown never deletes the OpenCode shell. Only the explicit UI kill reason
 * (`cancelled by the user`) forwards DELETE to OpenCode.
 */
export function createNativeShellJobBridge({ ctx, client, env = process.env, logger = console, pollIntervalMs = 1000, releaseSession = null } = {}) {
  const service = (name) => {
    try { return typeof ctx?.get === 'function' ? ctx.get(name) : undefined } catch { return undefined }
  }
  const jobs = service('jobs') ?? ctx?.jobs ?? null
  const agents = service('agents') ?? ctx?.agents ?? null
  const sessions = service('sessions') ?? ctx?.sessions ?? null
  const loadMap = async () => {
    const { loadSessionMap } = await import('./session-map.js')
    return loadSessionMap(undefined, env)
  }

  let timer = null
  let ticking = false
  let disposed = false
  let detachController = null
  const entries = new Map()
  const registering = new Set()
  const cooldown = new Map()
  const leases = new Map()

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
    if (!entry.handle) return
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
      let resolveDone
      const done = new Promise((resolve) => { resolveDone = resolve })
      const entry = {
        shellId, openCodeSessionID: info.sessionID, dshSessionId: mapping.dshSessionId,
        directory: mapping.cwd || '', command, handle: null, jobId: null, resolveDone, done,
        cursor: 0, settled: false,
      }
      entries.set(shellId, entry)
      try {
        entry.jobId = jobs.start({
          kind: 'shell', label: command, owner: mapping.dshSessionId,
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
      logger.info?.(`[opencode-native] native DSH job ${entry.jobId} mirrors OpenCode shell ${shellId} (${mapping.dshSessionId})`)
      traceImport(env, 'jobs.register.done', { shellId, jobId: entry.jobId, owner: mapping.dshSessionId, label: command.slice(0, 120) })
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

  async function tick() {
    if (ticking || disposed || !jobs || !agents || typeof jobs.start !== 'function') return
    ticking = true
    try {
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
      if (running.length === 0 && typeof client.listShellJobs === 'function') {
        try { running = await client.listShellJobs() } catch (error) { logger.warn?.(`[opencode-native] native job list: ${error instanceof Error ? error.message : String(error)}`) }
      }
      traceImport(env, 'jobs.tick', { running: running.length, tracked: entries.size, controllers: Boolean(detachController), start: typeof jobs.start })
      const runningIds = new Set()
      for (const info of running) {
        const shellId = typeof info.shellID === 'string' ? info.shellID : info.id
        if (!shellId) continue
        runningIds.add(shellId)
        if (entries.has(shellId) || registering.has(shellId)) continue
        const mapping = map.get(info.sessionID)
        if (!mapping || mapping.status !== 'active' || mapping.mirrorHidden || mapping.kind === 'subagent' || !mapping.dshSessionId) continue
        if (typeof mapping.cwd !== 'string' || mapping.cwd.length === 0) { mapping.cwd = '' }
        await registerJob(info, mapping)
      }
      for (const entry of [...entries.values()]) {
        if (entry.settled || disposed) continue
        if (!entry.handle) continue
        try {
          let info = null
          try { info = await client.getShell(entry.shellId, { directory: entry.directory }) } catch (error) { if (error?.status !== 404) throw error }
          await pumpOutput(entry)
          if (!info) {
            if (entry.cancelRequested) settleEntry(entry, { status: 'killed', detail: 'cancelled by the user' })
            else settleEntry(entry, { status: 'completed', detail: 'OpenCode shell removed', exitCode: 0 })
            continue
          }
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
    } finally { ticking = false }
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
  }

  return { start, stop, tick, get count() { return entries.size } }
}
