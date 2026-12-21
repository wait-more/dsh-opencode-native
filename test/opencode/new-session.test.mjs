import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createOpenCodeClient } from '../../src/opencode/source.js'
import { loadSessionMap, saveSessionMap } from '../../src/opencode/session-map.js'
import { createMirrorWorker } from '../../src/opencode/mirror-worker.js'
import { createAcpChatProvider } from '../../src/acp/chat-provider.js'
import {
  bindNewOpenCodeSession,
  isClaimedNewSession,
  isDshSessionId,
  isLegacyCustomSessionId,
  readNewSessionState,
  setNewSessionIntent,
} from '../../src/opencode/new-session.js'

const DSH_ID = '4f11b0e1-4e0d-4e92-82a0-7d5a2f20c001'
const LEGACY_DSH_ID = 'fb0eead1-5998-4a09-b8b7-9c45e88ca1e2'

function fakeAgent(events) {
  let current = { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'max' }
  const selected = []
  return {
    selected,
    session: { snapshotEvents: () => events },
    model: {
      current: () => current,
      select: (selection) => { current = selection; selected.push(selection) },
    },
  }
}

function fakeIntentManager() {
  return {
    async listModels() { return [{ id: 'opencode/model-a' }, { id: 'opencode/model-b' }] },
    async listAgents() {
      return { agents: [{ id: 'opencode', lastTest: { configOptions: [{ id: 'model', category: 'model', currentValue: 'opencode/model-b' }], models: [{ value: 'opencode/model-a' }, { value: 'opencode/model-b' }] } }] }
    },
  }
}

/** In-memory original service: lets OpenCode allocate canonical ids and keeps metadata markers. */
function fakeOpenCodeServer({ loseFirstResponse = false } = {}) {
  let counter = 0
  let lose = loseFirstResponse
  const sessions = new Map()
  const creates = []
  const deleted = []
  return {
    sessions, creates, deleted,
    async createSession(args) {
      assert.equal(Object.prototype.hasOwnProperty.call(args, 'id'), false, 'must not supply a custom OpenCode id')
      creates.push(args)
      const id = `ses_d6ee${String(++counter).padStart(4, '0')}ffeServerGenerated`
      const created = { id, title: '', location: args.location, metadata: args.metadata, time: { created: 100 + counter } }
      sessions.set(id, created)
      if (lose) { lose = false; throw new Error('response lost after create') }
      return created
    },
    async listRootSessions() { return [...sessions.values()] },
    async getSession(id) {
      const session = sessions.get(id)
      if (!session) throw Object.assign(new Error('not found'), { status: 404 })
      return session
    },
    async deleteSession(id) { deleted.push(id); sessions.delete(id); return true },
    async getRecentMessages() { throw new Error('must not fetch/import a claimed DSH-originated root') },
  }
}

test('OpenCode client asks the server to generate the id and stores creation metadata', async () => {
  const calls = []
  const fetch = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : null })
    if (init.method === 'POST') return new Response(JSON.stringify({ data: { id: 'ses_d6eeServerGenerated', title: 'New session', location: { directory: 'C:/work' }, metadata: { probe: 1 }, time: { created: 10 } } }), { status: 200, headers: { 'content-type': 'application/json' } })
    return new Response(null, { status: 204 })
  }
  const client = createOpenCodeClient({ url: 'http://127.0.0.1:9', password: 'secret' }, { fetch })
  const created = await client.createSession({ metadata: { probe: 1 }, location: { directory: 'C:/work' } })
  assert.equal(created.id, 'ses_d6eeServerGenerated')
  assert.equal(calls[0].method, 'POST')
  assert.equal(calls[0].url, 'http://127.0.0.1:9/api/session')
  assert.equal(calls[0].headers.Authorization, 'Basic ' + Buffer.from('opencode:secret').toString('base64'))
  assert.deepEqual(calls[0].body, { location: { directory: 'C:/work' }, metadata: { probe: 1 } })
  assert.equal(await client.deleteSession('ses_d6eeServerGenerated'), true)
  assert.equal(calls[1].method, 'DELETE')
  assert.equal(calls[1].url, 'http://127.0.0.1:9/api/session/ses_d6eeServerGenerated')
})

