/* Read OpenCode background shells and expose them scoped to their owning DSH Session.
 *
 * We intentionally do NOT register these as unowned DSH native jobs: unowned
 * jobs are visible in every Session panel. Owned DSH jobs require a live Agent
 * and are cancelled when that Agent is disposed, while OpenCode remains the
 * process owner. The plugin therefore renders its own session-scoped activity.
 */

export function createScopedShellObserver({ ctx, client, env = process.env, logger = console, pollIntervalMs = 1000 } = {}) {
  let timer = null
  let ticking = false
  let disposed = false
  const shells = new Map()
  const tasks = new Set()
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

  return { start, stop, drain, tick, list, cancel, get count() { return shells.size } }
}
