/* Durable write-ahead receipts for derived native-session effects.
 *
 * A native append and sessions.json cannot be replaced by one rename. An
 * intent is durable before an effect starts; the receipt and complete post-
 * effect mapping snapshots are durable before memory advances. Receipts are
 * acknowledged only after the freshly saved map confirms them. An intent
 * without a receipt has an unknown outcome and fences all further effects.
 *
 * This is a single-writer, single-process protocol. It does not make an
 * external native writer transactional or provide a lock across processes.
 */

import { readFile } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { writeJsonAtomic } from '../util/atomic-json.js'
import { dataDir, normalizeMapping } from './session-map.js'

export const JOURNAL_VERSION = 1

export class MirrorJournalReadError extends Error {
  constructor(path, cause) {
    super(`mirror journal ${path} is unreadable; original bytes left untouched: ${cause instanceof Error ? cause.message : String(cause)}`, { cause })
    this.name = 'MirrorJournalReadError'
    this.code = 'ERR_OPENCODE_NATIVE_JOURNAL_READ'
    this.path = path
  }
}

export class MirrorJournalUnresolvedError extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = 'MirrorJournalUnresolvedError'
    this.code = 'ERR_OPENCODE_NATIVE_JOURNAL_UNRESOLVED'
    Object.assign(this, details)
  }
}

export class MirrorJournalBusyError extends Error {
  constructor() {
    super('another mirror side effect is in flight; retry after it is confirmed')
    this.name = 'MirrorJournalBusyError'
    this.code = 'ERR_OPENCODE_NATIVE_JOURNAL_BUSY'
  }
}

function plain(value) { return value !== null && typeof value === 'object' && !Array.isArray(value) }

function validSnapshot(snapshot, seq) {
  if (!plain(snapshot) || typeof snapshot.ocId !== 'string' || snapshot.ocId.length === 0 || !Object.hasOwn(snapshot, 'draft')) return false
  if (snapshot.draft === null) return true
  if (!plain(snapshot.draft)) return false
  const draft = normalizeMapping(snapshot.draft)
  return Boolean(draft && draft.mirrorRevision === seq && draft.openCodeSessionId === snapshot.ocId && isDeepStrictEqual(draft, snapshot.draft))
}

function validEntry(entry, key) {
  return plain(entry) && entry.id === key && Number.isInteger(entry.seq) && entry.seq > 0
    && typeof entry.type === 'string' && entry.type.length > 0 && typeof entry.ocId === 'string' && typeof entry.dshId === 'string'
}

export function validJournalState(value) {
  if (!plain(value) || value.version !== JOURNAL_VERSION || !Number.isInteger(value.nextSeq) || value.nextSeq < 1
      || !plain(value.intents) || !plain(value.receipts)) return false
  const sequences = new Set()
  let maxSeq = 0
  for (const [key, entry] of Object.entries(value.intents)) {
    if (!validEntry(entry, key) || sequences.has(entry.seq)) return false
    if (entry.detail !== null && !plain(entry.detail)) return false
    sequences.add(entry.seq)
    maxSeq = Math.max(maxSeq, entry.seq)
  }
  for (const [key, entry] of Object.entries(value.receipts)) {
    if (!validEntry(entry, key) || sequences.has(entry.seq) || !Array.isArray(entry.snapshots) || entry.snapshots.length === 0) return false
    sequences.add(entry.seq)
    maxSeq = Math.max(maxSeq, entry.seq)
    const ids = new Set()
    for (const snapshot of entry.snapshots) {
      if (!validSnapshot(snapshot, entry.seq) || ids.has(snapshot.ocId)) return false
      ids.add(snapshot.ocId)
    }
  }
  return value.nextSeq > maxSeq
}

function fresh() { return { version: JOURNAL_VERSION, nextSeq: 1, intents: {}, receipts: {} } }
function revisionOf(mapping) { return mapping && Number.isInteger(mapping.mirrorRevision) && mapping.mirrorRevision > 0 ? mapping.mirrorRevision : 0 }

function snapshotMatches(map, snapshot, seq) {
  const existing = map.get(snapshot.ocId)
  if (snapshot.draft === null) return !existing || revisionOf(existing) > seq
  return Boolean(existing) && existing.mirrorRevision === snapshot.draft.mirrorRevision ? isDeepStrictEqual(existing, snapshot.draft) : revisionOf(existing) > revisionOf(snapshot.draft)
}

