/* Visible transcript text for failures OpenCode itself reports to its TUI.
 *
 * OpenCode stores provider failures on an assistant message (`finish:'error'`
 * plus `error`) and still emits a terminal idle. The TUI renders that as a
 * message. External mirroring and DSH-originated execution must render the
 * same text instead of turning a provider response into an ACP protocol
 * failure such as ACP_PROMPT_FAILED.
 */

function text(value) { return typeof value === 'string' ? value.trim() : '' }

export function openCodeFailureText(message) {
  if (!message || typeof message !== 'object') return ''
  const failure = message.error && typeof message.error === 'object'
    ? message.error
    : (message.finish === 'error' ? { message: 'OpenCode assistant failed without error details' } : null)
  if (!failure) return ''
  const reason = text(failure.message) || text(failure.type) || 'unknown error'
  if (failure.type === 'provider.free-limit') {
    return '⚠ OpenCode 免费模型额度已用完（HTTP 429）：今日免费消息已用完。请在 OpenCode 中切换其他模型，或用 /connect 升级 OpenCode Go。'
  }
  const status = Number.isFinite(failure.status) && failure.status >= 400 ? `（HTTP ${failure.status}）` : ''
  return `⚠ OpenCode 错误${status}：${reason}`
}
