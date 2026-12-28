import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseSseBlock, streamOpenCodeEvents } from '../../src/opencode/events.js'
import { confirmOpenCodeDeleted, deleteNativeSession, cleanupAllNativeMirrors, hideAllNativeMirrors, removePluginStateDir } from '../../src/opencode/deletion.js'
import { clearUninstallMarker, readUninstallMarker, writeUninstallMarker } from '../../src/opencode/unload-marker.js'
import { createMirrorWorker } from '../../src/opencode/mirror-worker.js'
import { loadSessionMap, saveSessionMap } from '../../src/opencode/session-map.js'
import { loadConfig, loadSessionRecords, saveConfig, saveSessionRecords } from '../../src/acp/store.js'
import { classifyBundleUnload, isHostShuttingDown, waitForBundleRemoval } from '../../src/opencode/unload.js'

test('SSE parser reads authoritative session.deleted payload across chunk boundaries', async () => {
  const payload = { type: 'session.deleted', data: { sessionID: 'ses_gone' }, durable: { seq: 1 } }
  assert.deepEqual(parseSseBlock(`event: session.deleted\ndata: ${JSON.stringify(payload)}`), { type: 'session.deleted', sessionID: 'ses_gone', payload })
  const encoder = new TextEncoder()
  const bytes = encoder.encode(`event: session.deleted\r\ndata: ${JSON.stringify(payload)}\r\n\r\n`)
  const body = new ReadableStream({ start(controller) { controller.enqueue(bytes.subarray(0, 17)); controller.enqueue(bytes.subarray(17)); controller.close() } })
  const events = []
  for await (const event of streamOpenCodeEvents({ signal: new AbortController().signal, readService: async () => ({ url: 'http://127.0.0.1:1', password: 'p' }), fetchImpl: async () => ({ ok: true, status: 200, body }) })) events.push(event)
  assert.equal(events.length, 1)
  assert.equal(events[0].type, 'session.deleted')
  assert.equal(events[0].sessionID, 'ses_gone')
})

test('deletion is confirmed only on 404, never on transient errors or live session', async () => {
  assert.equal((await confirmOpenCodeDeleted({ async getSession() { throw Object.assign(new Error('x'), { status: 404 }) } }, 'ses_x')).confirmed, true)
  assert.equal((await confirmOpenCodeDeleted({ async getSession() { return { id: 'ses_x' } } }, 'ses_x')).confirmed, false)
  const alive = await confirmOpenCodeDeleted({ async getSession() { return { id: 'ses_x', model: { id: 'm', providerID: 'p', variant: 'high' } } } }, 'ses_x')
  assert.equal(alive.confirmed, false)
  assert.deepEqual(alive.session, { id: 'ses_x', model: { id: 'm', providerID: 'p', variant: 'high' } }, 'the fetched session rides along for backfill callers')
  const transient = await confirmOpenCodeDeleted({ async getSession() { throw Object.assign(new Error('x'), { status: 503 }) } }, 'ses_x')
  assert.equal(transient.confirmed, false)
  assert.ok(transient.error)
})

