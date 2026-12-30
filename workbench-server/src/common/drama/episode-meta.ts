/** 章节级 metadata（存于 episodes.metadata JSON） */

import {
  normalizeChapterEndSnapshot,
  normalizeContinuityLedger,
  type ChapterEndSnapshot,
  type NovelContinuityLedger,
} from '../novel/novel-continuity-state.js'
import type { ContinuityCheckResult, ContinuityRewriteLogEntry } from '../novel/novel-continuity-state.js'
import {
  normalizeChapterStateCard,
  type ChapterStateCard,
} from '../novel/novel-state-card.js'
import { parseJsonColumnObject, type JsonColumnInput } from '../db/parse-json-column.js'
import {
  HUMANIZE_TARGET_MIN,
  HUMANIZE_TARGET_MAX,
} from '../novel/novel-detect-calib.js'
import type { PlatformWindowReport } from '../novel/ai-detect-window.js'

export type { ContinuityCheckResult }

/** 朱雀判定下仍不合格（非人工）的分段，供下次去 AI 味继续定点处理 */
export type ZhuqueHumanizeRemainingItem = {
  /** 朱雀分段序号（1 起） */
  index: number
  /** 保存时正文中的原始字符区间（左闭右开）；正文改写后可能失效，匹配时以 text 为准 */
  char_start: number
  char_end: number
  label: 'human' | 'ai' | 'suspected_ai'
  conf: number
  /** 相邻块分最大值（邻块平均解码；0~1），仅作诊断 */
  block_conf?: number
  /** 该段原文摘录（用于下次点击时优先定位继续修改） */
  text?: string
  reason?: string
}

/** 去 AI 味后的朱雀官方检测摘要（人工/AI/疑似 AI 占比 + 未合格项） */
export type ZhuqueHumanizeSummary = {
  ratio_confidence: number
  softmax_confidence: number
  labels_ratio: {
    human: number
    ai: number
    suspected_ai: number
  }
  risk_segment_count: number
  segment_count: number
  /** 本次改写后仍不合格（label != human）的分段；下次点击去 AI 味优先继续修改 */
  remaining: ZhuqueHumanizeRemainingItem[]
  remaining_count: number
  /** 改前基线（有改写时用于对照） */
  baseline_ratio_confidence?: number
  baseline_labels_ratio?: {
    human: number
    ai: number
    suspected_ai: number
  }
  attempts?: number
  accepted?: number
  checked_at?: string
}

export type EpisodeAiDetection = {
  probability: number
  confidence: 'low' | 'medium' | 'high'
  verdict: 'likely_human' | 'mixed' | 'likely_ai'
  char_count: number
  content_hash: string
  detected_at: string
  signals: Array<{ key: string; score: number }>
  method?: string
  elapsed_ms?: number
  perplexity?: number
  mean_logprob?: number
  analyzed_tokens?: number
  sampled_char_count?: number
  fallback_reason?: string
  suggestions?: Array<{
    kind: string
    signal_key: string
    excerpt: string
    char_start?: number
    char_end?: number
    line_number?: number
    paragraph_index?: number
    sentence_index?: number
    char_offset?: number
    match_text?: string
    phrase?: string
    count?: number
    bigram?: string
  }>
  /** 自动去 AI 味精修轮次 */
  humanize_attempts?: number
  /** 是否压到 humanize_target */
  humanize_passed?: boolean
  humanize_target?: number
  humanize_warning?: string
  /** 朱雀官方检测摘要：人工/AI/疑似 AI 占比 + 本次仍未合格的分段（手动去 AI 味写入） */
  zhuque_detection?: ZhuqueHumanizeSummary
  same_family_detect?: boolean
  ai_detect_warning?: string
  writing_model?: string
  perplexity_model?: string
  /** 朱雀式分段摘要（落库瘦身，通常无 text） */
  segments?: Array<{
    index: number
    char_start: number
    char_end: number
    aigc: number
    band: 'human' | 'suspected' | 'ai'
    probability: number
    perplexity?: number
  }>
  high_band_count?: number
  /** 平台窗口模拟：约 240 字句末窗 + conf>0.50 判疑似 + 原始字符加权 ai_score */
  platform_window?: PlatformWindowReport
  sampling?: {
    windows: Array<{
      label: string
      char_start: number
      char_end: number
      perplexity?: number
      probability?: number
    }>
  }
  genre?: string
  engine_version?: string
  ref_mode?: 'echo' | 'prompt_logprobs' | 'proxy' | 'none'
  calibration?: 'calibrated' | 'none'
  needs_review?: boolean
  probability_band?: string
  coverage?: { windows_total: number; windows_scored: number; scored_chars: number; text_chars: number }
  evidence?: Array<{ key: string; label?: string; score?: number | null; missing?: boolean; note?: string }>
  perturb?: { applied: boolean; stability?: number | null; error?: string }
  suspected_source?: string
}

