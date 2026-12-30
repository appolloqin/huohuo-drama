/**
 * 腾讯朱雀 AIGC 文本检测（经 EdgeOne Makers 网关）。
 *
 * 文档：https://makers.edgeone.link/document/models-vendors-zhuque
 * 接口：POST https://ai-gateway.edgeone.link/v1/providers/zhuque-text/classify
 * 鉴权：Authorization: Bearer <API Key>
 *
 * 配置来源：设置 → AI 服务 → 检测模型（service_type='detect'，provider='zhuque'）
 * 不再读取 .env；由管理员在设置页新增「检测模型」并填写 Base URL / API Key / 模型。
 *
 * 本文件只负责调用官方接口并把结果整理成前端可展示/可导出报告的稳定结构；
 * 与站内启发式检测（ai-text-detection / ai-detect-hub）互不干扰。
 */
import fs from 'fs'
import path from 'path'
import { countNovelChars } from '../../common/novel/novel-char-limit.js'
import { logTaskWarn } from '../../common/task/task-logger.js'
import * as aiServiceConfigsRepo from '../../db/repos/ai-service-configs/index.js'
import { extractTextFromFile, isSupportedTextFile } from './ai-detect-document.js'
import { classifyTextLocallyAsZhuque } from './ai-detect-zhuque-local.js'
import {
  ZHUQUE_CLASSIFY_URL,
  ZHUQUE_DEFAULT_MODEL,
  ZHUQUE_PROVIDER,
  ZHUQUE_SERVICE_TYPE,
  resolveZhuqueClassifyUrl,
} from './zhuque-url.js'

export {
  ZHUQUE_CLASSIFY_URL,
  ZHUQUE_DEFAULT_MODEL,
  ZHUQUE_PROVIDER,
  ZHUQUE_SERVICE_TYPE,
  resolveZhuqueClassifyUrl,
}

/** 单次提交最大字符数（超出截取前部并提示；朱雀按字符数计 usage token） */
export const ZHUQUE_MAX_CHARS = 200000
const ZHUQUE_TIMEOUT_MS = 60000

const MAX_PLAIN_FILE_BYTES = 8 * 1024 * 1024
const MAX_DOCUMENT_FILE_BYTES = 15 * 1024 * 1024

/** 朱雀 label 映射：0 人工 / 1 AI / 2 疑似 AI */
export type ZhuqueLabel = 'human' | 'ai' | 'suspected_ai'

const LABEL_NAMES: Record<number, ZhuqueLabel> = {
  0: 'human',
  1: 'ai',
  2: 'suspected_ai',
}

export type ZhuqueSegment = {
  /** 接口返回的 order（1 起；缺省按数组顺序补） */
  order: number
  /** 原始 label：0/1/2 */
  label: number
  label_name: ZhuqueLabel
  /** 该段置信度 0~1 */
  conf: number
  text: string
  /** 原文中的起止下标区间（0 起，左闭右开）；接口未给时为 null */
  position: [number, number] | null
  char_count: number
}

export type ZhuqueDetectResult = {
  provider: 'zhuque'
  status: string
  text_chars: number
  is_merge: boolean
  /** 整体置信度（越大越可能命中风险） */
  softmax_confidence: number
  /** 整体疑似风险内容占比 */
  ratio_confidence: number
  labels_ratio: {
    human: number
    ai: number
    suspected_ai: number
    raw: Record<string, number>
  }
  segments: ZhuqueSegment[]
  segment_count: number
  risk_segment_count: number
  usage: {
    total_tokens: number | null
    makers_total_tokens: number | null
  }
  detected_at: string
  elapsed_ms: number
  analysis_note?: string
  msg?: string
  /** true 表示朱雀接口调用失败后走了本地同口径启发式分类（非官方结果） */
  local_fallback?: boolean
  /** 触发本地回退的远程错误信息 */
  fallback_reason?: string
}

