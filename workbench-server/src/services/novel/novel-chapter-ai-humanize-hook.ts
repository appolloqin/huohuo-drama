/**
 * 章节自动去 AI 味闭环 — 与站内 AI 检测同口径（优先困惑度 PPL，失败回退统计）
 */
import type { TextBillingContext } from '../ai/ai.js'
import { getPerplexityConfigWithModels, getTextConfigWithModels } from '../ai/ai.js'
import {
  humanizeAiTextDetectionPass,
  MAX_HUMANIZE_CHARS,
  type HumanizeDetectionHint,
  type SegmentRepairTarget,
} from '../ai/ai-dehumanizer.js'
import {
  AI_DETECTION_METHOD,
  detectAiText,
  type AiDetectionResult,
} from '../ai/ai-text-detection.js'
import {
  detectAiTextStatisticalFallback,
  detectAiTextWithPerplexity,
} from '../ai/ai-perplexity-detection.js'
import {
  collectZhuqueRiskRawSpans,
  detectTextWithZhuque,
  resolveZhuqueConfig,
  type ZhuqueDetectResult,
} from '../ai/ai-detect-zhuque.js'
import {
  compactSegmentsForStorage,
  countHighBandSegments,
  meanSegmentAigc,
} from '../ai/ai-detect-segments.js'
import { countNovelChars } from '../../common/novel/novel-char-limit.js'
import { normalizeNovelTemporalNumerals } from '../../common/novel/novel-temporal-numerals.js'
import { diversifyNovelProseTells } from '../../common/novel/novel-prose-diversify.js'
import {
  crossModelDetectWarning,
  sameFamilyDetect,
} from '../../common/novel/novel-model-family.js'
import {
  isAiHumanizeAutoEnabled,
  resolveAiHumanizeMax,
  resolveAiHumanizeTarget,
  resolvePreferCrossModelDetect,
  type NovelMetadata,
} from '../../common/novel/novel-meta.js'
import {
  mergeEpisodeMetadata,
  type EpisodeAiDetection,
} from '../../common/drama/episode-meta.js'
import { now } from '../../common/http/response.js'
import * as episodesRepo from '../../db/repos/episodes/index.js'
import { logTaskWarn } from '../../common/task/task-logger.js'
import {
  detachChangeRecordForStorage,
  ensureCausalChangeRecordAppended,
  isCausalChainEnabled,
} from './novel-causal-chain/index.js'
import {
  formatAiPatternHints,
  scanNovelAiPatterns,
} from '../../common/novel/novel-ai-pattern-scan.js'
import {
  normalizeChapterReadableLayout,
  trimOuterChapterBlankLines,
} from '../../common/novel/novel-paragraph-format.js'
import {
  countDialectPastiche,
  countInnerMonologueQuoteIssues,
  normalizeHumanizeMarkup,
  planHumanizeSurgery,
  validateInnerMonologueQuotes,
  type HumanizeSurgeryPlan,
  type HumanizeSurgerySpan,
  restoreHumanizeParagraphPrefixes,
} from '../../common/novel/novel-humanize-surgery.js'
import {
  assessHumanizeParagraphRisk,
  assessHumanizeWindowRisk,
  buildHumanizeSegmentPlan,
  describeHumanizeRiskReasons,
  flatHumanizeLen,
  splitHumanizeSegmentParagraphs,
  type HumanizeSegmentPlan,
} from '../../common/novel/novel-humanize-risk.js'
import {
  decodeZhuqueBlocks,
  selectZhuqueBlockTargets,
  type ZhuqueBlockDecodeResult,
  type ZhuqueBlockTargetPlan,
} from '../../common/novel/zhuque-block.js'

/** 与 AI 检测页同口径：优先引擎融合；humanize 闭环关闭 S5 扰动 */
async function detectForHumanize(
  text: string,
  billing?: TextBillingContext,
  opts?: { writingModelHint?: string },
): Promise<AiDetectionResult> {
  let writingModelHint = opts?.writingModelHint
  if (!writingModelHint) {
    try {
      const { cfg } = await getTextConfigWithModels()
      writingModelHint = cfg.model
    } catch { /* ignore */ }
  }
  try {
    const result = await detectAiTextWithPerplexity(
      text,
      billing
        ? { ...billing, reason: billing.reason || '小说章节 AI 率检测' }
        : undefined,
      {
        enableAdversarial: false,
        skipCacheStore: false,
        writingModelHint,
        sourceTypeHint: 'novel_chapter',
      },
    )
    logTaskWarn('Novel', 'ai-humanize-detect', {
      charCount: countNovelChars(text),
      probability: result.probability,
      method: result.method,
      perplexityModel: result.perplexity_model,
      writingModel: result.writing_model || writingModelHint,
      calibration: result.calibration,
      fallback: result.fallback_reason,
      cacheHit: result.cache_hit,
    })
    return result
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : '困惑度检测不可用'
    logTaskWarn('Novel', 'ai-humanize-detect-fallback-statistical', { reason })
    return await detectAiTextStatisticalFallback(text, reason)
  }
}

function toHint(detect: AiDetectionResult, proseForPatterns?: string): HumanizeDetectionHint {
  const patternSuggestions = proseForPatterns
    ? formatAiPatternHints(scanNovelAiPatterns(proseForPatterns), 10)
    : []
  const detectSuggestions = (detect.suggestions || []).map(s => {
    const advice = s.kind === 'phrase_repetition' && s.match_text
      ? (s.match_text.includes('—')
        ? `破折号「${s.match_text}」约出现 ${s.count || '多'} 次，删减或改为逗号/句号`
        : /[。！？][他她]/.test(s.match_text) || s.match_text === '他' || s.match_text === '。他'
          ? `句首「${s.match_text}」约 ${s.count || '多'} 次：改零主语/人名起句/并句，禁止连续「。他……。他……」`
          : `短语「${s.match_text}」约出现 ${s.count || '多'} 次，换同义或改句式打散`)
      : s.kind === 'paragraph_uniformity'
        ? '连续多段字数过匀：并段或拆出一句成段，做成短拍/中段/稍长交错'
        : s.kind === 'sentence_uniformity'
          ? '连续句长过匀：并短拆长，做成短/中/长交错'
          : s.kind === 'colloquial'
            ? '对话/叙述偏书面，补语气词或更生活化说法'
            : s.kind === 'lexical'
              ? '用词分布偏模型化：加具体名词与感官细节，少微微/缓缓/猛地/四肢百骸/病根等空转'
              : s.kind === 'perplexity'
                ? '困惑度偏低（同模型好猜）：按检测摘录定点改写邻域，打散可预测句式与空转，勿整章换腔'
                : undefined
    return {
      signal_key: s.signal_key,
      excerpt: s.excerpt,
      match_text: s.match_text,
      count: s.count,
      advice,
    }
  })
  return {
    probability: detect.probability,
    verdict: detect.verdict,
    perplexity: detect.perplexity,
    signals: detect.signals,
    high_band_count: detect.high_band_count,
    segments: detect.segments?.map(s => ({
      index: s.index,
      band: s.band,
      aigc: s.aigc,
      text: s.text,
      char_start: s.char_start,
      char_end: s.char_end,
    })),
    window_report: detect.platform_window
      ? {
          window_chars: detect.platform_window.window_chars,
          threshold: detect.platform_window.threshold,
          ai_score: detect.platform_window.ai_score,
          human_score: detect.platform_window.human_score,
          suspected_raw_chars: detect.platform_window.suspected_raw_chars,
          total_raw_chars: detect.platform_window.total_raw_chars,
          suspected_windows: detect.platform_window.suspected_windows,
          windows: detect.platform_window.windows.map(w => ({
            index: w.index,
            char_start: w.char_start,
            char_end: w.char_end,
            raw_chars: w.raw_chars,
            conf: w.conf,
            label: w.label,
            text: proseForPatterns
              ? proseForPatterns.slice(w.char_start, w.char_end)
              : undefined,
          })),
        }
      : undefined,
    suggestions: [...patternSuggestions, ...detectSuggestions].slice(0, 20),
  }
}

function toEpisodeDetection(
  detect: AiDetectionResult,
  extra: {
    humanize_attempts: number
    humanize_passed: boolean
    humanize_target: number
    humanize_warning?: string
  },
): EpisodeAiDetection {
  const warnParts = [detect.ai_detect_warning, extra.humanize_warning].filter(Boolean)
  return {
    probability: detect.probability,
    confidence: detect.confidence,
    verdict: detect.verdict,
    char_count: detect.char_count,
    content_hash: detect.content_hash,
    detected_at: detect.detected_at,
    signals: detect.signals,
    method: detect.method || AI_DETECTION_METHOD,
    elapsed_ms: detect.elapsed_ms,
    suggestions: detect.suggestions,
    perplexity: detect.perplexity,
    perplexity_model: detect.perplexity_model,
    writing_model: detect.writing_model,
    same_family_detect: detect.same_family_detect,
    ai_detect_warning: detect.ai_detect_warning,
    humanize_attempts: extra.humanize_attempts,
    humanize_passed: extra.humanize_passed,
    humanize_target: extra.humanize_target,
    humanize_warning: warnParts.length ? warnParts.join('；') : undefined,
    segments: compactSegmentsForStorage(detect.segments),
    platform_window: detect.platform_window,
    high_band_count: detect.high_band_count ?? countHighBandSegments(detect.segments),
    sampling: detect.sampling,
  }
}