export type ProductionPipeline = 'ai_video' | 'frame_slideshow'

export type EpisodeMetadata = {
  /** 默认进入的工作台；同一集可同时制作 AI 视频与静帧动画 */
  production_pipeline?: ProductionPipeline
  /** 静帧管线整集拼接成片（相对路径） */
  frame_merged_url?: string
  frame_merged_duration?: number
  ai_detection?: EpisodeAiDetection
  continuity_ledger?: NovelContinuityLedger
  /** 章末缝合契约（时间/地点/人物/刚发生），供下章开篇对齐 */
  chapter_end_snapshot?: ChapterEndSnapshot
  /** 章节状态卡（六维投影，邻章注入/审核） */
  chapter_state_card?: ChapterStateCard
  continuity_check?: ContinuityCheckResult
  continuity_rewrite_log?: ContinuityRewriteLogEntry[]
  /** 因果链【变更记录】元数据（与 episodes.content 正文分离） */
  causal_change_record?: string
  /** 分集图片/视频比例：character / scene / shot / video → 如 "16:9" */
  image_sizes?: Partial<Record<'character' | 'scene' | 'shot' | 'video', string>>
  /** 视频模型生成选项：是否生成模型音频、是否引导模型字幕 */
  video_gen_options?: {
    generate_audio?: boolean
    generate_subtitles?: boolean
  }
  /** 单镜合成默认音量等；每镜 BGM 文件在 storyboards.bgm_url */
  compose_options?: {
    bgm_volume?: number
  }
  /** 正文落盘时缓存字数，供列表/统计 SQL 使用 */
  prose_char_count?: number
  /** 章节质量审校结果（独立于 continuity_check） */
  chapter_craft?: Record<string, unknown>
  /** 吸引力审（独立于 continuity_check；可与 chapter_craft.appeal 同源） */
  chapter_appeal?: Record<string, unknown>
  /** 多维审稿（novel_review solo + 句式预检） */
  chapter_review?: Record<string, unknown>
}