test('deleteNativeSession cancels/evicts Agent, detaches workspace, removes native files and emits removal', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-delete-'))
  const id = '12345678-1234-4234-8234-123456789abc'
  const home = join(dir, '.dsh')
  const sessionDir = join(home, 'sessions', '--C-work--', id)
  const cache = join(home, 'storages', 'session_projcache', 'sessions', `${id}.json`)
  await mkdir(sessionDir, { recursive: true })
  await mkdir(join(home, 'storages', 'session_projcache', 'sessions'), { recursive: true })
  await writeFile(join(sessionDir, 'session.v4.jsonl.zstd'), 'x')
  await writeFile(cache, '{}')
  const calls = []
  const agent = { cancel: async (reason) => { calls.push('cancel:' + reason.kind) }, whenIdle: async () => { calls.push('idle') } }
  const agents = { store: new Map([[id, { agent }]]), get: (key) => key === id ? agent : undefined, detachEntered: (entry) => { calls.push('evict-agent'); agents.store.delete(id) } }
  const session = { id }
  const sessions = { get: (key) => key === id ? session : undefined, flush: async () => { calls.push('flush') }, store: new Map([[id, { detach: async () => { calls.push('detach-session'); sessions.store.delete(id) } }]]) }
  const workspace = { sessionIds: [id], detachSession: async (key) => { calls.push('detach-workspace:' + key) } }
  const registry = { list: () => [workspace], unarchiveSession: async (key) => { calls.push('unarchive:' + key) } }
  const ctx = { get(name) { return name === 'agents' ? agents : name === 'workspaceRegistry' ? registry : undefined }, sessions, emit(name, payload) { calls.push(name + ':' + payload) } }
  const result = await deleteNativeSession(ctx, { dshSessionId: id, openCodeSessionId: 'ses_gone' }, { env: { ...process.env, DSH_HOME: home }, logger: { warn() {} } })
  assert.equal(result.deleted, true)
  assert.equal(result.filesRemoved, 1)
  assert.deepEqual(calls, ['cancel:disposed', 'idle', 'evict-agent', 'flush', 'detach-session', 'unarchive:' + id, 'detach-workspace:' + id, 'api-session/removed:' + id])
  await assert.rejects(access(sessionDir))
  await assert.rejects(access(cache))
  await rm(dir, { recursive: true, force: true })
})

test('worker reconciles confirmed deletions, keeps live sessions, and ignores transient failure', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-reconcile-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    await saveSessionMap(new Map([
      ['ses_gone', { openCodeSessionId: 'ses_gone', dshSessionId: 'dsh-gone', agentId: 'opencode', cwd: 'C:\\w', status: 'active' }],
      ['ses_live', { openCodeSessionId: 'ses_live', dshSessionId: 'dsh-live', agentId: 'opencode', cwd: 'C:\\w', status: 'active' }],
      ['ses_unknown', { openCodeSessionId: 'ses_unknown', dshSessionId: 'dsh-unknown', agentId: 'opencode', cwd: 'C:\\w', status: 'active' }],
    ]), undefined, env)
    const deleted = []
    const logger = { info() {}, warn() {} }
    const worker = createMirrorWorker({
      ctx: { logger }, env, logger,
      client: { async getSession(id) { if (id === 'ses_gone') throw Object.assign(new Error('not found'), { status: 404 }); if (id === 'ses_live') return { id }; throw Object.assign(new Error('upstream timeout'), { status: 503 }) }, async getRecentMessages() { return [] } },
      deleteNative: async (_ctx, mapping) => { deleted.push(mapping.dshSessionId) },
    })
    await worker.tick()
    assert.deepEqual(deleted, ['dsh-gone'])
    const left = await loadSessionMap(undefined, env)
    assert.deepEqual([...left.keys()].sort(), ['ses_live', 'ses_unknown'])
    worker.stop()
    } finally { await rm(dir, { recursive: true, force: true }) }
  })

