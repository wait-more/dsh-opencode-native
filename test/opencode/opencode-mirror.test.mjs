import test from 'node:test'
import assert from 'node:assert/strict'
import { advanceCursor, canMirrorExternally, isSettledExternalMessage, newMessagesAfterCursor } from '../../src/opencode/mirror.js'

test('newMessagesAfterCursor returns chronological messages newer than cursor', () => {
  const newestFirst = [{ id: 'm3' }, { id: 'm2' }, { id: 'm1' }, { id: 'm0' }]
  assert.deepEqual(newMessagesAfterCursor(newestFirst, 'm1').map((m) => m.id), ['m2', 'm3'])
  assert.equal(newMessagesAfterCursor(newestFirst, 'gone'), null)
  assert.deepEqual(newMessagesAfterCursor(newestFirst, null).map((m) => m.id), ['m0', 'm1', 'm2', 'm3'])
})

test('advanceCursor consumes a complete turn and holds the next streaming turn', () => {
  const newestFirst = [
    { id: 'm5', type: 'assistant', time: { created: 50 } }, // still streaming
    { id: 'm4', type: 'user', time: { created: 40 } },
    { id: 'm3', type: 'idle', time: { created: 30 } },
    { id: 'm2', type: 'assistant', time: { created: 20, completed: 21 }, finish: 'stop' },
    { id: 'm1', type: 'user', time: { created: 10 } },
    { id: 'm0', type: 'idle' },
  ]
  const out = advanceCursor(newestFirst, 'm0')
  assert.deepEqual(out.messages.map((m) => m.id), ['m1', 'm2', 'm3'])
  assert.equal(out.cursor, 'm3')
  assert.equal(out.complete, false)
  assert.equal(out.lastMirroredAt, 30)
})

test('advanceCursor holds an entire in-progress turn instead of writing user-only fragments', () => {
  const newestFirst = [
    { id: 'm3', type: 'assistant', time: { created: 30 } }, // streaming
    { id: 'm2', type: 'assistant', time: { created: 20, completed: 21 }, finish: 'tool-calls' },
    { id: 'm1', type: 'user', time: { created: 10 } },
  ]
  const out = advanceCursor(newestFirst, null)
  assert.deepEqual(out.messages, [])
  assert.equal(out.cursor, null)
  assert.equal(out.complete, false)
})

test('advanceCursor consumes multiple complete turns in one batch', () => {
  const newestFirst = [
    { id: 'm6', type: 'idle', time: { created: 60 } },
    { id: 'm5', type: 'assistant', time: { created: 50, completed: 51 }, finish: 'stop' },
    { id: 'm4', type: 'user', time: { created: 40 } },
    { id: 'm3', type: 'idle', time: { created: 30 } },
    { id: 'm2', type: 'assistant', time: { created: 20, completed: 21 }, finish: 'stop' },
    { id: 'm1', type: 'user', time: { created: 10 } },
  ]
  const out = advanceCursor(newestFirst, null)
  assert.deepEqual(out.messages.map((m) => m.id), ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'])
  assert.equal(out.cursor, 'm6')
  assert.equal(out.complete, true)
})

test('settled rules cover user, completed assistant, error assistant and idle', () => {
  assert.equal(isSettledExternalMessage({ type: 'user' }), true)
  assert.equal(isSettledExternalMessage({ type: 'assistant', time: { created: 1 } }), false)
  assert.equal(isSettledExternalMessage({ type: 'assistant', time: { created: 1 }, finish: 'error' }), true)
  assert.equal(isSettledExternalMessage({ type: 'idle' }), true)
  assert.equal(isSettledExternalMessage({ type: 'synthetic' }), true)
  assert.equal(isSettledExternalMessage({ type: 'model-switched' }), true)
  assert.equal(isSettledExternalMessage({ type: 'system' }), true)
  assert.equal(isSettledExternalMessage({ type: 'compaction' }), true)
})

test('compaction metadata cannot block the cursor and the full turn mirrors to the next idle', () => {
  const newestFirst = [
    { id: 'idle2', type: 'idle', time: { created: 90 } },
    { id: 'a-stop', type: 'assistant', finish: 'stop', time: { created: 80, completed: 85 } },
    { id: 'a-tool', type: 'assistant', finish: 'tool-calls', time: { created: 70, completed: 75 } },
    { id: 'comp', type: 'compaction', time: { created: 60 } },
    { id: 'u1', type: 'user', time: { created: 50 } },
    { id: 'ms', type: 'model-switched', time: { created: 40 } },
    { id: 'idle1', type: 'idle', time: { created: 30 } },
  ]
  const out = advanceCursor(newestFirst, 'idle1')
  assert.deepEqual(out.messages.map((m) => m.id), ['ms', 'u1', 'comp', 'a-tool', 'a-stop', 'idle2'])
  assert.equal(out.cursor, 'idle2')
  assert.equal(out.complete, true)
  assert.equal(out.lastMirroredAt, 90)
})

test('system metadata after the cursor cannot block assistant mirroring', () => {
  const newestFirst = [
    { id: 'idle2', type: 'idle', time: { created: 40 } },
    { id: 'a2', type: 'assistant', finish: 'stop', time: { created: 35, completed: 39 } },
    { id: 'sys', type: 'system', time: { created: 30 } },
    { id: 'idle1', type: 'idle', time: { created: 20 } },
  ]
  assert.deepEqual(advanceCursor(newestFirst, 'idle1').messages.map((m) => m.id), ['sys', 'a2', 'idle2'])
})

test('advanceCursor does not let model-switched metadata block or split a live turn', () => {
  const newestFirst = [
    { id: 'a1', type: 'assistant', time: { created: 30 } }, // streaming
    { id: 'u1', type: 'user', time: { created: 20 } },
    { id: 'meta', type: 'model-switched', time: { created: 10 } },
  ]
  const out = advanceCursor(newestFirst, null)
  assert.deepEqual(out.messages, [])
  assert.equal(out.cursor, null)
  assert.equal(out.complete, false)
})

test('external mirror is blocked during a DSH-originated ACP turn or running DSH agent', () => {
  assert.equal(canMirrorExternally({ agentPhase: 'idle', dshSessionLive: true, activeAcpTurn: false }), true)
  assert.equal(canMirrorExternally({ agentPhase: 'idle', dshSessionLive: false, activeAcpTurn: false }), true)
  assert.equal(canMirrorExternally({ agentPhase: 'running', dshSessionLive: true, activeAcpTurn: false }), false)
  assert.equal(canMirrorExternally({ agentPhase: 'idle', dshSessionLive: true, activeAcpTurn: true }), false)
})
