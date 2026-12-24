import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { appendSubagentCatalogEntry, importOpenCodeSubagent } from '../../src/opencode/subagents.js'
import { dshSessionIdFor, loadSessionMap, saveSessionMap } from '../../src/opencode/session-map.js'
import { createMirrorWorker } from '../../src/opencode/mirror-worker.js'
import { withSessionMapLock } from '../../src/opencode/map-lock.js'

test('OpenCode child becomes a native one-shot DSH subagent with parent catalog metadata', async () => {
  const parentMapping = { openCodeSessionId: 'ses_parent', dshSessionId: 'parent-dsh-id', cwd: 'C:\\work' }
  const childSession = {
    id: 'ses_child', parentID: 'ses_parent', title: 'E33 分镜脚本撰写', agent: 'general',
    location: { directory: 'C:\\work' }, time: { created: 111, updated: 222 },
    model: { providerID: 'opencode', id: 'm1' },
  }
  const newestFirst = [
    { id: 'a2', type: 'assistant', time: { created: 200, completed: 201 }, finish: 'stop', content: [{ type: 'text', text: '完成' }] },
    { id: 'u1', type: 'user', time: { created: 100 }, text: '写 E33' },
  ]
  let captured = null
  let catalog = null
  const materialize = async (_ctx, args) => { captured = args; return {} }
  const appendCatalog = async (_ctx, parentId, entry) => { catalog = { parentId, ...entry }; return true }
  const client = { async fetchAllMessages(id) { assert.equal(id, 'ses_child'); return newestFirst } }
  const mapping = await importOpenCodeSubagent({ ctx: {}, client, childSession, parentMapping, materialize, appendCatalog, env: {}, logger: { warn() {} } })
  const childDshId = dshSessionIdFor('ses_child')
  assert.equal(captured.dshSessionId, childDshId)
  assert.equal(captured.title, 'E33 分镜脚本撰写')
  assert.deepEqual(captured.messages.map((m) => m.id), ['u1', 'a2'])
  assert.deepEqual(captured.headerMeta, { cwd: 'C:\\work', parentSession: 'parent-dsh-id', origin: 'subagent', delegationDepth: 1 })
  assert.deepEqual(captured.descriptor, { version: 3, mode: 'one-shot', provider: 'opencode', label: 'E33 分镜脚本撰写' })
  assert.equal(catalog.parentId, 'parent-dsh-id')
  assert.equal(catalog.childDshSessionId, childDshId)
  assert.equal(catalog.childCreatedAt, 111)
  assert.equal(catalog.label, 'E33 分镜脚本撰写')
  assert.equal(mapping.kind, 'subagent')
  assert.equal(mapping.parentOpenCodeSessionId, 'ses_parent')
  assert.equal(mapping.parentDshSessionId, 'parent-dsh-id')
  assert.equal(mapping.agent, 'general')
  assert.equal(mapping.status, 'active')
  assert.equal(mapping.lastMirroredMessageId, 'a2')
})

test('parent catalog entry is local one-shot and idempotent', async () => {
  const events = []
  const session = {
    snapshotEvents: () => events,
    append(type, data) { events.push({ type, data }) },
  }
  const ctx = { sessions: { get: (id) => id === 'parent-dsh-id' ? session : undefined, flush: async () => {} } }
  const first = await appendSubagentCatalogEntry(ctx, 'parent-dsh-id', { childDshSessionId: 'child-dsh-id', childCreatedAt: 123, label: 'E33 分镜脚本撰写' })
  const second = await appendSubagentCatalogEntry(ctx, 'parent-dsh-id', { childDshSessionId: 'child-dsh-id', childCreatedAt: 123, label: 'E33 分镜脚本撰写' })
  assert.equal(first, 'added')
  assert.equal(second, 'present')
  assert.equal(events.length, 1)
  assert.deepEqual(events[0], {
    type: 'subagent/catalog',
    data: { version: 1, childId: 'child-dsh-id', childCreatedAt: 123, mode: 'one-shot', label: 'E33 分镜脚本撰写' },
  })
})

test('cold parent is never opened, announced or detached just to write a catalog entry', async () => {
  const events = []
  const ctx = {
    sessions: { get: () => undefined, flush: async () => {} },
    sessionData: { open: async () => { throw new Error('cold parent must not be opened') } },
  }
  const result = await appendSubagentCatalogEntry(ctx, 'cold-parent', { childDshSessionId: 'child', childCreatedAt: 1, label: 'E33' })
  assert.equal(result, 'deferred')
  assert.deepEqual(events, [])
})

