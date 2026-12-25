import test from 'node:test'
import assert from 'node:assert/strict'
import { appendNativeEventAt, translateOpenCodeMessages, materializeNativeSession } from '../../src/opencode/native-materialize.js'

const valid = (events) => {
  const firstSurface = events.findIndex(([, data, opts]) => opts && opts.surfaceOp === 'append')
  assert.equal(events[firstSurface][0], 'system/message')
  let turn = 0
  let openTurn = false
  let step = 0
  let openStep = false
  for (const [type, data] of events) {
    if (type === 'turn/start') { assert.equal(data.turn, ++turn); assert.equal(openTurn, false); openTurn = true; step = 0 }
    else if (type === 'turn/end') { assert.equal(openTurn, true); assert.equal(openStep, false); openTurn = false }
    else if (type === 'step/start') { assert.equal(openTurn, true); assert.equal(openStep, false); assert.equal(data.step, ++step); openStep = true }
    else if (type === 'step/end') { assert.equal(openStep, true); openStep = false }
    else if (type === 'system/message') { assert.equal(openStep, true); assert.equal(data.turn, turn); assert.equal(data.step, step) }
    else if (type === 'user/message' || type === 'assistant/message' || type === 'tool/result') { assert.equal(openStep, true) }
  }
  assert.equal(openTurn, false)
  assert.equal(openStep, false)
}

test('translates user/assistant/tool history into balanced turns with a protected system head', () => {
  const messages = [
    { type: 'user', text: '你好' },
    { type: 'assistant', model: { providerID: 'opencode', id: 'm1' }, content: [
      { type: 'reasoning', text: 'คิด' },
      { type: 'tool', id: 'call_1', name: 'read', state: { status: 'completed', input: { path: 'a.txt' }, output: 'file body' } },
    ] },
    { type: 'assistant', content: [{ type: 'text', text: '完成' }] },
    { type: 'idle' },
    { type: 'user', text: '第二个问题' },
    { type: 'assistant', content: [{ type: 'text', text: '回答' }] },
  ]
  const events = translateOpenCodeMessages(messages)
  valid(events)
  assert.deepEqual(events.filter(([t]) => t === 'turn/start').map(([, d]) => d.turn), [1, 2])
  assert.equal(events[0][0], 'turn/start')
  assert.equal(events[1][0], 'step/start')
  assert.equal(events[2][0], 'system/message')
  assert.deepEqual(events[2][1].message.source, { kind: 'system-prompt', sections: [] })
  assert.equal(events[3][0], 'user/message')
  const calls = events.filter(([t]) => t === 'tool/call')
  assert.equal(calls.length, 1)
  assert.equal(calls[0][1].name, 'read')
  assert.equal(events.filter(([t]) => t === 'tool/result').length, 1)
  // Each OpenCode model/tool step is its own native step so tool cards stay
  // between the intermediate assistant text and the later final text.
  const assistants = events.filter(([t]) => t === 'assistant/message')
  assert.equal(assistants.length, 3)
  assert.deepEqual(assistants[0][1].message.content.map((block) => block.type), ['reasoning', 'tool-call'])
  assert.equal(assistants[0][1].step, 1)
  assert.equal(assistants[1][1].step, 2)
  assert.deepEqual(assistants[1][1].message.content.map((block) => block.type), ['text'])
  assert.equal(events.filter(([t]) => t === 'system/message').length, 1)
  const last = events.at(-1)
  assert.equal(last[0], 'turn/end')
  assert.equal(last[1].turn, 2)
})

test('skips idle/synthetic and textless empty assistant messages', () => {
  const events = translateOpenCodeMessages([
    { type: 'user', text: 'u' },
    { type: 'assistant', content: [] },
    { type: 'idle' },
    { type: 'synthetic', content: [{ type: 'text', text: 'ignored' }] },
    { type: 'assistant', content: [{ type: 'text', text: 'ok' }] },
  ])
  valid(events)
  assert.equal(events.filter(([t]) => t === 'assistant/message').length, 1)
})

test('assistant-only history still gets a balanced turn and tool errors remain marked', () => {
  const events = translateOpenCodeMessages([
    { type: 'assistant', content: [{ type: 'tool', id: 'call_9', name: 'shell', state: { status: 'error', error: 'boom', input: { cmd: 'x' } } }] },
  ], { provider: 'acp-opencode' })
  valid(events)
  assert.equal(events[0][0], 'turn/start')
  assert.equal(events[2][0], 'system/message')
  const result = events.find(([t]) => t === 'tool/result')
  assert.equal(result[1].message.isError, true)
  assert.equal(result[1].message.content[0].text, 'boom')
  assert.equal(events.find(([t]) => t === 'assistant/message')[1].message.source.provider, 'acp-opencode')
})

test('textless error assistant is preserved as visible assistant error text', () => {
  const events = translateOpenCodeMessages([
    { type: 'user', text: 'hello' },
    { type: 'assistant', finish: 'error', content: [], error: { type: 'provider.free-limit', message: 'Free usage limit reached', status: 429 } },
    { type: 'idle', outcome: 'failed', error: { type: 'provider.free-limit', message: 'Free usage limit reached' } },
  ])
  valid(events)
  const assistant = events.find(([type]) => type === 'assistant/message')
  assert.ok(assistant)
  const text = assistant[1].message.content[0].text
  assert.match(text, /OpenCode 免费模型额度已用完（HTTP 429）/)
  assert.match(text, /今日免费消息已用完/)
  assert.match(text, /\/connect/)
  assert.equal(events.at(-1)[0], 'turn/end')
  assert.equal(events.at(-1)[1].turn, 1)
})

