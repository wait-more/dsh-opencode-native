import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveOpenCodeModel, runOpenCodeOriginalTurn } from '../../src/opencode/execution.js'
import { seedVariantCatalog } from '../../src/opencode/model-variants.js'

const response = (body) => ({ ok: true, status: 200, async text() { return JSON.stringify(body) } })

test('resolveOpenCodeModel preserves model when unchanged and splits provider/model correctly', () => {
  const current = { providerID: 'opencode', id: 'subq-savant-1.4-free', variant: 'max' }
  assert.equal(resolveOpenCodeModel('subq-savant-1.4-free', current), null)
  assert.equal(resolveOpenCodeModel('opencode/subq-savant-1.4-free', current), null)
  assert.deepEqual(resolveOpenCodeModel('mimo-v2.6-flash-free', current), { providerID: 'opencode', id: 'mimo-v2.6-flash-free' })
  assert.deepEqual(resolveOpenCodeModel('openrouter/anthropic/claude-sonnet', current), { providerID: 'openrouter', id: 'anthropic/claude-sonnet' })
})

test('original-server transport posts real prompt to same session and streams tool/text progress', async () => {
  const oldIdle = { id: 'oldIdle', type: 'idle', time: { created: 1 } }
  const user = { id: 'u1', type: 'user', time: { created: 100 }, text: '实际正文' }
  const toolStep = { id: 'a1', type: 'assistant', time: { created: 101, completed: 102 }, finish: 'tool-calls', content: [
    { type: 'reasoning', text: '先检查文件' },
    { type: 'tool', id: 'call_1', name: 'shell', state: { status: 'completed', input: { command: 'echo hi' }, content: [{ type: 'text', text: 'hi' }] } },
  ] }
  const finalStep = { id: 'a2', type: 'assistant', time: { created: 103, completed: 104 }, finish: 'stop', content: [{ type: 'text', text: '已经改好。' }] }
  const finished = { id: 'done', type: 'idle', time: { created: 105 }, outcome: 'succeeded' }
  let messages = [oldIdle]
  const calls = []
  const fakeFetch = async (url, options = {}) => {
    const path = new URL(url).pathname
    calls.push({ method: options.method ?? 'GET', path, body: options.body ? JSON.parse(options.body) : null })
    if (path.endsWith('/model')) return response(null)
    if (path.endsWith('/message')) return response({ data: messages })
    if (path.endsWith('/prompt')) return response({ data: user })
    if (/\/api\/session\/ses_test$/.test(path)) return response({ data: { id: 'ses_test', model: { providerID: 'opencode', id: 'subq-savant-1.4-free', variant: 'max' } } })
    throw new Error('unexpected ' + options.method + ' ' + path)
  }
  const updates = []
  const resultPromise = runOpenCodeOriginalTurn({ ocSessionId: 'ses_test', promptText: '实际正文', model: 'opencode/mimo-v2.6-flash-free', sink: (u) => updates.push(u), pollMs: 1 }, {
    fetch: fakeFetch, readService: async () => ({ url: 'http://127.0.0.1:1', password: 'p' }),
  })
  await new Promise((resolve) => setTimeout(resolve, 8))
  messages = [toolStep, user, oldIdle]
  await new Promise((resolve) => setTimeout(resolve, 8))
  messages = [finished, finalStep, toolStep, user, oldIdle]
  const result = await resultPromise
  assert.equal(result.outcome.stopReason, 'end_turn')
  assert.deepEqual(calls.find((c) => c.path.endsWith('/prompt')).body, { text: '实际正文' })
  assert.deepEqual(calls.find((c) => c.path.endsWith('/model')).body, { model: { providerID: 'opencode', id: 'mimo-v2.6-flash-free' } })
  assert.ok(calls.every((c) => c.path.includes('ses_test')))
  assert.ok(updates.some((u) => u.sessionUpdate === 'agent_thought_chunk' && u.content.text.includes('先检查')))
  assert.ok(updates.some((u) => u.sessionUpdate === 'tool_call' && u.toolCallId === 'call_1' && u.status === 'completed'))
  assert.ok(updates.some((u) => u.sessionUpdate === 'agent_message_chunk' && u.content.text === '已经改好。'))
})

