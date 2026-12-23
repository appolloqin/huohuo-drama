/**
 * 更新配置时：未填写的 API Key 视为未修改，沿用已有值。
 */
export function resolveUpdatedApiKey(incoming: unknown, existing?: string | null): string {
  const next = typeof incoming === 'string' ? incoming.trim() : ''
  if (next) return next
  return String(existing || '').trim()
}