export type ZhuqueFileDetectResult = ZhuqueDetectResult & {
  source_type: 'file'
  source_name: string
  transcript: string
}

/** 官方接口原始响应（字段做宽松解析，避免上游小改动导致崩溃） */
export type ZhuqueApiRaw = {
  status?: string
  softmax_confidence?: number | string
  ratio_confidence?: number | string
  labels_ratio?: Record<string, number | string>
  segment_labels?: Array<{
    text?: string
    label?: number | string
    conf?: number | string
    order?: number | string
    position?: Array<number | string>
  }>
  usage?: { total_tokens?: number | string }
  msg?: string
  makers_models_usage?: { total_tokens?: number | string }
}

/** 运行时配置（来自设置 → AI 服务 → 检测模型） */
export type ZhuqueRuntimeConfig = {
  service_config_id: number
  name: string
  provider: string
  /** 原始配置的 Base URL（可能是完整 classify 地址、/v1 或网关根） */
  base_url: string
  model: string
  api_key: string
  /** 实际请求的完整分类接口地址 */
  classify_url: string
}

export type ZhuqueConfigResolution =
  | { configured: true; config: ZhuqueRuntimeConfig }
  | { configured: false; reason: string; config?: undefined }

function firstModelName(raw: string | null | undefined): string {
  const s = String(raw || '').trim()
  if (!s) return ''
  try {
    const parsed = JSON.parse(s)
    if (Array.isArray(parsed)) return String(parsed[0] || '').trim()
    if (typeof parsed === 'string') return parsed.trim()
  } catch {
    // 兼容非 JSON 的纯字符串（历史数据）
  }
  return s.split(',')[0].trim()
}

/**
 * 从「设置 → AI 服务 → 检测模型」读取启用的朱雀配置。
 * 选取规则：service_type='detect' 且启用，优先 provider='zhuque'，按优先级降序、id 升序。
 */
export async function resolveZhuqueConfig(): Promise<ZhuqueConfigResolution> {
  let rows: Awaited<ReturnType<typeof aiServiceConfigsRepo.listServiceConfigsByType>> = []
  try {
    rows = await aiServiceConfigsRepo.listServiceConfigsByType(ZHUQUE_SERVICE_TYPE)
  } catch (err: any) {
    return {
      configured: false,
      reason: `读取检测模型配置失败：${err?.message || '数据库异常'}`,
    }
  }
  const active = rows
    .filter(r => Boolean(r.isActive))
    .sort((a, b) => (Number(b.priority) || 0) - (Number(a.priority) || 0) || (Number(a.id) || 0) - (Number(b.id) || 0))
  if (!active.length) {
    return {
      configured: false,
      reason: '尚未配置检测模型：请在「设置 → AI 服务 → 检测模型」新增服务商「朱雀检测」并填写 API Key',
    }
  }
  const row = active.find(r => String(r.provider || '').toLowerCase() === ZHUQUE_PROVIDER) || active[0]
  const apiKey = String(row.apiKey || '').trim()
  if (!apiKey) {
    return {
      configured: false,
      reason: '检测模型已存在但未填写 API Key：请在「设置 → AI 服务 → 检测模型」补全后重试',
    }
  }
  const baseUrl = String(row.baseUrl || '').trim() || ZHUQUE_CLASSIFY_URL
  const model = firstModelName(row.model) || ZHUQUE_DEFAULT_MODEL
  return {
    configured: true,
    config: {
      service_config_id: Number(row.id),
      name: String(row.name || ''),
      provider: String(row.provider || ZHUQUE_PROVIDER),
      base_url: baseUrl,
      model,
      api_key: apiKey,
      classify_url: resolveZhuqueClassifyUrl(baseUrl, model),
    },
  }
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0
  return Math.max(0, Math.min(1, v))
}

function toNum(v: unknown, fallback = 0): number {
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}

