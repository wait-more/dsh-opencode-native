/* Execute a DSH-originated prompt on the ORIGINAL OpenCode background service.
 *
 * `opencode acp` spawns its own `serve --stdio` process. It shares storage but
 * not the live event bus used by the TUI/mobile clients. Writing the prompt to
 * the descriptor's original HTTP service is what makes the TUI see the turn in
 * real time. OpenCode still owns execution; this module only submits and
 * observes the same session's messages.
 */

import { readOpenCodeService } from './source.js'
import { newMessagesAfterCursor } from './mirror.js'
import { backgroundRunningHint, runningBackgroundJobsFromMessage } from './background.js'
import { openCodeFailureText } from './failure.js'

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
  const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve() }, ms)
  const abort = () => { clearTimeout(timer); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })) }
  signal?.addEventListener('abort', abort, { once: true })
})

function makeRequester(service, fetchImpl) {
  const authorization = 'Basic ' + Buffer.from('opencode:' + service.password).toString('base64')
  const base = service.url.replace(/\/+$/, '')
  return async function request(path, { method = 'GET', body, signal } = {}) {
    const response = await fetchImpl(base + path, {
      method,
      headers: { Authorization: authorization, Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(signal ? { signal } : {}),
    })
    const text = await response.text()
    let parsed = null
    try { parsed = text ? JSON.parse(text) : null } catch { /* non-JSON error body */ }
    if (!response.ok) throw new Error(`OpenCode ${method} ${path} failed: HTTP ${response.status}${parsed?.error?.message ? ` ${parsed.error.message}` : ''}`)
    return parsed
  }
}

/** Return the OpenCode provider/id for a DSH model value, or null when unchanged. */
export function resolveOpenCodeModel(requested, current = {}) {
  const value = typeof requested === 'string' ? requested.trim() : ''
  if (!value || value === 'default') return null
  const currentProvider = typeof current.providerID === 'string' && current.providerID ? current.providerID : 'opencode'
  const currentId = typeof current.id === 'string' ? current.id : ''
  if (value === currentId || value === `${currentProvider}/${currentId}`) return null
  if (currentId && value.startsWith(currentProvider + '/') && value.slice(currentProvider.length + 1) === currentId) return null
  if (value.startsWith(currentProvider + '/')) return { providerID: currentProvider, id: value.slice(currentProvider.length + 1) }
  const slash = value.indexOf('/')
  // OpenCode catalog values are "<provider>/<model-id>"; only the first slash
  // separates provider. OpenRouter model ids may contain further slashes.
  if (slash > 0) return { providerID: value.slice(0, slash), id: value.slice(slash + 1) }
  return { providerID: currentProvider, id: value }
}

function partText(part) {
  if (!part || typeof part !== 'object') return ''
  if (typeof part.text === 'string') return part.text
  if (typeof part.content === 'string') return part.content
  return ''
}

function toolStatus(value) {
  if (value === 'error' || value === 'failed') return 'failed'
  if (value === 'completed') return 'completed'
  if (value === 'running') return 'running'
  return 'pending'
}

/**
 * Submit one prompt to the original service and translate its live message
 * snapshots into the ACP update shapes consumed by the DSH stream adapter.
 */
export async function runOpenCodeOriginalTurn({ ocSessionId, promptText, model, signal, sink, pollMs = 450, maxWaitMs = 60 * 60 * 1000 }, deps = {}) {
  if (!ocSessionId || !promptText) throw new Error('OpenCode transport requires ocSessionId and promptText')
  const fetchImpl = deps.fetch ?? globalThis.fetch
  const service = await (deps.readService ?? readOpenCodeService)()
  const request = makeRequester(service, fetchImpl)
  const encoded = encodeURIComponent(ocSessionId)

  const currentBody = await request(`/api/session/${encoded}`, { signal })
  const currentSession = currentBody?.data ?? {}
  const nextModel = resolveOpenCodeModel(model, currentSession.model)
  if (nextModel) {
    await request(`/api/session/${encoded}/model`, { method: 'POST', body: { model: nextModel }, signal })
  }

  const beforeBody = await request(`/api/session/${encoded}/message?limit=200`, { signal })
  const before = Array.isArray(beforeBody?.data) ? beforeBody.data : []
  const baselineId = before[0]?.id ?? null

  const promptBody = await request(`/api/session/${encoded}/prompt`, { method: 'POST', body: { text: promptText }, signal })
  const promptMessage = promptBody?.data ?? {}
  const startedAt = Number.isFinite(promptMessage?.time?.created) ? promptMessage.time.created : Date.now()

  const emit = typeof sink === 'function' ? sink : () => {}
  const seen = new Map()
  const pendingBackground = new Map()
  const announcedBackground = new Set()
  const emitMessages = (data) => {
    let fresh = baselineId ? newMessagesAfterCursor(data, baselineId) : []
    if (fresh === null) fresh = []
    const idleIndex = fresh.findIndex((message) => message && message.type === 'idle')
    const turnMessages = idleIndex >= 0 ? fresh.slice(0, idleIndex + 1) : fresh
    for (const message of turnMessages) {
      if (!message || message.type !== 'assistant' || !Array.isArray(message.content)) continue
      for (const job of runningBackgroundJobsFromMessage(message)) pendingBackground.set(job.id, job)
      let state = seen.get(message.id)
      if (!state) {
        state = { reasoning: 0, text: 0, tools: new Map(), failure: false }
        seen.set(message.id, state)
      }
      for (const part of message.content) {
        if (!part || typeof part !== 'object') continue
        if (part.type === 'reasoning') {
          const value = partText(part)
          if (value.length > state.reasoning) {
            emit({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: value.slice(state.reasoning) } })
            state.reasoning = value.length
          }
        } else if (part.type === 'text') {
          const value = partText(part)
          if (value.length > state.text) {
            emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value.slice(state.text) } })
            state.text = value.length
          }
        } else if (part.type === 'tool') {
          const callId = part.callID || part.callId || part.toolCallId || part.id || `tool_${seen.size}_${state.tools.size}`
          const title = part.name || part.tool || 'tool'
          const status = toolStatus(part.state?.status)
          const previous = state.tools.get(callId)
          if (!previous) {
            emit({ sessionUpdate: 'tool_call', toolCallId: callId, title, status })
            state.tools.set(callId, status)
          } else if (previous !== status) {
            emit({ sessionUpdate: 'tool_call_update', toolCallId: callId, title, status })
            state.tools.set(callId, status)
          }
        }
      }
      // OpenCode reports provider failures (quota, auth, upstream) on the
      // assistant message and still emits idle failed. Its TUI displays this as
      // a normal transcript notice; do the same instead of surfacing a protocol
      // error such as ACP_PROMPT_FAILED.
      const failureText = openCodeFailureText(message)
      if (failureText && !state.failure) {
        emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: failureText } })
        state.failure = true
      }
    }
  }

  const deadline = Date.now() + maxWaitMs
  try {
    for (;;) {
      if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' })
      await sleep(pollMs, signal)
      const body = await request(`/api/session/${encoded}/message?limit=200`, { signal })
      const data = Array.isArray(body?.data) ? body.data : []
      emitMessages(data)
      const fresh = baselineId ? newMessagesAfterCursor(data, baselineId) : data.slice().reverse()
      const idle = Array.isArray(fresh) ? fresh.find((message) => message && message.type === 'idle') : null
      if (idle) {
        if (idle.outcome === 'failed' || idle.error) {
          const assistant = Array.isArray(fresh) ? fresh.findLast((message) => message && message.type === 'assistant' && openCodeFailureText(message)) : null
          if (assistant) {
            // The warning was already emitted while streaming this assistant
            // message. It is OpenCode's user-visible answer, not a transport or
            // protocol failure of the DSH turn.
            return { outcome: { stopReason: 'end_turn' }, note: null, lastMessageId: typeof idle.id === 'string' ? idle.id : null, providerFailure: true }
          }
          const warning = openCodeFailureText({ error: idle.error })
          if (warning) {
            emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: warning } })
            return { outcome: { stopReason: 'end_turn' }, note: null, lastMessageId: typeof idle.id === 'string' ? idle.id : null, providerFailure: true }
          }
          const reason = idle.error?.message || assistant?.error?.message || 'OpenCode turn failed'
          throw new Error(reason)
        }
        const runningJobs = [...pendingBackground.values()].filter((job) => !announcedBackground.has(job.id))
        if (runningJobs.length > 0) {
          for (const job of runningJobs) announcedBackground.add(job.id)
          emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `\n\n${backgroundRunningHint(runningJobs)}` } })
        }
        return { outcome: { stopReason: 'end_turn' }, note: null, lastMessageId: typeof idle.id === 'string' ? idle.id : null }
      }
      if (Date.now() > deadline) throw new Error('OpenCode turn timed out while waiting for idle')
    }
  } catch (error) {
    if (signal?.aborted || error?.name === 'AbortError') {
      try { await request(`/api/session/${encoded}/abort`, { method: 'POST', body: {} }) } catch { /* best effort */ }
      return { outcome: { stopReason: 'cancelled', cancelled: true }, note: null }
    }
    throw error
  }
}
