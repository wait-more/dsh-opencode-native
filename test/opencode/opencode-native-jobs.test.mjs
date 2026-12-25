import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createNativeShellJobBridge } from '../../src/opencode/native-jobs.js'
import { saveSessionMap } from '../../src/opencode/session-map.js'

function createFakeJobs() {
  const records = []
  const removed = []
  const controllers = []
  return {
    records, removed, controllers,
    attachController(name) { controllers.push(name); return () => { controllers.push('detach:' + name) } },
    start(spec) {
      const id = 'shell-dsh-' + (records.length + 1)
      const output = []
      const progress = []
      const hooks = spec.run({ id, append: (text) => output.push(text), updateProgress: (line) => progress.push(line) })
      const record = { id, spec, hooks, output, progress }
      records.push(record)
      return id
    },
    remove(id, owner) { removed.push({ id, owner }) },
  }
}

// Owned registrations require the owner session's live Agent. The fake tracks
// which sessions were resumed through a lease and disposes them on release.
function createFakeAgents() {
  const resumed = []
  const disposed = []
  const live = new Set()
  return {
    resumed, disposed, live,
    get(id) { return live.has(id) ? { id } : undefined },
    async resume({ resumeSessionId }) {
      resumed.push(resumeSessionId)
      live.add(resumeSessionId)
      return { dispose() { disposed.push(resumeSessionId); live.delete(resumeSessionId) } }
    },
  }
}

function createFakeCtx(jobs, agents) {
  return { get: (name) => name === 'jobs' ? jobs : name === 'agents' ? agents : undefined }
}

async function withMap(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-jobs-'))
  const env = { ...process.env, DSH_HOME: dir }
  try { return await fn(env) } finally { await rm(dir, { recursive: true, force: true }) }
}

test('OpenCode background shell is mirrored into DSH native jobs with paginated output and exit status', () => withMap(async (env) => {
  await saveSessionMap(new Map([
    ['ses_root', { openCodeSessionId: 'ses_root', dshSessionId: 'dsh-owner-1', title: '带爹修行', status: 'active', cwd: '\\\\server\\share\\work' }],
    ['ses_child', { openCodeSessionId: 'ses_child', kind: 'subagent', dshSessionId: 'dsh-child', status: 'active', parentOpenCodeSessionId: 'ses_root', parentDshSessionId: 'dsh-owner-1', cwd: '\\\\server\\share\\work' }],
  ]), undefined, env)
  const jobs = createFakeJobs()
  const agents = createFakeAgents()
  const output = 'first page / second page output'
  let state = { id: 'sh_real_1', status: 'running', pid: 4321, exit: undefined, cwd: '\\\\server\\share\\work' }
  let cancels = 0
  const client = {
    async listShellJobs() { return [{ kind: 'shell', id: 'sh_real_1', sessionID: 'ses_root', shellID: 'sh_real_1', command: 'python produce.py --id 1', status: 'running' }] },
    async getShell(id) { assert.equal(id, 'sh_real_1'); return { ...state } },
    async getShellOutput(id, { cursor, limit }) {
      assert.equal(id, 'sh_real_1')
      const bytes = Buffer.from(output, 'utf8')
      const end = Math.min(bytes.length, cursor + Math.min(limit, 8))
      return { output: bytes.subarray(cursor, end).toString('utf8'), cursor: end, size: bytes.length, truncated: false }
    },
    async cancelShell() { cancels += 1 },
  }
  const bridge = createNativeShellJobBridge({ ctx: createFakeCtx(jobs, agents), client, env, logger: { info() {}, warn() {} } })
  await bridge.tick()
  assert.equal(jobs.records.length, 1)
  const record = jobs.records[0]
  assert.equal(record.spec.kind, 'shell')
  assert.equal(record.spec.owner, 'dsh-owner-1')
  assert.equal(record.spec.label, 'python produce.py --id 1')
  assert.equal(record.output.join(''), output)
  assert.deepEqual(record.progress, ['pid 4321'])
  assert.equal(bridge.count, 1)
  state = { ...state, status: 'exited', exit: 0 }
  await new Promise((resolve) => setTimeout(resolve, 5))
  await bridge.tick()
  const outcome = await record.hooks.done
  assert.equal(outcome.status, 'completed')
  assert.equal(outcome.exitCode, 0)
  assert.equal(cancels, 0)
  assert.equal(bridge.count, 0)
  // The owner Agent was leased (resumed) for the job and released on settle.
  assert.deepEqual(agents.resumed, ['dsh-owner-1'])
  assert.deepEqual(agents.disposed, ['dsh-owner-1'])
  assert.equal(agents.live.size, 0)
  bridge.stop()
}))

