import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMirrorWorker } from '../../src/opencode/mirror-worker.js'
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
      ctx: { logger: { info() {}, warn() {} } }, env,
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
      ctx: { logger: { info() {}, warn() {} } }, env,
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
      ctx: { logger: { info() {}, warn() {} } }, env,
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
      ctx: { logger: { info() {}, warn() {} } }, env,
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
      ctx: { logger: { info() {}, warn() {} } }, env,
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
