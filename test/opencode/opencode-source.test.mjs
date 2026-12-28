import test from 'node:test'
import assert from 'node:assert/strict'
import { createOpenCodeClient } from '../../src/opencode/source.js'

// Transport-level checks: the fake fetch captures the exact request body so a
// field dropped on the wire (e.g. the reasoning variant) cannot hide behind a
// fake client that records arguments instead.
const okResponse = { ok: true, status: 200, async text() { return '{}' } }

function recordingClient(calls) {
  return createOpenCodeClient({ url: 'http://127.0.0.1:9', password: 'p' }, {
    fetch: async (url, init) => {
      calls.push({ url, body: init.body === undefined ? null : JSON.parse(init.body) })
      return okResponse
    },
  })
}

test('setSessionModel forwards the variant so OpenCode does not reset it to default', async () => {
  const calls = []
  const client = recordingClient(calls)
  await client.setSessionModel('ses_x', { providerID: 'a-self', id: 'Qwen4-35B-A3B', variant: 'high' })
  assert.equal(calls.length, 1)
  assert.ok(calls[0].url.endsWith('/api/session/ses_x/model'), 'posts to the session model route')
  assert.deepEqual(
    calls[0].body,
    { model: { providerID: 'a-self', id: 'Qwen4-35B-A3B', variant: 'high' } },
    'the variant rides along; a variant-less POST resets the session variant to default',
  )
})

test('setSessionModel omits a missing or empty variant', async () => {
  const calls = []
  const client = recordingClient(calls)
  await client.setSessionModel('ses_x', { providerID: 'opencode', id: 'flint-v1.1-free' })
  assert.deepEqual(calls[0].body, { model: { providerID: 'opencode', id: 'flint-v1.1-free' } })
  await client.setSessionModel('ses_x', { providerID: 'opencode', id: 'm', variant: '' })
  assert.deepEqual(calls[1].body, { model: { providerID: 'opencode', id: 'm' } }, 'an empty variant is omitted')
  await client.setSessionModel('ses_x', { providerID: 'opencode', id: 'm', variant: 42 })
  assert.deepEqual(calls[2].body, { model: { providerID: 'opencode', id: 'm' } }, 'a non-string variant is omitted')
})