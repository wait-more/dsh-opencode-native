/* Catalog tombstone cleanup for deleted OpenCode subagents.
 *
 * DSH's subagent catalog is append-only: `subagent/catalog` is the only
 * catalog event type, its projection fold never removes an entry, and the
 * GUI renders every entry unconditionally. Deleting an OpenCode subagent
 * therefore leaves a dead row in every parent that catalogued it. The core
 * offers no removal mechanism (no withdraw event, no state setter, no
 * session-delete API), so the plugin rewrites the parent log itself:
 * each stale catalog event is replaced IN PLACE by an `ignorable` plugin
 * record at the same seq. Unknown ignorable records are retained-and-skipped
 * by the persistence read path, ignored by the surface fold and by every
 * projection unit, and seq contiguity is preserved (no renumbering). The
 * parent's projection-cache checkpoint record is dropped afterwards so the
 * next open refolds the clean log instead of seeding the stale entry.
 *
 * A live parent Session must be detached before its log file is rewritten
 * (a live write handle would keep appending to the replaced inode); the
 * detach cycle evicts the idle Agent, detaches, rewrites, drops the
 * checkpoint and republishes the sidebar row. A running Agent defers the
 * cycle to a later tick.
 */

import { randomUUID } from 'node:crypto'
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { existsSync, readdirSync } from 'node:fs'
import { mkdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { loadSessionMap } from './session-map.js'
import { traceImport } from './trace.js'

/** Event type of the tombstone record replacing a stale catalog entry. */
export const CATALOG_TOMBSTONE_TYPE = 'plugin:opencode-native/catalog-tombstone'
/** The core event type this cleanup retires. */
export const CATALOG_EVENT_TYPE = 'subagent/catalog'

const ZSTD_MAGIC = 0xfd2fb528
const ZSTD_CHECKSUM_OPTIONS = { params: { [constants.ZSTD_c_checksumFlag]: 1 } }
const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
const RENAME_DELAYS_MS = [0, 15, 30, 75, 150, 250]
const SESSION_DIR_RE = /^session\.v(\d+)\.jsonl(\.zstd)?$/

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function dshHome(env) {
  return (env && env.DSH_HOME) || join((env && env.USERPROFILE) || homedir(), '.dsh')
}

export function sessionsRoot(env = process.env) {
  return join(dshHome(env), 'sessions')
}

/**
 * Locate every session directory under the sessions root in one walk.
 * Project directories nest at most three levels; uuid-named directories are
 * session leaves, never walked into.
 * @param root - sessions root directory.
 * @returns map of session id to its directory path.
 */
export function indexSessionDirectories(root) {
  const found = new Map()
  if (!existsSync(root)) return found
  const stack = [[root, 0]]
  while (stack.length > 0) {
    const [dir, depth] = stack.pop()
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const full = join(dir, entry.name)
      if (/^[0-9a-f]{8}-/i.test(entry.name)) {
        found.set(entry.name, full)
        continue
      }
      if (depth < 3) stack.push([full, depth + 1])
    }
  }
  return found
}

/**
 * Find one session's directory by exact id.
 * @param root - sessions root directory.
 * @param dshSessionId - session id naming the directory.
 * @returns the directory path, or null when absent.
 */
export function findSessionDirectory(root, dshSessionId) {
  if (!existsSync(root)) return null
  const stack = [root]
  while (stack.length > 0) {
    const dir = stack.pop()
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (entry.name === dshSessionId) return join(dir, entry.name)
      if (!/^[0-9a-f]{8}-/i.test(entry.name)) stack.push(join(dir, entry.name))
    }
  }
  return null
}

/**
 * Select the current-generation log file of one session directory: the
 * highest format version wins; a compression tie prefers the zstd default.
 * @param sessionDir - the session's directory.
 * @returns {{file: string, compression: 'zstd'|'none', version: number}|null}.
 */
export function selectGenerationLog(sessionDir) {
  let entries
  try { entries = readdirSync(sessionDir, { withFileTypes: true }) } catch { return null }
  let best = null
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const match = SESSION_DIR_RE.exec(entry.name)
    if (!match) continue
    const version = Number(match[1])
    const compression = match[2] ? 'zstd' : 'none'
    const rank = (version << 1) | (compression === 'zstd' ? 1 : 0)
    if (!best || rank > best.rank) best = { rank, file: join(sessionDir, entry.name), compression, version }
  }
  return best === null ? null : { file: best.file, compression: best.compression, version: best.version }
}

