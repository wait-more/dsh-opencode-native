import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  AtomicWriteError,
  isAtomicWriteError,
  isStorageFailure,
  writeJsonAtomic,
  writeTextAtomic,
} from '../../src/util/atomic-json.js'

function fault(code, syscall = 'rename') {
  return Object.assign(new Error(`${code}: injected`, { cause: new Error('hook') }), { code, syscall })
}

async function workspace(t) {
  const dir = await mkdtemp(join(tmpdir(), 'oc-atomic-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('atomic writes create nested files, replace contents, preserve UTF-8 and leave no temp files', async (t) => {
  const dir = await workspace(t)
  const path = join(dir, 'new', 'nested', 'state.json')
  assert.deepEqual(await writeJsonAtomic(path, { title: '中文标题', lines: ['a', 'b'], version: 1 }), { path, attempts: 1 })
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { title: '中文标题', lines: ['a', 'b'], version: 1 })
  assert.deepEqual(await writeJsonAtomic(path, { replaced: true }), { path, attempts: 1 })
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { replaced: true })
  assert.deepEqual(await readdir(join(dir, 'new', 'nested')), ['state.json'])
})

test('transient Windows rename refusals retry only rename, keep bytes complete, and clean the temp', async (t) => {
  const dir = await workspace(t)
  const path = join(dir, 'sessions.json')
  await writeFile(path, 'OLD', 'utf8')
  for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
    const writes = []
    const renames = []
    const sleeps = []
    const result = await writeTextAtomic(path, `complete:${code}`, {
      pid: 42,
      now: () => 1234,
      randomId: () => `id-${code}`,
      renameDelaysMs: [0, 10, 25, 5],
      sleep: async (ms) => { sleeps.push(ms) },
      fs: {
        writeFile: async (...args) => { writes.push(args.slice(0, 2)); return writeFile(...args) },
        rename: async (...args) => {
          renames.push(args)
          if (renames.length < 3) throw fault(code)
          const { rename } = await import('node:fs/promises')
          return rename(...args)
        },
      },
    })
    assert.deepEqual(result, { path, attempts: 3 })
    assert.equal(writes.length, 1)
    assert.equal(renames.length, 3)
    assert.equal(renames[0][1], path)
    assert.match(renames[0][0], new RegExp(`sessions\\.json\\.42\\.1234\\.\\d+\\.id-${code}\\.tmp$`))
    assert.deepEqual(sleeps, [10, 25])
    assert.equal(await readFile(path, 'utf8'), `complete:${code}`)
    assert.deepEqual(await readdir(dir), ['sessions.json'])
  }
})

test('exhausted transient refusal reports attempts, leaves the prior file, removes its temp and never rewrites', async (t) => {
  const dir = await workspace(t)
  const path = join(dir, 'sessions.json')
  await writeFile(path, 'PRIOR COMPLETE BYTES', 'utf8')
  let writes = 0
  let renames = 0
  const warnings = []
  const sleeps = []
  await assert.rejects(writeTextAtomic(path, 'LOSSY NEW BYTES', {
    pid: 7,
    now: () => 99,
    randomId: () => 'attempt-id',
    renameDelaysMs: [0, 1, 2],
    sleep: async (ms) => { sleeps.push(ms) },
    logger: { warn: (line) => { warnings.push(line); throw new Error('logger broke') } },
    fs: {
      writeFile: async () => { writes += 1 },
      rename: async () => { renames += 1; throw fault('EPERM') },
      unlink: async (temp) => {
        assert.match(temp, /sessions\.json\.7\.99\.\d+\.attempt-id\.tmp$/)
        throw fault('EPERM', 'unlink')
      },
    },
  }), (error) => {
    assert.ok(error instanceof AtomicWriteError)
    assert.ok(isAtomicWriteError(error))
    assert.ok(isStorageFailure(error))
    assert.equal(error.code, 'EPERM')
    assert.equal(error.operation, 'rename')
    assert.equal(error.attempts, 3)
    assert.equal(error.path, path)
    assert.match(error.temporary, /\.tmp$/)
    assert.equal(error.cause?.code, 'EPERM')
    return true
  })
  assert.equal(writes, 1)
  assert.equal(renames, 3)
  assert.deepEqual(sleeps, [1, 2])
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /could not remove temporary file/)
  assert.equal(await readFile(path, 'utf8'), 'PRIOR COMPLETE BYTES')
  assert.deepEqual(await readdir(dir), ['sessions.json'])
})