test('importing into a cold parent succeeds with a pending catalog instead of publishing the parent', async () => {
  const newestFirst = [
    { id: 'a2', type: 'assistant', time: { created: 200 }, finish: 'stop', content: [{ type: 'text', text: '完成' }] },
    { id: 'u1', type: 'user', time: { created: 100 }, text: '写 E33' },
  ]
  const mapping = await importOpenCodeSubagent({
    ctx: { sessions: { get: () => undefined } },
    client: { async fetchAllMessages() { return newestFirst } },
    childSession: { id: 'ses_child_cold', parentID: 'ses_parent_cold', title: 'E33', time: { created: 1 } },
    parentMapping: { openCodeSessionId: 'ses_parent_cold', dshSessionId: 'parent-cold', cwd: 'C:\\w' },
    materialize: async () => ({}),
    env: {},
    logger: { warn() {} },
  })
  assert.equal(mapping.status, 'active')
  assert.equal(mapping.catalogPending, true)
})

test('catalog entries accumulate as pending while the parent is cold and flush in one batch once it opens', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-subagent-catalog-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    const parentOc = 'ses_parent'
    const parentDsh = 'parent-dsh'
    let parentLive = false
    const events = []
    const liveSession = {
      snapshotEvents: () => events.map((event) => ({ type: event.type, data: event.data })),
      append(type, data) { events.push({ type, data }) },
    }
    await saveSessionMap(new Map([
      [parentOc, { openCodeSessionId: parentOc, dshSessionId: parentDsh, status: 'active', lastMirroredMessageId: 'idle-parent' }],
      ['ses_child1', { openCodeSessionId: 'ses_child1', dshSessionId: 'child-dsh-1', kind: 'subagent', parentOpenCodeSessionId: parentOc, parentDshSessionId: parentDsh, status: 'active', title: 'E31', createdAt: 31, catalogPending: true }],
      ['ses_child2', { openCodeSessionId: 'ses_child2', dshSessionId: 'child-dsh-2', kind: 'subagent', parentOpenCodeSessionId: parentOc, parentDshSessionId: parentDsh, status: 'active', title: 'E32', createdAt: 32, catalogPending: true }],
    ]), undefined, env)
    const ctx = {
      logger: { info() {}, warn() {} },
      sessions: { get: (id) => id === parentDsh && parentLive ? liveSession : undefined, flush: async () => {} },
    }
    const worker = createMirrorWorker({
      ctx, env, logger: { info() {}, warn() {} },
      client: { async listSessions() { return [] }, async getRecentMessages() { return [] } },
      append: async () => {},
    })
    await worker.tick()
    assert.equal(events.length, 0)
    assert.equal((await loadSessionMap(undefined, env)).get('ses_child1').catalogPending, true)
    parentLive = true
    await worker.tick()
    assert.equal(events.length, 2)
    assert.deepEqual(events.map((event) => [event.type, event.data.childId, event.data.mode]), [
      ['subagent/catalog', 'child-dsh-1', 'one-shot'],
      ['subagent/catalog', 'child-dsh-2', 'one-shot'],
    ])
    const saved = await loadSessionMap(undefined, env)
    assert.equal(saved.get('ses_child1').catalogPending, undefined)
    assert.equal(saved.get('ses_child2').catalogPending, undefined)
    worker.stop()
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('mirror worker discovers OpenCode child sessions and materializes them for active parents', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-subagent-worker-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    const parentOc = 'ses_parent'
    await saveSessionMap(new Map([[parentOc, { openCodeSessionId: parentOc, dshSessionId: 'parent-dsh', status: 'active', lastMirroredMessageId: 'idle-parent' }]]), undefined, env)
    const childRaw = { id: 'ses_child', parentID: parentOc, title: 'E33 分镜脚本撰写', time: { created: 10, updated: 20 }, location: { directory: 'C:\\w' } }
    const imported = []
    const worker = createMirrorWorker({
      ctx: { logger: { info() {}, warn() {} } }, env, logger: { info() {}, warn() {} },
      client: {
        async listSessions() { return [{ id: parentOc, title: 'Parent' }, childRaw] },
        async getRecentMessages(id) { assert.equal(id, parentOc); return [{ id: 'idle-parent', type: 'idle', time: { created: 1 } }] },
      },
      importSubagent: async ({ childSession, parentMapping }) => {
        imported.push({ childSession, parentMapping })
        return { openCodeSessionId: childSession.id, dshSessionId: dshSessionIdFor(childSession.id), kind: 'subagent', parentOpenCodeSessionId: parentMapping.openCodeSessionId, parentDshSessionId: parentMapping.dshSessionId, status: 'active', lastMirroredMessageId: 'idle-child' }
      },
      append: async () => {},
    })
    await worker.tick()
    await worker.drain()
    assert.equal(imported.length, 1)
    assert.equal(imported[0].childSession.id, 'ses_child')
    assert.equal(imported[0].parentMapping.openCodeSessionId, parentOc)
    const saved = await loadSessionMap(undefined, env)
    assert.equal(saved.get('ses_child').kind, 'subagent')
    assert.equal(saved.get('ses_child').parentDshSessionId, 'parent-dsh')
    assert.equal(saved.get('ses_child').status, 'active')
    worker.stop()
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('child materialization waits until no root session is still hydrating', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-subagent-gate-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    const parentOc = 'ses_parent'
    const otherOc = 'ses_other'
    await saveSessionMap(new Map([
      [parentOc, { openCodeSessionId: parentOc, dshSessionId: 'parent-dsh', status: 'active', lastMirroredMessageId: 'idle-parent' }],
      [otherOc, { openCodeSessionId: otherOc, dshSessionId: 'other-dsh', status: 'hydrating', lastMirroredMessageId: 'idle-other' }],
    ]), undefined, env)
    const childRaw = { id: 'ses_child', parentID: parentOc, title: 'E33 分镜脚本撰写', time: { created: 10, updated: 20 } }
    let imports = 0
    const worker = createMirrorWorker({
      ctx: { logger: { info() {}, warn() {} } }, env, logger: { info() {}, warn() {} },
      client: {
        async listSessions() { return [{ id: parentOc }, { id: otherOc }, childRaw] },
        async getRecentMessages(id) {
          if (id === parentOc) return [{ id: 'idle-parent', type: 'idle', time: { created: 1 } }]
          assert.equal(id, otherOc)
          return [{ id: 'idle-other', type: 'idle', time: { created: 1 } }]
        },
      },
      importSubagent: async ({ childSession }) => {
        imports += 1
        return { openCodeSessionId: childSession.id, dshSessionId: dshSessionIdFor(childSession.id), kind: 'subagent', parentOpenCodeSessionId: parentOc, parentDshSessionId: 'parent-dsh', status: 'active' }
      },
      append: async () => {},
    })
    await worker.tick()
    assert.equal(imports, 0)
    const map = await loadSessionMap(undefined, env)
    map.get(otherOc).status = 'active'
    await saveSessionMap(map, undefined, env)
    await worker.tick()
    await worker.drain()
    assert.equal(imports, 1)
    assert.equal((await loadSessionMap(undefined, env)).get('ses_child').kind, 'subagent')
    worker.stop()
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('mirror worker materializes child sessions through a bounded concurrent pool', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-subagent-parallel-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    const parentOc = 'ses_parent'
    await saveSessionMap(new Map([[parentOc, { openCodeSessionId: parentOc, dshSessionId: 'parent-dsh', status: 'active', lastMirroredMessageId: 'idle-parent' }]]), undefined, env)
    const children = Array.from({ length: 5 }, (_, index) => ({ id: 'ses_child_' + index, parentID: parentOc, title: '子任务 ' + index, time: { created: 10 + index, updated: 20 + index } }))
    let activeNow = 0
    let maxActive = 0
    const started = []
    const worker = createMirrorWorker({
      ctx: { logger: { info() {}, warn() {} } }, env, logger: { info() {}, warn() {} },
      journal: false,
      childImportConcurrency: 3,
      client: {
        async listSessions() { return [{ id: parentOc }, ...children] },
        async getRecentMessages(id) { assert.equal(id, parentOc); return [{ id: 'idle-parent', type: 'idle', time: { created: 1 } }] },
      },
      importSubagent: async ({ childSession, parentMapping }) => {
        started.push(childSession.id)
        activeNow += 1
        maxActive = Math.max(maxActive, activeNow)
        await new Promise((resolve) => setTimeout(resolve, 35))
        activeNow -= 1
        return { openCodeSessionId: childSession.id, dshSessionId: dshSessionIdFor(childSession.id), kind: 'subagent', parentOpenCodeSessionId: parentMapping.openCodeSessionId, parentDshSessionId: parentMapping.dshSessionId, status: 'active' }
      },
      append: async () => {},
    })
    await worker.tick()
    assert.equal(activeNow, 3)
    assert.equal(maxActive, 3)
    assert.deepEqual(started, ['ses_child_0', 'ses_child_1', 'ses_child_2'])
    await worker.drain()
    await worker.tick()
    await worker.drain()
    assert.equal(started.length, 5)
    assert.equal(maxActive, 3)
    const saved = await loadSessionMap(undefined, env)
    for (const child of children) assert.equal(saved.get(child.id).kind, 'subagent')
    worker.stop()
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('session map lock serializes concurrent writers', async () => {
  const order = []
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const first = withSessionMapLock(async () => {
    order.push('a-start')
    await sleep(30)
    order.push('a-end')
  })
  const second = withSessionMapLock(async () => {
    order.push('b-start')
    order.push('b-end')
    return 'second-ok'
  })
  await first
  assert.equal(await second, 'second-ok')
  assert.deepEqual(order, ['a-start', 'a-end', 'b-start', 'b-end'])
})