/** C2：标注写作 vs 困惑度模型是否同系（须走困惑度专用配置，勿把写作主模型误标成 PPL） */
async function withCrossModelDetectMeta(
  detect: AiDetectionResult,
  preferCrossModel: boolean,
  userId?: number,
): Promise<AiDetectionResult> {
  // 引擎已写入真实参考型号时，只补 warning，勿用写作配置覆盖
  if (detect.perplexity_model && detect.writing_model && detect.same_family_detect != null) {
    return {
      ...detect,
      ai_detect_warning: crossModelDetectWarning({
        sameFamily: !!detect.same_family_detect,
        preferCrossModel,
      }) || detect.ai_detect_warning,
    }
  }
  try {
    const writingBundle = await getTextConfigWithModels()
    const writing = detect.writing_model || writingBundle.cfg.model
    const pplBundle = await getPerplexityConfigWithModels({ userId })
    const pplModel = detect.perplexity_model
      || pplBundle.perplexityModel
      || (typeof pplBundle.settings.perplexityModel === 'string' ? pplBundle.settings.perplexityModel.trim() : '')
      || ''
    // 仍无困惑度型号时不要回落到写作主模型（会假报「同系 deepseek」）
    if (!pplModel) {
      return {
        ...detect,
        writing_model: writing,
        ai_detect_warning: [detect.ai_detect_warning, '未配置困惑度检测模型'].filter(Boolean).join('；'),
      }
    }
    const same = sameFamilyDetect(writing, pplModel)
    const settingsPrefer = writingBundle.settings.preferCrossModelDetect === true
      || pplBundle.settings.preferCrossModelDetect === true
    return {
      ...detect,
      writing_model: writing,
      perplexity_model: pplModel,
      same_family_detect: same,
      ai_detect_warning: crossModelDetectWarning({
        sameFamily: same,
        preferCrossModel: preferCrossModel || settingsPrefer,
      }) || detect.ai_detect_warning,
    }
  } catch {
    return detect
  }
}

/** 最高维信号分（用于总分持平时仍可采纳「打中主因」的改写） */
export function topSignalScore(detect: { signals?: Array<{ score: number }> } | null | undefined): number {
  if (!detect?.signals?.length) return 0
  return detect.signals.reduce((m, s) => Math.max(m, s.score), 0)
}

/**
 * 采纳门（G14，纯分段指标，与融合权重版本无关）：
 * 接受：段高危数或平均 aigc 下降；或总分严格下降。
 * 拒绝：总分升高。持平：PPL 改善或最高信号维降 ≥0.12 才接受。
 */
export type HumanizeAcceptOpts = {
  beforeTopSignal?: number
  afterTopSignal?: number
  beforePerplexity?: number
  afterPerplexity?: number
  beforeHighBand?: number
  afterHighBand?: number
  beforeMeanAigc?: number
  afterMeanAigc?: number
  /** 平台窗口模拟 AI 率（疑似窗原始字符占比，0~100）；下降视为分段改善 */
  beforeWindowAiScore?: number
  afterWindowAiScore?: number
  /**
   * 章节页手动按钮：站内分已低于目标时改写常出现持平/略升，
   * 仍须采用改写稿；手动只做整章实质重写，不用站内统计分否决结果。
   */
  force?: boolean
}

/**
 * 改写稿可用性护栏：
 * - 篇幅须接近原文（截断稿/空稿/灌水稿一律拒）
 * - 不得混入模型思考独白、改写说明或变更记录块
 */
export function isHumanizeRewriteUsable(
  candidate: string,
  source: string,
  opts?: {
    /** 手动整章重写：篇幅自然接近原文即可（默认约 85%~115%），截断稿必须拒 */
    minRatio?: number
    maxRatio?: number
    /** 相对原文允许新增的土话/方言词数（> 阈值视为硬塞土话，拒收重来） */
    maxAddedDialect?: number
  },
): { ok: true } | { ok: false; reason: string } {
  const c = candidate.trim()
  const s = source.trim()
  if (!c) return { ok: false, reason: 'empty' }
  const srcChars = countNovelChars(s)
  const candChars = countNovelChars(c)
  if (srcChars >= 200) {
    const ratio = candChars / srcChars
    const minRatio = opts?.minRatio ?? 0.6
    const maxRatio = opts?.maxRatio ?? 1.8
    if (ratio < minRatio) return { ok: false, reason: `too_short:${Math.round(ratio * 100)}%` }
    if (ratio > maxRatio) return { ok: false, reason: `too_long:${Math.round(ratio * 100)}%` }
  }
  // 截断稿的句法特征：停在逗号/冒号/破折号或未闭合的引号上
  if (/[，,、；;：:—\-“‘「『]$/.test(c)) {
    return { ok: false, reason: 'looks_truncated:tail' }
  }
  const quotePairs: Array<[string, string]> = [['“', '”'], ['‘', '’'], ['「', '」'], ['『', '』']]
  for (const [open, close] of quotePairs) {
    const openCount = c.split(open).length - 1
    const closeCount = c.split(close).length - 1
    const srcOpen = s.split(open).length - 1
    const srcClose = s.split(close).length - 1
    const candMismatch = Math.abs(openCount - closeCount)
    const srcMismatch = Math.abs(srcOpen - srcClose)
    // 等量比较：原文本来就带的不平衡不算候选稿新增问题（否则整章会被旧伤反复拒收）
    if (candMismatch > srcMismatch) {
      return { ok: false, reason: `unbalanced_quotes:${open}${openCount}/${closeCount}` }
    }
  }
  // 单引号心理不能是英文半角 ' / 跨段错位（实测会把病窗整片拖成疑似）；
  // 同样按「相对原文新增」判定，避免原文旧伤把整章重写全拒
  const srcInnerIssues = countInnerMonologueQuoteIssues(s)
  const candInnerIssues = countInnerMonologueQuoteIssues(c)
  if (candInnerIssues > srcInnerIssues) {
    const innerQuote = validateInnerMonologueQuotes(c)
    return { ok: false, reason: innerQuote.ok ? 'inner_quote_regression' : innerQuote.reason }
  }

  // 段落允许按说话节奏自然合并/拆分，但不能整章压成一坨或拆成碎片
  const srcParas = s.split(/\n+/).filter(x => x.trim()).length
  const candParas = c.split(/\n+/).filter(x => x.trim()).length
  if (srcParas >= 3) {
    const drift = Math.abs(candParas - srcParas)
    const allowed = Math.max(4, Math.round(srcParas * 0.2))
    if (drift > allowed) {
      return { ok: false, reason: `paragraph_drift:${candParas}/${srcParas}` }
    }
  }

  // 土话/方言词硬塞护栏（实测这类写法人工特征只有 15% 左右）
  const srcDialect = countDialectPastiche(s)
  const addedDialect = countDialectPastiche(c) - srcDialect
  const allowedAdded = opts?.maxAddedDialect ?? Math.max(4, Math.ceil(srcDialect * 0.25))
  if (addedDialect > allowedAdded) {
    return { ok: false, reason: `dialect_pastiche:${addedDialect}` }
  }

  const leakPatterns: RegExp[] = [
    /让我把原文/,
    /我需要(判断|先|做|确认)/,
    /原文是[：:]/,
    /被截断了/,
    /改写思路|改写说明|以下(是|为)(改写|重写)/,
    /【变更记录】/,
    /抱歉[，,].{0,12}(无法|不能|改)/,
    /作为(一个)?(AI|人工智能|语言模型)/,
  ]
  for (const re of leakPatterns) {
    if (re.test(c)) return { ok: false, reason: `leak:${re.source.slice(0, 12)}` }
  }
  return { ok: true }
}

function flatHumanizeChars(text: string): string {
  return String(text || '').replace(/[\s\u3000]+/g, '')
}

/** 改写稿有多少 4 字片段仍照抄原文（0~1）：防「只换几个同义词」的假改写 */
export function sharedHumanizeNgramRatio(candidate: string, source: string): number {
  const c = flatHumanizeChars(candidate)
  const s = flatHumanizeChars(source)
  if (c.length < 4) return 0
  const grams = new Set<string>()
  for (let i = 0; i <= s.length - 4; i++) grams.add(s.slice(i, i + 4))
  let shared = 0
  let total = 0
  for (let i = 0; i <= c.length - 4; i++) {
    total += 1
    if (grams.has(c.slice(i, i + 4))) shared += 1
  }
  return total ? shared / total : 0
}

function humanizeSegmentFeedback(reason: string): string {
  if (reason.startsWith('too_similar')) {
    return '改写稿和原文太像（只是换了几个词）。必须整窗换结构：调换句序、把并列口令拆进动作与半截对白、把总结式心理落到动作上'
  }
  if (reason.startsWith('length_drift')) {
    return '篇幅偏离过大：保持与原片段自然接近（约 85%~115%），不要为凑检测分硬写长或删光信息；重点是把 AI 结构整块换掉'
  }
  if (reason.startsWith('risk_remaining')) {
    return '高风险结构没清掉（等长排比/短句口令/总结式心理还在）。逐条照提示改，不能只做表面润色'
  }
  if (reason.includes('paragraph_drift')) {
    return '段落数变化过大：按说话节奏自然合并/拆分即可，不要把多段压成一坨或拆成碎片'
  }
  if (reason.includes('quote') || reason.includes('single_quote')) {
    return '引号不规范：对白用中文双引号“……”；心理用中文单引号‘……’并在同一段内闭合，禁止英文半角单引号'
  }
  if (reason.startsWith('dialect_pastiche')) {
    return '不要新增方言土话/儿化词，用干净自然的普通话口语'
  }
  if (reason.startsWith('too_long')) return '篇幅偏长：自然压到参考区间即可，不能靠删关键信息来凑字数'
  if (reason.startsWith('too_short')) return '篇幅偏短：自然写到参考区间即可，不要靠注水凑字数'
  if (reason.startsWith('looks_truncated') || reason === 'empty') return '写完整：不要停在逗号/未闭合引号上，也不要空稿'
  return '重写一遍：自然篇幅、事实不变，清除提示里的所有 AI 结构'
}

