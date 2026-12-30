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
import { classifyTextLocallyAsZhuque } from '../ai/ai-detect-zhuque-local.js'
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
  type ZhuqueHumanizeRemainingItem,
  type ZhuqueHumanizeSummary,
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
import { auditHumanizeStyle } from '../../common/novel/novel-humanize-style-audit.js'
import {
  ZHUQUE_HOT_BLOCK_THRESHOLD,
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
    zhuque_detection?: ZhuqueHumanizeSummary
  },
): EpisodeAiDetection {
  // humanize_warning 只放去 AI 味自身的提示/失败原因；
  // 检测口径免责声明单独放 ai_detect_warning，避免手动接口把「参考模型不可用…」当成改写失败原因弹出。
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
    humanize_warning: extra.humanize_warning,
    ...(extra.zhuque_detection ? { zhuque_detection: extra.zhuque_detection } : {}),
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

/** 中文双引号对白对数：用于拦截「把旁白改成原文没有的新台词」 */
function countDoubleQuotedDialogue(text: string): number {
  return (String(text || '').match(/“[^”]+”/g) || []).length
}

/** 常见姓氏（仅用于从原文抽人名护栏，不追求全量） */
const HUMANIZE_SURNAMES = new Set(
  '王李张刘陈杨黄赵吴周徐孙马朱胡郭何高林罗郑梁谢宋唐许韩冯邓曹彭曾肖田董袁潘于蒋蔡余杜叶程苏魏吕丁任沈姚卢姜崔钟谭陆汪范金石廖贾夏韦付方白邹孟熊秦邱江尹薛闫段雷侯龙史陶黎贺顾毛郝龚邵万钱严覃武戴莫孔向汤柳殷常武乔文'.split(''),
)
const HUMANIZE_COMPOUND_SURNAMES = [
  '拓跋', '慕容', '欧阳', '上官', '司马', '诸葛', '东方', '皇甫', '尉迟', '独孤',
  '南宫', '夏侯', '公孙', '令狐', '宇文', '长孙', '司徒', '轩辕', '端木', '西门',
]
/** 人名候选末字若为这些高频虚词/动词，多半是「姓氏字开头的普通词/短语」而非人名 */
const HUMANIZE_NAME_TAIL_STOP = new Set('的了着过们吗呢吧啊呀么这那是和与就也都不要会能可把被让给对从向往到有无说道问答看走来去上下里外前后中时说喊叫笑哭听点住站坐起回在将于没不又已才仍正还只刚却便则而且或若虽因所为以之其此哪谁何哦嗯'.split(''))
/** 人名通常出现在分句首/标点后或这些介词连词后；句中任意位置的「姓氏字」多半是普通词的一部分 */
const HUMANIZE_NAME_PREV_OK = new Set('的了着过和与跟同对向给被让叫把请见是有在于就也都又再还只刚问说看听'.split(''))
const HUMANIZE_NAME_STOPWORDS = new Set([
  '方向', '方面', '方才', '于是', '白天', '白色', '高尚', '高兴', '高大', '高度', '马上', '马匹', '马车',
  '马蹄', '马队', '马尾', '马背', '马夫', '木头', '木门', '木桶', '木材', '柳条', '柳枝', '柳树', '杨柳',
  '石头', '时光', '时候', '周围', '周末', '周旋', '金色', '金子', '钱财', '黄色', '黄土', '雷声', '林木',
  '林子', '柳树', '杨树', '江水', '江面', '王上', '王国', '王者', '刘家', '张家', '李家', '王家', '陈家',
  '赵家', '周家', '吴家', '孙家', '马家', '朱家', '胡家', '郭家', '何家', '高家', '林家', '罗家', '郑家',
  '谢家', '宋家', '唐家', '许家', '韩家', '冯家', '邓家', '曹家', '彭家', '曾家', '肖家', '田家', '董家',
  '袁家', '潘家', '于家', '蒋家', '蔡家', '余家', '杜家', '叶家', '程家', '苏家', '魏家', '吕家', '丁家',
  '任家', '沈家', '姚家', '卢家', '姜家', '崔家', '钟家', '谭家', '陆家', '汪家', '范家', '金家', '石家',
  '廖家', '贾家', '夏家', '韦家', '付家', '方家', '白家', '邹家', '孟家', '熊家', '秦家', '邱家', '江家',
  '尹家', '薛家', '段家', '雷家', '侯家', '龙家', '史家', '陶家', '黎家', '贺家', '顾家', '毛家', '郝家',
  '龚家', '邵家', '万家', '钱家', '严家', '覃家', '武家', '戴家', '莫家', '孔家', '向家', '汤家', '柳家',
])

function countSubstringOccurrences(hay: string, needle: string): number {
  if (!needle) return 0
  let count = 0
  let idx = 0
  while ((idx = hay.indexOf(needle, idx)) !== -1) {
    count += 1
    idx += needle.length
  }
  return count
}

/**
 * 从原文抽取需要保护的人名/专名（确定性启发式：常见姓氏开头 + 重复出现 + 凝聚度过滤）。
 * 用于去 AI 味改写稿的「事实不漂移」硬护栏：改写只准换说法，不准换人/丢人。
 */
export function extractHumanizeProperNouns(text: string): string[] {
  const compact = String(text || '').replace(/[^\u4e00-\u9fff]/g, '')
  if (compact.length < 4) return []
  const counts = new Map<string, number>()
  const segments = String(text || '').split(/[^\u4e00-\u9fff]+/)
  for (const seg of segments) {
    if (seg.length < 2) continue
    for (let i = 0; i < seg.length; i++) {
      if (i > 0 && !HUMANIZE_NAME_PREV_OK.has(seg[i - 1]!)) continue
      const rest = seg.slice(i)
      let surnameLen = 0
      for (const cs of HUMANIZE_COMPOUND_SURNAMES) {
        if (rest.startsWith(cs)) { surnameLen = cs.length; break }
      }
      if (!surnameLen && HUMANIZE_SURNAMES.has(rest[0]!)) surnameLen = 1
      if (!surnameLen) continue
      // 单姓：名 1~2 字（总长 2~3）；复姓：名 1~2 字（总长 3~4）
      const totalLens = surnameLen === 2 ? [4, 3] : [3, 2]
      for (const totalLen of totalLens) {
        if (rest.length < totalLen) continue
        const tok = rest.slice(0, totalLen)
        if (HUMANIZE_NAME_STOPWORDS.has(tok)) continue
        if (HUMANIZE_NAME_TAIL_STOP.has(tok[tok.length - 1]!)) continue
        if (!counts.has(tok)) counts.set(tok, countSubstringOccurrences(compact, tok))
      }
    }
  }
  const accepted: Array<{ name: string; count: number }> = []
  for (const [name, count] of counts) {
    if (count < 2) continue
    // 凝聚度：更长串与去掉末字的前缀次数不能差太多（避免把「秦默站」这类跨词片段当人名）
    if (name.length >= 3) {
      const prefixCount = counts.get(name.slice(0, -1)) ?? countSubstringOccurrences(compact, name.slice(0, -1))
      if (count < prefixCount * 0.5) continue
    }
    accepted.push({ name, count })
  }
  accepted.sort((a, b) => b.name.length - a.name.length || b.count - a.count)
  const out: string[] = []
  for (const item of accepted) {
    // 若已被更长的候选覆盖（如「赵铁柱」覆盖「赵铁」、「周文远」覆盖「文远」），丢弃短片段
    if (out.some(longer => longer.includes(item.name) && longer.length > item.name.length)) continue
    out.push(item.name)
    if (out.length >= 24) break
  }
  return out
}

const HUMANIZE_CN_DIGITS: Record<string, number> = {
  零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
}
const HUMANIZE_CN_UNITS = new Set('年月日天夜更岁里步骑人支张枚条座面石斤文贯匹头只回次遍层丈尺寸分刻息周倍'.split(''))
/** 单字数词（一/两/三…）只在这些强单位前才算事实，避免「一支→一根」这类量词改写误判 */
const HUMANIZE_CN_TIME_UNITS = new Set('年月日天夜更岁里步周'.split(''))
const HUMANIZE_CN_NON_QUANTITY = new Set(['千万', '万一'])
const HUMANIZE_CN_NUMBER_RE = /[零一二两三四五六七八九十百千万亿]+/g

function parseChineseNumeralValue(raw: string): number | null {
  if (!raw) return null
  let total = 0
  let section = 0
  let number = 0
  let sawAny = false
  for (const ch of raw) {
    const d = HUMANIZE_CN_DIGITS[ch]
    if (d != null) { number = d; sawAny = true; continue }
    if (ch === '十') { section += (number || 1) * 10; number = 0; sawAny = true; continue }
    if (ch === '百') { section += (number || 1) * 100; number = 0; sawAny = true; continue }
    if (ch === '千') { section += (number || 1) * 1000; number = 0; sawAny = true; continue }
    if (ch === '万') { total += (section + number) * 10000; section = 0; number = 0; sawAny = true; continue }
    if (ch === '亿') { total = (total + section + number) * 100000000; section = 0; number = 0; sawAny = true; continue }
    return null
  }
  if (!sawAny) return null
  return total + section + number
}

/** 抽取原文中的数量/时间数值（阿拉伯数字与中文数字统一成数值文本，便于比对） */
export function extractHumanizeNumericFacts(text: string): string[] {
  const s = String(text || '')
  const out = new Set<string>()
  for (const m of s.matchAll(/\d+(?:\.\d+)?/g)) {
    out.add(String(Number(m[0])))
  }
  HUMANIZE_CN_NUMBER_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = HUMANIZE_CN_NUMBER_RE.exec(s)) !== null) {
    const raw = m[0]
    const next = s[m.index + raw.length] || ''
    if (HUMANIZE_CN_NON_QUANTITY.has(raw)) continue
    if (raw === '十' && next === '分') continue // 十分=很，不是数量
    // 单字只认时间单位，或「百/十」等 ≥10 的整十数+量词；避免把「一样/一边/一支」当事实
    if (raw.length < 2) {
      const singleVal = parseChineseNumeralValue(raw)
      const allowSingle = HUMANIZE_CN_TIME_UNITS.has(next)
        || ((singleVal != null && singleVal >= 10) && HUMANIZE_CN_UNITS.has(next))
      if (!allowSingle) continue
    }
    const val = parseChineseNumeralValue(raw)
    if (val == null) continue
    out.add(String(val))
  }
  return [...out]
}

