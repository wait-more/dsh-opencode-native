/* Shared OpenCode model-variant catalog.
 *
 * OpenCode models carry `variants` — named option combinations, mostly
 * reasoning-effort levels (none/low/medium/high/xhigh/max). This module
 * extracts the per-model effort list from OpenCode's /api/model catalog and
 * exposes it to:
 *   - the ACP chat provider's resolveModel, which declares `reasoning.efforts`
 *     so DSH's model picker shows an effort selector for OpenCode models;
 *   - the model/selection sync paths, which only carry a variant between
 *     OpenCode and DSH when the model's catalog positively declares it.
 *
 * The catalog is cached in memory and persisted under the plugin state
 * directory, so effort declarations survive DSH restarts and OpenCode
 * outages: a selection that was valid yesterday must not become an invalid
 * pending selection today. Every consumer treats "unknown" as "no variant" —
 * the catalog only ever adds effort metadata, never blocks a model call.
 *
 * Why validation matters: the OpenCode server accepts arbitrary variant
 * strings on POST /session/:id/model without checking them, and a model/
 * selection carrying an effort the model does not declare is rejected by
 * DSH's call validation. variantEffortForKey is the single gate both sides
 * use, so neither direction can forward an invalid effort.
 */

import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { readJsonFile, writeJsonFile } from '../acp/store.js';
import { dataDir } from './session-map.js';
import { readOpenCodeService, createOpenCodeClient } from './source.js';
import { traceImport } from './trace.js';

const CATALOG_FILE = 'model-variants.json';
const TTL_MS = 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 8_000;
const FAILED_RETRY_MS = 30_000;

// Module state is scoped to one state directory: switching envs (tests) drops
// the in-memory catalog instead of leaking one env's data into another.
let state = null; // { dir, byKey: Map|null, loadedAt, lastFailedAt }
let inflight = null;

export function variantCatalogPath(env = process.env) {
  return join(dataDir(env), CATALOG_FILE);
}

function currentState(env) {
  const dir = dataDir(env);
  if (state === null || state.dir !== dir) state = { dir, byKey: null, loadedAt: 0, lastFailedAt: 0 };
  return state;
}

/** Extract the effort list for one /api/model entry; null when it declares none. */
function effortsForModel(model) {
  if (!model || typeof model !== 'object' || !Array.isArray(model.variants)) return null;
  const efforts = [];
  const seen = new Set();
  for (const variant of model.variants) {
    const id = variant && typeof variant === 'object' && typeof variant.id === 'string' ? variant.id.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    efforts.push({ id, name: id });
  }
  return efforts.length > 0 ? efforts : null;
}

function buildCatalog(models) {
  const byKey = new Map();
  if (!Array.isArray(models)) return byKey;
  for (const model of models) {
    if (!model || typeof model !== 'object') continue;
    const id = typeof model.id === 'string' ? model.id.trim() : '';
    if (!id) continue;
    const providerID = typeof model.providerID === 'string' && model.providerID.trim().length > 0
      ? model.providerID.trim()
      : 'opencode';
    const efforts = effortsForModel(model);
    if (efforts === null) continue;
    byKey.set(`${providerID}/${id}`, { efforts });
  }
  return byKey;
}

function serializeCatalog(byKey, at) {
  return {
    version: 1,
    at,
    models: [...byKey.entries()].map(([key, value]) => ({ key, efforts: value.efforts })),
  };
}

function deserializeCatalog(raw) {
  if (raw === null || typeof raw !== 'object' || raw.version !== 1 || !Array.isArray(raw.models)) return null;
  const byKey = new Map();
  for (const entry of raw.models) {
    if (!entry || typeof entry !== 'object' || typeof entry.key !== 'string' || !Array.isArray(entry.efforts)) continue;
    const efforts = entry.efforts
      .filter((effort) => effort && typeof effort === 'object' && typeof effort.id === 'string' && effort.id.length > 0)
      .map((effort) => ({ id: effort.id, name: typeof effort.name === 'string' && effort.name.length > 0 ? effort.name : effort.id }));
    if (efforts.length === 0) continue;
    byKey.set(entry.key, { efforts });
  }
  return byKey;
}