/** 去掉模型偶尔包上的 markdown 围栏，按行拆出非空行 */
function cleanSegmentLines(raw: string): string[] {
  return String(raw || '')
    .replace(/\r\n?/g, '\n')
    .replace(/```[a-zA-Z]*\n?/g, '')
    .replace(/```/g, '')
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
}

function extractLabeledBlocks(
  lines: string[],
  expectedCount: number,
): { ok: true; blocks: Map<number, string> } | { ok: false; reason: string } {
  const byIndex = new Map<number, string[]>()
  let current: string[] | null = null
  let saw = false
  for (const line of lines) {
    const m = line.match(/^[@＠]\s*(\d+)\s*[：:｜|、，,.\-—]?\s*(.*)$/)
    if (m) {
      const idx = Number(m[1])
      if (!Number.isInteger(idx) || idx < 1 || idx > expectedCount) {
        return { ok: false, reason: `unexpected_label:${m[1]}` }
      }
      if (byIndex.has(idx)) return { ok: false, reason: `duplicate_label:${idx}` }
      saw = true
      current = []
      if (m[2]?.trim()) current.push(m[2].trim())
      byIndex.set(idx, current)
      continue
    }
    if (current) current.push(line)
  }
  if (!saw) return { ok: false, reason: 'no_labels' }
  const blocks = new Map<number, string>()
  for (const [idx, parts] of byIndex) {
    const text = parts.join('').trim()
    if (!text) return { ok: false, reason: `empty_label:${idx}` }
    blocks.set(idx, text)
  }
  return { ok: true, blocks }
}

/** 解析「@段号 正文」格式的整窗改写稿；无段号时只在行数恰好一致时按一行一段兜底 */
export function parseLabeledSegmentRewrite(
  raw: string,
  expectedCount: number,
): { ok: true; paragraphs: string[]; labeled: boolean } | { ok: false; reason: string } {
  const lines = cleanSegmentLines(raw)
  if (!lines.length) return { ok: false, reason: 'empty' }
  const labeled = extractLabeledBlocks(lines, expectedCount)
  if (labeled.ok) {
    const paragraphs: string[] = []
    for (let i = 1; i <= expectedCount; i++) {
      const text = labeled.blocks.get(i)
      if (!text) return { ok: false, reason: `missing_label:${i}` }
      paragraphs.push(text)
    }
    return { ok: true, paragraphs, labeled: true }
  }
  if (labeled.reason !== 'no_labels') return { ok: false, reason: labeled.reason }
  if (lines.length === expectedCount) return { ok: true, paragraphs: lines, labeled: false }
  return { ok: false, reason: `bad_labels:${lines.length}/${expectedCount}` }
}

/** 解析段落定点修复输出（允许只包含部分段号） */
export function parseLabeledParagraphPatches(
  raw: string,
  expectedCount: number,
): { ok: true; patches: Array<{ index: number; text: string }> } | { ok: false; reason: string } {
  const lines = cleanSegmentLines(raw)
  if (!lines.length) return { ok: false, reason: 'empty' }
  const labeled = extractLabeledBlocks(lines, expectedCount)
  if (!labeled.ok) return { ok: false, reason: labeled.reason }
  const patches = [...labeled.blocks.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([index, text]) => ({ index, text }))
  return { ok: true, patches }
}

export type StructuralParagraphIssue = {
  /** 0 起段号；null 表示整窗级问题（如段落数不对、无定位段落） */
  index: number | null
  reason: string
  issue: string
  feedback: string
}

export type StructuralSegmentDiagnosis = {
  ok: boolean
  issues: StructuralParagraphIssue[]
  /** 去空白总字数 / 原文总字数 */
  totalRatio: number
  similarity: number
  riskBefore: number
  riskAfter: number
  feedbackText: string
}

function paragraphQuoteProblem(out: string, src: string): string | null {
  for (const [open, close] of [['“', '”'], ['‘', '’']] as Array<[string, string]>) {
    const candDiff = Math.abs((out.split(open).length - 1) - (out.split(close).length - 1))
    const srcDiff = Math.abs((src.split(open).length - 1) - (src.split(close).length - 1))
    if (candDiff > srcDiff) return `unbalanced_quotes:${open}`
  }
  if (countInnerMonologueQuoteIssues(out) > countInnerMonologueQuoteIssues(src)) return 'single_quote'
  if (out.includes("'") && !src.includes("'")) return 'ascii_single_quote'
  if (/”[ \t\u3000]*“/.test(out) && !/”[ \t\u3000]*“/.test(src)) return 'merged_speakers'
  return null
}

/**
 * 结构改写逐段验收（生成期控制的核心）：
 * 不整窗丢弃，而是指出「哪一段、哪个要求」没达标，交给下游只修那一段。
 * 覆盖：段数/段号、整窗篇幅合理区间、照抄相似度、段内/整窗结构风险、引号与方言。
 * 不再逐段锁等字数：字数贴近与否不是得分关键，硬锁会逼出别扭句子。
 */
export function diagnoseStructuralSegmentRewrite(args: {
  source: string
  paragraphs: string[]
}): StructuralSegmentDiagnosis {
  const sourceParas = splitHumanizeSegmentParagraphs(args.source)
  const paragraphs = args.paragraphs.map(p => p.trim())
  const issues: StructuralParagraphIssue[] = []
  const assembled = paragraphs.join('\n')
  const srcFlatAll = flatHumanizeChars(args.source)
  const outFlatAll = flatHumanizeChars(assembled)
  const totalRatio = srcFlatAll.length ? outFlatAll.length / srcFlatAll.length : 1
  const riskBeforeAssess = assessHumanizeWindowRisk(srcFlatAll)
  const riskAfterAssess = assessHumanizeWindowRisk(outFlatAll)

  if (paragraphs.length !== sourceParas.length) {
    issues.push({
      index: null,
      reason: `paragraph_count:${paragraphs.length}/${sourceParas.length}`,
      issue: `段落数不对（${paragraphs.length}/${sourceParas.length}）`,
      feedback: `段落数必须与原文一致，共 ${sourceParas.length} 段，不合并也不拆分，按「@段号 」逐段输出`,
    })
  } else {
    const perParaSim: Array<{ index: number; sim: number; weight: number }> = []
    for (let i = 0; i < paragraphs.length; i++) {
      const src = sourceParas[i] ?? ''
      const out = paragraphs[i] ?? ''
      const srcFlat = src.replace(/[\s\u3000]+/g, '')
      const outFlat = out.replace(/[\s\u3000]+/g, '')
      const add = (reason: string, issue: string, feedback: string) => {
        issues.push({ index: i, reason, issue, feedback })
      }
      const quoteProblem = paragraphQuoteProblem(out, src)
      if (quoteProblem) {
        if (quoteProblem === 'merged_speakers') {
          add(quoteProblem, '一段里并进了两个说话人的对白', '一段只放一个说话人的对白，不要出现连续两个双引号对话；按原文的说话人划分写回动作+对白')
        } else if (quoteProblem === 'single_quote') {
          add(quoteProblem, '单引号心理不规范', '心理活动用中文单引号‘……’在同一段内闭合，不跨段，禁止英文半角单引号')
        } else if (quoteProblem === 'ascii_single_quote') {
          add(quoteProblem, '用了英文半角单引号', '心理活动用中文单引号‘……’并在同一段内闭合')
        } else {
          add(quoteProblem, '引号不配对', '对白用中文双引号“……”且引号成对闭合')
        }
      }
      if (countDialectPastiche(out) - countDialectPastiche(src) > 1) {
        add('dialect_pastiche', '新增了方言土话', '不要新增方言土话/儿化词，用干净自然的普通话口语')
      }
      // 不逐段锁等字数：只看整窗篇幅是否落在合理区间（约 85%~115%），避免硬凑或删光
      const srcLen = srcFlat.length
      // 段内结构风险：原来有风险的段改写后必须降下来；原本干净（0 分）的段也不许改写时新引入风险
      const before = assessHumanizeParagraphRisk(srcFlat)
      const after = assessHumanizeParagraphRisk(outFlat)
      if (after.score >= 2 && after.score >= before.score) {
        const remain = describeHumanizeRiskReasons(after.reasons)
        const issueLabel = before.score >= 2 ? '段内结构风险没降下来' : '改写新引入了高风险结构'
        add(`paragraph_risk:${after.score}/${before.score}`, issueLabel, `本段仍有高风险结构（${remain.join('；') || after.reasons.join('、')}）：按逐段指令换结构，不能只做表面润色`)
      }
      const sim = sharedHumanizeNgramRatio(out, src)
      if (srcLen >= 18) perParaSim.push({ index: i, sim, weight: sim * srcLen })
      if (srcLen >= 18 && sim > 0.68) {
        add(`paragraph_similar:${Math.round(sim * 100)}%`, '本段和原文太像', `本段和原文重合 ${Math.round(sim * 100)}%：必须换句序、换开头、换主语，或把旁白改成对白/动作；除人名、地名、数字、固定称呼外不保留原文连续 8 个汉字以上`)
      }
    }
    // 整窗篇幅只要求落在自然区间（约 85%~115%），不锁等字数
    if (srcFlatAll.length >= 40 && (totalRatio < 0.85 || totalRatio > 1.15)) {
      const over = totalRatio > 1
      issues.push({
        index: null,
        reason: `total_length_ratio:${Math.round(totalRatio * 100)}%`,
        issue: over ? '全文写长了' : '全文写短了',
        feedback: over
          ? `全文当前 ${outFlatAll.length} 字，原文 ${srcFlatAll.length} 字（约 ${Math.round(totalRatio * 100)}%）：自然压到原文 85%~115% 即可，优先删解释、空转和重复动作，不删关键信息`
          : `全文当前 ${outFlatAll.length} 字，原文 ${srcFlatAll.length} 字（约 ${Math.round(totalRatio * 100)}%）：自然写到原文 85%~115% 即可，可补一个当场动作或半句对白，别注水`,
      })
    }
    // 整窗近似度（要求≤50%）：挑最像的段落定点换结构
    const similarity = sharedHumanizeNgramRatio(assembled, args.source)
    if (similarity > 0.5) {
      const top = [...perParaSim].sort((a, b) => b.sim - a.sim || b.weight - a.weight).slice(0, 3)
      for (const pick of top) {
        if (issues.some(x => x.index === pick.index && x.reason.startsWith('paragraph_similar'))) continue
        issues.push({
          index: pick.index,
          reason: `window_similar:${Math.round(similarity * 100)}%`,
          issue: '整窗和原文仍太像',
          feedback: `整窗与原文重合约 ${Math.round(similarity * 100)}%（要求≤50%）：本段必须大幅换结构，调换句序、换开头和主语，或把并列口令拆进动作与半截对白；不保留原文连续 8 个汉字以上`,
        })
      }
    }
    // 整窗结构风险
    if (riskBeforeAssess.score >= 4) {
      const required = Math.max(3, riskBeforeAssess.score - 2)
      if (riskAfterAssess.score > required || riskAfterAssess.score >= riskBeforeAssess.score) {
        const remain = describeHumanizeRiskReasons(riskAfterAssess.reasons)
        const riskIssuesExist = issues.some(x => x.reason.startsWith('paragraph_risk'))
        const topRisk = paragraphs
          .map((out, i) => ({
            i,
            score: assessHumanizeParagraphRisk(flatHumanizeChars(out)).score,
            weight: flatHumanizeLen(out),
          }))
          .sort((a, b) => b.score - a.score || b.weight - a.weight)
        const flagged = topRisk.filter((p, idx) =>
          p.score >= 2
          && idx < 2
          && !issues.some(x => x.index === p.i && x.reason.startsWith('paragraph_risk')),
        )
        // 优先把整窗风险落到还有段内高风险的段；段内风险已指出时不要乱点无关段
        const targets = flagged.length ? flagged : (riskIssuesExist ? [] : topRisk.slice(0, 2))
        for (const pick of targets) {
          issues.push({
            index: pick.i,
            reason: `window_risk:${riskAfterAssess.score}/${riskBeforeAssess.score}`,
            issue: '整窗高风险结构还在',
            feedback: `整窗结构风险仍未降到安全线（${remain.join('；') || riskAfterAssess.reasons.join('、')}）：本段按逐段指令改结构，不能只换近义词`,
          })
        }
      }
    }
  }

  const feedbackText = [...new Set(issues.map(x => x.index == null ? x.feedback : `第${x.index + 1}段：${x.feedback}`))].join('；')
  return {
    ok: issues.length === 0,
    issues,
    totalRatio: Math.round(totalRatio * 1000) / 1000,
    similarity: Math.round(sharedHumanizeNgramRatio(assembled, args.source) * 1000) / 1000,
    riskBefore: riskBeforeAssess.score,
    riskAfter: riskAfterAssess.score,
    feedbackText,
  }
}

