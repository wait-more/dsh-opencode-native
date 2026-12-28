import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMirrorWorker, catalogFingerprint } from '../../src/opencode/mirror-worker.js'

const modelsA = [
  { providerID: 'openrouter', id: 'x/y', name: 'X Y', type: 'chat', enabled: true, status: 'active' },
  { providerID: 'opencode', id: 'mimo', name: 'Mimo', type: 'chat', enabled: true, status: 'active' },
]
const modelsB = [
  { providerID: 'openrouter', id: 'x/y', name: 'X Y', type: 'chat', enabled: true, status: 'active' },
  { providerID: 'opencode', id: 'mimo', name: 'Mimo 2', type: 'chat', enabled: true, status: 'active' },
  { providerID: 'newp', id: 'fresh', name: 'Fresh', type: 'chat', enabled: true, status: 'active' },
]

// --- pure fingerprint ---

test('catalogFingerprint is order-stable and sensitive to picker-relevant fields', () => {
  const reversed = [modelsA[1], modelsA[0]]
  assert.equal(catalogFingerprint(modelsA), catalogFingerprint(reversed), 'input order does not matter')
  assert.notEqual(
    catalogFingerprint(modelsA),
    catalogFingerprint([...reversed, { providerID: 'p', id: 'q', name: 'Q', type: 'chat', enabled: true, status: 'active' }]),
    'an added model changes it',
  )
  assert.notEqual(catalogFingerprint(modelsA), catalogFingerprint(modelsA.map((m, i) => (i === 0 ? { ...m, name: 'Renamed' } : m))), 'a rename changes it')
  assert.notEqual(catalogFingerprint(modelsA), catalogFingerprint(modelsA.map((m) => ({ ...m, enabled: false }))), 'the enabled flag changes it')
  assert.notEqual(catalogFingerprint(modelsA), catalogFingerprint(modelsA.map((m) => ({ ...m, status: 'idle' }))), 'the status changes it')
  assert.notEqual(catalogFingerprint(modelsA), catalogFingerprint(modelsA.map((m) => ({ ...m, type: 'embedding' }))), 'the type changes it')
  assert.equal(
    catalogFingerprint(modelsA),
    catalogFingerprint(modelsA.map((m) => ({ ...m, cost: 1, limit: { x: 1 }, settings: { k: 'v' }, headers: { h: 1 }, variants: ['a'] }))),
    'volatile metadata is not a catalog change',
  )
  assert.equal(catalogFingerprint([]), '')
  assert.equal(catalogFingerprint(null), '')
  assert.equal(catalogFingerprint([null, { id: '' }, { providerID: 'p' }]), '', 'entries without an id are skipped')
})

test('variant ids drive the effort selector and change the fingerprint', () => {
  const withVariants = modelsA.map((m, i) => (i === 1 ? { ...m, variants: [{ id: 'high', settings: { reasoning: { effort: 'high' } } }] } : m))
  assert.notEqual(catalogFingerprint(modelsA), catalogFingerprint(withVariants), 'adding a variant to a model changes it')
  const twoVariants = modelsA.map((m, i) => (i === 1 ? { ...m, variants: [{ id: 'low' }, { id: 'high' }] } : m))
  assert.notEqual(catalogFingerprint(withVariants), catalogFingerprint(twoVariants), 'a variant list change changes it')
  const otherDefault = modelsA.map((m, i) => (i === 1 ? { ...m, variants: [{ id: 'high' }], experimental: { defaultVariant: 'low' } } : m))
  const thisDefault = modelsA.map((m, i) => (i === 1 ? { ...m, variants: [{ id: 'high' }], experimental: { defaultVariant: 'high' } } : m))
  assert.notEqual(catalogFingerprint(otherDefault), catalogFingerprint(thisDefault), 'the default variant changes it')
  assert.equal(
    catalogFingerprint(modelsA),
    catalogFingerprint(modelsA.map((m) => ({ ...m, variants: ['a', 'b'] }))),
    'non-object variant entries are still ignored',
  )
})

// --- worker integration harness ---

async function waitFor(check, deadlineMs = 3000) {
  const deadline = Date.now() + deadlineMs
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await new Promise((r) => setTimeout(r, 10))
  }
  return null
}