/**
 * 去 AI 味「事实不漂移」硬护栏：改写只改文风/句式，不得改动原文的人名与数量/时间事实。
 * 返回 null 表示通过；否则返回可直接落日志/反馈的原因。
 */
export function findHumanizeFactDrift(source: string, candidate: string): string | null {
  const names = extractHumanizeProperNouns(source)
  const missingNames = names.filter(n => !candidate.includes(n))
  if (missingNames.length) {
    return `fact_drift:names:${missingNames.slice(0, 4).join(',')}`
  }
  const srcNums = extractHumanizeNumericFacts(source)
  if (srcNums.length) {
    const candSet = new Set(extractHumanizeNumericFacts(candidate))
    const missingNums = srcNums.filter(n => !candSet.has(n))
    if (missingNums.length) {
      return `fact_drift:numbers:${missingNums.slice(0, 6).join(',')}`
    }
  }
  return null
}

/**
 * 改写稿可用性护栏：
 * - 篇幅须接近原文（截断稿/空稿/灌水稿一律拒）
 * - 不得混入模型思考独白、改写说明或变更记录块
 * - 不得凭空新增原文没有的对白/台词（原文无对白 → 候选出现对白；或对白数异常膨胀）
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
  // 不得凭空编对白：原文没有双引号对白，候选却出现对白，或对白数量异常膨胀
  const srcDialogueQuotes = countDoubleQuotedDialogue(s)
  const candDialogueQuotes = countDoubleQuotedDialogue(c)
  if (srcDialogueQuotes === 0 && candDialogueQuotes > 0) {
    return { ok: false, reason: `invented_dialogue:${candDialogueQuotes}` }
  }
  if (
    srcDialogueQuotes > 0
    && candDialogueQuotes > srcDialogueQuotes + Math.max(2, Math.ceil(srcDialogueQuotes * 0.2))
  ) {
    return { ok: false, reason: `dialogue_inflation:${candDialogueQuotes}/${srcDialogueQuotes}` }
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

  // 段落允许按说话节奏自然合并/拆分；拆段（尤其把对白/动作从密段里拆开）是正常连载排版，
  // 不能按对称比例误杀。只拦「整章压成一坨」和明显的碎片化拆分。
  const srcParas = s.split(/\n+/).filter(x => x.trim()).length
  const candParas = c.split(/\n+/).filter(x => x.trim()).length
  if (srcParas >= 3) {
    const minParas = Math.max(1, Math.floor(srcParas * 0.75))
    const maxParas = Math.max(srcParas + 6, Math.ceil(srcParas * 2.5))
    if (candParas < minParas || candParas > maxParas) {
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
  if (reason.startsWith('invented_dialogue') || reason.startsWith('segment:invented_dialogue')) {
    return '原文没有对白，不得凭空新增台词/对白（这是改写不是续写）：保持旁白，改成动作、方位、物件、结果或半句单引号心理；原文有对白才用对白'
  }
  if (reason.startsWith('dialogue_inflation') || reason.startsWith('segment:dialogue_inflation')) {
    return '对白数量异常增多：只保留原文已有对白并换口气/说法，不得增写新台词或把旁白改成角色说的话'
  }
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
  if (reason.includes('fact_drift')) {
    return '不得改动原文事实：人名/地名/数字/时间/数量必须保留原文写法，只换句式与口气，不准换人、删人、改数、改时间'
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
  // 原文该段没有双引号对白，却被改写成「角色说：“……”」→ 凭空编台词
  if (countDoubleQuotedDialogue(src) === 0 && countDoubleQuotedDialogue(out) > 0) return 'invented_dialogue'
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
        if (quoteProblem === 'invented_dialogue') {
          add(quoteProblem, '把旁白改成了原文没有的对白（凭空新增台词）', '原文本段没有对白：不得加引号凭空编台词；保持旁白，改成动作、方位、物件、结果或半句心理（心理用中文单引号‘……’）来换结构')
        } else if (quoteProblem === 'merged_speakers') {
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
        add(`paragraph_similar:${Math.round(sim * 100)}%`, '本段和原文太像', `本段和原文重合 ${Math.round(sim * 100)}%：必须换句序、换开头、换主语或改成具体动作/结果/半句心理（原文没有对白不得加新台词）；除人名、地名、数字、固定称呼外不保留原文连续 8 个汉字以上`)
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
          feedback: `整窗与原文重合约 ${Math.round(similarity * 100)}%（要求≤50%）：本段必须大幅换结构，调换句序、换开头和主语，或把并列口令拆进动作与半截对白（不得凭空新增台词）；不保留原文连续 8 个汉字以上`,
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
    // 显著问题审计（按优先级：①高频词 → ②句式/排比/套话 → ③比喻 → ④破折号/排版 → ⑤重复）：
    // 先抓“看得见”的问题，落到对应段落定点修复；只有阻塞项（新增/未减少）才判失败。
    const styleAudit = auditHumanizeStyle({ candidate: assembled, source: args.source, scope: 'segment' })
    for (const si of styleAudit.issues) {
      if (!si.blocking) continue
      const idx = si.paragraphIndex != null && si.paragraphIndex < paragraphs.length ? si.paragraphIndex : null
      issues.push({
        index: idx,
        reason: si.code,
        issue: si.detail,
        feedback: si.feedback,
      })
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
  const factDrift = findHumanizeFactDrift(source, rewritten)
  if (factDrift) {
    return {
      ok: false,
      reason: `segment:${factDrift}`,
      feedback: humanizeSegmentFeedback(factDrift),
    }
  }
  if (countDoubleQuotedDialogue(source) === 0 && countDoubleQuotedDialogue(rewritten) > 0) {
    return {
      ok: false,
      reason: 'segment:invented_dialogue',
      feedback: humanizeSegmentFeedback('segment:invented_dialogue'),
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
  // 显著问题验收（按优先级：①高频词 → ②句式/排比/套话 → ③比喻 → ④破折号/排版 → ⑤重复）
  const styleAudit = auditHumanizeStyle({ candidate: rewritten, source, scope: 'segment' })
  if (styleAudit.blockingCount > 0) {
    const blocking = styleAudit.issues.filter(i => i.blocking)
    const first = blocking[0]!
    return {
      ok: false,
      reason: `style:${first.code}`,
      feedback: `先清显眼问题：${blocking.slice(0, 4).map(i => i.feedback).join('；')}`,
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
  let rewrittenSpans = 0
  let lastFailure = ''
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
      if (!r.ok) {
        // 单个片段改不动就跳过它，保留其它片段的改写结果；不再整段作废/回退整章重写
        lastFailure = r.reason
        logTaskWarn('Novel', 'ai-humanize-surgery-span-failed', { span: spanLabel, reason: r.reason })
        continue
      }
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
      if (!accepted) {
        lastFailure = lastReason
        logTaskWarn('Novel', 'ai-humanize-surgery-span-failed', { span: spanLabel, reason: lastReason })
        continue
      }
    }
    // 恢复源片段各段的段首缩进/前缀（首段前缀在 rawStart 之前仍保留在 out 中，无需重复补）
    const replacement = restoreHumanizeParagraphPrefixes(acceptedText, span)
    out = out.slice(0, span.rawStart) + replacement + out.slice(span.rawEnd)
    rewrittenSpans += 1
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
  if (!rewrittenSpans) return { ok: false, reason: lastFailure || 'no_span_rewritten' }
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

type ZhuqueHumanizeComparable = Pick<ZhuqueDetectResult, 'ratio_confidence' | 'risk_segment_count'>
  & Partial<Pick<ZhuqueDetectResult, 'softmax_confidence' | 'labels_ratio' | 'segments' | 'is_merge'>>

type ZhuqueHumanizeQuality = {
  ratio: number
  riskSegments: number
  /** label=1（高置信 AI 段）按字数占比，越低越好 */
  aiShare: number | null
  /** 整体置信度（越大越可能命中风险），越低越好 */
  softmax: number | null
  /** 分段平均置信度，越低越好 */
  meanConf: number | null
  /** 邻块平均解码后的块均分/热块数/最高块分，越低越好 */
  meanBlock: number | null
  hotBlocks: number | null
  maxBlock: number | null
}

