/* Bridge OpenCode Forms to DSH's official userQuestions channel (visible on desktop + mobile). */

const asText = (value) => typeof value === 'string' ? value : ''

function optionValue(field, label) {
  const options = Array.isArray(field.options) ? field.options : []
  const match = options.find((option) => option && option.label === label)
  return match ? match.value : label
}

/**
 * Convert a Form.Info into official AskUserQuestionItem[] plus mapping metadata.
 * Returns null when the form needs presentation the native question protocol
 * cannot express (conditional `when`, external components, nested fields).
 */
export function formToNativeQuestions(form) {
  if (!form || !Array.isArray(form.fields) || form.fields.length === 0) return null
  const questions = []
  const specs = []
  for (const field of form.fields) {
    if (!field || typeof field.key !== 'string' || typeof field.type !== 'string') return null
    if (field.hidden === true) continue
    if (Array.isArray(field.when) && field.when.length > 0) return null
    if (field.type === 'external') return null
    if (!['string', 'number', 'integer', 'boolean', 'multiselect'].includes(field.type)) return null
    const question = {
      id: field.key,
      question: asText(field.title) || field.key,
      ...(asText(field.description) ? { detail: field.description } : {}),
      ...(asText(form.title) ? { header: form.title } : {}),
    }
    if (field.type === 'boolean') {
      question.options = [{ label: '是' }, { label: '否' }]
    } else if (field.type === 'multiselect' || (field.type === 'string' && Array.isArray(field.options) && field.options.length > 0)) {
      const options = Array.isArray(field.options) ? field.options : []
      if (options.length === 0) return null
      question.options = options.map((option) => ({
        label: asText(option.label) || asText(option.value),
        ...(asText(option.description) ? { description: option.description } : {}),
      }))
      if (field.type === 'multiselect') question.multiSelect = true
    }
    questions.push(question)
    specs.push({ field })
  }
  return questions.length > 0 ? { questions, specs } : null
}

/** Convert the native structured answer back into an OpenCode Form.Answer object. */
export function nativeAnswerToForm(form, prepared, nativeAnswer) {
  const byId = new Map((nativeAnswer?.answers || []).map((item) => [item && item.id, item]))
  const answer = {}
  for (const { field } of prepared.specs) {
    const item = byId.get(field.key)
    const selected = Array.isArray(item?.selected) ? item.selected.filter((v) => typeof v === 'string') : []
    const custom = asText(item?.custom)
    if (field.type === 'string') {
      let value = ''
      if (Array.isArray(field.options) && field.options.length > 0) {
        if (custom !== '') value = custom
        else if (selected.length > 0) value = optionValue(field, selected[0])
      } else value = custom !== '' ? custom : (selected[0] || '')
      answer[field.key] = value
    } else if (field.type === 'multiselect') {
      const values = selected.map((label) => optionValue(field, label))
      if (custom !== '') values.push(...custom.split(/[,，]/).map((text) => text.trim()).filter(Boolean))
      answer[field.key] = [...new Set(values)]
    } else if (field.type === 'boolean') {
      if (selected.includes('是')) answer[field.key] = true
      else if (selected.includes('否')) answer[field.key] = false
      else if (custom === '是' || custom === 'true' || custom === '1') answer[field.key] = true
      else if (custom === '否' || custom === 'false' || custom === '0') answer[field.key] = false
      else answer[field.key] = false
    } else if (field.type === 'number' || field.type === 'integer') {
      const raw = custom !== '' ? custom : (selected[0] || '')
      if (raw === '') answer[field.key] = null
      else if (['Infinity', '-Infinity', 'NaN'].includes(raw)) answer[field.key] = raw
      else {
        const number = Number(raw)
        answer[field.key] = Number.isFinite(number) ? number : raw
      }
    }
  }
  return answer
}

export function isNativeAnswerSkipped(nativeAnswer) {
  const answers = Array.isArray(nativeAnswer?.answers) ? nativeAnswer.answers : []
  const skipLabels = new Set(['（跳过）', '(跳过)'])
  return answers.length === 0 || answers.every((item) => {
    const selected = Array.isArray(item?.selected) ? item.selected : []
    const custom = asText(item?.custom)
    return (selected.length === 0 || selected.every((label) => skipLabels.has(label)))
      && (custom === '' || skipLabels.has(custom))
  })
}

export function createNativeQuestionBridge({ ctx, logger = console } = {}) {
  const service = (name) => {
    try { return typeof ctx?.get === 'function' ? ctx.get(name) : undefined } catch { return undefined }
  }
  const agentsService = () => service('agents') ?? ctx?.agents ?? null
  const questionsService = () => service('userQuestions') ?? ctx?.userQuestions ?? null

  function canHandle(form) {
    return Boolean(agentsService() && questionsService() && typeof questionsService().ask === 'function' && typeof agentsService().resume === 'function') && formToNativeQuestions(form) !== null
  }

  async function ask(form, dshSessionId, { signal } = {}) {
    const prepared = formToNativeQuestions(form)
    if (!prepared) throw new Error('form cannot be represented by native DSH questions')
    const agents = agentsService()
    const userQuestions = questionsService()
    if (!agents || !userQuestions) throw new Error('native DSH question services are unavailable')
    let agent = agents.get?.(dshSessionId) ?? null
    let handle = null
    if (!agent) {
      handle = await agents.resume({ resumeSessionId: dshSessionId, ...(signal ? { signal } : {}) })
      agent = handle?.agent ?? null
    }
    if (!agent) throw new Error('no live DSH agent for native question')
    try {
      const nativeAnswer = await userQuestions.ask({ agent, questions: prepared.questions, ...(signal ? { signal } : {}) })
      if (isNativeAnswerSkipped(nativeAnswer)) return { skipped: true }
      return nativeAnswerToForm(form, prepared, nativeAnswer)
    } finally {
      if (handle && typeof handle.dispose === 'function') {
        try { await handle.dispose() } catch (error) { logger.warn?.(`[opencode-native] native question agent release: ${error instanceof Error ? error.message : String(error)}`) }
      }
    }
  }

  return { canHandle, ask }
}
