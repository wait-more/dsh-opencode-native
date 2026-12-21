import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createFormService, normalizeFormInfo, unsupportedFormReason, validateFormAnswer,
  FormServiceError, FormValidationError,
} from '../../src/opencode/forms.js'
import { createOpenCodeClient } from '../../src/opencode/source.js'
import { formToNativeQuestions, nativeAnswerToForm, isNativeAnswerSkipped } from '../../src/opencode/native-questions.js'

const questionForm = normalizeFormInfo({
  id: 'frm_2984cf9ee001nFbYU3W4eMPwCt',
  sessionID: 'ses_ef8fab76affevcS9ghxgGNedyg',
  title: 'Questions',
  metadata: { kind: 'question', tool: { id: 'call_08e6fb3b9ada03d909aaec0f' } },
  fields: [{
    key: 'q0', title: 'B3 火堆问题', description: 'B3 的火堆要不要修掉？', type: 'string',
    options: [
      { value: '改提示词并重出（推荐）', label: '改提示词并重出（推荐）', description: '重出 B3' },
      { value: '保持这版', label: '保持这版', description: '保留现在这版' },
    ],
    custom: true,
  }],
})

test('real OpenCode Questions form normalizes and accepts an option or custom string', () => {
  assert.equal(questionForm.id, 'frm_2984cf9ee001nFbYU3W4eMPwCt')
  assert.equal(questionForm.fields[0].custom, true)
  assert.deepEqual(validateFormAnswer(questionForm, { q0: '保持这版' }), { q0: '保持这版' })
  assert.deepEqual(validateFormAnswer(questionForm, { q0: '先保留，稍后再改' }), { q0: '先保留，稍后再改' })
  assert.deepEqual(validateFormAnswer(questionForm, {}), {})
})

test('required, string constraints, numbers, booleans, multiselect and conditional fields are validated', () => {
  const form = normalizeFormInfo({
    id: 'frm_validation', sessionID: 'ses_validation', title: 'Validation',
    fields: [
      { key: 'name', title: '名称', type: 'string', required: true, minLength: 2, maxLength: 8, pattern: '^[a-z]+$' },
      { key: 'count', title: '数量', type: 'integer', minimum: 1, maximum: 5 },
      { key: 'ratio', title: '比例', type: 'number', minimum: 0, maximum: 1 },
      { key: 'confirm', title: '确认', type: 'boolean', default: false },
      { key: 'tags', title: '标签', type: 'multiselect', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }], minItems: 1 },
      { key: 'mode', title: '模式', type: 'string', default: 'one', options: [{ value: 'one', label: 'One' }, { value: 'two', label: 'Two' }] },
      { key: 'details', title: '详情', type: 'string', required: true, when: [{ key: 'mode', op: 'eq', value: 'two' }] },
    ],
  })
  assert.throws(() => validateFormAnswer(form, {}), FormValidationError)
  assert.throws(() => validateFormAnswer(form, { name: 'a', count: 2, tags: ['a'], details: 'x' }), /至少需要 2/)
  assert.throws(() => validateFormAnswer(form, { name: 'abc', count: 2, tags: ['a'], mode: 'bad' }), /不是可选答案/)
  assert.deepEqual(validateFormAnswer(form, { name: 'abc', count: '2', ratio: '0.5', confirm: true, tags: ['a'], mode: 'one' }), {
    name: 'abc', count: 2, ratio: 0.5, confirm: true, tags: ['a'], mode: 'one',
  })
  assert.throws(() => validateFormAnswer(form, { name: 'abc', count: 2.5, tags: ['a'] }), /必须是整数/)
  assert.throws(() => validateFormAnswer(form, { name: 'abc', count: 9, tags: ['a'] }), /不能大于 5/)
  assert.throws(() => validateFormAnswer(form, { name: 'abc', count: 2, tags: [] }), /至少选择 1 项/)
  assert.throws(() => validateFormAnswer(form, { name: 'abc', count: 2, tags: ['a'], mode: 'two' }), /请回答「详情」/)
  assert.deepEqual(validateFormAnswer(form, { name: 'abc', count: 2, tags: ['a'], mode: 'two', details: 'hello' }).details, 'hello')
  const external = normalizeFormInfo({ id: 'frm_ext', sessionID: 's', title: 'Ext', fields: [{ key: 'oauth', type: 'external', url: 'https://example.test' }] })
  assert.match(unsupportedFormReason(external), /外部表单组件/)
  assert.throws(() => validateFormAnswer(external, {}), /外部表单/)
})