function summarizeZhuqueHumanizeQuality(r: ZhuqueHumanizeComparable): ZhuqueHumanizeQuality {
  const ratio = Number.isFinite(r.ratio_confidence) ? r.ratio_confidence : 1
  const riskSegments = Number.isFinite(r.risk_segment_count) ? r.risk_segment_count : 0
  const segments = Array.isArray(r.segments) ? r.segments : []
  const softmax = typeof r.softmax_confidence === 'number' && Number.isFinite(r.softmax_confidence)
    ? r.softmax_confidence
    : null

  let aiShare: number | null = null
  if (segments.length) {
    let totalChars = 0
    let aiChars = 0
    for (const seg of segments) {
      const len = Number.isFinite(seg.char_count) && seg.char_count > 0
        ? seg.char_count
        : Math.max(1, (seg.text || '').length)
      totalChars += len
      if (seg.label === 1 || seg.label_name === 'ai') aiChars += len
    }
    if (totalChars > 0) aiShare = aiChars / totalChars
  } else if (typeof r.labels_ratio?.ai === 'number' && Number.isFinite(r.labels_ratio.ai)) {
    aiShare = r.labels_ratio.ai
  }

  let meanConf: number | null = null
  if (segments.length) {
    const sum = segments.reduce((acc, s) => acc + (Number.isFinite(s.conf) ? clampUnit(s.conf) : 0), 0)
    meanConf = sum / segments.length
  }

  let meanBlock: number | null = null
  let hotBlocks: number | null = null
  let maxBlock: number | null = null
  if (segments.length >= 2 && r.is_merge !== true) {
    const decoded = decodeZhuqueBlocks(
      segments.map(s => ({ conf: s.conf, position: s.position, text: s.text })),
    )
    if (decoded.ok && decoded.blocks.length) {
      const scores = decoded.blocks.map(b => b.conf)
      meanBlock = scores.reduce((acc, v) => acc + v, 0) / scores.length
      hotBlocks = scores.filter(v => v >= ZHUQUE_HOT_BLOCK_THRESHOLD).length
      maxBlock = Math.max(...scores)
    }
  }

  return { ratio, riskSegments, aiShare, softmax, meanConf, meanBlock, hotBlocks, maxBlock }
}

