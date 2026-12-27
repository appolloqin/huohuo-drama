import assert from 'node:assert/strict'
import {
  collectZhuqueRiskRawSpans,
  detectTextWithZhuque,
  normalizeZhuqueApiResponse,
  parseZhuquePosition,
  resolveZhuqueClassifyUrl,
  ZHUQUE_CLASSIFY_URL,
  type ZhuqueRuntimeConfig,
} from '../src/services/ai/ai-detect-zhuque.js'
import { buildProviderProbeSpec, runProviderConnectivityProbe } from '../src/routes/ai/ai-config-probe.js'

// 1) 纯函数：官方响应 → 稳定结构
// position 实测为 [起点, 长度]（不是 [起点, 终点]）：
// 2589 字稿返回 [0,262] [262,264] [526,258] …，起点累加等于全文长度。
assert.deepEqual(parseZhuquePosition([0, 262]), { position: [0, 262], length: 262 })
assert.deepEqual(parseZhuquePosition([262, 264]), { position: [262, 526], length: 264 })
assert.deepEqual(parseZhuquePosition([526, 258]), { position: [526, 784], length: 258 })
assert.equal(parseZhuquePosition([1]), null)

const normalized = normalizeZhuqueApiResponse(
  {
    status: 'success',
    softmax_confidence: 0.82,
    ratio_confidence: 0.67,
    labels_ratio: { '0': 0.33, '1': 0.5, '2': 0.17 },
    segment_labels: [
      { text: '第二段', label: 1, conf: 0.9, order: 2, position: [3, 3] },
      { text: '第一段', label: 0, conf: 0.05, order: 1, position: [0, 3] },
      { text: '第三段', label: 2, conf: 0.6, order: 3, position: [6, 3] },
    ],
    usage: { total_tokens: 11 },
    msg: '',
    makers_models_usage: { total_tokens: 8 },
  },
  { text_chars: 9, is_merge: false, elapsed_ms: 12 },
)
assert.equal(normalized.provider, 'zhuque')
assert.equal(normalized.labels_ratio.human, 0.33)
assert.equal(normalized.labels_ratio.ai, 0.5)
assert.equal(normalized.labels_ratio.suspected_ai, 0.17)
assert.equal(normalized.ratio_confidence, 0.67)
assert.equal(normalized.softmax_confidence, 0.82)
assert.equal(normalized.segments.length, 3)
assert.deepEqual(normalized.segments.map(s => s.order), [1, 2, 3])
assert.equal(normalized.segments[0].label_name, 'human')
assert.equal(normalized.segments[1].label_name, 'ai')
assert.equal(normalized.segments[2].label_name, 'suspected_ai')
assert.deepEqual(normalized.segments.map(s => s.position), [[0, 3], [3, 6], [6, 9]])
assert.deepEqual(normalized.segments.map(s => s.char_count), [3, 3, 3])
assert.equal(normalized.risk_segment_count, 2)
assert.equal(normalized.usage.total_tokens, 11)
assert.equal(normalized.usage.makers_total_tokens, 8)

// 风险区间换算：保留贴线窗；前导空白按 trim 偏移补回；position 缺失按文本兜底
const spanText = '　　第一段内容。第二段内容。第三段内容。'
const spanResult = normalizeZhuqueApiResponse(
  {
    status: 'success',
    ratio_confidence: 0.5,
    labels_ratio: { '0': 0.5, '1': 0, '2': 0.5 },
    segment_labels: [
      { text: '第一段内容。', label: 0, conf: 0.47, order: 1, position: [0, 6] },
      { text: '第二段内容。', label: 2, conf: 0.7, order: 2, position: [6, 6] },
      { text: '第三段内容。', label: 0, conf: 0.1, order: 3, position: [12, 6] },
    ],
  },
  { text_chars: spanText.trim().length, is_merge: false, elapsed_ms: 1 },
)
const spans = collectZhuqueRiskRawSpans(spanResult, spanText, { borderConf: 0.45 })
assert.equal(spans.length, 2)
assert.deepEqual(spans[0], { start: 2, end: 8 })
assert.deepEqual(spans[1], { start: 8, end: 14 })
// 仅取严格疑似窗时排除贴线 human 窗
const strictSpans = collectZhuqueRiskRawSpans(spanResult, spanText, { borderConf: 0.5 })
assert.equal(strictSpans.length, 1)
assert.deepEqual(strictSpans[0], { start: 8, end: 14 })

// ratio_confidence 缺省时用 ai + suspected 兜底
const fallback = normalizeZhuqueApiResponse(
  { status: 'success', labels_ratio: { '0': 0.2, '1': 0.3, '2': 0.5 }, segment_labels: [] },
  { text_chars: 2, is_merge: true, elapsed_ms: 1 },
)
assert.equal(fallback.ratio_confidence, 0.8)

// 2) Base URL → classify 地址推导
assert.equal(resolveZhuqueClassifyUrl(''), ZHUQUE_CLASSIFY_URL)
assert.equal(
  resolveZhuqueClassifyUrl('https://ai-gateway.edgeone.link/v1/providers/zhuque-text/classify', 'zhuque-text'),
  ZHUQUE_CLASSIFY_URL,
)
assert.equal(
  resolveZhuqueClassifyUrl('https://ai-gateway.edgeone.link/v1', 'zhuque-text'),
  ZHUQUE_CLASSIFY_URL,
)
assert.equal(
  resolveZhuqueClassifyUrl('https://ai-gateway.edgeone.link/v1/providers/zhuque-text', 'zhuque-text'),
  ZHUQUE_CLASSIFY_URL,
)
assert.equal(
  resolveZhuqueClassifyUrl('https://ai-gateway.edgeone.link', 'zhuque-text'),
  'https://ai-gateway.edgeone.link/v1/providers/zhuque-text/classify',
)

