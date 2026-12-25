import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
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

test('unstamped legacy intent is pruned during recovery and stops fencing effects', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-fence-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    // An intent written before the pid/epoch stamps existed records no
    // writer: recovery treats it as an orphan of a replaced load and prunes
    // it instead of fencing every later effect forever. (Same-PID intents
    // from an earlier plugin instance carry a foreign epoch and are pruned
    // the same way — see the prune tests.)
    await mkdir(join(dir, 'opencode-native'), { recursive: true })
    const journalFile = join(dir, 'opencode-native', 'mirror-journal.json')
    await writeFile(join(dir, 'opencode-native', 'mirror-journal.json'), JSON.stringify({
      version: 1,
      nextSeq: 2,
      intents: {
        '1-fence': { id: '1-fence', seq: 1, type: 'append', ocId: 'oc-fence', dshId: 'dsh-fence', detail: null },
      },
      receipts: {},
    }, null, 2))
    let appends = 0
    const worker = createMirrorWorker({
      ctx: { logger: { info() {}, warn() {}, error() {} }, sessions: { get: () => null } },
      env,
      client: { async getRecentMessages() { return [] } },
      append: async () => { appends += 1 },
    })
    await worker.tick()
    assert.equal(worker.journalStatus().blocked, false)
    const onDisk = JSON.parse(await readFile(journalFile, 'utf8'))
    assert.deepEqual(Object.keys(onDisk.intents), [])
    worker.stop()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('an intent owned by a still-alive process keeps fencing later effects', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-fence-live-'))
  const env = { ...process.env, DSH_HOME: dir }
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'ignore' })
  try {
    await mkdir(join(dir, 'opencode-native'), { recursive: true })
    await writeFile(join(dir, 'opencode-native', 'mirror-journal.json'), JSON.stringify({
      version: 1,
      nextSeq: 2,
      intents: {
        '1-live-writer': { id: '1-live-writer', seq: 1, type: 'append', ocId: 'oc-fence', dshId: 'dsh-fence', detail: null, pid: child.pid },
      },
      receipts: {},
    }, null, 2))
    let appends = 0
    const worker = createMirrorWorker({
      ctx: { logger: { info() {}, warn() {}, error() {} }, sessions: { get: () => null } },
      env,
      client: { async getRecentMessages() { return [] } },
      append: async () => { appends += 1 },
    })
    await worker.tick()
    // The recorded writer is alive, so the intent is not an orphan: the
    // unknown outcome keeps fencing every later effect.
    assert.equal(appends, 0)
    assert.equal(worker.journalStatus().blocked, true)
    assert.equal(worker.journalStatus().lastPersistenceCode, 'ERR_OPENCODE_NATIVE_JOURNAL_UNRESOLVED')
    worker.stop()
  } finally {
    child.kill()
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

// --- dead-process intent self-healing (journal recovery) ---

test('pruneDeadIntents removes intents whose owner is gone or unstamped, keeps live foreign writers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-prune-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    await mkdir(join(dir, 'opencode-native'), { recursive: true })
    const journalFile = join(dir, 'opencode-native', 'mirror-journal.json')
    await writeFile(journalFile, JSON.stringify({
      version: 1,
      nextSeq: 4,
      intents: {
        '1-dead': { id: '1-dead', seq: 1, type: 'import-root', ocId: 'oc-dead', dshId: 'dsh-dead', detail: null, pid: 424242 },
        '2-live': { id: '2-live', seq: 2, type: 'append', ocId: 'oc-live', dshId: 'dsh-live', detail: null, pid: 424243 },
        '3-legacy': { id: '3-legacy', seq: 3, type: 'append', ocId: 'oc-legacy', dshId: 'dsh-legacy', detail: null },
      },
      receipts: {},
    }, null, 2))
    const journal = await new MirrorJournal({ env }).load()
    // Only PID 424243 is alive; the current PID is neither foreign PID. The
    // dead-PID intent and the unstamped legacy intent are pruned; the intent
    // of the live foreign writer survives.
    const pruned = await journal.pruneDeadIntents({ isAlive: (pid) => pid === 424243, currentPid: 1 })
    assert.deepEqual(pruned.map((intent) => intent.id), ['1-dead', '3-legacy'])
    assert.deepEqual(Object.keys(journal.state.intents), ['2-live'])
    const onDisk = JSON.parse(await readFile(journalFile, 'utf8'))
    assert.deepEqual(Object.keys(onDisk.intents), ['2-live'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('pruneDeadIntents prunes same-process orphans and unstamped legacy intents but keeps the current epoch', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-prune-mine-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    await mkdir(join(dir, 'opencode-native'), { recursive: true })
    const journalFile = join(dir, 'opencode-native', 'mirror-journal.json')
    await writeFile(journalFile, JSON.stringify({
      version: 1,
      nextSeq: 5,
      intents: {
        // A plugin reload reuses the host PID: a same-PID intent whose epoch is
        // missing (older plugin version) or differs (previous plugin instance)
        // was written by a writer that no longer exists and must be pruned.
        '1-orphan': { id: '1-orphan', seq: 1, type: 'append', ocId: 'oc-orphan', dshId: 'dsh-orphan', detail: null, pid: process.pid },
        '2-stale-epoch': { id: '2-stale-epoch', seq: 2, type: 'append', ocId: 'oc-stale', dshId: 'dsh-stale', detail: null, pid: process.pid, epoch: 'previous-instance' },
        // Only this instance's own epoch survives; the PID-less legacy
        // intent is pruned as an orphan of a replaced load.
        '3-current': { id: '3-current', seq: 3, type: 'append', ocId: 'oc-current', dshId: 'dsh-current', detail: null, pid: process.pid, epoch: 'test-epoch' },
        '4-legacy': { id: '4-legacy', seq: 4, type: 'append', ocId: 'oc-legacy', dshId: 'dsh-legacy', detail: null },
      },
      receipts: {},
    }, null, 2))
    const journal = await new MirrorJournal({ env, epoch: 'test-epoch' }).load()
    // Even with isAlive reporting everything dead, only this instance's own
    // epoch must survive.
    const pruned = await journal.pruneDeadIntents({ isAlive: () => false, currentPid: process.pid })
    assert.deepEqual(pruned.map((intent) => intent.id), ['1-orphan', '2-stale-epoch', '4-legacy'])
    assert.deepEqual(Object.keys(journal.state.intents), ['3-current'])
    const onDisk = JSON.parse(await readFile(journalFile, 'utf8'))
    assert.deepEqual(Object.keys(onDisk.intents), ['3-current'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('begin stamps the instance epoch and an in-flight transaction survives pruning', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-prune-live-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    await mkdir(join(dir, 'opencode-native'), { recursive: true })
    const journal = await new MirrorJournal({ env, epoch: 'live-epoch' }).load()
    const tx = await journal.begin({ type: 'import-root', ocId: 'oc-live', dshId: 'dsh-live' })
    assert.equal(journal.state.intents[tx.id].epoch, 'live-epoch')
    // A dead-process sweep must never fence this instance's own transaction.
    const pruned = await journal.pruneDeadIntents({ isAlive: () => false, currentPid: process.pid })
    assert.deepEqual(pruned, [])
    assert.ok(journal.state.intents[tx.id])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

async function reapDeadPid() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })
    child.on('error', reject)
    child.on('exit', () => resolve(child.pid))
  })
}

async function seedDeadImportJournal(dir, env, oc, dshId, deadPid, status) {
  await saveSessionMap(new Map([[oc, {
    openCodeSessionId: oc,
    dshSessionId: dshId,
    status,
    ...(status === 'active' ? { lastMirroredMessageId: 'm1' } : {}),
  }]]), undefined, env)
  await mkdir(join(dir, 'opencode-native'), { recursive: true })
  await writeFile(join(dir, 'opencode-native', 'mirror-journal.json'), JSON.stringify({
    version: 1,
    nextSeq: 2,
    intents: {
      '1-dead': { id: '1-dead', seq: 1, type: 'import-root', ocId: oc, dshId, detail: null, pid: deadPid },
    },
    receipts: {},
  }, null, 2))
}

test('a dead import-root intent is pruned on recovery, residue removed, active mapping dropped', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-dead-import-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    const deadPid = await reapDeadPid()
    const oc = 'ses_dead_import'
    const dshId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    await seedDeadImportJournal(dir, env, oc, dshId, deadPid, 'active')
    const journal = await new MirrorJournal({ env }).load()
    let deletedDshId = null
    const worker = createMirrorWorker({
      ctx: { logger: { info() {}, warn() {}, error() {} }, sessions: { get: () => null } },
      env,
      journal,
      client: { async getRecentMessages() { return [] } },
      deleteNative: async (context, mapping) => { deletedDshId = mapping && mapping.dshSessionId; return { deleted: true, filesRemoved: 1, warnings: [] } },
    })
    await worker.tick()
    // The dead intent was pruned, so the journal no longer fences.
    assert.equal(worker.journalStatus().blocked, false)
    assert.deepEqual(Object.keys(journal.state.intents), [])
    // The partial residue session was removed...
    assert.equal(deletedDshId, dshId)
    // ...and the stale 'active' mapping dropped so discovery re-imports it.
    assert.equal((await loadSessionMap(undefined, env)).has(oc), false)
    worker.stop()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a dead import-root intent keeps a hydrating mapping for retry while removing residue', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-dead-import-hydrating-'))
  const env = { ...process.env, DSH_HOME: dir }
  try {
    const deadPid = await reapDeadPid()
    const oc = 'ses_dead_import_hydrating'
    const dshId = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff'
    await seedDeadImportJournal(dir, env, oc, dshId, deadPid, 'hydrating')
    const journal = await new MirrorJournal({ env }).load()
    let deletedDshId = null
    const worker = createMirrorWorker({
      ctx: { logger: { info() {}, warn() {}, error() {} }, sessions: { get: () => null } },
      env,
      journal,
      client: { async getRecentMessages() { return [] } },
      deleteNative: async (context, mapping) => { deletedDshId = mapping && mapping.dshSessionId; return { deleted: true, filesRemoved: 1, warnings: [] } },
    })
    await worker.tick()
    assert.equal(worker.journalStatus().blocked, false)
    assert.equal(deletedDshId, dshId)
    // The hydrating mapping is retry-eligible, so it is kept for the next
    // import attempt rather than dropped.
    const kept = (await loadSessionMap(undefined, env)).get(oc)
    assert.equal(kept.status, 'hydrating')
    worker.stop()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
