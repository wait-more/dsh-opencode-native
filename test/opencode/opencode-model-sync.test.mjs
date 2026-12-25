import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createMirrorWorker,
  openCodeModelToDshValue,
  dshSelectionToOpenCodeModel,
  latestOpenCodeModelFromMessages,
} from '../../src/opencode/mirror-worker.js'
import { loadSessionMap, saveSessionMap } from '../../src/opencode/session-map.js'

// --- pure converters: OpenCode model reference <-> DSH projection value ---

test('openCodeModelToDshValue renders providerID/id pairs and defaults the provider', () => {
  assert.equal(openCodeModelToDshValue({ providerID: 'opencode', id: 'mimo' }), 'opencode/mimo')
  assert.equal(openCodeModelToDshValue({ id: 'mimo' }), 'opencode/mimo', 'missing providerID defaults to opencode')
  assert.equal(openCodeModelToDshValue({ providerID: 'openrouter', id: 'openrouter/free' }), 'openrouter/openrouter/free', 'double-prefix ids survive verbatim')
  assert.equal(openCodeModelToDshValue({ providerID: '  ', id: ' x ' }), 'opencode/x', 'blank provider falls back; id trimmed')
  assert.equal(openCodeModelToDshValue(null), '')
  assert.equal(openCodeModelToDshValue({ id: '' }), '')
  assert.equal(openCodeModelToDshValue({ providerID: 'opencode' }), '')
})

test('dshSelectionToOpenCodeModel splits on the first slash and only accepts the acp-opencode route', () => {
  assert.deepEqual(dshSelectionToOpenCodeModel({ provider: 'acp-opencode', model: 'opencode/mimo' }), { providerID: 'opencode', id: 'mimo' })
  assert.deepEqual(
    dshSelectionToOpenCodeModel({ provider: 'acp-opencode', model: 'openrouter/openrouter/free' }),
    { providerID: 'openrouter', id: 'openrouter/free' },
    'first-slash split recovers OpenCode double-prefix ids',
  )
  assert.equal(dshSelectionToOpenCodeModel({ provider: 'opencode', model: 'openrouter/free' }), null, 'non-acp routes are not pushed to OpenCode')
  assert.equal(dshSelectionToOpenCodeModel({ provider: 'acp-opencode', model: 'nosep' }), null)
  assert.equal(dshSelectionToOpenCodeModel({ provider: 'acp-opencode', model: 'opencode/' }), null)
  assert.equal(dshSelectionToOpenCodeModel(null), null)
  assert.equal(dshSelectionToOpenCodeModel({ provider: 'acp-opencode', model: 'opencode/mimo' }).id, 'mimo', 'round-trips openCodeModelToDshValue')
})

test('latestOpenCodeModelFromMessages prefers model-switched records and settled assistant replies', () => {
  assert.equal(latestOpenCodeModelFromMessages([]), null)
  assert.equal(latestOpenCodeModelFromMessages(null), null)
  const switched = { id: 'm2', type: 'model-switched', model: { providerID: 'opencode', id: 'mimo' } }
  const settledAssistant = { id: 'm3', type: 'assistant', model: { providerID: 'openrouter', id: 'x/y' }, finish: 'end' }
  const streamingAssistant = { id: 'm4', type: 'assistant', model: { providerID: 'p', id: 'q' }, time: { created: 1 } }
  assert.deepEqual(latestOpenCodeModelFromMessages([switched]), switched.model)
  assert.deepEqual(latestOpenCodeModelFromMessages([settledAssistant]), settledAssistant.model)
  assert.deepEqual(latestOpenCodeModelFromMessages([streamingAssistant]), null, 'a streaming assistant is not a verdict yet')
  assert.deepEqual(
    latestOpenCodeModelFromMessages([switched, settledAssistant, streamingAssistant]),
    settledAssistant.model,
    'the last authoritative model in the batch wins',
  )
  assert.deepEqual(
    latestOpenCodeModelFromMessages([{ id: 'm1', type: 'idle' }, switched, { id: 'm5', type: 'idle' }]),
    switched.model,
    'non-model messages do not clear the verdict',
  )
})

// --- integration helpers: controllable event source + live-session mock ---

const OC = 'ses_ms'
const DSH = 'dsh-ms'

