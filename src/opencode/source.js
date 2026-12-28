/* OpenCode original-service HTTP client.
 *
 * Discovery/mirroring use read operations. DSH-originated creation uses the
 * documented POST /api/session endpoint; this module never edits OpenCode files.
 */

import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export class OpenCodeHttpError extends Error {
  constructor(status, path, method = 'GET') {
    super(`OpenCode ${method} ${path} failed: HTTP ${status}`)
    this.name = 'OpenCodeHttpError'
    this.status = status
    this.path = path
    this.method = method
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

  async function requestJson(method, path, { body, signal, allowEmpty = false } = {}) {
    const payload = body === undefined ? undefined : JSON.stringify(body)
    const response = await fetchImpl(base + path, {
      method,
      headers: {
        Authorization: authorization,
        Accept: 'application/json',
        ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(payload === undefined ? {} : { body: payload }),
      ...(signal === undefined ? {} : { signal }),
    })
    const responseText = await response.text()
    let parsed
    try { parsed = JSON.parse(responseText) } catch { parsed = null }
    if (!response.ok || (parsed === null && !(allowEmpty && responseText.length === 0))) {
      throw new OpenCodeHttpError(response.status, path, method)
    }
    return parsed
  }

  async function getJson(path, signal) {
    return requestJson('GET', path, { signal })
  }

  async function listSessions({ limit = 500, signal } = {}) {
    const body = await getJson(`/api/session?limit=${encodeURIComponent(String(limit))}`, signal)
    const all = Array.isArray(body.data) ? body.data : []
    return all.filter((session) => session && typeof session.id === 'string' && session.id.length > 0)
  }

  async function listRootSessions({ limit = 500, signal } = {}) {
    return (await listSessions({ limit, signal })).filter((session) => !session.parentID)
  }

  async function getSession(id, signal) {
    const body = await getJson(`/api/session/${encodeURIComponent(id)}`, signal)
    return body && body.data && body.data.id ? body.data : null
  }

  /**
   * True when OpenCode no longer knows this session: a 404 (or an empty 200
   * body) is deletion evidence; transient failures (network, 5xx) are not and
   * return false so callers keep their retry/backoff semantics.
   */
  async function openCodeSessionDeleted(id, { signal } = {}) {
    try {
      const session = await getSession(id, signal)
      return !session
    } catch (error) {
      return Boolean(error instanceof OpenCodeHttpError && error.status === 404)
    }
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

  /**
   * Ask OpenCode to create a root session with its own canonical id.
   * Client-supplied ids are accepted by the API but break provider execution
   * (free-limit runtime), so idempotency uses metadata + reconciliation instead.
   */
  async function createSession({ title, location, model, metadata, signal } = {}) {
    const body = await requestJson('POST', '/api/session', {
      body: {
        ...(typeof title === 'string' && title.length > 0 ? { title } : {}),
        ...(location && typeof location.directory === 'string' ? { location } : {}),
        ...(model && typeof model.providerID === 'string' && typeof model.id === 'string' ? { model } : {}),
        ...(metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? { metadata } : {}),
      },
      signal,
    })
    const session = body && body.data && typeof body.data.id === 'string' ? body.data : null
    if (!session) throw new Error('OpenCode session create returned no session')
    return session
  }

  async function deleteSession(id, { signal } = {}) {
    await requestJson('DELETE', `/api/session/${encodeURIComponent(id)}`, { signal, allowEmpty: true })
    return true
  }

  /**
   * Switch the session's model on the OpenCode side (204 on success). Used by
   * the mirror worker to push a DSH-side model selection back to OpenCode so
   * both selectors agree without waiting for the next prompt.
   */
  async function setSessionModel(id, model, { signal } = {}) {
    if (!model || typeof model.providerID !== 'string' || typeof model.id !== 'string') {
      throw new Error('setSessionModel requires a model with { providerID, id }')
    }
    // The variant rides along when present: a POST without it makes OpenCode
    // reset the session variant to "default", which would silently undo a
    // DSH-side effort selection on the next echo convergence.
    const variant = typeof model.variant === 'string' && model.variant.length > 0 ? model.variant : null
    await requestJson('POST', `/api/session/${encodeURIComponent(id)}/model`, {
      body: { model: { providerID: model.providerID, id: model.id, ...(variant === null ? {} : { variant }) } },
      signal,
      allowEmpty: true,
    })
    return true
  }

  /** The full OpenCode model catalog — the upstream source of the DSH picker. */
  async function getModels({ signal } = {}) {
    const body = await getJson('/api/model', signal)
    return Array.isArray(body?.data) ? body.data : []
  }

  async function listForms({ directory = null, signal } = {}) {
    const query = typeof directory === 'string' && directory.length > 0
      ? `?location%5Bdirectory%5D=${encodeURIComponent(directory)}`
      : ''
    const body = await getJson(`/api/form${query}`, signal)
    return Array.isArray(body?.data) ? body.data : []
  }

  async function listSessionForms(sessionID, signal) {
    const body = await getJson(`/api/session/${encodeURIComponent(sessionID)}/form`, signal)
    return Array.isArray(body?.data) ? body.data : []
  }

  async function replyForm(sessionID, formID, answer) {
    await requestJson('POST', `/api/session/${encodeURIComponent(sessionID)}/form/${encodeURIComponent(formID)}/reply`, {
      body: { answer },
      allowEmpty: true,
    })
    return true
  }

  async function cancelForm(sessionID, formID, { message = null } = {}) {
    const query = typeof message === 'string' && message.length > 0 ? `?message=${encodeURIComponent(message)}` : ''
    await requestJson('DELETE', `/api/session/${encodeURIComponent(sessionID)}/form/${encodeURIComponent(formID)}${query}`, {
      allowEmpty: true,
    })
    return true
  }

  async function listShellJobs(signal) {
    const body = await getJson('/api/experimental/job?kind=shell', signal)
    return Array.isArray(body?.data) ? body.data : []
  }

  async function listShells({ directory = null, signal } = {}) {
    const query = typeof directory === 'string' && directory.length > 0 ? `?location%5Bdirectory%5D=${encodeURIComponent(directory)}` : ''
    const body = await getJson(`/api/shell${query}`, signal)
    return Array.isArray(body?.data) ? body.data : []
  }

  async function getShell(id, { directory = null, signal } = {}) {
    const query = typeof directory === 'string' && directory.length > 0 ? `?location%5Bdirectory%5D=${encodeURIComponent(directory)}` : ''
    const body = await getJson(`/api/shell/${encodeURIComponent(id)}${query}`, signal)
    return body?.data && typeof body.data === 'object' ? body.data : null
  }

  async function getShellOutput(id, { directory = null, cursor = 0, limit = 65536, signal } = {}) {
    const params = []
    if (typeof directory === 'string' && directory.length > 0) params.push(`location%5Bdirectory%5D=${encodeURIComponent(directory)}`)
    params.push(`cursor=${encodeURIComponent(String(cursor))}`)
    params.push(`limit=${encodeURIComponent(String(limit))}`)
    const body = await getJson(`/api/shell/${encodeURIComponent(id)}/output?${params.join('&')}`, signal)
    return body?.data && typeof body.data === 'object' ? body.data : null
  }

  async function cancelShell(id, { directory = null, signal } = {}) {
    const query = typeof directory === 'string' && directory.length > 0 ? `?location%5Bdirectory%5D=${encodeURIComponent(directory)}` : ''
    await requestJson('DELETE', `/api/shell/${encodeURIComponent(id)}${query}`, { allowEmpty: true, signal })
    return true
  }

  return {
    service: { ...service }, listSessions, listRootSessions, getSession, openCodeSessionDeleted, getRecentMessages, fetchAllMessages, createSession, deleteSession, setSessionModel, getModels,
    listForms, listSessionForms, replyForm, cancelForm,
    listShellJobs, listShells, getShell, getShellOutput, cancelShell,
  }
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
    ...(typeof session.parentID === 'string' && session.parentID ? { parentOpenCodeSessionId: session.parentID } : {}),
    ...(typeof session.agent === 'string' && session.agent ? { agent: session.agent } : {}),
  }
}
