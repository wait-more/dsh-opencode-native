import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appendExternalMessages, closeStaleColdOpenTurn, createMirrorWorker } from '../../src/opencode/mirror-worker.js'
import { loadSessionMap, saveSessionMap } from '../../src/opencode/session-map.js'
import { notifyAcpTurnSettled, notifyAcpTurnStarted } from '../../src/mirror-events.js'

test('mirror worker appends settled external messages and advances durable cursor', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-mirror-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    const oc = 'ses_ext'
    await saveSessionMap(new Map([[oc, { openCodeSessionId: oc, dshSessionId: 'dsh-1', agentId: 'opencode', cwd: 'C:\\w', status: 'active', lastMirroredMessageId: 'm1' }]]), undefined, env)
    const recent = [
      { id: 'm3', type: 'idle', time: { created: 30 } },
      { id: 'm2', type: 'user', time: { created: 20 }, text: 'external' },
      { id: 'm1', type: 'idle', time: { created: 10 } },
    ]
    const appended = []
    const worker = createMirrorWorker({
      ctx: { logger: { info() {}, warn() {} }, sessions: { get: () => ({ snapshotEvents: () => [] }) } }, env,
      client: { async getRecentMessages() { return recent } },
      append: async (_ctx, dshId, messages) => { appended.push({ dshId, ids: messages.map((m) => m.id) }) },
    })
    await worker.tick()
    assert.deepEqual(appended, [{ dshId: 'dsh-1', ids: ['m2', 'm3'] }])
    const map = await loadSessionMap(undefined, env)
    assert.equal(map.get(oc).lastMirroredMessageId, 'm3')
    assert.equal(map.get(oc).lastMirroredAt, 30)
    worker.stop()
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('DSH-originated ACP turn advances cursor without mirroring its own messages', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-mirror-'))
  const env = { ...process.env, DSH_HOME: dir }
  process.env.DSH_HOME = dir
  try {
    const oc = 'ses_own'
    await saveSessionMap(new Map([[oc, { openCodeSessionId: oc, dshSessionId: 'dsh-own', agentId: 'opencode', cwd: 'C:\\w', status: 'active', lastMirroredMessageId: 'old' }]]), undefined, env)
    let appended = 0
    const worker = createMirrorWorker({
      ctx: { logger: { info() {}, warn() {} }, sessions: { get: () => ({ snapshotEvents: () => [] }) } }, env,
      client: { async getRecentMessages() { return [{ id: 'own-new', type: 'idle', time: { created: 99 } }, { id: 'old', type: 'idle' }] } },
      append: async () => { appended += 1 },
    })
    notifyAcpTurnStarted({ dshSessionId: 'dsh-own' })
    await worker.tick()
    assert.equal(appended, 0)
    notifyAcpTurnSettled({ dshSessionId: 'dsh-own' })
    await worker.tick()
    assert.equal(appended, 0)
    assert.equal((await loadSessionMap(undefined, env)).get(oc).lastMirroredMessageId, 'own-new')
    worker.stop()
  } finally { await rm(dir, { recursive: true, force: true }); delete process.env.DSH_HOME }
})

