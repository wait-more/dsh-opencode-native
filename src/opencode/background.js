/* OpenCode background shell-job and subagent notices.
 *
 * OpenCode can end the visible assistant answer with idle while one or more
 * background shell jobs or subagents are still running. It later appends a
 * synthetic <background-result> message and resumes the same session. These
 * helpers only interpret those records for DSH presentation; they never
 * execute or control jobs/subagents.
 */

function backgroundId(text, fallback = '') {
  if (typeof fallback === 'string' && fallback.trim()) return fallback.trim()
  const match = /(?:shell ID:\s*|id=")(sh_[A-Za-z0-9]+)/.exec(typeof text === 'string' ? text : '')
  return match ? match[1] : ''
}

function isSubagentSynthetic(message) {
  const metadata = message && message.metadata && typeof message.metadata === 'object' ? message.metadata : {}
  const text = message && typeof message.text === 'string' ? message.text : ''
  return metadata.source === 'subagent' || /<background-result\b[^>]*\bkind="subagent"/.test(text)
}

function resultAttribute(text, name) {
  const match = new RegExp(`\\b${name}="([^"]*)"`).exec(typeof text === 'string' ? text : '')
  return match ? match[1] : ''
}

function subagentSyntheticDetails(message) {
  const metadata = message && message.metadata && typeof message.metadata === 'object' ? message.metadata : {}
  const text = message && typeof message.text === 'string' ? message.text : ''
  const id = typeof metadata.childID === 'string' && metadata.childID
    ? metadata.childID
    : resultAttribute(text, 'sessionID') || resultAttribute(text, 'sessionId')
  const state = typeof metadata.state === 'string' && metadata.state ? metadata.state : resultAttribute(text, 'state') || 'completed'
  const agent = typeof metadata.agent === 'string' && metadata.agent ? metadata.agent : resultAttribute(text, 'agent')
  const description = typeof message?.description === 'string' && message.description
    ? message.description
    : (typeof metadata.description === 'string' && metadata.description ? metadata.description : resultAttribute(text, 'description'))
  return { id, state, agent, description }
}

/** Running background jobs/subagents launched by one OpenCode assistant message. */
export function runningBackgroundJobsFromMessage(message) {
  const jobs = []
  if (!message || message.type !== 'assistant' || !Array.isArray(message.content)) return jobs
  for (const part of message.content) {
    if (!part || part.type !== 'tool') continue
    const metadata = part.state?.metadata && typeof part.state.metadata === 'object' ? part.state.metadata : {}
    // OpenCode dispatches background subagents with a tool part named
    // "subagent". The parent assistant message completes immediately while
    // metadata.status stays "running" until the synthetic wake-up arrives.
    if (metadata.status === 'running' && typeof metadata.sessionID === 'string' && metadata.sessionID.startsWith('ses_')) {
      const input = part.state?.input && typeof part.state.input === 'object' ? part.state.input : {}
      jobs.push({
        id: metadata.sessionID,
        kind: 'subagent',
        agent: typeof input.agent === 'string' ? input.agent : (typeof metadata.agent === 'string' ? metadata.agent : ''),
        description: typeof input.description === 'string' ? input.description : (typeof metadata.description === 'string' ? metadata.description : ''),
      })
      continue
    }
    if (part.state?.input?.background !== true) continue
    if (metadata.status !== 'running') continue
    const output = Array.isArray(part.state.content)
      ? part.state.content.map((entry) => entry && typeof entry.text === 'string' ? entry.text : '').join('\n')
      : (typeof part.state.content === 'string' ? part.state.content : '')
    const id = backgroundId(output, metadata.shellID || metadata.jobID || '')
    if (id) jobs.push({ id, kind: 'shell', command: typeof part.state.input.command === 'string' ? part.state.input.command : '' })
  }
  return jobs
}

/** Visible completion/status hint for OpenCode's synthetic wake message. */
export function backgroundCompletionHint(message) {
  if (!message || message.type !== 'synthetic') return ''
  const metadata = message.metadata && typeof message.metadata === 'object' ? message.metadata : {}
  const text = typeof message.text === 'string' ? message.text : ''
  if (isSubagentSynthetic(message)) {
    const { id, state, agent, description } = subagentSyntheticDetails(message)
    const label = [agent, description].filter(Boolean).join(' · ') || '子 agent'
    const suffix = id ? ` · ${id}` : ''
    if (state === 'completed') return `🔔 后台子 agent 完成 · ${label}${suffix}\nOpenCode 已自动唤醒本会话继续处理。`
    return `⚠️ 后台子 agent 状态更新 · ${label}${suffix} · ${state}\nOpenCode 会在合适时自动唤醒本会话继续处理。`
  }
  if (metadata.source !== 'shell' && !/<background-result\b/.test(text)) return ''
  const jobId = backgroundId(text, metadata.jobID || metadata.shellID || '')
  const state = typeof metadata.state === 'string' && metadata.state ? metadata.state : 'completed'
  const label = jobId || 'shell job'
  if (state === 'completed') {
    const exit = Number.isFinite(Number(metadata.exit)) ? ` · exit ${metadata.exit}` : ''
    return `🔔 后台任务完成 · ${label}${exit}\nOpenCode 已自动唤醒本会话继续处理。`
  }
  return `⚠️ 后台任务状态更新 · ${label} · ${state}\nOpenCode 会在合适时自动唤醒本会话继续处理。`
}

export function backgroundJobIdOf(message) {
  if (!message || message.type !== 'synthetic') return ''
  const metadata = message.metadata && typeof message.metadata === 'object' ? message.metadata : {}
  if (isSubagentSynthetic(message)) return subagentSyntheticDetails(message).id
  if (metadata.source !== 'shell' && !/<background-result\b/.test(typeof message.text === 'string' ? message.text : '')) return ''
  return backgroundId(message.text || '', metadata.jobID || metadata.shellID || '')
}

/**
 * @param {Array<string|{id:string,kind?:string,agent?:string,description?:string}>} jobs
 */
export function backgroundRunningHint(jobs) {
  const entries = Array.isArray(jobs) ? jobs : []
  const seen = new Set()
  const shellIds = []
  const subagents = []
  for (const entry of entries) {
    const job = typeof entry === 'string' ? { id: entry } : (entry && typeof entry === 'object' ? entry : null)
    if (!job || typeof job.id !== 'string' || job.id.length === 0 || seen.has(job.id)) continue
    seen.add(job.id)
    if (job.kind === 'subagent' || job.id.startsWith('ses_')) subagents.push(job)
    else shellIds.push(job.id)
  }
  if (shellIds.length === 0 && subagents.length === 0) return ''
  const lines = []
  if (shellIds.length > 0) lines.push(`⏳ 后台任务运行中 · ${shellIds.join(', ')}`)
  if (subagents.length > 0) {
    const labels = subagents.map((job) => {
      const meta = [job.agent, job.description].filter((value) => typeof value === 'string' && value.length > 0).join(' · ')
      return meta ? `${meta} · ${job.id}` : job.id
    })
    lines.push(`⏳ 后台子 agent 运行中 · ${labels.join('；')}`)
  }
  const tail = subagents.length > 0 && shellIds.length === 0
    ? 'OpenCode 会在子 agent 完成后自动唤醒本会话继续处理。'
    : (shellIds.length > 0 && subagents.length === 0
      ? 'OpenCode 会在任务完成后自动唤醒本会话继续处理。'
      : 'OpenCode 会在后台任务完成后自动唤醒本会话继续处理。')
  return `${lines.join('\n')}\n${tail}`
}
