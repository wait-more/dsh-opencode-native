/* OpenCode interactive forms ("Questions" popups): discover, validate and answer. */

import { streamOpenCodeEvents } from './events.js'
import { loadSessionMap } from './session-map.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export class FormServiceError extends Error {
  constructor(code, status = 400, message = code) {
    super(message)
    this.name = 'FormServiceError'
    this.code = code
    this.status = status
  }
}

export class FormValidationError extends FormServiceError {
  constructor(message, fieldKey = '') {
    super('invalid-answer', 400, message)
    this.name = 'FormValidationError'
    this.fieldKey = fieldKey
  }
}

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function normalizeFormInfo(raw) {
  if (!plainObject(raw) || typeof raw.id !== 'string' || raw.id.length === 0) return null
  if (typeof raw.sessionID !== 'string' || raw.sessionID.length === 0) return null
  if (!Array.isArray(raw.fields)) return null
  const fields = raw.fields.filter((field) => plainObject(field) && typeof field.key === 'string' && typeof field.type === 'string')
  return {
    id: raw.id,
    sessionID: raw.sessionID,
    title: typeof raw.title === 'string' ? raw.title : '',
    ...(plainObject(raw.metadata) ? { metadata: raw.metadata } : {}),
    fields,
  }
}

function defaultValue(field) {
  if (!Object.prototype.hasOwnProperty.call(field, 'default')) {
    if (field.type === 'boolean') return false
    if (field.type === 'number' || field.type === 'integer') return null
    if (field.type === 'multiselect') return []
    if (field.type === 'string') return ''
    return undefined
  }
  if (field.type === 'multiselect') return Array.isArray(field.default) ? field.default.slice() : []
  return field.default
}

function whenMatches(condition, values) {
  if (!plainObject(condition)) return true
  const actual = values[condition.key]
  return condition.op === 'eq' ? actual === condition.value : actual !== condition.value
}

function isActive(field, values) {
  return !Array.isArray(field.when) || field.when.every((condition) => whenMatches(condition, values))
}
function isHidden(field, values) {
  if (field.hidden === true) return true
  return !isActive(field, values)
}