test('long external turn opens live with user message, then closes once with aggregated assistant', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-mirror-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    const oc = 'ses_live'
    const oldIdle = { id: 'old', type: 'idle', time: { created: 1 } }
    await saveSessionMap(new Map([[oc, { openCodeSessionId: oc, dshSessionId: 'dsh-live', agentId: 'opencode', cwd: 'C:\\w', status: 'active', lastMirroredMessageId: 'old' }]]), undefined, env)
    const user = { id: 'u1', type: 'user', time: { created: 10 } }
    const streaming = { id: 'a2', type: 'assistant', time: { created: 30 } }
    const assistantDone = { id: 'a2', type: 'assistant', time: { created: 30, completed: 35 }, finish: 'stop' }
    const toolDone = { id: 'tool', type: 'assistant', time: { created: 20, completed: 25 }, finish: 'tool-calls' }
    const doneIdle = { id: 'end', type: 'idle', time: { created: 40 } }
    let recent = [streaming, user, oldIdle]
    const events = []
    const worker = createMirrorWorker({
      ctx: { logger: { info() {}, warn() {} }, sessions: { get: () => ({ snapshotEvents: () => [] }) } }, env,
      client: { async getRecentMessages() { return recent } },
      append: async () => { events.push('complete') },
      openTurn: async (_ctx, _id, message) => { events.push('open:' + message.id); return 5 },
      appendStep: async (_ctx, _id, message, opts) => {
        events.push('step:' + message.id + ':' + opts.turn + ':' + opts.step + ':' + (opts.stepOpen ? 'open' : 'new'))
        return message.finish === 'stop'
      },
    })
    await worker.tick()
    assert.deepEqual(events, ['open:u1'])
    let saved = (await loadSessionMap(undefined, env)).get(oc)
    assert.equal(saved.mirrorOpenTurn, 5)
    assert.equal(saved.lastMirroredMessageId, 'old')
    await worker.tick()
    assert.deepEqual(events, ['open:u1']) // still streaming: no duplicate open or completed rows
    recent = [toolDone, user, oldIdle]
    await worker.tick()
    assert.deepEqual(events, ['open:u1', 'step:tool:5:1:open']) // tool call appears immediately in the open turn
    saved = (await loadSessionMap(undefined, env)).get(oc)
    assert.equal(saved.mirrorOpenTurn, 5)
    assert.equal(saved.mirrorOpenStep, 2)
    assert.equal(Boolean(saved.mirrorStepOpen), false)
    await worker.tick()
    assert.deepEqual(events, ['open:u1', 'step:tool:5:1:open']) // seen tool step is not duplicated
    recent = [doneIdle, assistantDone, user, oldIdle]
    recent = [doneIdle, assistantDone, toolDone, user, oldIdle]
    await worker.tick()
    assert.deepEqual(events, ['open:u1', 'step:tool:5:1:open', 'step:a2:5:2:new'])
    saved = (await loadSessionMap(undefined, env)).get(oc)
    assert.equal(saved.mirrorOpenTurn, undefined)
    assert.equal(saved.lastMirroredMessageId, 'a2')
    await worker.tick()
    saved = (await loadSessionMap(undefined, env)).get(oc)
    assert.equal(saved.lastMirroredMessageId, 'end')
    worker.stop()
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('external turn first observed after its first assistant settled still opens live and backfills the step', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-mirror-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    const oc = 'ses_lateopen'
    const oldIdle = { id: 'old', type: 'idle', time: { created: 1 } }
    await saveSessionMap(new Map([[oc, { openCodeSessionId: oc, dshSessionId: 'dsh-late', agentId: 'opencode', cwd: 'C:\\w', status: 'active', lastMirroredMessageId: 'old' }]]), undefined, env)
    const user = { id: 'u1', type: 'user', time: { created: 10 } }
    // The worker's first poll already sees a SETTLED tool step: the live-open
    // window (before any assistant settles) was missed because the mirror tick
    // is slower than the first tool call. It must still open the turn and
    // backfill the settled step instead of batching the whole turn at idle.
    const toolDone = { id: 'tool', type: 'assistant', time: { created: 20, completed: 25 }, finish: 'tool-calls' }
    const assistantDone = { id: 'a2', type: 'assistant', time: { created: 30, completed: 35 }, finish: 'stop' }
    const doneIdle = { id: 'end', type: 'idle', time: { created: 40 } }
    let recent = [toolDone, user, oldIdle]
    const events = []
    const worker = createMirrorWorker({
      ctx: { logger: { info() {}, warn() {} }, sessions: { get: () => ({ snapshotEvents: () => [] }) } }, env,
      client: { async getRecentMessages() { return recent } },
      append: async () => { events.push('complete') },
      openTurn: async (_ctx, _id, message) => { events.push('open:' + message.id); return 5 },
      appendStep: async (_ctx, _id, message, opts) => {
        events.push('step:' + message.id + ':' + opts.turn + ':' + opts.step + ':' + (opts.stepOpen ? 'open' : 'new'))
        return message.finish === 'stop'
      },
    })
    await worker.tick()
    // Opened immediately on the first poll despite the already-settled assistant.
    assert.deepEqual(events, ['open:u1'])
    let saved = (await loadSessionMap(undefined, env)).get(oc)
    assert.equal(saved.mirrorOpenTurn, 5)
    assert.equal(saved.lastMirroredMessageId, 'old')
    await worker.tick()
    // The settled tool step is backfilled into the open turn, not batched at idle.
    assert.deepEqual(events, ['open:u1', 'step:tool:5:1:open'])
    saved = (await loadSessionMap(undefined, env)).get(oc)
    assert.equal(saved.mirrorOpenStep, 2)
    assert.equal(Boolean(saved.mirrorStepOpen), false)
    recent = [doneIdle, assistantDone, toolDone, user, oldIdle]
    await worker.tick()
    // Final assistant closes the turn; the backfilled step is not duplicated.
    assert.deepEqual(events, ['open:u1', 'step:tool:5:1:open', 'step:a2:5:2:new'])
    saved = (await loadSessionMap(undefined, env)).get(oc)
    assert.equal(saved.mirrorOpenTurn, undefined)
    assert.equal(saved.lastMirroredMessageId, 'a2')
    await worker.tick()
    saved = (await loadSessionMap(undefined, env)).get(oc)
    assert.equal(saved.lastMirroredMessageId, 'end')
    worker.stop()
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('DSH-originated turn uses exact idle cursor so a later background wake is not skipped', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-mirror-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    const oc = 'ses_bgskip'
    await saveSessionMap(new Map([[oc, { openCodeSessionId: oc, dshSessionId: 'dsh-bgskip', agentId: 'opencode', cwd: 'C:\\w', status: 'active', lastMirroredMessageId: 'old' }]]), undefined, env)
    const oldIdle = { id: 'old', type: 'idle', time: { created: 1 } }
    const ownIdle = { id: 'own-idle', type: 'idle', time: { created: 50 } }
    const wake = { id: 'bg-result', type: 'synthetic', time: { created: 60 }, metadata: { source: 'shell', jobID: 'sh_bg2', state: 'completed', exit: 0 }, text: '<background-result kind="shell" id="sh_bg2" state="completed" />' }
    const wakeTool = { id: 'wake-tool', type: 'assistant', finish: 'tool-calls', time: { created: 70, completed: 71 }, content: [{ type: 'tool', id: 'c1', name: 'read', state: { status: 'completed', input: { path: 'x' } } }] }
    // Newest-first: background wake already arrived after the DSH-originated idle.
    const recent = [wakeTool, wake, ownIdle, oldIdle]
    const events = []
    const worker = createMirrorWorker({
      ctx: { logger: { info() {}, warn() {} }, sessions: { get: () => ({ snapshotEvents: () => [] }) } }, env,
      client: { async getRecentMessages() { return recent } },
      append: async () => { events.push('complete') },
      openTurn: async (_ctx, _id, message) => { events.push('open:' + message.type); return 9 },
    })
    notifyAcpTurnStarted({ dshSessionId: 'dsh-bgskip' })
    await worker.tick()
    notifyAcpTurnSettled({ dshSessionId: 'dsh-bgskip', openCodeCursorId: 'own-idle' })
    await worker.tick()
    let saved = (await loadSessionMap(undefined, env)).get(oc)
    assert.equal(saved.lastMirroredMessageId, 'own-idle') // NOT wakeTool / own newest
    assert.deepEqual(events, [])
    await worker.tick()
    assert.deepEqual(events, ['open:synthetic'])
    saved = (await loadSessionMap(undefined, env)).get(oc)
    assert.equal(saved.mirrorOpenTurn, 9)
    assert.equal(saved.mirrorOpenStep, 1)
    assert.equal(Boolean(saved.mirrorStepOpen), false)
    worker.stop()
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('external live turn launching background job carries pending id to final step and synthetic wake opens continuation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-mirror-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    const oc = 'ses_bg_live'
    await saveSessionMap(new Map([[oc, { openCodeSessionId: oc, dshSessionId: 'dsh-bglive', agentId: 'opencode', cwd: 'C:\\w', status: 'active', lastMirroredMessageId: 'old' }]]), undefined, env)
    const oldIdle = { id: 'old', type: 'idle', time: { created: 1 } }
    const user = { id: 'u-bg', type: 'user', time: { created: 10 } }
    const jobId = 'sh_live_bg'
    const bgTool = { id: 'a-bgtool', type: 'assistant', time: { created: 20, completed: 21 }, finish: 'tool-calls', content: [{ type: 'tool', id: 'call_bg', name: 'shell', state: { status: 'completed', input: { background: true, command: 'job.py' }, metadata: { status: 'running', shellID: jobId }, content: [{ type: 'text', text: `shell ID: ${jobId}` }] } }] }
    const final = { id: 'a-final', type: 'assistant', time: { created: 30, completed: 31 }, finish: 'stop', content: [{ type: 'text', text: '出片后验收。' }] }
    const firstIdle = { id: 'idle-first', type: 'idle', time: { created: 40 }, outcome: 'succeeded' }
    let recent = [user, oldIdle]
    const events = []
    const worker = createMirrorWorker({
      ctx: { logger: { info() {}, warn() {} }, sessions: { get: () => ({ snapshotEvents: () => [] }) } }, env,
      client: { async getRecentMessages() { return recent } },
      append: async () => { events.push('complete') },
      openTurn: async (_ctx, _id, message) => { events.push('open:' + message.type); return message.type === 'synthetic' ? 8 : 7 },
      appendStep: async (_ctx, _id, message, opts) => {
        events.push(`step:${message.id}:${opts.turn}:${opts.step}:${opts.stepOpen === false ? 'new' : 'open'}:jobs=${(opts.pendingBackgroundIds || []).join(',')}`)
        return message.finish === 'stop'
      },
    })
    await worker.tick()
    assert.deepEqual(events, ['open:user'])
    recent = [bgTool, user, oldIdle]
    await worker.tick()
    recent = [final, bgTool, user, oldIdle]
    await worker.tick()
    assert.deepEqual(events, [
      'open:user',
      'step:a-bgtool:7:1:open:jobs=sh_live_bg',
      'step:a-final:7:2:new:jobs=sh_live_bg',
    ])
    let saved = (await loadSessionMap(undefined, env)).get(oc)
    assert.deepEqual(saved.mirrorBackgroundJobs, [jobId])
    assert.equal(saved.mirrorOpenTurn, undefined)
    recent = [firstIdle, final, bgTool, user, oldIdle]
    await worker.tick()
    saved = (await loadSessionMap(undefined, env)).get(oc)
    assert.equal(saved.lastMirroredMessageId, 'idle-first')
    // The job finishes and wakes the same session with a synthetic message.
    const wake = { id: 'a-wake', type: 'assistant', time: { created: 60, completed: 61 }, finish: 'stop', content: [{ type: 'text', text: '后台结果已验收。' }] }
    const done = { id: 'bg-result', type: 'synthetic', time: { created: 50 }, metadata: { source: 'shell', jobID: jobId, state: 'completed', exit: 0 }, text: `<background-result kind="shell" id="${jobId}" state="completed" />` }
    recent = [wake, done, firstIdle, final, bgTool, user, oldIdle]
    await worker.tick()
    assert.deepEqual(events.at(-1), 'open:synthetic')
    saved = (await loadSessionMap(undefined, env)).get(oc)
    assert.equal(saved.mirrorOpenTurn, 8)
    assert.equal(saved.mirrorOpenStep, 1)
    assert.equal(saved.mirrorBackgroundJobs, undefined)
    worker.stop()
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('mirror worker yields while the native session already has an open DSH-originated turn', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-mirror-open-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    const oc = 'ses_busy_native'
    const dshId = 'dsh-busy-native'
    await saveSessionMap(new Map([[oc, { openCodeSessionId: oc, dshSessionId: dshId, agentId: 'opencode', cwd: 'C:\\w', status: 'active', lastMirroredMessageId: 'old' }]]), undefined, env)
    const recent = [{ id: 'u-user', type: 'user', time: { created: 20 }, text: 'typed in DSH' }, { id: 'old', type: 'idle', time: { created: 10 } }]
    let nativeEvents = [{ type: 'turn/start', data: { turn: 9 } }]
    const opened = []
    const worker = createMirrorWorker({
      ctx: {
        logger: { info() {}, warn() {} },
        sessions: { get: (id) => id === dshId ? { snapshotEvents: () => nativeEvents } : null },
      },
      env,
      client: { async getRecentMessages() { return recent } },
      openTurn: async (_ctx, _id, message) => { opened.push(message.id); return 10 },
    })
    await worker.tick()
    assert.deepEqual(opened, [])
    let saved = (await loadSessionMap(undefined, env)).get(oc)
    assert.equal(saved.mirrorOpenTurn, undefined)
    nativeEvents = [...nativeEvents, { type: 'turn/end', data: { turn: 9 } }]
    await worker.tick()
    assert.deepEqual(opened, ['u-user'])
    saved = (await loadSessionMap(undefined, env)).get(oc)
    assert.equal(saved.mirrorOpenTurn, 10)
    worker.stop()
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('mirror worker yields before completed-message append while a native turn is open', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-mirror-busy-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    const oc = 'ses_busy_append'
    const dshId = 'dsh-busy-append'
    await saveSessionMap(new Map([[oc, { openCodeSessionId: oc, dshSessionId: dshId, agentId: 'opencode', cwd: 'C:\\w', status: 'active', lastMirroredMessageId: 'old' }]]), undefined, env)
    const recent = [
      { id: 'new-idle', type: 'idle', time: { created: 30 }, outcome: 'succeeded' },
      { id: 'new-assistant', type: 'assistant', finish: 'stop', time: { created: 20, completed: 25 }, content: [{ type: 'text', text: 'DSH 自己正在写这轮' }] },
      { id: 'new-user', type: 'user', time: { created: 15 }, text: 'typed in DSH' },
      { id: 'old', type: 'idle', time: { created: 10 } },
    ]
    let nativeEvents = [{ type: 'turn/start', data: { turn: 7 } }]
    const appended = []
    const appendedCompleted = []
    const worker = createMirrorWorker({
      ctx: {
        logger: { info() {}, warn() {} },
        sessions: { get: (id) => id === dshId ? { snapshotEvents: () => nativeEvents } : null },
      },
      env,
      client: { async getRecentMessages() { return recent } },
      append: async (_ctx, _id, messages) => { appended.push(messages.map((message) => message.id)) },
    })
    await worker.tick()
    assert.deepEqual(appended, [])
    let saved = (await loadSessionMap(undefined, env)).get(oc)
    assert.equal(saved.lastMirroredMessageId, 'old')
    nativeEvents = [...nativeEvents, { type: 'turn/end', data: { turn: 7 } }]
    await worker.tick()
    assert.deepEqual(appended, [['new-user', 'new-assistant', 'new-idle']])
    saved = (await loadSessionMap(undefined, env)).get(oc)
    assert.equal(saved.lastMirroredMessageId, 'new-idle')
    worker.stop()
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('mirror worker adopts an unowned orphaned OpenCode turn and streams its assistant', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-adopt-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    const oc = 'ses_adopt'
    const dshId = 'dsh-adopt'
    await saveSessionMap(new Map([[oc, { openCodeSessionId: oc, dshSessionId: dshId, agentId: 'opencode', cwd: 'C:\\w', status: 'active', lastMirroredMessageId: 'old' }]]), undefined, env)
    const userAt = 40
    const turnStartAt = 45
    const nativeEvents = [
      { type: 'turn/start', data: { turn: 9 }, time: turnStartAt },
      { type: 'step/start', data: { turn: 9, step: 1 }, time: turnStartAt },
      { type: 'user/message', data: { source: { kind: 'user' } }, time: turnStartAt },
    ]
    const recent = [
      { id: 'idle', type: 'idle', time: { created: 70 }, outcome: 'succeeded' },
      { id: 'assistant', type: 'assistant', finish: 'stop', time: { created: 65, completed: 69 }, content: [{ type: 'text', text: '模型回复' }] },
      { id: 'user', type: 'user', time: { created: userAt }, text: 'OpenCode 用户消息' },
      { id: 'old', type: 'idle', time: { created: 10 } },
    ]
    const appended = []
    const appendedCompleted = []
    const worker = createMirrorWorker({
      ctx: {
        logger: { info() {}, warn() {} },
        agents: { get: () => undefined },
        sessions: { get: () => null },
        sessionData: {
          async open() { return { header: { id: dshId }, snapshotEvents: () => nativeEvents, async close() {} } },
        },
      },
      env,
      client: { async getRecentMessages() { return recent } },
      appendStep: async (_ctx, _id, message, opts) => {
        appended.push({ id: message.id, turn: opts.turn, step: opts.step, stepOpen: opts.stepOpen })
        if (message.finish === 'stop') {
          nativeEvents.push({ type: 'step/end', data: { turn: opts.turn, step: opts.step }, time: message.time?.completed ?? Date.now() })
          nativeEvents.push({ type: 'turn/end', data: { turn: opts.turn }, time: message.time?.completed ?? Date.now() })
        }
        return message.finish === 'stop'
      },
      append: async (_ctx, _id, messages) => {
        appendedCompleted.push(messages.map((message) => message.id))
        return messages.length
      },
    })
    await worker.tick()
    assert.deepEqual(appended, [{ id: 'assistant', turn: 9, step: 1, stepOpen: true }])
    await worker.tick()
    assert.deepEqual(appendedCompleted, [['idle']])
    let saved = (await loadSessionMap(undefined, env)).get(oc)
    assert.equal(saved.mirrorOpenTurn, undefined)
    assert.equal(saved.lastMirroredMessageId, 'idle')
    worker.stop()
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('idle live agent adopts a bare orphaned mirror turn instead of yielding forever', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-adopt-idle-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    const oc = 'ses_adopt_idle'
    const dshId = 'dsh-adopt-idle'
    await saveSessionMap(new Map([[oc, { openCodeSessionId: oc, dshSessionId: dshId, agentId: 'opencode', cwd: 'C:\\w', status: 'active', lastMirroredMessageId: 'old' }]]), undefined, env)
    const nativeEvents = [
      { type: 'turn/start', data: { turn: 12 }, time: 45 },
    ]
    const liveSession = { snapshotEvents: () => nativeEvents }
    const recent = [
      { id: 'idle', type: 'idle', time: { created: 70 }, outcome: 'succeeded' },
      { id: 'assistant', type: 'assistant', finish: 'stop', time: { created: 65, completed: 69 }, content: [{ type: 'text', text: '模型回复' }] },
      { id: 'user', type: 'synthetic', time: { created: 40 } },
      { id: 'old', type: 'idle', time: { created: 10 } },
    ]
    const appended = []
    const worker = createMirrorWorker({
      ctx: {
        logger: { info() {}, warn() {} },
        agents: { get: (id) => id === dshId ? { phase: { kind: 'idle' } } : undefined },
        sessions: { get: (id) => id === dshId ? liveSession : null },
        sessionData: { async open() { return { snapshotEvents: () => nativeEvents, async close() {} } } },
      },
      env,
      client: { async getRecentMessages() { return recent } },
      appendStep: async (_ctx, _id, message, opts) => {
        appended.push({ id: message.id, turn: opts.turn, step: opts.step, stepOpen: opts.stepOpen })
        if (message.finish === 'stop') {
          nativeEvents.push({ type: 'step/end', data: { turn: opts.turn, step: opts.step }, time: 69 })
          nativeEvents.push({ type: 'turn/end', data: { turn: opts.turn }, time: 69 })
        }
        return message.finish === 'stop'
      },
    })
    await worker.tick()
    assert.deepEqual(appended, [{ id: 'assistant', turn: 12, step: 1, stepOpen: false }])
    const saved = (await loadSessionMap(undefined, env)).get(oc)
    assert.equal(saved.mirrorOpenTurn, undefined)
    assert.equal(saved.lastMirroredMessageId, 'assistant')
    worker.stop()
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('stale-turn recovery keeps the mirror mapping when the live session still has that turn open', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-live-open-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    const oc = 'ses_live_open'
    const dshId = 'dsh-live-open'
    await saveSessionMap(new Map([[oc, { openCodeSessionId: oc, dshSessionId: dshId, agentId: 'opencode', cwd: 'C:\\w', status: 'active', lastMirroredMessageId: 'old', mirrorOpenTurn: 7, mirrorOpenStep: 1, mirrorStepOpen: false }]]), undefined, env)
    const liveNativeEvents = [{ type: 'turn/start', data: { turn: 7 }, time: 45 }]
    const readNativeEvents = [...liveNativeEvents, { type: 'turn/end', data: { turn: 7 }, time: 50 }]
    const liveSession = { snapshotEvents: () => liveNativeEvents }
    const recent = [
      { id: 'idle', type: 'idle', time: { created: 70 }, outcome: 'succeeded' },
      { id: 'assistant', type: 'assistant', finish: 'stop', time: { created: 65, completed: 69 }, content: [{ type: 'text', text: '模型回复' }] },
      { id: 'old', type: 'idle', time: { created: 10 } },
    ]
    const appended = []
    const worker = createMirrorWorker({
      ctx: {
        logger: { info() {}, warn() {} },
        agents: { get: (id) => id === dshId ? { phase: { kind: 'idle' } } : undefined },
        sessions: { get: (id) => id === dshId ? liveSession : null },
        sessionData: { async open() { return { snapshotEvents: () => readNativeEvents, async close() {} } } },
      },
      env,
      client: { async getRecentMessages() { return recent } },
      appendStep: async (_ctx, _id, message, opts) => {
        appended.push({ id: message.id, turn: opts.turn, step: opts.step, stepOpen: opts.stepOpen })
        if (message.finish === 'stop') {
          liveNativeEvents.push({ type: 'step/end', data: { turn: opts.turn, step: opts.step }, time: 69 })
          liveNativeEvents.push({ type: 'turn/end', data: { turn: opts.turn }, time: 69 })
        }
        return message.finish === 'stop'
      },
    })
    await worker.tick()
    assert.deepEqual(appended, [{ id: 'assistant', turn: 7, step: 1, stepOpen: false }])
    const saved = (await loadSessionMap(undefined, env)).get(oc)
    assert.equal(saved.mirrorOpenTurn, undefined)
    assert.equal(saved.lastMirroredMessageId, 'assistant')
    worker.stop()
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('mirror worker full-resyncs assistant messages when the cursor leaves the recent window', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-resync-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    const oc = 'ses_resync'
    const dshId = 'dsh-resync'
    await saveSessionMap(new Map([[oc, { openCodeSessionId: oc, dshSessionId: dshId, agentId: 'opencode', cwd: 'C:\\w', status: 'active', lastMirroredMessageId: 'old', mirrorOpenTurn: 4, mirrorOpenStep: 1 }]]), undefined, env)
    const assistant = { id: 'assistant', type: 'assistant', finish: 'stop', time: { created: 60, completed: 65 }, content: [{ type: 'text', text: '全量补回的模型回复' }] }
    const idle = { id: 'idle', type: 'idle', time: { created: 70 }, outcome: 'succeeded' }
    const full = [idle, assistant, { id: 'user', type: 'user', time: { created: 50 }, text: 'OpenCode 用户消息' }, { id: 'old', type: 'idle', time: { created: 10 } }]
    const recent = [idle, assistant, { id: 'user', type: 'user', time: { created: 50 } }]
    const appended = []
    const worker = createMirrorWorker({
      ctx: { logger: { info() {}, warn() {} }, sessions: { get: () => ({ snapshotEvents: () => [] }) } },
      env,
      client: {
        async getRecentMessages() { return recent },
        async fetchAllMessages() { return full },
      },
      closeOpenTurn: async () => true,
      append: async (_ctx, _id, messages) => {
        appended.push(messages.map((message) => message.id))
        return messages.length
      },
    })
    await worker.tick()
    assert.deepEqual(appended, [['user', 'assistant', 'idle']])
    let saved = (await loadSessionMap(undefined, env)).get(oc)
    assert.equal(saved.mirrorOpenTurn, undefined)
    assert.equal(saved.lastMirroredMessageId, 'idle')
    worker.stop()
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('cold session defers external streaming until the turn settles and writes one closed turn', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-cold-turn-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    const oc = 'ses_cold'
    await saveSessionMap(new Map([[oc, { openCodeSessionId: oc, dshSessionId: 'dsh-cold', agentId: 'opencode', cwd: 'C:\\w', status: 'active', lastMirroredMessageId: 'old' }]]), undefined, env)
    const oldIdle = { id: 'old', type: 'idle', time: { created: 1 } }
    const user = { id: 'u-cold', type: 'user', time: { created: 10 }, text: 'shot1出现了2个陆迟啊？' }
    const streaming = { id: 'a-cold', type: 'assistant', time: { created: 30 }, finish: 'tool-calls' }
    const assistantDone = { id: 'a-cold', type: 'assistant', time: { created: 30, completed: 35 }, finish: 'stop', content: [{ type: 'text', text: '已修正' }] }
    const doneIdle = { id: 'idle-cold', type: 'idle', time: { created: 40 }, outcome: 'succeeded' }
    let recent = [user, oldIdle]
    let opened = 0
    let steps = 0
    const appended = []
    const worker = createMirrorWorker({
      ctx: { logger: { info() {}, warn() {} }, sessions: { get: () => null } }, env,
      client: { async getRecentMessages() { return recent } },
      append: async (_ctx, _id, messages) => { appended.push(messages.map((message) => message.id)); return messages.length },
      openTurn: async () => { opened += 1; return 10 },
      appendStep: async () => { steps += 1; return true },
    })
    await worker.tick()
    recent = [streaming, user, oldIdle]
    await worker.tick()
    assert.equal(opened, 0)
    assert.equal(steps, 0)
    assert.deepEqual(appended, [])
    let saved = (await loadSessionMap(undefined, env)).get(oc)
    assert.equal(saved.mirrorOpenTurn, undefined)
    assert.equal(saved.lastMirroredMessageId, 'old')
    recent = [doneIdle, assistantDone, user, oldIdle]
    await worker.tick()
    assert.equal(opened, 0)
    assert.deepEqual(appended, [['u-cold', 'a-cold', 'idle-cold']])
    saved = (await loadSessionMap(undefined, env)).get(oc)
    assert.equal(saved.mirrorOpenTurn, undefined)
    assert.equal(saved.lastMirroredMessageId, 'idle-cold')
    worker.stop()
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('metadata-only batch (idle) still advances the durable cursor without writing native events', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-meta-cursor-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    const oc = 'ses_meta_cursor'
    await saveSessionMap(new Map([[oc, { openCodeSessionId: oc, dshSessionId: 'dsh-meta-cursor', agentId: 'opencode', cwd: 'C:\\w', status: 'active', lastMirroredMessageId: 'old' }]]), undefined, env)
    const nativeEvents = []
    // A lone `idle` after the cursor translates to zero native events, so the
    // real append reports wrote:false. The cursor must still advance past the
    // metadata boundary instead of re-processing the same batch forever.
    const recent = [
      { id: 'idle-new', type: 'idle', time: { created: 30 } },
      { id: 'old', type: 'idle', time: { created: 10 } },
    ]
    const worker = createMirrorWorker({
      ctx: {
        logger: { info() {}, warn() {} },
        sessions: {
          get: () => ({ snapshotEvents: () => nativeEvents, append: (type, payload) => { nativeEvents.push({ type, payload }) } }),
          flush: async () => {},
        },
      },
      env,
      client: { async getRecentMessages() { return recent } },
      append: appendExternalMessages,
    })
    await worker.tick()
    assert.deepEqual(nativeEvents, []) // no native side effect for a pure metadata batch
    const map = await loadSessionMap(undefined, env)
    assert.equal(map.get(oc).lastMirroredMessageId, 'idle-new')
    assert.equal(map.get(oc).lastMirroredAt, 30)
    worker.stop()
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('a compaction record between the cursor and the next idle does not stall mirroring', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-compaction-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    const oc = 'ses_compaction'
    await saveSessionMap(new Map([[oc, { openCodeSessionId: oc, dshSessionId: 'dsh-compaction', agentId: 'opencode', cwd: 'C:\\w', status: 'active', lastMirroredMessageId: 'idle1' }]]), undefined, env)
    const nativeEvents = []
    // Newest-first. `compaction` sits between the cursor and the settled
    // assistant reply; before the fix it blocked advanceCursor and froze the
    // cursor, leaving every later message unmirrored.
    const recent = [
      { id: 'idle2', type: 'idle', time: { created: 90 } },
      { id: 'a-stop', type: 'assistant', finish: 'stop', time: { created: 80, completed: 85 }, content: [{ type: 'text', text: 'done' }] },
      { id: 'comp', type: 'compaction', time: { created: 70 } },
      { id: 'u1', type: 'user', time: { created: 60 }, text: 'hello' },
      { id: 'idle1', type: 'idle', time: { created: 50 } },
    ]
    const worker = createMirrorWorker({
      ctx: {
        logger: { info() {}, warn() {} },
        sessions: {
          get: () => ({ snapshotEvents: () => nativeEvents, append: (type, payload) => { nativeEvents.push({ type, payload }) } }),
          flush: async () => {},
        },
      },
      env,
      client: { async getRecentMessages() { return recent } },
      append: appendExternalMessages,
    })
    await worker.tick()
    const types = nativeEvents.map((event) => event.type)
    assert.ok(types.includes('user/message'), 'user message mirrored past the compaction record')
    assert.ok(types.includes('assistant/message'), 'assistant reply mirrored past the compaction record')
    const map = await loadSessionMap(undefined, env)
    assert.equal(map.get(oc).lastMirroredMessageId, 'idle2')
    worker.stop()
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('closeStaleColdOpenTurn closes a still-open cold turn exactly once and is idempotent', async () => {
  const events = [{ type: 'turn/start', seq: 0, time: 10, data: { turn: 5 } }]
  let appended = 0
  const ctx = {
    sessions: { get: () => null, flush: async () => {} },
    sessionData: {
      async open() {
        return {
          header: { id: 'dsh-1' },
          snapshotEvents: () => events,
          append(batch) { for (const event of batch) { events.push(event); appended += 1 } },
          async flush() {},
          async close() {},
        }
      },
    },
  }
  assert.equal(await closeStaleColdOpenTurn(ctx, 'dsh-1', { turn: 5, step: 2, stepOpen: true }), true)
  const turnEnds = events.filter((event) => event.type === 'turn/end' && event.data && event.data.turn === 5)
  assert.equal(turnEnds.length, 1, 'the open turn is closed with a single turn/end')
  assert.ok(events.some((event) => event.type === 'step/end' && event.data && event.data.step === 2), 'an open step is closed first')
  assert.equal(appended, 2)
  // Second close: the persisted snapshot already proves the turn ended, so nothing is written again.
  assert.equal(await closeStaleColdOpenTurn(ctx, 'dsh-1', { turn: 5 }), true)
  assert.equal(events.filter((event) => event.type === 'turn/end' && event.data && event.data.turn === 5).length, 1, 'no double turn/end on a repeat close')
  assert.equal(appended, 2, 'a repeat close writes nothing')
})

test('closeStaleColdOpenTurn yields to the DSH interrupted-closer instead of double-closing', async () => {
  // Opening a cold Session with mode:'write' makes DSH persist a synthetic
  // interrupted closer for the pre-existing open turn. The explicit close must
  // detect it in the snapshot and append nothing (a second turn/end corrupts).
  const events = [
    { type: 'turn/start', seq: 0, time: 10, data: { turn: 5 } },
    { type: 'turn/end', seq: 1, time: 20, data: { turn: 5, reason: 'interrupted' } },
  ]
  let appended = 0
  const ctx = {
    sessions: { get: () => null, flush: async () => {} },
    sessionData: {
      async open() {
        return {
          header: { id: 'dsh-1' },
          snapshotEvents: () => events,
          append(batch) { for (const event of batch) { events.push(event); appended += 1 } },
          async flush() {},
          async close() {},
        }
      },
    },
  }
  assert.equal(await closeStaleColdOpenTurn(ctx, 'dsh-1', { turn: 5 }), true)
  assert.equal(appended, 0, 'an auto-closed turn is not written again')
  assert.equal(events.length, 2)
})

test('a cold stale open turn is reconciled when OpenCode is idle, then pending content mirrors', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-cold-reconcile-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    const oc = 'ses_cold_reconcile'
    const dshId = 'dsh-cold-reconcile'
    await saveSessionMap(new Map([[oc, {
      openCodeSessionId: oc, dshSessionId: dshId, agentId: 'opencode', cwd: 'C:\\w',
      status: 'active', lastMirroredMessageId: 'old', mirrorOpenTurn: 5, mirrorOpenStep: 1, mirrorStepOpen: false,
    }]]), undefined, env)
    // Native log: mirror turn 5 was opened but never closed (stale/phantom).
    const nativeEvents = [{ type: 'turn/start', seq: 0, time: 10, data: { turn: 5 } }]
    // Newest-first; the newest message is `idle`, so OpenCode has nothing running.
    const recent = [
      { id: 'idle2', type: 'idle', time: { created: 90 }, outcome: 'succeeded' },
      { id: 'a2', type: 'assistant', finish: 'stop', time: { created: 80, completed: 85 }, content: [{ type: 'text', text: '模型回复' }] },
      { id: 'u2', type: 'user', time: { created: 70 }, text: 'OpenCode 用户消息' },
      { id: 'old', type: 'idle', time: { created: 10 } },
    ]
    const appended = []
    const worker = createMirrorWorker({
      ctx: {
        logger: { info() {}, warn() {} },
        sessions: { get: () => null },
        sessionData: {
          async open() {
            return {
              header: { id: dshId },
              snapshotEvents: () => nativeEvents,
              append(batch) { for (const event of batch) nativeEvents.push(event) },
              async flush() {},
              async close() {},
            }
          },
        },
      },
      env,
      client: { async getRecentMessages() { return recent } },
      append: async (_ctx, _id, messages) => { appended.push(messages.map((message) => message.id)); return messages.length },
    })
    await worker.tick()
    // The stale turn 5 is closed in the native log (idempotent cold close).
    assert.ok(nativeEvents.some((event) => event.type === 'turn/end' && event.data && event.data.turn === 5), 'stale cold open turn is closed')
    // Pending content is mirrored as one completed turn.
    assert.deepEqual(appended, [['u2', 'a2', 'idle2']])
    const saved = (await loadSessionMap(undefined, env)).get(oc)
    assert.equal(saved.mirrorOpenTurn, undefined, 'stale open-turn marker is dropped')
    assert.equal(saved.lastMirroredMessageId, 'idle2', 'cursor advances past the mirrored batch')
    worker.stop()
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('a cold stale open turn is cold-closed when OpenCode went quiet without an idle marker', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-cold-quiet-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    const oc = 'ses_cold_quiet'
    const dshId = 'dsh-cold-quiet'
    await saveSessionMap(new Map([[oc, {
      openCodeSessionId: oc, dshSessionId: dshId, agentId: 'opencode', cwd: 'C:\\w',
      status: 'active', lastMirroredMessageId: 'old', mirrorOpenTurn: 5, mirrorOpenStep: 1, mirrorStepOpen: false,
    }]]), undefined, env)
    // Native log: mirror turn 5 was opened but never closed — stranded by an
    // interrupted turn, or by a plugin reload that left no idle marker behind.
    const nativeEvents = [{ type: 'turn/start', seq: 0, time: 10, data: { turn: 5 } }]
    // Newest-first; the newest message is a settled assistant reply with NO
    // trailing idle, and it is OLD (30 min ago). The OpenCode turn ended or was
    // interrupted without emitting idle, so the old wait-live gate would wait
    // forever. The cold-stale reconcile must cold-close it once the session has
    // been quiet past coldStaleQuietMs.
    const staleAt = Date.now() - 30 * 60 * 1000
    const recent = [
      { id: 'a2', type: 'assistant', finish: 'stop', time: { created: staleAt, completed: staleAt }, content: [{ type: 'text', text: '模型回复' }] },
      { id: 'u2', type: 'user', time: { created: staleAt - 1000 }, text: 'OpenCode 用户消息' },
      { id: 'old', type: 'idle', time: { created: 10 } },
    ]
    const appended = []
    const worker = createMirrorWorker({
      ctx: {
        logger: { info() {}, warn() {} },
        sessions: { get: () => null },
        sessionData: {
          async open() {
            return {
              header: { id: dshId },
              snapshotEvents: () => nativeEvents,
              append(batch) { for (const event of batch) nativeEvents.push(event) },
              async flush() {},
              async close() {},
            }
          },
        },
      },
      env,
      client: { async getRecentMessages() { return recent } },
      append: async (_ctx, _id, messages) => { appended.push(messages.map((message) => message.id)); return messages.length },
      coldStaleQuietMs: 15 * 60 * 1000,
    })
    await worker.tick()
    // The stranded turn is cold-closed and the marker dropped: no permanent freeze.
    assert.ok(nativeEvents.some((event) => event.type === 'turn/end' && event.data && event.data.turn === 5), 'quiet stale open turn is cold-closed')
    const saved = (await loadSessionMap(undefined, env)).get(oc)
    assert.equal(saved.mirrorOpenTurn, undefined, 'quiet stale open-turn marker is dropped')
    worker.stop()
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('a cold open turn keeps waiting while OpenCode still has a turn in flight', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-cold-wait-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    const oc = 'ses_cold_wait'
    const dshId = 'dsh-cold-wait'
    await saveSessionMap(new Map([[oc, {
      openCodeSessionId: oc, dshSessionId: dshId, agentId: 'opencode', cwd: 'C:\\w',
      status: 'active', lastMirroredMessageId: 'old', mirrorOpenTurn: 5, mirrorOpenStep: 1,
    }]]), undefined, env)
    const nativeEvents = [{ type: 'turn/start', seq: 0, time: 10, data: { turn: 5 } }]
    // Newest message is a streaming assistant reply (no idle) with a RECENT
    // timestamp: the turn is live and still producing. The cold-stale reconcile
    // only cold-closes a non-idle turn once the session has been quiet past
    // coldStaleQuietMs, so a freshly-active turn must keep its marker.
    const recent = [
      { id: 'a-stream', type: 'assistant', time: { created: Date.now() }, content: [{ type: 'text', text: 'streaming' }] },
      { id: 'u2', type: 'user', time: { created: Date.now() - 1000 }, text: 'OpenCode 用户消息' },
      { id: 'old', type: 'idle', time: { created: 10 } },
    ]
    const appended = []
    const worker = createMirrorWorker({
      ctx: {
        logger: { info() {}, warn() {} },
        sessions: { get: () => null },
        sessionData: {
          async open() {
            return {
              header: { id: dshId },
              snapshotEvents: () => nativeEvents,
              append(batch) { for (const event of batch) nativeEvents.push(event) },
              async flush() {},
              async close() {},
            }
          },
        },
      },
      env,
      client: { async getRecentMessages() { return recent } },
      append: async (_ctx, _id, messages) => { appended.push(messages.map((message) => message.id)); return messages.length },
    })
    await worker.tick()
    // Still in flight: the marker is kept, the turn is not closed, nothing mirrors.
    const saved = (await loadSessionMap(undefined, env)).get(oc)
    assert.equal(saved.mirrorOpenTurn, 5, 'an in-flight turn keeps its open-turn marker')
    assert.equal(nativeEvents.some((event) => event.type === 'turn/end' && event.data && event.data.turn === 5), false, 'the open turn is not closed while busy')
    assert.deepEqual(appended, [], 'nothing is mirrored while the turn is in flight')
    worker.stop()
  } finally { await rm(dir, { recursive: true, force: true }) }
})

// --- warm-live-session: a cold Session carrying an in-flight external turn is
// warmed into the store so the turn streams, then released when it settles. ---

/** A warmable store mock: Sessions start cold (get → null) and only become live through the warm path. */
function createWarmableMirrorCtx() {
  const store = new Map()
  const nativeEvents = []
  const ctx = {
    logger: { info() {}, warn() {} },
    sessions: {
      get: (id) => store.get(id)?.session ?? null,
      prepare: (data) => ({
        id: data.id,
        header: data.header,
        snapshotEvents: () => data.snapshotEvents(),
        append: (type, payload) => { data.append([{ type, seq: nativeEvents.length, time: Date.now(), data: payload }]) },
      }),
      enter: (session) => {
        if (store.has(session.id)) throw new Error('duplicate session id')
        store.set(session.id, { session })
        return () => { store.delete(session.id) }
      },
      announce: () => {},
      flush: async () => true,
    },
    sessionData: {
      async open(id) {
        return {
          id,
          header: { id },
          snapshotEvents: () => nativeEvents,
          append: (batch) => { for (const event of batch) nativeEvents.push(event) },
          async flush() {},
          async close() {},
        }
      },
    },
  }
  return { ctx, store, nativeEvents }
}

test('a cold session with an in-flight turn is warmed live, streams the open turn, and is released when it settles', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-warm-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    const oc = 'ses_warm'
    const dshId = 'dsh-warm'
    await saveSessionMap(new Map([[oc, { openCodeSessionId: oc, dshSessionId: dshId, agentId: 'opencode', cwd: 'C:\\w', status: 'active', lastMirroredMessageId: 'old' }]]), undefined, env)
    const oldIdle = { id: 'old', type: 'idle', time: { created: 1 } }
    const user = { id: 'u-warm', type: 'user', time: { created: 10 }, text: 'hello' }
    const doneIdle = { id: 'idle-warm', type: 'idle', time: { created: 40 }, outcome: 'succeeded' }
    const { ctx, store, nativeEvents } = createWarmableMirrorCtx()
    let recent = [user, oldIdle]
    const worker = createMirrorWorker({
      ctx, env,
      client: { async getRecentMessages() { return recent } },
      warmSettleMs: 0,
    })
    // Tick 1: cold Session + in-flight turn → warm it and open the turn live.
    await worker.tick()
    assert.ok(store.has(dshId), 'the cold session was warmed into the live store')
    assert.ok(ctx.sessions.get(dshId), 'the warmed session is live via get')
    const types = nativeEvents.map((event) => event.type)
    assert.ok(types.includes('turn/start'), 'the open turn was started on the live session')
    assert.ok(types.includes('user/message'), 'the user message was mirrored into the open turn')
    let saved = (await loadSessionMap(undefined, env)).get(oc)
    assert.ok(Number.isInteger(saved.mirrorOpenTurn), 'mirrorOpenTurn is set while streaming')

    // Tick 2: the turn settles to idle → close the turn and release (detach) the session.
    recent = [doneIdle, user, oldIdle]
    await worker.tick()
    assert.ok(nativeEvents.some((event) => event.type === 'turn/end'), 'the open turn was closed at idle')
    assert.ok(!store.has(dshId), 'the warmed session was released (detached) after the turn settled')
    assert.equal(ctx.sessions.get(dshId), null, 'the session is cold again after release')
    saved = (await loadSessionMap(undefined, env)).get(oc)
    assert.equal(saved.mirrorOpenTurn, undefined, 'mirrorOpenTurn is dropped after close')
    assert.equal(saved.lastMirroredMessageId, 'idle-warm', 'the cursor advanced past the idle boundary')
    worker.stop()
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('a cold session whose warm attempt fails keeps waiting for the turn to complete', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-warm-fail-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    const oc = 'ses_warm_fail'
    const dshId = 'dsh-warm-fail'
    await saveSessionMap(new Map([[oc, { openCodeSessionId: oc, dshSessionId: dshId, agentId: 'opencode', cwd: 'C:\\w', status: 'active', lastMirroredMessageId: 'old' }]]), undefined, env)
    const oldIdle = { id: 'old', type: 'idle', time: { created: 1 } }
    const user = { id: 'u-wf', type: 'user', time: { created: 10 }, text: 'hello' }
    let opened = 0
    const ctx = {
      logger: { info() {}, warn() {} },
      sessions: {
        get: () => null,
        prepare: () => { throw new Error('surface replay failed') },
        enter: () => { throw new Error('enter must not be reached') },
        announce: () => {},
        flush: async () => true,
      },
      sessionData: {
        async open(id) {
          return { id, header: { id }, snapshotEvents: () => [], append: () => {}, async flush() {}, async close() {} }
        },
      },
    }
    const worker = createMirrorWorker({
      ctx, env,
      client: { async getRecentMessages() { return [user, oldIdle] } },
      openTurn: async () => { opened += 1; return 10 },
      warmSettleMs: 0,
    })
    await worker.tick()
    assert.equal(opened, 0, 'no open turn was started because warming failed')
    const saved = (await loadSessionMap(undefined, env)).get(oc)
    assert.equal(saved.mirrorOpenTurn, undefined, 'no open-turn marker was created on warm failure')
    worker.stop()
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('a DSH-originated turn starting releases the bridge-warmed handle', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-warm-acp-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    const oc = 'ses_warm_acp'
    const dshId = 'dsh-warm-acp'
    await saveSessionMap(new Map([[oc, { openCodeSessionId: oc, dshSessionId: dshId, agentId: 'opencode', cwd: 'C:\\w', status: 'active', lastMirroredMessageId: 'old' }]]), undefined, env)
    const oldIdle = { id: 'old', type: 'idle', time: { created: 1 } }
    const user = { id: 'u-acp', type: 'user', time: { created: 10 }, text: 'hello' }
    const { ctx, store } = createWarmableMirrorCtx()
    const worker = createMirrorWorker({
      ctx, env,
      client: { async getRecentMessages() { return [user, oldIdle] } },
      warmSettleMs: 0,
    })
    await worker.tick()
    assert.ok(store.has(dshId), 'the session was warmed into the live store')
    // A DSH-originated turn takes the Session over; the bridge must not hold it occupied.
    notifyAcpTurnStarted({ dshSessionId: dshId })
    assert.ok(!store.has(dshId), 'the warmed handle was released when the DSH turn started')
    worker.stop()
  } finally { await rm(dir, { recursive: true, force: true }) }
})
