/* Atomic UTF-8/JSON replacement with bounded retry for transient Windows
 * sharing violations. A failed write never replaces the previous file.
 */

import { randomUUID } from 'node:crypto'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

const DEFAULT_FS = { mkdir, rename, unlink, writeFile }
const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
const DEFAULT_RENAME_DELAYS_MS = [0, 15, 30, 75, 150, 250]
const STORAGE_FAILURE = Symbol.for('dsh-opencode-native.storage-failure')
let sequence = 0
// A per-destination queue in this process. A rename is only one atomic step:
// without covering the whole write/rename/cleanup section, two writers can
// each complete their own rename yet leave the older value as the final file.
// This is deliberately not a cross-process lock (another process can still
// replace the destination while this one is waiting between rename attempts).
const destinations = new Map()

async function withDestinationQueue(path, work) {
  const key = resolve(path)
  const previous = destinations.get(key) ?? Promise.resolve()
  let release
  const current = new Promise((done) => { release = done })
  destinations.set(key, current)
  await previous
  try {
    return await work()
  } finally {
    release()
    if (destinations.get(key) === current) destinations.delete(key)
  }
}

function codeOf(error) {
  return error && typeof error === 'object' && typeof error.code === 'string' ? error.code : ''
}

export class AtomicWriteError extends Error {
  constructor(cause, details) {
    const reason = cause instanceof Error ? cause.message : String(cause)
    super(`atomic ${details.operation} ${details.path} failed after ${details.attempts} attempt(s): ${reason}`, { cause })
    this.name = 'AtomicWriteError'
    this.code = codeOf(cause) || 'ERR_ATOMIC_WRITE'
    this.errno = cause?.errno
    this.syscall = cause?.syscall
    this.path = details.path
    this.operation = details.operation
    this.attempts = details.attempts
    if (details.temporary) this.temporary = details.temporary
    this[STORAGE_FAILURE] = true
  }
}

/** True for failures produced by durable file operations in this layer. */
export function isAtomicWriteError(error) {
  return Boolean(error && typeof error === 'object' && (error[STORAGE_FAILURE] === true || error instanceof AtomicWriteError))
}

export const isStorageFailure = isAtomicWriteError

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function targetFromOptions(options) {
  return options && typeof options === 'object' ? options : {}
}

async function removeOwnTemporary(fs, path, logger) {
  if (typeof fs.unlink !== 'function') return
  try { await fs.unlink(path) } catch (error) {
    if (codeOf(error) !== 'ENOENT') {
      try { logger?.warn?.(`[opencode-native] could not remove temporary file ${path}: ${error instanceof Error ? error.message : String(error)}`) } catch { /* cleanup diagnostics never mask the write result */ }
    }
  }
}

/**
 * Replace `path` with complete `text` bytes. The unique temporary name is
 * private to this call and is removed on every failed attempt. Only an
 * explicit Windows sharing/access refusal from rename is retried; other
 * errors (for example ENOSPC or a directory target) fail immediately.
 */
export async function writeTextAtomic(path, text, options = {}) {
  const opts = targetFromOptions(options)
  if (typeof path !== 'string' || path.length === 0) throw new TypeError('atomic write path must be a non-empty string')
  if (typeof text !== 'string') throw new TypeError('atomic write data must be a string')
  const fs = { ...DEFAULT_FS, ...(opts.fs ?? {}) }
  const delays = Array.isArray(opts.renameDelaysMs) ? opts.renameDelaysMs : DEFAULT_RENAME_DELAYS_MS
  const retryDelays = delays.length > 0 ? delays : [0]
  const sleep = typeof opts.sleep === 'function' ? opts.sleep : defaultSleep
  const pid = Number.isInteger(opts.pid) ? opts.pid : process.pid
  const now = typeof opts.now === 'function' ? opts.now : Date.now
  const randomId = typeof opts.randomId === 'function' ? opts.randomId : randomUUID
  const logger = opts.logger

  return withDestinationQueue(path, async () => {
    try {
      await fs.mkdir(dirname(path), { recursive: true })
    } catch (cause) {
      throw new AtomicWriteError(cause, { path, operation: 'mkdir', attempts: 1 })
    }

    sequence += 1
    const temporary = `${path}.${pid}.${now()}.${sequence}.${randomId()}.tmp`
    let written = false
    let touched = false
    try {
      let failCount = 0
      for (let attempt = 0; attempt < retryDelays.length; attempt += 1) {
        const wait = retryDelays[attempt]
        let waiting = false
        try {
          if (attempt > 0 && wait > 0) {
            waiting = true
            await sleep(wait)
            waiting = false
          }
          if (!written) {
            touched = true
            await fs.writeFile(temporary, text, 'utf8')
            written = true
          }
          await fs.rename(temporary, path)
          return { path, attempts: attempt + 1 }
        } catch (error) {
          failCount = attempt + 1
          const retryable = written && TRANSIENT_RENAME_CODES.has(codeOf(error)) && attempt + 1 < retryDelays.length
          if (retryable) continue
          throw new AtomicWriteError(error, {
            path,
            operation: waiting ? 'retry-wait' : (written ? 'rename' : 'write'),
            attempts: failCount,
            // Keep ownership of the temporary until cleanup succeeds, so a
            // failed close/unlink cannot hide a leftover partial file.
            temporary,
          })
        }
      }
      // The loop always returns or throws; keep an explicit failure for bad counters.
      throw new AtomicWriteError(new Error('atomic write retry budget exhausted'), { path, operation: 'rename', attempts: failCount })
    } finally {
      // Remove only this call's temporary; after rename succeeded it no longer
      // exists. Cleanup failures are diagnostics, never a second write or a
      // replacement of the original storage error.
      if (touched) await removeOwnTemporary(fs, temporary, logger)
    }
  })
}

/** Serialize complete JSON first; serialization errors never touch the file. */
export function writeJsonAtomic(path, value, options = {}) {
  const serialized = JSON.stringify(value, null, 2)
  if (typeof serialized !== 'string') throw new TypeError('atomic JSON value must serialize to a document')
  return writeTextAtomic(path, `${serialized}\n`, options)
}