function parseContinuityCheck(raw: unknown): ContinuityCheckResult | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const src = raw as Record<string, unknown>
  const score = Number(src.score)
  if (!Number.isFinite(score)) return undefined
  const parseAuditItems = (arr: unknown) => (
    Array.isArray(arr)
      ? arr.filter((x): x is { rule: string, message: string } =>
        x != null && typeof x === 'object'
        && typeof (x as { rule?: unknown }).rule === 'string'
        && typeof (x as { message?: unknown }).message === 'string')
      : []
  )
  const auditRaw = src.audit
  const audit = auditRaw && typeof auditRaw === 'object'
    ? {
      hard: parseAuditItems((auditRaw as Record<string, unknown>).hard),
      rule: parseAuditItems((auditRaw as Record<string, unknown>).rule),
      model: parseAuditItems((auditRaw as Record<string, unknown>).model),
      model_rejected: Array.isArray((auditRaw as Record<string, unknown>).model_rejected)
        ? ((auditRaw as Record<string, unknown>).model_rejected as unknown[])
          .filter((c): c is string => typeof c === 'string' && !!c.trim())
        : undefined,
    }
    : undefined

  const parseBlockingItems = (arr: unknown) => (
    Array.isArray(arr)
      ? arr.filter((x): x is { layer: 'hard' | 'model', rule: string, label: string, message: string } =>
        x != null && typeof x === 'object'
        && ((x as { layer?: unknown }).layer === 'hard' || (x as { layer?: unknown }).layer === 'model')
        && typeof (x as { rule?: unknown }).rule === 'string'
        && typeof (x as { label?: unknown }).label === 'string'
        && typeof (x as { message?: unknown }).message === 'string')
      : []
  )

  const dimensions = Array.isArray(src.dimensions)
    ? src.dimensions
      .filter((x): x is {
        dimension: string
        status: 'ok' | 'fail' | 'na'
        reason: string
        excerpt?: string
      } =>
        x != null && typeof x === 'object'
        && typeof (x as { dimension?: unknown }).dimension === 'string'
        && ((x as { status?: unknown }).status === 'ok'
          || (x as { status?: unknown }).status === 'fail'
          || (x as { status?: unknown }).status === 'na')
        && typeof (x as { reason?: unknown }).reason === 'string')
      .map(x => ({
        dimension: x.dimension,
        status: x.status,
        reason: x.reason,
        ...(typeof x.excerpt === 'string' && x.excerpt.trim()
          ? { excerpt: x.excerpt.trim() }
          : {}),
      }))
    : undefined

  return {
    passed: src.passed === true,
    score: Math.min(100, Math.max(0, score)),
    conflicts: Array.isArray(src.conflicts)
      ? src.conflicts.filter((c): c is string => typeof c === 'string' && !!c.trim())
      : [],
    blocking_items: parseBlockingItems(src.blocking_items),
    summary: typeof src.summary === 'string' ? src.summary : '',
    checked_at: typeof src.checked_at === 'string' ? src.checked_at : '',
    content_hash: typeof src.content_hash === 'string' ? src.content_hash : '',
    audit: audit && (audit.hard.length || audit.rule.length || audit.model.length || audit.model_rejected?.length)
      ? audit
      : undefined,
    ...(dimensions?.length ? { dimensions } : {}),
    ...(typeof src.reason === 'string' && src.reason.trim()
      ? { reason: src.reason.trim() }
      : {}),
  }
}

function readEpisodeMetadataObject(raw: JsonColumnInput): Record<string, unknown> {
  return parseJsonColumnObject(raw)
}

function parsePlatformWindowReport(raw: unknown): PlatformWindowReport | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const src = raw as Record<string, unknown>
  const aiScore = Number(src.ai_score)
  const totalRaw = Number(src.total_raw_chars)
  if (!Number.isFinite(aiScore) || !Number.isFinite(totalRaw)) return undefined
  const threshold = Number.isFinite(Number(src.threshold)) ? Number(src.threshold) : 0.5
  const windows = Array.isArray(src.windows)
    ? src.windows
      .filter((w: unknown) => w && typeof w === 'object')
      .map((w) => {
        const row = w as Record<string, unknown>
        const conf = Math.min(1, Math.max(0, Number(row.conf) || 0))
        const label: 'human' | 'suspected_ai' =
          row.label === 'suspected_ai' || conf > threshold ? 'suspected_ai' : 'human'
        return {
          index: Number.isFinite(Number(row.index)) ? Number(row.index) : 0,
          char_start: Number.isFinite(Number(row.char_start)) ? Number(row.char_start) : 0,
          char_end: Number.isFinite(Number(row.char_end)) ? Number(row.char_end) : 0,
          raw_chars: Number.isFinite(Number(row.raw_chars)) ? Math.max(0, Number(row.raw_chars)) : 0,
          flat_len: Number.isFinite(Number(row.flat_len)) ? Math.max(0, Number(row.flat_len)) : 0,
          tail: row.tail === true,
          conf: Math.round(conf * 10000) / 10000,
          label,
        }
      })
    : []
  const clampedAi = Math.min(100, Math.max(0, aiScore))
  return {
    window_chars: Number.isFinite(Number(src.window_chars))
      ? Math.max(1, Math.round(Number(src.window_chars))) : 240,
    threshold,
    ai_score: Math.round(clampedAi * 100) / 100,
    human_score: Number.isFinite(Number(src.human_score))
      ? Math.min(100, Math.max(0, Number(src.human_score)))
      : Math.round((100 - clampedAi) * 100) / 100,
    suspected_raw_chars: Number.isFinite(Number(src.suspected_raw_chars))
      ? Math.max(0, Number(src.suspected_raw_chars)) : 0,
    total_raw_chars: Math.max(0, totalRaw),
    windows_total: Number.isFinite(Number(src.windows_total))
      ? Math.max(0, Math.round(Number(src.windows_total))) : windows.length,
    suspected_windows: Number.isFinite(Number(src.suspected_windows))
      ? Math.max(0, Math.round(Number(src.suspected_windows)))
      : windows.filter((w) => w.label === 'suspected_ai').length,
    windows,
  }
}