/** Load the persisted catalog into memory when nothing is loaded for this env. */
export async function loadPersistedVariantCatalog(env = process.env) {
  const current = currentState(env);
  if (current.byKey !== null) return current.byKey;
  try {
    const raw = await readJsonFile(variantCatalogPath(env), null);
    const byKey = deserializeCatalog(raw);
    if (byKey !== null && raw !== null && typeof raw.at === 'number') {
      current.byKey = byKey;
      current.loadedAt = raw.at;
    }
  } catch { /* a corrupt or missing catalog simply means "no effort metadata" */ }
  return current.byKey;
}

/**
 * Replace the in-memory catalog with one built from a freshly read
 * /api/model payload and persist it. An empty payload never replaces a good
 * catalog (OpenCode serves nothing while booting). Returns the new map.
 */
export async function seedVariantCatalog(models, { env = process.env, persist = true, logger = console } = {}) {
  const current = currentState(env);
  if (!Array.isArray(models) || models.length === 0) return current.byKey;
  const byKey = buildCatalog(models);
  current.byKey = byKey;
  current.loadedAt = Date.now();
  current.lastFailedAt = 0;
  if (persist) {
    try {
      await mkdir(current.dir, { recursive: true });
      await writeJsonFile(variantCatalogPath(env), serializeCatalog(byKey, current.loadedAt));
    } catch (error) {
      logger.warn?.(`[opencode-native] variant catalog persist failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return byKey;
}

async function fetchVariantModels({ env, client, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const http = client ?? createOpenCodeClient(await readOpenCodeService(env));
    return await http.getModels({ signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Effort metadata for one DSH model value ("providerID/id"), or null when the
 * catalog does not know the model or declares no variants. Never throws: it
 * serves the persisted/in-memory catalog immediately and refreshes in the
 * background when stale, so a model picker or turn startup is never blocked
 * by a slow or down OpenCode service.
 */
export async function reasoningForModel(key, { env = process.env, client = null, logger = console, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  if (typeof key !== 'string' || key.length === 0) return null;
  const current = currentState(env);
  let byKey = await loadPersistedVariantCatalog(env);
  const stale = byKey === null || Date.now() - current.loadedAt >= TTL_MS;
  const mayRefresh = byKey !== null ? stale : Date.now() - current.lastFailedAt >= FAILED_RETRY_MS;
  if (stale && mayRefresh && inflight === null) {
    const startedAt = Date.now();
    inflight = (async () => {
      try {
        const models = await fetchVariantModels({ env, client, timeoutMs });
        if (!Array.isArray(models) || models.length === 0) return; // booting service: keep the current catalog
        const seeded = await seedVariantCatalog(models, { env, logger });
        traceImport(env, 'variants.refresh', { models: models.length, keyed: seeded === null ? 0 : seeded.size, ms: Date.now() - startedAt });
      } catch (error) {
        current.lastFailedAt = Date.now();
        traceImport(env, 'variants.refresh.failed', { error: error instanceof Error ? error.message : String(error) });
      }
    })().finally(() => { inflight = null; });
  }
  if (byKey === null && inflight !== null) {
    await inflight.catch(() => { /* failures are recorded above */ });
    byKey = current.byKey;
  }
  const hit = byKey instanceof Map ? byKey.get(key) : null;
  return hit == null ? null : { efforts: hit.efforts.map((effort) => ({ ...effort })) };
}

/**
 * Validation gate: the variant is echoed only when the catalog positively
 * declares it for this exact model key. An unknown model or an undeclared
 * variant resolves to null, so no consumer can forward a variant OpenCode
 * would not honour. Synchronous and side-effect-free apart from warming the
 * persisted catalog once when memory is empty.
 */
export function variantEffortForKey(key, variant, env = process.env) {
  if (typeof variant !== 'string' || typeof key !== 'string' || key.length === 0) return null;
  const trimmed = variant.trim();
  if (trimmed.length === 0) return null;
  const current = currentState(env);
  if (current.byKey === null) {
    void loadPersistedVariantCatalog(env).catch(() => { /* warm-up only; this call stays fail-safe */ });
    return null;
  }
  const hit = current.byKey.get(key);
  if (hit === undefined) return null;
  return hit.efforts.some((effort) => effort.id === trimmed) ? trimmed : null;
}