/** Whether a freshly loaded map either includes this receipt or a newer one. */
export function receiptConfirmed(receipt, map) {
  return receipt.snapshots.every((snapshot) => snapshotMatches(map, snapshot, receipt.seq))
}

/**
 * Liveness probe for a PID recorded on a journal intent. `process.kill(pid, 0)`
 * sends no signal: it succeeds when the process exists and throws otherwise.
 * ESRCH means "no such process" (dead); EPERM means the process exists but
 * belongs to another user, which still counts as alive for fencing purposes.
 */
function defaultProcessAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return !(error && error.code === 'ESRCH')
  }
}

export class MirrorJournal {
  constructor({ env = process.env, file, fs, renameDelaysMs, sleep, pid, now, randomId, logger, epoch } = {}) {
    this.file = file ?? join(dataDir(env), 'mirror-journal.json')
    this.state = null
    this.activeTx = null
    this.queue = Promise.resolve()
    // One epoch per journal instance (i.e. per plugin load). Intents carry it
    // so a reloaded plugin sharing the host process can tell its own in-flight
    // intents apart from orphans left by the previous instance.
    this.epoch = epoch ?? randomUUID()
    // Preserve explicitly supplied falsy values (for example pid: 0 in tests).
    this.writeOptions = {}
    for (const key of ['fs', 'renameDelaysMs', 'sleep', 'pid', 'now', 'randomId', 'logger']) if (Object.hasOwn(arguments[0] ?? {}, key)) this.writeOptions[key] = arguments[0][key]
  }

  async load() {
    if (this.state) return this
    let raw
    try { raw = await readFile(this.file, 'utf8') } catch (error) {
      if (error && error.code === 'ENOENT') { this.state = fresh(); return this }
      throw new MirrorJournalReadError(this.file, error)
    }
    let parsed
    try { parsed = JSON.parse(raw) } catch (cause) { throw new MirrorJournalReadError(this.file, cause) }
    if (!validJournalState(parsed)) throw new MirrorJournalReadError(this.file, new TypeError('invalid mirror journal shape'))
    this.state = parsed
    return this
  }

  enqueue(run) {
    const result = this.queue.then(run, run)
    this.queue = result.then(() => undefined, () => undefined)
    return result
  }

  mutate(work) {
    return this.enqueue(async () => {
      await this.load()
      const next = structuredClone(this.state)
      const value = work(next)
      await writeJsonAtomic(this.file, next, this.writeOptions)
      this.state = next
      return value
    })
  }

  /** Persist an intent before invoking an effect. No other effect may start. */
  async begin({ type, ocId, dshId, detail = null } = {}) {
    if (typeof type !== 'string' || !type || typeof ocId !== 'string' || typeof dshId !== 'string') throw new TypeError('journal.begin requires type, ocId and dshId')
    if (detail !== null && (!plain(detail) || Object.values(detail).some((value) => value !== null && !['string', 'number', 'boolean'].includes(typeof value)))) throw new TypeError('journal detail must be a flat object')
    return this.enqueue(async () => {
      await this.load()
      if (this.activeTx) throw new MirrorJournalBusyError()
      const unknown = Object.values(this.state.intents)
      if (unknown.length > 0) throw new MirrorJournalUnresolvedError(`mirror journal has ${unknown.length} unrecognized intent(s); new effects are blocked`, { intent: unknown[0], intents: unknown })
      if (Object.keys(this.state.receipts).length > 0) throw new MirrorJournalUnresolvedError('mirror journal has completed receipts awaiting confirmation in the durable session map', { receiptIds: Object.keys(this.state.receipts) })
      const next = structuredClone(this.state)
      const seq = next.nextSeq
      next.nextSeq += 1
      const id = `${seq}-${randomUUID()}`
      // Record the writing process so a later recovery can tell whether the
      // intent's owner is still alive. Legacy intents (written before this
      // field existed) simply lack `pid`; recovery prunes those as replaced
      // loads instead of fencing forever (see pruneDeadIntents).
      // `epoch` additionally identifies the plugin instance: a reloaded plugin
      // reuses the host PID, so only the epoch can prove an intent is orphaned.
      const tx = { id, seq, type, ocId, dshId, pid: process.pid, epoch: this.epoch }
      next.intents[id] = { ...tx, detail: detail === null ? null : { ...detail } }
      await writeJsonAtomic(this.file, next, this.writeOptions)
      this.state = next
      this.activeTx = tx
      return tx
    })
  }

