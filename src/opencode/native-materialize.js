/* Materialize one existing OpenCode session as a canonical DSH native Session.
 *
 * The DSH Session is the discovery/display projection only. OpenCode remains
 * authoritative and ACP owns execution. History events are written once during
 * materialization; later changes are appended by the mirror writer.
 */

import { randomUUID } from 'node:crypto'
import { openCodeFailureText } from './failure.js'

function textPart(part) {
  if (!part) return ''
  if (typeof part === 'string') return part
  if (typeof part.text === 'string') return part.text
  if (typeof part.content === 'string') return part.content
  return ''
}

function userText(message) {
  if (typeof message.text === 'string' && message.text) return message.text
  if (!Array.isArray(message.content)) return ''
  return message.content.filter((p) => p && p.type === 'text').map(textPart).filter(Boolean).join('\n')
}

function toolResultText(part) {
  const state = part && part.state && typeof part.state === 'object' ? part.state : {}
  if (typeof state.output === 'string' && state.output) return state.output
  if (typeof state.error === 'string' && state.error) return state.error
  const content = state.content ?? part.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const text = content.map((item) => item && (item.text || item.type === 'text' ? textPart(item) : '')).filter(Boolean).join('\n')
    if (text) return text
  }
  if (state.input !== undefined) {
    try { return JSON.stringify(state) } catch { return '' }
  }
  return ''
}

/**
 * Incremental OpenCode→DSH event translator with persistent turn/step state.
 * Feed messages one at a time via push(); call finish() after the last one to
 * close the final turn. Materialization drives this in bounded chunks so a huge
 * session neither exceeds the memory ceiling nor loses all progress if the
 * process dies mid-import. Pure state machine: no DSH runtime or filesystem.
 */