test('live SSE deltas and tool lifecycle reach the DSH sink before the final idle poll', async () => {
  const oldIdle = { id: 'oldIdle', type: 'idle', time: { created: 1 } }
  const user = { id: 'u-live', type: 'user', time: { created: 100 }, text: '检查文件' }
  const finalStep = { id: 'a-live', type: 'assistant', time: { created: 101, completed: 190 }, finish: 'stop', content: [{ type: 'text', text: 'OK' }] }
  const finished = { id: 'idle-live', type: 'idle', time: { created: 200 }, outcome: 'succeeded' }
  let messages = [oldIdle]
  const fakeFetch = async (url, options = {}) => {
    const path = new URL(url).pathname
    if (path.endsWith('/message')) return response({ data: messages })
    if (path.endsWith('/prompt')) return response({ data: user })
    if (/\/api\/session\/ses_live$/.test(path)) return response({ data: { id: 'ses_live', model: { providerID: 'opencode', id: 'free' } } })
    throw new Error('unexpected ' + options.method + ' ' + path)
  }
  const updates = []
  let liveReady = false
  async function* eventSource({ onReady, types }) {
    assert.ok(Array.isArray(types) && types.includes('session.tool.called') && types.includes('session.text.delta'))
    onReady()
    liveReady = true
    yield { type: 'session.text.delta', sessionID: 'ses_live', payload: { data: { assistantMessageID: 'a-live', delta: 'O' } } }
    yield { type: 'session.text.delta', sessionID: 'ses_other', payload: { data: { assistantMessageID: 'other', delta: 'NOISE' } } }
    yield { type: 'session.tool.called', sessionID: 'ses_live', payload: { data: { assistantMessageID: 'a-live', id: 'call_live', native: { function: { name: 'shell' } } } } }
    yield { type: 'session.tool.progress', sessionID: 'ses_live', payload: { data: { assistantMessageID: 'a-live', id: 'call_live', metadata: {} } } }
    yield { type: 'session.text.delta', sessionID: 'ses_live', payload: { data: { assistantMessageID: 'a-live', delta: 'K' } } }
    yield { type: 'session.tool.success', sessionID: 'ses_live', payload: { data: { assistantMessageID: 'a-live', id: 'call_live', content: [] } } }
    messages = [finished, finalStep, user, oldIdle]
  }
  const result = await runOpenCodeOriginalTurn({ ocSessionId: 'ses_live', promptText: '检查文件', sink: (u) => updates.push(u), pollMs: 2 }, {
    fetch: fakeFetch, eventSource,
    readService: async () => ({ url: 'http://127.0.0.1:1', password: 'p' }),
  })
  assert.equal(result.outcome.stopReason, 'end_turn')
  assert.equal(result.lastMessageId, 'idle-live')
  assert.equal(liveReady, true)
  assert.equal(updates.filter((u) => u.sessionUpdate === 'agent_message_chunk').map((u) => u.content.text).join(''), 'OK')
  assert.deepEqual(updates.filter((u) => u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update').map((u) => [u.sessionUpdate, u.toolCallId, u.title, u.status]), [
    ['tool_call', 'call_live', 'shell', 'pending'],
    ['tool_call_update', 'call_live', undefined, 'running'],
    ['tool_call_update', 'call_live', undefined, 'completed'],
  ])
})

