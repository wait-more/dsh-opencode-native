/* Pure helpers for incremental mirroring of OpenCode messages into a DSH
 * native Session. OpenCode's newest-first `/message` order is the input format.
 */

/** Return only messages newer than the cursor, in chronological order. */
export function newMessagesAfterCursor(newestFirst, cursor) {
  const list = Array.isArray(newestFirst) ? newestFirst : []
  if (!cursor) return list.slice().reverse()
  const index = list.findIndex((message) => message && message.id === cursor)
  if (index < 0) return null // cursor fell out of the page window: caller must re-read full history
  return list.slice(0, index).reverse()
}

/** A message is safe to mirror once OpenCode has settled it. */
export function isSettledExternalMessage(message) {
  if (!message || typeof message !== 'object') return false
  if (message.type === 'idle') return true
  if (message.type === 'user') return true
  // OpenCode v2 metadata records are already final when returned by /message.
  // They carry no transcript content but must not block the cursor forever.
  // `system` records are OpenCode system-prompt/context metadata; `compaction`
  // records mark context-compaction boundaries. Both are already final and
  // carry no user-visible transcript, but they can appear between the cursor
  // and the next assistant reply. Treating them as unsettled blocks
  // advanceCursor forever (user shows, model replies never mirror).
  if (message.type === 'model-switched' || message.type === 'synthetic' || message.type === 'system' || message.type === 'compaction') return true
  if (message.type === 'assistant') return Boolean(message.time && (message.time.completed || message.finish))
  return false
}

/** External mirror must never run concurrently with a DSH-originated ACP turn. */
export function canMirrorExternally({ agentPhase, dshSessionLive, activeAcpTurn }) {
  if (activeAcpTurn) return false
  if (agentPhase !== undefined && agentPhase !== null && agentPhase !== 'idle') return false
  return dshSessionLive === true || dshSessionLive === false
}

/**
 * Advance only over CONTIGUOUS COMPLETE turns. A user message being settled is
 * not enough: its assistant/tool reply is still streaming. Mirroring that
 * prefix alone produced a user-only completed turn and then split every later
 * assistant step into new turns, flooding the native UI with "completed" rows.
 * Wait for an `idle` boundary (or the next user message) before consuming.
 */
export function advanceCursor(newestFirst, cursor) {
  const fresh = newMessagesAfterCursor(newestFirst, cursor)
  if (fresh === null) return { cursor, messages: null, complete: false }
  let boundary = -1
  let scanned = 0
  let turnHasContent = false
  for (let index = 0; index < fresh.length; index += 1) {
    const message = fresh[index]
    if (!isSettledExternalMessage(message)) break
    if (message.type === 'user') {
      if (turnHasContent) boundary = index - 1
      turnHasContent = true
    } else if (message.type === 'assistant') {
      turnHasContent = true
    } else if (message.type === 'idle') {
      boundary = index
      turnHasContent = false
    }
    scanned = index + 1
  }
  const complete = boundary === scanned - 1 && boundary >= 0 && scanned === fresh.length
  if (boundary < 0) {
    return { cursor, messages: [], complete: false }
  }
  // Consume through the last complete turn boundary. If the tail is still
  // streaming, leave it (and any later messages) for the next poll.
  const messages = fresh.slice(0, boundary + 1)
  const last = messages[messages.length - 1]
  return {
    cursor: last.id,
    messages,
    complete,
    ...(last.time && Number.isFinite(last.time.created) ? { lastMirroredAt: last.time.created } : {}),
  }
}
