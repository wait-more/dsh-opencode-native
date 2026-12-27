import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createOpenCodeClient,
  openCodeServicePath,
  openCodeSessionSummary,
} from '../../src/opencode/source.js'
import {
  acpRecordFor,
  dshSessionIdFor,
  loadSessionMap,
  mergeDiscovered,
  normalizeMapping,
  saveSessionMap,
} from '../../src/opencode/session-map.js'

test('service descriptor path is under the local OpenCode state directory', () => {
  assert.match(openCodeServicePath({ USERPROFILE: 'C:\\Users\\demo' }), /demo[\\/]\.local[\\/]state[\\/]opencode[\\/]service\.json$/)
})

test('OpenCode client lists root sessions and preserves newest-first messages', async () => {
  const calls = []
  const fetch = async (url, init) => {
    calls.push({ url: String(url), auth: init.headers.Authorization })
    const data = String(url).includes('/message')
      ? [{ id: 'new', type: 'assistant' }, { id: 'old', type: 'user' }]
      : [{ id: 'ses_child', parentID: 'ses_root' }, { id: 'ses_root', title: 'Main', model: { providerID: 'opencode', id: 'm1', variant: 'max' }, location: { directory: 'C:\\work' }, time: { created: 10, updated: 20 } }]
    return { ok: true, status: 200, text: async () => JSON.stringify({ data }) }
  }
  const client = createOpenCodeClient({ url: 'http://127.0.0.1:9/', password: 'secret' }, { fetch })
  const roots = await client.listRootSessions()
  assert.equal(roots.length, 1)
  assert.equal(roots[0].id, 'ses_root')
  assert.equal(openCodeSessionSummary(roots[0]).cwd, 'C:\\work')
  assert.deepEqual(calls[0].auth, 'Basic ' + Buffer.from('opencode:secret').toString('base64'))
  const messages = await client.getRecentMessages('ses_root')
  assert.deepEqual(messages.map((m) => m.id), ['new', 'old'])
})

test('openCodeSessionDeleted treats 404 as deletion and transient failures as alive', async () => {
  const clientFor = (fetch) => createOpenCodeClient({ url: 'http://127.0.0.1:9', password: 'secret' }, { fetch })
  const json = (data) => ({ ok: true, status: 200, text: async () => JSON.stringify({ data }) })
  const gone = clientFor(async () => ({ ok: false, status: 404, text: async () => '{"_tag":"SessionNotFoundError"}' }))
  assert.equal(await gone.openCodeSessionDeleted('ses_gone'), true)
  const empty = clientFor(async () => json(null))
  assert.equal(await empty.openCodeSessionDeleted('ses_empty'), true)
  const live = clientFor(async () => json({ id: 'ses_live', title: 'Live' }))
  assert.equal(await live.openCodeSessionDeleted('ses_live'), false)
  const serverError = clientFor(async () => ({ ok: false, status: 500, text: async () => '' }))
  assert.equal(await serverError.openCodeSessionDeleted('ses_live'), false)
  const unreachable = clientFor(async () => { throw new Error('ECONNREFUSED') })
  assert.equal(await unreachable.openCodeSessionDeleted('ses_live'), false)
})

test('mapping ids are deterministic, persistent and normalized', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-map-'))
  const file = join(dir, 'sessions.json')
  assert.equal(dshSessionIdFor('ses_a'), dshSessionIdFor('ses_a'))
  assert.match(dshSessionIdFor('ses_a'), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.notEqual(dshSessionIdFor('ses_a'), dshSessionIdFor('ses_b'))
  const previous = new Map()
  const summaries = [
    { openCodeSessionId: 'ses_a', title: 'A', cwd: 'C:\\a', updatedAt: 100, createdAt: 10 },
    { openCodeSessionId: 'ses_b', title: 'B', cwd: 'C:\\b', updatedAt: 200, createdAt: 20 },
  ]
  const next = mergeDiscovered(previous, summaries)
  next.get('ses_a').agentId = 'opencode'
  await saveSessionMap(next, file)
  const loaded = await loadSessionMap(file)
  assert.equal(loaded.size, 2)
  assert.equal(loaded.get('ses_a').acpSessionId, 'ses_a')
  assert.equal(loaded.get('ses_a').agentId, 'opencode')
  assert.equal(loaded.get('ses_a').dshSessionId, dshSessionIdFor('ses_a'))
  assert.equal(JSON.parse(await readFile(file, 'utf8')).version, 1)
})

test('merge keeps local DSH id/status while refreshing OpenCode title/cwd/model', () => {
  const old = normalizeMapping({ openCodeSessionId: 'ses_a', dshSessionId: 'fixed-dsh-id', title: 'old', cwd: 'old', status: 'active', agentId: 'opencode' })
  const next = mergeDiscovered(new Map([['ses_a', old]]), [{ openCodeSessionId: 'ses_a', title: 'new', cwd: 'new', updatedAt: 5 }])
  assert.equal(next.get('ses_a').dshSessionId, 'fixed-dsh-id')
  assert.equal(next.get('ses_a').status, 'active')
  assert.equal(next.get('ses_a').title, 'new')
  assert.equal(next.get('ses_a').acpSessionId, 'ses_a')
})

test('ACP record binds the existing OpenCode id through session/load', () => {
  const record = acpRecordFor({ dshSessionId: 'd', openCodeSessionId: 'ses_existing', cwd: 'C:\\work', agentId: 'opencode', updatedAt: 12 })
  assert.deepEqual(record, { acpSessionId: 'ses_existing', agentId: 'opencode', snapshotKey: 'opencode-native', cwd: 'C:\\work', method: 'session/load', updatedAt: 12 })
})