test('batched replay keeps OpenCode timestamps so DSH turn duration reflects real elapsed time', () => {
  const events = translateOpenCodeMessages([
    { id: 'u', type: 'user', time: { created: 10_000 }, text: '生成片子' },
    { id: 'a', type: 'assistant', finish: 'stop', time: { created: 11_000, completed: 55_000 }, content: [{ type: 'text', text: '完成' }] },
    { id: 'i', type: 'idle', outcome: 'succeeded', time: { created: 56_000 } },
  ])
  const start = events.find(([type]) => type === 'turn/start')
  const end = events.find(([type]) => type === 'turn/end')
  assert.equal(start[3], 10_000)
  assert.equal(end[3], 56_000)
  assert.ok(end[3] - start[3] > 1000)

  const appended = []
  const session = { append(...args) { appended.push({ type: args[0], time: Date.now() }) } }
  for (const [type, data, opts, time] of events) appendNativeEventAt(session, type, data, opts, time)
  const persistedStart = appended.find((event) => event.type === 'turn/start')
  const persistedEnd = appended.find((event) => event.type === 'turn/end')
  assert.equal(persistedStart.time, 10_000)
  assert.equal(persistedEnd.time, 56_000)
  assert.ok(Date.now() > 1_000_000_000_000, 'global clock is restored after synchronous timed appends')
})

// --- materializeNativeSession: chunked driver over the incremental translator ---

const mockNativeCtx = () => {
  const appended = []
  const calls = { create: 0, prepare: 0, enter: 0, announce: 0, sessionsFlush: 0, dataFlush: 0, detach: 0 }
  const session = { append(type, data, opts) { appended.push({ type, data, opts }) } }
  const ctx = {
    sessionData: {
      async create() { calls.create += 1; return { async flush() { calls.dataFlush += 1 } } },
    },
    sessions: {
      prepare() { calls.prepare += 1; return session },
      enter() { calls.enter += 1; return () => { calls.detach += 1 } },
      announce() { calls.announce += 1 },
      async flush() { calls.sessionsFlush += 1 },
    },
  }
  return { ctx, appended, calls }
}

test('materializeNativeSession appends exactly the translated event stream and releases the resident session', async () => {
  const messages = [
    { type: 'user', text: '你好', time: { created: 1000 } },
    { type: 'assistant', content: [{ type: 'text', text: 'hi' }], time: { created: 2000, completed: 2500 } },
    { type: 'idle', time: { created: 3000 } },
    { type: 'user', text: 'again', time: { created: 4000 } },
    { type: 'assistant', content: [{ type: 'text', text: 'ok' }], time: { created: 5000, completed: 5500 } },
  ]
  const expected = translateOpenCodeMessages(messages).map(([type]) => type)
  const { ctx, appended, calls } = mockNativeCtx()
  await materializeNativeSession(ctx, { dshSessionId: 'dsh-x', messages })
  assert.deepEqual(appended.map((event) => event.type), expected)
  valid(appended.map(({ type, data, opts }) => [type, data, opts]))
  assert.equal(calls.create, 1)
  assert.equal(calls.dataFlush, 1)
  assert.equal(calls.enter, 1)
  assert.equal(calls.announce, 1)
  assert.equal(calls.detach, 1)
})

test('materializeNativeSession flushes in bounded chunks without losing or reordering events', async () => {
  // 450 user messages span more than one CHUNK_MESSAGES (400) chunk, so a
  // single-shot materialization would flush once while the chunked driver
  // flushes per chunk. The full event stream must still come out intact.
  const messages = Array.from({ length: 450 }, (_, i) => ({ type: 'user', text: `msg ${i}`, time: { created: 1000 + i } }))
  const expected = translateOpenCodeMessages(messages).map(([type]) => type)
  const { ctx, appended, calls } = mockNativeCtx()
  await materializeNativeSession(ctx, { dshSessionId: 'dsh-big', messages })
  assert.deepEqual(appended.map((event) => event.type), expected)
  assert.ok(calls.sessionsFlush >= 2, `expected chunked flushing, got ${calls.sessionsFlush}`)
  assert.equal(calls.create, 1)
})

test('materializeNativeSession creates no header when there is nothing to translate', async () => {
  const { ctx, calls } = mockNativeCtx()
  await assert.rejects(() => materializeNativeSession(ctx, { dshSessionId: 'dsh-empty', messages: [] }), /no translatable messages/)
  assert.equal(calls.create, 0)
  assert.equal(calls.enter, 0)

  const idle = mockNativeCtx()
  await assert.rejects(() => materializeNativeSession(idle.ctx, { dshSessionId: 'dsh-idle', messages: [{ type: 'idle' }, { type: 'synthetic' }] }), /no translatable messages/)
  assert.equal(idle.calls.create, 0)
})
