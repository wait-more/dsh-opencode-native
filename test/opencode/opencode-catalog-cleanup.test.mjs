import test from 'node:test'
import assert from 'node:assert/strict'
import { constants, zstdCompressSync } from 'node:zlib'
import { mkdtemp, mkdir, writeFile, readFile, rm, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CATALOG_TOMBSTONE_TYPE,
  createCatalogCleanup,
  decodeSessionLog,
  dropProjectionCacheRecord,
  scanStaleCatalogEntries,
  scanZstdFrames,
  selectGenerationLog,
  tombstoneCatalogLines,
  rewriteSessionLog,
} from '../../src/opencode/catalog-cleanup.js'
import { createMirrorWorker } from '../../src/opencode/mirror-worker.js'
import { saveSessionMap } from '../../src/opencode/session-map.js'

const ZSTD_OPTS = { params: { [constants.ZSTD_c_checksumFlag]: 1 } }
const PARENT = 'aaaaaaaa-1111-4111-8111-111111111111'
const CHILD_ALIVE = 'bbbbbbbb-2222-4222-8222-222222222222'
const CHILD_DEAD = 'cccccccc-3333-4333-8333-333333333333'
const CHILD_MAPPED = 'dddddddd-4444-4444-8444-444444444444'
const HEADER = JSON.stringify({ type: 'session/header', version: 4, time: 1 })

const catalogEvent = (seq, childId) => JSON.stringify({ type: 'subagent/catalog', seq, time: 1000 + seq, data: { childId, version: 1, entries: [{ childId, label: childId }] } })
const plainEvent = (seq) => JSON.stringify({ type: 'message/appended', seq, time: 2000 + seq, data: { text: `m${seq}` } })

function zstdLog(headerLine, eventLines) {
  const frames = [zstdCompressSync(Buffer.from(`${headerLine}\n`, 'utf8'), ZSTD_OPTS)]
  if (eventLines.length > 0) frames.push(zstdCompressSync(Buffer.from(`${eventLines.join('\n')}\n`, 'utf8'), ZSTD_OPTS))
  return Buffer.concat(frames)
}

async function writePlainLog(file, headerLine, eventLines) {
  await mkdir(join(file, '..'), { recursive: true })
  const body = eventLines.length > 0 ? `${headerLine}\n${eventLines.join('\n')}\n` : ''
  await writeFile(file, Buffer.from(body, 'utf8'))
}

test('tombstoneCatalogLines replaces only matching catalog events, preserving seq and time', () => {
  const lines = [plainEvent(0), catalogEvent(1, CHILD_DEAD), catalogEvent(2, CHILD_ALIVE), plainEvent(3)]
  const { lines: out, replaced } = tombstoneCatalogLines(lines, new Set([CHILD_DEAD]), 12345)
  assert.equal(replaced, 1)
  assert.equal(out[0], lines[0])
  assert.equal(out[2], lines[2])
  assert.equal(out[3], lines[3])
  const tomb = JSON.parse(out[1])
  assert.equal(tomb.type, CATALOG_TOMBSTONE_TYPE)
  assert.equal(tomb.seq, 1)
  assert.equal(tomb.time, 1001)
  assert.equal(tomb.ignorable, true)
  assert.equal(tomb.data.childId, CHILD_DEAD)
  assert.equal(tomb.data.reason, 'opencode-session-deleted')
  assert.equal(tomb.data.tombstonedAt, 12345)
})