test('uninstall cleanup clears derived DSH mirrors and plugin state without deleting OpenCode sources', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-uninstall-'))
  const home = join(dir, '.dsh')
  const env = { ...process.env, DSH_HOME: home }
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const first = '11111111-1111-4111-8111-111111111111'
    const second = '22222222-2222-4222-8222-222222222222'
    await saveSessionMap(new Map([
      ['ses_first', { openCodeSessionId: 'ses_first', dshSessionId: first, agentId: 'opencode', cwd: 'C:\\w', status: 'active', title: 'First' }],
      ['ses_second', { openCodeSessionId: 'ses_second', dshSessionId: second, agentId: 'opencode', cwd: 'C:\\w', status: 'active', title: 'Second' }],
    ]), undefined, env)
    await saveSessionRecords(new Map([
      [first, { acpSessionId: 'ses_first', agentId: 'opencode' }],
      [second, { acpSessionId: 'ses_second', agentId: 'opencode' }],
    ]))
    for (const id of [first, second]) {
      await mkdir(join(home, 'sessions', '--C-work--', id), { recursive: true })
      await writeFile(join(home, 'sessions', '--C-work--', id, 'session.v4.jsonl.zstd'), 'x')
      await mkdir(join(home, 'storages', 'session_projcache', 'sessions'), { recursive: true })
      await writeFile(join(home, 'storages', 'session_projcache', 'sessions', `${id}.json`), '{}')
    }
    await mkdir(join(home, 'opencode-native'), { recursive: true })
    await writeFile(join(home, 'opencode-native', 'new-sessions.json'), JSON.stringify({ version: 1, sessions: {} }, null, 2) + '\n')
    await writeFile(join(home, 'opencode-native', 'import-trace.log'), 'trace line\n')
    await writeFile(join(home, 'opencode-native', 'sessions.json.123.456.tmp'), 'stale temp\n')
    await saveConfig({
      version: 1,
      agents: [
        { id: 'opencode', name: 'OpenCode', command: 'opencode', enabled: true },
        { id: 'other-agent', name: 'Other', command: 'other', enabled: true },
      ],
      defaultAgent: 'opencode',
    })

    const removed = []
    const agent = { cancel: async () => {}, whenIdle: async () => {} }
    const agents = { store: new Map(), get: () => agent, detachEntered: () => {} }
    const sessions = { get: () => undefined, flush: async () => {}, store: new Map() }
    const registry = { list: () => [], unarchiveSession: async () => {} }
    const ctx = { get(name) { return name === 'agents' ? agents : name === 'workspaceRegistry' ? registry : undefined }, sessions, emit(name, payload) { removed.push(payload) } }
    const result = await cleanupAllNativeMirrors({ ctx, env, logger: { info() {}, warn() {} } })

    assert.equal(result.cleared, 2)
    assert.deepEqual(removed, [first, second])
    assert.equal(result.agentRegistrationRemoved, true)
    assert.equal((await loadSessionMap(undefined, env)).size, 0)
    assert.equal((await loadSessionRecords()).size, 0)
    await assert.rejects(access(join(home, 'sessions', '--C-work--', first)))
    await assert.rejects(access(join(home, 'sessions', '--C-work--', second)))
    await assert.rejects(access(join(home, 'storages', 'session_projcache', 'sessions', `${first}.json`)))
    await assert.rejects(access(join(home, 'opencode-native', 'new-sessions.json')))
    // The plugin's own agent registration must not survive as a ghost entry.
    const config = await loadConfig()
    assert.deepEqual(config.agents.map((entry) => entry.id), ['other-agent'])
    assert.equal(config.defaultAgent, 'other-agent')
    // The final step removes the whole state directory: traces, journal and
    // stray atomic-write temporaries go with it.
    const stateDir = await removePluginStateDir({ env, logger: { warn() {} } })
    assert.equal(stateDir.removed, true)
    await assert.rejects(access(join(home, 'opencode-native')))
    } finally {
      if (previousHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previousHome
      await rm(dir, { recursive: true, force: true })
    }
  })