function buildStructuralRepairTargets(args: {
  plan: HumanizeSegmentPlan
  sourceParas: string[]
  candidateParas: string[]
  issues: StructuralParagraphIssue[]
}): SegmentRepairTarget[] {
  const byIndex = new Map<number, StructuralParagraphIssue[]>()
  for (const issue of args.issues) {
    if (issue.index == null) continue
    if (issue.index < 0 || issue.index >= args.plan.paragraphs.length) continue
    const list = byIndex.get(issue.index) ?? []
    list.push(issue)
    byIndex.set(issue.index, list)
  }
  return [...byIndex.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([index, list]) => {
      const p = args.plan.paragraphs[index]!
      return {
        index,
        sourceParagraph: args.sourceParas[index] ?? '',
        candidateParagraph: args.candidateParas[index] ?? '',
        minChars: p.minChars,
        maxChars: p.maxChars,
        hints: p.hints,
        issue: [...new Set(list.map(x => x.issue))].join('；'),
        feedback: [...new Set(list.map(x => x.feedback))].join('；'),
      }
    })
}

export type HumanizeSegmentCheck =
  | { ok: true; flatDelta: number; riskBefore: number; riskAfter: number }
  | { ok: false; reason: string; feedback: string }

/**
 * 片段改写验收（通用，不针对具体章节）：
 * - 篇幅只要求落在自然区间（约 85%~115%），不锁等字数；
 * - 段落数允许按说话节奏小幅调整；引号/土话/截断复用通用护栏；
 * - 结构改写必须真的换结构（4-gram 重合不过高），且把结构风险分降下来。
 */
export function checkHumanizeSegmentRewrite(args: {
  rewritten: string
  source: string
  structural: boolean
}): HumanizeSegmentCheck {
  const { rewritten, source, structural } = args
  const srcFlat = flatHumanizeChars(source)
  const outFlat = flatHumanizeChars(rewritten)
  const riskBefore = assessHumanizeWindowRisk(srcFlat)
  const riskAfter = assessHumanizeWindowRisk(outFlat)
  const flatDelta = outFlat.length - srcFlat.length

  const usable = isHumanizeRewriteUsable(rewritten, source, {
    minRatio: 0.85,
    maxRatio: 1.15,
    // 片段原文几乎无方言时，最多容忍 1~2 个口语方言词
    maxAddedDialect: structural ? 1 : 2,
  })
  if (!usable.ok) {
    const reason = usable.reason
    return {
      ok: false,
      reason: `segment:${reason}`,
      feedback: humanizeSegmentFeedback(reason),
    }
  }
  // 短片段也要求篇幅大致合理（约 85%~115%），但不要求逐字等长
  if (srcFlat.length >= 20 && (flatDelta / srcFlat.length < -0.15 || flatDelta / srcFlat.length > 0.15)) {
    const reason = `length_drift:${outFlat.length}/${srcFlat.length}`
    return { ok: false, reason, feedback: humanizeSegmentFeedback(reason) }
  }
  if (structural) {
    const similarity = sharedHumanizeNgramRatio(rewritten, source)
    if (similarity > 0.5) {
      const reason = `too_similar:${Math.round(similarity * 100)}%`
      return { ok: false, reason, feedback: humanizeSegmentFeedback(reason) }
    }
    if (riskBefore.score >= 4) {
      const required = Math.max(3, riskBefore.score - 2)
      if (riskAfter.score > required || riskAfter.score >= riskBefore.score) {
        const reason = `risk_remaining:${riskAfter.score}/${riskBefore.score}:${riskAfter.reasons.join(',') || 'none'}`
        return { ok: false, reason, feedback: humanizeSegmentFeedback(reason) }
      }
    }
  }
  return { ok: true, flatDelta, riskBefore: riskBefore.score, riskAfter: riskAfter.score }
}

/**
 * 病窗整窗换结构（生成期控制）：
 * 1. 先按逐段预算生成（每段目标字数 + 段内定向指令 + @段号输出 + 禁止连续照抄 8 字）；
 * 2. 逐段验收，只把没达标的段落拿去做「段落定点修复」，其余段保留，不整窗丢弃；
 * 3. 最多 2 轮段落修复；仍不合格才整窗重生成（并带上具体段号与问题）。
 */
async function rewriteStructuralSpan(args: {
  span: HumanizeSurgerySpan
  before: string
  after: string
  billing?: TextBillingContext
  attempt: number
}): Promise<
  | { ok: true; text: string; flatDelta: number; riskBefore: number; riskAfter: number; repairs: number }
  | { ok: false; reason: string }
