import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { bootstrapOpenCodeNative, openCodeAgentRecord, acpSnapshotKey, OPEN_CODE_PROVIDER } from '../../src/opencode/bootstrap.js'
import { loadSessionRecords } from '../../src/acp/store.js'
import { dshSessionIdFor, loadSessionMap, saveSessionMap } from '../../src/opencode/session-map.js'

async function withHome(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-bootstrap-'))
  const old = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  try { return await fn(dir) } finally {
    if (old === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = old
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

test('bootstrap materializes missing roots, reuses existing, and seeds ACP session/load mapping', () => withHome(async (dir) => {
  const env = { ...process.env, DSH_HOME: dir, USERPROFILE: 'C:\\Users\\demo' }
  const agent = openCodeAgentRecord({ env })
  const calls = []
  const roots = [
    { id: 'ses_existing', title: 'Existing', location: { directory: 'C:\\work\\a' }, time: { created: 10, updated: 20 }, model: { providerID: 'opencode', id: 'm1' } },
    { id: 'ses_new', title: 'New', location: { directory: 'C:\\work\\b' }, time: { created: 11, updated: 21 }, model: { providerID: 'opencode', id: 'm2', variant: 'max' } },
  ]
  const client = {
    async fetchAllMessages(id) {
      assert.equal(id, 'ses_new')
      return [{ id: 'm_new', type: 'assistant' }, { id: 'm_user', type: 'user' }]
    },
  }
  const out = await bootstrapOpenCodeNative(null, {
    env, agent, client,
    discover: async () => roots,
    sessionExists: (id) => id === dshSessionIdFor('ses_existing'),
    materialize: async (args) => { calls.push(args); return {} },
    logger: { warn() {} },
  })
  assert.deepEqual(out.results, { discovered: 2, materialized: 1, reused: 1, restored: 0, failed: 0, deferred: 0 })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].dshSessionId, dshSessionIdFor('ses_new'))
  assert.equal(calls[0].provider, OPEN_CODE_PROVIDER)
  assert.deepEqual(calls[0].messages.map((m) => m.id), ['m_user', 'm_new'])
  assert.equal(calls[0].model.provider, 'acp-opencode')
  assert.equal(calls[0].model.model, 'opencode/m2')
  // OpenCode owns its variant; never copy it into DSH reasoningEffort.
  assert.equal(calls[0].model.reasoningEffort, undefined)
  const records = await loadSessionRecords()
  assert.equal(records.size, 2)
  const record = records.get(dshSessionIdFor('ses_new'))
  assert.equal(record.acpSessionId, 'ses_new')
  assert.equal(record.agentId, 'opencode')
  assert.equal(record.method, 'session/load')
  assert.equal(record.snapshotKey, acpSnapshotKey(agent))
  assert.equal(record.cwd, 'C:\\work\\b')
  assert.equal(out.map.get('ses_existing').status, 'active')
  assert.equal(out.map.get('ses_new').status, 'active')
}))

test('bootstrap records materialization failure without writing an ACP mapping', () => withHome(async (dir) => {
  const env = { ...process.env, DSH_HOME: dir }
  const agent = openCodeAgentRecord({ env })
  const out = await bootstrapOpenCodeNative(null, {
    env, agent,
    client: { async fetchAllMessages() { return [{ type: 'user', text: 'x' }, { type: 'idle' }] } },
    discover: async () => [{ id: 'ses_bad', title: 'Bad', location: { directory: 'C:\\b' }, time: { updated: 1 } }],
    sessionExists: () => false,
    materialize: async () => { throw new Error('disk full') },
    logger: { warn() {} },
  })
  assert.equal(out.results.failed, 1)
  assert.equal(out.map.get('ses_bad').status, 'error')
  assert.match(out.map.get('ses_bad').error, /disk full/)
  assert.equal((await loadSessionRecords()).size, 0)
}))

test('bootstrap limit defers remaining roots for a later pass', () => withHome(async (dir) => {
  const env = { ...process.env, DSH_HOME: dir }
  const agent = openCodeAgentRecord({ env })
  const roots = [1, 2, 3].map((n) => ({ id: `ses_${n}`, title: `T${n}`, location: { directory: `C:\\w${n}` }, time: { updated: n } }))
  const out = await bootstrapOpenCodeNative(null, {
    env, agent,
    client: {},
    discover: async () => roots,
    sessionExists: () => true,
    limit: 1,
    logger: { warn() {} },
  })
  assert.equal(out.results.reused, 1)
  assert.equal(out.results.deferred, 2)
  assert.equal(out.map.get('ses_2').status, 'pending')
  assert.equal((await loadSessionRecords()).size, 1)
}))

test('bootstrap restores mirrors archived by a temporary plugin disable', () => withHome(async (dir) => {
  const env = { ...process.env, DSH_HOME: dir }
  const agent = openCodeAgentRecord({ env })
  const dshId = dshSessionIdFor('ses_hidden')
  const archived = []
  await saveSessionMap(new Map([['ses_hidden', { openCodeSessionId: 'ses_hidden', dshSessionId: dshId, status: 'active', title: 'Hidden', cwd: 'C:\\w', mirrorHidden: true, lastMirroredMessageId: 'idle-1' }]]), undefined, env)
  const ctx = { get(name) { return name === 'workspaceRegistry' ? { async unarchiveSession(id) { archived.push(id) } } : undefined } }
  const out = await bootstrapOpenCodeNative(ctx, {
    env, agent, client: {},
    discover: async () => [{ id: 'ses_hidden', title: 'Hidden', location: { directory: 'C:\\w' }, time: { updated: 1 } }],
    sessionExists: () => true,
    noWorkspaceAttach: true, noTitleMarker: true, noPublish: true,
    logger: { warn() {} },
  })
  assert.deepEqual(archived, [dshId])
  assert.equal(out.results.restored, 1)
  assert.equal(out.map.get('ses_hidden').mirrorHidden, undefined)
  assert.equal((await loadSessionMap(undefined, env)).get('ses_hidden').mirrorHidden, undefined)
}))

test('bootstrap stops without materializing or writing when unloaded during history fetch', () => withHome(async (dir) => {
  const env = { ...process.env, DSH_HOME: dir }
  const agent = openCodeAgentRecord({ env })
  let cancelled = false
  let materialized = false
  const out = await bootstrapOpenCodeNative(null, {
    env, agent,
    client: { async fetchAllMessages() { cancelled = true; return [{ id: 'assistant-1', type: 'assistant' }, { id: 'user-1', type: 'user' }] } },
    discover: async () => [{ id: 'ses_cancelled', title: 'Cancelled', location: { directory: 'C:\\w' }, time: { updated: 1 } }],
    sessionExists: () => false,
    materialize: async () => { materialized = true },
    isCancelled: () => cancelled,
    logger: { warn() {} },
  })
  assert.equal(materialized, false)
  assert.equal(out.results.materialized, 0)
  assert.equal(out.results.failed, 0)
  assert.equal((await loadSessionRecords()).size, 0)
}))

test('bootstrap waits for a listed title and republishes active sessions after startup', () => withHome(async (dir) => {
  const env = { ...process.env, DSH_HOME: dir }
  const agent = openCodeAgentRecord({ env })
  const dshId = dshSessionIdFor('ses_title')
  await saveSessionMap(new Map([['ses_title', { openCodeSessionId: 'ses_title', dshSessionId: dshId, status: 'active', title: '正确的标题', cwd: 'C:\\w', lastMirroredMessageId: 'idle-1' }]]), undefined, env)
  let calls = 0
  const events = []
  const sc = {
    async list() {
      calls += 1
      if (calls === 1) return { items: [] }
      if (calls === 2) return { items: [{ sessionId: dshId, projections: { kind: 'cached', asOfSeq: 1, values: { title: '未命名' } } }] }
      return { items: [{ sessionId: dshId, projections: { kind: 'cached', asOfSeq: 1, values: { title: '正确的标题' } } }] }
    },
  }
  const ctx = {
    get(name) { return name === 'sessionController' ? sc : undefined },
    emit(name, payload) { events.push({ name, payload }) },
  }
  await bootstrapOpenCodeNative(ctx, {
    env, agent, client: {},
    discover: async () => [{ id: 'ses_title', title: '正确的标题', location: { directory: 'C:\\w' }, time: { updated: 1 } }],
    sessionExists: () => true,
    noWorkspaceAttach: true, noTitleMarker: true, noPublish: false,
    publishAttempts: 5, publishDelayMs: 1,
    logger: { warn() {} },
  })
  assert.equal(events.length, 2)
  assert.ok(events.every((event) => event.name === 'api-session/added'))
  assert.ok(events.every((event) => event.payload.projections.values.title === '正确的标题'))
}))

test('concurrent root imports serialize mapping updates and keep every active status', () => withHome(async (dir) => {
  const env = { ...process.env, DSH_HOME: dir }
  const agent = openCodeAgentRecord({ env })
  const roots = [
    { id: 'ses_parallel_a', title: 'A', location: { directory: 'C:\\a' }, time: { created: 1, updated: 1 } },
    { id: 'ses_parallel_b', title: 'B', location: { directory: 'C:\\b' }, time: { created: 2, updated: 2 } },
  ]
  const initial = new Map(roots.map((root) => [root.id, { openCodeSessionId: root.id, dshSessionId: dshSessionIdFor(root.id), status: 'hydrating', title: root.title, cwd: root.location.directory }]))
  await saveSessionMap(initial, undefined, env)
  const client = { async fetchAllMessages(id) { return [{ id: 'u_' + id, type: 'user', text: 'x', time: { created: 1 } }, { id: 'idle_' + id, type: 'idle', time: { created: 2 } }] } }
  await Promise.all(roots.map((root) => bootstrapOpenCodeNative(null, {
    env, agent, client,
    discover: async () => roots,
    only: [root.id],
    limit: 1,
    sessionExists: () => false,
    materialize: async () => { await new Promise((resolve) => setTimeout(resolve, 20)); return {} },
    noPublish: true,
    logger: { warn() {} },
  })))
  const saved = await loadSessionMap(undefined, env)
  assert.equal(saved.get('ses_parallel_a').status, 'active')
  assert.equal(saved.get('ses_parallel_b').status, 'active')
}))
