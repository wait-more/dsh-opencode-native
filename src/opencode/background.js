/* OpenCode background shell-job notices.
 *
 * OpenCode ends the visible assistant answer with idle even while a shell job
 * is still running. It later appends a synthetic <background-result> message
 * and resumes the same session automatically. These helpers only interpret
 * those records for DSH presentation; they never execute or control jobs.
 */

function backgroundId(text, fallback = '') {
  if (typeof fallback === 'string' && fallback.trim()) return fallback.trim()
  const match = /(?:shell ID:\s*|id=")(sh_[A-Za-z0-9]+)/.exec(typeof text === 'string' ? text : '')
  return match ? match[1] : ''
}

/** Running background shell jobs launched by one OpenCode assistant message. */
export function runningBackgroundJobsFromMessage(message) {
  const jobs = []
  if (!message || message.type !== 'assistant' || !Array.isArray(message.content)) return jobs
  for (const part of message.content) {
    if (!part || part.type !== 'tool' || part.state?.input?.background !== true) continue
    const metadata = part.state.metadata && typeof part.state.metadata === 'object' ? part.state.metadata : {}
    if (metadata.status !== 'running') continue
    const output = Array.isArray(part.state.content)
      ? part.state.content.map((entry) => entry && typeof entry.text === 'string' ? entry.text : '').join('\n')
      : (typeof part.state.content === 'string' ? part.state.content : '')
    const id = backgroundId(output, metadata.shellID || metadata.jobID || '')
    if (id) jobs.push({ id, command: typeof part.state.input.command === 'string' ? part.state.input.command : '' })
  }
  return jobs
}

/** Visible completion/status hint for OpenCode's synthetic wake message. */
export function backgroundCompletionHint(message) {
  if (!message || message.type !== 'synthetic') return ''
  const metadata = message.metadata && typeof message.metadata === 'object' ? message.metadata : {}
  const text = typeof message.text === 'string' ? message.text : ''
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
  if (metadata.source !== 'shell' && !/<background-result\b/.test(typeof message.text === 'string' ? message.text : '')) return ''
  return backgroundId(message.text || '', metadata.jobID || metadata.shellID || '')
}

export function backgroundRunningHint(jobIds) {
  const ids = [...new Set((Array.isArray(jobIds) ? jobIds : []).filter((id) => typeof id === 'string' && id.length > 0))]
  if (ids.length === 0) return ''
  return `⏳ 后台任务运行中 · ${ids.join(', ')}\nOpenCode 会在任务完成后自动唤醒本会话继续处理。`
}