> {
  const { span, before, after, billing, attempt } = args
  const plan = buildHumanizeSegmentPlan(span.text)
  const sourceParas = splitHumanizeSegmentParagraphs(span.text)
  const hints = describeHumanizeRiskReasons(span.riskReasons ?? [])
  const spanLabel = `${span.paragraphStart + 1}-${span.paragraphEnd + 1}`
  const maxSegmentAttempts = 3
  const maxRepairRounds = 2
  let feedback = ''
  let lastReason = 'segment:unknown'
  for (let segAttempt = 1; segAttempt <= maxSegmentAttempts; segAttempt++) {
    const res = await humanizeAiTextDetectionPass(
      {
        text: span.text,
        mode: 'segment',
        segmentContext: { before, after },
        structural: true,
        segmentHints: hints,
        feedback: feedback || undefined,
        plan,
        temperature: 0.85,
      },
      billing
        ? { ...billing, reason: `小说章节去AI味·病窗重写（第${attempt}轮·${spanLabel}·第${segAttempt}次）` }
        : undefined,
    )
    const parsed = parseLabeledSegmentRewrite(res.content, plan.paragraphCount)
    if (!parsed.ok) {
      lastReason = `labels:${parsed.reason}`
      feedback = `上一次输出格式不对（${parsed.reason}）：必须输出 ${plan.paragraphCount} 段，每段一行、以「@1 」到「@${plan.paragraphCount} 」开头，段号连续齐全，不要输出解释或其它内容`
      logTaskWarn('Novel', 'ai-humanize-surgery-retry', { span: spanLabel, segAttempt, reason: lastReason })
      continue
    }
    let paragraphs = parsed.paragraphs.map(p => normalizeHumanizeMarkup(p))
    let repairs = 0
    let diag = diagnoseStructuralSegmentRewrite({ source: span.text, paragraphs })
    while (!diag.ok && repairs < maxRepairRounds) {
      const targets = buildStructuralRepairTargets({ plan, sourceParas, candidateParas: paragraphs, issues: diag.issues })
      if (!targets.length) break
      repairs += 1
      const repairRes = await humanizeAiTextDetectionPass(
        {
          text: span.text,
          mode: 'segment',
          segmentContext: { before, after },
          structural: true,
          plan,
          repair: { candidate: paragraphs.join('\n'), targets },
          temperature: 0.8,
        },
        billing
          ? { ...billing, reason: `小说章节去AI味·病窗段落修复（第${attempt}轮·${spanLabel}·修复${repairs}）` }
          : undefined,
      )
      const patches = parseLabeledParagraphPatches(repairRes.content, plan.paragraphCount)
      if (!patches.ok) {
        lastReason = `repair_labels:${patches.reason}`
        break
      }
      const wanted = new Set(targets.map(t => t.index + 1))
      let applied = 0
      for (const patch of patches.patches) {
        if (!wanted.has(patch.index)) continue
        paragraphs[patch.index - 1] = normalizeHumanizeMarkup(patch.text)
        applied += 1
      }
      if (!applied) {
        lastReason = 'repair_no_patch_applied'
        break
      }
      logTaskWarn('Novel', 'ai-humanize-surgery-repair', {
        span: spanLabel,
        round: repairs,
        targets: targets.map(t => t.index + 1).join(','),
        issues: targets.map(t => t.issue).join('；').slice(0, 160),
      })
      diag = diagnoseStructuralSegmentRewrite({ source: span.text, paragraphs })
    }
    const assembled = paragraphs.join('\n')
    const check = checkHumanizeSegmentRewrite({ rewritten: assembled, source: span.text, structural: true })
    if (diag.ok && check.ok) {
      return {
        ok: true,
        text: assembled,
        flatDelta: check.flatDelta,
        riskBefore: check.riskBefore,
        riskAfter: check.riskAfter,
        repairs,
      }
    }
    lastReason = !diag.ok ? (diag.issues[0]?.reason || 'diag_failed') : (check.ok ? 'unknown' : check.reason)
    feedback = (!diag.ok ? diag.feedbackText : (check.ok ? '' : check.feedback)).slice(0, 600)
    logTaskWarn('Novel', 'ai-humanize-surgery-retry', {
      span: spanLabel,
      segAttempt,
      reason: lastReason,
      repairs,
      totalRatio: diag.totalRatio,
      similarity: diag.similarity,
      feedback: feedback.slice(0, 200),
    })
  }
  return { ok: false, reason: lastReason }
}

/** 按定点手术计划逐段改写；从后往前拼接，保证前段原文偏移不漂移 */
async function rewriteHumanizeSpansSurgically(args: {
  prose: string
  spans: HumanizeSurgerySpan[]
  billing?: TextBillingContext
  attempt: number
}): Promise<{ ok: true; content: string } | { ok: false; reason: string }> {
  const { prose, spans, billing, attempt } = args
  let out = prose
  const ordered = [...spans].sort((a, b) => b.rawStart - a.rawStart)
  const maxSegmentAttempts = 3
  for (const span of ordered) {
    const before = prose.slice(Math.max(0, span.rawStart - 160), span.rawStart)
    const after = prose.slice(span.rawEnd, span.rawEnd + 160)
    const structural = span.reason === 'risk' || span.reason === 'suspected'
    const spanLabel = `${span.paragraphStart + 1}-${span.paragraphEnd + 1}`
    let acceptedText = ''
    let acceptedRiskBefore = 0
    let acceptedRiskAfter = 0
    let acceptedDelta = 0
    let repairs = 0
    if (structural) {
      const r = await rewriteStructuralSpan({ span, before, after, billing, attempt })
      if (!r.ok) return { ok: false, reason: r.reason }
      acceptedText = r.text
      acceptedDelta = r.flatDelta
      acceptedRiskBefore = r.riskBefore
      acceptedRiskAfter = r.riskAfter
      repairs = r.repairs
    } else {
      const hints = describeHumanizeRiskReasons(span.riskReasons ?? [])
      let feedback = ''
      let lastReason = 'segment:unknown'
      let accepted = false
      for (let segAttempt = 1; segAttempt <= maxSegmentAttempts; segAttempt++) {
        const res = await humanizeAiTextDetectionPass(
          {
            text: span.text,
            mode: 'segment',
            segmentContext: { before, after },
            structural: false,
            segmentHints: hints,
            feedback: feedback || undefined,
          },
          billing
            ? { ...billing, reason: `小说章节去AI味·片段精修（第${attempt}轮·${spanLabel}·第${segAttempt}次）` }
            : undefined,
        )
        const rewritten = normalizeHumanizeMarkup(res.content.trim())
        const check = checkHumanizeSegmentRewrite({ rewritten, source: span.text, structural: false })
        if (check.ok) {
          acceptedText = rewritten
          acceptedRiskBefore = check.riskBefore
          acceptedRiskAfter = check.riskAfter
          acceptedDelta = check.flatDelta
          accepted = true
          break
        }
        lastReason = check.reason
        feedback = check.feedback
        logTaskWarn('Novel', 'ai-humanize-surgery-retry', {
          span: spanLabel,
          segAttempt,
          reason: check.reason,
        })
      }
      if (!accepted) return { ok: false, reason: lastReason }
    }
    // 恢复源片段各段的段首缩进/前缀（首段前缀在 rawStart 之前仍保留在 out 中，无需重复补）
    const replacement = restoreHumanizeParagraphPrefixes(acceptedText, span)
    out = out.slice(0, span.rawStart) + replacement + out.slice(span.rawEnd)
    logTaskWarn('Novel', 'ai-humanize-surgery-span', {
      span: spanLabel,
      reason: span.reason,
      srcChars: countNovelChars(span.text),
      outChars: countNovelChars(acceptedText),
      flatDelta: acceptedDelta,
      riskBefore: acceptedRiskBefore,
      riskAfter: acceptedRiskAfter,
      ...(structural ? { repairs } : {}),
    })
  }
  return { ok: true, content: out }
}

/**
 * 改写稿统一归一到平台阅读排版：顶格段落 + 段间空一行。
 * 不再沿用/补回 `　　` 段首缩进或单换行堆叠（缩进不是朱雀得分手段，且不利于阅读）。
 */
export function normalizeHumanizeChapterLayout(candidate: string): string {
  return normalizeChapterReadableLayout(candidate)
}

function round4(v: number): number {
  return Math.round(v * 10000) / 10000
}

function pct(v: number): string {
  return `${(Math.max(0, Math.min(1, v)) * 100).toFixed(2)}%`
}

export type ZhuqueGuidedHumanizeDeps = {
  detect?: (text: string) => Promise<ZhuqueDetectResult>
  rewriteSpans?: (args: {
    prose: string
    spans: HumanizeSurgerySpan[]
    billing?: TextBillingContext
    attempt: number
  }) => Promise<{ ok: true; content: string } | { ok: false; reason: string }>
  rewriteFull?: (args: {
    text: string
    billing?: TextBillingContext
    attempt: number
  }) => Promise<string>
}

export type ZhuqueGuidedHumanizeOutcome =
  | { configured: false }
  | { configured: true; ok: false; error: string }
  | {
      configured: true
      ok: true
      content: string
      attempts: number
      accepted: number
      baseline: ZhuqueDetectResult
      final: ZhuqueDetectResult
      warning?: string
    }

/**
 * 朱雀真分才是外部平台的真实判定，站内统计/困惑度切窗只是模拟：
 * 手动去 AI 味必须用朱雀分段定位疑似窗，并在每轮改写后用朱雀复检；
 * 只有疑似占比真实下降才采纳，否则保留原稿（避免「越改人工特征越低」）。
 */
export function isZhuqueHumanizeImproved(
  before: Pick<ZhuqueDetectResult, 'ratio_confidence' | 'risk_segment_count'>,
  after: Pick<ZhuqueDetectResult, 'ratio_confidence' | 'risk_segment_count'>,
): boolean {
  const b = Number.isFinite(before.ratio_confidence) ? before.ratio_confidence : 1
  const a = Number.isFinite(after.ratio_confidence) ? after.ratio_confidence : 1
  if (a < b - 0.005) return true
  if (Math.abs(a - b) <= 0.005 && after.risk_segment_count < before.risk_segment_count) return true
  return false
}