function clampUnit(v: number): number {
  return Math.max(0, Math.min(1, v))
}

function zhuqueQualityForLog(q: ZhuqueHumanizeQuality): Record<string, number> {
  const out: Record<string, number> = {
    ratio: round4(q.ratio),
    riskSegments: q.riskSegments,
  }
  if (q.aiShare != null) out.aiShare = round4(q.aiShare)
  if (q.softmax != null) out.softmax = round4(q.softmax)
  if (q.meanConf != null) out.meanConf = round4(q.meanConf)
  if (q.meanBlock != null) out.meanBlock = round4(q.meanBlock)
  if (q.hotBlocks != null) out.hotBlocks = q.hotBlocks
  if (q.maxBlock != null) out.maxBlock = round4(q.maxBlock)
  return out
}

/**
 * 把朱雀检测结果整理成「人工 / AI / 疑似 AI」三档占比 + 本次仍未合格的分段清单。
 * 未合格项会随章节 metadata 保存，下次点击去 AI 味时优先定位这些片段继续改写。
 */
export function buildZhuqueHumanizeSummary(args: {
  final: ZhuqueDetectResult
  baseline?: ZhuqueDetectResult | null
  attempts?: number
  accepted?: number
}): ZhuqueHumanizeSummary {
  const final = args.final
  const segments = Array.isArray(final.segments) ? final.segments : []
  const decoded = segments.length >= 2 && final.is_merge !== true
    ? decodeZhuqueBlocks(segments.map(s => ({ conf: s.conf, position: s.position, text: s.text })))
    : { ok: false as const }
  const blockConfs = decoded.ok ? decoded.blocks.map(b => b.conf) : []

  const remaining: ZhuqueHumanizeRemainingItem[] = []
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!
    const labelName: 'human' | 'ai' | 'suspected_ai' = seg.label === 0 || seg.label_name === 'human'
      ? 'human'
      : seg.label === 1 || seg.label_name === 'ai'
        ? 'ai'
        : 'suspected_ai'
    if (labelName === 'human') continue
    const pos = Array.isArray(seg.position) ? seg.position : null
    const charStart = pos ? Math.max(0, Math.round(Number(pos[0]) || 0)) : 0
    const charEnd = pos ? Math.max(charStart, Math.round(Number(pos[1]) || 0)) : 0
    const adjacentBlocks = [
      i - 1 >= 0 ? blockConfs[i - 1] : undefined,
      i < blockConfs.length ? blockConfs[i] : undefined,
    ].filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
    const blockConf = adjacentBlocks.length ? Math.max(...adjacentBlocks) : undefined
    const text = String(seg.text || '').slice(0, 600)
    remaining.push({
      index: Number.isFinite(seg.order) && seg.order > 0 ? seg.order : i + 1,
      char_start: charStart,
      char_end: charEnd,
      label: labelName,
      conf: round4(clampUnit(seg.conf)),
      ...(blockConf != null ? { block_conf: round4(blockConf) } : {}),
      ...(text ? { text } : {}),
      reason: labelName === 'ai' ? 'label_ai' : 'label_suspected_ai',
    })
  }

  const labels = final.labels_ratio || { human: 0, ai: 0, suspected_ai: 0 }
  const baseline = args.baseline
  const baselineLabels = baseline?.labels_ratio
  return {
    ratio_confidence: round4(clampUnit(final.ratio_confidence)),
    softmax_confidence: round4(clampUnit(final.softmax_confidence)),
    labels_ratio: {
      human: round4(clampUnit(labels.human)),
      ai: round4(clampUnit(labels.ai)),
      suspected_ai: round4(clampUnit(labels.suspected_ai)),
    },
    risk_segment_count: Math.max(0, Math.round(Number(final.risk_segment_count) || remaining.length)),
    segment_count: Math.max(0, Math.round(Number(final.segment_count) || segments.length)),
    remaining,
    remaining_count: remaining.length,
    ...(baseline
      ? {
          baseline_ratio_confidence: round4(clampUnit(baseline.ratio_confidence)),
          ...(baselineLabels
            ? {
                baseline_labels_ratio: {
                  human: round4(clampUnit(baselineLabels.human)),
                  ai: round4(clampUnit(baselineLabels.ai)),
                  suspected_ai: round4(clampUnit(baselineLabels.suspected_ai)),
                },
              }
            : {}),
        }
      : {}),
    ...(args.attempts != null ? { attempts: args.attempts } : {}),
    ...(args.accepted != null ? { accepted: args.accepted } : {}),
    checked_at: final.detected_at || now(),
  }
}

