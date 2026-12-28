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
import { openCodeFailureText } from './failure.js'
import { traceImport } from './trace.js'
import { streamOpenCodeEvents } from './events.js'
import { variantEffortForKey } from './model-variants.js'

const LIVE_EVENT_TYPES = [
  'session.step.started', 'session.step.first-token', 'session.step.ended',
  'session.reasoning.started', 'session.reasoning.delta',
  'session.text.delta', 'session.text.ended',
  'session.tool.called', 'session.tool.progress', 'session.tool.success', 'session.tool.failed',
]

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

/**
 * Return the OpenCode model reference for a DSH model value, or null when the
 * session already runs exactly that. A reasoning effort rides along only when
 * the shared variant catalog positively declares it for the exact model key —
 * OpenCode accepts arbitrary variant strings without checking, so an
 * unvalidated effort must never be forwarded. Without a validated effort the
 * behavior is exactly the model-only switch it always was.
 */
export function resolveOpenCodeModel(requested, current = {}, reasoningEffort = null, env = process.env) {
  const value = typeof requested === 'string' ? requested.trim() : ''
  if (!value || value === 'default') return null
  const currentProvider = typeof current.providerID === 'string' && current.providerID ? current.providerID : 'opencode'
  const currentId = typeof current.id === 'string' ? current.id : ''
  const sameModel = value === currentId
    || value === `${currentProvider}/${currentId}`
    || (currentId !== '' && value.startsWith(currentProvider + '/') && value.slice(currentProvider.length + 1) === currentId)
  let providerID
  let id
  if (sameModel) {
    providerID = currentProvider
    id = currentId
  } else if (value.startsWith(currentProvider + '/')) {
    providerID = currentProvider
    id = value.slice(currentProvider.length + 1)
  } else {
    const slash = value.indexOf('/')
    // OpenCode catalog values are "<provider>/<model-id>"; only the first slash
    // separates provider. OpenRouter model ids may contain further slashes.
    if (slash > 0) {
      providerID = value.slice(0, slash)
      id = value.slice(slash + 1)
    } else {
      providerID = currentProvider
      id = value
    }
  }
  const variant = variantEffortForKey(`${providerID}/${id}`, reasoningEffort, env)
  if (sameModel) {
    const currentVariant = typeof current.variant === 'string' ? current.variant.trim() : ''
    // Same model: act only when a declared effort differs from the session's
    // current variant; otherwise there is nothing to change.
    if (variant === null || variant === currentVariant) return null
    return { providerID, id, variant }
  }
  return variant === null ? { providerID, id } : { providerID, id, variant }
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
export async function runOpenCodeOriginalTurn({ ocSessionId, promptText, model, reasoningEffort = null, signal, sink, pollMs = 450, maxWaitMs = 60 * 60 * 1000 }, deps = {}) {
  if (!ocSessionId || !promptText) throw new Error('OpenCode transport requires ocSessionId and promptText')
  const fetchImpl = deps.fetch ?? globalThis.fetch
  const service = await (deps.readService ?? readOpenCodeService)()
  const request = makeRequester(service, fetchImpl)
  const encoded = encodeURIComponent(ocSessionId)

  const currentBody = await request(`/api/session/${encoded}`, { signal })
  const currentSession = currentBody?.data ?? {}
  const nextModel = resolveOpenCodeModel(model, currentSession.model, reasoningEffort, deps.env)
  if (nextModel) {
    await request(`/api/session/${encoded}/model`, { method: 'POST', body: { model: nextModel }, signal })
  }

  const beforeBody = await request(`/api/session/${encoded}/message?limit=200`, { signal })
  const before = Array.isArray(beforeBody?.data) ? beforeBody.data : []
  const baselineId = before[0]?.id ?? null
  traceImport(process.env, 'exec.baseline', { ocSessionId, baselineId })

  let emittedUpdates = 0
  const emitSink = typeof sink === 'function' ? sink : () => {}
  const emit = (update) => {
    emittedUpdates += 1
    emitSink(update)
  }
  const seen = new Map()
  const emitMessages = (data) => {
    let fresh = baselineId ? newMessagesAfterCursor(data, baselineId) : []
    if (fresh === null) fresh = []
    const idleIndex = fresh.findIndex((message) => message && message.type === 'idle')
    const turnMessages = idleIndex >= 0 ? fresh.slice(0, idleIndex + 1) : fresh
    for (const message of turnMessages) {
      if (!message || message.type !== 'assistant' || !Array.isArray(message.content)) continue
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

  const stateFor = (assistantMessageID) => {
    let state = seen.get(assistantMessageID)
    if (!state) {
      state = { reasoning: 0, text: 0, tools: new Map(), failure: false }
      seen.set(assistantMessageID, state)
    }
    return state
  }
  const titleOfLiveTool = (data) => {
    const native = data.native && typeof data.native === 'object' ? data.native : {}
    const fn = native.function && typeof native.function === 'object' ? native.function : {}
    return [native.name, native.tool, fn.name, native.title].find((value) => typeof value === 'string' && value.length > 0) || ''
  }
  const handleLiveEvent = (event) => {
    const data = event?.payload?.data && typeof event.payload.data === 'object' ? event.payload.data : event?.payload ?? {}
    const id = typeof data.assistantMessageID === 'string' ? data.assistantMessageID : ''
    if (!id) return
    const state = stateFor(id)
    if (event.type === 'session.reasoning.delta' && typeof data.delta === 'string' && data.delta.length > 0) {
      emit({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: data.delta } })
      state.reasoning += data.delta.length
      return
    }
    if (event.type === 'session.text.delta' && typeof data.delta === 'string' && data.delta.length > 0) {
      emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: data.delta } })
      state.text += data.delta.length
      return
    }
    if (event.type === 'session.tool.called' && typeof data.id === 'string') {
      const title = titleOfLiveTool(data) || 'tool'
      if (!state.tools.has(data.id)) {
        emit({ sessionUpdate: 'tool_call', toolCallId: data.id, title, status: 'pending' })
        state.tools.set(data.id, 'pending')
      }
      return
    }
    if ((event.type === 'session.tool.progress' || event.type === 'session.tool.success' || event.type === 'session.tool.failed') && typeof data.id === 'string') {
      const status = event.type === 'session.tool.success' ? 'completed' : event.type === 'session.tool.failed' ? 'failed' : 'running'
      const title = titleOfLiveTool(data)
      const previous = state.tools.get(data.id)
      const titleField = title ? { title } : {}
      if (previous === undefined) emit({ sessionUpdate: 'tool_call', toolCallId: data.id, ...(title ? { title } : { title: 'tool' }), status })
      else if (previous !== status) emit({ sessionUpdate: 'tool_call_update', toolCallId: data.id, ...titleField, status })
      state.tools.set(data.id, status)
    }
  }

  let liveAbort = null
  const eventSource = deps.eventSource ?? (deps.fetch === undefined ? streamOpenCodeEvents : null)
  if (eventSource) {
    const controller = new AbortController()
    liveAbort = controller
    const onAbort = () => controller.abort()
    signal?.addEventListener('abort', onAbort, { once: true })
    let resolveReady
    const ready = new Promise((resolve) => { resolveReady = resolve })
    traceImport(process.env, 'exec.sse.start', { ocSessionId })
    void (async () => {
      try {
        for await (const event of eventSource({
          types: LIVE_EVENT_TYPES,
          signal: controller.signal,
          readService: async () => service,
          onReady: () => resolveReady(),
        })) {
          if (event.sessionID !== ocSessionId) continue
          traceImport(process.env, 'exec.sse.event', { ocSessionId, type: event.type })
          handleLiveEvent(event)
        }
      } catch (error) {
        if (!controller.signal.aborted) traceImport(process.env, 'exec.sse.error', { ocSessionId, name: error?.name ?? null, message: error instanceof Error ? error.message : String(error) })
      } finally {
        resolveReady()
        traceImport(process.env, 'exec.sse.end', { ocSessionId })
      }
    })()
    await Promise.race([ready, sleep(500)])
    traceImport(process.env, 'exec.sse.ready', { ocSessionId, connected: !controller.signal.aborted })
  }

  const promptBody = await request(`/api/session/${encoded}/prompt`, { method: 'POST', body: { text: promptText }, signal })
  const promptMessage = promptBody?.data ?? {}
  traceImport(process.env, 'exec.prompt.returned', { ocSessionId, promptId: promptMessage?.id ?? null })

  const deadline = Date.now() + maxWaitMs
  try {
    for (;;) {
      if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' })
      await sleep(pollMs, signal)
      const body = await request(`/api/session/${encoded}/message?limit=200`, { signal })
      const data = Array.isArray(body?.data) ? body.data : []
      const beforeEmit = emittedUpdates
      emitMessages(data)
      const fresh = baselineId ? newMessagesAfterCursor(data, baselineId) : data.slice().reverse()
      const idle = Array.isArray(fresh) ? fresh.find((message) => message && message.type === 'idle') : null
      if (idle || emittedUpdates !== beforeEmit || Date.now() % 4000 < pollMs) traceImport(process.env, 'exec.poll', { ocSessionId, baselineId, newest: data[0]?.id ?? null, newestType: data[0]?.type ?? null, newestFinish: data[0]?.finish ?? data[0]?.outcome ?? null, fresh: Array.isArray(fresh) ? fresh.length : null, idle: idle?.id ?? null, emitted: emittedUpdates })
      if (idle) {
        traceImport(process.env, 'exec.idle.hit', { ocSessionId, idleId: idle.id, outcome: idle.outcome })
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
        return { outcome: { stopReason: 'end_turn' }, note: null, lastMessageId: typeof idle.id === 'string' ? idle.id : null }
      }
      if (Date.now() > deadline) throw new Error('OpenCode turn timed out while waiting for idle')
    }
  } catch (error) {
    traceImport(process.env, 'exec.catch', { ocSessionId, signalAborted: signal?.aborted === true, name: error?.name ?? null, message: error instanceof Error ? error.message : String(error) })
    if (signal?.aborted || error?.name === 'AbortError') {
      try { await request(`/api/session/${encoded}/abort`, { method: 'POST', body: {} }) } catch { /* best effort */ }
      return { outcome: { stopReason: 'cancelled', cancelled: true }, note: null }
    }
    throw error
  } finally {
    try { liveAbort?.abort() } catch { /* already closed */ }
  }
}