export function createOpenCodeMessageTranslator({
  provider = 'acp-opencode',
  systemHead = 'This conversation was imported from OpenCode. OpenCode owns its runtime and context; this DSH session is its native mirror.',
} = {}) {
  let events = []
  let turn = 0
  let step = 0
  let open = false
  let stepHasAssistant = false
  let systemHeadInserted = false
  let eventTime = 0
  let idleAt = 0
  let pendingStartAt = 0
  const id = () => randomUUID()
  const timestamp = (value) => {
    const ms = Number(value)
    return Number.isFinite(ms) && ms > 0 ? ms : 0
  }

  const closeStep = () => {
    if (!open) return
    events.push(['step/end', { turn, step }, undefined, eventTime || undefined])
    open = false
    stepHasAssistant = false
  }
  const closeTurn = () => {
    if (turn === 0 || (!open && events.at(-1)?.[0] === 'turn/end')) return
    closeStep()
    if (events.at(-1)?.[0] !== 'turn/end') events.push(['turn/end', { turn, reason: 'completed' }, undefined, idleAt || eventTime || undefined])
  }
  const openStep = (nextStep) => {
    step = nextStep
    events.push(['step/start', { turn, step }, undefined, eventTime || undefined])
    open = true
    stepHasAssistant = false
    if (!systemHeadInserted) {
      systemHeadInserted = true
      events.push(['system/message', {
        turn,
        step,
        message: {
          role: 'system',
          content: [{ type: 'text', text: systemHead }],
          source: { kind: 'system-prompt', sections: [] },
          id: id(),
        },
      }, { surfaceOp: 'append' }, eventTime || undefined])
    }
  }
  const beginTurn = () => {
    turn += 1
    events.push(['turn/start', { turn }, undefined, pendingStartAt || eventTime || undefined])
    pendingStartAt = 0
    idleAt = 0
    step = 0
    open = false
    stepHasAssistant = false
  }
  function emit(message) {
    if (!message || typeof message !== 'object') return
    eventTime = timestamp(message.time?.created) || timestamp(message.time?.completed) || Date.now()
    if (message.type === 'user') {
      const text = userText(message)
      if (!text) return
      if (turn !== 0) closeTurn()
      beginTurn()
      openStep(1)
      events.push(['user/message', {
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: 'user' },
        id: id(),
      }, { surfaceOp: 'append' }, eventTime || undefined])
      return
    }
    if (message.type === 'synthetic') {
      if (turn === 0 || idleAt > 0) pendingStartAt = eventTime
      return
    }
    if (message.type === 'idle') {
      idleAt = eventTime
      return
    }
    if (message.type !== 'assistant') return
    // One OpenCode model/tool step maps to one native DSH step. Its assistant
    // text/tool-call blocks are followed immediately by that step's tool
    // events. Collapsing a whole turn into one message makes the UI place all
    // tool cards after the final step's text, which loses the real narrative.
    const blocks = []
    const tools = []
    for (const part of Array.isArray(message.content) ? message.content : []) {
      if (!part || typeof part !== 'object') continue
      if (part.type === 'text' || part.type === 'reasoning') {
        const value = textPart(part)
        if (value) blocks.push({ type: part.type, text: value })
      } else if (part.type === 'tool') {
        const state = part.state && typeof part.state === 'object' ? part.state : {}
        const callId = part.callID || part.callId || part.toolCallId || (typeof part.id === 'string' && part.id.startsWith('call') ? part.id : null) || ('call_' + id().replace(/-/g, '').slice(0, 24))
        const name = part.name || part.tool || 'tool'
        const input = state.input !== undefined ? state.input : (state.arguments !== undefined ? state.arguments : {})
        let args
        if (typeof input === 'string') args = input
        else { try { args = JSON.stringify(input) } catch { args = '{}' } }
        blocks.push({ type: 'tool-call', id: callId, name, arguments: args })
        tools.push({ callId, name, args, status: state.status || 'completed', text: toolResultText(part) })
      }
    }
    // Provider failures are often an assistant message with no content parts
    // and finish:'error' plus an error object. Preserve the failure as visible
    // transcript text so neither initial import nor external mirroring drops it
    // (otherwise the turn would look like a completed user-only turn).
    const failureText = openCodeFailureText(message)
    if (failureText) blocks.push({ type: 'text', text: failureText })
    if (blocks.length === 0) return
    if (turn === 0) beginTurn()
    if (!open) openStep(1)
    else if (stepHasAssistant) { closeStep(); openStep(step + 1) }
    const model = message.model && typeof message.model === 'object' ? message.model : {}
    const modelId = typeof model.id === 'string' && model.id ? model.id : 'unknown'
    events.push(['assistant/message', {
      turn,
      step,
      message: {
        role: 'assistant',
        content: blocks,
        source: { kind: 'model', provider, model: modelId },
        id: id(),
      },
      stream: [],
    }, { surfaceOp: 'append' }, timestamp(message.time?.completed) || eventTime || undefined])
    for (const tool of tools) {
      events.push(['tool/call', { turn, step, callId: tool.callId, name: tool.name, arguments: tool.args }, undefined, eventTime || undefined])
      events.push(['tool/result', {
        turn,
        step,
        message: {
          role: 'tool',
          id: id(),
          source: { kind: 'tool', callId: tool.callId },
          toolCallId: tool.callId,
          content: [{ type: 'text', text: tool.text || `(${tool.status})` }],
          ...(tool.status === 'error' ? { isError: true } : {}),
        },
      }, { surfaceOp: 'append' }, timestamp(message.time?.completed) || eventTime || undefined])
    }
    stepHasAssistant = true
  }

  return {
    /** Process one message; return the events it produced (possibly empty). */
    push(message) {
      events = []
      emit(message)
      return events
    },
    /** After the last message, close any open turn; return trailing events. */
    finish() {
      events = []
      if (turn !== 0) closeTurn()
      return events
    },
  }
}

/**
 * Translate chronological OpenCode v2 messages into DSH Session events.
 * Pure function: no DSH runtime or filesystem, suitable for unit tests.
 *
 * Event time (fourth tuple item) is the original OpenCode message timestamp;
 * writers feed it to appendNativeEventAt so batched/replayed turns retain
 * their real wall duration instead of all sharing the import-time clock.
 * @returns {Array<[string, object, object?, number?]>} [type, data, opts?, time?]
 */