test('non-transient rename/write/mkdir errors fail immediately and preserve target bytes', async (t) => {
  const dir = await workspace(t)
  const path = join(dir, 'sessions.json')
  await writeFile(path, 'KEEP', 'utf8')
  for (const operation of ['rename', 'write']) {
    let calls = 0
    let sleeps = 0
    await assert.rejects(writeTextAtomic(path, 'next', {
      renameDelaysMs: [0, 10, 20],
      sleep: async () => { sleeps += 1 },
      fs: operation === 'rename'
        ? { rename: async () => { calls += 1; throw fault('ENOSPC') }, unlink: async () => {} }
        : { writeFile: async () => { calls += 1; throw fault('ENOSPC', 'write') } },
    }), (error) => {
      assert.ok(isStorageFailure(error))
      assert.equal(error.code, 'ENOSPC')
      assert.equal(error.attempts, 1)
      assert.equal(error.operation, operation)
      assert.match(error.temporary, /\.tmp$/)
      return true
    })
    assert.equal(calls, 1)
    assert.equal(sleeps, 0)
    assert.equal(await readFile(path, 'utf8'), 'KEEP')
  }
  let wrote = false
  await assert.rejects(writeTextAtomic(path, 'x', {
    fs: { mkdir: async () => { throw fault('EACCES', 'mkdir') }, writeFile: async () => { wrote = true } },
  }), (error) => error instanceof AtomicWriteError && error.operation === 'mkdir' && error.code === 'EACCES' && error.attempts === 1)
  assert.equal(wrote, false)
})

test('retry wait failures become storage errors without rewriting or masking cleanup', async (t) => {
  const dir = await workspace(t)
  const path = join(dir, 'sessions.json')
  let writes = 0
  let renames = 0
  await assert.rejects(writeTextAtomic(path, 'payload', {
    renameDelaysMs: [0, 15, 30],
    sleep: async () => { throw new Error('timer aborted') },
    fs: {
      writeFile: async () => { writes += 1 },
      rename: async () => { renames += 1; throw fault('EPERM') },
      unlink: async () => { throw fault('EACCES', 'unlink') },
    },
  }), (error) => {
    assert.ok(isStorageFailure(error))
    assert.equal(error.operation, 'retry-wait')
    assert.equal(error.attempts, 2)
    assert.match(error.message, /timer aborted/)
    assert.match(error.message, /after 2 attempt/)
    return true
  })
  assert.equal(writes, 1)
  assert.equal(renames, 1)
  assert.deepEqual(await readdir(dir), [])
})

test('JSON serialization errors and invalid arguments never touch the filesystem', async () => {
  const circular = {}; circular.self = circular
  for (const value of [circular, 1n, undefined]) {
    let touched = 0
    const fs = new Proxy({}, { get: () => async () => { touched += 1 } })
    await assert.rejects(async () => writeJsonAtomic('ignored', value, { fs }))
    assert.equal(touched, 0)
  }
  for (const [path, text] of [['', 'x'], [null, 'x'], ['x', 1]]) {
    let touched = 0
    await assert.rejects(async () => writeTextAtomic(path, text, { fs: new Proxy({}, { get: () => async () => { touched += 1 } }) }), TypeError)
    assert.equal(touched, 0)
  }
})

test('concurrent atomic writes use distinct temps and every successful read is one complete document', async (t) => {
  const dir = await workspace(t)
  const path = join(dir, 'sessions.json')
  const documents = Array.from({ length: 12 }, (_, index) => ({ index, padding: '字'.repeat(1000 + index) }))
  const failures = []
  const settled = await Promise.allSettled(documents.map((doc) => writeJsonAtomic(path, doc)))
  for (const result of settled) if (result.status === 'rejected') failures.push(result.reason)
  assert.equal(failures.length, 0, failures[0]?.stack || failures[0]?.message)
  const final = JSON.parse(await readFile(path, 'utf8'))
  assert.ok(documents.some((doc) => JSON.stringify(doc) === JSON.stringify(final)))
  assert.deepEqual(await readdir(dir), ['sessions.json'])
})