test('native job user kill forwards DELETE to OpenCode, while DSH teardown only detaches and keeps the shell alive', () => withMap(async (env) => {
  await saveSessionMap(new Map([['ses_root', { openCodeSessionId: 'ses_root', dshSessionId: 'dsh-owner-2', title: '测试会话', status: 'active', cwd: 'C:\\work' }]]), undefined, env)
  const jobs = createFakeJobs()
  const agents = createFakeAgents()
  let running = [{ kind: 'shell', id: 'sh_a', sessionID: 'ses_root', shellID: 'sh_a', command: 'job a', status: 'running' }, { kind: 'shell', id: 'sh_b', sessionID: 'ses_root', shellID: 'sh_b', command: 'job b', status: 'running' }]
  const cancelled = []
  const alive = new Set(['sh_a', 'sh_b'])
  const client = {
    async listShellJobs() { return running.filter((item) => alive.has(item.id)) },
    async getShell(id) {
      if (!alive.has(id)) throw Object.assign(new Error('not found'), { status: 404 })
      return { id, status: 'running', pid: 1, command: 'job ' + id }
    },
    async getShellOutput() { return { output: '', cursor: 0, size: 0 } },
    async cancelShell(id) { cancelled.push(id); alive.delete(id); running = running.filter((item) => item.id !== id) },
  }
  const bridge = createNativeShellJobBridge({ ctx: createFakeCtx(jobs, agents), client, env, logger: { info() {}, warn() {} } })
  await bridge.tick()
  assert.equal(jobs.records.length, 2)
  assert.ok(jobs.records.every((record) => record.spec.owner === 'dsh-owner-2'))
  const recordA = jobs.records.find((record) => record.spec.label === 'job a')
  recordA.hooks.cancel('cancelled by the user')
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(cancelled, ['sh_a'])
  await bridge.tick()
  assert.equal((await recordA.hooks.done).status, 'killed')
  const recordB = jobs.records.find((record) => record.spec.label === 'job b')
  recordB.hooks.cancel('agent disposed by host')
  assert.deepEqual(cancelled, ['sh_a']) // teardown never kills the OpenCode shell
  assert.equal((await recordB.hooks.done).status, 'killed')
  assert.ok(alive.has('sh_b'))
  bridge.stop()
}))

test('shell.created and shell.exited events register and settle native jobs without waiting for a poll tick', () => withMap(async (env) => {
  await saveSessionMap(new Map([['ses_root', { openCodeSessionId: 'ses_root', dshSessionId: 'dsh-owner-3', title: '事件会话', status: 'active', cwd: 'C:\\work' }]]), undefined, env)
  const jobs = createFakeJobs()
  const agents = createFakeAgents()
  const client = {
    async listShells() { return [] },
    async getShell() { throw Object.assign(new Error('not found'), { status: 404 }) },
    async getShellOutput() { return { output: 'event output', cursor: 12, size: 12 } },
    async cancelShell() {},
  }
  const bridge = createNativeShellJobBridge({ ctx: createFakeCtx(jobs, agents), client, env, logger: { info() {}, warn() {} } })
  // No tick and no start(): the lifecycle event alone must drive registration.
  bridge.handleShellEvent({ type: 'shell.created', payload: { data: { info: { id: 'sh_evt_1', status: 'running', command: 'npm run build', metadata: { sessionID: 'ses_root' } } } } })
  await bridge.drain()
  assert.equal(jobs.records.length, 1)
  const record = jobs.records[0]
  assert.equal(record.spec.kind, 'shell')
  assert.equal(record.spec.owner, 'dsh-owner-3')
  assert.equal(record.spec.label, 'npm run build')
  assert.equal(bridge.count, 1)
  bridge.handleShellEvent({ type: 'shell.exited', payload: { data: { id: 'sh_evt_1', status: 'exited', exit: 0 } } })
  await bridge.drain()
  // The exited event pumps remaining output before settling.
  assert.equal(record.output.join(''), 'event output')
  const outcome = await record.hooks.done
  assert.equal(outcome.status, 'completed')
  assert.equal(outcome.exitCode, 0)
  assert.equal(bridge.count, 0)
  assert.deepEqual(agents.disposed, ['dsh-owner-3'])
  // A duplicate created event for the same shell must not register twice.
  bridge.handleShellEvent({ type: 'shell.created', payload: { data: { info: { id: 'sh_evt_2', status: 'running', command: 'second', metadata: { sessionID: 'ses_root' } } } } })
  await bridge.drain()
  bridge.handleShellEvent({ type: 'shell.created', payload: { data: { info: { id: 'sh_evt_2', status: 'running', command: 'second', metadata: { sessionID: 'ses_root' } } } } })
  await bridge.drain()
  assert.equal(jobs.records.length, 2)
  bridge.stop()
}))

