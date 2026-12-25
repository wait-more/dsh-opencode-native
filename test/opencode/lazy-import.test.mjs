import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openCodeAgentRecord } from '../../src/opencode/bootstrap.js'
import { discoverLazyOpenCodeSessions, createImportQueue, dueImportRetries } from '../../src/opencode/lazy-import.js'
import { resolveImportConcurrency } from '../../src/opencode/concurrency.js'
import { loadSessionMap, saveSessionMap, dshSessionIdFor } from '../../src/opencode/session-map.js'

async function withHome(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-lazy-'))
  const old = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  try { return await fn(dir) } finally {
    if (old === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = old
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

test('lazy discovery persists pending mappings immediately without downloading history', () => withHome(async (dir) => {
  const env = { ...process.env, DSH_HOME: dir }
  const agent = openCodeAgentRecord({ env })
  const oldId = dshSessionIdFor('ses_existing')
  await saveSessionMap(new Map([
    ['ses_existing', { openCodeSessionId: 'ses_existing', dshSessionId: oldId, status: 'active', title: 'Old', cwd: 'C:\\old' }],
  ]), undefined, env)
  const oldDir = join(dir, 'sessions', '--C-old--', oldId)
  await mkdir(oldDir, { recursive: true })
  await writeFile(join(oldDir, 'session.v4.jsonl.zstd'), 'x')
  let fetched = false
  const client = { async fetchAllMessages() { fetched = true; return [] } }
  const roots = [
    { id: 'ses_existing', title: 'Old', location: { directory: 'C:\\old' }, time: { updated: 2 } },
    { id: 'ses_new', title: 'New', location: { directory: 'C:\\new' }, time: { updated: 1 } },
  ]
  const out = await discoverLazyOpenCodeSessions({ client, agent, env, discover: async () => roots, logger: { info() {} } })
  assert.equal(fetched, false)
  assert.deepEqual(out.restore, ['ses_existing'])
  assert.deepEqual(out.pending, ['ses_new'])
  const saved = await loadSessionMap(undefined, env)
  assert.equal(saved.get('ses_existing').status, 'active')
  assert.equal(saved.get('ses_new').status, 'hydrating')
  assert.equal(saved.get('ses_new').title, 'New')
  assert.equal(saved.get('ses_new').dshSessionId, dshSessionIdFor('ses_new'))
}))

test('priority import aborts a fetch in progress and runs the clicked session next', async () => {
  const started = []
  const waiters = new Map()
  let active = new Set()
  const importOne = (id, { signal }) => new Promise((resolve, reject) => {
    started.push(id)
    waiters.set(id, {
      resolve: () => { active.add(id); resolve() },
      reject: (error) => reject(error),
    })
    signal.addEventListener('abort', () => {
      const waiter = waiters.get(id)
      if (waiter) waiter.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
    })
  })
  const queue = createImportQueue({
    initial: ['a', 'b', 'c'], importOne,
    isActive: async (id) => active.has(id),
    logger: { warn() {} },
  })
  try {
    queue.start()
    await tick()
    assert.deepEqual(started, ['a'])
    assert.deepEqual(queue.prioritize('c'), { queued: true, current: false })
    await tick()
    assert.deepEqual(started, ['a', 'c'])
    waiters.get('c').resolve()
    await tick()
    assert.deepEqual(started, ['a', 'c', 'b'])
    waiters.get('b').resolve()
    await tick()
    assert.deepEqual(started, ['a', 'c', 'b', 'a'])
    waiters.get('a').resolve()
    await tick()
    assert.equal(queue.current, null)
    assert.deepEqual(queue.pending, [])
  } finally { queue.stop() }
})

test('retry enqueue does not abort the active import and starts an idle queue', async () => {
  const started = []
  const signals = new Map()
  const resolvers = new Map()
  const importOne = (id, { signal }) => new Promise((resolve) => {
    started.push(id)
    signals.set(id, signal)
    resolvers.set(id, resolve)
  })
  const queue = createImportQueue({ initial: ['a'], importOne, isActive: async () => false, logger: { warn() {} } })
  try {
    queue.start()
    await tick()
    assert.deepEqual(started, ['a'])
    assert.equal(queue.enqueue('b'), true)
    assert.equal(queue.enqueue('b'), false)
    assert.equal(signals.get('a').aborted, false)
    assert.deepEqual(started, ['a'])
    resolvers.get('a')()
    await tick()
    await tick()
    assert.deepEqual(started, ['a', 'b'])
    assert.equal(signals.get('b').aborted, false)
    resolvers.get('b')()
    await tick()
    await tick()
    assert.equal(queue.current, null)
    assert.equal(queue.enqueue('c'), true)
    await tick()
    assert.deepEqual(started, ['a', 'b', 'c'])
    resolvers.get('c')()
    await queue.drain()
    assert.equal(queue.current, null)
  } finally { queue.stop() }
})

test('import retry selection returns due failures and rows that never got a retry deadline', () => {
  const now = 1_000
  const map = new Map([
    ['fresh', { status: 'hydrating', nextImportAt: undefined }],
    ['future', { status: 'hydrating', nextImportAt: 1_500 }],
    ['due', { status: 'hydrating', nextImportAt: 900 }],
    ['errorDue', { status: 'error', nextImportAt: 1_000 }],
    ['pendingNoRetry', { status: 'pending' }],
    ['active', { status: 'active', nextImportAt: 1 }],
    ['subagent', { status: 'hydrating', kind: 'subagent', nextImportAt: 1 }],
    ['hidden', { status: 'hydrating', mirrorHidden: true, nextImportAt: 1 }],
  ])
  assert.deepEqual(dueImportRetries(map, now), ['fresh', 'due', 'errorDue', 'pendingNoRetry'])
})

test('import retry selection re-enqueues active sessions stranded by a dropped mirror restore', () => {
  const now = 1_000
  const map = new Map([
    // Active but still flagged mirrorHidden: archived by a plugin unload whose
    // load-time restore never ran. These must be re-enqueued to self-heal.
    ['strandedNoRetry', { status: 'active', mirrorHidden: true }],
    ['strandedDue', { status: 'active', mirrorHidden: true, nextImportAt: 900 }],
    ['strandedFuture', { status: 'active', mirrorHidden: true, nextImportAt: 1_500 }],
    // A healthy active session is never re-enqueued.
    ['healthy', { status: 'active' }],
    // Non-active hidden rows and subagents stay out (not stranded restores).
    ['hiddenNonActive', { status: 'hydrating', mirrorHidden: true, nextImportAt: 1 }],
    ['hiddenSubagent', { status: 'active', kind: 'subagent', mirrorHidden: true }],
  ])
  assert.deepEqual(dueImportRetries(map, now), ['strandedNoRetry', 'strandedDue'])
})

test('bounded concurrent hydration runs multiple roots without exceeding the configured limit', async () => {
  let activeNow = 0
  let maxActive = 0
  const started = []
  const queue = createImportQueue({
    initial: ['a', 'b', 'c', 'd', 'e', 'f'],
    concurrency: 3,
    importOne: async (id) => {
      started.push(id)
      activeNow += 1
      maxActive = Math.max(maxActive, activeNow)
      await new Promise((resolve) => setTimeout(resolve, 25))
      activeNow -= 1
    },
    isActive: async () => true,
    logger: { warn() {} },
  })
  try {
    queue.start()
    await new Promise((resolve) => setTimeout(resolve, 8))
    assert.deepEqual(started, ['a', 'b', 'c'])
    assert.equal(maxActive, 3)
    await queue.drain()
    assert.equal(started.length, 6)
    assert.equal(maxActive, 3)
    assert.equal(queue.current, null)
  } finally { queue.stop() }
})

test('adaptive import concurrency follows logical cores and available memory headroom', () => {
  const GIB = 1024 ** 3
  const machine = { parallelism: 12, totalBytes: 16 * GIB, freeBytes: 5.1 * GIB }
  assert.equal(resolveImportConcurrency({}, { role: 'root', ...machine }), 3)
  assert.equal(resolveImportConcurrency({}, { role: 'subagent', ...machine }), 4)
  assert.equal(resolveImportConcurrency({}, { role: 'root', parallelism: 4, totalBytes: 16 * GIB, freeBytes: 12 * GIB }), 2)
  assert.equal(resolveImportConcurrency({}, { role: 'subagent', parallelism: 4, totalBytes: 16 * GIB, freeBytes: 12 * GIB }), 2)
  assert.equal(resolveImportConcurrency({}, { role: 'root', parallelism: 2, totalBytes: 16 * GIB, freeBytes: 12 * GIB }), 1)
  assert.equal(resolveImportConcurrency({}, { role: 'subagent', parallelism: 12, totalBytes: 16 * GIB, freeBytes: 1.5 * GIB }), 1)
  assert.equal(resolveImportConcurrency({ DSH_OPENCODE_NATIVE_IMPORT_CONCURRENCY: '5' }, { role: 'root', ...machine }), 5)
  assert.equal(resolveImportConcurrency({ DSH_OPENCODE_NATIVE_IMPORT_CONCURRENCY: '999' }, { role: 'root', ...machine }), 16)
})