function boundNumber(value) {
  if (value === 'Infinity') return Infinity
  if (value === '-Infinity') return -Infinity
  if (value === 'NaN') return NaN
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

function validateString(field, value) {
  if (typeof value !== 'string') throw new FormValidationError(`「${field.title || field.key}」必须是文本`, field.key)
  if (value.length === 0) return null
  if (Array.isArray(field.options) && field.options.length > 0 && field.custom !== true) {
    const allowed = new Set(field.options.map((option) => option && option.value).filter((item) => typeof item === 'string'))
    if (!allowed.has(value)) throw new FormValidationError(`「${field.title || field.key}」不是可选答案`, field.key)
  }
  if (Number.isInteger(field.minLength) && value.length < field.minLength) throw new FormValidationError(`「${field.title || field.key}」至少需要 ${field.minLength} 个字符`, field.key)
  if (Number.isInteger(field.maxLength) && value.length > field.maxLength) throw new FormValidationError(`「${field.title || field.key}」不能超过 ${field.maxLength} 个字符`, field.key)
  if (typeof field.pattern === 'string' && field.pattern.length > 0) {
    try { if (!new RegExp(field.pattern).test(value)) throw new FormValidationError(`「${field.title || field.key}」格式不符合要求`, field.key) } catch (error) { if (error instanceof FormValidationError) throw error }
  }
  if (field.format === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) throw new FormValidationError(`「${field.title || field.key}」不是有效邮箱`, field.key)
  if (field.format === 'uri') { try { new URL(value) } catch { throw new FormValidationError(`「${field.title || field.key}」不是有效链接`, field.key) } }
  if (field.format === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new FormValidationError(`「${field.title || field.key}」不是有效日期`, field.key)
  if (field.format === 'date-time' && Number.isNaN(Date.parse(value))) throw new FormValidationError(`「${field.title || field.key}」不是有效时间`, field.key)
  return value
}

function validateNumeric(field, value) {
  if (value === null || value === undefined || value === '') return null
  let number
  if (typeof value === 'number') number = value
  else if (typeof value === 'string' && ['Infinity', '-Infinity', 'NaN'].includes(value)) number = boundNumber(value)
  else if (typeof value === 'string' && value.trim() !== '') number = Number(value)
  else throw new FormValidationError(`「${field.title || field.key}」必须是数字`, field.key)
  if (field.type === 'integer' && !Number.isInteger(number)) throw new FormValidationError(`「${field.title || field.key}」必须是整数`, field.key)
  if (field.type === 'number' && !Number.isFinite(number) && !['Infinity', '-Infinity'].includes(String(number))) throw new FormValidationError(`「${field.title || field.key}」必须是有效数字`, field.key)
  const minimum = Object.prototype.hasOwnProperty.call(field, 'minimum') ? boundNumber(field.minimum) : null
  const maximum = Object.prototype.hasOwnProperty.call(field, 'maximum') ? boundNumber(field.maximum) : null
  if (minimum !== null && !(number >= minimum)) throw new FormValidationError(`「${field.title || field.key}」不能小于 ${field.minimum}`, field.key)
  if (maximum !== null && !(number <= maximum)) throw new FormValidationError(`「${field.title || field.key}」不能大于 ${field.maximum}`, field.key)
  return number
}

function validateField(field, value) {
  const label = field.title || field.key
  if (field.type === 'string') {
    if (value === null || value === undefined) return null
    return validateString(field, value)
  }
  if (field.type === 'number' || field.type === 'integer') return validateNumeric(field, value)
  if (field.type === 'boolean') {
    if (typeof value !== 'boolean') throw new FormValidationError(`「${label}」必须是是/否`, field.key)
    return value
  }
  if (field.type === 'multiselect') {
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) throw new FormValidationError(`「${label}」必须是多选项列表`, field.key)
    if (field.custom !== true && Array.isArray(field.options)) {
      const allowed = new Set(field.options.map((option) => option && option.value).filter((item) => typeof item === 'string'))
      if (value.some((item) => !allowed.has(item))) throw new FormValidationError(`「${label}」包含不可选的值`, field.key)
    }
    if (Number.isInteger(field.minItems) && value.length < field.minItems) throw new FormValidationError(`「${label}」至少选择 ${field.minItems} 项`, field.key)
    if (Number.isInteger(field.maxItems) && value.length > field.maxItems) throw new FormValidationError(`「${label}」最多选择 ${field.maxItems} 项`, field.key)
    return value
  }
  if (field.type === 'external') throw new FormValidationError(`「${label}」需要在 OpenCode 中完成外部表单`, field.key)
  return undefined
}

/** Validate/normalize the DSH answer object against the live OpenCode form schema. */
export function validateFormAnswer(form, rawAnswer) {
  if (!plainObject(form) || !Array.isArray(form.fields)) throw new FormValidationError('问题数据无效')
  if (rawAnswer !== undefined && !plainObject(rawAnswer)) throw new FormValidationError('answer 必须是对象')
  const raw = plainObject(rawAnswer) ? rawAnswer : {}
  const values = {}
  for (const field of form.fields) {
    if (typeof field?.key !== 'string') continue
    values[field.key] = Object.prototype.hasOwnProperty.call(raw, field.key) ? raw[field.key] : defaultValue(field)
  }
  const answer = {}
  for (const field of form.fields) {
    if (typeof field?.key !== 'string') continue
    if (!isActive(field, values)) continue
    if (field.hidden === true) {
      const hiddenDefault = defaultValue(field)
      if (hiddenDefault !== undefined && hiddenDefault !== null && hiddenDefault !== '' && !(Array.isArray(hiddenDefault) && hiddenDefault.length === 0)) answer[field.key] = hiddenDefault
      continue
    }
    let value = validateField(field, values[field.key])
    const missing = value === null || value === undefined || value === '' || (Array.isArray(value) && value.length === 0)
    if (missing) {
      if (field.required === true) throw new FormValidationError(`请回答「${field.title || field.key}」`, field.key)
      continue
    }
    answer[field.key] = value
  }
  return answer
}

export function unsupportedFormReason(form) {
  if (!plainObject(form) || !Array.isArray(form.fields)) return '问题数据无效'
  const values = {}
  for (const field of form.fields) if (typeof field?.key === 'string') values[field.key] = defaultValue(field)
  const external = form.fields.find((field) => field?.type === 'external' && !isHidden(field, values))
  return external ? '这个问题包含 OpenCode 外部表单组件，请在 OpenCode 界面中回答。' : ''
}

function clientError(error) {
  const status = Number(error?.status)
  if (status === 404) return new FormServiceError('form-not-found', 404, '这个问题已经处理或不存在。')
  if (status === 409) return new FormServiceError('form-already-settled', 409, '这个问题已被处理，请刷新后重试。')
  if (status === 400) return new FormServiceError('invalid-answer', 400, 'OpenCode 拒绝了答案，请检查后重试。')
  return new FormServiceError('opencode-reply-failed', 502, error instanceof Error ? error.message : String(error))
}

export function createFormService({
  client, env = process.env, logger = console,
  pollIntervalMs = 2000, eventRetryMs = 3000,
  streamEvents = streamOpenCodeEvents, loadMap = loadSessionMap,
  nativeBridge = null,
} = {}) {
  let pending = new Map()
  let disposed = false
  let timer = null
  let eventAbort = null
  let polling = null
  let eventLoop = null
  const inflight = new Set()
  const nativeAsks = new Map()
  const nativeUnavailable = new Set()
  let knownMap = new Map()

  function handleEvent(event) {
    if (!event || typeof event !== 'object') return
    const type = event.type || event.payload?.type
    const data = event.payload?.data
    if (type === 'form.created') {
      const form = normalizeFormInfo(data?.form)
      if (form) { pending.set(form.id, form); void syncNativeBridges() }
    } else if (type === 'form.replied' || type === 'form.cancelled') {
      if (typeof data?.id === 'string') { pending.delete(data.id); nativeUnavailable.delete(data.id); void syncNativeBridges() }
    }
  }

  async function reconcile() {
    if (disposed || polling) return polling || []
    polling = (async () => {
      let directories = []
      try {
        const map = await loadMap(undefined, env)
        knownMap = map
        directories = [...new Set([...map.values()].map((mapping) => mapping && mapping.cwd).filter((cwd) => typeof cwd === 'string' && cwd.length > 0))]
      } catch { knownMap = new Map(); directories = [] }
      const found = new Map()
      let failures = 0
      for (const directory of [null, ...directories]) {
        try {
          const forms = await client.listForms({ ...(directory === null ? {} : { directory }) })
          for (const raw of forms) {
            const form = normalizeFormInfo(raw)
            if (form) found.set(form.id, form)
          }
        } catch (error) {
          failures += 1
          logger.warn?.(`[opencode-native] form reconcile ${directory || 'default'}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      if (disposed) return []
      if (failures === 0) pending = found
      else for (const [id, form] of found) pending.set(id, form)
      for (const id of [...nativeUnavailable]) if (!pending.has(id)) nativeUnavailable.delete(id)
      await syncNativeBridges()
      return [...pending.values()]
    })()
    try { return await polling } finally { polling = null }
  }

  function abortNativeAsk(id) {
    const entry = nativeAsks.get(id)
    if (!entry) return
    if (entry.status === 'asking') {
      try { entry.controller.abort() } catch { /* ignore */ }
    }
    nativeAsks.delete(id)
  }

  async function syncNativeBridges() {
    if (disposed || !nativeBridge) return
    for (const id of [...nativeAsks.keys()]) if (!pending.has(id)) abortNativeAsk(id)
    for (const form of [...pending.values()]) {
      if (nativeAsks.has(form.id) || nativeUnavailable.has(form.id)) continue
      const mapping = knownMap.get(form.sessionID)
      if (!mapping || mapping.kind === 'subagent' || mapping.status !== 'active' || mapping.mirrorHidden || !mapping.dshSessionId) continue
      let can = false
      try { can = typeof nativeBridge.canHandle === 'function' ? nativeBridge.canHandle(form) : true } catch { can = false }
      if (!can) continue
      const controller = new AbortController()
      const entry = { controller, status: 'asking' }
      nativeAsks.set(form.id, entry)
      void (async () => {
        try {
          const answer = await nativeBridge.ask(form, mapping.dshSessionId, { signal: controller.signal })
          if (disposed || controller.signal.aborted) return
          entry.status = 'answered'
          if (answer && answer.skipped === true) await cancel(form.id, '在 DSH 中跳过回答')
          else await reply(form.id, answer)
        } catch (error) {
          if (disposed || controller.signal.aborted) return
          nativeUnavailable.add(form.id)
          logger.warn?.(`[opencode-native] native DSH question ${form.id} unavailable; keeping overlay fallback: ${error instanceof Error ? error.message : String(error)}`)
        } finally {
          if (nativeAsks.get(form.id) === entry) nativeAsks.delete(form.id)
        }
      })()
    }
  }

  async function runEvents() {
    while (!disposed) {
      const controller = new AbortController()
      eventAbort = controller
      try {
        for await (const event of streamEvents({ types: ['form.created', 'form.replied', 'form.cancelled'], signal: controller.signal })) {
          if (disposed) break
          handleEvent(event)
        }
      } catch (error) {
        if (!disposed && !controller.signal.aborted) logger.warn?.(`[opencode-native] form event stream disconnected: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (disposed) break
      await sleep(eventRetryMs)
      if (!disposed) void reconcile().catch(() => {})
    }
  }

  function start() {
    if (disposed || timer !== null) return
    void reconcile().catch((error) => logger.warn?.(`[opencode-native] form initial reconcile: ${error instanceof Error ? error.message : String(error)}`))
    timer = setInterval(() => { void reconcile().catch(() => {}) }, pollIntervalMs)
    timer.unref?.()
    eventLoop = runEvents()
  }

  function stop() {
    disposed = true
    if (timer !== null) clearInterval(timer)
    timer = null
    try { eventAbort?.abort() } catch { /* ignore */ }
    for (const entry of nativeAsks.values()) {
      try { entry.controller.abort() } catch { /* ignore */ }
    }
    nativeAsks.clear()
  }

  async function snapshot() {
    let map = new Map()
    try { map = await loadMap(undefined, env) } catch { /* titles stay empty */ }
    return [...pending.values()].map((form) => {
      const mapping = map.get(form.sessionID)
      const unsupportedReason = unsupportedFormReason(form)
      return {
        ...form,
        sessionTitle: typeof mapping?.title === 'string' ? mapping.title : '',
        dshSessionId: typeof mapping?.dshSessionId === 'string' ? mapping.dshSessionId : null,
        ...(nativeAsks.has(form.id) ? { native: true } : {}),
        ...(unsupportedReason ? { unsupportedReason } : {}),
      }
    })
  }

  async function locate(id) {
    let form = pending.get(id)
    if (!form) {
      await reconcile().catch(() => {})
      form = pending.get(id)
    }
    if (!form) throw new FormServiceError('form-not-found', 404, '这个问题已经处理或不存在。')
    return form
  }

  async function reply(id, rawAnswer) {
    if (disposed) throw new FormServiceError('forms-unavailable', 503, '插件正在停用。')
    if (typeof id !== 'string' || id.length === 0) throw new FormServiceError('missing-form-id', 400, '缺少问题 ID。')
    if (inflight.has(id)) throw new FormServiceError('form-busy', 409, '这个问题正在提交。')
    const form = await locate(id)
    const nativeEntry = nativeAsks.get(id)
    if (nativeEntry && nativeEntry.status === 'asking') abortNativeAsk(id)
    let answer
    try { answer = validateFormAnswer(form, rawAnswer) } catch (error) {
      if (error instanceof FormServiceError) throw error
      throw new FormValidationError(error instanceof Error ? error.message : String(error))
    }
    inflight.add(id)
    try {
      await client.replyForm(form.sessionID, id, answer)
      pending.delete(id)
      return { id, sessionID: form.sessionID, answer }
    } catch (error) {
      await reconcile().catch(() => {})
      throw clientError(error)
    } finally { inflight.delete(id) }
  }

  async function cancel(id, message = '') {
    if (disposed) throw new FormServiceError('forms-unavailable', 503, '插件正在停用。')
    if (typeof id !== 'string' || id.length === 0) throw new FormServiceError('missing-form-id', 400, '缺少问题 ID。')
    if (inflight.has(id)) throw new FormServiceError('form-busy', 409, '这个问题正在提交。')
    const form = await locate(id)
    const nativeEntry = nativeAsks.get(id)
    if (nativeEntry && nativeEntry.status === 'asking') abortNativeAsk(id)
    const reason = typeof message === 'string' ? message.trim().slice(0, 500) : ''
    inflight.add(id)
    try {
      await client.cancelForm(form.sessionID, id, { ...(reason ? { message: reason } : {}) })
      pending.delete(id)
      return { id, sessionID: form.sessionID }
    } catch (error) {
      await reconcile().catch(() => {})
      throw clientError(error)
    } finally { inflight.delete(id) }
  }

  return {
    start, stop, reconcile, handleEvent, snapshot, reply, cancel,
    get count() { return pending.size },
    get pendingIds() { return [...pending.keys()] },
  }
}