function parseZhuqueHumanizeSummary(raw: unknown): ZhuqueHumanizeSummary | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const src = raw as Record<string, unknown>
  const ratio = Number(src.ratio_confidence)
  if (!Number.isFinite(ratio)) return undefined
  const clamp01 = (v: unknown) => {
    const n = Number(v)
    return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0
  }
  const lr = src.labels_ratio && typeof src.labels_ratio === 'object'
    ? src.labels_ratio as Record<string, unknown>
    : {}
  const labels_ratio = {
    human: clamp01(lr.human),
    ai: clamp01(lr.ai),
    suspected_ai: clamp01(lr.suspected_ai),
  }
  const baselineLr = src.baseline_labels_ratio && typeof src.baseline_labels_ratio === 'object'
    ? src.baseline_labels_ratio as Record<string, unknown>
    : null
  const remaining: ZhuqueHumanizeRemainingItem[] = Array.isArray(src.remaining)
    ? src.remaining
      .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
      .map((item, idx) => {
        const labelRaw = item.label
        const label: ZhuqueHumanizeRemainingItem['label'] =
          labelRaw === 'human' || labelRaw === 'ai' || labelRaw === 'suspected_ai'
            ? labelRaw
            : 'suspected_ai'
        return {
          index: Number.isFinite(Number(item.index)) ? Math.max(1, Math.round(Number(item.index))) : idx + 1,
          char_start: Number.isFinite(Number(item.char_start)) ? Math.max(0, Math.round(Number(item.char_start))) : 0,
          char_end: Number.isFinite(Number(item.char_end)) ? Math.max(0, Math.round(Number(item.char_end))) : 0,
          label,
          conf: clamp01(item.conf),
          ...(item.block_conf != null && Number.isFinite(Number(item.block_conf))
            ? { block_conf: clamp01(item.block_conf) }
            : {}),
          ...(typeof item.text === 'string' && item.text.trim() ? { text: item.text } : {}),
          ...(typeof item.reason === 'string' && item.reason.trim() ? { reason: item.reason } : {}),
        }
      })
      .filter(item => item.label !== 'human')
    : []
  return {
    ratio_confidence: clamp01(ratio),
    softmax_confidence: clamp01(src.softmax_confidence),
    labels_ratio,
    risk_segment_count: Number.isFinite(Number(src.risk_segment_count))
      ? Math.max(0, Math.round(Number(src.risk_segment_count))) : 0,
    segment_count: Number.isFinite(Number(src.segment_count))
      ? Math.max(0, Math.round(Number(src.segment_count))) : 0,
    remaining,
    remaining_count: remaining.length,
    ...(Number.isFinite(Number(src.baseline_ratio_confidence))
      ? { baseline_ratio_confidence: clamp01(src.baseline_ratio_confidence) }
      : {}),
    ...(baselineLr
      ? {
          baseline_labels_ratio: {
            human: clamp01(baselineLr.human),
            ai: clamp01(baselineLr.ai),
            suspected_ai: clamp01(baselineLr.suspected_ai),
          },
        }
      : {}),
    ...(Number.isFinite(Number(src.attempts))
      ? { attempts: Math.max(0, Math.round(Number(src.attempts))) } : {}),
    ...(Number.isFinite(Number(src.accepted))
      ? { accepted: Math.max(0, Math.round(Number(src.accepted))) } : {}),
    ...(typeof src.checked_at === 'string' && src.checked_at ? { checked_at: src.checked_at } : {}),
  }
}

