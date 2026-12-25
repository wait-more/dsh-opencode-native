import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseSseBlock, streamOpenCodeEvents } from '../../src/opencode/events.js'
import { createScopedShellObserver } from '../../src/opencode/scoped-shells.js'
import { createMirrorWorker } from '../../src/opencode/mirror-worker.js'
import { loadSessionMap, saveSessionMap } from '../../src/opencode/session-map.js'

// --- §9 unit: SSE parsing for the event types the mirror now consumes ---

test('parseSseBlock reads execution/step events with a top-level sessionID', () => {
  const exec = parseSseBlock(`event: session.execution.started\ndata: ${JSON.stringify({ type: 'session.execution.started', data: { sessionID: 'ses_x', executionID: 'ex1' } })}`)
  assert.equal(exec.type, 'session.execution.started')
  assert.equal(exec.sessionID, 'ses_x')

  const step = parseSseBlock(`data: ${JSON.stringify({ type: 'session.step.ended', data: { sessionID: 'ses_y', step: 2 } })}`)
  assert.equal(step.type, 'session.step.ended')
  assert.equal(step.sessionID, 'ses_y')

  const failed = parseSseBlock(`data: ${JSON.stringify({ type: 'session.execution.failed', data: { sessionID: 'ses_z' } })}`)
  assert.equal(failed.type, 'session.execution.failed')
  assert.equal(failed.sessionID, 'ses_z')
})

test('parseSseBlock reads shell lifecycle events; their sessionID is nested, not top-level', () => {
  const created = parseSseBlock(`event: shell.created\ndata: ${JSON.stringify({ type: 'shell.created', data: { info: { id: 'sh1', status: 'running', command: 'ls', cwd: 'C:\\w', metadata: { sessionID: 'ses_z' } } } })}`)
  assert.equal(created.type, 'shell.created')
  assert.equal(created.sessionID, null, 'shell.created has no top-level sessionID')
  assert.equal(created.payload.data.info.id, 'sh1')
  assert.equal(created.payload.data.info.metadata.sessionID, 'ses_z')

  const exited = parseSseBlock(`data: ${JSON.stringify({ type: 'shell.exited', data: { id: 'sh1', exit: 0, status: 'exited' } })}`)
  assert.equal(exited.type, 'shell.exited')
  assert.equal(exited.sessionID, null)
  assert.equal(exited.payload.data.id, 'sh1')
  assert.equal(exited.payload.data.exit, 0)

  const deleted = parseSseBlock(`data: ${JSON.stringify({ type: 'shell.deleted', data: { id: 'sh1' } })}`)
  assert.equal(deleted.type, 'shell.deleted')
  assert.equal(deleted.payload.data.id, 'sh1')

  assert.equal(parseSseBlock(': heartbeat'), null, 'heartbeat comment yields no event')
})

test('streamOpenCodeEvents with types:null yields every event type and reports heartbeat activity', async () => {
  const encoder = new TextEncoder()
  const block = (obj) => encoder.encode(`event: ${obj.type}\ndata: ${JSON.stringify(obj)}\n\n`)
  const heartbeat = encoder.encode(': heartbeat\n\n')
  const exec = { type: 'session.execution.started', data: { sessionID: 'ses_x' } }
  const shell = { type: 'shell.created', data: { info: { id: 'sh1', metadata: { sessionID: 'ses_x' } } } }
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(heartbeat)
      controller.enqueue(block(exec))
      controller.enqueue(heartbeat)
      controller.enqueue(block(shell))
      controller.close()
    },
  })
  const activity = []
  const events = []
  for await (const event of streamOpenCodeEvents({
    types: null,
    signal: new AbortController().signal,
    readService: async () => ({ url: 'http://127.0.0.1:1', password: 'p' }),
    fetchImpl: async () => ({ ok: true, status: 200, body }),
    onActivity: () => activity.push(1),
  })) events.push(event)
  assert.deepEqual(events.map((e) => e.type), ['session.execution.started', 'shell.created'], 'types:null passes execution and shell events')
  assert.equal(activity.length, 4, 'onActivity fired for each chunk including heartbeats')
})

// --- §9 integration: shell lifecycle events drive the scoped observer ---