export async function runZhuqueGuidedHumanize(args: {
  text: string
  billing?: TextBillingContext
  maxAttempts?: number
  targetRatio?: number
  borderConf?: number
  onProgress?: (status: string) => void
  logModule?: string
  billingReasonPrefix?: string
  deps?: ZhuqueGuidedHumanizeDeps
}): Promise<ZhuqueGuidedHumanizeOutcome> {
  const logModule = args.logModule || 'Novel'
  const initial = normalizeChapterReadableLayout(trimOuterChapterBlankLines(args.text))
  if (!initial.trim()) return { configured: true, ok: false, error: '正文为空' }

  let detectFn: (text: string) => Promise<ZhuqueDetectResult>
  if (args.deps?.detect) {
    detectFn = args.deps.detect
  } else {
    const resolved = await resolveZhuqueConfig()
    if (!resolved.configured) return { configured: false }
    detectFn = (text: string) => detectTextWithZhuque(text, { isMerge: false })
  }

  args.onProgress?.('正在用朱雀检测定位疑似 AI 窗口…')
  let current = initial
  let currentResult: ZhuqueDetectResult
  try {
    currentResult = await detectFn(current)
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    logTaskWarn(logModule, 'ai-humanize-zhuque-detect-failed', { phase: 'baseline', error: msg })
    return { configured: true, ok: false, error: msg }
  }
  const baseline = currentResult
  const maxAttempts = Math.max(1, Math.min(5, args.maxAttempts ?? 3))
  const targetRatio = args.targetRatio ?? 0.02
  const borderConf = args.borderConf ?? 0.45
  const billingReasonPrefix = args.billingReasonPrefix || '朱雀引导去AI味'
  // 基线已经达到人工线（疑似 ≤15%）时只做一轮定点手术，不整章重写把好稿洗坏
  const goodBaseline = baseline.ratio_confidence <= 0.15
  const loopMaxAttempts = goodBaseline ? 1 : maxAttempts
  let attempts = 0
  let accepted = 0
  let lastFailure = ''
  const logState = (event: string, data: Record<string, unknown>) => {
    logTaskWarn(logModule, event, {
      baselineRatio: round4(baseline.ratio_confidence),
      currentRatio: round4(currentResult.ratio_confidence),
      ...data,
    })
  }
  logState('ai-humanize-zhuque-baseline', {
    segments: baseline.segment_count,
    riskSegments: baseline.risk_segment_count,
  })

  const rewriteSpansFn = args.deps?.rewriteSpans
    ?? (async (a) => rewriteHumanizeSpansSurgically({
      prose: a.prose,
      spans: a.spans,
      billing: a.billing,
      attempt: a.attempt,
    }))
  const rewriteFullFn = args.deps?.rewriteFull ?? (async (a) => {
    const out = await humanizeAiTextDetectionPass(
      { text: a.text, mode: 'full' },
      a.billing
        ? { ...a.billing, reason: `${billingReasonPrefix}·整章重写（第${a.attempt}轮）` }
        : undefined,
    )
    return normalizeHumanizeChapterLayout(
      normalizeHumanizeMarkup(trimOuterChapterBlankLines(out.content)),
    )
  })

  /**
   * 朱雀定位（通用块级方法）：
   * - 逐窗 conf 是相邻两窗块分的平均（p_i=(b_{i-1}+b_i)/2），解码出块分后只改
   *   「覆盖热块最多」的窗，避免把与热块无关的贴线通过与窗口一起洗坏；
   * - 合并展示段/缺 position 的旧结果无法解码，退回原来的逐窗阈值定位。
   */
  const collectZhuqueTargetSpans = (
    result: ZhuqueDetectResult,
    prose: string,
  ): {
    spans: Array<{ start: number; end: number }>
    source: 'block' | 'fallback'
    blockDecode?: ZhuqueBlockDecodeResult
    blockPlan?: ZhuqueBlockTargetPlan
  } => {
    const decoded = decodeZhuqueBlocks(
      result.segments.map(s => ({ conf: s.conf, position: s.position, text: s.text })),
    )
    const plan = decoded.ok
      ? selectZhuqueBlockTargets(decoded, {
        windowThreshold: 0.5,
        blockThreshold: borderConf,
        maxWindows: 4,
      })
      : undefined
    if (plan?.consistent && plan.targets.length) {
      const lead = prose.length - prose.trimStart().length
      return {
        source: 'block',
        spans: plan.targets.map(t => ({
          start: t.rawStart + lead,
          end: t.rawEnd + lead,
        })),
        blockDecode: decoded,
        blockPlan: plan,
      }
    }
    return {
      source: 'fallback',
      spans: collectZhuqueRiskRawSpans(result, prose, { borderConf }),
      ...(decoded.ok ? { blockDecode: decoded } : {}),
      ...(plan ? { blockPlan: plan } : {}),
    }
  }

  while (attempts < loopMaxAttempts) {
    if (currentResult.ratio_confidence <= targetRatio) break
    const targets = collectZhuqueTargetSpans(currentResult, current)
    const riskSpans = targets.spans
    logState('ai-humanize-zhuque-targets', {
      source: targets.source,
      decodeOk: targets.blockDecode?.ok === true,
      residual: targets.blockDecode?.residual,
      blocks: targets.blockDecode?.ok
        ? targets.blockDecode.blocks.map(b => `B${b.index + 1}:${b.conf.toFixed(4)}`)
        : undefined,
      hotBlocks: targets.blockPlan?.hotBlocks.map(b => `B${b.index + 1}:${b.conf.toFixed(4)}`),
      latentHotBlocks: targets.blockPlan?.latentHotBlocks.map(b => `B${b.index + 1}:${b.conf.toFixed(4)}`),
      targetWindows: targets.blockPlan?.targets.length
        ? targets.blockPlan.targets.map(t => `W${t.windowIndex + 1}:${t.conf.toFixed(4)}->B${t.coversBlocks.map(k => k + 1).join(',')}`)
        : undefined,
      spans: riskSpans.length,
    })
    if (!riskSpans.length) break
    attempts += 1
    args.onProgress?.(`正在按朱雀疑似段改写（第 ${attempts}/${loopMaxAttempts} 轮）…`)
    const beforeRatio = currentResult.ratio_confidence
    let candidate = ''
    let candidatePath = 'surgery'
    // 奇数轮优先定点手术（只改朱雀疑似窗）；偶数轮整章重写，避免同一策略连续失败
    const preferFull = !goodBaseline && attempts % 2 === 0
    if (!preferFull) {
      const plan = planHumanizeSurgery(current, {
        suspectedRawSpans: riskSpans,
        // 朱雀可用时不再用站内风险窗另选目标，避免改坏朱雀原本判人工的窗
        riskWindows: [],
        maxCoverage: 0.85,
        blockingPatterns: 0,
      })
      logState('ai-humanize-zhuque-plan', {
        attempt: attempts,
        kind: plan.kind,
        reason: plan.reason,
        coverage: plan.kind === 'spans' ? plan.coverage : undefined,
        spans: plan.kind === 'spans'
          ? plan.spans.map(s => `${s.paragraphStart + 1}-${s.paragraphEnd + 1}:${s.reason}`).join(',')
          : undefined,
        zhuqueRiskSpans: riskSpans.length,
      })
      if (plan.kind === 'spans' && plan.spans.length) {
        try {
          const r = await rewriteSpansFn({
            prose: current,
            spans: plan.spans,
            billing: args.billing
              ? { ...args.billing, reason: `${billingReasonPrefix}·疑似窗重写（第${attempts}轮）` }
              : undefined,
            attempt: attempts,
          })
          if (r.ok) candidate = r.content
          else {
            lastFailure = `surgery:${r.reason}`
            logState('ai-humanize-zhuque-surgery-failed', { attempt: attempts, reason: r.reason })
          }
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err)
          lastFailure = `surgery_error:${msg}`
          logState('ai-humanize-zhuque-surgery-failed', { attempt: attempts, error: msg })
        }
      }
    }
    if (!candidate.trim() && !goodBaseline) {
      candidatePath = 'full'
      try {
        candidate = await rewriteFullFn({ text: current, billing: args.billing, attempt: attempts })
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err)
        lastFailure = `full_error:${msg}`
        logState('ai-humanize-zhuque-full-failed', { attempt: attempts, error: msg })
      }
    }
    candidate = normalizeHumanizeChapterLayout(candidate || '')
    if (!candidate.trim() || candidate.trim() === current.trim()) {
      lastFailure = lastFailure || 'noop'
      logState('ai-humanize-zhuque-noop', { attempt: attempts, path: candidatePath })
      continue
    }
    const usable = isHumanizeRewriteUsable(candidate, current, { minRatio: 0.85, maxRatio: 1.2 })
    if (!usable.ok) {
      lastFailure = `unusable:${usable.reason}`
      logState('ai-humanize-zhuque-candidate-rejected', {
        attempt: attempts,
        path: candidatePath,
        reason: usable.reason,
      })
      continue
    }
    let after: ZhuqueDetectResult
    try {
      after = await detectFn(candidate)
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      lastFailure = `recheck_failed:${msg}`
      logState('ai-humanize-zhuque-detect-failed', { phase: 'recheck', attempt: attempts, error: msg })
      // 复检不可用时绝不盲采候选稿
      break
    }
    if (!isZhuqueHumanizeImproved(currentResult, after)) {
      lastFailure = `zhuque_not_improved:${pct(beforeRatio)}->${pct(after.ratio_confidence)}`
      logState('ai-humanize-zhuque-rejected', {
        attempt: attempts,
        path: candidatePath,
        beforeRatio: round4(beforeRatio),
        afterRatio: round4(after.ratio_confidence),
        beforeRiskSegments: currentResult.risk_segment_count,
        afterRiskSegments: after.risk_segment_count,
      })
      continue
    }
    current = candidate
    currentResult = after
    accepted += 1
    logState('ai-humanize-zhuque-accepted', {
      attempt: attempts,
      path: candidatePath,
      beforeRatio: round4(beforeRatio),
      afterRatio: round4(after.ratio_confidence),
    })
  }

  const improved = accepted > 0 && current.trim() !== initial.trim()
  const warning = !improved && attempts > 0
    ? `朱雀检测复检未降低疑似占比${lastFailure ? `（${lastFailure}）` : ''}，当前 ${pct(currentResult.ratio_confidence)}，已保留原稿`
    : undefined
  return {
    configured: true,
    ok: true,
    content: current,
    attempts,
    accepted,
    baseline,
    final: currentResult,
    warning,
  }
}