async function withCatalogWorker(t, { initialModels = [], onCatalogChanged = null, catalogCheckIntervalMs = 100000, client = {} } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-catalog-'))
  const env = { ...process.env, DSH_HOME: dir }
  // traceImport is opt-in via the sentinel file; enable it so the watcher's
  // catalog.baseline / catalog.changed traces serve as the tests' readiness signal.
  mkdirSync(join(dir, 'opencode-native'), { recursive: true })
  writeFileSync(join(dir, 'opencode-native', 'import-trace.on'), '')
  let catalog = initialModels
  const calls = []
  const observer = onCatalogChanged ?? ((fingerprint) => calls.push(fingerprint))
  const queue = []
  let notify = null
  const push = (event) => { queue.push(event); if (notify) { const fn = notify; notify = null; fn() } }
  async function* eventSource({ signal } = {}) {
    for (;;) {
      if (signal?.aborted) return
      while (queue.length === 0) {
        if (signal?.aborted) return
        await new Promise((resolve) => {
          notify = resolve
          signal?.addEventListener?.('abort', () => { if (notify === resolve) notify = null; resolve() }, { once: true })
        })
        notify = null
      }
      yield queue.shift()
    }
  }
  const worker = createMirrorWorker({
    ctx: { logger: { info() {}, warn() {} }, sessions: { get: () => undefined } },
    env,
    client: { async getModels() { return catalog }, ...client },
    eventSource,
    intervalMs: 100000,
    eventSyncDebounceMs: 5,
    eventRetryMs: 50,
    catalogCheckIntervalMs,
    onCatalogChanged: observer,
  })
  t.after(async () => {
    await worker.stopAndWait().catch(() => {})
    await rm(dir, { recursive: true, force: true })
  })
  worker.start()
  const traceHas = async (needle) => {
    try {
      const text = await readFile(join(dir, 'opencode-native', 'import-trace.log'), 'utf8')
      return text.includes(needle)
    } catch { return false }
  }
  return { worker, env, push, calls, traceHas, setModels: (next) => { catalog = next }, hint: () => push({ type: 'config.updated' }) }
}

// --- baseline and change detection ---

test('the first catalog check establishes a baseline without invoking the observer', async (t) => {
  const h = await withCatalogWorker(t, { initialModels: modelsA })
  h.hint()
  assert.ok(await waitFor(() => h.traceHas('catalog.baseline')), 'baseline traced')
  assert.equal(h.calls.length, 0, 'a baseline is not a change')
  h.hint()
  await new Promise((r) => setTimeout(r, 120))
  assert.equal(h.calls.length, 0, 'an identical catalog stays quiet')
})

test('a catalog mutation fires the observer once with the new fingerprint', async (t) => {
  const h = await withCatalogWorker(t, { initialModels: modelsA })
  h.hint()
  await waitFor(() => h.traceHas('catalog.baseline'))
  h.setModels(modelsB)
  h.hint()
  const fired = await waitFor(() => (h.calls.length === 1 ? h.calls[0] : null))
  assert.equal(fired, catalogFingerprint(modelsB), 'the observer receives the new fingerprint')
  h.hint()
  await new Promise((r) => setTimeout(r, 120))
  assert.equal(h.calls.length, 1, 'the same catalog does not fire twice')
})

test('model.updated and provider.updated hints also nudge the catalog check', async (t) => {
  const h = await withCatalogWorker(t, { initialModels: modelsA })
  h.push({ type: 'model.updated' })
  await waitFor(() => h.traceHas('catalog.baseline'))
  h.setModels(modelsB)
  h.push({ type: 'provider.updated' })
  const fired = await waitFor(() => (h.calls.length === 1 ? h.calls[0] : null))
  assert.equal(fired, catalogFingerprint(modelsB))
})

test('the periodic catalog timer detects mutations without event hints', async (t) => {
  const h = await withCatalogWorker(t, { initialModels: modelsA, catalogCheckIntervalMs: 30 })
  assert.ok(await waitFor(() => h.traceHas('catalog.baseline')), 'timer establishes the baseline')
  h.setModels(modelsB)
  const fired = await waitFor(() => (h.calls.length === 1 ? h.calls[0] : null))
  assert.equal(fired, catalogFingerprint(modelsB), 'timer-driven detection works')
})

// --- robustness ---

test('a throwing catalog observer is contained and the worker keeps running', async (t) => {
  const seen = []
  const h = await withCatalogWorker(t, {
    initialModels: modelsA,
    onCatalogChanged: (fingerprint) => { seen.push(fingerprint); if (seen.length === 1) throw new Error('observer boom') },
  })
  h.hint()
  await waitFor(() => h.traceHas('catalog.baseline'))
  h.setModels(modelsB)
  h.hint()
  const fired = await waitFor(() => (seen.length === 1 ? seen[0] : null))
  assert.equal(fired, catalogFingerprint(modelsB), 'the observer was invoked despite being fatal once')
  assert.ok(await h.traceHas('catalog.changed'))
  h.hint()
  await new Promise((r) => setTimeout(r, 120))
  assert.equal(seen.length, 1, 'the worker survived and stays deduplicated')
})

test('a client without getModels never crashes the catalog watcher', async (t) => {
  const h = await withCatalogWorker(t, { initialModels: modelsA, client: { getModels: undefined } })
  h.hint()
  h.hint()
  await new Promise((r) => setTimeout(r, 150))
  assert.equal(h.calls.length, 0)
  assert.ok(!(await h.traceHas('catalog.baseline')), 'no baseline without a catalog source')
})

test('an empty catalog is neither a baseline nor a change', async (t) => {
  const h = await withCatalogWorker(t, { initialModels: [] })
  h.hint()
  await new Promise((r) => setTimeout(r, 120))
  assert.equal(h.calls.length, 0)
  assert.ok(!(await h.traceHas('catalog.baseline')), 'an empty catalog establishes nothing')
  h.setModels(modelsA)
  h.hint()
  assert.ok(await waitFor(() => h.traceHas('catalog.baseline')), 'the first non-empty catalog baselines')
  h.setModels(modelsB)
  h.hint()
  const fired = await waitFor(() => (h.calls.length === 1 ? h.calls[0] : null))
  assert.equal(fired, catalogFingerprint(modelsB))
})