export function translateOpenCodeMessages(messages, options = {}) {
  const translator = createOpenCodeMessageTranslator(options)
  const events = []
  for (const message of messages || []) {
    for (const event of translator.push(message)) events.push(event)
  }
  for (const event of translator.finish()) events.push(event)
  return events
}

/**
 * DSH stamps each appended event with Date.now() synchronously. Temporarily
 * pin that clock for one append so replayed/mirrored batches keep the source
 * timestamps (DSH's turn-duration UI subtracts turn.end.time - turn.start.time).
 */
export function appendNativeEventAt(session, type, data, opts, time) {
  const ms = Number(time)
  if (!Number.isFinite(ms) || ms <= 0) {
    if (opts === undefined) session.append(type, data)
    else session.append(type, data, opts)
    return
  }
  const original = Date.now
  Date.now = () => ms
  try {
    if (opts === undefined) session.append(type, data)
    else session.append(type, data, opts)
  } finally {
    Date.now = original
  }
}

/**
 * Materialize a native DSH Session and leave it resident so the sidebar keeps
 * its native session/created announcement. Returns the live Session; on any
 * failure the half-created session is detached/rolled back.
 */
export async function materializeNativeSession(ctx, {
  dshSessionId,
  messages,
  title,
  cwd,
  createdAt = Date.now(),
  provider = 'acp-opencode',
  model,
  titleService,
  headerMeta = null,
  descriptor = null,
}) {
  if (!ctx || !dshSessionId) throw new Error('materializeNativeSession requires ctx and dshSessionId')
  const translator = createOpenCodeMessageTranslator({ provider })
  let session = null
  let detach = null
  let appended = 0

  const ensureSession = async () => {
    if (session) return
    const data = await ctx.sessionData.create(dshSessionId, {
      ...(cwd ? { cwd } : {}),
      createdAt,
      ...(headerMeta && typeof headerMeta === 'object' ? headerMeta : {}),
    })
    session = ctx.sessions.prepare(data, { mode: 'create' })
    await data.flush()
    detach = ctx.sessions.enter(session)
    ctx.sessions.announce(session)
    // Let the persistence listener attach its live writer before events flow.
    await new Promise((resolve) => setTimeout(resolve, 300))
    if (descriptor && typeof descriptor === 'object') session.append('subagent/descriptor', descriptor)
  }
  const appendEvents = (events) => {
    for (const [type, payload, opts, time] of events) {
      appendNativeEventAt(session, type, payload, opts, time)
      appended += 1
    }
  }

  try {
    // Translate → append → flush in bounded chunks. A huge session (thousands
    // of messages) then keeps only one chunk of events live at a time instead
    // of the whole transcript, and every chunk is durable after its flush, so
    // a process death mid-materialization no longer strands a header-only log.
    const CHUNK_MESSAGES = 400
    const list = Array.isArray(messages) ? messages : []
    for (let i = 0; i < list.length; i += CHUNK_MESSAGES) {
      const chunk = []
      for (const message of list.slice(i, i + CHUNK_MESSAGES)) {
        for (const event of translator.push(message)) chunk.push(event)
      }
      if (chunk.length === 0) continue
      await ensureSession()
      appendEvents(chunk)
      await ctx.sessions.flush(session)
    }
    const tail = translator.finish()
    if (tail.length > 0) {
      await ensureSession()
      appendEvents(tail)
    }
    if (appended === 0) throw new Error('OpenCode session has no translatable messages')
    if (model && model.provider && model.model) {
      session.append('model/selection', {
        provider: model.provider,
        model: model.model,
        ...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}),
      })
    }
    const titles = titleService || ctx.sessionTitle
    if (title && titles && typeof titles.rename === 'function') {
      try { titles.rename(session, title) } catch { /* title is advisory */ }
    }
    await ctx.sessions.flush(session)
    return session
  } finally {
    // Release DSH SessionStore + persistence writer. A bridge-owned resident
    // Session blocks DSH's controller from resuming its Agent ("session
    // occupied"); the persisted native Session is the handoff artifact.
    if (detach) detach()
  }
}