export function shouldAcceptHumanizePass(
  beforeProb: number,
  afterProb: number,
  opts?: HumanizeAcceptOpts,
): boolean {
  if (opts?.force) return true
  const segImproved =
    (opts?.afterHighBand != null && opts.beforeHighBand != null && opts.afterHighBand < opts.beforeHighBand)
    || (opts?.afterMeanAigc != null && opts.beforeMeanAigc != null && opts.afterMeanAigc < opts.beforeMeanAigc)
    || (opts?.afterWindowAiScore != null && opts.beforeWindowAiScore != null
      && opts.afterWindowAiScore < opts.beforeWindowAiScore)
  if (segImproved) return true
  if (afterProb < beforeProb) return true
  if (afterProb > beforeProb) return false
  if (isPerplexityImproved(opts?.beforePerplexity, opts?.afterPerplexity)) return true
  const b = opts?.beforeTopSignal
  const a = opts?.afterTopSignal
  if (b != null && a != null && a <= b - 0.12) return true
  return false
}

/** PPL 升高视为变好；绝对 +0.4 或相对 +12% */
export function isPerplexityImproved(before?: number, after?: number): boolean {
  if (before == null || after == null) return false
  if (!Number.isFinite(before) || !Number.isFinite(after) || before <= 0) return false
  if (after <= before) return false
  if (after - before >= 0.4) return true
  if (after >= before * 1.12) return true
  return false
}

export type NovelAiHumanizeHookResult = {
  /** 读者正文（不含【变更记录】） */
  content: string
  /** 独立变更记录；由管线写入 metadata */
  causal_change_record?: string | null
  ai_detection: EpisodeAiDetection | null
  humanize_attempts: number
  humanize_passed: boolean
}

/** 自动去AI味：站内分高于目标才改。手动按钮单独走：不看站内分是否已低于目标。 */
export function shouldEnterHumanizeRewriteLoop(args: {
  force?: boolean
  maxAttempts: number
  probability: number
  target: number
}): boolean {
  if (args.maxAttempts <= 0) return false
  if (args.force) return true
  return args.probability > args.target
}

export function shouldContinueHumanizeRewriteLoop(args: {
  force?: boolean
  attempts: number
  maxAttempts: number
  probability: number
  target: number
  /** 已采纳的改写轮数：手动整章改写只采一轮，链式重写会把稿子越洗越像模型腔 */
  accepted?: number
}): boolean {
  if (args.attempts >= args.maxAttempts) return false
  if (args.force) return (args.accepted ?? 0) < 1
  return args.probability > args.target
}