function toNullableNum(v: unknown): number | null {
  if (v == null || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

/**
 * 朱雀官方响应 segment_labels[].position 实测格式为 [起点, 长度]（不是 [起点, 终点]）：
 * 例：2589 字稿 10 段返回 [0,262] [262,264] [526,258] …，起点累加正好等于全文长度。
 * 这里统一换算成前端/手术定位常用的 [start, end) 区间，并返回长度。
 */
export function parseZhuquePosition(raw: unknown): { position: [number, number]; length: number } | null {
  if (!Array.isArray(raw) || raw.length < 2) return null
  const start = Number(raw[0])
  const length = Number(raw[1])
  if (!Number.isFinite(start) || !Number.isFinite(length)) return null
  const safeStart = Math.max(0, Math.round(start))
  const safeLength = Math.max(0, Math.round(length))
  return { position: [safeStart, safeStart + safeLength], length: safeLength }
}

/** 把官方响应整理成稳定结构（可独立测试） */
export function normalizeZhuqueApiResponse(
  raw: ZhuqueApiRaw,
  meta: { text_chars: number; is_merge: boolean; elapsed_ms: number },
): ZhuqueDetectResult {
  const rawRatios: Record<string, number> = {}
  if (raw.labels_ratio && typeof raw.labels_ratio === 'object') {
    for (const [k, v] of Object.entries(raw.labels_ratio)) {
      rawRatios[String(k)] = clamp01(toNum(v))
    }
  }
  const humanRatio = rawRatios['0'] ?? 0
  const aiRatio = rawRatios['1'] ?? 0
  const suspectedRatio = rawRatios['2'] ?? 0

  const segments: ZhuqueSegment[] = (Array.isArray(raw.segment_labels) ? raw.segment_labels : [])
    .map((item, idx) => {
      const label = toNum(item?.label, 0)
      const parsedPos = parseZhuquePosition(item?.position)
      const text = typeof item?.text === 'string' ? item.text : ''
      const orderRaw = toNum(item?.order, 0)
      return {
        order: orderRaw > 0 ? orderRaw : idx + 1,
        label,
        label_name: LABEL_NAMES[label] ?? 'human',
        conf: clamp01(toNum(item?.conf)),
        text,
        position: parsedPos ? parsedPos.position : null,
        char_count: parsedPos ? parsedPos.length : countNovelChars(text),
      }
    })
    .sort((a, b) => a.order - b.order)
    // order 可能重复（上游偶发），保底按位置再排一次
    .map((seg, idx) => ({ ...seg, order: Number.isFinite(seg.order) && seg.order > 0 ? seg.order : idx + 1 }))

  const ratioRaw = toNullableNum(raw.ratio_confidence)
  const ratioConfidence = clamp01(ratioRaw ?? (aiRatio + suspectedRatio))
  const softmaxRaw = toNullableNum(raw.softmax_confidence)

  return {
    provider: 'zhuque',
    status: typeof raw.status === 'string' && raw.status ? raw.status : 'success',
    text_chars: meta.text_chars,
    is_merge: meta.is_merge,
    softmax_confidence: clamp01(softmaxRaw ?? 0),
    ratio_confidence: ratioConfidence,
    labels_ratio: {
      human: humanRatio,
      ai: aiRatio,
      suspected_ai: suspectedRatio,
      raw: rawRatios,
    },
    segments,
    segment_count: segments.length,
    risk_segment_count: segments.filter(s => s.label_name !== 'human').length,
    usage: {
      total_tokens: toNullableNum(raw.usage?.total_tokens),
      makers_total_tokens: toNullableNum(raw.makers_models_usage?.total_tokens),
    },
    detected_at: new Date().toISOString(),
    elapsed_ms: meta.elapsed_ms,
    msg: typeof raw.msg === 'string' ? raw.msg : '',
  }
}

function extractErrorMessage(rawBody: string, json: any, status: number): string {
  const fromJson = json && typeof json === 'object'
    ? (json.msg || json.message || json.error?.message || json.error)
    : ''
  const msg = typeof fromJson === 'string' && fromJson.trim()
    ? fromJson.trim()
    : (rawBody || '').trim().slice(0, 200)
  return `朱雀检测接口错误（HTTP ${status}）${msg ? `：${msg}` : ''}`
}

async function callZhuqueClassify(
  text: string,
  isMerge: boolean,
  cfg: ZhuqueRuntimeConfig,
): Promise<ZhuqueApiRaw> {
  const apiKey = String(cfg.api_key || '').trim()
  if (!apiKey) {
    throw new Error('朱雀检测未配置：请在「设置 → AI 服务 → 检测模型」填写 API Key')
  }
  const url = resolveZhuqueClassifyUrl(cfg.base_url, cfg.model)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ZHUQUE_TIMEOUT_MS)
  let resp: Response
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text, is_merge: isMerge }),
      signal: controller.signal,
    })
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      throw new Error('朱雀检测请求超时，请稍后重试或缩短文本')
    }
    throw new Error(`朱雀检测请求失败：${err?.message || '网络异常'}`)
  } finally {
    clearTimeout(timer)
  }

  const rawBody = await resp.text().catch(() => '')
  let json: any = null
  try {
    json = rawBody ? JSON.parse(rawBody) : null
  } catch {
    json = null
  }
  if (!resp.ok) {
    throw new Error(extractErrorMessage(rawBody, json, resp.status))
  }
  if (!json || typeof json !== 'object') {
    throw new Error('朱雀检测接口返回格式异常（非 JSON）')
  }
  if (typeof json.status === 'string' && json.status !== 'success') {
    throw new Error(`朱雀检测失败：${json.msg || json.status}`)
  }
  return json as ZhuqueApiRaw
}

