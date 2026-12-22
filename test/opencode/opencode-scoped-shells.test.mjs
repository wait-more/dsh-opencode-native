import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createScopedShellObserver } from '../../src/opencode/scoped-shells.js'
import { saveSessionMap } from '../../src/opencode/session-map.js'

test('scoped shell observer lists and cancels only within the owning DSH session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-scoped-shells-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    await saveSessionMap(new Map([
      ['ses_a', { openCodeSessionId: 'ses_a', dshSessionId: 'dsh-a', title: 'A', status: 'active', cwd: 'C:\\work-a' }],
      ['ses_b', { openCodeSessionId: 'ses_b', dshSessionId: 'dsh-b', title: 'B', status: 'active', cwd: 'C:\\work-b' }],
    ]), undefined, env)
    const shells = [
      { id: 'sh_a', status: 'running', pid: 101, command: 'python a.py', cwd: 'C:\\work-a', metadata: { sessionID: 'ses_a' } },
      { id: 'sh_b', status: 'exited', exit: 0, pid: 102, command: 'python b.py', cwd: 'C:\\work-b', metadata: { sessionID: 'ses_b' } },
    ]
    const cancelled = []
    const bridge = createScopedShellObserver({
      ctx: { get() { throw new Error('DSH jobs must not be used for OpenCode shells') } },
      env,
      logger: { warn() {} },
      client: {
        async listShells({ directory }) { return shells.filter((shell) => shell.cwd === directory) },
        async cancelShell(id, options) { cancelled.push({ id, options }) },
      },
    })
    await bridge.tick()
    assert.deepEqual(bridge.list().map((job) => [job.id, job.dshSessionId, job.status]), [['sh_a', 'dsh-a', 'running'], ['sh_b', 'dsh-b', 'exited']])
    assert.equal(bridge.list().find((job) => job.id === 'sh_b').exit, 0)
    assert.equal(await bridge.cancel('sh_a', 'dsh-b'), false)
    assert.equal(cancelled.length, 0)
    assert.equal(await bridge.cancel('sh_a', 'dsh-a'), true)
    assert.deepEqual(cancelled, [{ id: 'sh_a', options: { directory: 'C:\\work-a' } }])
    shells.shift()
    await bridge.tick()
    assert.deepEqual(bridge.list().map((job) => job.id), ['sh_b'])
    bridge.stop()
  } finally { await rm(dir, { recursive: true, force: true }) }
})
