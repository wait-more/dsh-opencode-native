import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appendExternalMessages, createMirrorWorker } from '../../src/opencode/mirror-worker.js'
import { loadSessionMap, saveSessionMap } from '../../src/opencode/session-map.js'
import { MirrorJournal } from '../../src/opencode/mirror-journal.js'

test('journal survives map EPERM after native append without replay', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-recovery-'))
  const env = { ...process.env, DSH_HOME: dir }
  const states = []
  let failMapRename = false
  let mapRenames = 0
  const realFs = await import('node:fs/promises')
  const fs = {
    mkdir: realFs.mkdir,
    writeFile: realFs.writeFile,
    unlink: realFs.unlink,
    async rename(from, to) {
      if (to.endsWith('sessions.json') && failMapRename) {
        mapRenames += 1
        const error = new Error('simulated Windows rename EPERM')
        error.code = 'EPERM'
        throw error
      }
      return realFs.rename(from, to)
    },
  }
  try {
    const oc = 'ses_recovery'
    await saveSessionMap(new Map([[
      oc,
      {
        openCodeSessionId: oc,
        dshSessionId: 'dsh-recovery',
        agentId: 'opencode',
        cwd: 'C:\\w',
        status: 'active',
        lastMirroredMessageId: 'm1',
      },
    ]]), undefined, env)
    const recent = [
      { id: 'm3', type: 'idle', time: { created: 30 } },
      { id: 'm2', type: 'user', time: { created: 20 }, text: 'external' },
      { id: 'm1', type: 'idle', time: { created: 10 } },
    ]
    const worker = createMirrorWorker({
      ctx: {
        logger: { info() {}, warn() {} },
        sessions: { get: () => null },
        sessionData: {
          async open() {
            return {
              snapshotEvents: () => states,
              append(events) { states.push(...events) },
              async flush() {},
              async close() {},
            }
          },
        },
      },
      env,
      client: { async getRecentMessages() { return recent } },
      append: async (ctx, dshId, messages, options) => {
        assert.equal(dshId, 'dsh-recovery')
        return appendExternalMessages(ctx, dshId, messages, { ...options, report: true })
      },
      mapOptions: { fs, renameDelaysMs: [0], sleep: async () => {} },
    })
    failMapRename = true
    await worker.tick()
    assert.equal(worker.journalStatus().lastPersistenceCode, 'EPERM')
    assert.equal(worker.journalStatus().enabled, true)
    worker.stop()
    assert.equal(mapRenames, 1)
    assert.ok(states.length > 0)
    const journal = JSON.parse(await readFile(join(dir, 'opencode-native', 'mirror-journal.json'), 'utf8'))
    assert.equal(Object.keys(journal.receipts).length, 1)
    assert.equal(Object.keys(journal.intents).length, 0)
    const before = await readFile(join(dir, 'opencode-native', 'sessions.json'), 'utf8')
    assert.equal(JSON.parse(before).sessions[oc].lastMirroredMessageId, 'm1')

    let replayed = 0
    const restarted = createMirrorWorker({
      ctx: {
        logger: { info() {}, warn() {} },
        sessions: { get: () => null },
        sessionData: {
          async open() {
            return {
              snapshotEvents: () => states,
              append(events) { states.push(...events) },
              async flush() {},
              async close() {},
            }
          },
        },
      },
      env,
      client: { async getRecentMessages() { return recent } },
      append: async () => { replayed += 1 },
      mapOptions: { fs: {}, renameDelaysMs: [0], sleep: async () => {} },
    })
    await restarted.tick()
    restarted.stop()
    assert.equal(replayed, 0)
    const after = await loadSessionMap(undefined, env)
    assert.equal(after.get(oc).lastMirroredMessageId, 'm3')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('unresolved intent fences further native effects', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-fence-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    const journal = await new MirrorJournal({ env }).load()
    await journal.begin({ type: 'append', ocId: 'oc-fence', dshId: 'dsh-fence' })
    let appends = 0
    const worker = createMirrorWorker({
      ctx: { logger: { info() {}, warn() {}, error() {} }, sessions: { get: () => null } },
      env,
      client: { async getRecentMessages() { return [] } },
      append: async () => { appends += 1 },
    })
    await worker.tick()
    assert.equal(appends, 0)
    assert.equal(worker.journalStatus().blocked, true)
    assert.equal(worker.journalStatus().lastPersistenceCode, 'ERR_OPENCODE_NATIVE_JOURNAL_UNRESOLVED')
    worker.stop()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('delete map EPERM recovers without replaying native deletion', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-delete-recovery-'))
  const env = { ...process.env, DSH_HOME: dir }
  let deletes = 0
  let failMap = true
  const realFs = await import('node:fs/promises')
  const fs = {
    mkdir: realFs.mkdir,
    writeFile: realFs.writeFile,
    unlink: realFs.unlink,
    async rename(from, to) {
      if (failMap && to.endsWith('sessions.json')) {
        const error = new Error('simulated Windows rename EPERM')
        error.code = 'EPERM'
        throw error
      }
      return realFs.rename(from, to)
    },
  }
  try {
    const oc = 'ses_delete'
    await saveSessionMap(new Map([[oc, {
      openCodeSessionId: oc,
      dshSessionId: 'dsh-delete',
      status: 'active',
    }]]), undefined, env)
    const client = {
      async getSession() {
        const error = new Error('gone')
        error.status = 404
        throw error
      },
    }
    const worker = createMirrorWorker({
      ctx: { logger: { info() {}, warn() {}, error() {} }, sessions: { get: () => null } },
      env,
      client,
      deleteNative: async () => { deletes += 1; return { deleted: true, warnings: [] } },
      mapOptions: { fs, renameDelaysMs: [0], sleep: async () => {} },
    })
    await worker.tick()
    assert.equal(deletes, 1)
    assert.equal(worker.journalStatus().lastPersistenceCode, 'EPERM')
    worker.stop()
    assert.equal((await loadSessionMap(undefined, env)).has(oc), true)
    const journal = JSON.parse(await readFile(join(dir, 'opencode-native', 'mirror-journal.json'), 'utf8'))
    assert.equal(Object.keys(journal.receipts).length, 1)
    assert.equal(Object.keys(journal.receipts)[0].includes('-'), true)

    failMap = false
    const restarted = createMirrorWorker({
      ctx: { logger: { info() {}, warn() {}, error() {} }, sessions: { get: () => null } },
      env,
      client,
      deleteNative: async () => { deletes += 1; return { deleted: true, warnings: [] } },
    })
    await restarted.tick()
    restarted.stop()
    assert.equal(deletes, 1)
    assert.equal((await loadSessionMap(undefined, env)).has(oc), false)
    const after = JSON.parse(await readFile(join(dir, 'opencode-native', 'mirror-journal.json'), 'utf8'))
    assert.deepEqual(after.receipts, {})
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('an in-process import intent defers the worker tick without permanent blocking', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-busy-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    const oc = 'ses_busy_import'
    await saveSessionMap(new Map([[oc, {
      openCodeSessionId: oc,
      dshSessionId: 'dsh-busy-import',
      status: 'active',
      lastMirroredMessageId: 'old',
    }]]), undefined, env)
    const journal = await new MirrorJournal({ env }).load()
    const tx = await journal.begin({ type: 'import-root', ocId: 'ses_other', dshId: 'dsh-other' })
    let appends = 0
    const worker = createMirrorWorker({
      ctx: { logger: { info() {}, warn() {}, error() {} }, sessions: { get: () => null } },
      env,
      journal,
      client: { async getRecentMessages() { return [
        { id: 'new-idle', type: 'idle', time: { created: 30 } },
        { id: 'new-assistant', type: 'assistant', finish: 'stop', time: { created: 20, completed: 25 }, content: [{ type: 'text', text: 'ok' }] },
        { id: 'new-user', type: 'user', time: { created: 15 }, text: 'hi' },
        { id: 'old', type: 'idle', time: { created: 1 } },
      ] } },
      append: async () => { appends += 1; return 1 },
    })
    await worker.tick()
    assert.equal(appends, 0)
    assert.equal(worker.journalStatus().blocked, false)
    await journal.noop(tx)
    await worker.tick()
    assert.equal(appends, 1)
    assert.equal((await loadSessionMap(undefined, env)).get(oc).lastMirroredMessageId, 'new-idle')
    worker.stop()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('stopAndWait wakes the event retry loop and waits for background work', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-stop-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    const worker = createMirrorWorker({
      ctx: { logger: { info() {}, warn() {}, error() {} }, sessions: { get: () => null } },
      env,
      client: {},
      append: async () => {},
      intervalMs: 5,
      eventRetryMs: 60000,
      eventSource: async function* () { throw new Error('stream down') },
    })
    worker.start()
    await new Promise((resolve) => setTimeout(resolve, 20))
    const started = Date.now()
    await worker.stopAndWait()
    assert.ok(Date.now() - started < 1000)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('journal ack validates a fresh mapped receipt', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-journal-'))
  const journal = await new MirrorJournal({ env: { DSH_HOME: dir } }).load()
  try {
    const tx = await journal.begin({ type: 'append', ocId: 'oc', dshId: 'dsh' })
    const receipt = await journal.applied(tx, [{
      ocId: 'oc',
      draft: {
        openCodeSessionId: 'oc',
        dshSessionId: 'dsh',
        status: 'active',
        lastMirroredMessageId: 'm2',
      },
    }])
    assert.equal(receipt.seq, 1)
    await assert.rejects(
      journal.ack([tx.id], new Map([['oc', { openCodeSessionId: 'oc', dshSessionId: 'dsh', status: 'active', mirrorRevision: 1 }]])),
      /refusing to acknowledge receipt/,
    )
    await journal.ack([tx.id], new Map([['oc', receipt.snapshots[0].draft]]))
    assert.deepEqual(journal.pendingReceiptIds(), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