test('rewriteSessionLog retires entries in a plain log and never touches a log without matches', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-catalog-plain-'))
  try {
    const file = join(dir, 'session.v4.jsonl')
    const events = [plainEvent(0), catalogEvent(1, CHILD_DEAD), catalogEvent(2, CHILD_ALIVE)]
    await writePlainLog(file, HEADER, events)
    const outcome = await rewriteSessionLog(file, new Set([CHILD_DEAD]), 'none', { now: 999 })
    assert.equal(outcome.replaced, 1)
    const decoded = decodeSessionLog(await readFile(file), 'none')
    assert.equal(decoded.headerLine, HEADER)
    assert.deepEqual(decoded.eventLines.map((line) => JSON.parse(line).type), ['message/appended', CATALOG_TOMBSTONE_TYPE, 'subagent/catalog'])
    assert.equal(JSON.parse(decoded.eventLines[1]).seq, 1)

    const before = await readFile(file)
    const untouched = await rewriteSessionLog(file, new Set([CHILD_MAPPED]), 'none')
    assert.equal(untouched.replaced, 0)
    assert.deepEqual(await readFile(file), before)

    const empty = join(dir, 'empty.v4.jsonl')
    await writeFile(empty, Buffer.alloc(0))
    const deferred = await rewriteSessionLog(empty, new Set([CHILD_DEAD]), 'none')
    assert.equal(deferred.deferred, 'no-header')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('rewriteSessionLog keeps the header frame bytes and rebuilds zstd event frames', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-catalog-zstd-'))
  try {
    const file = join(dir, 'session.v4.jsonl.zstd')
    const before = zstdLog(HEADER, [plainEvent(0), catalogEvent(1, CHILD_DEAD)])
    await writeFile(file, before)
    const outcome = await rewriteSessionLog(file, new Set([CHILD_DEAD]), 'zstd', { now: 777 })
    assert.equal(outcome.replaced, 1)
    const after = await readFile(file)
    const scanBefore = scanZstdFrames(before)
    const scanAfter = scanZstdFrames(after)
    assert.deepEqual(after.subarray(0, scanBefore.frames[0].end), before.subarray(0, scanBefore.frames[0].end))
    const decoded = decodeSessionLog(after, 'zstd')
    assert.equal(decoded.torn, false)
    assert.equal(decoded.headerLine, HEADER)
    assert.equal(decoded.eventLines.length, 2)
    const tomb = JSON.parse(decoded.eventLines[1])
    assert.equal(tomb.type, CATALOG_TOMBSTONE_TYPE)
    assert.equal(tomb.seq, 1)
    assert.equal(tomb.data.tombstonedAt, 777)

    // A torn final frame defers the rewrite instead of dropping the tail.
    const tornFile = join(dir, 'torn.v4.jsonl.zstd')
    await writeFile(tornFile, Buffer.concat([before, Buffer.from([0x28, 0xfd, 0xb5])]))
    const torn = await rewriteSessionLog(tornFile, new Set([CHILD_DEAD]), 'zstd')
    assert.equal(torn.deferred, 'torn-tail')
    assert.deepEqual(await readFile(tornFile), Buffer.concat([before, Buffer.from([0x28, 0xfd, 0xb5])]))
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('scanZstdFrames rejects a wrong magic instead of misparsing', () => {
  assert.throws(() => scanZstdFrames(Buffer.from('not-a-zstd-frame-at-all!!')), /corrupt session log/)
})

test('selectGenerationLog prefers the highest version and the zstd tie-break', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-catalog-gen-'))
  try {
    await writeFile(join(dir, 'session.v3.jsonl'), 'x')
    assert.equal(selectGenerationLog(dir).version, 3)
    assert.equal(selectGenerationLog(dir).compression, 'none')
    await writeFile(join(dir, 'session.v4.jsonl'), 'x')
    assert.equal(selectGenerationLog(dir).compression, 'none')
    await writeFile(join(dir, 'session.v4.jsonl.zstd'), 'x')
    const best = selectGenerationLog(dir)
    assert.equal(best.version, 4)
    assert.equal(best.compression, 'zstd')
    assert.equal(selectGenerationLog(join(dir, 'absent')), null)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('dropProjectionCacheRecord removes the on-disk document and the live domain record', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-catalog-cache-'))
  try {
    const home = join(dir, '.dsh')
    const cacheFile = join(home, 'storages', 'session_projcache', 'sessions', `${PARENT}.json`)
    await mkdir(join(cacheFile, '..'), { recursive: true })
    await writeFile(cacheFile, '{}')
    const env = { ...process.env, DSH_HOME: home }
    const deleted = []
    const ctx = { get(name) {
      if (name !== 'storageDomain') return undefined
      return { domains: { get: (domain) => domain === 'session_projcache' ? { table: () => ({ delete: async (id) => { deleted.push(id); return true } }) } : undefined } }
    } }
    const outcome = await dropProjectionCacheRecord(ctx, PARENT, env)
    assert.deepEqual(outcome, { record: true, file: true })
    assert.deepEqual(deleted, [PARENT])
    await assert.rejects(access(cacheFile))
    const missing = await dropProjectionCacheRecord({}, CHILD_DEAD, env)
    assert.deepEqual(missing, { record: false, file: false })
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('scanStaleCatalogEntries flags only children that are unmapped, directory-less and not live', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-catalog-sweep-'))
  try {
    const home = join(dir, '.dsh')
    const env = { ...process.env, DSH_HOME: home }
    const parentDir = join(home, 'sessions', '--C-work--', PARENT)
    const aliveDir = join(home, 'sessions', '--C-work--', CHILD_ALIVE)
    await mkdir(parentDir, { recursive: true })
    await mkdir(aliveDir, { recursive: true })
    await writeFile(join(parentDir, 'session.v4.jsonl.zstd'), zstdLog(HEADER, [catalogEvent(1, CHILD_ALIVE), catalogEvent(2, CHILD_DEAD), catalogEvent(3, CHILD_MAPPED), plainEvent(4)]))
    const map = new Map([
      ['oc-parent', { openCodeSessionId: 'oc-parent', dshSessionId: PARENT, status: 'active' }],
      ['oc-mapped', { openCodeSessionId: 'oc-mapped', dshSessionId: CHILD_MAPPED, status: 'active' }],
    ])
    const results = await scanStaleCatalogEntries({ ctx: {}, map, env, logger: { warn() {} } })
    assert.deepEqual(results, [{ parentDshSessionId: PARENT, childIds: [CHILD_DEAD] }])
  } finally { await rm(dir, { recursive: true, force: true }) }
})

function liveScaffolding(present) {
  const calls = []
  const agent = { status: 'idle', cancel: async (reason) => { calls.push(`cancel:${reason.kind}`) }, whenIdle: async () => { calls.push('idle') } }
  const agents = { store: new Map([[PARENT, { agent }]]), get: (key) => key === PARENT ? agent : undefined, detachEntered: (entry) => { calls.push('evict-agent'); agents.store.delete(PARENT) } }
  const session = { id: PARENT }
  const sessions = {
    get: (key) => (key === PARENT && present.has(PARENT) ? session : undefined),
    flush: async () => { calls.push('flush') },
    store: new Map([[PARENT, { detach: async () => { calls.push('detach-session'); present.delete(PARENT) } }]]),
  }
  const ctx = { get: (name) => (name === 'agents' ? agents : undefined), sessions }
  return { ctx, calls }
}

test('cleanup rewrites a cold parent log and drops its projection cache', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-catalog-cold-'))
  try {
    const home = join(dir, '.dsh')
    const env = { ...process.env, DSH_HOME: home }
    const parentDir = join(home, 'sessions', '--C-work--', PARENT)
    await mkdir(parentDir, { recursive: true })
    const logFile = join(parentDir, 'session.v4.jsonl')
    await writePlainLog(logFile, HEADER, [plainEvent(0), catalogEvent(1, CHILD_DEAD)])
    const cacheFile = join(home, 'storages', 'session_projcache', 'sessions', `${PARENT}.json`)
    await mkdir(join(cacheFile, '..'), { recursive: true })
    await writeFile(cacheFile, '{}')

    const cleanup = createCatalogCleanup({ ctx: {}, env, logger: { warn() {} }, intervalMs: 0, sweepIntervalMs: 0 })
    assert.equal(cleanup.schedule(PARENT, CHILD_DEAD), true)
    assert.equal(cleanup.schedule('', CHILD_DEAD), false)
    await cleanup.processDeferred({ allowLive: false })
    cleanup.dispose()

    const decoded = decodeSessionLog(await readFile(logFile), 'none')
    assert.equal(JSON.parse(decoded.eventLines[1]).type, CATALOG_TOMBSTONE_TYPE)
    await assert.rejects(access(cacheFile))
    assert.deepEqual(cleanup.pending(), [])
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('cleanup runs the detach cycle for a live idle parent and republishes its row', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-catalog-live-'))
  try {
    const home = join(dir, '.dsh')
    const env = { ...process.env, DSH_HOME: home }
    const parentDir = join(home, 'sessions', '--C-work--', PARENT)
    await mkdir(parentDir, { recursive: true })
    const logFile = join(parentDir, 'session.v4.jsonl')
    await writePlainLog(logFile, HEADER, [catalogEvent(1, CHILD_DEAD)])
    const cacheFile = join(home, 'storages', 'session_projcache', 'sessions', `${PARENT}.json`)
    await mkdir(join(cacheFile, '..'), { recursive: true })
    await writeFile(cacheFile, '{}')

    const present = new Set([PARENT])
    const { ctx, calls } = liveScaffolding(present)
    const republished = []
    const cleanup = createCatalogCleanup({ ctx, env, logger: { warn() {} }, intervalMs: 0, sweepIntervalMs: 0, republish: async (id) => { republished.push(id) } })
    cleanup.schedule(PARENT, CHILD_DEAD)
    await cleanup.processDeferred({ allowLive: true })
    cleanup.dispose()

    assert.deepEqual(calls, ['cancel:disposed', 'idle', 'evict-agent', 'flush', 'detach-session'])
    assert.deepEqual(republished, [PARENT])
    const decoded = decodeSessionLog(await readFile(logFile), 'none')
    assert.equal(JSON.parse(decoded.eventLines[0]).type, CATALOG_TOMBSTONE_TYPE)
    await assert.rejects(access(cacheFile))
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('cleanup defers a running agent and a worker-busy parent, then heals both', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-catalog-busy-'))
  try {
    const home = join(dir, '.dsh')
    const env = { ...process.env, DSH_HOME: home }
    const parentDir = join(home, 'sessions', '--C-work--', PARENT)
    await mkdir(parentDir, { recursive: true })
    const logFile = join(parentDir, 'session.v4.jsonl')
    const original = [catalogEvent(1, CHILD_DEAD)]
    await writePlainLog(logFile, HEADER, original)

    // Running agent: deferred without touching the log.
    const present = new Set([PARENT])
    const { ctx } = liveScaffolding(present)
    ctx.get('agents').get(PARENT).status = 'running'
    const cleanup = createCatalogCleanup({ ctx, env, logger: { warn() {} }, intervalMs: 0, sweepIntervalMs: 0 })
    cleanup.schedule(PARENT, CHILD_DEAD)
    await cleanup.processDeferred({ allowLive: true })
    assert.deepEqual(cleanup.pending().map((item) => item.parentDshSessionId), [PARENT])
    assert.equal(decodeSessionLog(await readFile(logFile), 'none').eventLines[0], original[0])

    // Worker-busy guard: even an idle live parent waits for the predicate.
    ctx.get('agents').get(PARENT).status = 'idle'
    cleanup.setWorker(true, (id) => id === PARENT)
    await cleanup.processDeferred({ allowLive: true })
    assert.equal(cleanup.pending().length, 1)
    // Worker released: the queued item now runs the detach cycle.
    cleanup.setWorker(false)
    await cleanup.processDeferred({ allowLive: true })
    cleanup.dispose()
    assert.deepEqual(cleanup.pending(), [])
    const decoded = decodeSessionLog(await readFile(logFile), 'none')
    assert.equal(JSON.parse(decoded.eventLines[0]).type, CATALOG_TOMBSTONE_TYPE)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('mirror worker schedules catalog tombstoning when it deletes a subagent mirror', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-catalog-worker-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    await saveSessionMap(new Map([
      ['ses_root', { openCodeSessionId: 'ses_root', dshSessionId: PARENT, agentId: 'opencode', cwd: 'C:\\w', status: 'active' }],
      ['ses_child', { openCodeSessionId: 'ses_child', dshSessionId: CHILD_DEAD, kind: 'subagent', parentDshSessionId: PARENT, parentOpenCodeSessionId: 'ses_root', agentId: 'opencode', cwd: 'C:\\w', status: 'active' }],
    ]), undefined, env)
    const scheduled = []
    const dropped = []
    const deleted = []
    const worker = createMirrorWorker({
      ctx: { logger: { info() {}, warn() {} } }, env, logger: { info() {}, warn() {} },
      client: { async getSession(id) { throw Object.assign(new Error('not found'), { status: 404 }) }, async getRecentMessages() { return [] } },
      deleteNative: async (_ctx, mapping) => { deleted.push(mapping.dshSessionId) },
      catalogCleanup: {
        schedule: (parent, child) => { scheduled.push([parent, child]); return true },
        dropRecord: async (id) => { dropped.push(id); return { record: false, file: false } },
        setWorker() {},
        processDeferred: async () => {},
      },
    })
    await worker.tick()
    worker.stop()
    assert.deepEqual(deleted.sort(), [CHILD_DEAD, PARENT].sort())
    // The child retirement targets the parent log; the root itself has no parent.
    assert.deepEqual(scheduled, [[PARENT, CHILD_DEAD]])
    assert.deepEqual(dropped.sort(), [CHILD_DEAD, PARENT].sort())
  } finally { await rm(dir, { recursive: true, force: true }) }
})