function clampZhuqueText(raw: string): { text: string; note?: string } {
  const trimmed = String(raw || '').trim()
  if (!trimmed) throw new Error('请输入待检测文本')
  const chars = countNovelChars(trimmed)
  if (chars <= ZHUQUE_MAX_CHARS) return { text: trimmed }
  const sliced = [...trimmed].slice(0, ZHUQUE_MAX_CHARS).join('')
  return {
    text: sliced,
    note: `文本超过 ${ZHUQUE_MAX_CHARS} 字，已截取前部提交朱雀检测`,
  }
}

async function requireZhuqueConfig(override?: ZhuqueRuntimeConfig): Promise<ZhuqueRuntimeConfig> {
  if (override) return override
  const resolved = await resolveZhuqueConfig()
  if (!resolved.configured) throw new Error(resolved.reason)
  return resolved.config
}

/**
 * 将朱雀逐段结果换算成去 AI 味手术可用的原文区间。
 * - 只挑疑似/AI 段，以及贴近阈值的贴线段（默认 conf ≥ 0.45）；
 * - 朱雀提交时会 trim 首尾空白，position 相对 trim 后文本，这里补回前导空白偏移；
 * - position 缺失/越界时按段文本在原文中定位兜底。
 */
export function collectZhuqueRiskRawSpans(
  result: ZhuqueDetectResult,
  text: string,
  opts?: { borderConf?: number },
): Array<{ start: number; end: number }> {
  const raw = String(text || '')
  const submitted = raw.trim()
  const lead = raw.length - raw.trimStart().length
  const borderConf = opts?.borderConf ?? 0.45
  const spans: Array<{ start: number; end: number }> = []
  for (const seg of result.segments) {
    if (seg.label_name === 'human' && seg.conf < borderConf) continue
    let start = -1
    let end = -1
    if (seg.position) {
      const [s, e] = seg.position
      if (Number.isFinite(s) && Number.isFinite(e) && e > s && s < submitted.length) {
        start = lead + s
        end = lead + Math.min(e, submitted.length)
      }
    }
    if (start < 0 && seg.text.trim()) {
      const needle = seg.text.trim().slice(0, 32)
      const idx = raw.indexOf(needle)
      if (idx >= 0) {
        start = idx
        end = Math.min(raw.length, idx + seg.text.length)
      }
    }
    if (start >= 0 && end > start) spans.push({ start, end })
  }
  return spans
}