async function withWorker(t, { mappingExtra = {}, onModelEvent = null, recent = null } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-model-sync-'))
  const env = { ...process.env, DSH_HOME: dir }
  const modelAppends = []
  const pushes = []
  let sessionEventListener = null
  let messages = recent || [{ id: 'm1', type: 'idle', time: { created: 10 } }]
  const liveSession = {
    id: DSH,
    snapshotEvents: () => [],
    append: (type, data) => {
      modelAppends.push({ type, data })
      if (onModelEvent && type === 'model/selection' && sessionEventListener) {
        // A live DSH session dispatches session/event synchronously on append.
        sessionEventListener(liveSession, { type, data })
      }
    },
  }
  const ctx = {
    logger: { info() {}, warn() {} },
    sessions: {
      get: (id) => (id === DSH ? liveSession : undefined),
      flush: async () => {},
    },
    on: (name, listener) => {
      if (name === 'session/event') {
        sessionEventListener = listener
        return () => { sessionEventListener = null }
      }
      return () => {}
    },
  }
  const client = {
    async getRecentMessages() { return messages },
    async setSessionModel(id, model) { pushes.push({ id, model }) },
  }
  const queue = []
  let notify = null
  const push = (event) => { queue.push(event); if (notify) { const fn = notify; notify = null; fn() } }
  async function* eventSource({ signal } = {}) {
    for (;;) {
      if (signal?.aborted) return
      while (queue.length === 0) {
        if (signal?.aborted) return
        await new Promise((resolve) => {
          notify = resolve
          signal?.addEventListener?.('abort', () => { if (notify === resolve) notify = null; resolve() }, { once: true })
        })
        notify = null
      }
      yield queue.shift()
    }
  }
  await saveSessionMap(new Map([[OC, {
    openCodeSessionId: OC,
    dshSessionId: DSH,
    agentId: 'opencode',
    cwd: 'C:\\w',
    status: 'active',
    lastMirroredMessageId: 'm1',
    ...mappingExtra,
  }]]), undefined, env)
  const worker = createMirrorWorker({
    ctx,
    env,
    client,
    eventSource,
    intervalMs: 100000,
    eventSyncDebounceMs: 5,
    eventRetryMs: 50,
  })
  t.after(async () => {
    await worker.stopAndWait().catch(() => {})
    await rm(dir, { recursive: true, force: true })
  })
  worker.start()
  // Let the startup reconcile tick settle before pushing anything.
  await new Promise((r) => setTimeout(r, 80))
  return { worker, env, push, modelAppends, pushes, setMessages: (next) => { messages = next }, getListener: () => sessionEventListener }
}

async function waitFor(check, deadlineMs = 3000) {
  const deadline = Date.now() + deadlineMs
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await new Promise((r) => setTimeout(r, 10))
  }
  return null
}

// --- Phase 1: an OpenCode model switch projects into the DSH session ---

test('session.model.selected appends the model/selection projection and persists the agreement', async (t) => {
  const h = await withWorker(t)
  assert.equal(h.modelAppends.length, 0, 'startup tick found no model change')

  h.push({
    type: 'session.model.selected',
    sessionID: OC,
    payload: { type: 'session.model.selected', data: { sessionID: OC, model: { id: 'mimo', providerID: 'opencode' }, previous: { id: 'old', providerID: 'opencode' } } },
  })

  const persisted = await waitFor(async () => (await loadSessionMap(undefined, h.env)).get(OC)?.mirrorModel)
  assert.equal(persisted, 'opencode/mimo', 'mapping.mirrorModel records the agreed value')
  assert.deepEqual(h.modelAppends, [{ type: 'model/selection', data: { provider: 'acp-opencode', model: 'opencode/mimo' } }])
})

test('a model switch matching mapping.mirrorModel appends nothing', async (t) => {
  const h = await withWorker(t, { mappingExtra: { mirrorModel: 'opencode/mimo' } })
  h.push({
    type: 'session.model.selected',
    sessionID: OC,
    payload: { type: 'session.model.selected', data: { sessionID: OC, model: { id: 'mimo', providerID: 'opencode' } } },
  })
  await new Promise((r) => setTimeout(r, 150))
  assert.equal(h.modelAppends.length, 0, 'agreement already recorded; nothing to project')
  assert.equal((await loadSessionMap(undefined, h.env)).get(OC).mirrorModel, 'opencode/mimo')
})

test('a legacy mapping seeds from the projection instead of appending a redundant selection', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-model-seed-'))
  const env = { ...process.env, DSH_HOME: dir }
  const modelAppends = []
  const liveSession = {
    id: DSH,
    snapshotEvents: () => [{ type: 'model/selection', data: { provider: 'acp-opencode', model: 'opencode/mimo' } }],
    append: (type, data) => { modelAppends.push({ type, data }) },
  }
  await saveSessionMap(new Map([[OC, { openCodeSessionId: OC, dshSessionId: DSH, agentId: 'opencode', cwd: 'C:\\w', status: 'active', lastMirroredMessageId: 'm1' }]]), undefined, env)
  const queue = []
  let notify = null
  const push = (event) => { queue.push(event); if (notify) { const fn = notify; notify = null; fn() } }
  async function* eventSource({ signal } = {}) {
    for (;;) {
      if (signal?.aborted) return
      while (queue.length === 0) {
        if (signal?.aborted) return
        await new Promise((resolve) => { notify = resolve; signal?.addEventListener?.('abort', () => { if (notify === resolve) notify = null; resolve() }, { once: true }) })
        notify = null
      }
      yield queue.shift()
    }
  }
  const worker = createMirrorWorker({
    ctx: { logger: { info() {}, warn() {} }, sessions: { get: (id) => (id === DSH ? liveSession : undefined), flush: async () => {} } },
    env,
    client: { async getRecentMessages() { return [{ id: 'm1', type: 'idle', time: { created: 10 } }] } },
    eventSource,
    intervalMs: 100000,
    eventSyncDebounceMs: 5,
    eventRetryMs: 50,
  })
  t.after(async () => { await worker.stopAndWait().catch(() => {}); await rm(dir, { recursive: true, force: true }) })
  worker.start()
  await new Promise((r) => setTimeout(r, 80))
  push({ type: 'session.model.selected', sessionID: OC, payload: { type: 'session.model.selected', data: { sessionID: OC, model: { id: 'mimo', providerID: 'opencode' } } } })
  const persisted = await waitFor(async () => (await loadSessionMap(undefined, env)).get(OC)?.mirrorModel)
  assert.equal(persisted, 'opencode/mimo', 'seeded agreement persisted')
  assert.equal(modelAppends.length, 0, 'projection already correct; no redundant append')
})