function parseAiDetection(ai: unknown): EpisodeAiDetection | undefined {
  if (!ai || typeof ai !== 'object') return undefined
  const src = ai as Record<string, unknown>
  const probability = Number(src.probability)
  const confidence = src.confidence
  const verdict = src.verdict
  if (!Number.isFinite(probability)) return undefined
  return {
    probability: Math.min(100, Math.max(0, probability)),
    confidence: confidence === 'low' || confidence === 'medium' || confidence === 'high'
      ? confidence : 'medium',
    verdict: verdict === 'likely_human' || verdict === 'mixed' || verdict === 'likely_ai'
      ? verdict : 'mixed',
    char_count: Number(src.char_count) || 0,
    content_hash: typeof src.content_hash === 'string' ? src.content_hash : '',
    detected_at: typeof src.detected_at === 'string' ? src.detected_at : '',
    signals: Array.isArray(src.signals)
      ? src.signals
        .filter((s: unknown) => s && typeof s === 'object')
        .map((s: { key?: string; score?: number }) => ({
          key: typeof s.key === 'string' ? s.key : 'unknown',
          score: Math.min(1, Math.max(0, Number(s.score) || 0)),
        }))
      : [],
    method: typeof src.method === 'string' ? src.method : undefined,
    elapsed_ms: Number.isFinite(Number(src.elapsed_ms)) ? Number(src.elapsed_ms) : undefined,
    perplexity: Number.isFinite(Number(src.perplexity)) ? Number(src.perplexity) : undefined,
    mean_logprob: Number.isFinite(Number(src.mean_logprob)) ? Number(src.mean_logprob) : undefined,
    analyzed_tokens: Number.isFinite(Number(src.analyzed_tokens)) ? Number(src.analyzed_tokens) : undefined,
    sampled_char_count: Number.isFinite(Number(src.sampled_char_count))
      ? Number(src.sampled_char_count) : undefined,
    fallback_reason: typeof src.fallback_reason === 'string' ? src.fallback_reason : undefined,
    suggestions: Array.isArray(src.suggestions)
      ? src.suggestions
        .filter((s: unknown) => s && typeof s === 'object')
        .map((s: {
          kind?: string
          signal_key?: string
          excerpt?: string
          char_start?: number
          char_end?: number
          line_number?: number
          paragraph_index?: number
          sentence_index?: number
          char_offset?: number
          match_text?: string
          phrase?: string
          count?: number
          bigram?: string
        }) => ({
          kind: typeof s.kind === 'string' ? s.kind : 'general',
          signal_key: typeof s.signal_key === 'string' ? s.signal_key : 'unknown',
          excerpt: typeof s.excerpt === 'string' ? s.excerpt : '',
          char_start: Number.isFinite(Number(s.char_start)) ? Number(s.char_start) : undefined,
          char_end: Number.isFinite(Number(s.char_end)) ? Number(s.char_end) : undefined,
          line_number: Number.isFinite(Number(s.line_number)) ? Number(s.line_number) : undefined,
          paragraph_index: Number.isFinite(Number(s.paragraph_index))
            ? Number(s.paragraph_index) : undefined,
          sentence_index: Number.isFinite(Number(s.sentence_index))
            ? Number(s.sentence_index) : undefined,
          char_offset: Number.isFinite(Number(s.char_offset)) ? Number(s.char_offset) : undefined,
          match_text: typeof s.match_text === 'string' ? s.match_text : undefined,
          phrase: typeof s.phrase === 'string' ? s.phrase : undefined,
          count: Number.isFinite(Number(s.count)) ? Number(s.count) : undefined,
          bigram: typeof s.bigram === 'string' ? s.bigram : undefined,
        }))
        .filter((s: { excerpt: string }) => s.excerpt.length > 0)
      : undefined,
    humanize_attempts: Number.isFinite(Number(src.humanize_attempts))
      ? Math.max(0, Math.round(Number(src.humanize_attempts)))
      : undefined,
    humanize_passed: typeof src.humanize_passed === 'boolean' ? src.humanize_passed : undefined,
    humanize_target: Number.isFinite(Number(src.humanize_target))
      ? Math.min(HUMANIZE_TARGET_MAX, Math.max(HUMANIZE_TARGET_MIN, Math.round(Number(src.humanize_target))))
      : undefined,
    humanize_warning: typeof src.humanize_warning === 'string' && src.humanize_warning.trim()
      ? src.humanize_warning.trim()
      : undefined,
    zhuque_detection: parseZhuqueHumanizeSummary(src.zhuque_detection),
    same_family_detect: typeof src.same_family_detect === 'boolean' ? src.same_family_detect : undefined,
    ai_detect_warning: typeof src.ai_detect_warning === 'string' && src.ai_detect_warning.trim()
      ? src.ai_detect_warning.trim()
      : undefined,
    writing_model: typeof src.writing_model === 'string' ? src.writing_model : undefined,
    perplexity_model: typeof src.perplexity_model === 'string' ? src.perplexity_model : undefined,
    high_band_count: Number.isFinite(Number(src.high_band_count))
      ? Math.max(0, Math.round(Number(src.high_band_count)))
      : undefined,
    platform_window: parsePlatformWindowReport(src.platform_window),
    segments: Array.isArray(src.segments)
      ? src.segments
        .filter((s: unknown) => s && typeof s === 'object')
        .map((s: Record<string, unknown>) => {
          const band: 'human' | 'suspected' | 'ai' =
            s.band === 'human' || s.band === 'suspected' || s.band === 'ai' ? s.band : 'suspected'
          return {
            index: Number.isFinite(Number(s.index)) ? Number(s.index) : 0,
            char_start: Number.isFinite(Number(s.char_start)) ? Number(s.char_start) : 0,
            char_end: Number.isFinite(Number(s.char_end)) ? Number(s.char_end) : 0,
            aigc: Math.min(1, Math.max(0, Number(s.aigc) || 0)),
            band,
            probability: Math.min(100, Math.max(0, Number(s.probability) || Math.round((Number(s.aigc) || 0) * 100))),
            perplexity: Number.isFinite(Number(s.perplexity)) ? Number(s.perplexity) : undefined,
          }
        })
        .slice(0, 40)
      : undefined,
    sampling: src.sampling && typeof src.sampling === 'object' && Array.isArray((src.sampling as { windows?: unknown }).windows)
      ? {
          windows: ((src.sampling as { windows: unknown[] }).windows)
            .filter((w) => w && typeof w === 'object')
            .map((w) => {
              const row = w as Record<string, unknown>
              return {
              label: typeof row.label === 'string' ? row.label : 'head',
              char_start: Number.isFinite(Number(row.char_start)) ? Number(row.char_start) : 0,
              char_end: Number.isFinite(Number(row.char_end)) ? Number(row.char_end) : 0,
              perplexity: Number.isFinite(Number(row.perplexity)) ? Number(row.perplexity) : undefined,
              probability: Number.isFinite(Number(row.probability)) ? Number(row.probability) : undefined,
            }}),
        }
      : undefined,
    genre: typeof src.genre === 'string' ? src.genre : undefined,
    engine_version: typeof src.engine_version === 'string' ? src.engine_version : undefined,
    ref_mode: src.ref_mode === 'echo' || src.ref_mode === 'prompt_logprobs' || src.ref_mode === 'proxy' || src.ref_mode === 'none'
      ? src.ref_mode
      : undefined,
    calibration: src.calibration === 'calibrated' || src.calibration === 'none' ? src.calibration : undefined,
    needs_review: typeof src.needs_review === 'boolean' ? src.needs_review : undefined,
    probability_band: typeof src.probability_band === 'string' ? src.probability_band : undefined,
    coverage: src.coverage && typeof src.coverage === 'object'
      ? {
          windows_total: Math.max(0, Number((src.coverage as { windows_total?: unknown }).windows_total) || 0),
          windows_scored: Math.max(0, Number((src.coverage as { windows_scored?: unknown }).windows_scored) || 0),
          scored_chars: Math.max(0, Number((src.coverage as { scored_chars?: unknown }).scored_chars) || 0),
          text_chars: Math.max(0, Number((src.coverage as { text_chars?: unknown }).text_chars) || 0),
        }
      : undefined,
    evidence: Array.isArray(src.evidence)
      ? src.evidence.filter((e: unknown) => e && typeof e === 'object').map((e: Record<string, unknown>) => ({
          key: typeof e.key === 'string' ? e.key : 'unknown',
          label: typeof e.label === 'string' ? e.label : undefined,
          score: e.score == null ? null : (Number.isFinite(Number(e.score)) ? Number(e.score) : null),
          missing: typeof e.missing === 'boolean' ? e.missing : undefined,
          note: typeof e.note === 'string' ? e.note : undefined,
        }))
      : undefined,
    perturb: src.perturb && typeof src.perturb === 'object'
      ? {
          applied: !!(src.perturb as { applied?: unknown }).applied,
          stability: Number.isFinite(Number((src.perturb as { stability?: unknown }).stability))
            ? Number((src.perturb as { stability?: unknown }).stability)
            : null,
          error: typeof (src.perturb as { error?: unknown }).error === 'string'
            ? (src.perturb as { error: string }).error
            : undefined,
        }
      : undefined,
    suspected_source: typeof src.suspected_source === 'string' ? src.suspected_source : undefined,
  }
}