  /** Forget an in-flight intent after the effect implementation confirmed no write occurred. */
  async noop(tx) {
    if (!tx || typeof tx.id !== 'string') throw new TypeError('journal.noop requires a transaction')
    return this.enqueue(async () => {
      await this.load()
      if (!this.activeTx || this.activeTx.id !== tx.id) throw new MirrorJournalBusyError()
      const intent = this.state.intents[tx.id]
      if (!intent || intent.seq !== tx.seq || intent.type !== tx.type || intent.ocId !== tx.ocId || intent.dshId !== tx.dshId) throw new MirrorJournalUnresolvedError('journal intent does not match the no-effect confirmation', { id: tx.id })
      const next = structuredClone(this.state)
      delete next.intents[tx.id]
      await writeJsonAtomic(this.file, next, this.writeOptions)
      this.state = next
      this.activeTx = null
    })
  }

  /** Record completion before publishing the snapshots into memory. */
  applied(tx, snapshots) {
    if (!tx || typeof tx.id !== 'string' || !Array.isArray(snapshots) || snapshots.length === 0) return Promise.reject(new TypeError('journal.applied requires a transaction and non-empty snapshots'))
    return this.enqueue(async () => {
      await this.load()
      if (this.state.receipts[tx.id]) return this.state.receipts[tx.id]
      const intent = this.state.intents[tx.id]
      if (!intent) throw new MirrorJournalUnresolvedError(`mirror journal intent ${tx.id} is missing`, { id: tx.id })
      if (this.activeTx && this.activeTx.id !== tx.id) throw new MirrorJournalBusyError()
      if (intent.seq !== tx.seq || intent.type !== tx.type || intent.ocId !== tx.ocId || intent.dshId !== tx.dshId) throw new MirrorJournalUnresolvedError(`mirror journal intent ${tx.id} does not match its transaction`, { id: tx.id })
      const seen = new Set()
      const normalized = snapshots.map((snapshot) => {
        if (!plain(snapshot) || typeof snapshot.ocId !== 'string' || !snapshot.ocId || seen.has(snapshot.ocId) || !Object.hasOwn(snapshot, 'draft')) throw new TypeError('journal snapshots require distinct ocId values and a draft or null')
        seen.add(snapshot.ocId)
        if (snapshot.draft === null) return { ocId: snapshot.ocId, draft: null }
        if (!plain(snapshot.draft) || snapshot.draft.openCodeSessionId !== snapshot.ocId) throw new TypeError(`invalid journal snapshot for ${snapshot.ocId}`)
        const record = normalizeMapping({ ...snapshot.draft, mirrorRevision: tx.seq })
        if (!record) throw new TypeError(`invalid journal snapshot for ${snapshot.ocId}`)
        return { ocId: snapshot.ocId, draft: record }
      })
      if (!seen.has(tx.ocId)) throw new TypeError('journal snapshots must include the transaction target')
      if (normalized.length < 2 && normalized[0].ocId !== tx.ocId) throw new TypeError('primary snapshot must match the transaction target')
      if (normalized.some((snapshot) => snapshot.draft !== null && snapshot.draft.dshSessionId !== (snapshot.ocId === tx.ocId ? tx.dshId : snapshot.draft.dshSessionId))) throw new TypeError('target snapshot does not match its transaction identity')
      const next = structuredClone(this.state)
      delete next.intents[tx.id]
      const receipt = { id: tx.id, seq: tx.seq, type: tx.type, ocId: tx.ocId, dshId: tx.dshId, snapshots: normalized }
      if (!validJournalState({ ...next, receipts: { ...next.receipts, [tx.id]: receipt } })) throw new TypeError('journal receipt is not valid')
      next.receipts[tx.id] = receipt
      await writeJsonAtomic(this.file, next, this.writeOptions)
      this.state = next
      if (this.activeTx?.id === tx.id) this.activeTx = null
      return receipt
    })
  }

