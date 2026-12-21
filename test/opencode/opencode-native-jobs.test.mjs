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
  const bridge = createNativeShellJobBridge({ ctx: { get: (name) => name === 'jobs' ? jobs : undefined }, client, env, logger: { info() {}, warn() {} } })
  await bridge.tick()
  assert.equal(jobs.records.length, 1)
  const record = jobs.records[0]
  assert.equal(record.spec.kind, 'shell')
  assert.equal(Object.prototype.hasOwnProperty.call(record.spec, 'owner'), false)
  assert.equal(record.spec.label, '[带爹修行] python produce.py --id 1')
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
  bridge.stop()
}))

test('native job user kill forwards DELETE to OpenCode, while DSH teardown only detaches and keeps the shell alive', () => withMap(async (env) => {
  await saveSessionMap(new Map([['ses_root', { openCodeSessionId: 'ses_root', dshSessionId: 'dsh-owner-2', title: '测试会话', status: 'active', cwd: 'C:\\work' }]]), undefined, env)
  const jobs = createFakeJobs()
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
  const bridge = createNativeShellJobBridge({ ctx: { get: (name) => name === 'jobs' ? jobs : undefined }, client, env, logger: { info() {}, warn() {} } })
  await bridge.tick()
  assert.equal(jobs.records.length, 2)
  assert.ok(jobs.records.every((record) => Object.prototype.hasOwnProperty.call(record.spec, 'owner') === false))
  const recordA = jobs.records.find((record) => record.spec.label === '[测试会话] job a')
  recordA.hooks.cancel('cancelled by the user')
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(cancelled, ['sh_a'])
  await bridge.tick()
  assert.equal((await recordA.hooks.done).status, 'killed')
  const recordB = jobs.records.find((record) => record.spec.label === '[测试会话] job b')
  recordB.hooks.cancel('agent disposed by host')
  assert.deepEqual(cancelled, ['sh_a']) // teardown never kills the OpenCode shell
  assert.equal((await recordB.hooks.done).status, 'killed')
  assert.ok(alive.has('sh_b'))
  bridge.stop()
}))
