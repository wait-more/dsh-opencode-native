import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseSseBlock, streamOpenCodeEvents } from '../../src/opencode/events.js'
import { confirmOpenCodeDeleted, deleteNativeSession } from '../../src/opencode/deletion.js'
import { createMirrorWorker } from '../../src/opencode/mirror-worker.js'
import { loadSessionMap, saveSessionMap } from '../../src/opencode/session-map.js'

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