/**
 * 在上次记录仍未合格的分段里，按原文摘录定位当前正文区间（正文改写后位置可能变化）。
 * 只返回能可靠匹配到的区间；定位不到的不强行按旧坐标改写。
 */
export function locateZhuqueRemainingSpans(
  prose: string,
  remaining: ZhuqueHumanizeRemainingItem[] | null | undefined,
): Array<{ start: number; end: number }> {
  const text = String(prose || '')
  const out: Array<{ start: number; end: number }> = []
  for (const item of remaining || []) {
    const snippet = String(item?.text || '').trim()
    if (!snippet) {
      // 无摘录时只有在旧区间仍合法时兜底
      if (item.char_end > item.char_start && item.char_end <= text.length) {
        out.push({ start: item.char_start, end: item.char_end })
      }
      continue
    }
    let start = text.indexOf(snippet)
    let end = start >= 0 ? start + snippet.length : -1
    if (start < 0) {
      const head = snippet.slice(0, Math.min(48, snippet.length))
      const tail = snippet.length > 48 ? snippet.slice(-48) : ''
      if (head.length >= 8) {
        const h = text.indexOf(head)
        if (h >= 0) {
          let e = Math.min(text.length, h + snippet.length)
          if (tail && tail.length >= 8) {
            const t = text.indexOf(tail, h + head.length)
            if (t >= 0) e = Math.min(text.length, t + tail.length)
          }
          start = h
          end = e
        }
      }
    }
    if (start >= 0 && end > start) {
      out.push({ start, end: Math.min(text.length, end) })
    }
  }
  out.sort((a, b) => a.start - b.start)
  const merged: Array<{ start: number; end: number }> = []
  for (const span of out) {
    const last = merged[merged.length - 1]
    if (last && span.start <= last.end) last.end = Math.max(last.end, span.end)
    else merged.push({ ...span })
  }
  return merged
}

/**
 * 朱雀真分才是外部平台的真实判定，站内统计/困惑度切窗只是模拟：
 * 手动去 AI 味必须用朱雀分段定位疑似窗，并在每轮改写后用朱雀复检；
 * 只要复检结果相对当前稿有真实提升就采纳，否则保留当前稿（避免「越改人工特征越低」）。
 *
 * 注意：疑似占比（ratio_confidence）与风险段数（risk_segment_count）在满格文本上会饱和
 * （全部窗口都非 human 时恒为 1.00 / N 段），此时必须继续比较连续指标：
 * - 高置信 AI 段（label=1）字数占比下降（AI → suspected 也是实打实的降级）；
 * - softmax_confidence、分段平均 conf、邻块平均解码后的块分下降。
 * 否则像「AI 占比 34%→21%、平均 conf 0.87→0.72」这种明显提升会被误判为 0 提升而整稿丢弃。
 */