export function parseEpisodeMetadata(raw: JsonColumnInput): EpisodeMetadata {
  const obj = readEpisodeMetadataObject(raw)
  const ai_detection = parseAiDetection(obj.ai_detection)
  const chapterNum = Number.isFinite(Number(obj.chapter_number)) ? Number(obj.chapter_number) : 0
  const continuity_ledger = normalizeContinuityLedger(obj.continuity_ledger, chapterNum) ?? undefined
  const chapter_end_snapshot = normalizeChapterEndSnapshot(obj.chapter_end_snapshot, chapterNum) ?? undefined
  const chapter_state_card = normalizeChapterStateCard(obj.chapter_state_card, chapterNum) ?? undefined
  const continuity_check = parseContinuityCheck(obj.continuity_check)
  const causal_change_record = typeof obj.causal_change_record === 'string' && obj.causal_change_record.trim()
    ? obj.causal_change_record.trim()
    : undefined
  const chapter_review = obj.chapter_review && typeof obj.chapter_review === 'object'
    ? obj.chapter_review as Record<string, unknown>
    : undefined
  return {
    ai_detection,
    continuity_ledger,
    chapter_end_snapshot,
    chapter_state_card,
    continuity_check,
    causal_change_record,
    chapter_review,
  }
}

/**
 * 正文清空时抹掉与本章正文绑定的审校产物（变更记录、21 维一致性、账本/状态卡等）。
 * 交给 mergeEpisodeMetadata：falsy 表示 delete 该键。
 */