  /** Remove receipts only after the freshly loaded durable map confirms them. */
  async ack(ids, confirmedMap) {
    if (!Array.isArray(ids) || ids.length === 0) return
    if (!(confirmedMap instanceof Map)) throw new TypeError('journal.ack requires the map freshly loaded from disk')
    await this.load()
    if (this.activeTx && ids.includes(this.activeTx.id)) throw new MirrorJournalBusyError()
    await this.mutate((state) => {
      for (const id of ids) {
        const receipt = state.receipts[id]
        if (!receipt) continue
        if (!receiptConfirmed(receipt, confirmedMap)) throw new MirrorJournalUnresolvedError(`refusing to acknowledge receipt ${id}: durable map does not confirm its snapshots`, { id })
        delete state.receipts[id]
      }
    })
  }

  busy() { return this.activeTx !== null }
  unresolved() { return Object.values(this.state?.intents ?? {}) }
  pendingReceiptIds() { return Object.keys(this.state?.receipts ?? {}) }

  /**
   * Abandon intents whose owning writer is gone. An intent without a receipt
   * fences every later effect, but the effect can never complete or be
   * confirmed once its writer has died. Three shapes of dead writer are pruned:
   * - the recorded PID is no longer alive (and is not this process);
   * - the recorded PID is this process but the intent carries a different (or
   *   missing) epoch: a plugin reload reuses the host PID, so a same-PID intent
   *   that this instance did not write belongs to a previous plugin load whose
   *   import was cancelled mid-flight at dispose. The current instance stamps
   *   every intent with its own epoch, so its live transactions never match.
   * - the intent records no PID at all: a legacy intent written before the
   *   pid/epoch stamps existed. Every current build stamps both, and the
   *   journal is a single-writer protocol per data directory, so an unstamped
   *   intent can only belong to a replaced load. Keeping it would fence every
   *   later effect forever with no self-healing path.
   * The return value lets the caller clean up type-specific residue (an
   * import-root intent leaves a partial native session behind). Intents that
   * carry this instance's epoch are live transactions and are never pruned.
   * @returns {Promise<Array>} the removed intents, in journal order
   */
  async pruneDeadIntents({ isAlive = defaultProcessAlive, currentPid = process.pid, currentEpoch = this.epoch } = {}) {
    return this.enqueue(async () => {
      await this.load()
      const stale = Object.values(this.state.intents).filter((intent) => {
        if (Number.isInteger(intent.pid) && intent.pid === currentPid) {
          // Same process: only a previous plugin load (foreign or missing
          // epoch) is an orphan; this instance's own epoch survives.
          return intent.epoch !== currentEpoch
        }
        if (Number.isInteger(intent.pid) && intent.pid > 0) {
          // Another process: orphan only when its writer is gone.
          return !isAlive(intent.pid)
        }
        // No recorded writer: an unstamped legacy intent from a replaced
        // load. An intent that does carry an epoch never reaches this
        // branch's prune (epoch !== undefined keeps it fenced).
        return intent.epoch === undefined
      })
      if (stale.length === 0) return []
      const next = structuredClone(this.state)
      for (const intent of stale) delete next.intents[intent.id]
      await writeJsonAtomic(this.file, next, this.writeOptions)
      this.state = next
      return stale
    })
  }

  /**
   * Apply every completed receipt, including every snapshot in a receipt.
   * Any unknown intent fences recovery. A mapping newer than a receipt wins.
   */
  recover(map) {
    const state = this.state
    if (!state) throw new Error('mirror journal must be loaded before recovery')
    const intents = Object.values(state.intents)
    if (intents.length > 0) {
      const first = intents[0]
      throw new MirrorJournalUnresolvedError(`mirror journal has ${intents.length} side effect(s) with unknown outcome; automatic writes are suspended (first: ${first.type} ${first.ocId})`, { intent: first, intents })
    }
    let changed = false
    const receipts = Object.values(state.receipts).sort((a, b) => a.seq - b.seq)
    for (const receipt of receipts) {
      for (const snapshot of receipt.snapshots) {
        const existing = map.get(snapshot.ocId)
        if (revisionOf(existing) > receipt.seq) continue
        if (snapshot.draft === null) {
          if (existing) { map.delete(snapshot.ocId); changed = true }
        } else if (!isDeepStrictEqual(existing, snapshot.draft)) {
          map.set(snapshot.ocId, structuredClone(snapshot.draft))
          changed = true
        }
      }
    }
    return { changed, receiptIds: receipts.map((receipt) => receipt.id) }
  }
}

export async function openMirrorJournal(options = {}) {
  return new MirrorJournal(options).load()
}