export async function runNovelChapterAiHumanizeHook(args: {
  content: string
  episodeId: number
  chapterNumber: number
  meta: NovelMetadata
  billing?: TextBillingContext
  onProgress?: (status: string) => void
  /** 章节页手动按钮：忽略关闭自动去AI味，且不因站内分低于目标而跳过改写 */
  force?: boolean
}): Promise<NovelAiHumanizeHookResult> {
  const { episodeId, chapterNumber, meta, billing, onProgress } = args
  // 只清首尾空行，不动正文行；章节排版统一为顶格段落 + 段间空行（见 normalizeChapterReadableLayout）
  let content = trimOuterChapterBlankLines(args.content)
  if (!content) {
    return { content, ai_detection: null, humanize_attempts: 0, humanize_passed: true }
  }

  if (!args.force && !isAiHumanizeAutoEnabled(meta)) {
    const d = detachChangeRecordForStorage(content)
    return {
      content: d.prose || content,
      causal_change_record: d.changeBlock,
      ai_detection: null,
      humanize_attempts: 0,
      humanize_passed: true,
    }
  }

  const target = resolveAiHumanizeTarget(meta)
  const maxAttempts = resolveAiHumanizeMax(meta)
  const preferCrossModel = resolvePreferCrossModelDetect(meta)
  const detached = detachChangeRecordForStorage(content)
  let prose = detached.prose || content
  let changeBlock = detached.changeBlock
  // 误把大段正文拆进变更记录时，回退整章，避免假「正文过短跳过」
  if (countNovelChars(prose) < 80 && countNovelChars(content) >= 80) {
    logTaskWarn('Novel', 'ai-humanize-detach-prose-too-short', {
      chapterNumber,
      proseChars: countNovelChars(prose),
      contentChars: countNovelChars(content),
    })
    prose = content
    changeBlock = null
  }
  const charCount = countNovelChars(prose)

  if (charCount < 80) {
    // 碎片稿：不落「正文过短」徽章（管线应已用 assembled 恢复；此处仅兜底）
    logTaskWarn('Novel', 'ai-humanize-skip-short', { chapterNumber, charCount })
    return {
      content: prose,
      causal_change_record: changeBlock,
      ai_detection: null,
      humanize_attempts: 0,
      humanize_passed: true,
    }
  }

  if (charCount > MAX_HUMANIZE_CHARS) {
    const detect = detectAiText(prose)
    const ai_detection = toEpisodeDetection(detect, {
      humanize_attempts: 0,
      humanize_passed: detect.probability <= target,
      humanize_target: target,
      humanize_warning: `正文超过 ${MAX_HUMANIZE_CHARS} 字，跳过自动去 AI 味精修`,
    })
    await persistAiDetection(episodeId, ai_detection)
    return {
      content: prose,
      causal_change_record: changeBlock,
      ai_detection,
      humanize_attempts: 0,
      humanize_passed: !!ai_detection.humanize_passed,
    }
  }

  // 润色级同构打散（与数字规范化同类）：先消「了一」机械复读，再检测/精修。
  // 手动按钮（force）绝不能走这步：它会按固定句数重切段落、拆散单引号心理、
  // 在对白间插空格；实测把 89.10% 的 c49 毁成 68.77%（6 展示段 / 3 疑似窗）。
  if (!args.force) prose = diversifyNovelProseTells(prose)

  onProgress?.('正在检测 AI 痕迹…')
  let detect = await detectForHumanize(prose, billing)
  const baselineProb = detect.probability
  let attempts = 0
  let accepted = 0
  let rejected = 0
  let warning: string | undefined

  // 手动按钮且已配置朱雀检测：以朱雀真实分段为唯一手术目标 + 每轮朱雀复检，
  // 疑似占比没有真实下降就保留原稿（站内模拟窗与外部平台判定会脱节）。
  let zhuqueHandled = false
  if (args.force && maxAttempts > 0) {
    const zhuqueOut = await runZhuqueGuidedHumanize({
      text: prose,
      billing,
      maxAttempts,
      onProgress,
      logModule: 'Novel',
      billingReasonPrefix: '小说章节去AI味·朱雀引导',
    })
    if (zhuqueOut.configured) {
      zhuqueHandled = true
      if (!zhuqueOut.ok) {
        attempts = 1
        warning = `朱雀检测失败：${zhuqueOut.error}；已保留原稿`
      } else {
        attempts = zhuqueOut.attempts
        if (zhuqueOut.accepted > 0) {
          prose = zhuqueOut.content
          accepted = zhuqueOut.accepted
          detect = await detectForHumanize(
            prose,
            billing ? { ...billing, reason: `小说章节去AI味朱雀复检（第${attempts}次）` } : undefined,
          )
        }
        warning = zhuqueOut.warning
        logTaskWarn('Novel', 'ai-humanize-zhuque-summary', {
          chapterNumber,
          attempts,
          accepted,
          baselineRatio: Math.round(zhuqueOut.baseline.ratio_confidence * 10000) / 10000,
          finalRatio: Math.round(zhuqueOut.final.ratio_confidence * 10000) / 10000,
        })
      }
    }
  }

  if (!zhuqueHandled && shouldEnterHumanizeRewriteLoop({
    force: args.force,
    maxAttempts,
    probability: detect.probability,
    target,
  })) {
    // 手动按钮不再无条件整章换腔重写（实测会把 89% 人工稿洗成 40%）：
    // 默认只做篇尾窗/本地疑似窗的定点手术；只有成片结构性 AI 指纹才整章改写。
    let surgeryPlan: HumanizeSurgeryPlan | null = null
    if (args.force) {
      const patternScan = scanNovelAiPatterns(prose)
      const suspectedRawSpans = (detect.platform_window?.windows || [])
        .filter(w => w.label === 'suspected_ai')
        .map(w => ({ start: w.char_start, end: w.char_end }))
      surgeryPlan = planHumanizeSurgery(prose, {
        suspectedRawSpans,
        blockingPatterns: patternScan.blocking_count,
      })
      logTaskWarn('Novel', 'ai-humanize-surgery-plan', {
        chapterNumber,
        kind: surgeryPlan.kind,
        reason: surgeryPlan.reason,
        coverage: surgeryPlan.kind === 'spans' ? surgeryPlan.coverage : undefined,
        spans: surgeryPlan.kind === 'spans'
          ? surgeryPlan.spans.map(s => `${s.paragraphStart + 1}-${s.paragraphEnd + 1}:${s.reason}${s.riskScore != null ? `#${s.riskScore}` : ''}${s.riskReasons?.length ? `[${s.riskReasons.join('|')}]` : ''}`).join(',')
          : undefined,
        riskWindows: surgeryPlan.kind === 'spans'
          ? surgeryPlan.riskWindows
            ?.filter(w => w.score > 0)
            .map(w => `W${w.windowIndex + 1}${w.picked ? '*' : ''}:${w.score}`)
            .join(',')
          : undefined,
        baselineProb: detect.probability,
        blockingPatterns: patternScan.blocking_count,
      })
    }
    while (shouldContinueHumanizeRewriteLoop({
      force: args.force,
      attempts,
      maxAttempts,
      probability: detect.probability,
      target,
      accepted,
    })) {
      attempts += 1
      onProgress?.(`正在降低 AI 痕迹（第 ${attempts}/${maxAttempts} 轮）…`)
      const beforeProb = detect.probability
      const beforeProse = prose
      try {
        let rawCandidate: string
        if (args.force && surgeryPlan?.kind === 'spans') {
          const surgical = await rewriteHumanizeSpansSurgically({
            prose,
            spans: surgeryPlan.spans,
            billing,
            attempt: attempts,
          })
          if (!surgical.ok) {
            rejected += 1
            logTaskWarn('Novel', 'ai-humanize-candidate-rejected', {
              chapterNumber,
              attempt: attempts,
              reason: surgical.reason,
              candidateChars: countNovelChars(prose),
              sourceChars: countNovelChars(beforeProse),
            })
            continue
          }
          // 手术稿已在每个片段内单独规范过引号/排版；不得再对整章做 normalize，
          // 否则会顺带改动未选中的健康窗
          rawCandidate = surgical.content
        } else {
          const out = await humanizeAiTextDetectionPass(
            {
              text: prose,
              detection: toHint(detect, prose),
              // 手动按钮：成片指纹才整章改写；自动闭环仍用检测定点精修
              mode: args.force ? 'full' : 'excerpt',
            },
            billing
              ? { ...billing, reason: `小说章节去AI味（第${attempts}次）` }
              : undefined,
          )
          rawCandidate = trimOuterChapterBlankLines(out.content) || beforeProse
          if (args.force) {
            rawCandidate = normalizeHumanizeMarkup(rawCandidate)
            // 统一为平台阅读排版（顶格段落 + 段间空行），不再补回 `　　` 缩进
            rawCandidate = normalizeHumanizeChapterLayout(rawCandidate)
          }
        }
        // 手动改写保持原文的时间/数量写法（如「这一日」不是日期，不能被规范化成「这1日」）
        const candidate = args.force ? trimOuterChapterBlankLines(rawCandidate) : normalizeNovelTemporalNumerals(rawCandidate)
        if (!candidate.trim() || candidate.trim() === beforeProse.trim()) {
          rejected += 1
          logTaskWarn('Novel', 'ai-humanize-pass-noop', { chapterNumber, attempt: attempts })
          continue
        }
        const usable = isHumanizeRewriteUsable(
          candidate,
          beforeProse,
          args.force ? { minRatio: 0.9 } : undefined,
        )
        if (!usable.ok) {
          rejected += 1
          logTaskWarn('Novel', 'ai-humanize-candidate-rejected', {
            chapterNumber,
            attempt: attempts,
            reason: usable.reason,
            candidateChars: countNovelChars(candidate),
            sourceChars: countNovelChars(beforeProse),
          })
          continue
        }
        const afterDetect = await detectForHumanize(
          candidate,
          billing ? { ...billing, reason: `小说章节去AI味复检（第${attempts}次）` } : undefined,
        )
        const beforeTop = topSignalScore(detect)
        const afterTop = topSignalScore(afterDetect)
        if (!shouldAcceptHumanizePass(beforeProb, afterDetect.probability, {
          force: args.force,
          beforeTopSignal: beforeTop,
          afterTopSignal: afterTop,
          beforePerplexity: detect.perplexity,
          afterPerplexity: afterDetect.perplexity,
          beforeHighBand: detect.high_band_count ?? countHighBandSegments(detect.segments),
          afterHighBand: afterDetect.high_band_count ?? countHighBandSegments(afterDetect.segments),
          beforeMeanAigc: meanSegmentAigc(detect.segments),
          afterMeanAigc: meanSegmentAigc(afterDetect.segments),
          beforeWindowAiScore: detect.platform_window?.ai_score,
          afterWindowAiScore: afterDetect.platform_window?.ai_score,
        })) {
          rejected += 1
          logTaskWarn('Novel', 'ai-humanize-pass-rejected', {
            chapterNumber,
            attempt: attempts,
            before: beforeProb,
            after: afterDetect.probability,
            beforePpl: detect.perplexity,
            afterPpl: afterDetect.perplexity,
            beforeTop: Math.round(beforeTop * 100),
            afterTop: Math.round(afterTop * 100),
          })
          // 分数未降且主因未松：丢弃本轮
          continue
        }
        if (args.force) {
          // 手动整章改写：保留模型按真人声口写出的自然分段，
          // 不做 diversifyNovelProseTells 的固定 1/3/1/2 句重切与机械打散。
          prose = candidate
          detect = afterDetect
        } else {
          prose = diversifyNovelProseTells(candidate)
          detect = await detectForHumanize(
            prose,
            billing ? { ...billing, reason: `小说章节去AI味打散后复检（第${attempts}次）` } : undefined,
          )
          // 打散后若更差（概率升高，或同概率下 PPL 更差）则回退 LLM 稿
          const diversifyWorse = detect.probability > afterDetect.probability
            || (
              detect.probability === afterDetect.probability
              && isPerplexityImproved(detect.perplexity, afterDetect.perplexity)
            )
          if (diversifyWorse) {
            prose = candidate
            detect = afterDetect
          }
        }
        accepted += 1
        logTaskWarn('Novel', 'ai-humanize-pass-accepted', {
          chapterNumber,
          attempt: attempts,
          before: beforeProb,
          after: detect.probability,
          beforePpl: afterDetect.perplexity,
          afterPpl: detect.perplexity,
          beforeTop: Math.round(beforeTop * 100),
          afterTop: Math.round(topSignalScore(detect) * 100),
        })
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err)
        logTaskWarn('Novel', 'ai-humanize-pass-failed', {
          chapterNumber,
          attempt: attempts,
          error: msg,
        })
        warning = `第 ${attempts} 轮去 AI 味失败：${msg}`
        break
      }
    }
  }

  const passed = detect.probability <= target
  if (!passed && !warning) {
    if (accepted === 0 && attempts > 0) {
      warning = `去 AI 味 ${attempts} 轮均未降低 AI 率（基线 ${baselineProb}% → 仍 ${detect.probability}%），已保留改前正文`
    } else {
      warning = `已改写 ${accepted} 轮仍未压到人工线（当前 ${detect.probability}%，目标 ≤${target}%` +
        (rejected ? `；另有 ${rejected} 轮因分数升高已丢弃` : '') +
        '）'
    }
  }

  // 手动整章改写（force）或本轮没采纳任何改写稿时不重生成变更记录：
  // 既避免正文未变还白等 LLM 超时，也让手动按钮尽快返回。
  if (isCausalChainEnabled(meta) && !args.force && accepted > 0) {
    try {
      const ensured = await ensureCausalChangeRecordAppended({
        content: prose,
        chapterNumber,
        force: true,
        storedChangeRecord: changeBlock,
        billing: billing ? { ...billing, reason: '去AI味后生成变更记录' } : undefined,
      })
      prose = ensured.prose
      changeBlock = ensured.changeBlock
    } catch {
      /* ignore */
    }
  } else if (changeBlock) {
    const again = detachChangeRecordForStorage(prose)
    prose = again.prose || prose
    if (again.changeBlock) changeBlock = again.changeBlock
    detect = await detectForHumanize(
      prose,
      billing ? { ...billing, reason: '小说章节去AI味变更记录后复检' } : undefined,
    )
  }

  const finalProse = detachChangeRecordForStorage(prose).prose || prose
  let finalDetect = await detectForHumanize(
    finalProse,
    billing ? { ...billing, reason: '小说章节去AI味终检' } : undefined,
  )
  finalDetect = await withCrossModelDetectMeta(finalDetect, preferCrossModel, billing?.userId)
  const ai_detection = toEpisodeDetection(finalDetect, {
    humanize_attempts: attempts,
    humanize_passed: finalDetect.probability <= target,
    humanize_target: target,
    humanize_warning: warning || (
      finalDetect.probability <= target
        ? undefined
        : `已改写 ${attempts} 轮仍未压到人工线（当前 ${finalDetect.probability}%，目标 ≤${target}%）`
    ),
  })
  await persistAiDetection(episodeId, ai_detection)

  return {
    content: finalProse,
    causal_change_record: changeBlock,
    ai_detection,
    humanize_attempts: attempts,
    humanize_passed: !!ai_detection.humanize_passed,
  }
}

async function persistAiDetection(episodeId: number, ai_detection: EpisodeAiDetection) {
  const ep = await episodesRepo.findEpisodeById(episodeId)
  const metadata = mergeEpisodeMetadata(ep?.metadata, { ai_detection })
  await episodesRepo.updateEpisode(episodeId, { metadata, updatedAt: now() })
}