test('transport omits background text hints at first idle and returns exact idle cursor for later wake', async () => {
  const oldIdle = { id: 'oldIdle', type: 'idle', time: { created: 1 } }
  const user = { id: 'u-bg', type: 'user', time: { created: 100 }, text: '生成片子' }
  const bgStep = { id: 'bg-step', type: 'assistant', finish: 'tool-calls', time: { created: 101, completed: 102 }, content: [{
    type: 'tool', id: 'call_bg', name: 'shell', state: { status: 'completed', input: { background: true, command: 'produce.py' }, metadata: { status: 'running', shellID: 'sh_bg1' }, content: [{ type: 'text', text: 'Command moved to the background (shell ID: sh_bg1).' }] },
  }] }
  const finalText = { id: 'a-bg-final', type: 'assistant', finish: 'stop', time: { created: 103, completed: 104 }, content: [{ type: 'text', text: '出片后验收。' }] }
  const firstIdle = { id: 'idle-bg-first', type: 'idle', outcome: 'succeeded', time: { created: 105 } }
  const messages = [firstIdle, finalText, bgStep, user, oldIdle]
  const calls = []
  let prompted = false
  const fakeFetch = async (url, options = {}) => {
    const path = new URL(url).pathname
    calls.push({ method: options.method ?? 'GET', path, body: options.body ? JSON.parse(options.body) : null })
    if (path.endsWith('/message')) return response({ data: prompted ? messages : [oldIdle] })
    if (path.endsWith('/prompt')) { prompted = true; return response({ data: user }) }
    if (/\/api\/session\/ses_bg$/.test(path)) return response({ data: { id: 'ses_bg', model: { providerID: 'opencode', id: 'subq-savant-1.4-free', variant: 'max' } } })
    throw new Error('unexpected ' + path)
  }
  const updates = []
  const result = await runOpenCodeOriginalTurn({ ocSessionId: 'ses_bg', promptText: '生成片子', model: 'opencode/subq-savant-1.4-free', sink: (u) => updates.push(u), pollMs: 1 }, {
    fetch: fakeFetch, readService: async () => ({ url: 'http://127.0.0.1:1', password: 'p' }),
  })
  assert.equal(result.outcome.stopReason, 'end_turn')
  assert.equal(result.lastMessageId, 'idle-bg-first')
  assert.ok(!calls.some((c) => c.path.endsWith('/model')))
  const finalChunk = updates.filter((u) => u.sessionUpdate === 'agent_message_chunk').map((u) => u.content.text).join('')
  assert.match(finalChunk, /出片后验收。/)
  assert.doesNotMatch(finalChunk, /后台任务运行中|⏳/)
})

test('provider quota failure is shown as a normal assistant notice, not an ACP protocol error', async () => {
  const oldIdle = { id: 'oldIdle', type: 'idle', time: { created: 1 } }
  const user = { id: 'u-limit', type: 'user', time: { created: 100 }, text: '测试消息' }
  const failure = { type: 'provider.free-limit', message: 'Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.', status: 429 }
  const assistant = { id: 'a-limit', type: 'assistant', finish: 'error', time: { created: 101, completed: 102 }, content: [], error: failure, model: { providerID: 'opencode', id: 'subq-savant-1.4-free' } }
  const failedIdle = { id: 'idle-limit', type: 'idle', outcome: 'failed', error: failure, time: { created: 103 } }
  let messages = [oldIdle]
  let prompted = false
  const fakeFetch = async (url, options = {}) => {
    const path = new URL(url).pathname
    if (path.endsWith('/message')) return response({ data: messages })
    if (path.endsWith('/prompt')) { prompted = true; messages = [assistant, user, oldIdle]; return response({ data: user }) }
    if (/\/api\/session\/ses_limit$/.test(path)) return response({ data: { id: 'ses_limit', model: { providerID: 'opencode', id: 'subq-savant-1.4-free' } } })
    throw new Error('unexpected ' + path)
  }
  const updates = []
  const timer = setInterval(() => { if (prompted) messages = [failedIdle, assistant, user, oldIdle] }, 1)
  try {
    const result = await runOpenCodeOriginalTurn({ ocSessionId: 'ses_limit', promptText: '测试消息', model: 'opencode/subq-savant-1.4-free', sink: (u) => updates.push(u), pollMs: 2 }, {
      fetch: fakeFetch, readService: async () => ({ url: 'http://127.0.0.1:1', password: 'p' }),
    })
    assert.equal(result.outcome.stopReason, 'end_turn')
    assert.equal(result.providerFailure, true)
    assert.equal(result.lastMessageId, 'idle-limit')
    const visible = updates.filter((u) => u.sessionUpdate === 'agent_message_chunk').map((u) => u.content.text).join('')
    assert.match(visible, /OpenCode 免费模型额度已用完/)
    assert.match(visible, /今日免费消息已用完/)
    assert.match(visible, /\/connect/)
    assert.doesNotMatch(visible, /ACP_PROMPT_FAILED/)
  } finally { clearInterval(timer) }
})

