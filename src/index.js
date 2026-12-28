/* ACP Agents — Host half.
 *
 * Mounts:
 *   - one subagent provider per enabled external agent over ACP stdio
 *   - the `acp_agents` / `acp_delegate` model-facing tools
 *   - authenticated JSON routes under /acp-agents for the settings page
 *
 * Routes (same-origin browser session required):
 *   GET  /acp-agents/state
 *   POST /acp-agents/agents/save      { agent }
 *   POST /acp-agents/agents/remove    { id }
 *   POST /acp-agents/agents/test      { id }
 *   POST /acp-agents/agents/test-all
 *   POST /acp-agents/agents/default   { id }
 *   POST /acp-agents/detect
 *   POST /acp-agents/registry/refresh
 *   GET  /acp-agents/workspace/state
 *   GET  /acp-agents/workspace/events   (SSE)
 *   POST /acp-agents/workspace/open
 *   POST /acp-agents/workspace/send
 *   POST /acp-agents/workspace/cancel
 *   POST /acp-agents/workspace/options
 *   POST /acp-agents/workspace/close
 *   POST /acp-agents/selection           (remember the composer's last choice)
 *   POST /acp-agents/session/restore     (apply it to a fresh session)
 */

import { createAcpManager } from './acp/manager.js';
import { bootstrapOpenCodeNative, ensureOpenCodeAgent, republishActiveSessions, OPEN_CODE_PROVIDER, OPEN_CODE_AGENT_ID } from './opencode/bootstrap.js';
import { readOpenCodeService, createOpenCodeClient } from './opencode/source.js';
import { createMirrorWorker, republishNativeRow } from './opencode/mirror-worker.js';
import { seedVariantCatalog } from './opencode/model-variants.js';
import { createCatalogCleanup } from './opencode/catalog-cleanup.js';
import { loadSessionMap, saveSessionMap } from './opencode/session-map.js';
import { setNewSessionIntent } from './opencode/new-session.js';
import { cleanupAllNativeMirrors, deleteNativeSession, hideAllNativeMirrors, removePluginStateDir } from './opencode/deletion.js';
import { classifyBundleUnload, isHostShuttingDown, waitForBundleRemoval } from './opencode/unload.js';
import { clearUninstallMarker, readUninstallMarker, writeUninstallMarker } from './opencode/unload-marker.js';
import { discoverLazyOpenCodeSessions, createImportQueue, dueImportRetries } from './opencode/lazy-import.js';
import { withSessionMapLock } from './opencode/map-lock.js';
import { resolveImportConcurrency } from './opencode/concurrency.js';
import { createFormService, FormServiceError } from './opencode/forms.js';
import { createNativeQuestionBridge } from './opencode/native-questions.js';
import { createNativeShellJobBridge } from './opencode/native-jobs.js';
import { traceImport } from './opencode/trace.js';

const PREFIX = '/acp-agents';
const BODY_LIMIT = 1024 * 1024;

function respond(request, response, status, body) {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  response.end(request.method === 'HEAD' ? undefined : payload);
}

function respondText(response, status, message) {
  response.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  response.end(message);
}

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    request.on('data', (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > BODY_LIMIT) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (tooLarge) {
        const error = new Error('request body is too large');
        error.code = 'acp-agents/body-too-large';
        reject(error);
        return;
      }
      const text = Buffer.concat(chunks).toString('utf8');
      if (text.trim().length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch (error) {
        error.code = 'acp-agents/bad-json';
        reject(error);
      }
    });
    request.on('error', reject);
  });
}

function connectionOf(ctx) {
  try {
    const connection = ctx.get('connection');
    if (connection) return connection;
  } catch {
    /* no browser connection */
  }
  try {
    return ctx.connection || null;
  } catch {
    return null;
  }
}

/** Return the live browser peer, or answer the rejection and return null. */
function admit(ctx, request, response) {
  const connection = connectionOf(ctx);
  if (!connection || typeof connection.admit !== 'function') {
    respond(request, response, 503, { ok: false, error: 'acp-agents/host-unavailable' });
    return null;
  }
  let admission;
  try {
    admission = connection.admit(request);
  } catch {
    respond(request, response, 401, { ok: false, error: 'acp-agents/unauthorized' });
    return null;
  }
  if (!admission || !admission.peer) {
    const status = admission && typeof admission.rejection === 'number' ? admission.rejection : 401;
    if (status === 401 || status === 403) {
      respond(request, response, status, { ok: false, error: 'acp-agents/unauthorized' });
    } else {
      respondText(response, status, 'forbidden');
    }
    return null;
  }
  return admission.peer;
}

function errorStatus(error) {
  const message = error instanceof Error ? error.message : String(error);
  if (
    /required|must be|does not exist|already exists|Invalid|invalid|empty|whitespace|absolute|no enabled|not live/i.test(message)
  ) {
    return 400;
  }
  return 500;
}

function errorPayload(error) {
  return { ok: false, error: error instanceof Error ? error.message : String(error) };
}