test('DSH id formats and legacy custom OpenCode ids are recognized', () => {
  assert.equal(isDshSessionId('session-396b6568-3053-481e-8d17-c9383248c6e5'), true)
  assert.equal(isDshSessionId(DSH_ID), true)
  assert.equal(isDshSessionId('session-not-a-uuid'), false)
  assert.equal(isLegacyCustomSessionId('ses_dsh' + 'a'.repeat(24)), true)
  assert.equal(isLegacyCustomSessionId('ses_d6ee09c5affeServerGenerated'), false)
})

test('toggle captures/restores the DSH model without changing the global default', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-new-intent-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    const events = []
    const agent = fakeAgent(events)
    const ctx = { get(name) { return name === 'agents' ? { get: (id) => id === DSH_ID ? agent : undefined } : null } }
    const on = await setNewSessionIntent({ ctx, manager: fakeIntentManager(), sessionId: DSH_ID, enabled: true, env })
    assert.equal(on.enabled, true)
    assert.deepEqual(on.selection, { provider: 'acp-opencode', model: 'opencode/model-b' })
    assert.deepEqual(agent.selected, [{ provider: 'acp-opencode', model: 'opencode/model-b' }])
    assert.deepEqual((await readNewSessionState(env)).sessions[DSH_ID].previous, { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'max' })
    const off = await setNewSessionIntent({ ctx, manager: fakeIntentManager(), sessionId: DSH_ID, enabled: false, env })
    assert.equal(off.enabled, false)
    assert.deepEqual(agent.selected[1], { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'max' })
    assert.equal((await readNewSessionState(env)).sessions[DSH_ID], undefined)
    events.push({ type: 'user/message', data: { source: { kind: 'runtime-context' } } }, { type: 'user/message', data: { source: { kind: 'ptc-mode' } } }, { type: 'user/message', data: { source: { kind: 'user' } } })
    await assert.rejects(() => setNewSessionIntent({ ctx, manager: fakeIntentManager(), sessionId: DSH_ID, enabled: true, env }), /blank DSH session/)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('new-session toggle probes an empty OpenCode catalog before choosing a model', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-new-probe-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    const agent = fakeAgent([])
    let discovered = false
    const probes = []
    const manager = {
      async listModels(provider) {
        assert.equal(provider, 'acp-opencode')
        return discovered
          ? [{ id: 'default', name: 'Default model' }, { id: 'opencode/model-a' }, { id: 'opencode/model-b' }]
          : [{ id: 'default', name: 'Default model' }]
      },
      async testAgent(id) {
        probes.push(id)
        discovered = true
        return { agentId: id, test: { ok: true, models: [{ value: 'opencode/model-a' }, { value: 'opencode/model-b' }] } }
      },
      async listAgents() { return { agents: [] } },
    }
    const ctx = { get(name) { return name === 'agents' ? { get: (id) => id === DSH_ID ? agent : undefined } : null } }
    const on = await setNewSessionIntent({ ctx, manager, sessionId: DSH_ID, enabled: true, env })
    assert.deepEqual(probes, ['opencode'])
    assert.equal(on.enabled, true)
    assert.deepEqual(on.selection, { provider: 'acp-opencode', model: 'opencode/model-a' })
    assert.deepEqual(agent.selected, [{ provider: 'acp-opencode', model: 'opencode/model-a' }])
    assert.equal((await readNewSessionState(env)).sessions[DSH_ID].model, 'opencode/model-a')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('new-session toggle reports probe failure without changing model or intent state', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-new-probe-fail-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    const agent = fakeAgent([])
    const manager = {
      async listModels() { return [{ id: 'default', name: 'Default model' }] },
      async testAgent(id) { return { agentId: id, test: { ok: false, error: 'opencode exited with code 1' } } },
    }
    const ctx = { get(name) { return name === 'agents' ? { get: (id) => id === DSH_ID ? agent : undefined } : null } }
    await assert.rejects(
      () => setNewSessionIntent({ ctx, manager, sessionId: DSH_ID, enabled: true, env }),
      /OpenCode model discovery failed: opencode exited with code 1/,
    )
    assert.deepEqual(agent.selected, [])
    assert.equal((await readNewSessionState(env)).sessions[DSH_ID], undefined)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('new-session toggle uses an already discovered catalog without running a probe', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-new-no-probe-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    const agent = fakeAgent([])
    let probes = 0
    const manager = {
      async listModels() { return [{ id: 'default' }, { id: 'opencode/model-a' }] },
      async testAgent() { probes += 1; throw new Error('must not probe') },
      async listAgents() { return { agents: [] } },
    }
    const ctx = { get(name) { return name === 'agents' ? { get: (id) => id === DSH_ID ? agent : undefined } : null } }
    const on = await setNewSessionIntent({ ctx, manager, sessionId: DSH_ID, enabled: true, env })
    assert.equal(probes, 0)
    assert.equal(on.selection.model, 'opencode/model-a')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('new-session toggle forces refreshModels even when a cached catalog exists and uses newly discovered models', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-new-force-refresh-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    const agent = fakeAgent([])
    let refreshed = false
    let refreshCalls = 0
    const manager = {
      async refreshModels(provider) {
        assert.equal(provider, 'acp-opencode')
        refreshCalls += 1
        refreshed = true
        return { ok: true, error: null }
      },
      async listModels() {
        return refreshed ? [{ id: 'default' }, { id: 'opencode/new-model' }] : [{ id: 'default' }, { id: 'opencode/old-model' }]
      },
      async listAgents() { return { agents: [] } },
      async testAgent() { throw new Error('force refresh must use refreshModels') },
    }
    const ctx = { get(name) { return name === 'agents' ? { get: (id) => id === DSH_ID ? agent : undefined } : null } }
    const on = await setNewSessionIntent({ ctx, manager, sessionId: DSH_ID, enabled: true, env })
    assert.equal(refreshCalls, 1)
    assert.equal(on.selection.model, 'opencode/new-model')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('new-session toggle keeps a usable cached catalog when forced refresh fails', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-new-refresh-fallback-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    const agent = fakeAgent([])
    const manager = {
      async refreshModels() { return { ok: false, error: 'probe timed out' } },
      async listModels() { return [{ id: 'default' }, { id: 'opencode/cached-model' }] },
      async listAgents() { return { agents: [] } },
    }
    const ctx = { get(name) { return name === 'agents' ? { get: (id) => id === DSH_ID ? agent : undefined } : null } }
    const on = await setNewSessionIntent({ ctx, manager, sessionId: DSH_ID, enabled: true, env })
    assert.equal(on.selection.model, 'opencode/cached-model')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('first prompt uses server-generated id, recovers a lost create response by metadata, and blocks auto-import while claimed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-new-bind-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    const events = []
    const agent = fakeAgent(events)
    let records = new Map()
    const remembered = []
    const ctx = {
      get(name) { return name === 'agents' ? { get: (id) => id === DSH_ID ? agent : undefined } : null },
      sessions: { get: (id) => id === DSH_ID ? agent.session : null },
    }
    const manager = fakeIntentManager()
    await setNewSessionIntent({ ctx, manager, sessionId: DSH_ID, enabled: true, env })
    // DSH has already committed the injection reminders and the genuine first prompt when the model call starts.
    events.push({ type: 'user/message', data: { source: { kind: 'runtime-context' } } }, { type: 'user/message', data: { source: { kind: 'ptc-mode' } } }, { type: 'user/message', data: { source: { kind: 'user' } } })
    const server = fakeOpenCodeServer({ loseFirstResponse: true })
    const options = { ctx, agent: { id: 'opencode' }, sessionId: DSH_ID, cwd: 'C:/work', snapshotKey: 'snap', readSessionRecord: (id) => records.get(id) ?? null, rememberSession: async (id, rec) => { records.set(id, rec); remembered.push(rec) }, env, logger: { info() {}, warn() {} }, client: server }

    await assert.rejects(() => bindNewOpenCodeSession(options), /response lost/)
    assert.equal(server.creates.length, 1)
    assert.deepEqual(server.creates[0].location, { directory: 'C:/work' })
    const marker = server.creates[0].metadata.dshOpencodeNative
    assert.equal(marker.dshSessionId, DSH_ID)
    assert.match(marker.creationId, /^[0-9a-f-]{36}$/)
    const ocId = [...server.sessions.keys()][0]
    assert.match(ocId, /^ses_d6ee/)
    assert.equal((await loadSessionMap(undefined, env)).size, 0)
    assert.equal(await isClaimedNewSession(env, ocId, server), true)

    let imported = 0
    const worker = createMirrorWorker({
      ctx, env, logger: { info() {}, warn() {} }, client: server,
      importSession: async () => { imported += 1; throw new Error('must not import') },
    })
    await worker.tick()
    assert.equal(imported, 0)
    worker.stop()

    // The first response was lost. The retry finds the already-created root via
    // metadata instead of creating another one; concurrent callers share it.
    const [first, second] = await Promise.all([bindNewOpenCodeSession(options), bindNewOpenCodeSession(options)])
    assert.equal(first.openCodeSessionId, ocId)
    assert.equal(second.openCodeSessionId, ocId)
    assert.equal(first.existing, false)
    assert.equal(server.creates.length, 1)
    const map = await loadSessionMap(undefined, env)
    assert.equal(map.size, 1)
    assert.equal(map.get(ocId).dshSessionId, DSH_ID)
    assert.equal(map.get(ocId).status, 'active')
    assert.match(map.get(ocId).createdAt.toString(), /^\d+$/)
    assert.equal(records.get(DSH_ID).acpSessionId, ocId)
    assert.equal(records.get(DSH_ID).cwd, 'C:/work')
    assert.equal(remembered.length, 1)
    assert.equal((await readNewSessionState(env)).sessions[DSH_ID], undefined)
    assert.equal(await isClaimedNewSession(env, ocId, server), false)

    // A missing in-memory ACP record for an already saved mapping is repaired without creating a second OpenCode root.
    records = new Map()
    events.push({ type: 'assistant/message' })
    const again = await bindNewOpenCodeSession(options)
    assert.equal(again.existing, true)
    assert.equal(server.creates.length, 1)
    assert.equal(records.get(DSH_ID).acpSessionId, ocId)
    // A non-intent DSH session is never silently created/imported.
    const other = '7b0eead1-5998-4a09-b8b7-9c45e88ca1e3'
    assert.equal(await bindNewOpenCodeSession({ ...options, sessionId: other }), null)
    assert.equal(server.creates.length, 1)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('legacy custom-id mapping is repaired on next use and the invalid root is retired', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-new-legacy-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    const legacyOcId = 'ses_dsh' + 'a'.repeat(24)
    await saveSessionMap(new Map([[legacyOcId, { openCodeSessionId: legacyOcId, dshSessionId: LEGACY_DSH_ID, agentId: 'opencode', cwd: 'C:/work', status: 'active', updatedAt: 1 }]]), undefined, env)
    const server = fakeOpenCodeServer()
    const records = new Map([[LEGACY_DSH_ID, { acpSessionId: legacyOcId }]])
    const options = {
      ctx: { get() { return null }, sessions: { get() { return null } } },
      agent: { id: 'opencode' }, sessionId: LEGACY_DSH_ID, cwd: 'C:/work', snapshotKey: 'snap',
      readSessionRecord: (id) => records.get(id) ?? null,
      rememberSession: async (id, rec) => { records.set(id, rec) }, env, logger: { info() {}, warn() {} }, client: server,
    }
    // No composer intent and no blank/first-turn check: an already-used failed legacy draft is repaired.
    const repaired = await bindNewOpenCodeSession(options)
    assert.equal(repaired.repairedFrom, legacyOcId)
    const newId = repaired.openCodeSessionId
    assert.match(newId, /^ses_d6ee/)
    assert.equal(server.creates.length, 1)
    assert.deepEqual(server.deleted, [legacyOcId])
    const map = await loadSessionMap(undefined, env)
    assert.equal(map.size, 1)
    assert.equal(map.has(legacyOcId), false)
    assert.equal(map.get(newId).dshSessionId, LEGACY_DSH_ID)
    assert.equal(records.get(LEGACY_DSH_ID).acpSessionId, newId)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('OpenCode chat provider invokes lazy binding before opening an ACP connection', async () => {
  const calls = []
  const ctx = {
    get(name) {
      if (name === 'subprocess') return {}
      return undefined
    },
    on() { return () => {} },
  }
  const provider = createAcpChatProvider({
    ctx,
    logger: { info() {}, warn() {} },
    readAgents: () => [{ id: 'opencode', name: 'OpenCode', command: 'opencode', args: ['acp'], env: {}, enabled: true, permission: 'allow', model: null, cwd: null }],
    readSessionOptions: () => null,
    bindOpenCodeSession: async (args) => { calls.push(args); throw new Error('original service unavailable') },
  })
  provider.sync()
  const chunks = []
  for await (const chunk of provider.stream({
    provider: 'acp-opencode', model: 'opencode/model-a', sessionId: DSH_ID,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    signal: new AbortController().signal,
  })) chunks.push(chunk)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].sessionId, DSH_ID)
  assert.equal(calls[0].agent.id, 'opencode')
  const finish = chunks.find((chunk) => chunk.type === 'finish')
  assert.match(finish.reason.failure.message, /Could not start OpenCode session: original service unavailable/)
  await provider.dispose()
})