test('uninstall cleanup can preserve mirrors when explicitly requested', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-uninstall-keep-'))
  const env = { ...process.env, DSH_HOME: dir, DSH_OPENCODE_NATIVE_KEEP_MIRRORS: '1' }
  try {
    await saveSessionMap(new Map([['ses_keep', { openCodeSessionId: 'ses_keep', dshSessionId: '33333333-3333-4333-8333-333333333333', agentId: 'opencode', cwd: 'C:\\w', status: 'active' }]]), undefined, env)
    const result = await cleanupAllNativeMirrors({ ctx: { get() { return undefined }, sessions: { get() { return undefined }, flush: async () => {} }, emit() {} }, env, logger: { info() {}, warn() {} } })
    assert.equal(result.skipped, true)
    assert.equal(result.cleared, 0)
    assert.equal((await loadSessionMap(undefined, env)).size, 1)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('pending-uninstall marker round-trips and clears idempotently', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-marker-'))
  const env = { ...process.env, DSH_HOME: join(dir, '.dsh') }
  try {
    assert.equal(await readUninstallMarker(env), null)
    const path = await writeUninstallMarker(env)
    assert.match(path, /opencode-native[\\/]pending-uninstall\.json$/)
    const marker = await readUninstallMarker(env)
    assert.equal(marker.package, 'dsh-opencode-native')
    assert.equal(typeof marker.startedAt, 'number')
    await clearUninstallMarker(env)
    assert.equal(await readUninstallMarker(env), null)
    await clearUninstallMarker(env) // idempotent: absent is fine
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('removePluginStateDir deletes the whole plugin state directory and tolerates absence', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-statedir-'))
  const env = { ...process.env, DSH_HOME: join(dir, '.dsh') }
  try {
    const state = join(dir, '.dsh', 'opencode-native')
    await mkdir(state, { recursive: true })
    await writeFile(join(state, 'import-trace.log'), 'x')
    await writeFile(join(state, 'mirror-journal.json'), '{}')
    const first = await removePluginStateDir({ env, logger: { warn() {} } })
    assert.equal(first.removed, true)
    await assert.rejects(access(state))
    const second = await removePluginStateDir({ env, logger: { warn() {} } })
    assert.equal(second.removed, true) // force:true tolerates an absent directory
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('temporary disable hides mirrors without deleting native files or mappings', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-hide-'))
  const home = join(dir, '.dsh')
  const env = { ...process.env, DSH_HOME: home }
  try {
    const id = '44444444-4444-4444-8444-444444444444'
    await saveSessionMap(new Map([['ses_hidden', { openCodeSessionId: 'ses_hidden', dshSessionId: id, agentId: 'opencode', cwd: 'C:\\w', status: 'active', title: 'Hidden' }]]), undefined, env)
    const sessionDir = join(home, 'sessions', '--C-work--', id)
    await mkdir(sessionDir, { recursive: true })
    await writeFile(join(sessionDir, 'session.v4.jsonl.zstd'), 'keep')
    const calls = []
    const registry = { archiveSession: async (key, options) => { calls.push(`archive:${key}:${options.stopActivity}`) } }
    const ctx = { get(name) { return name === 'workspaceRegistry' ? registry : undefined }, sessions: { get() { return undefined } }, emit(name, payload) { calls.push(name + ':' + payload) } }
    const result = await hideAllNativeMirrors({ ctx, env, logger: { warn() {} } })
    assert.equal(result.hidden, 1)
    assert.deepEqual(calls, [`archive:${id}:true`, `api-session/removed:${id}`])
    const saved = await loadSessionMap(undefined, env)
    assert.equal(saved.get('ses_hidden').mirrorHidden, true)
    await access(join(sessionDir, 'session.v4.jsonl.zstd'))
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('temporary disable preserves sessions that the user had already archived', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-hide-user-archive-'))
  const env = { ...process.env, DSH_HOME: join(dir, '.dsh') }
  try {
    const userArchived = '55555555-5555-4555-8555-555555555555'
    const pluginHidden = '66666666-6666-4666-8666-666666666666'
    await saveSessionMap(new Map([
      ['ses_user_archived', { openCodeSessionId: 'ses_user_archived', dshSessionId: userArchived, status: 'active', title: 'User archived' }],
      ['ses_plugin_hidden', { openCodeSessionId: 'ses_plugin_hidden', dshSessionId: pluginHidden, status: 'active', title: 'Plugin hidden' }],
    ]), undefined, env)
    const archivedCalls = []
    const registry = { archivedSessionIds: [userArchived], archiveSession: async (id) => { archivedCalls.push(id) } }
    const ctx = { get(name) { return name === 'workspaceRegistry' ? registry : undefined }, sessions: { get() { return undefined } }, emit() {} }
    const result = await hideAllNativeMirrors({ ctx, env, logger: { warn() {} } })
    assert.equal(result.hidden, 1)
    assert.deepEqual(archivedCalls, [pluginHidden])
    const saved = await loadSessionMap(undefined, env)
    assert.equal(saved.get('ses_user_archived').mirrorHidden, undefined)
    assert.equal(saved.get('ses_plugin_hidden').mirrorHidden, true)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('unload classification distinguishes selected bundle, in-flight removal, and missing package', async () => {
  let state = { name: 'dsh-opencode-native', installed: true, enabled: true, availability: 'profile' }
  const pluginManager = { async listBundles() { return [state] } }
  assert.equal(await classifyBundleUnload(pluginManager), 'temporary-disable')
  state = { name: 'dsh-opencode-native', installed: true, enabled: false, availability: 'profile' }
  assert.equal(await classifyBundleUnload(pluginManager), 'maybe-uninstall')
  state = { name: 'dsh-opencode-native', installed: false, enabled: false, availability: 'missing' }
  assert.equal(await classifyBundleUnload(pluginManager), 'uninstall')
  let polls = 0
  const removing = { async listBundles() { polls += 1; return polls < 2 ? [{ name: 'dsh-opencode-native', installed: true, enabled: false }] : [] } }
  assert.equal(await waitForBundleRemoval(removing, 'dsh-opencode-native', { attempts: 5, intervalMs: 1 }), true)
})

test('host shutdown detection distinguishes whole-tree disposal from individual plugin unload', () => {
  const activeRoot = { state: 2 }
  const unloadingRoot = { state: 5 }
  const disposedRoot = { state: 4 }
  const pluginFiber = { state: 5, parent: { fiber: activeRoot } }
  assert.equal(isHostShuttingDown({ fiber: pluginFiber }), false)
  assert.equal(isHostShuttingDown({ fiber: { state: 5, parent: { fiber: unloadingRoot } } }), true)
  assert.equal(isHostShuttingDown({ fiber: { state: 5, parent: { fiber: disposedRoot } } }), true)
  const middle = { state: 5, parent: { fiber: unloadingRoot } }
  assert.equal(isHostShuttingDown({ fiber: { state: 5, parent: { fiber: middle } } }), true)
  assert.equal(isHostShuttingDown({}), false)
})

test('created event keeps root parentless session and ignores child sessions', () => {
  const root = parseSseBlock('data: ' + JSON.stringify({ type: 'session.created', data: { sessionID: 'ses_root', title: '新会话' } }))
  assert.equal(root.type, 'session.created')
  assert.equal(root.sessionID, 'ses_root')
  assert.equal(root.parentID, undefined)
  const child = parseSseBlock('data: ' + JSON.stringify({ type: 'session.created', data: { sessionID: 'ses_child', parentID: 'ses_root' } }))
  assert.equal(child.parentID, 'ses_root')
})

test('worker detects new root session, waits for first complete turn, imports and switches to live mirror', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-new-import-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    await saveSessionMap(new Map(), undefined, env)
    let messages = []
    const events = []
    const logger = { info() {}, warn() {} }
    const worker = createMirrorWorker({
      ctx: { logger }, env, logger, pendingImportRetryMs: 1,
      client: {
        async listRootSessions() { return [{ id: 'ses_new', title: 'New OC session' }] },
        async getSession(id) { return id === 'ses_new' ? { id } : null },
        async getRecentMessages(id, opts) { return opts?.limit === 20 ? messages : [] },
      },
      importSession: async (_ctx, id) => {
        events.push('import:' + id)
        const current = await loadSessionMap(undefined, env)
        current.set(id, { openCodeSessionId: id, dshSessionId: 'dsh-new', agentId: 'opencode', cwd: 'C:\\w', status: 'active', title: 'New OC session', lastMirroredMessageId: 'idle1' })
        await saveSessionMap(current, undefined, env)
        return { results: { materialized: 1 } }
      },
      append: async () => { events.push('mirror') },
    })
    await worker.tick()
    assert.deepEqual(events, []) // session exists, but has no completed turn yet
    messages = [{ id: 'idle1', type: 'idle', time: { created: 30 } }, { id: 'a1', type: 'assistant', finish: 'stop', time: { created: 20, completed: 21 }, content: [{ type: 'text', text: 'hi' }] }, { id: 'u1', type: 'user', time: { created: 10 }, text: 'hello' }]
    await new Promise((resolve) => setTimeout(resolve, 8))
    await worker.tick()
    assert.deepEqual(events, ['import:ses_new'])
    const saved = await loadSessionMap(undefined, env)
    assert.equal(saved.get('ses_new')?.status, 'active')
    worker.stop()
  } finally { await rm(dir, { recursive: true, force: true }) }
})