test('a settled model-switched message batch converges the projection (event backstop)', async (t) => {
  const h = await withWorker(t)
  h.setMessages([
    { id: 'm3', type: 'idle', time: { created: 30 } },
    { id: 'm2', type: 'model-switched', model: { id: 'mimo', providerID: 'opencode' }, time: { created: 20 } },
    { id: 'm1', type: 'idle', time: { created: 10 } },
  ])
  // A generic sync trigger: the model arrives with the mirrored batch, not via
  // the dedicated model event (simulating a missed SSE frame).
  h.push({ type: 'session.execution.succeeded', sessionID: OC, payload: { type: 'session.execution.succeeded', data: { sessionID: OC } } })
  const persisted = await waitFor(async () => (await loadSessionMap(undefined, h.env)).get(OC)?.mirrorModel)
  assert.equal(persisted, 'opencode/mimo', 'message-flow backstop projected the model-switched record')
  assert.deepEqual(h.modelAppends, [{ type: 'model/selection', data: { provider: 'acp-opencode', model: 'opencode/mimo' } }])
})

// --- Phase 2: a DSH-side selection is pushed back to OpenCode ---

test('a DSH model/selection event pushes the model to OpenCode and records the agreement', async (t) => {
  const h = await withWorker(t, { mappingExtra: { mirrorModel: 'opencode/mimo' } })
  const listener = h.getListener()
  assert.equal(typeof listener, 'function', 'worker registered the session/event listener')
  listener({ id: DSH }, { type: 'model/selection', data: { provider: 'acp-opencode', model: 'openrouter/openrouter/free' } })

  const pushed = await waitFor(() => (h.pushes.length > 0 ? h.pushes[0] : null))
  assert.deepEqual(pushed, { id: OC, model: { providerID: 'openrouter', id: 'openrouter/free' } })
  const persisted = await waitFor(async () => (await loadSessionMap(undefined, h.env)).get(OC)?.mirrorModel)
  assert.equal(persisted, 'openrouter/openrouter/free')
})

test('the mirror suppresses the echo of its own projection writes', async (t) => {
  // onModelEvent replays the DSH session/event dispatch: a live-session append
  // fires the listener synchronously, before mapping.mirrorModel is updated.
  const h = await withWorker(t, { onModelEvent: true })
  h.push({ type: 'session.model.selected', sessionID: OC, payload: { type: 'session.model.selected', data: { sessionID: OC, model: { id: 'mimo', providerID: 'opencode' } } } })
  const persisted = await waitFor(async () => (await loadSessionMap(undefined, h.env)).get(OC)?.mirrorModel)
  assert.equal(persisted, 'opencode/mimo')
  await new Promise((r) => setTimeout(r, 150))
  assert.equal(h.pushes.length, 0, 'the projection write was not pushed back to OpenCode')
  assert.equal(h.modelAppends.length, 1, 'exactly one projection append')
})

test('the listener ignores unmapped sessions, foreign routes, and non-model events', async (t) => {
  const h = await withWorker(t, { mappingExtra: { mirrorModel: 'opencode/mimo' } })
  const listener = h.getListener()
  listener({ id: 'dsh-unknown' }, { type: 'model/selection', data: { provider: 'acp-opencode', model: 'opencode/other' } })
  listener({ id: DSH }, { type: 'turn/start', data: { turn: 1 } })
  listener({ id: DSH }, { type: 'model/selection', data: { provider: 'some-other-route', model: 'x/y' } })
  await new Promise((r) => setTimeout(r, 150))
  assert.equal(h.pushes.length, 0, 'none of the ignored events reached OpenCode')
})

test('stop() unregisters the session/event listener', async (t) => {
  const h = await withWorker(t)
  assert.equal(typeof h.getListener(), 'function')
  await h.worker.stopAndWait()
  assert.equal(h.getListener(), null, 'listener removed on stop')
})