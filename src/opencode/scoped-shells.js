/* Read OpenCode background shells and expose them scoped to their owning DSH Session.
 *
 * We intentionally do NOT register these as unowned DSH native jobs: unowned
 * jobs are visible in every Session panel. Owned DSH jobs require a live Agent
 * and are cancelled when that Agent is disposed, while OpenCode remains the
 * process owner. The plugin therefore renders its own session-scoped activity.
 */

export function createScopedShellObserver({ ctx, client, env = process.env, logger = console, pollIntervalMs = 5000 } = {}) {
  let timer = null
  let ticking = false
  let disposed = false
  const shells = new Map()
  const tasks = new Set()
  // sessionID -> { dshSessionId, cwd, title } for active, mirrorable sessions.
  // Rebuilt each reconcile tick so shell lifecycle events can be resolved to a
  // DSH session synchronously (no async map load inside the event handler).
  const sessionIndex = new Map()
  function report(operation) {
    const task = Promise.resolve().then(operation)
    tasks.add(task)
    task.finally(() => tasks.delete(task)).catch((error) => {
      if (!disposed) try { logger.warn?.(`[opencode-native] scoped shell observer failed: ${error instanceof Error ? error.message : String(error)}`) } catch { /* diagnostics cannot reject */ }
    })
  }

  const loadMap = async () => {
    const { loadSessionMap } = await import('./session-map.js')
    return loadSessionMap(undefined, env)
  }

  async function tick() {
    if (ticking || disposed) return
    ticking = true
    try {
      const map = await loadMap()
      sessionIndex.clear()
      for (const [ocId, mapping] of map) {
        if (mapping && mapping.status === 'active' && !mapping.mirrorHidden && mapping.kind !== 'subagent' && mapping.dshSessionId) {
          sessionIndex.set(ocId, {
            dshSessionId: mapping.dshSessionId,
            cwd: typeof mapping.cwd === 'string' ? mapping.cwd : '',
            title: typeof mapping.title === 'string' ? mapping.title : '',
          })
        }
      }
      const directories = new Set()
      for (const mapping of map.values()) {
        if (mapping && mapping.status === 'active' && !mapping.mirrorHidden && mapping.kind !== 'subagent' && typeof mapping.cwd === 'string' && mapping.cwd.length > 0) directories.add(mapping.cwd)
      }
      const found = []
      for (const directory of directories) {
        try {
          const listed = typeof client.listShells === 'function' ? await client.listShells({ directory }) : []
          for (const shell of listed || []) {
            if (shell && shell.metadata && shell.metadata.sessionID) found.push({ shell, directory })
          }
        } catch (error) {
          if (!disposed) report(() => logger.warn?.(`[opencode-native] scoped shell list ${directory}: ${error instanceof Error ? error.message : String(error)}`))
        }
      }
      if (found.length === 0 && typeof client.listShellJobs === 'function') {
        try {
          for (const shell of await client.listShellJobs() || []) if (shell && shell.sessionID) found.push({ shell, directory: '' })
        } catch (error) {
          if (!disposed) report(() => logger.warn?.(`[opencode-native] scoped shell list: ${error instanceof Error ? error.message : String(error)}`))
        }
      }
      const seen = new Set()
      const next = new Map()
      for (const { shell, directory } of found) {
        const shellId = shell.id || shell.shellID
        const sessionID = shell.metadata?.sessionID || shell.sessionID
        if (!shellId || !sessionID) continue
        const mapping = map.get(sessionID)
        if (!mapping || mapping.status !== 'active' || mapping.mirrorHidden || mapping.kind === 'subagent' || !mapping.dshSessionId) continue
        seen.add(shellId)
        const previous = shells.get(shellId)
        next.set(shellId, {
          id: shellId,
          dshSessionId: mapping.dshSessionId,
          openCodeSessionId: sessionID,
          directory: shell.cwd || directory || mapping.cwd || '',
          command: typeof shell.command === 'string' && shell.command ? shell.command : (typeof shell.title === 'string' ? shell.title : shellId),
          status: shell.status || 'running',
          exit: Number.isFinite(Number(shell.exit)) ? Number(shell.exit) : null,
          pid: Number.isInteger(shell.pid) ? shell.pid : null,
          startedAt: previous?.startedAt || (Number.isFinite(Number(shell.created)) ? Number(shell.created) : Date.now()),
        })
      }
      for (const [id, entry] of shells) if (!seen.has(id)) shells.delete(id)
      for (const [id, entry] of next) shells.set(id, entry)
    } finally {
      ticking = false
    }
  }

  /**
   * Apply a shell lifecycle event (shell.created / shell.exited / shell.deleted)
   * immediately. Driven by the mirror worker's OpenCode event stream via
   * index.js. The periodic tick remains the reconcile safety net for missed
   * events and for shells whose session is not (yet) in the index.
   */
  function handleShellEvent(event) {
    if (disposed || !event || typeof event.type !== 'string') return
    const data = event.payload && typeof event.payload.data === 'object' && event.payload.data !== null ? event.payload.data : null
    if (!data) return
    if (event.type === 'shell.created') {
      const info = data.info && typeof data.info === 'object' ? data.info : null
      if (!info) return
      const shellId = typeof info.id === 'string' && info.id ? info.id : (typeof info.shellID === 'string' ? info.shellID : '')
      const sessionID = info.metadata && typeof info.metadata.sessionID === 'string' ? info.metadata.sessionID : ''
      if (!shellId || !sessionID) return
      const mapped = sessionIndex.get(sessionID)
      if (!mapped) return
      shells.set(shellId, {
        id: shellId,
        dshSessionId: mapped.dshSessionId,
        openCodeSessionId: sessionID,
        directory: (typeof info.cwd === 'string' && info.cwd) || mapped.cwd || '',
        command: (typeof info.command === 'string' && info.command) || (typeof info.title === 'string' && info.title) || shellId,
        status: typeof info.status === 'string' && info.status ? info.status : 'running',
        exit: Number.isFinite(Number(info.exit)) ? Number(info.exit) : null,
        pid: Number.isInteger(info.pid) ? info.pid : null,
        startedAt: Number.isFinite(Number(info.created)) ? Number(info.created) : Date.now(),
      })
      return
    }
    if (event.type === 'shell.exited') {
      const shellId = typeof data.id === 'string' ? data.id : ''
      if (!shellId) return
      const entry = shells.get(shellId)
      if (!entry) return
      if (typeof data.status === 'string' && data.status) entry.status = data.status
      if (Number.isFinite(Number(data.exit))) entry.exit = Number(data.exit)
      else if (data.status === 'exited' && entry.exit === null) entry.exit = 0
      return
    }
    if (event.type === 'shell.deleted') {
      const shellId = typeof data.id === 'string' ? data.id : ''
      if (shellId) shells.delete(shellId)
    }
  }

  function list() {
    return [...shells.values()].map((entry) => ({ ...entry }))
  }

  async function cancel(shellId, dshSessionId) {
    const entry = shells.get(shellId)
    if (!entry || entry.dshSessionId !== dshSessionId) return false
    await client.cancelShell(shellId, { directory: entry.directory })
    return true
  }

  async function drain() {
    while (tasks.size > 0) await Promise.allSettled([...tasks])
  }

  function start() {
    if (disposed || timer !== null) return
    timer = setInterval(() => { report(tick) }, pollIntervalMs)
    timer.unref?.()
    report(tick)
  }

  async function stop() {
    disposed = true
    if (timer !== null) clearInterval(timer)
    timer = null
    shells.clear()
    await drain()
  }

  return { start, stop, drain, tick, list, cancel, handleShellEvent, get count() { return shells.size } }
}