export type ZhuqueDetectCallOptions = {
  isMerge?: boolean
  config?: ZhuqueRuntimeConfig
  /**
   * 远程调用失败（超时/网络/HTTP 错误/返回异常）时，回退到本地同口径启发式分类，
   * 输出与官方响应完全同形的 ZhuqueDetectResult（local_fallback=true）。
   * 默认 false：保持原有「失败即抛错」契约；未配置/缺 Key/空文本仍按配置/参数错误抛出。
   */
  localFallback?: boolean
}

/** 本地回退不应吞掉的错误：配置缺失/缺 Key/空输入属于参数或配置问题，不是远程调用失败 */
function shouldSkipLocalFallback(message: string): boolean {
  return /未配置|API Key|请输入待检测文本/.test(message)
}

export async function detectTextWithZhuque(
  text: string,
  opts?: ZhuqueDetectCallOptions,
): Promise<ZhuqueDetectResult> {
  const { text: content, note } = clampZhuqueText(text)
  const isMerge = opts?.isMerge === true
  const cfg = await requireZhuqueConfig(opts?.config)
  const startedAt = Date.now()
  try {
    const raw = await callZhuqueClassify(content, isMerge, cfg)
    const elapsed = Date.now() - startedAt
    const result = normalizeZhuqueApiResponse(raw, {
      text_chars: countNovelChars(content),
      is_merge: isMerge,
      elapsed_ms: elapsed,
    })
    if (note) result.analysis_note = note
    return result
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    if (!opts?.localFallback || shouldSkipLocalFallback(reason)) throw err
    const elapsed = Date.now() - startedAt
    logTaskWarn('AiDetect', 'zhuque-local-fallback', {
      reason: reason.slice(0, 200),
      chars: countNovelChars(content),
      isMerge,
      elapsed_ms: elapsed,
    })
    const local = classifyTextLocallyAsZhuque(content, {
      isMerge,
      elapsedMs: elapsed,
      reason,
    })
    if (note) local.analysis_note = `${local.analysis_note}；${note}`
    return local
  }
}

/** 文件上传：提取正文后提交朱雀检测（支持 txt/md/pdf/docx 等，同文件检测口径） */
export async function detectTextFileWithZhuque(
  absPath: string,
  originalName: string,
  opts?: ZhuqueDetectCallOptions,
): Promise<ZhuqueFileDetectResult> {
  const ext = path.extname(originalName).toLowerCase()
  if (!isSupportedTextFile(ext)) {
    throw new Error('不支持的文件类型，请上传 txt、md、pdf、docx 等')
  }
  const stat = fs.statSync(absPath)
  const isDocument = ext === '.pdf' || ext === '.doc' || ext === '.docx'
  const maxBytes = isDocument ? MAX_DOCUMENT_FILE_BYTES : MAX_PLAIN_FILE_BYTES
  if (stat.size > maxBytes) {
    throw new Error(isDocument
      ? '文档过大，请上传 15MB 以内的 PDF/Word'
      : '文本文件过大，请上传 8MB 以内的文件')
  }
  const raw = await extractTextFromFile(absPath, originalName)
  const { text: content, note } = clampZhuqueText(raw)
  const result = await detectTextWithZhuque(content, opts)
  const notes = [isDocument ? '已从 PDF/Word 提取正文' : '', note].filter(Boolean)
  if (notes.length) result.analysis_note = notes.join('；')
  return {
    ...result,
    source_type: 'file',
    source_name: originalName,
    transcript: content,
  }
}
