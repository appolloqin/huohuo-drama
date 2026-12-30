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
import { decodeZhuqueBlocks } from '../src/common/novel/zhuque-block.js'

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

// 5b) 朱雀调用失败 → 本地同口径分类回退（同形结果，供去 AI 味块解码/定位/展示复用）
{
  const aiHeavyText = [
    '他目光扫过众人，嘴角勾起一抹冷笑，心中涌起一股寒意，仿佛一切都尽在掌握。',
    '夜色如墨，空气中弥漫着令人窒息的寂静，死寂笼罩着整座大厅。',
    '不是他不想走，而是没有退路。没有援兵，没有消息，只有沉默。',
    '他深吸一口气，缓缓地说：“再等等。”',
  ].join('\n').repeat(3)
  const failed = await detectTextWithZhuque(aiHeavyText, {
    config: testConfig,
    localFallback: true,
  })
  assert.equal(failed.provider, 'zhuque', 'local fallback keeps zhuque provider shape')
  assert.equal(failed.local_fallback, true, 'fallback result marked local_fallback')
  assert.match(String(failed.fallback_reason), /quota exceeded/, 'fallback carries remote reason')
  assert.match(String(failed.analysis_note), /本地近似分类/, 'analysis_note marks local fallback')
  assert.equal(failed.is_merge, false)
  assert.equal(failed.segment_count, failed.segments.length)
  assert.ok(failed.segments.length >= 2, 'long text splits into multiple windows')
  // 位置连续覆盖 trim 后全文
  assert.equal(failed.segments[0]!.position![0], 0)
  assert.equal(failed.segments[failed.segments.length - 1]!.position![1], aiHeavyText.trim().length)
  for (let i = 1; i < failed.segments.length; i++) {
    assert.equal(failed.segments[i]!.position![0], failed.segments[i - 1]!.position![1], 'contiguous positions')
  }
  // 邻块均分机制：可被 decodeZhuqueBlocks 解码
  const decoded = decodeZhuqueBlocks(
    failed.segments.map(s => ({ conf: s.conf, position: s.position, text: s.text })),
  )
  assert.equal(decoded.ok, true, `local fallback window confs must decode into blocks: ${decoded.reason || ''}`)
  assert.ok(decoded.residual <= 0.02, `local block decode residual ${decoded.residual}`)
  assert.equal(decoded.blocks.length, failed.segments.length - 1)
  // label 与 conf 阈值一致
  for (const seg of failed.segments) {
    if (seg.conf > 0.5) assert.notEqual(seg.label, 0, 'conf>0.5 must not be human')
    else assert.equal(seg.label, 0, 'conf<=0.5 must be human')
    if (seg.conf >= 0.8) assert.equal(seg.label_name, 'ai')
    else if (seg.conf > 0.5) assert.equal(seg.label_name, 'suspected_ai')
  }
  // ratio_confidence = 疑似+AI 原始字符占比；labels_ratio 按字符权重
  const totalChars = failed.segments.reduce((a, s) => a + s.char_count, 0)
  const riskChars = failed.segments.filter(s => s.label_name !== 'human').reduce((a, s) => a + s.char_count, 0)
  assert.ok(Math.abs(failed.ratio_confidence - riskChars / totalChars) < 0.001, 'ratio = risk char share')
  assert.ok(
    Math.abs(failed.labels_ratio.human + failed.labels_ratio.ai + failed.labels_ratio.suspected_ai - 1) < 0.002,
    'labels_ratio sums to 1',
  )
  assert.equal(failed.risk_segment_count, failed.segments.filter(s => s.label_name !== 'human').length)
  assert.equal(failed.usage.total_tokens, null)
  assert.ok(failed.softmax_confidence >= Math.max(...failed.segments.map(s => s.conf)) - 1e-9, 'softmax is block max')
  // 结构化 AI 文本应打到疑似/AI 区间（本地有定位能力）
  assert.ok(failed.ratio_confidence > 0.5, `AI-ish text should be flagged, got ${failed.ratio_confidence}`)

  // 明显人写的轻量文本：分更低
  const plain = await detectTextWithZhuque('他把碗搁在桌上，抬头看了眼门口，又低下头接着吃。', {
    config: testConfig,
    localFallback: true,
  })
  assert.equal(plain.local_fallback, true)
  assert.ok(plain.ratio_confidence < failed.ratio_confidence, 'plain text scores lower than AI-ish text')
  assert.equal(plain.segments.length, 1, 'short text = single window')

  // collectZhuqueRiskRawSpans 可直接消费本地回退结果
  const localSpans = collectZhuqueRiskRawSpans(failed, aiHeavyText, { borderConf: 0.45 })
  assert.ok(localSpans.length >= 1, 'risk spans collectable from local fallback result')

  // is_merge=true：相邻同标签窗合并为展示段，位置仍连续
  const merged = await detectTextWithZhuque(aiHeavyText, {
    config: testConfig,
    localFallback: true,
    isMerge: true,
  })
  assert.equal(merged.is_merge, true)
  assert.ok(merged.segments.length >= 1 && merged.segments.length <= failed.segments.length)
  for (let i = 1; i < merged.segments.length; i++) {
    assert.notEqual(merged.segments[i]!.label, merged.segments[i - 1]!.label, 'merged adjacent labels differ')
    assert.equal(merged.segments[i]!.position![0], merged.segments[i - 1]!.position![1])
  }
  assert.equal(merged.segments[0]!.order, 1)

  // 缺 Key 仍按配置错误抛出（不静默回退）
  await assert.rejects(
    () => detectTextWithZhuque(aiHeavyText, {
      config: { ...testConfig, api_key: '' },
      localFallback: true,
    }),
    /API Key/,
  )
}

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