export function contentDerivedMetadataClearPatch(): Partial<EpisodeMetadata> {
  return {
    causal_change_record: undefined,
    continuity_check: undefined,
    continuity_ledger: undefined,
    chapter_end_snapshot: undefined,
    chapter_state_card: undefined,
    continuity_rewrite_log: undefined,
    ai_detection: undefined,
    chapter_craft: undefined,
    chapter_appeal: undefined,
    chapter_review: undefined,
  }
}

export function mergeEpisodeMetadata(
  raw: JsonColumnInput,
  patch: Partial<EpisodeMetadata>,
): string {
  const base = readEpisodeMetadataObject(raw)
  const next: Record<string, unknown> = { ...base }
  if ('ai_detection' in patch) {
    if (patch.ai_detection) next.ai_detection = patch.ai_detection
    else delete next.ai_detection
  }
  if ('continuity_ledger' in patch) {
    if (patch.continuity_ledger) next.continuity_ledger = patch.continuity_ledger
    else delete next.continuity_ledger
  }
  if ('chapter_end_snapshot' in patch) {
    if (patch.chapter_end_snapshot) next.chapter_end_snapshot = patch.chapter_end_snapshot
    else delete next.chapter_end_snapshot
  }
  if ('chapter_state_card' in patch) {
    if (patch.chapter_state_card) next.chapter_state_card = patch.chapter_state_card
    else delete next.chapter_state_card
  }
  if ('continuity_check' in patch) {
    if (patch.continuity_check) next.continuity_check = patch.continuity_check
    else delete next.continuity_check
  }
  if ('continuity_rewrite_log' in patch) {
    if (patch.continuity_rewrite_log?.length) next.continuity_rewrite_log = patch.continuity_rewrite_log
    else delete next.continuity_rewrite_log
  }
  if ('causal_change_record' in patch) {
    if (patch.causal_change_record?.trim()) next.causal_change_record = patch.causal_change_record.trim()
    else delete next.causal_change_record
  }
  if ('image_sizes' in patch) {
    if (patch.image_sizes && typeof patch.image_sizes === 'object') {
      const current = (base.image_sizes && typeof base.image_sizes === 'object')
        ? { ...(base.image_sizes as Record<string, string>) }
        : {}
      next.image_sizes = { ...current, ...patch.image_sizes }
    } else {
      delete next.image_sizes
    }
  }
  if ('video_gen_options' in patch) {
    if (patch.video_gen_options && typeof patch.video_gen_options === 'object') {
      const current = (base.video_gen_options && typeof base.video_gen_options === 'object')
        ? { ...(base.video_gen_options as Record<string, unknown>) }
        : {}
      next.video_gen_options = { ...current, ...patch.video_gen_options }
    } else {
      delete next.video_gen_options
    }
  }
  if ('compose_options' in patch) {
    if (patch.compose_options && typeof patch.compose_options === 'object') {
      const current = (base.compose_options && typeof base.compose_options === 'object')
        ? { ...(base.compose_options as Record<string, unknown>) }
        : {}
      next.compose_options = { ...current, ...patch.compose_options }
    } else {
      delete next.compose_options
    }
  }
  if ('production_pipeline' in patch) {
    if (patch.production_pipeline === 'ai_video' || patch.production_pipeline === 'frame_slideshow') {
      next.production_pipeline = patch.production_pipeline
    } else {
      delete next.production_pipeline
    }
  }
  if ('frame_merged_url' in patch) {
    if (typeof patch.frame_merged_url === 'string' && patch.frame_merged_url.trim()) {
      next.frame_merged_url = patch.frame_merged_url
    } else {
      delete next.frame_merged_url
    }
  }
  if ('frame_merged_duration' in patch) {
    if (typeof patch.frame_merged_duration === 'number' && patch.frame_merged_duration > 0) {
      next.frame_merged_duration = patch.frame_merged_duration
    } else {
      delete next.frame_merged_duration
    }
  }
  if ('prose_char_count' in patch) {
    const n = Number(patch.prose_char_count)
    if (Number.isFinite(n) && n >= 0) next.prose_char_count = Math.floor(n)
    else delete next.prose_char_count
  }
  if ('chapter_craft' in patch) {
    if (patch.chapter_craft && typeof patch.chapter_craft === 'object') next.chapter_craft = patch.chapter_craft
    else delete next.chapter_craft
  }
  if ('chapter_appeal' in patch) {
    if (patch.chapter_appeal && typeof patch.chapter_appeal === 'object') next.chapter_appeal = patch.chapter_appeal
    else delete next.chapter_appeal
  }
  if ('chapter_review' in patch) {
    if (patch.chapter_review && typeof patch.chapter_review === 'object') next.chapter_review = patch.chapter_review
    else delete next.chapter_review
  }
  return JSON.stringify(next)
}