test('directory reconcile runs at the relaxed interval while ticks stay cheap', () => withMap(async (env) => {
  await saveSessionMap(new Map([['ses_root', { openCodeSessionId: 'ses_root', dshSessionId: 'dsh-owner-5', title: '兜底会话', status: 'active', cwd: 'C:\\work' }]]), undefined, env)
  const jobs = createFakeJobs()
  const agents = createFakeAgents()
  let listCalls = 0
  const client = {
    async listShells() { listCalls += 1; return [] },
    async getShellOutput() { return { output: '', cursor: 0, size: 0 } },
    async cancelShell() {},
  }
  const bridge = createNativeShellJobBridge({ ctx: createFakeCtx(jobs, agents), client, env, logger: { info() {}, warn() {} } })
  await bridge.tick()
  assert.equal(listCalls, 1)
  // A second tick inside the relaxed reconcile window must not re-scan directories.
  await bridge.tick()
  assert.equal(listCalls, 1)
  // An explicit force (session just imported) reconciles immediately.
  await bridge.tick({ force: true })
  assert.equal(listCalls, 2)
  bridge.stop()
}))

test('registration looks up shells by their own cwd, not the mapping cwd', () => withMap(async (env) => {
  // The mapping cwd can be a different path form (Z: vs UNC) of the same
  // share; OpenCode's scoped shell lookup only accepts the shell's own cwd.
  await saveSessionMap(new Map([['ses_root', { openCodeSessionId: 'ses_root', dshSessionId: 'dsh-owner-6', title: '路径会话', status: 'active', cwd: 'C:\\mapping-dir' }]]), undefined, env)
  const jobs = createFakeJobs()
  const agents = createFakeAgents()
  const dirs = []
  const client = {
    async listShells() { return [{ id: 'sh_cwd', status: 'running', pid: 7, cwd: 'Z:\\real-dir', metadata: { sessionID: 'ses_root' } }] },
    async getShell(id, { directory }) { dirs.push(directory); return { id, status: 'running', pid: 7 } },
    async getShellOutput() { return { output: '', cursor: 0, size: 0 } },
    async cancelShell() {},
  }
  const bridge = createNativeShellJobBridge({ ctx: createFakeCtx(jobs, agents), client, env, logger: { info() {}, warn() {} } })
  await bridge.tick()
  assert.equal(jobs.records.length, 1)
  assert.ok(dirs.length > 0, 'the poll must have probed the shell')
  assert.ok(dirs.every((dir) => dir === 'Z:\\real-dir'), `scoped lookups must use the shell cwd, got ${JSON.stringify(dirs)}`)
  bridge.stop()
}))