test('form service reconciles directory-scoped forms, enriches session title, and replies with validated answer', async () => {
  const calls = []
  let active = true
  const directories = []
  const client = {
    async listForms({ directory = null } = {}) {
      directories.push(directory)
      return directory === '\\\\server\\share\\project' && active ? [questionForm] : []
    },
    async replyForm(sessionID, formID, answer) { calls.push({ kind: 'reply', sessionID, formID, answer }); active = false },
    async cancelForm(sessionID, formID, options) { calls.push({ kind: 'cancel', sessionID, formID, ...options }) },
  }
  const service = createFormService({
    client, env: {}, logger: { warn() {} },
    loadMap: async () => new Map([[questionForm.sessionID, { openCodeSessionId: questionForm.sessionID, dshSessionId: 'dsh-1', title: '带爹修仙-会话2', cwd: '\\\\server\\share\\project' }]]),
  })
  await service.reconcile()
  assert.ok(directories.includes('\\\\server\\share\\project'))
  const snapshot = await service.snapshot()
  assert.equal(snapshot.length, 1)
  assert.equal(snapshot[0].sessionTitle, '带爹修仙-会话2')
  assert.equal(snapshot[0].dshSessionId, 'dsh-1')
  const result = await service.reply(questionForm.id, { q0: '保持这版' })
  assert.deepEqual(result.answer, { q0: '保持这版' })
  assert.deepEqual(calls[0], { kind: 'reply', sessionID: questionForm.sessionID, formID: questionForm.id, answer: { q0: '保持这版' } })
  assert.equal(service.count, 0)
  await assert.rejects(() => service.reply(questionForm.id, { q0: '保持这版' }), (error) => error instanceof FormServiceError && error.status === 404)
})

test('form service rejects invalid answers locally and supports cancelling a pending form', async () => {
  const required = normalizeFormInfo({
    id: 'frm_required', sessionID: 'ses_r', title: 'Required',
    fields: [{ key: 'answer', title: '答案', type: 'string', required: true }],
  })
  const calls = []
  const service = createFormService({
    client: {
      async listForms() { return [required] },
      async replyForm(...args) { calls.push(['reply', ...args]) },
      async cancelForm(...args) { calls.push(['cancel', ...args]) },
    },
    env: {}, logger: { warn() {} }, loadMap: async () => new Map(),
  })
  await service.reconcile()
  await assert.rejects(() => service.reply(required.id, { answer: '' }), (error) => error instanceof FormValidationError && error.fieldKey === 'answer')
  assert.equal(calls.length, 0)
  await service.cancel(required.id, '在 DSH 中取消回答')
  assert.deepEqual(calls[0], ['cancel', 'ses_r', required.id, { message: '在 DSH 中取消回答' }])
  assert.equal(service.count, 0)
})

test('form event stream updates pending state immediately', () => {
  const service = createFormService({ client: {}, env: {}, logger: { warn() {} }, loadMap: async () => new Map() })
  service.handleEvent({ type: 'form.created', payload: { type: 'form.created', data: { form: questionForm } } })
  assert.deepEqual(service.pendingIds, [questionForm.id])
  service.handleEvent({ type: 'form.replied', payload: { type: 'form.replied', data: { id: questionForm.id, sessionID: questionForm.sessionID, answer: { q0: '保持这版' } } } })
  assert.deepEqual(service.pendingIds, [])
  service.handleEvent({ type: 'form.created', payload: { type: 'form.created', data: { form: questionForm } } })
  service.handleEvent({ type: 'form.cancelled', payload: { type: 'form.cancelled', data: { id: questionForm.id, sessionID: questionForm.sessionID } } })
  assert.deepEqual(service.pendingIds, [])
})

test('OpenCode client uses authenticated directory-scoped list, reply and cancel form endpoints', async () => {
  const calls = []
  const fetch = async (url, init) => {
    calls.push({ url: String(url), method: init.method || 'GET', headers: init.headers, body: init.body })
    if (String(url).includes('/reply')) return { ok: true, status: 204, text: async () => '' }
    if ((init.method || 'GET') === 'DELETE') return { ok: true, status: 204, text: async () => '' }
    return { ok: true, status: 200, text: async () => JSON.stringify({ data: [questionForm] }) }
  }
  const client = createOpenCodeClient({ url: 'http://127.0.0.1:9', password: 'secret' }, { fetch })
  const forms = await client.listForms({ directory: '\\\\server\\share\\project' })
  assert.equal(forms.length, 1)
  assert.ok(calls[0].url.includes('/api/form?location%5Bdirectory%5D='))
  assert.equal(calls[0].headers.Authorization, 'Basic ' + Buffer.from('opencode:secret').toString('base64'))
  await client.replyForm('ses_x', 'frm_y', { q0: '保持这版' })
  assert.equal(calls[1].method, 'POST')
  assert.ok(calls[1].url.endsWith('/api/session/ses_x/form/frm_y/reply'))
  assert.deepEqual(JSON.parse(calls[1].body), { answer: { q0: '保持这版' } })
  await client.cancelForm('ses_x', 'frm_y', { message: '在 DSH 中取消回答' })
  assert.equal(calls[2].method, 'DELETE')
  assert.ok(calls[2].url.includes('/api/session/ses_x/form/frm_y?message='))
})