export function readProductionPipeline(raw: string | null | undefined): ProductionPipeline {
  const obj = readEpisodeMetadataObject(raw)
  return obj.production_pipeline === 'frame_slideshow' ? 'frame_slideshow' : 'ai_video'
}

export function parseMotionPipelineQuery(raw: string | null | undefined): ProductionPipeline {
  return raw === 'frame_slideshow' ? 'frame_slideshow' : 'ai_video'
}

export function readEpisodeFrameMergedUrl(raw: string | null | undefined): string | null {
  const obj = readEpisodeMetadataObject(raw)
  const url = obj.frame_merged_url
  return typeof url === 'string' && url.trim() ? url : null
}

/** 读取章节 metadata 中的 continuity_ledger（不依赖 chapter_number 字段） */
export function readEpisodeContinuityLedger(
  raw: string | null | undefined,
  chapterNumber: number,
): NovelContinuityLedger | null {
  const obj = readEpisodeMetadataObject(raw)
  return normalizeContinuityLedger(obj.continuity_ledger, chapterNumber)
}

export function readEpisodeChapterEndSnapshotMeta(
  raw: string | null | undefined,
  chapterNumber: number,
): ChapterEndSnapshot | null {
  const obj = readEpisodeMetadataObject(raw)
  return normalizeChapterEndSnapshot(obj.chapter_end_snapshot, chapterNumber)
}

export function readEpisodeChapterStateCard(
  raw: string | null | undefined,
  chapterNumber: number,
): ChapterStateCard | null {
  const obj = readEpisodeMetadataObject(raw)
  return normalizeChapterStateCard(obj.chapter_state_card, chapterNumber)
}