test('scoped shell observer applies shell.created/exited/deleted events immediately', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-shell-ev-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    const oc = 'ses_shell'
    await saveSessionMap(new Map([[oc, { openCodeSessionId: oc, dshSessionId: 'dsh-shell', agentId: 'opencode', cwd: 'C:\\w', status: 'active' }]]), undefined, env)
    const observer = createScopedShellObserver({ ctx: {}, client: { async listShells() { return [] } }, env, logger: { warn() {} } })
    await observer.tick() // populates the session index from the map

    observer.handleShellEvent({ type: 'shell.created', payload: { type: 'shell.created', data: { info: { id: 'sh1', status: 'running', command: 'ls', cwd: 'C:\\w', metadata: { sessionID: oc } } } } })
    let list = observer.list()
    assert.equal(list.length, 1)
    assert.equal(list[0].id, 'sh1')
    assert.equal(list[0].dshSessionId, 'dsh-shell')
    assert.equal(list[0].command, 'ls')
    assert.equal(list[0].status, 'running')

    observer.handleShellEvent({ type: 'shell.exited', payload: { type: 'shell.exited', data: { id: 'sh1', exit: 0, status: 'exited' } } })
    list = observer.list()
    assert.equal(list[0].status, 'exited')
    assert.equal(list[0].exit, 0)

    observer.handleShellEvent({ type: 'shell.deleted', payload: { type: 'shell.deleted', data: { id: 'sh1' } } })
    assert.equal(observer.list().length, 0)

    // A shell for a session that is not (yet) mapped is ignored; the reconcile tick picks it up later.
    observer.handleShellEvent({ type: 'shell.created', payload: { type: 'shell.created', data: { info: { id: 'sh2', status: 'running', metadata: { sessionID: 'ses_unknown' } } } } })
    assert.equal(observer.list().length, 0)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

// --- §9 integration: an execution event triggers a targeted, debounced mirror sync ---

test('mirror worker mirrors new messages when an execution event arrives (event-driven, not polled)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-ev-sync-'))
  const env = { ...process.env, DSH_HOME: dir }
  let worker = null
  try {
    const oc = 'ses_ev'
    await saveSessionMap(new Map([[oc, { openCodeSessionId: oc, dshSessionId: 'dsh-ev', agentId: 'opencode', cwd: 'C:\\w', status: 'active', lastMirroredMessageId: 'm1' }]]), undefined, env)
    let messages = [{ id: 'm1', type: 'idle', time: { created: 10 } }]
    const appended = []

    // Controllable event source. It never calls onReady, so the only reconcile is
    // the single startup tick; everything after is driven by pushed events.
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

    worker = createMirrorWorker({
      ctx: { logger: { info() {}, warn() {} }, sessions: { get: () => ({ snapshotEvents: () => [] }) } },
      env,
      client: { async getRecentMessages() { return messages } },
      append: async (_ctx, dshId, msgs) => { appended.push({ dshId, ids: msgs.map((m) => m.id) }) },
      eventSource,
      intervalMs: 100000,      // the reconcile interval must not fire during the test
      eventSyncDebounceMs: 5,  // fast debounce so the test is quick
      eventRetryMs: 50,
    })
    worker.start()
    // Let the startup reconcile tick settle. Cursor is m1 (newest), so it mirrors nothing.
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(appended.length, 0, 'startup reconcile found nothing new')

    // Simulate new OpenCode activity, then push two events for the same session.
    // The Set-based pendingEventSync + debounce collapses them into one sync.
    messages = [
      { id: 'm3', type: 'idle', time: { created: 30 } },
      { id: 'm2', type: 'user', time: { created: 20 }, text: 'external' },
      { id: 'm1', type: 'idle', time: { created: 10 } },
    ]
    push({ type: 'session.execution.started', sessionID: oc, payload: { type: 'session.execution.started', data: { sessionID: oc } } })
    push({ type: 'session.step.ended', sessionID: oc, payload: { type: 'session.step.ended', data: { sessionID: oc } } })

    // The event-driven sync mirrors the new messages and persists the cursor
    // asynchronously. Poll until the cursor actually lands on disk so the check
    // does not race the worker's map save (which previously surfaced as a flaky
    // 'm1' !== 'm3' assertion, then an ENOTEMPTY cleanup race on a leaked worker).
    const deadline = Date.now() + 3000
    let persistedCursor
    while (Date.now() < deadline) {
      if (appended.length > 0) persistedCursor = (await loadSessionMap(undefined, env)).get(oc)?.lastMirroredMessageId
      if (persistedCursor === 'm3') break
      await new Promise((r) => setTimeout(r, 10))
    }
    assert.deepEqual(appended, [{ dshId: 'dsh-ev', ids: ['m2', 'm3'] }], 'event-driven sync mirrored the new messages')
    assert.equal(persistedCursor, 'm3', 'event-driven sync persisted the new cursor')
  } finally {
    if (worker) await worker.stopAndWait().catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }
})
