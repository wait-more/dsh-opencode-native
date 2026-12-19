const listeners = new Set()

export function subscribeAcpTurns(listener) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function emit(event) {
  for (const listener of [...listeners]) {
    try { listener(event) } catch { /* observers must not break an ACP turn */ }
  }
}

export function notifyAcpTurnStarted(event) { emit({ phase: 'started', ...event }) }
export function notifyAcpTurnSettled(event) { emit({ phase: 'settled', ...event }) }
