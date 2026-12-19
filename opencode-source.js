/* Read-only OpenCode session discovery client.
 *
 * OpenCode remains the source of truth: this module only reads its existing
 * local service descriptor and HTTP API. It never writes OpenCode storage.
 */

import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export class OpenCodeHttpError extends Error {
  constructor(status, path) {
    super(`OpenCode GET ${path} failed: HTTP ${status}`)
    this.name = 'OpenCodeHttpError'
    this.status = status
    this.path = path
  }
}

export function openCodeServicePath(env = process.env) {
  return join(env.USERPROFILE || homedir(), '.local', 'state', 'opencode', 'service.json');
}

export async function readOpenCodeService(options = {}) {
  const env = options.env ?? process.env;
  const path = options.servicePath ?? openCodeServicePath(env);
  const raw = JSON.parse(await readFile(path, 'utf8'));
  if (typeof raw.url !== 'string' || raw.url.length === 0 || typeof raw.password !== 'string') {
    throw new Error('OpenCode service descriptor is missing url/password');
  }
  return { url: raw.url.replace(/\/+$/, ''), password: raw.password, version: raw.version ?? null, pid: raw.pid ?? null };
}

export function createOpenCodeClient(service, options = {}) {
  if (!service || typeof service.url !== 'string' || typeof service.password !== 'string') {
    throw new Error('OpenCode client requires { url, password }');
  }
  const fetchImpl = options.fetch ?? globalThis.fetch
  const authorization = 'Basic ' + Buffer.from('opencode:' + service.password).toString('base64')
  const base = service.url.replace(/\/+$/, '')

  async function getJson(path, signal) {
    const response = await fetchImpl(base + path, {
      headers: { Authorization: authorization, Accept: 'application/json' },
      ...(signal === undefined ? {} : { signal }),
    })
    const text = await response.text()
    let body
    try { body = JSON.parse(text) } catch { body = null }
    if (!response.ok || body === null) {
      if (response.status === 404) throw new OpenCodeHttpError(response.status, path)
      throw new Error(`OpenCode GET ${path} failed: HTTP ${response.status}`)
    }
    return body
  }

  async function listRootSessions({ limit = 500, signal } = {}) {
    const body = await getJson(`/api/session?limit=${encodeURIComponent(String(limit))}`, signal)
    const all = Array.isArray(body.data) ? body.data : []
    return all.filter((session) => session && typeof session.id === 'string' && session.id.length > 0 && !session.parentID)
  }

  async function getSession(id, signal) {
    const body = await getJson(`/api/session/${encodeURIComponent(id)}`, signal)
    return body && body.data && body.data.id ? body.data : null
  }

  async function getRecentMessages(id, { limit = 200, signal } = {}) {
    const body = await getJson(`/api/session/${encodeURIComponent(id)}/message?limit=${encodeURIComponent(String(limit))}`, signal)
    // OpenCode returns newest-first; callers receive the same order explicitly.
    return Array.isArray(body.data) ? body.data.slice() : []
  }

  async function fetchAllMessages(id, { pageLimit = 200, signal } = {}) {
    const all = []
    let cursor = null
    for (let guard = 0; guard < 500; guard += 1) {
      const suffix = cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`
      const body = await getJson(`/api/session/${encodeURIComponent(id)}/message?limit=${encodeURIComponent(String(pageLimit))}${suffix}`, signal)
      const page = Array.isArray(body.data) ? body.data : []
      all.push(...page)
      const next = body.cursor && typeof body.cursor.next === 'string' ? body.cursor.next : null
      if (!next || page.length === 0) return all
      cursor = next
    }
    throw new Error(`OpenCode message pagination exceeded 500 pages for ${id}`)
  }

  return { service: { ...service }, listRootSessions, getSession, getRecentMessages, fetchAllMessages }
}

export function openCodeSessionSummary(session) {
  return {
    openCodeSessionId: session.id,
    title: typeof session.title === 'string' ? session.title : '',
    cwd: session.location && typeof session.location.directory === 'string' ? session.location.directory : '',
    createdAt: session.time && Number.isFinite(session.time.created) ? session.time.created : null,
    updatedAt: session.time && Number.isFinite(session.time.updated) ? session.time.updated : null,
    model: session.model && session.model.providerID && session.model.id
      ? { providerID: session.model.providerID, id: session.model.id, ...(session.model.variant ? { variant: session.model.variant } : {}) }
      : null,
  }
}