const testConfig: ZhuqueRuntimeConfig = {
  service_config_id: 1,
  name: 'zhuque-detect',
  provider: 'zhuque',
  base_url: 'https://ai-gateway.edgeone.link/v1/providers/zhuque-text/classify',
  model: 'zhuque-text',
  api_key: 'test-key',
  classify_url: ZHUQUE_CLASSIFY_URL,
}

// 3) 缺 Key 应报错（显式 config 无 key）
await assert.rejects(
  () => detectTextWithZhuque('hello world', { config: { ...testConfig, api_key: '' } }),
  /API Key/,
)

// 4) 请求 URL / 鉴权头 / is_merge / 响应解析
const origFetch = globalThis.fetch
let captured: { url: string; init: RequestInit } | null = null
globalThis.fetch = (async (url: any, init: any) => {
  captured = { url: String(url), init }
  return new Response(JSON.stringify({
    status: 'success',
    softmax_confidence: 0.0019,
    ratio_confidence: 0,
    labels_ratio: { '0': 1, '1': 0, '2': 0 },
    segment_labels: [{ text: 'hello world', label: 0, conf: 0.0019, order: 1, position: [0, 11] }],
    usage: { total_tokens: 50 },
    msg: '',
    makers_models_usage: { total_tokens: 30 },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } })
}) as typeof fetch

const result = await detectTextWithZhuque('hello world', { config: testConfig })
assert.ok(captured)
assert.equal(captured!.url, ZHUQUE_CLASSIFY_URL)
const headers = captured!.init.headers as Record<string, string>
assert.equal(headers.Authorization, 'Bearer test-key')
assert.equal(headers['Content-Type'], 'application/json')
assert.deepEqual(JSON.parse(String(captured!.init.body)), { text: 'hello world', is_merge: false })
assert.equal(result.ratio_confidence, 0)
assert.equal(result.softmax_confidence, 0.0019)
assert.equal(result.segments[0].text, 'hello world')
assert.equal(result.usage.makers_total_tokens, 30)

// is_merge 可透传
await detectTextWithZhuque('hello world', { config: testConfig, isMerge: true })
assert.equal(JSON.parse(String(captured!.init.body)).is_merge, true)

// 5) HTTP 错误信息透出
globalThis.fetch = (async () => new Response(JSON.stringify({ status: 'error', msg: 'quota exceeded' }), {
  status: 429,
  headers: { 'Content-Type': 'application/json' },
})) as typeof fetch
await assert.rejects(() => detectTextWithZhuque('hello world', { config: testConfig }), /quota exceeded/)

// 6) 设置页连通性探测 spec
const probeSpec = buildProviderProbeSpec('detect', 'zhuque', testConfig.base_url, 'zhuque-text', 'test-key')
assert.equal(probeSpec.method, 'POST')
assert.equal(probeSpec.url, ZHUQUE_CLASSIFY_URL)
assert.equal(probeSpec.headers.Authorization, 'Bearer test-key')
assert.equal(probeSpec.headers['Content-Type'], 'application/json')
assert.deepEqual(probeSpec.body, { text: 'hello world', is_merge: true })

// 7) 连通性探测成功 / 失败判定
globalThis.fetch = (async () => new Response(JSON.stringify({
  status: 'success',
  segment_labels: [{ text: 'hello world', label: 0, conf: 0.01, order: 1, position: [0, 11] }],
  usage: { total_tokens: 11 },
  makers_models_usage: { total_tokens: 8 },
}), { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch
const okProbe = await runProviderConnectivityProbe({
  service_type: 'detect',
  provider: 'zhuque',
  base_url: testConfig.base_url,
  model: ['zhuque-text'],
  api_key: 'test-key',
})
assert.equal(okProbe.reachable, true)
assert.equal(okProbe.status, 200)
assert.match(okProbe.message, /连通成功/)

// 未填 key 直接提示
const noKeyProbe = await runProviderConnectivityProbe({
  service_type: 'detect',
  provider: 'zhuque',
  base_url: testConfig.base_url,
  model: ['zhuque-text'],
  api_key: '',
})
assert.equal(noKeyProbe.reachable, false)
assert.match(noKeyProbe.message, /API Key/)

// 鉴权失败（401）不可达
globalThis.fetch = (async () => new Response(JSON.stringify({ status: 'error', msg: 'invalid api key' }), {
  status: 401,
  headers: { 'Content-Type': 'application/json' },
})) as typeof fetch
const badProbe = await runProviderConnectivityProbe({
  service_type: 'detect',
  provider: 'zhuque',
  base_url: testConfig.base_url,
  model: ['zhuque-text'],
  api_key: 'bad-key',
})
assert.equal(badProbe.reachable, false)
assert.equal(badProbe.status, 401)
assert.match(badProbe.message, /invalid api key/)

globalThis.fetch = origFetch
console.log('verify-ai-detect-zhuque OK')
process.exit(0)