test('resolveOpenCodeModel carries only catalog-declared effort variants', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-exec-effort-'))
  const coldDir = await mkdtemp(join(tmpdir(), 'oc-native-exec-cold-'))
  t.after(async () => {
    await rm(dir, { recursive: true, force: true })
    await rm(coldDir, { recursive: true, force: true })
  })
  const env = { DSH_HOME: dir }
  await seedVariantCatalog([
    { providerID: 'opencode', id: 'mimo', variants: [{ id: 'low' }, { id: 'high' }] },
    { providerID: 'opencode', id: 'mimo2', variants: [{ id: 'high' }] },
  ], { env, persist: false })
  const current = { providerID: 'opencode', id: 'mimo', variant: 'high' }
  assert.deepEqual(
    resolveOpenCodeModel('opencode/mimo', current, 'low', env),
    { providerID: 'opencode', id: 'mimo', variant: 'low' },
    'a declared different effort updates the session',
  )
  assert.equal(resolveOpenCodeModel('opencode/mimo', current, 'high', env), null, 'the same effort changes nothing')
  assert.equal(resolveOpenCodeModel('opencode/mimo', current, 'bogus', env), null, 'an undeclared effort never touches the session')
  assert.equal(resolveOpenCodeModel('opencode/mimo', current), null, 'no effort: unchanged behavior')
  assert.deepEqual(
    resolveOpenCodeModel('opencode/mimo2', current, 'high', env),
    { providerID: 'opencode', id: 'mimo2', variant: 'high' },
    'a model switch carries the declared effort',
  )
  assert.deepEqual(
    resolveOpenCodeModel('opencode/other', current, 'high', env),
    { providerID: 'opencode', id: 'other' },
    'an unknown model gets no variant',
  )
  assert.equal(
    resolveOpenCodeModel('opencode/mimo', current, 'high', { DSH_HOME: coldDir }),
    null,
    'a cold catalog never forwards an effort on the same model',
  )
  assert.deepEqual(
    resolveOpenCodeModel('opencode/mimo2', current, 'high', { DSH_HOME: coldDir }),
    { providerID: 'opencode', id: 'mimo2' },
    'a cold catalog switches models without a variant',
  )
})

test('original-server transport posts the declared effort variant with a same-model switch', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-exec-xport-'))
  t.after(async () => { await rm(dir, { recursive: true, force: true }) })
  const env = { DSH_HOME: dir }
  await seedVariantCatalog([{ providerID: 'opencode', id: 'mimo', variants: [{ id: 'low' }, { id: 'high' }] }], { env, persist: false })
  const oldIdle = { id: 'oldIdle', type: 'idle', time: { created: 1 } }
  const finalStep = { id: 'a2', type: 'assistant', time: { created: 103, completed: 104 }, finish: 'stop', content: [{ type: 'text', text: 'ok' }] }
  const finished = { id: 'done', type: 'idle', time: { created: 105 }, outcome: 'succeeded' }
  let messages = [oldIdle]
  const calls = []
  const fakeFetch = async (url, options = {}) => {
    const path = new URL(url).pathname
    calls.push({ method: options.method ?? 'GET', path, body: options.body ? JSON.parse(options.body) : null })
    if (path.endsWith('/model')) return response(null)
    if (path.endsWith('/message')) return response({ data: messages })
    if (path.endsWith('/prompt')) return response({ data: { id: 'u1', type: 'user', time: { created: 100 }, text: 'go' } })
    if (/\/api\/session\/ses_effort$/.test(path)) return response({ data: { id: 'ses_effort', model: { providerID: 'opencode', id: 'mimo', variant: 'high' } } })
    throw new Error('unexpected ' + options.method + ' ' + path)
  }
  const resultPromise = runOpenCodeOriginalTurn({ ocSessionId: 'ses_effort', promptText: 'go', model: 'opencode/mimo', reasoningEffort: 'low', sink: () => {}, pollMs: 1 }, {
    fetch: fakeFetch,
    readService: async () => ({ url: 'http://127.0.0.1:1', password: 'p' }),
    env,
  })
  await new Promise((resolve) => setTimeout(resolve, 8))
  messages = [finished, finalStep, oldIdle]
  const result = await resultPromise
  assert.equal(result.outcome.stopReason, 'end_turn')
  assert.deepEqual(calls.find((c) => c.path.endsWith('/model')).body, { model: { providerID: 'opencode', id: 'mimo', variant: 'low' } })
})