test('real Questions form maps to native DSH AskUserQuestion and selected/custom answers map back', () => {
  const prepared = formToNativeQuestions(questionForm)
  assert.equal(prepared.questions.length, 1)
  assert.equal(prepared.questions[0].id, 'q0')
  assert.equal(prepared.questions[0].question, 'B3 火堆问题')
  assert.equal(prepared.questions[0].detail, 'B3 的火堆要不要修掉？')
  assert.deepEqual(prepared.questions[0].options.map((option) => option.label), ['改提示词并重出（推荐）', '保持这版'])
  assert.equal(prepared.questions[0].multiSelect, undefined)
  assert.deepEqual(nativeAnswerToForm(questionForm, prepared, { answers: [{ id: 'q0', selected: ['保持这版'] }] }), { q0: '保持这版' })
  assert.deepEqual(nativeAnswerToForm(questionForm, prepared, { answers: [{ id: 'q0', selected: [], custom: '先不重出，等我确认' }] }), { q0: '先不重出，等我确认' })
  assert.equal(isNativeAnswerSkipped({ answers: [] }), true)
  assert.equal(isNativeAnswerSkipped({ answers: [{ id: 'q0', selected: [], custom: '' }] }), true)
  assert.equal(isNativeAnswerSkipped({ answers: [{ id: 'q0', selected: [], custom: '（跳过）' }] }), true)
  assert.equal(isNativeAnswerSkipped({ answers: [{ id: 'q0', selected: ['保持这版'] }] }), false)
})

test('native question conversion supports multiselect, boolean and numeric, and rejects conditional forms', () => {
  const form = normalizeFormInfo({
    id: 'frm_native_types', sessionID: 'ses_native', title: 'Types',
    fields: [
      { key: 'tags', title: '标签', type: 'multiselect', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] },
      { key: 'confirm', title: '确认', type: 'boolean' },
      { key: 'count', title: '数量', type: 'integer', minimum: 1, maximum: 5 },
    ],
  })
  const prepared = formToNativeQuestions(form)
  assert.equal(prepared.questions.length, 3)
  assert.equal(prepared.questions[0].multiSelect, true)
  assert.deepEqual(prepared.questions[1].options.map((option) => option.label), ['是', '否'])
  const answer = nativeAnswerToForm(form, prepared, { answers: [
    { id: 'tags', selected: ['A', 'B'], custom: 'c, d' },
    { id: 'confirm', selected: ['是'] },
    { id: 'count', selected: [], custom: '3' },
  ] })
  assert.deepEqual(answer, { tags: ['a', 'b', 'c', 'd'], confirm: true, count: 3 })
  const conditional = normalizeFormInfo({ id: 'frm_when', sessionID: 's', title: 'When', fields: [{ key: 'a', type: 'string', options: [{ value: '1', label: '1' }] }, { key: 'b', type: 'string', when: [{ key: 'a', op: 'eq', value: '1' }] }] })
  assert.equal(formToNativeQuestions(conditional), null)
})

test('form service uses native DSH question answer to reply automatically and marks the form native', async () => {
  let resolveNative
  let resolveReply
  const nativePromise = new Promise((resolve) => { resolveNative = resolve })
  const replySent = new Promise((resolve) => { resolveReply = resolve })
  const calls = []
  const service = createFormService({
    client: {
      async listForms() { return [questionForm] },
      async replyForm(sessionID, formID, answer) { calls.push({ sessionID, formID, answer }); resolveReply() },
    },
    env: {}, logger: { warn() {} },
    loadMap: async () => new Map([[questionForm.sessionID, { openCodeSessionId: questionForm.sessionID, dshSessionId: 'dsh-native-1', title: '带爹修仙-会话2', cwd: '\\\\server\\share', status: 'active' }]]),
    nativeBridge: { canHandle: (form) => formToNativeQuestions(form) !== null, ask: () => nativePromise },
  })
  await service.reconcile()
  const pending = await service.snapshot()
  assert.equal(pending[0].native, true)
  resolveNative({ q0: '保持这版' })
  await replySent
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(calls[0], { sessionID: questionForm.sessionID, formID: questionForm.id, answer: { q0: '保持这版' } })
  assert.equal(service.count, 0)
  assert.deepEqual(await service.snapshot(), [])
})