export function isZhuqueHumanizeImproved(
  before: ZhuqueHumanizeComparable,
  after: ZhuqueHumanizeComparable,
): boolean {
  const b = summarizeZhuqueHumanizeQuality(before)
  const a = summarizeZhuqueHumanizeQuality(after)
  const ratioEps = 0.005

  // 1) 疑似风险占比（主指标）
  if (a.ratio < b.ratio - ratioEps) return true
  if (a.ratio > b.ratio + ratioEps) return false

  // 2) 风险段数
  if (a.riskSegments < b.riskSegments) return true
  if (a.riskSegments > b.riskSegments) return false

  // 3) 高置信 AI 段占比（label 1 → label 2 属提升）
  if (a.aiShare != null && b.aiShare != null) {
    if (a.aiShare < b.aiShare - 0.003) return true
    if (a.aiShare > b.aiShare + 0.003) return false
  }

  // 4) 整体置信度
  if (a.softmax != null && b.softmax != null) {
    if (a.softmax < b.softmax - ratioEps) return true
    if (a.softmax > b.softmax + ratioEps) return false
  }

  // 5) 分段平均置信度
  if (a.meanConf != null && b.meanConf != null) {
    if (a.meanConf < b.meanConf - 0.01) return true
    if (a.meanConf > b.meanConf + 0.01) return false
  }

  // 6) 邻块平均解码的块级分数
  if (a.meanBlock != null && b.meanBlock != null) {
    if (a.meanBlock < b.meanBlock - 0.01) return true
    if (a.meanBlock > b.meanBlock + 0.01) return false
  }
  if (a.hotBlocks != null && b.hotBlocks != null) {
    if (a.hotBlocks < b.hotBlocks) return true
    if (a.hotBlocks > b.hotBlocks) return false
  }
  if (a.maxBlock != null && b.maxBlock != null) {
    if (a.maxBlock < b.maxBlock - 0.01) return true
  }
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
  /** 上次去 AI 味记录仍未合格的分段：本次点击优先继续定位/改写这些片段 */
  previousRemaining?: ZhuqueHumanizeRemainingItem[]
  deps?: ZhuqueGuidedHumanizeDeps
}): Promise<ZhuqueGuidedHumanizeOutcome> {
  const logModule = args.logModule || 'Novel'
  const initial = normalizeChapterReadableLayout(trimOuterChapterBlankLines(args.text))
  if (!initial.trim()) return { configured: true, ok: false, error: '正文为空' }

  let detectFn: (text: string) => Promise<ZhuqueDetectResult>
  let usedLocalFallback = false
  let localFallbackReason = ''
  if (args.deps?.detect) {
    const injected = args.deps.detect
    detectFn = async (text: string) => {
      const result = await injected(text)
      if (result.local_fallback) {
        usedLocalFallback = true
        localFallbackReason = result.fallback_reason || localFallbackReason || '本地回退分类'
      }
      return result
    }
  } else {
    const resolved = await resolveZhuqueConfig()
    if (!resolved.configured) return { configured: false }
    // 朱雀调用失败时回退本地同口径分类（同形结果：窗口/块均分/conf/labels/position），
    // 一次失败后本轮后续复检直接走本地，避免每轮再等超时；结果里标注 local_fallback。
    detectFn = async (text: string) => {
      const result = usedLocalFallback
        ? classifyTextLocallyAsZhuque(text, { isMerge: false, reason: localFallbackReason })
        : await detectTextWithZhuque(text, { isMerge: false, localFallback: true })
      if (result.local_fallback) {
        usedLocalFallback = true
        localFallbackReason = result.fallback_reason || localFallbackReason
      }
      return result
    }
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
    ...zhuqueQualityForLog(summarizeZhuqueHumanizeQuality(baseline)),
  })

  // 上次点击记录下来的未合格分段：先按摘录在当前正文中定位；
  // 仅保留当前检测仍判非人工（label != 0）的区间，避免把已修好的段落再次洗坏。
  const recordedRemaining = Array.isArray(args.previousRemaining) ? args.previousRemaining : []
  const locatedPreviousSpans = recordedRemaining.length
    ? locateZhuqueRemainingSpans(current, recordedRemaining)
    : []
  const baselineRiskRanges = currentResult.segments
    .filter(s => s.label !== 0 && Array.isArray(s.position))
    .map(s => ({ start: Number(s.position![0]) || 0, end: Number(s.position![1]) || 0 }))
  const previousPreferredSpans = baselineRiskRanges.length
    ? locatedPreviousSpans.filter(sp => baselineRiskRanges.some(r => sp.start < r.end && sp.end > r.start))
    : locatedPreviousSpans
  if (recordedRemaining.length) {
    logState('ai-humanize-zhuque-continue', {
      recordedRemaining: recordedRemaining.length,
      locatedSpans: locatedPreviousSpans.length,
      preferredSpans: previousPreferredSpans.length,
      previousItems: recordedRemaining
        .slice(0, 6)
        .map(it => `#${it.index}:${it.label}:${round4(it.conf)}@${it.char_start}-${it.char_end}`)
        .join(','),
    })
  }

  const rewriteSpansFn = args.deps?.rewriteSpans
    ?? (async (a) => rewriteHumanizeSpansSurgically({
      prose: a.prose,
      spans: a.spans,
      billing: a.billing,
      attempt: a.attempt,
    }))
  const rewriteFullFn = args.deps?.rewriteFull ?? (async (a) => {
    let feedback = ''
    let candidate = ''
    // 整章重写后先做「显著问题审计」（①高频词→②句式/排比/套话→③比喻→④破折号/排版→⑤重复）：
    // 若阻塞项还在（新增或没减少），带着具体问题清单再改一版；两次仍不过就交回上层按朱雀分决定。
    for (let styleTry = 1; styleTry <= 2; styleTry++) {
      const out = await humanizeAiTextDetectionPass(
        { text: a.text, mode: 'full', feedback: feedback || undefined },
        a.billing
          ? {
              ...a.billing,
              reason: `${billingReasonPrefix}·整章重写（第${a.attempt}轮${styleTry > 1 ? '·修显著问题' : ''}）`,
            }
          : undefined,
      )
      candidate = normalizeHumanizeChapterLayout(
        normalizeHumanizeMarkup(trimOuterChapterBlankLines(out.content)),
      )
      const audit = auditHumanizeStyle({ candidate, source: a.text, scope: 'chapter' })
      if (audit.blockingCount === 0) break
      const blocking = audit.issues.filter(i => i.blocking)
      feedback = blocking
        .slice(0, 8)
        .map(i => `- ${i.detail}：${i.feedback}`)
        .join('\n')
      logTaskWarn(logModule, 'ai-humanize-full-style-retry', {
        attempt: a.attempt,
        styleTry,
        blockingCount: audit.blockingCount,
        summary: audit.summary,
      })
    }
    return candidate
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
    preferredSpans?: Array<{ start: number; end: number }>,
  ): {
    spans: Array<{ start: number; end: number }>
    source: 'block' | 'fallback'
    previousSpans: number
    blockDecode?: ZhuqueBlockDecodeResult
    blockPlan?: ZhuqueBlockTargetPlan
  } => {
    const decoded = decodeZhuqueBlocks(
      result.segments.map(s => ({
        conf: s.conf,
        position: s.position,
        text: s.text,
        label: s.label,
        label_name: s.label_name,
      })),
    )
    const plan = decoded.ok
      ? selectZhuqueBlockTargets(decoded, {
        windowThreshold: 0.5,
        blockThreshold: borderConf,
        maxWindows: 4,
      })
      : undefined
    const preferred = (preferredSpans || [])
      .filter(sp => sp.end > sp.start)
      .map(sp => ({ start: Math.max(0, sp.start), end: Math.min(prose.length, sp.end) }))
    const mergeSpans = (base: Array<{ start: number; end: number }>) => {
      if (!preferred.length) return base
      const all = [...base, ...preferred].sort((a, b) => a.start - b.start)
      const merged: Array<{ start: number; end: number }> = []
      for (const span of all) {
        const last = merged[merged.length - 1]
        if (last && span.start <= last.end) last.end = Math.max(last.end, span.end)
        else merged.push({ ...span })
      }
      return merged
    }
    if (plan?.consistent && plan.targets.length) {
      const lead = prose.length - prose.trimStart().length
      const base = plan.targets.map(t => ({
        start: t.rawStart + lead,
        end: t.rawEnd + lead,
      }))
      return {
        source: 'block',
        spans: mergeSpans(base),
        previousSpans: preferred.length,
        blockDecode: decoded,
        blockPlan: plan,
      }
    }
    const fallbackSpans = collectZhuqueRiskRawSpans(result, prose, { borderConf })
    return {
      source: 'fallback',
      spans: mergeSpans(fallbackSpans),
      previousSpans: preferred.length,
      ...(decoded.ok ? { blockDecode: decoded } : {}),
      ...(plan ? { blockPlan: plan } : {}),
    }
  }

  while (attempts < loopMaxAttempts) {
    const preferredForAttempt = attempts === 0 ? previousPreferredSpans : []
    if (currentResult.ratio_confidence <= targetRatio && !preferredForAttempt.length) break
    const targets = collectZhuqueTargetSpans(currentResult, current, preferredForAttempt)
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
      aiWindows: targets.blockPlan?.aiWindows.map(i => i + 1),
      targetWindows: targets.blockPlan?.targets.length
        ? targets.blockPlan.targets.map(t => `W${t.windowIndex + 1}[${t.priority}]:${t.conf.toFixed(4)}->B${t.coversBlocks.map(k => k + 1).join(',')}`)
        : undefined,
      previousSpans: targets.previousSpans,
      spans: riskSpans.length,
    })
    if (!riskSpans.length) break
    attempts += 1
    args.onProgress?.(`正在按朱雀风险段改写（先 AI 后疑似，第 ${attempts}/${loopMaxAttempts} 轮）…`)
    const beforeRatio = currentResult.ratio_confidence
    let candidate = ''
    let candidatePath = 'surgery'
    // 每次只改定位到的片段：模型只拿到待改写片段（+前后 160 字参考），不再整章送模型；
    // 有可定位片段时不再走整章重写，也不再把整章正文塞进重写 prompt。
    const plan = planHumanizeSurgery(current, {
      suspectedRawSpans: riskSpans,
      // 朱雀可用时不再用站内风险窗另选目标，避免改坏朱雀原本判人工的窗
      riskWindows: [],
      maxCoverage: 0.85,
      blockingPatterns: 0,
      // 朱雀已定位到目标窗：覆盖率高/篇章短也按片段逐段改，不退回整章重写
      preferSpans: true,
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
    const plannedSpans = plan.kind === 'spans' ? plan.spans : []
    if (plannedSpans.length) {
      try {
        const r = await rewriteSpansFn({
          prose: current,
          spans: plannedSpans,
          billing: args.billing
            ? { ...args.billing, reason: `${billingReasonPrefix}·AI/疑似窗重写（第${attempts}轮）` }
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
    // 只有完全定位不到可改片段（plan=full）时才整章改写；片段改失败就保留原稿等下一轮
    if (!plannedSpans.length && !candidate.trim() && !goodBaseline) {
      candidatePath = 'full'
      try {
        candidate = await rewriteFullFn({ text: current, billing: args.billing, attempt: attempts })
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err)
        lastFailure = `full_error:${msg}`
        logState('ai-humanize-zhuque-full-failed', { attempt: attempts, error: msg })
      }
    }
    candidate = normalizeHumanizeChapterLayout(normalizeHumanizeMarkup(candidate || ''))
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
    const factDrift = findHumanizeFactDrift(current, candidate)
    if (factDrift) {
      lastFailure = `fact_drift:${factDrift}`
      logState('ai-humanize-zhuque-candidate-rejected', {
        attempt: attempts,
        path: candidatePath,
        reason: factDrift,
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
    const beforeResult = currentResult
    if (!isZhuqueHumanizeImproved(beforeResult, after)) {
      lastFailure = `zhuque_not_improved:${pct(beforeRatio)}->${pct(after.ratio_confidence)}`
      logState('ai-humanize-zhuque-rejected', {
        attempt: attempts,
        path: candidatePath,
        beforeRatio: round4(beforeRatio),
        afterRatio: round4(after.ratio_confidence),
        beforeRiskSegments: beforeResult.risk_segment_count,
        afterRiskSegments: after.risk_segment_count,
        before: zhuqueQualityForLog(summarizeZhuqueHumanizeQuality(beforeResult)),
        after: zhuqueQualityForLog(summarizeZhuqueHumanizeQuality(after)),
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
      before: zhuqueQualityForLog(summarizeZhuqueHumanizeQuality(beforeResult)),
      after: zhuqueQualityForLog(summarizeZhuqueHumanizeQuality(after)),
    })
  }

  const improved = accepted > 0 && current.trim() !== initial.trim()
  const failureKind = lastFailure.split(':')[0] || ''
  const candidateCallFailed = failureKind === 'full_error'
    || failureKind === 'surgery_error'
    || failureKind === 'unusable'
    || failureKind === 'recheck_failed'
  let warning: string | undefined
  if (!improved && attempts > 0) {
    warning = candidateCallFailed
      ? `去 AI 味改写未产生可用候选${lastFailure ? `（${lastFailure}）` : ''}，当前 ${pct(currentResult.ratio_confidence)}，已保留原稿`
      : `朱雀检测复检未发现提升（疑似占比/高风险段/置信度均未改善）${lastFailure ? `（${lastFailure}）` : ''}，当前 ${pct(currentResult.ratio_confidence)}，已保留原稿`
  }
  if (usedLocalFallback) {
    const localNote = `朱雀检测接口调用失败（${localFallbackReason || '未知错误'}），本次已用本地同口径启发式分类代替（非官方结果，疑似占比 ${pct(currentResult.ratio_confidence)}）`
    warning = warning ? `${warning}；${localNote}` : localNote
  }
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
  /** 上次去 AI 味记录仍未合格的分段（手动继续修改时传入） */
  previousZhuqueRemaining?: ZhuqueHumanizeRemainingItem[]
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
  // 只要相对当前稿有真实提升（疑似占比/风险段/高风险 AI 占比/置信度/块分）就采纳并保存，否则保留当前稿。
  let zhuqueHandled = false
  let zhuqueSummary: ZhuqueHumanizeSummary | undefined
  if (args.force && maxAttempts > 0) {
    const zhuqueOut = await runZhuqueGuidedHumanize({
      text: prose,
      billing,
      maxAttempts,
      onProgress,
      logModule: 'Novel',
      billingReasonPrefix: '小说章节去AI味·朱雀引导',
      previousRemaining: args.previousZhuqueRemaining,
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
        zhuqueSummary = buildZhuqueHumanizeSummary({
          final: zhuqueOut.final,
          baseline: zhuqueOut.baseline,
          attempts: zhuqueOut.attempts,
          accepted: zhuqueOut.accepted,
        })
        logTaskWarn('Novel', 'ai-humanize-zhuque-summary', {
          chapterNumber,
          attempts,
          accepted,
          baselineRatio: Math.round(zhuqueOut.baseline.ratio_confidence * 10000) / 10000,
          finalRatio: Math.round(zhuqueOut.final.ratio_confidence * 10000) / 10000,
          human: zhuqueSummary.labels_ratio.human,
          ai: zhuqueSummary.labels_ratio.ai,
          suspectedAi: zhuqueSummary.labels_ratio.suspected_ai,
          remainingCount: zhuqueSummary.remaining_count,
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
    let lastFullStyleFeedback = ''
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
              feedback: args.force ? lastFullStyleFeedback || undefined : undefined,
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
        const factDrift = findHumanizeFactDrift(beforeProse, candidate)
        if (factDrift) {
          rejected += 1
          if (args.force) {
            lastFullStyleFeedback = `上一稿改动/丢失了原文的人名或数字事实（${factDrift}）：人名/地名/数字/时间/数量必须原样保留，只改句式与口气，把人名和数字改回原文再改 AI 腔`
          }
          logTaskWarn('Novel', 'ai-humanize-candidate-rejected', {
            chapterNumber,
            attempt: attempts,
            reason: factDrift,
            candidateChars: countNovelChars(candidate),
            sourceChars: countNovelChars(beforeProse),
          })
          continue
        }
        if (args.force && attempts < maxAttempts) {
          const styleAudit = auditHumanizeStyle({ candidate, source: beforeProse, scope: 'chapter' })
          if (styleAudit.blockingCount > 0) {
            const blocking = styleAudit.issues.filter(i => i.blocking)
            lastFullStyleFeedback = blocking
              .slice(0, 8)
              .map(i => `- ${i.detail}：${i.feedback}`)
              .join('\n')
            rejected += 1
            logTaskWarn('Novel', 'ai-humanize-full-style-rejected', {
              chapterNumber,
              attempt: attempts,
              blockingCount: styleAudit.blockingCount,
              summary: styleAudit.summary,
            })
            continue
          }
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
    zhuque_detection: zhuqueSummary,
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
