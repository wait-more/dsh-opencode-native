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
import { bootstrapOpenCodeNative, ensureOpenCodeAgent } from './opencode/bootstrap.js';
import { readOpenCodeService, createOpenCodeClient } from './opencode/source.js';
import { createMirrorWorker } from './opencode/mirror-worker.js';
import { loadSessionMap } from './opencode/session-map.js';
import { setNewSessionIntent } from './opencode/new-session.js';
import { cleanupAllNativeMirrors, hideAllNativeMirrors } from './opencode/deletion.js';
import { classifyBundleUnload, waitForBundleRemoval } from './opencode/unload.js';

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

export function apply(ctx) {
  const manager = createAcpManager(ctx);
  let mirrorWorker = null;
  let unloading = false;
  let initPromise = Promise.resolve(null);

  initPromise = (async () => {
    // 1) The fork's ACP route must know its OpenCode agent before ACP reads
    //    its config/session maps.
    await ensureOpenCodeAgent();
    await manager.start();
    // 2) Take over existing OpenCode sessions in the background. Each finished
    //    session persists its native DSH materialization + ACP resume record.
    const parsedLimit = Number.parseInt(process.env.DSH_OPENCODE_NATIVE_BOOTSTRAP_LIMIT ?? '', 10);
    // Default: materialize every discovered OpenCode root. An explicit env
    // limit remains available for staged rollout/troubleshooting.
    const limit = Number.isInteger(parsedLimit) && parsedLimit >= 0 ? parsedLimit : 0;
    const rolloutOnly = process.env.DSH_OPENCODE_NATIVE_ONLY
      ? process.env.DSH_OPENCODE_NATIVE_ONLY.split(',').map((s) => s.trim()).filter(Boolean)
      : [];
    const result = await bootstrapOpenCodeNative(ctx, {
      ...(limit === 0 ? {} : { limit }),
      ...(rolloutOnly.length > 0 ? { only: rolloutOnly } : {}),
    });
    // Uninstalling while this bootstrap is still running must not leave a
    // half-populated mapping behind after cleanup clears the derived sessions.
    if (unloading) return null;
    ctx.logger?.info?.(`[opencode-native] bootstrap discovered=${result.results.discovered} materialized=${result.results.materialized} reused=${result.results.reused} failed=${result.results.failed} deferred=${result.results.deferred}`);
    const client = createOpenCodeClient(await readOpenCodeService());
    mirrorWorker = createMirrorWorker({ ctx, client, intervalMs: 1500 });
    mirrorWorker.start();
  })().catch((error) => {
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
        const sessionIds = [...map.values()]
          .filter((entry) => entry && entry.status === 'active' && !entry.mirrorHidden)
          .map((entry) => entry.dshSessionId)
          .filter((id) => typeof id === 'string' && id.length > 0);
        respond(request, response, 200, { ok: true, sessionIds });
      } catch {
        respond(request, response, 500, { ok: false, error: 'session-map-unavailable' });
      }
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
      try {
        disposeRoute();
      } catch {
        /* ignore */
      }
      try { disposeIconDataRoute(); } catch { /* ignore */ }
      try { disposeNewSessionIntentRoute(); } catch { /* ignore */ }
      try { mirrorWorker?.stop(); } catch { /* ignore */ }
      // Wait for an in-flight startup bootstrap before clearing derived data,
      // otherwise it could recreate mappings/sessions after cleanup.
      await initPromise;
      const logger = ctx.logger ?? console;
      const env = process.env;
      const packageName = 'dsh-opencode-native';
      let pluginManager = null;
      try { pluginManager = typeof ctx.get === 'function' ? ctx.get('pluginManager') : null; } catch { pluginManager = null; }
      const cleanupCtx = {
        agents: ctx.get('agents'),
        workspaceRegistry: ctx.get('workspaceRegistry'),
        sessions: ctx.sessions,
        get(name) {
          if (name === 'agents') return this.agents;
          if (name === 'workspaceRegistry') return this.workspaceRegistry;
          return undefined;
        },
        emit(name, payload) {
          try { ctx.emit?.(name, payload); } catch { /* context may already be disposed */ }
        },
      };
      try {
        const kind = await classifyBundleUnload(pluginManager, packageName);
        if (kind === 'uninstall' || kind === 'unknown') {
          await cleanupAllNativeMirrors({ ctx: cleanupCtx, env, logger });
        } else {
          // Temporary disable: archive/hide mirrors without deleting native
          // logs, mappings, ACP records or OpenCode source sessions.
          await hideAllNativeMirrors({ ctx: cleanupCtx, env, logger });
          if (kind === 'maybe-uninstall' && pluginManager) {
            // removeBundle disposes the plugin before pnpm removes the package.
            // Confirm the package really disappears before clearing hidden data.
            void (async () => {
              if (await waitForBundleRemoval(pluginManager, packageName)) {
                await cleanupAllNativeMirrors({ ctx: cleanupCtx, env, logger });
              }
            })().catch((error) => {
              logger.warn?.(`[opencode-native] deferred uninstall cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
            });
          }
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
