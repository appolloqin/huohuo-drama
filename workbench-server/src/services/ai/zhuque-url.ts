/**
 * 腾讯朱雀 AIGC 文本检测（EdgeOne Makers 网关）URL / 常量。
 * 纯函数模块，供检测服务与设置页连通性探测共用，避免引入文件解析等重依赖。
 */
export const ZHUQUE_SERVICE_TYPE = 'detect'
export const ZHUQUE_PROVIDER = 'zhuque'
export const ZHUQUE_DEFAULT_MODEL = 'zhuque-text'
export const ZHUQUE_CLASSIFY_URL = 'https://ai-gateway.edgeone.link/v1/providers/zhuque-text/classify'

/**
 * 根据配置的 Base URL 推导朱雀 classify 完整地址：
 * - 已以 /classify 结尾：原样使用；
 * - 含 /providers/<model>：补 /classify；
 * - 以 /v1 结尾：补 /providers/<model>/classify；
 * - 其他（网关根）：补 /v1/providers/<model>/classify。
 */
export function resolveZhuqueClassifyUrl(baseUrl?: string | null, model?: string | null): string {
  const raw = String(baseUrl || '').trim().replace(/\/+$/, '')
  if (!raw) return ZHUQUE_CLASSIFY_URL
  if (/\/classify$/i.test(raw)) return raw
  const modelName = String(model || '').trim().replace(/^\/+/, '') || ZHUQUE_DEFAULT_MODEL
  if (/\/providers\/[^/]+$/i.test(raw)) return `${raw}/classify`
  if (/\/v1\/providers\/[^/]+$/i.test(raw)) return `${raw}/classify`
  if (/\/v1$/i.test(raw)) return `${raw}/providers/${modelName}/classify`
  return `${raw}/v1/providers/${modelName}/classify`
}