/**
 * Locate a session's current-generation log file.
 * @param env - environment carrying DSH_HOME/USERPROFILE.
 * @param dshSessionId - session id.
 * @returns {{file: string, compression: 'zstd'|'none', version: number}|null}.
 */
export function findSessionLog(env, dshSessionId) {
  const dir = findSessionDirectory(sessionsRoot(env), dshSessionId)
  if (!dir) return null
  return selectGenerationLog(dir)
}

/**
 * Scan a concatenated zstd buffer into structurally complete frame ranges,
 * mirroring the persistence backend's frame container. An EOF-interrupted
 * final frame is reported as `tornStart` instead of being rejected.
 * @param buffer - raw log bytes.
 * @returns {{frames: Array<{start: number, end: number}>, tornStart?: number}}.
 */
export function scanZstdFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) return { frames, tornStart: start }
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) throw new Error(`corrupt session log: invalid frame magic at byte ${offset}`)
    offset += 4
    if (offset === buffer.length) return { frames, tornStart: start }
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 0x18) !== 0) throw new Error(`corrupt session log: reserved frame-header bit at byte ${offset - 1}`)
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const dictionaryFlag = descriptor & 0x03
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start }
    offset += remainingHeaderBytes
    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 0x03
      const blockSize = blockHeader >>> 3
      if (blockType === 0x03) throw new Error(`corrupt session log: reserved block type at byte ${offset - 3}`)
      const payloadBytes = blockType === 0x01 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start }
      offset += payloadBytes
      if (lastBlock) break
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start }
      offset += 4
    }
    frames.push({ start, end: offset })
  }
  return { frames }
}

/**
 * Split raw log plaintext into lines, dropping the final empty segment a
 * trailing newline produces.
 * @param plaintext - decompressed frame bytes or uncompressed file bytes.
 * @returns array of raw line strings (without newline terminators).
 */
