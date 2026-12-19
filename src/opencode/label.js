/** Legacy title marker from 0.1.13; stripped on sight during migration. */
export const OPEN_CODE_TITLE_PREFIX = 'OC · '

/** DSH title mirrors the original OpenCode title; identity comes from the row icon instead. */
export function openCodeDisplayTitle(title) {
  let original = typeof title === 'string' ? title.trim() : ''
  while (original.startsWith(OPEN_CODE_TITLE_PREFIX)) original = original.slice(OPEN_CODE_TITLE_PREFIX.length).trim()
  if (!original) original = typeof title === 'string' && title.trim() ? title.trim() : 'OpenCode 会话'
  return original
}