test('empty delay list still retries once and storage error recognition is conservative', async () => {
  let writes = 0
  const warnings = []
  const custom = { [Symbol.for('dsh-opencode-native.storage-failure')]: true }
  assert.ok(isStorageFailure(custom))
  for (const value of [null, {}, new Error('plain'), { code: 'EPERM' }]) assert.equal(isStorageFailure(value), false)
  await assert.rejects(writeTextAtomic('relative.json', 'x', {
    renameDelaysMs: [],
    logger: { warn: (line) => warnings.push(line) },
    fs: {
      mkdir: async () => {},
      writeFile: async () => { writes += 1 },
      rename: async () => { throw fault('EBUSY') },
      // ENOENT cleanup is silently ignored.
      unlink: async () => { throw fault('ENOENT', 'unlink') },
    },
  }), (error) => isStorageFailure(error) && error.attempts === 1 && error.operation === 'rename')
  assert.equal(writes, 1)
  assert.deepEqual(warnings, [])
})

test('same-destination writes run in submission order through write and rename', async (t) => {
  const dir = await workspace(t)
  const path = join(dir, 'sessions.json')
  let releaseRename
  const renameGate = new Promise((resolve) => { releaseRename = resolve })
  let enteredRename
  const renameEntered = new Promise((resolve) => { enteredRename = resolve })
  let secondWrote = false
  const first = writeJsonAtomic(path, { generation: 1 }, {
    fs: {
      rename: async (...args) => {
        enteredRename()
        await renameGate
        const { rename } = await import('node:fs/promises')
        return rename(...args)
      },
    },
  })
  await renameEntered
  const second = writeJsonAtomic(path, { generation: 2 }, {
    fs: { writeFile: async (...args) => { secondWrote = true; const { writeFile } = await import('node:fs/promises'); return writeFile(...args) } },
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(secondWrote, false, 'second writer must wait while the first is between write and rename')
  releaseRename()
  await Promise.all([first, second])
  assert.equal(secondWrote, true)
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { generation: 2 })
  assert.deepEqual(await readdir(dir), ['sessions.json'])
})

test('failed destination write releases the next writer, including after transient retries', async (t) => {
  const dir = await workspace(t)
  const path = join(dir, 'sessions.json')
  const sleeps = []
  const first = writeJsonAtomic(path, { generation: 'failed' }, {
    renameDelaysMs: [0, 5],
    sleep: async (ms) => { sleeps.push(ms) },
    fs: { rename: async () => { throw fault('EPERM') }, unlink: async () => { throw fault('EPERM', 'unlink') } },
  })
  const second = writeJsonAtomic(path, { generation: 'next' })
  let failedTemporary
  await assert.rejects(first, (error) => {
    failedTemporary = error.temporary
    return isAtomicWriteError(error) && error.attempts === 2
  })
  await second
  assert.deepEqual(sleeps, [5])
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { generation: 'next' })
  // The first call owns its failed cleanup temp; the second call neither reused
  // nor deleted it and leaves its own distinct temp cleaned after rename.
  assert.deepEqual(await readdir(dir), ['sessions.json', failedTemporary.split('\\').pop()])
  // A caller error does not poison the queue for the same resolved destination.
  const third = writeTextAtomic(path, JSON.stringify({ generation: 'third' }))
  const fourth = writeJsonAtomic(join(path), { generation: 'fourth' })
  await Promise.all([third, fourth])
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { generation: 'fourth' })
})

test('different destinations do not block each other and rejected serialization never queues', async (t) => {
  const dir = await workspace(t)
  const blockedPath = join(dir, 'blocked.json')
  const otherPath = join(dir, 'other.json')
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let entered
  const didEnter = new Promise((resolve) => { entered = resolve })
  const blocked = writeJsonAtomic(blockedPath, { id: 'blocked' }, {
    fs: { rename: async (...args) => { entered(); await gate; const { rename } = await import('node:fs/promises'); return rename(...args) } },
  })
  await didEnter
  await writeJsonAtomic(otherPath, { id: 'other' })
  assert.deepEqual(JSON.parse(await readFile(otherPath, 'utf8')), { id: 'other' })
  const circular = {}; circular.self = circular
  await assert.rejects(async () => writeJsonAtomic(blockedPath, circular))
  release()
  await blocked
  assert.deepEqual(JSON.parse(await readFile(blockedPath, 'utf8')), { id: 'blocked' })
  const after = await writeJsonAtomic(blockedPath, { id: 'after' })
  assert.equal(after.attempts, 1)
  assert.deepEqual(JSON.parse(await readFile(blockedPath, 'utf8')), { id: 'after' })
})