function ownerOnly(peer, request, response) {
  const principalKind = peer && peer.principal && typeof peer.principal === 'object' ? peer.principal.kind : undefined;
  if (principalKind === undefined || principalKind === 'owner') return true;
  respond(request, response, 403, { ok: false, error: 'acp-agents/owner-only' });
  return false;
}

function streamWorkspaceEvents(ctx, request, response, manager, url) {
  const peer = admit(ctx, request, response);
  if (!peer) return;
  if (!ownerOnly(peer, request, response)) return;
  const chatId = url.searchParams.get('chatId') || '';
  if (manager.workspace.get(chatId) === null) {
    respond(request, response, 404, { ok: false, error: 'acp-agents/chat-not-found' });
    return;
  }
  const requestedSince = Number(url.searchParams.get('since') || request.headers['last-event-id'] || 0);
  const since = Number.isFinite(requestedSince) ? requestedSince : 0;
  response.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  response.write(': connected\n\n');
  let finished = false;
  const unsubscribe = manager.workspace.subscribe(chatId, since, (event) => {
    if (finished || response.writableEnded) return;
    try {
      response.write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`);
      if (event.kind === 'closed') {
        finished = true;
        response.end();
      }
    } catch {
      finished = true;
    }
  });
  const heartbeat = setInterval(() => {
    if (finished || response.writableEnded) return;
    try {
      response.write(': ping\n\n');
    } catch {
      /* the client went away */
    }
  }, 15_000);
  if (typeof heartbeat.unref === 'function') heartbeat.unref();
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    clearInterval(heartbeat);
    unsubscribe();
  };
  request.on('close', cleanup);
  response.on('close', cleanup);
}

export const inject = ['webServer', 'tools', 'subagents', 'subprocess', 'sessionData', 'sessions', 'sessionTitle'];

async function cleanupLegacyUnownedShellJobs(ctx, logger) {
  const jobs = typeof ctx?.get === 'function' ? ctx.get('jobs') : null;
  traceImport(process.env, 'jobs.legacy-cleanup.enter', { hasJobs: Boolean(jobs), list: typeof jobs?.list, remove: typeof jobs?.remove });
  if (!jobs || typeof jobs.list !== 'function' || typeof jobs.remove !== 'function') return 0;
  let map
  try { map = await loadSessionMap(undefined, process.env) } catch { return 0 }
  const titles = new Set([...map.values()].map((mapping) => mapping?.title).filter((title) => typeof title === 'string' && title.length > 0));
  let removed = 0;
  let unownedShells = 0;
  let matched = 0;
  for (const job of jobs.list() || []) {
    if (!job || job.owner !== undefined || job.kind !== 'shell') continue;
    unownedShells += 1;
    if (job.status === 'running' || job.status === 'stopping') continue;
    const label = String(job.label || '');
    if (![...titles].some((title) => label.startsWith(`[${title}] `))) continue;
    matched += 1;
    try { jobs.remove(job.id); removed += 1 } catch { /* already removed or foreign */ }
  }
  traceImport(process.env, 'jobs.legacy-cleanup', { unownedShells, matched, removed, jobs: Boolean(jobs) });
  if (removed > 0) logger?.info?.(`[opencode-native] removed ${removed} legacy unowned background job row(s)`);
  return removed;
}

export function apply(ctx) {
  const manager = createAcpManager(ctx);
  let mirrorWorker = null;
  let formService = null;
  let nativeShellJobs = null;
  let sessionListTimer = null;
  let sessionListPublishing = false;
  const nativeQuestionBridge = createNativeQuestionBridge({ ctx, logger: ctx.logger ?? console });
  // The core subagent catalog is append-only; retire entries of deleted
  // OpenCode sessions by tombstone-rewriting parent logs (catalog-cleanup.js).
  // Created once for the plugin lifetime: the startup sweep also heals residue
  // from deletions that happened while the plugin was down.
  const catalogCleanup = createCatalogCleanup({
    ctx,
    env: process.env,
    logger: ctx.logger ?? console,
    republish: (dshSessionId) => republishNativeRow(ctx, dshSessionId, ctx.logger ?? console),
  });
  void catalogCleanup.sweep().catch(() => { /* best effort */ });
  // A previous dispose could not confirm whether this bundle was being
  // removed (DSH disposes a removed bundle before pnpm deletes the package).
  // The bundle is installed and loading now, so any pending-uninstall intent
  // is void; mirror data stays reusable and the marker is dropped.
  void readUninstallMarker(process.env).then((marker) => {
    if (marker === null) return undefined;
    traceImport(process.env, 'plugin.unload.marker.stale', { startedAt: typeof marker.startedAt === 'number' ? marker.startedAt : null });
    return clearUninstallMarker(process.env);
  }).catch(() => { /* diagnostics must never break startup */ });
  let importQueue = null;
  let unloading = false;
  let initPromise = Promise.resolve(null);
  // OpenCode service may not be running when the plugin starts. Keep this
  // status tiny and retry with bounded backoff; once reachable, reuse the
  // existing lazy discovery + import queue and mirror worker.
  const openCodeStatus = {
    service: 'starting', // starting | unavailable | connected | disconnected
    changedAt: Date.now(),
    retryInMs: 0,
    attempts: 0,
  };
  let serviceRetryTimer = null;
  let serviceRetryAttempt = 0;
  let serviceRecoveryTimer = null;
  let serviceRecoveryBusy = false;
  let discoveredAgent = null;

  const retryDelayMs = (attempt) => Math.min(60000, 5000 * (2 ** Math.max(0, Math.min(4, attempt))))
  const setOpenCodeStatus = (next, extra = {}) => {
    if (openCodeStatus.service === next) return
    openCodeStatus.service = next
    openCodeStatus.changedAt = Date.now()
    Object.assign(openCodeStatus, extra)
    traceImport(process.env, 'opencode.status', { service: next, attempts: openCodeStatus.attempts, retryInMs: openCodeStatus.retryInMs })
  }

  function startImportRuntime(client, discovered) {
    if (unloading || importQueue !== null) return
    const rootConcurrency = resolveImportConcurrency(process.env, { role: 'root' });
    const subagentConcurrency = resolveImportConcurrency(process.env, { role: 'subagent' });
    (ctx.logger ?? console).info?.(`[opencode-native] import concurrency root=${rootConcurrency} subagents=${subagentConcurrency}`);
    mirrorWorker = createMirrorWorker({
      ctx,
      client,
      intervalMs: 30000,
      childImportConcurrency: subagentConcurrency,
      catalogCleanup,
      // Shell lifecycle events ride the mirror worker's single OpenCode event
      // stream; forward them for instant native job registration/settlement.
      onShellEvent: (event) => {
        try { nativeShellJobs?.handleShellEvent?.(event) } catch { /* bridge */ }
      },
      // Session created/deleted trigger an immediate session-list republish.
      onSessionLifecycle: () => { void publishSessionList() },
      // The OpenCode model catalog changed: re-probe the ACP agent so DSH's
      // picker cache, persisted discovery and llm/models-updated all follow.
      onCatalogChanged: () => {
        void manager.refreshModels(OPEN_CODE_PROVIDER).then((result) => {
          if (result && result.ok === false) {
            (ctx.logger ?? console).warn?.(`[opencode-native] catalog-change model refresh failed: ${result.error}`);
          }
        });
      },
    });
    // Warm the shared variant catalog early so effort declarations (picker)
    // and the sync validation gates are ready before the first materialization;
    // the catalog watcher re-seeds on every catalog change afterwards.
    void (async () => {
      try {
        const models = await client.getModels();
        await seedVariantCatalog(models, { env: process.env, logger: ctx.logger ?? console });
      } catch { /* the catalog watcher and resolveModel refresh lazily */ }
    })();
    importQueue = createImportQueue({
      initial: [...discovered.restore, ...discovered.pending],
      logger: ctx.logger ?? console,
      isActive: async (id) => (await loadSessionMap(undefined, process.env)).get(id)?.status === 'active',
      concurrency: rootConcurrency,
      importOne: async (id, { signal }) => {
        if (mirrorWorker.journalStatus().blocked) {
          // The entry was already removed from the import queue. Schedule a
          // later retry so neither a real unresolved intent (non-active) nor an
          // active session whose mirror restore was dropped (mirrorHidden) is
          // silently stranded forever; dueImportRetries picks both up.
          try {
            const map = await loadSessionMap(undefined, process.env)
            const mapping = map.get(id)
            if (mapping && (mapping.status !== 'active' || mapping.mirrorHidden)) {
              mapping.nextImportAt = Date.now() + 15000
              await saveSessionMap(map, undefined, process.env)
            }
          } catch { /* recovery timer retries */ }
          return
        }
        let error = null
        try {
          await mirrorWorker.runRootImport(id, async () => {
            const outcome = await bootstrapOpenCodeNative(ctx, {
              client,
              agent: discovered.agent,
              env: process.env,
              logger: ctx.logger ?? console,
              only: [id],
              limit: 1,
              signal,
              isCancelled: () => unloading,
            })
            if (unloading || signal?.aborted) {
              const cancelled = new Error('root import was cancelled after native work may have started')
              cancelled.code = 'ERR_OPENCODE_NATIVE_IMPORT_CANCELLED'
              throw cancelled
            }
            return outcome
          })
        } catch (failure) {
          error = failure
        }
        if (unloading || signal?.aborted) return
        if (error && (error.journalFatal || mirrorWorker.journalStatus().blocked)) throw error
        try {
          const map = await loadSessionMap(undefined, process.env)
          const mapping = map.get(id)
          if (!mapping) return
          const now = Date.now()
          if (mapping.status === 'active') {
            delete mapping.importFailures
            delete mapping.nextImportAt
            delete mapping.error
            // The session just became mirrorable. OpenCode shells already
            // running for it can never emit a future shell.created event we
            // could act on, so only the polling fallback can find them: force
            // an immediate bridge reconcile instead of waiting for the
            // relaxed reconcile interval.
            try {
              const pending = nativeShellJobs?.tick?.({ force: true })
              if (pending && typeof pending.catch === 'function') pending.catch(() => { /* next interval retries */ })
            } catch { /* best effort */ }
          } else {
            // Terminal state: the import did not reach 'active'. When OpenCode
            // no longer has the session (deleted after the mapping was created
            // — e.g. an empty probe session removed before its first import
            // completed), no retry can ever succeed: clean up any native
            // remnants and drop the mapping instead of failing forever. An
            // existing but empty session stays retry-eligible: it may gain
            // messages later.
            if (await client.openCodeSessionDeleted(id, { signal })) {
              const cleanupLogger = ctx.logger ?? console
              try {
                await deleteNativeSession(ctx, mapping, { env: process.env, logger: cleanupLogger })
              } catch (cleanupError) {
                cleanupLogger.warn?.(`[opencode-native] deleted-session cleanup ${id}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`)
              }
              map.delete(id)
              await saveSessionMap(map, undefined, process.env)
              return
            }
            const failures = (Number(mapping.importFailures) || 0) + 1
            mapping.importFailures = failures
            mapping.nextImportAt = now + Math.min(300000, 30000 * (2 ** Math.min(3, failures - 1)))
            if (error) mapping.error = error instanceof Error ? error.message : String(error)
          }
          await saveSessionMap(map, undefined, process.env)
        } catch { /* retry loop handles it */ }
        if (error) throw error
      },
    });
    importQueue.start();
    mirrorWorker.start();
    formService = createFormService({ client, env: process.env, logger: ctx.logger ?? console, nativeBridge: nativeQuestionBridge });
    formService.start();
    // Register running OpenCode shells as session-owned DSH native jobs so the
    // native jobs UI shows them scoped to their owning session (not globally)
    // and any other plugin reading ctx.jobs sees them natively. Owned jobs
    // require the owner's live Agent, so the bridge leases it per job.
    nativeShellJobs = createNativeShellJobBridge({ ctx, client, env: process.env, logger: ctx.logger ?? console, releaseSession: (dshSessionId) => mirrorWorker.releaseNativeSession(dshSessionId) });
    nativeShellJobs.start();
    void cleanupLegacyUnownedShellJobs(ctx, ctx.logger ?? console);
    startSessionListRepublisher();
  }

  function stopImportRuntime() {
    if (serviceRecoveryTimer !== null) { clearInterval(serviceRecoveryTimer); serviceRecoveryTimer = null }
    try { formService?.stop?.() } catch { /* ignore */ }
    try { nativeShellJobs?.stop?.() } catch { /* ignore */ }
    try { mirrorWorker?.stop?.() } catch { /* ignore */ }
    try { importQueue?.stop?.() } catch { /* ignore */ }
    formService = null;
    nativeShellJobs = null;
    mirrorWorker = null;
    importQueue = null;
  }

  async function refreshPendingImports() {
    if (serviceRecoveryBusy || unloading || !importQueue) return
    serviceRecoveryBusy = true
    try {
      const map = await loadSessionMap(undefined, process.env)
      const now = Date.now()
      // Only re-enqueue work that reached its retry deadline. Fresh hydrating
      // entries are already in the initial queue; prioritize() for them every
      // 5s aborts the active fetch and makes hydrating sessions livelock.
      for (const ocId of dueImportRetries(map, now)) importQueue.enqueue(ocId)
    } catch { /* next timer tick retries */ }
    finally { serviceRecoveryBusy = false }
  }

  async function startOpenCodeRuntime(client) {
    if (unloading || discoveredAgent !== null) return
    const discovered = await discoverLazyOpenCodeSessions({ ctx, client, env: process.env, logger: ctx.logger ?? console })
    if (unloading) return
    discoveredAgent = discovered.agent
    setOpenCodeStatus('connected', { retryInMs: 0 })
    openCodeStatus.attempts = 0
    startImportRuntime(client, discovered)
    serviceRecoveryTimer = setInterval(() => { void refreshPendingImports() }, 5000)
    serviceRecoveryTimer.unref?.()
    void refreshPendingImports()
  }

  async function connectOpenCodeRuntime() {
    if (unloading || discoveredAgent !== null) return true
    setOpenCodeStatus('starting', { retryInMs: 0 })
    try {
      const client = createOpenCodeClient(await readOpenCodeService())
      if (unloading) return true
      await startOpenCodeRuntime(client)
      return true
    } catch (error) {
      if (unloading) return true
      openCodeStatus.attempts = serviceRetryAttempt
      const delay = retryDelayMs(serviceRetryAttempt)
      setOpenCodeStatus('unavailable', { retryInMs: delay })
      ctx.logger?.warn?.(`[opencode-native] OpenCode service unavailable: ${error instanceof Error ? error.message : String(error)}; retry in ${Math.round(delay / 1000)}s`)
      scheduleServiceRetry(delay)
      return false
    }
  }

  const stopServiceTimers = () => {
    if (serviceRetryTimer !== null) { clearTimeout(serviceRetryTimer); serviceRetryTimer = null }
    if (serviceRecoveryTimer !== null) { clearInterval(serviceRecoveryTimer); serviceRecoveryTimer = null }
  }

  function scheduleServiceRetry(delay) {
    if (unloading || serviceRetryTimer !== null) return
    serviceRetryTimer = setTimeout(async () => {
      serviceRetryTimer = null
      if (unloading) return
      serviceRetryAttempt += 1
      openCodeStatus.attempts = serviceRetryAttempt
      const ok = await connectOpenCodeRuntime()
      if (ok) serviceRetryAttempt = 0
    }, delay)
    serviceRetryTimer.unref?.()
  }

  const publishSessionList = async () => {
    if (unloading || sessionListPublishing) return
    sessionListPublishing = true
    try { await republishActiveSessions(ctx, { env: process.env, logger: ctx.logger ?? console }) }
    catch { /* best effort: next tick or next lifecycle event retries */ }
    finally { sessionListPublishing = false }
  }

  const startSessionListRepublisher = () => {
    if (sessionListTimer !== null || unloading) return
    // Low-frequency reconcile fallback for DSH-side changes. OpenCode session
    // lifecycle events (created/deleted) call publishSessionList() directly
    // through the mirror worker's onSessionLifecycle hook.
    sessionListTimer = setInterval(() => { void publishSessionList() }, 30000)
    sessionListTimer.unref?.()
    const first = setTimeout(() => { void publishSessionList() }, 500)
    first.unref?.()
  }

  initPromise = (async () => {
    // 1) The fork's ACP route must know its OpenCode agent before ACP reads
    //    its config/session maps.
    await ensureOpenCodeAgent();
    await manager.start();
    if (process.env.DSH_OPENCODE_NATIVE_EAGER === '1') {
      // Eager and lazy both use the same recoverable OpenCode connection loop:
      // a stopped service no longer aborts plugin initialization.
      await connectOpenCodeRuntime();
      return null;
    }
    await connectOpenCodeRuntime();
  })().catch((error) => {
    if (unloading) return null;
    ctx.logger?.warn?.(`[opencode-native] initialization failed: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  });

  // Read-only same-origin lookup used by the tiny sidebar icon client. It
  // exposes no credentials, titles, message text, or Agent routes.
  const disposeIconDataRoute = ctx.webServer.register({
    kind: 'exact',
    path: '/plugin/dsh-opencode-native/sessions',
    async handler(request, response) {
      if ((request.method || 'GET') !== 'GET') {
        respond(request, response, 405, { ok: false, error: 'method-not-allowed' });
        return;
      }
      try {
        const map = await loadSessionMap(undefined, process.env);
        const entries = [...map.values()].filter((entry) => entry && entry.kind !== 'subagent' && typeof entry.openCodeSessionId === 'string');
        const sessionIds = entries
          .filter((entry) => entry.status === 'active' && !entry.mirrorHidden)
          .map((entry) => entry.dshSessionId)
          .filter((id) => typeof id === 'string' && id.length > 0);
        const pending = entries
          .filter((entry) => entry.status === 'hydrating' && !entry.mirrorHidden)
          .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
          .map((entry) => ({
            openCodeSessionId: entry.openCodeSessionId,
            dshSessionId: entry.dshSessionId,
            title: entry.title || '',
            cwd: entry.cwd || '',
            updatedAt: entry.updatedAt || 0,
          }));
        const failed = entries
          .filter((entry) => entry.status === 'error')
          .map((entry) => ({
            openCodeSessionId: entry.openCodeSessionId,
            dshSessionId: entry.dshSessionId,
            error: entry.error || '',
          }));
        respond(request, response, 200, { ok: true, sessionIds, pending, failed });
      } catch {
        respond(request, response, 500, { ok: false, error: 'session-map-unavailable' });
      }
    },
  });

  const disposeStatusRoute = ctx.webServer.register({
    kind: 'exact',
    path: '/plugin/dsh-opencode-native/status',
    async handler(request, response) {
      if ((request.method || 'GET') !== 'GET') {
        respond(request, response, 405, { ok: false, error: 'method-not-allowed' });
        return;
      }
      respond(request, response, 200, {
        ok: true,
        opencode: {
          service: openCodeStatus.service,
          changedAt: openCodeStatus.changedAt,
          retryInMs: openCodeStatus.retryInMs,
          attempts: openCodeStatus.attempts,
        },
      });
    },
  });

  const disposeNewSessionIntentRoute = ctx.webServer.register({
    kind: 'exact',
    path: '/plugin/dsh-opencode-native/new-session-intent',
    async handler(request, response) {
      if ((request.method || 'GET') !== 'POST') {
        respond(request, response, 405, { ok: false, error: 'method-not-allowed' });
        return;
      }
      try {
        const body = await readJsonBody(request);
        const result = await setNewSessionIntent({
          ctx,
          manager,
          sessionId: body?.sessionId,
          enabled: body?.enabled === true,
          env: process.env,
        });
        respond(request, response, 200, { ok: true, ...result });
      } catch (error) {
        respond(request, response, 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    },
  });

  const disposePriorityImportRoute = ctx.webServer.register({
    kind: 'exact',
    path: '/plugin/dsh-opencode-native/import-priority',
    async handler(request, response) {
      if ((request.method || 'GET') !== 'POST') {
        respond(request, response, 405, { ok: false, error: 'method-not-allowed' });
        return;
      }
      try {
        const body = await readJsonBody(request);
        const openCodeSessionId = body && typeof body.openCodeSessionId === 'string' ? body.openCodeSessionId.trim() : '';
        if (!openCodeSessionId) {
          respond(request, response, 400, { ok: false, error: 'missing-openCodeSessionId' });
          return;
        }
        if (!importQueue) {
          respond(request, response, 503, { ok: false, error: 'import-queue-unavailable' });
          return;
        }
        const result = importQueue.prioritize(openCodeSessionId);
        respond(request, response, 200, { ok: true, ...result });
      } catch (error) {
        respond(request, response, 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    },
  });

  const disposeFormsRoute = ctx.webServer.register({
    kind: 'exact',
    path: '/plugin/dsh-opencode-native/forms',
    async handler(request, response) {
      if ((request.method || 'GET') !== 'GET') {
        respond(request, response, 405, { ok: false, error: 'method-not-allowed' });
        return;
      }
      if (!formService) {
        respond(request, response, 200, { ok: true, forms: [] });
        return;
      }
      try {
        respond(request, response, 200, { ok: true, forms: await formService.snapshot() });
      } catch {
        respond(request, response, 500, { ok: false, error: 'forms-unavailable' });
      }
    },
  });

  const disposeFormReplyRoute = ctx.webServer.register({
    kind: 'exact',
    path: '/plugin/dsh-opencode-native/forms/reply',
    async handler(request, response) {
      if ((request.method || 'GET') !== 'POST') {
        respond(request, response, 405, { ok: false, error: 'method-not-allowed' });
        return;
      }
      if (!formService) {
        respond(request, response, 503, { ok: false, error: 'forms-unavailable', message: '问题服务尚未就绪。' });
        return;
      }
      try {
        const body = await readJsonBody(request);
        const result = await formService.reply(body?.id, body?.answer);
        respond(request, response, 200, { ok: true, ...result });
      } catch (error) {
        const status = error instanceof FormServiceError ? error.status : 400;
        respond(request, response, status, {
          ok: false,
          error: error?.code || 'form-reply-failed',
          message: error instanceof Error ? error.message : String(error),
          ...(error?.fieldKey ? { fieldKey: error.fieldKey } : {}),
        });
      }
    },
  });

  const disposeFormCancelRoute = ctx.webServer.register({
    kind: 'exact',
    path: '/plugin/dsh-opencode-native/forms/cancel',
    async handler(request, response) {
      if ((request.method || 'GET') !== 'POST') {
        respond(request, response, 405, { ok: false, error: 'method-not-allowed' });
        return;
      }
      if (!formService) {
        respond(request, response, 503, { ok: false, error: 'forms-unavailable', message: '问题服务尚未就绪。' });
        return;
      }
      try {
        const body = await readJsonBody(request);
        const result = await formService.cancel(body?.id, body?.message || '');
        respond(request, response, 200, { ok: true, ...result });
      } catch (error) {
        const status = error instanceof FormServiceError ? error.status : 400;
        respond(request, response, status, {
          ok: false,
          error: error?.code || 'form-cancel-failed',
          message: error instanceof Error ? error.message : String(error),
        });
      }
    },
  });

  const disposeRoute = ctx.webServer.register({
    kind: 'prefix',
    path: PREFIX,
    async handler(request, response) {
      const url = new URL(request.url || '/', 'http://dsh.invalid');
      const path = url.pathname;
      const method = request.method || 'GET';

      if (method === 'GET' || method === 'HEAD') {
        if (path === `${PREFIX}/agents`) {
          const peer = admit(ctx, request, response);
          if (!peer) return;
          try {
            respond(request, response, 200, await manager.listAgents());
          } catch (error) {
            respond(request, response, 500, errorPayload(error));
          }
          return;
        }
        if (path === `${PREFIX}/workspace/state`) {
          const peer = admit(ctx, request, response);
          if (!peer) return;
          if (!ownerOnly(peer, request, response)) return;
          try {
            respond(request, response, 200, manager.workspace.state());
          } catch (error) {
            respond(request, response, 500, errorPayload(error));
          }
          return;
        }
        if (path === `${PREFIX}/workspace/events`) {
          streamWorkspaceEvents(ctx, request, response, manager, url);
          return;
        }
        if (path === `${PREFIX}/session`) {
          const peer = admit(ctx, request, response);
          if (!peer) return;
          try {
            const sessionId = url.searchParams.get('sessionId') || '';
            respond(request, response, 200, manager.sessionState(sessionId));
          } catch (error) {
            respond(request, response, 500, errorPayload(error));
          }
          return;
        }
        if (path === `${PREFIX}/state`) {
          const peer = admit(ctx, request, response);
          if (!peer) return;
          try {
            respond(request, response, 200, await manager.state());
          } catch (error) {
            respond(request, response, 500, errorPayload(error));
          }
          return;
        }
        respond(request, response, 404, { ok: false, error: 'acp-agents/not-found' });
        return;
      }

      if (method !== 'POST') {
        response.writeHead(405, { allow: 'GET, HEAD, POST', 'content-type': 'text/plain; charset=utf-8' });
        response.end('method not allowed');
        return;
      }

      const peer = admit(ctx, request, response);
      if (!peer) return;

      let body;
      try {
        body = await readJsonBody(request);
      } catch (error) {
        respond(request, response, error.code === 'acp-agents/body-too-large' ? 413 : 400, errorPayload(error));
        return;
      }

      try {
        if (path === `${PREFIX}/agents/save`) {
          respond(request, response, 200, await manager.saveAgent(body.agent ?? body));
          return;
        }
        if (path === `${PREFIX}/agents/remove`) {
          respond(request, response, 200, await manager.removeAgent(body.id));
          return;
        }
        if (path === `${PREFIX}/agents/default`) {
          respond(request, response, 200, await manager.setDefaultAgent(body.id));
          return;
        }
        if (path === `${PREFIX}/agents/test`) {
          const result = await manager.testAgent(body.id);
          respond(request, response, 200, { ok: true, result, state: await manager.state() });
          return;
        }
        if (path === `${PREFIX}/agents/test-all`) {
          const results = await manager.testAll();
          respond(request, response, 200, { ok: true, results, state: await manager.state() });
          return;
        }
        if (path === `${PREFIX}/session/apply`) {
          if (!ownerOnly(peer, request, response)) return;
          respond(request, response, 200, await manager.applySession(body));
          return;
        }
        if (path === `${PREFIX}/session/restore`) {
          if (!ownerOnly(peer, request, response)) return;
          respond(request, response, 200, await manager.restoreSession(body));
          return;
        }
        if (path === `${PREFIX}/selection`) {
          if (!ownerOnly(peer, request, response)) return;
          respond(request, response, 200, await manager.saveSelection(body.selection ?? body));
          return;
        }
        if (path === `${PREFIX}/workspace/open`) {
          if (!ownerOnly(peer, request, response)) return;
          respond(request, response, 200, await manager.workspace.open(body));
          return;
        }
        if (path === `${PREFIX}/workspace/send`) {
          if (!ownerOnly(peer, request, response)) return;
          respond(request, response, 200, await manager.workspace.send(body));
          return;
        }
        if (path === `${PREFIX}/workspace/cancel`) {
          if (!ownerOnly(peer, request, response)) return;
          respond(request, response, 200, await manager.workspace.cancel(body));
          return;
        }
        if (path === `${PREFIX}/workspace/options`) {
          if (!ownerOnly(peer, request, response)) return;
          respond(request, response, 200, await manager.workspace.setOptions(body));
          return;
        }
        if (path === `${PREFIX}/workspace/close`) {
          if (!ownerOnly(peer, request, response)) return;
          respond(request, response, 200, await manager.workspace.close(body));
          return;
        }
        if (path === `${PREFIX}/dispatch`) {
          const principalKind = peer.principal && typeof peer.principal === 'object' ? peer.principal.kind : undefined;
          if (principalKind !== undefined && principalKind !== 'owner') {
            respond(request, response, 403, { ok: false, error: 'acp-agents/owner-only' });
            return;
          }
          const result = await manager.dispatch({
            agentId: body.agentId ?? body.agent,
            task: body.task,
            sessionId: body.sessionId,
          });
          respond(request, response, 200, { ok: true, ...result });
          return;
        }
        if (path === `${PREFIX}/detect`) {
          respond(request, response, 200, await manager.detectNow());
          return;
        }
        if (path === `${PREFIX}/registry/refresh`) {
          respond(request, response, 200, await manager.refreshRegistry());
          return;
        }
        respond(request, response, 404, { ok: false, error: 'acp-agents/not-found' });
      } catch (error) {
        respond(request, response, errorStatus(error), errorPayload(error));
      }
    },
  });

  ctx.effect(
    () => async () => {
      unloading = true;
      const logger = ctx.logger ?? console;
      const env = process.env;
      let pluginManager = null;
      try { pluginManager = typeof ctx.get === 'function' ? ctx.get('pluginManager') : null; } catch { pluginManager = null; }
      const captured = { agents: null, workspaceRegistry: null, sessions: null };
      try { captured.agents = typeof ctx.get === 'function' ? ctx.get('agents') : ctx.agents ?? null; } catch { /* context may already be disposing */ }
      try { captured.workspaceRegistry = typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : null; } catch { /* optional service */ }
      try { captured.sessions = ctx.sessions ?? null; } catch { /* context may already be disposing */ }
      const cleanupCtx = {
        agents: captured.agents,
        workspaceRegistry: captured.workspaceRegistry,
        sessions: captured.sessions,
        get(name) {
          if (name === 'agents') return captured.agents;
          if (name === 'workspaceRegistry') return captured.workspaceRegistry;
          return undefined;
        },
        emit(name, payload) {
          try { ctx.emit?.(name, payload); } catch { /* context may already be disposed */ }
        },
      };
      try {
        disposeRoute();
      } catch {
        /* ignore */
      }
      try { disposeIconDataRoute(); } catch { /* ignore */ }
      try { disposeStatusRoute(); } catch { /* ignore */ }
      try { disposeNewSessionIntentRoute(); } catch { /* ignore */ }
      try { disposePriorityImportRoute(); } catch { /* ignore */ }
      try { disposeFormsRoute(); } catch { /* ignore */ }
      try { disposeFormReplyRoute(); } catch { /* ignore */ }
      try { disposeFormCancelRoute(); } catch { /* ignore */ }
      try { formService?.stop(); } catch { /* ignore */ }
      stopServiceTimers();
      if (sessionListTimer !== null) { clearInterval(sessionListTimer); sessionListTimer = null }
      try { nativeShellJobs?.stop(); } catch { /* ignore */ }
      // Stop tombstone rewrites before mirror cleanup deletes session logs.
      try { catalogCleanup.dispose(); } catch { /* ignore */ }
      try { await mirrorWorker?.stopAndWait?.(); } catch { /* ignore */ }
      try { importQueue?.stop(); } catch { /* ignore */ }
      // Wait for an in-flight startup bootstrap before clearing derived data,
      // otherwise it could recreate mappings/sessions after cleanup.
      await initPromise;
      // bootstrap may have assigned and started the worker just before the
      // unloading flag became visible; stop it once more after init settles.
      try { mirrorWorker?.stop(); } catch { /* ignore */ }
      try { await importQueue?.drain?.(); } catch { /* ignore cancelled imports */ }
      try { await mirrorWorker?.drain?.(); } catch { /* ignore cancelled child imports */ }
      const packageName = 'dsh-opencode-native';
      try {
        if (isHostShuttingDown(ctx)) {
          traceImport(env, 'plugin.unload.host-shutdown-skip', {});
          logger.info?.('[opencode-native] host shutdown detected; keeping mirrored sessions and mappings');
          return;
        }
        const kind = await classifyBundleUnload(pluginManager, packageName);
        traceImport(env, 'plugin.unload.kind', { kind });
        if (kind === 'uninstall') {
          traceImport(env, 'plugin.unload.cleanup.start', { via: 'confirmed' });
          await withSessionMapLock(async () => {
            const cleanup = () => cleanupAllNativeMirrors({ ctx: cleanupCtx, env, logger, agentId: OPEN_CODE_AGENT_ID });
            if (mirrorWorker?.runCleanupEffect) await mirrorWorker.runCleanupEffect(cleanup);
            else await cleanup();
          });
          traceImport(env, 'plugin.unload.cleanup.done', { via: 'confirmed' });
          // Last step: the whole state directory goes with the uninstall.
          await removePluginStateDir({ env, logger });
        } else if (kind === 'temporary-disable' || kind === 'maybe-uninstall') {
          // Temporary disable: archive/hide mirrors without deleting native
          // logs, mappings, ACP records or OpenCode source sessions.
          await withSessionMapLock(() => hideAllNativeMirrors({ ctx: cleanupCtx, env, logger }));
          if (kind === 'maybe-uninstall' && pluginManager) {
            // removeBundle disposes the plugin before pnpm removes the package.
            // Record the intent persistently (it survives a host exit), then
            // confirm the package really disappears before clearing hidden data.
            try { await writeUninstallMarker(env); } catch { /* best effort */ }
            traceImport(env, 'plugin.unload.deferred.wait-start', {});
            void (async () => {
              try {
                if (await waitForBundleRemoval(pluginManager, packageName)) {
                  traceImport(env, 'plugin.unload.cleanup.start', { via: 'deferred' });
                  await withSessionMapLock(async () => {
                    const cleanup = () => cleanupAllNativeMirrors({ ctx: cleanupCtx, env, logger, agentId: OPEN_CODE_AGENT_ID });
                    if (mirrorWorker?.runCleanupEffect) await mirrorWorker.runCleanupEffect(cleanup);
                    else await cleanup();
                  });
                  await clearUninstallMarker(env);
                  traceImport(env, 'plugin.unload.cleanup.done', { via: 'deferred' });
                  await removePluginStateDir({ env, logger });
                } else {
                  // The package outlived the wait window: this was a disable.
                  await clearUninstallMarker(env);
                  traceImport(env, 'plugin.unload.deferred.disable-confirmed', {});
                }
              } catch (error) {
                traceImport(env, 'plugin.unload.cleanup.failed', { error: error instanceof Error ? error.message : String(error) });
                logger.warn?.(`[opencode-native] deferred uninstall cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
              }
            })().catch((error) => {
              logger.warn?.(`[opencode-native] deferred uninstall cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
            });
          }
        } else {
          // Unknown classification is not proof of uninstall. Keep mirrors to
          // avoid data loss or a full re-import on the next startup.
          traceImport(env, 'plugin.unload.unknown-skip', {});
        }
      } catch (error) {
        logger.warn?.(`[opencode-native] uninstall cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        await manager.dispose();
      }
    },
    'acp-agents: routes and runtime',
  );
}