test('a getShell 404 does not settle a shell the reconcile list still shows', () => withMap(async (env) => {
  await saveSessionMap(new Map([['ses_root', { openCodeSessionId: 'ses_root', dshSessionId: 'dsh-owner-7', title: '宽限会话', status: 'active', cwd: 'C:\\work' }]]), undefined, env)
  const jobs = createFakeJobs()
  const agents = createFakeAgents()
  let listed = true
  const client = {
    async listShellJobs() { return listed ? [{ kind: 'shell', id: 'sh_grace', sessionID: 'ses_root', shellID: 'sh_grace', command: 'job g', status: 'running' }] : [] },
    async getShell() { throw Object.assign(new Error('not found'), { status: 404 }) },
    async getShellOutput() { return { output: '', cursor: 0, size: 0 } },
    async cancelShell() {},
  }
  const bridge = createNativeShellJobBridge({ ctx: createFakeCtx(jobs, agents), client, env, logger: { info() {}, warn() {} }, missingGraceMs: 30 })
  await bridge.tick()
  assert.equal(jobs.records.length, 1)
  const record = jobs.records[0]
  // The shell is still listed: repeated 404s must not settle it.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
    await bridge.tick()
  }
  assert.equal(bridge.count, 1, 'a listed shell survives 404 misses')
  // Once the freshest snapshot no longer lists it and the miss persisted, settle.
  listed = false
  await bridge.tick({ force: true })
  await new Promise((resolve) => setTimeout(resolve, 40))
  await bridge.tick()
  const outcome = await record.hooks.done
  assert.equal(outcome.status, 'completed')
  assert.equal(bridge.count, 0)
  bridge.stop()
}))

test('reconcile self-heals a tracked entry directory from the running list', () => withMap(async (env) => {
  await saveSessionMap(new Map([['ses_root', { openCodeSessionId: 'ses_root', dshSessionId: 'dsh-owner-8', title: '自愈会话', status: 'active', cwd: 'C:\\mapping' }]]), undefined, env)
  const jobs = createFakeJobs()
  const agents = createFakeAgents()
  const dirs = []
  let globalOnly = true
  const client = {
    // First reconcile discovers the shell only through the global list
    // (its entries carry no cwd); the directory list later reveals the real one.
    async listShells() { return globalOnly ? [] : [{ id: 'sh_heal', status: 'running', pid: 9, cwd: 'Z:\\healed', metadata: { sessionID: 'ses_root' } }] },
    async listShellJobs() { return globalOnly ? [{ kind: 'shell', id: 'sh_heal', sessionID: 'ses_root', shellID: 'sh_heal', command: 'job h', status: 'running' }] : [] },
    async getShell(id, { directory }) { dirs.push(directory); return { id, status: 'running', pid: 9 } },
    async getShellOutput() { return { output: '', cursor: 0, size: 0 } },
    async cancelShell() {},
  }
  const bridge = createNativeShellJobBridge({ ctx: createFakeCtx(jobs, agents), client, env, logger: { info() {}, warn() {} } })
  await bridge.tick()
  assert.equal(jobs.records.length, 1)
  assert.equal(dirs.at(-1), 'C:\\mapping', 'without shell cwd the mapping cwd is the fallback')
  globalOnly = false
  await bridge.tick({ force: true })
  await bridge.tick()
  assert.equal(dirs.at(-1), 'Z:\\healed', 'the self-healed cwd must be used by the next scoped lookup')
  bridge.stop()
}))

test('shell events for unmapped or subagent sessions are ignored', () => withMap(async (env) => {
  await saveSessionMap(new Map([
    ['ses_root', { openCodeSessionId: 'ses_root', dshSessionId: 'dsh-owner-4', title: '主会话', status: 'active', cwd: 'C:\\work' }],
    ['ses_child', { openCodeSessionId: 'ses_child', kind: 'subagent', dshSessionId: 'dsh-child', status: 'active', parentOpenCodeSessionId: 'ses_root', cwd: 'C:\\work' }],
  ]), undefined, env)
  const jobs = createFakeJobs()
  const agents = createFakeAgents()
  const client = {
    async getShellOutput() { return { output: '', cursor: 0, size: 0 } },
    async cancelShell() {},
  }
  const bridge = createNativeShellJobBridge({ ctx: createFakeCtx(jobs, agents), client, env, logger: { info() {}, warn() {} } })
  bridge.handleShellEvent({ type: 'shell.created', payload: { data: { info: { id: 'sh_unknown', command: 'x', metadata: { sessionID: 'ses_missing' } } } } })
  bridge.handleShellEvent({ type: 'shell.created', payload: { data: { info: { id: 'sh_child', command: 'x', metadata: { sessionID: 'ses_child' } } } } })
  await bridge.drain()
  assert.equal(jobs.records.length, 0)
  assert.equal(bridge.count, 0)
  // No Agent lease may leak for rejected sessions.
  assert.equal(agents.live.size, 0)
  bridge.stop()
}))