export function splitLines(plaintext) {
  const text = plaintext.toString('utf8')
  const lines = text.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

/**
 * Decode one session log into its header line and event lines. The first
 * zstd frame carries the header; every later frame carries event batches.
 * @param buffer - raw log bytes.
 * @param compression - 'zstd' or 'none'.
 * @returns {{headerLine: string, eventLines: string[], torn: boolean}}.
 */
export function decodeSessionLog(buffer, compression) {
  if (compression === 'none') {
    const lines = splitLines(buffer)
    return { headerLine: lines[0] ?? '', eventLines: lines.slice(1), torn: false }
  }
  const scan = scanZstdFrames(buffer)
  if (scan.frames.length === 0) return { headerLine: '', eventLines: [], torn: scan.tornStart !== undefined }
  const headerPlaintext = zstdDecompressSync(buffer.subarray(scan.frames[0].start, scan.frames[0].end))
  const eventLines = []
  for (let i = 1; i < scan.frames.length; i += 1) {
    const plaintext = zstdDecompressSync(buffer.subarray(scan.frames[i].start, scan.frames[i].end))
    eventLines.push(...splitLines(plaintext))
  }
  return { headerLine: splitLines(headerPlaintext)[0] ?? '', eventLines, torn: scan.tornStart !== undefined }
}

/** Whether one decoded line is a catalog event naming one of the targets. */
function isStaleCatalogLine(parsed, targetIds) {
  if (!parsed || parsed.type !== CATALOG_EVENT_TYPE) return false
  const data = parsed.data
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false
  return typeof data.childId === 'string' && targetIds.has(data.childId)
}

/**
 * Replace every stale catalog line with an ignorable tombstone record at the
 * same seq and time. Untouched lines are preserved byte-for-byte.
 * @param eventLines - raw event line strings.
 * @param targetIds - set of child session ids to retire.
 * @param now - timestamp for the tombstone payload.
 * @returns {{lines: string[], replaced: number}}.
 */
export function tombstoneCatalogLines(eventLines, targetIds, now = Date.now()) {
  const lines = []
  let replaced = 0
  for (const line of eventLines) {
    let parsed = null
    try { parsed = JSON.parse(line) } catch { parsed = null }
    if (!isStaleCatalogLine(parsed, targetIds)) {
      lines.push(line)
      continue
    }
    replaced += 1
    lines.push(JSON.stringify({
      type: CATALOG_TOMBSTONE_TYPE,
      seq: parsed.seq,
      time: parsed.time,
      data: { childId: parsed.data.childId, reason: 'opencode-session-deleted', tombstonedAt: now },
      ignorable: true,
    }))
  }
  return { lines, replaced }
}

/**
 * Atomically replace a file with complete buffer bytes, retrying only
 * transient Windows rename refusals. The failed write never replaces the
 * previous file and the temporary is removed on every failure path.
 * @param path - destination file.
 * @param buffer - complete replacement bytes.
 * @returns {{path: string, attempts: number}}.
 */
export async function writeBufferAtomic(path, buffer) {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`
  let written = false
  try {
    for (let attempt = 0; attempt < RENAME_DELAYS_MS.length; attempt += 1) {
      if (RENAME_DELAYS_MS[attempt] > 0) await sleep(RENAME_DELAYS_MS[attempt])
      try {
        if (!written) {
          await writeFile(temporary, buffer)
          written = true
        }
        await rename(temporary, path)
        return { path, attempts: attempt + 1 }
      } catch (error) {
        const transient = written && TRANSIENT_RENAME_CODES.has(error && error.code) && attempt + 1 < RENAME_DELAYS_MS.length
        if (!transient) throw error
      }
    }
    throw new Error('atomic write retry budget exhausted')
  } finally {
    if (written) {
      try { await unlink(temporary) } catch { /* renamed or already gone */ }
    }
  }
}

/**
 * Rewrite one session log, retiring the catalog events of the given children.
 * A log without matching events is never touched; a torn final frame defers
 * the rewrite (the persistence write path repairs it on the next append).
 * @param file - log file path.
 * @param targetIds - set of child session ids to retire.
 * @param compression - 'zstd' or 'none'.
 * @param options - optional now/logger.
 * @returns {{replaced: number, deferred?: string}}.
 */
export async function rewriteSessionLog(file, targetIds, compression, { now = Date.now() } = {}) {
  const buffer = await readFile(file)
  const decoded = decodeSessionLog(buffer, compression)
  if (decoded.torn) return { replaced: 0, deferred: 'torn-tail' }
  if (decoded.headerLine === '') return { replaced: 0, deferred: 'no-header' }
  const transformed = tombstoneCatalogLines(decoded.eventLines, targetIds, now)
  if (transformed.replaced === 0) return { replaced: 0 }
  const body = transformed.lines.length > 0 ? `${transformed.lines.join('\n')}\n` : ''
  let output
  if (compression === 'none') {
    output = Buffer.from(`${decoded.headerLine}\n${body}`, 'utf8')
  } else {
    // Keep the original header frame bytes untouched; the event batches
    // collapse into one independently decodable checksummed frame.
    const scan = scanZstdFrames(buffer)
    const headerFrame = buffer.subarray(scan.frames[0].start, scan.frames[0].end)
    const bodyFrame = body.length > 0 ? zstdCompressSync(Buffer.from(body, 'utf8'), ZSTD_CHECKSUM_OPTIONS) : Buffer.alloc(0)
    output = Buffer.concat(bodyFrame.length > 0 ? [headerFrame, bodyFrame] : [headerFrame])
  }
  await writeBufferAtomic(file, output)
  return { replaced: transformed.replaced }
}

/** Resolve the projection-cache KvTable through the storage domain facility. */
function projectionCacheTable(ctx) {
  try {
    const facility = typeof ctx?.get === 'function' ? ctx.get('storageDomain') : null
    const domain = facility?.domains?.get?.('session_projcache')
    const table = domain?.table?.('sessions')
    if (table && typeof table.delete === 'function') return table
  } catch { /* structure changed; the file fallback still covers restarts */ }
  return null
}

/**
 * Drop one session's projection-cache checkpoint: the live domain record (so
 * the next open refolds instead of seeding) and its on-disk document.
 * @param ctx - host context.
 * @param dshSessionId - session whose checkpoint is dropped.
 * @param env - environment carrying DSH_HOME/USERPROFILE.
 * @returns {{record: boolean, file: boolean}}.
 */
export async function dropProjectionCacheRecord(ctx, dshSessionId, env = process.env) {
  let record = false
  const table = projectionCacheTable(ctx)
  if (table) {
    try { record = (await table.delete(dshSessionId)) === true } catch { record = false }
  }
  let file = false
  try {
    const path = join(dshHome(env), 'storages', 'session_projcache', 'sessions', `${dshSessionId}.json`)
    if (existsSync(path)) { await rm(path, { force: true }); file = true }
  } catch { /* derived cache loss is never fatal */ }
  return { record, file }
}

/**
 * Scan mapped sessions for catalog entries whose child no longer exists: no
 * mapping names it, no session directory holds it, and no live session is it.
 * @param options - ctx, map, env, logger, sessionDirs (optional prebuilt index).
 * @returns {Array<{parentDshSessionId: string, childIds: string[]}>}.
 */
export async function scanStaleCatalogEntries({ ctx, map, env = process.env, logger = console, sessionDirs = null }) {
  const dirs = sessionDirs ?? indexSessionDirectories(sessionsRoot(env))
  const mappedIds = new Set()
  for (const mapping of map.values()) {
    if (mapping && typeof mapping.dshSessionId === 'string') mappedIds.add(mapping.dshSessionId)
  }
  const results = []
  for (const mapping of map.values()) {
    if (!mapping || typeof mapping.dshSessionId !== 'string') continue
    const log = selectGenerationLog(dirs.get(mapping.dshSessionId) ?? '')
    if (!log) continue
    let buffer
    try {
      buffer = await readFile(log.file)
    } catch { continue }
    let decoded
    try { decoded = decodeSessionLog(buffer, log.compression) } catch { continue }
    const stale = new Set()
    for (const line of decoded.eventLines) {
      let parsed = null
      try { parsed = JSON.parse(line) } catch { continue }
      if (!parsed || parsed.type !== CATALOG_EVENT_TYPE) continue
      const childId = parsed.data && typeof parsed.data === 'object' ? parsed.data.childId : undefined
      if (typeof childId !== 'string' || childId.length === 0) continue
      if (mappedIds.has(childId)) continue
      if (dirs.has(childId)) continue
      try { if (ctx?.sessions?.get?.(childId)) continue } catch { /* treat as absent */ }
      stale.add(childId)
    }
    if (stale.size > 0) results.push({ parentDshSessionId: mapping.dshSessionId, childIds: [...stale] })
  }
  return results
}

function agentOf(ctx, dshSessionId) {
  try {
    const agents = typeof ctx?.get === 'function' ? ctx.get('agents') : ctx?.agents
    return agents?.get?.(dshSessionId) ?? null
  } catch { return null }
}

async function settle(promise, ms, label) {
  let timer
  try {
    return await Promise.race([
      Promise.resolve(promise),
      new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms) }),
    ])
  } finally { clearTimeout(timer) }
}

/**
 * Evict one idle Agent exactly like the deletion flow does, so a re-entrant
 * DSH controller can recreate it on the next open.
 * @returns true when the Agent is gone or was never running.
 */
async function evictAgent(ctx, dshSessionId, logger) {
  const agents = (() => {
    try { return typeof ctx?.get === 'function' ? ctx.get('agents') : ctx?.agents } catch { return null }
  })()
  const agent = agentOf(ctx, dshSessionId)
  if (!agent) return true
  if (agent.status === 'running') return false
  const note = (message) => logger?.warn?.(`[opencode-native] catalog cleanup ${dshSessionId}: ${message}`)
  try { if (typeof agent.cancel === 'function') await settle(agent.cancel({ kind: 'disposed' }), 8000, 'cancel agent') } catch (error) { note(`cancel agent: ${error.message}`) }
  try { if (typeof agent.whenIdle === 'function') await settle(agent.whenIdle(), 8000, 'agent idle') } catch (error) { note(`wait agent: ${error.message}`) }
  try {
    const entry = agents?.store?.get?.(dshSessionId)
    if (entry?.agent === agent && typeof agents.detachEntered === 'function') agents.detachEntered(entry)
    else if (!entry || entry === agent || entry.agent === agent) agents?.store?.delete?.(dshSessionId)
  } catch (error) { note(`evict agent: ${error.message}`) }
  return true
}

/**
 * Create the catalog cleanup service: a durable-free in-memory queue of
 * (parent, child) retirement intents, a startup/orphan sweep, and the live
 * detach cycle for parents still open in DSH.
 *
 * @param options - ctx, env, logger, republish (sidebar-row restoration),
 *   intervalMs (queue processing), sweepIntervalMs (orphan sweep), and
 *   injectable fs seams for tests.
 */
export function createCatalogCleanup({
  ctx,
  env = process.env,
  logger = console,
  republish = null,
  intervalMs = 30_000,
  sweepIntervalMs = 600_000,
  rewrite = rewriteSessionLog,
  dropRecord = dropProjectionCacheRecord,
  findLog = findSessionLog,
  indexDirs = indexSessionDirectories,
} = {}) {
  const queue = new Map()
  let processing = null
  let workerBusy = null
  let workerActive = false
  let disposed = false
  let timer = null
  let ticks = 0

  const trace = (event, fields) => {
    try { traceImport(env, event, fields) } catch { /* diagnostics never break cleanup */ }
  }

  function schedule(parentDshSessionId, childDshSessionId) {
    if (disposed) return false
    if (typeof parentDshSessionId !== 'string' || parentDshSessionId.length === 0) return false
    if (typeof childDshSessionId !== 'string' || childDshSessionId.length === 0) return false
    let set = queue.get(parentDshSessionId)
    if (!set) { set = new Set(); queue.set(parentDshSessionId, set) }
    set.add(childDshSessionId)
    kick()
    return true
  }

  function isLive(dshSessionId) {
    try { return Boolean(ctx?.sessions?.get?.(dshSessionId)) } catch { return false }
  }

  /**
   * Retire one parent's stale entries. Cold parents rewrite directly; live
   * parents run the detach cycle when idle and not worker-busy, and stay
   * queued otherwise.
   * @returns a status string: 'cleaned' | 'queued' | 'skipped' | 'error'.
   */
  async function processOne(parentDshSessionId, childIds) {
    const targetIds = new Set(childIds)
    const log = findLog(env, parentDshSessionId)
    if (!log) {
      trace('catalog.cleanup.no-log', { parentDshSessionId, childIds: [...targetIds] })
      return 'skipped'
    }
    const live = isLive(parentDshSessionId)
    const agent = agentOf(ctx, parentDshSessionId)
    if (live || (agent && agent.status === 'running')) {
      if (workerActive && typeof workerBusy === 'function' && workerBusy(parentDshSessionId)) return 'queued'
      if (agent && agent.status === 'running') return 'queued'
      if (!(await evictAgent(ctx, parentDshSessionId, logger))) return 'queued'
      const session = (() => { try { return ctx?.sessions?.get?.(parentDshSessionId) ?? null } catch { return null } })()
      if (session) {
        try { await settle(ctx.sessions.flush(session), 8000, 'flush session') } catch (error) { logger.warn?.(`[opencode-native] catalog cleanup ${parentDshSessionId}: flush: ${error.message}`) }
        try {
          const entry = ctx.sessions?.store?.get?.(parentDshSessionId)
          if (entry && typeof entry.detach === 'function') await settle(entry.detach(), 8000, 'detach session')
          else if (typeof entry === 'function') await settle(entry(), 8000, 'detach session')
        } catch (error) { logger.warn?.(`[opencode-native] catalog cleanup ${parentDshSessionId}: detach: ${error.message}`) }
      }
    }
    if (isLive(parentDshSessionId)) {
      // The detach did not release the Session (foreign owner); never rewrite
      // a log under a live handle.
      return 'queued'
    }
    const outcome = await rewrite(log.file, targetIds, log.compression, { now: Date.now() })
    if (outcome.deferred) {
      trace('catalog.cleanup.deferred', { parentDshSessionId, childIds: [...targetIds], reason: outcome.deferred })
      return 'queued'
    }
    const dropped = await dropRecord(ctx, parentDshSessionId, env)
    trace('catalog.cleanup.cleaned', {
      parentDshSessionId,
      childIds: [...targetIds],
      replaced: outcome.replaced,
      record: dropped.record,
      file: dropped.file,
      liveCycle: live,
    })
    if (live && typeof republish === 'function') {
      try { await republish(parentDshSessionId) } catch { /* the periodic republisher self-heals the row */ }
    }
    return 'cleaned'
  }

  /**
   * Process the queue, one parent at a time. Live parents are only processed
   * when `allowLive` is set and no worker mirror owns the Session.
   * @param options - allowLive gate.
   * @returns a promise settling when this pass finishes.
   */
  function requeue(parentDshSessionId, childIds) {
    if (disposed) return
    // Merge instead of replace: a schedule() that landed while this parent was
    // being processed created a fresh set that a blind set() would drop.
    const merged = queue.get(parentDshSessionId) ?? new Set()
    for (const childId of childIds) merged.add(childId)
    queue.set(parentDshSessionId, merged)
  }

  function processDeferred({ allowLive = false } = {}) {
    if (disposed || processing !== null) return processing ?? Promise.resolve()
    processing = (async () => {
      for (const [parentDshSessionId, childIds] of [...queue]) {
        if (disposed) break
        queue.delete(parentDshSessionId)
        const live = isLive(parentDshSessionId)
        if (live && !allowLive) { requeue(parentDshSessionId, childIds); continue }
        try {
          const status = await processOne(parentDshSessionId, [...childIds])
          if (status === 'queued') requeue(parentDshSessionId, childIds)
        } catch (error) {
          requeue(parentDshSessionId, childIds)
          logger.warn?.(`[opencode-native] catalog cleanup ${parentDshSessionId} failed: ${error instanceof Error ? error.message : String(error)}`)
          trace('catalog.cleanup.error', { parentDshSessionId, error: error instanceof Error ? error.message : String(error) })
        }
      }
    })().finally(() => { processing = null })
    return processing
  }

  function kick() {
    // Live parents are allowed through: per-session safety comes from the
    // worker busy predicate and the agent-status checks inside processOne,
    // not from a blanket gate. A blanket allowLive=false would never clean a
    // live parent while the (always-running) mirror worker is up.
    void processDeferred({ allowLive: true }).catch(() => { /* contained per item */ })
  }

  /**
   * Sweep every mapped session log for orphaned catalog entries and queue
   * them. Runs at startup and periodically to heal residue from deletions
   * that happened while the plugin was down.
   * @returns the number of parents queued.
   */
  async function sweep() {
    if (disposed) return 0
    let map
    try { map = await loadSessionMap(undefined, env) } catch { return 0 }
    let stale
    try {
      stale = await scanStaleCatalogEntries({ ctx, map, env, logger, sessionDirs: indexDirs(sessionsRoot(env)) })
    } catch (error) {
      logger.warn?.(`[opencode-native] catalog sweep failed: ${error instanceof Error ? error.message : String(error)}`)
      return 0
    }
    let queued = 0
    for (const item of stale) {
      for (const childId of item.childIds) if (schedule(item.parentDshSessionId, childId)) queued += 1
    }
    if (queued > 0) trace('catalog.cleanup.sweep', { queued, parents: stale.length })
    return queued
  }

  if (intervalMs > 0) {
    timer = setInterval(() => {
      if (disposed) return
      ticks += 1
      void processDeferred({ allowLive: true }).catch(() => { /* contained per item */ })
      if (sweepIntervalMs > 0 && ticks * intervalMs >= sweepIntervalMs) {
        ticks = 0
        void sweep().catch(() => { /* best effort */ })
      }
    }, intervalMs)
    if (typeof timer.unref === 'function') timer.unref()
  }

  return {
    schedule,
    sweep,
    processDeferred,
    /** Drop one session's projection-cache record (child mirrors after deletion). */
    async dropRecord(dshSessionId) {
      try { return await dropRecord(ctx, dshSessionId, env) } catch { return { record: false, file: false } }
    },
    /** The mirror worker registers its busy predicate while it runs. */
    setWorker(active, busyPredicate = null) {
      workerActive = Boolean(active)
      workerBusy = typeof busyPredicate === 'function' ? busyPredicate : null
    },
    pending() { return [...queue.entries()].map(([parent, children]) => ({ parentDshSessionId: parent, childIds: [...children] })) },
    dispose() {
      disposed = true
      if (timer !== null) { clearInterval(timer); timer = null }
      queue.clear()
    },
  }
}