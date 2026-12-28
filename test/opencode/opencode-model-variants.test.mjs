import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  seedVariantCatalog,
  reasoningForModel,
  variantEffortForKey,
  variantCatalogPath,
} from '../../src/opencode/model-variants.js'

const MODELS = [
  {
    providerID: 'opencode', id: 'mimo',
    variants: [
      { id: 'low', settings: { reasoning: { effort: 'low' } } },
      { id: 'high', settings: { reasoning: { effort: 'high' } } },
    ],
  },
  { providerID: 'openrouter', id: 'x/y', variants: [{ id: 'none' }, { id: 'max' }], experimental: { defaultVariant: 'max' } },
  { providerID: 'opencode', id: 'plain' },
  { id: 'novendor', variants: [{ id: 'high' }] },
]

async function withEnv(t) {
  const dir = await mkdtemp(join(tmpdir(), 'oc-native-variants-'))
  const env = { DSH_HOME: dir }
  t.after(async () => { await rm(dir, { recursive: true, force: true }) })
  return env
}

test('extracts per-model efforts and validates strictly against the catalog', async (t) => {
  const env = await withEnv(t)
  await seedVariantCatalog(MODELS, { env, persist: false })
  assert.equal(variantEffortForKey('opencode/mimo', 'high', env), 'high')
  assert.equal(variantEffortForKey('opencode/mimo', ' low ', env), 'low', 'variants trim')
  assert.equal(variantEffortForKey('opencode/mimo', 'bogus', env), null, 'undeclared effort is rejected')
  assert.equal(variantEffortForKey('opencode/plain', 'high', env), null, 'a model without variants is not keyed')
  assert.equal(variantEffortForKey('openrouter/x/y', 'max', env), 'max', 'double-slash ids key verbatim')
  assert.equal(variantEffortForKey('opencode/novendor', 'high', env), 'high', 'missing providerID defaults to opencode')
  assert.equal(variantEffortForKey('opencode/mimo', null, env), null)
  assert.equal(variantEffortForKey('opencode/mimo', '', env), null)
  assert.equal(variantEffortForKey('', 'high', env), null)
})

test('an empty or malformed payload never replaces a good catalog', async (t) => {
  const env = await withEnv(t)
  const seeded = await seedVariantCatalog(MODELS, { env, persist: false })
  assert.equal(seeded.size, 3, 'only variant-declaring models are keyed')
  const afterEmpty = await seedVariantCatalog([], { env, persist: false })
  assert.equal(afterEmpty, seeded, 'an empty payload keeps the current catalog')
  const afterNull = await seedVariantCatalog(null, { env, persist: false })
  assert.equal(afterNull, seeded, 'a null payload keeps the current catalog')
  assert.equal(variantEffortForKey('opencode/mimo', 'high', env), 'high')
})

test('persists the catalog to the state directory and reloads it when memory is empty', async (t) => {
  const env = await withEnv(t)
  await seedVariantCatalog(MODELS, { env, persist: true, logger: { warn() {} } })
  const raw = JSON.parse(await (await import('node:fs/promises')).readFile(variantCatalogPath(env), 'utf8'))
  assert.equal(raw.version, 1)
  const keyed = raw.models.map((entry) => entry.key).sort()
  assert.deepEqual(keyed, ['opencode/mimo', 'opencode/novendor', 'openrouter/x/y'])
  const mimo = raw.models.find((entry) => entry.key === 'opencode/mimo')
  assert.deepEqual(mimo.efforts, [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }])

  // A second env whose directory already holds a (stale) persisted catalog
  // serves it even while the refresh fetch fails — declarations survive an
  // OpenCode outage instead of silently invalidating existing selections.
  const served = await withEnv(t)
  await mkdir(dirname(variantCatalogPath(served)), { recursive: true })
  await writeFile(variantCatalogPath(served), JSON.stringify({
    version: 1,
    at: Date.now() - 10 * 60 * 1000,
    models: [{ key: 'opencode/mimo', efforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }] }],
  }))
  const failingClient = { async getModels() { throw new Error('service down') } }
  const reasoning = await reasoningForModel('opencode/mimo', { env: served, client: failingClient, logger: { warn() {} } })
  assert.deepEqual(reasoning?.efforts, [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }])

  // A corrupt catalog file degrades to "no effort metadata", never a crash.
  const corrupt = await withEnv(t)
  await mkdir(dirname(variantCatalogPath(corrupt)), { recursive: true })
  await writeFile(variantCatalogPath(corrupt), 'not json{')
  assert.equal(await reasoningForModel('opencode/mimo', { env: corrupt, client: failingClient, logger: { warn() {} } }), null)
})

test('reasoningForModel fetches through the injected client and serves the result', async (t) => {
  const env = await withEnv(t)
  const client = { async getModels() { return MODELS } }
  const reasoning = await reasoningForModel('opencode/mimo', { env, client, logger: { warn() {} } })
  assert.deepEqual(reasoning, { efforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }] })
  const openrouter = await reasoningForModel('openrouter/x/y', { env, client, logger: { warn() {} } })
  assert.deepEqual(openrouter?.efforts, [{ id: 'none', name: 'none' }, { id: 'max', name: 'max' }])
  assert.equal(await reasoningForModel('opencode/unknown', { env, client, logger: { warn() {} } }), null)
  assert.equal(await reasoningForModel('', { env, client, logger: { warn() {} } }), null)
})

test('a cold catalog fails safe: no efforts, no throw', async (t) => {
  const env = await withEnv(t)
  assert.equal(variantEffortForKey('opencode/mimo', 'high', env), null, 'unknown state never validates an effort')
  const failingClient = { async getModels() { throw new Error('service down') } }
  assert.equal(await reasoningForModel('opencode/mimo', { env, client: failingClient, logger: { warn() {} } }), null)
})
