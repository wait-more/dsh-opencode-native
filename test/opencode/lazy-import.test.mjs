import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openCodeAgentRecord } from '../../src/opencode/bootstrap.js'
import { discoverLazyOpenCodeSessions, createImportQueue } from '../../src/opencode/lazy-import.js'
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
