/* Subscribe to OpenCode's native event bus for authoritative session deletion. */

import { readOpenCodeService } from './source.js'

/** Parse one SSE block into its event name, payload, and session id (when present). */
export function parseSseBlock(block) {
  let event = ''
  let id
  const data = []
  for (const rawLine of String(block || '').split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith(':')) continue
    const colon = rawLine.indexOf(':')
    const field = colon < 0 ? rawLine : rawLine.slice(0, colon)
    let value = colon < 0 ? '' : rawLine.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'event') event = value
    else if (field === 'data') data.push(value)
    else if (field === 'id') id = value
  }
  if (data.length === 0) return null
  let payload
  try { payload = JSON.parse(data.join('\n')) } catch { return null }
  const type = (payload && typeof payload.type === 'string' && payload.type) || event
  const details = payload && typeof payload === 'object' && payload.data && typeof payload.data === 'object' ? payload.data : payload
  const sessionID = details && typeof details.sessionID === 'string' ? details.sessionID : null
  return { type, sessionID, payload, ...(details && typeof details.parentID === 'string' ? { parentID: details.parentID } : {}), ...(id ? { id } : {}) }
}

/**
 * Connect to `/api/event` and yield parsed events. The stream is volatile by
 * OpenCode contract, so callers reconcile after open/reconnect as well.
 */
export async function* streamOpenCodeEvents({ types = ['session.created', 'session.deleted'], signal, fetchImpl = globalThis.fetch, readService = readOpenCodeService, onReady = null, onActivity = null } = {}) {
  const service = await readService()
  const base = service.url.replace(/\/+$/, '')
  const auth = 'Basic ' + Buffer.from('opencode:' + service.password).toString('base64')
  // OpenCode 2.6.6 rejects comma-separated multi-type queries with HTTP 400.
  // Subscribe to the unfiltered stream and filter locally.
  const wanted = Array.isArray(types) ? new Set(types) : null
  const response = await fetchImpl(`${base}/api/event`, { headers: { Authorization: auth, Accept: 'text/event-stream' }, signal })
  if (!response.ok || !response.body) throw new Error(`OpenCode event stream failed: HTTP ${response.status}`)
  try { onReady?.() } catch { /* observer */ }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      // Any bytes (including `: heartbeat` comments) prove the connection lives.
      try { onActivity?.() } catch { /* observer */ }
      buffer += decoder.decode(value, { stream: true })
      for (;;) {
        const separator = /\r?\n\r?\n/.exec(buffer)
        if (!separator) break
        const block = buffer.slice(0, separator.index)
        buffer = buffer.slice(separator.index + separator[0].length)
        const event = parseSseBlock(block)
        if (event && (wanted === null || wanted.has(event.type))) yield event
      }
    }
  } finally {
    try { await reader.cancel() } catch { /* already closed */ }
  }
}
