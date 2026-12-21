/* Durable OpenCode <-> DSH <-> ACP identity map.
 *
 * One record is created per discovered OpenCode root session. The DSH id is
 * deterministic so a failed materialization can be retried idempotently.
 * Stored under $DSH_HOME/opencode-native/sessions.json; no credentials.
 */

import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const SESSION_MAP_VERSION = 1

export function dataDir(env = process.env) {
  const home = env.DSH_HOME && env.DSH_HOME.length > 0 ? env.DSH_HOME : join(homedir(), '.dsh')
  return join(home, 'opencode-native')
}

export function mapPath(env = process.env) {
  return join(dataDir(env), 'sessions.json')
}

export function dshSessionIdFor(openCodeSessionId) {
  const hex = createHash('sha256').update('dsh-opencode-native:v2:' + openCodeSessionId).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(12, 15)}-a${hex.slice(15, 18)}-${hex.slice(18, 30)}`
}

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

export function normalizeMapping(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const openCodeSessionId = text(value.openCodeSessionId)
  if (!openCodeSessionId) return null
  const dshSessionId = text(value.dshSessionId) || dshSessionIdFor(openCodeSessionId)
  const acpSessionId = text(value.acpSessionId) || openCodeSessionId
  const agentId = text(value.agentId)
  const kind = value.kind === 'subagent' ? 'subagent' : ''
  const parentOpenCodeSessionId = text(value.parentOpenCodeSessionId)
  const parentDshSessionId = text(value.parentDshSessionId)
  const agentName = text(value.agent)
  const catalogPending = value.catalogPending === true
  const cwd = text(value.cwd)
  const title = typeof value.title === 'string' ? value.title : ''
  const updatedAt = Number.isFinite(Number(value.updatedAt)) ? Number(value.updatedAt) : 0
  const createdAt = Number.isFinite(Number(value.createdAt)) ? Number(value.createdAt) : null
  const status = ['pending', 'hydrating', 'active', 'error'].includes(value.status) ? value.status : 'pending'
  const error = typeof value.error === 'string' ? value.error.slice(0, 1000) : undefined
  const lastMirroredMessageId = text(value.lastMirroredMessageId)
  const lastMirroredAt = Number.isFinite(Number(value.lastMirroredAt)) ? Number(value.lastMirroredAt) : 0
  const mirrorOpenTurn = Number.isInteger(Number(value.mirrorOpenTurn)) && Number(value.mirrorOpenTurn) > 0 ? Number(value.mirrorOpenTurn) : 0
  const mirrorOpenStep = Number.isInteger(Number(value.mirrorOpenStep)) && Number(value.mirrorOpenStep) > 0 ? Number(value.mirrorOpenStep) : 0
  const mirrorStepOpen = value.mirrorStepOpen === true
  const mirrorOpenSeen = Array.isArray(value.mirrorOpenSeen) ? value.mirrorOpenSeen.filter((id) => typeof id === 'string').slice(-500) : []
  const mirrorBackgroundJobs = Array.isArray(value.mirrorBackgroundJobs) ? value.mirrorBackgroundJobs.filter((id) => typeof id === 'string' && id.length > 0).slice(-50) : []
  const mirrorHidden = value.mirrorHidden === true
  return {
    openCodeSessionId,
    acpSessionId,
    dshSessionId,
    title,
    ...(agentId ? { agentId } : {}),
    ...(kind ? { kind } : {}),
    ...(parentOpenCodeSessionId ? { parentOpenCodeSessionId } : {}),
    ...(parentDshSessionId ? { parentDshSessionId } : {}),
    ...(agentName ? { agent: agentName } : {}),
    ...(catalogPending ? { catalogPending: true } : {}),
    cwd,
    ...(createdAt === null ? {} : { createdAt }),
    updatedAt,
    status,
    ...(error ? { error } : {}),
    ...(lastMirroredMessageId ? { lastMirroredMessageId } : {}),
    ...(lastMirroredAt > 0 ? { lastMirroredAt } : {}),
    ...(mirrorOpenTurn > 0 ? { mirrorOpenTurn } : {}),
    ...(mirrorOpenStep > 0 ? { mirrorOpenStep } : {}),
    ...(mirrorStepOpen ? { mirrorStepOpen } : {}),
    ...(mirrorOpenSeen.length > 0 ? { mirrorOpenSeen } : {}),
    ...(mirrorBackgroundJobs.length > 0 ? { mirrorBackgroundJobs } : {}),
    ...(mirrorHidden ? { mirrorHidden: true } : {}),
  }
}

export async function loadSessionMap(path, env = process.env) {
  const file = path ?? mapPath(env)
  let raw
  try { raw = await readFile(file, 'utf8') } catch (error) {
    if (error && error.code === 'ENOENT') return new Map()
    throw error
  }
  let parsed
  try { parsed = JSON.parse(raw) } catch { return new Map() }
  const result = new Map()
  const sessions = parsed && typeof parsed === 'object' && parsed.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {}
  for (const value of Object.values(sessions)) {
    const record = normalizeMapping(value)
    if (record) result.set(record.openCodeSessionId, record)
  }
  return result
}

export async function saveSessionMap(records, path, env = process.env) {
  const file = path ?? mapPath(env)
  await mkdir(dirname(file), { recursive: true })
  const sessions = {}
  for (const record of [...records.values()].map(normalizeMapping).filter(Boolean).sort((a, b) => String(a.openCodeSessionId).localeCompare(String(b.openCodeSessionId)))) {
    sessions[record.openCodeSessionId] = record
  }
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
  await writeFile(temporary, JSON.stringify({ version: SESSION_MAP_VERSION, sessions }, null, 2) + '\n', 'utf8')
  await rename(temporary, file)
}

export function mergeDiscovered(previous, summaries, { updatedAt = Date.now() } = {}) {
  const next = new Map(previous)
  for (const summary of summaries) {
    if (!summary || !text(summary.openCodeSessionId)) continue
    const old = next.get(summary.openCodeSessionId)
    const record = normalizeMapping({
      ...(old ?? {}),
      openCodeSessionId: summary.openCodeSessionId,
      dshSessionId: old?.dshSessionId ?? dshSessionIdFor(summary.openCodeSessionId),
      acpSessionId: old?.acpSessionId ?? summary.openCodeSessionId,
      title: summary.title ?? old?.title ?? '',
      cwd: summary.cwd ?? old?.cwd ?? '',
      createdAt: summary.createdAt ?? old?.createdAt ?? null,
      updatedAt: summary.updatedAt ?? updatedAt,
      status: old?.status ?? 'pending',
      ...(old?.agentId ? { agentId: old.agentId } : {}),
      ...(old?.error ? { error: old.error } : {}),
      ...(old?.lastMirroredMessageId ? { lastMirroredMessageId: old.lastMirroredMessageId } : {}),
      ...(old?.lastMirroredAt ? { lastMirroredAt: old.lastMirroredAt } : {}),
      ...(old?.mirrorOpenTurn ? { mirrorOpenTurn: old.mirrorOpenTurn } : {}),
      ...(old?.mirrorOpenStep ? { mirrorOpenStep: old.mirrorOpenStep } : {}),
      ...(old?.mirrorStepOpen ? { mirrorStepOpen: true } : {}),
      ...(old?.mirrorOpenSeen ? { mirrorOpenSeen: old.mirrorOpenSeen } : {}),
      ...(old?.mirrorBackgroundJobs ? { mirrorBackgroundJobs: old.mirrorBackgroundJobs } : {}),
      ...(old?.mirrorHidden ? { mirrorHidden: true } : {}),
    })
    if (record) next.set(record.openCodeSessionId, record)
  }
  return next
}

/** Build the record shape expected by the ACP base's sessions.json. */
export function acpRecordFor(mapping, { snapshotKey } = {}) {
  if (!mapping || !text(mapping.dshSessionId) || !text(mapping.openCodeSessionId)) return null
  return {
    acpSessionId: mapping.acpSessionId || mapping.openCodeSessionId,
    agentId: mapping.agentId || 'opencode',
    snapshotKey: snapshotKey || 'opencode-native',
    cwd: mapping.cwd || '',
    method: 'session/load',
    updatedAt: mapping.updatedAt || 0,
  }
}
