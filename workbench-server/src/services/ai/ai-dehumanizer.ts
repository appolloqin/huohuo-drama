import { countNovelChars } from '../../common/novel/novel-char-limit.js'
import { trimOuterChapterBlankLines } from '../../common/novel/novel-paragraph-format.js'
import { buildHumanizeExcerptList } from '../../common/novel/novel-detect-excerpts.js'
import {
  formatAiPatternHints,
  scanNovelAiPatterns,
} from '../../common/novel/novel-ai-pattern-scan.js'
import { chatCompletionText, getTextConfigForModelHint, getTextConfigWithModels, type ChatMessage, type TextBillingContext } from './ai.js'
import { WEBNOVEL_HUMAN_PROSE_STYLE, WEBNOVEL_STAT_FINGERPRINT_GUIDE } from '../../agents/webnovel-prose-style.js'
import { FANQIE_DEAI_COMPACT } from '../../agents/fanqie-craft-guide.js'
import { formatHumanizeStyleChecklist } from '../../common/novel/novel-humanize-style-audit.js'
import { buildDehumanizerSystem, dehumanizerCompletionOptions } from './ai-dehumanizer-prompt.js'
import { collectNameCoveredBigrams } from './ai-text-detection.js'
import { formatAiLexiconRewriteHints } from '../../common/novel/ai-lexicon.js'
import {
  buildHumanizeSegmentPlan,
  flatHumanizeLen,
  splitHumanizeSegmentParagraphs,
  type HumanizeParagraphRole,
  type HumanizeSegmentPlan,
} from '../../common/novel/novel-humanize-risk.js'

function mergePatternDetectionHints(
  text: string,
  detection?: HumanizeDetectionHint | null,
): HumanizeDetectionHint | null {
  const pattern = formatAiPatternHints(scanNovelAiPatterns(text), 10)
  if (!pattern.length && !detection) return detection ?? null
  const base: HumanizeDetectionHint = detection ? { ...detection } : {}
  const existing = base.suggestions || []
  const merged = [
    ...pattern,
    ...existing.filter(
      (s) => !pattern.some((p) => p.match_text && s.match_text?.includes(p.match_text.slice(0, 16))),
    ),
  ].slice(0, 20)
  base.suggestions = merged
  return base
}

export const MAX_HUMANIZE_CHARS = 120000

export type HumanizeDetectionHint = {
  probability?: number
  verdict?: string
  perplexity?: number
  signals?: Array<{ key: string; score: number }>
  suggestions?: Array<{
    signal_key?: string
    excerpt?: string
    advice?: string
    match_text?: string
    count?: number
  }>
  /** 高危分段（朱雀式 band） */
  segments?: Array<{
    index: number
    band: string
    aigc: number
    text?: string
    char_start?: number
    char_end?: number
  }>
  high_band_count?: number
  /** 平台窗口模拟（约 260 原始字符句末窗 + conf>0.50 判疑似 + 原始字符加权） */
  window_report?: {
    window_chars?: number
    threshold?: number
    ai_score: number
    human_score?: number
    suspected_raw_chars?: number
    total_raw_chars?: number
    suspected_windows?: number
    windows?: Array<{
      index: number
      char_start?: number
      char_end?: number
      raw_chars?: number
      conf: number
      label: string
      text?: string
    }>
  }
}

function formatDetectionHints(hints?: HumanizeDetectionHint | null): string {
  if (!hints) return ''
  const lines: string[] = []
  if (hints.probability != null) lines.push(`AI 生成概率约 ${hints.probability}%`)
  if (hints.window_report) {
    const r = hints.window_report
    const threshold = r.threshold ?? 0.5
    const winChars = r.window_chars ?? 240
    const human = r.human_score ?? Math.round((100 - r.ai_score) * 100) / 100
    lines.push(
      `平台窗口模拟（约 ${winChars} 字/窗，conf>${threshold} 判疑似，按原始字符加权）：疑似 AI ${r.ai_score}% · 人工特征 ${human}%`
      + (r.suspected_windows != null ? ` · 疑似窗 ${r.suspected_windows} 个` : ''),
    )
    const suspectedWindows = (r.windows || [])
      .filter((w) => w.label === 'suspected_ai' || w.conf > threshold)
      .slice(0, 6)
    for (const w of suspectedWindows) {
      const snip = (w.text || '').replace(/\s+/g, ' ').slice(0, 90)
      lines.push(
        `- [疑似窗 #${w.index + 1} conf ${(Math.round(w.conf * 1000) / 10)}%${w.raw_chars != null ? ` ${w.raw_chars} 原始字` : ''}] ${snip}`,
      )
    }
    const passingWindows = (r.windows || [])
      .filter((w) => w.label !== 'suspected_ai' && w.conf <= threshold && (w.text || '').trim())
      .slice(0, 8)
    if (passingWindows.length) {
      lines.push('通过窗（已过检，逐字保留勿改写）：')
      for (const w of passingWindows) {
        const snip = (w.text || '').replace(/\s+/g, ' ').slice(0, 120)
        lines.push(`- [通过窗 #${w.index + 1} conf ${(Math.round(w.conf * 1000) / 10)}% 通过窗逐字保留] ${snip}`)
      }
    }
    if (suspectedWindows.length) {
      lines.push('窗口改写纪律（邻块平均模型）：接口返回的每窗 conf 是相邻两窗合并块的块分均值（p_i=(b_{i-1}+b_i)/2），改一窗会同时影响左右两个块。先解码块分、只改覆盖「与疑似窗相邻的热块」最多的窗；不要把所有贴线 human 窗（0.45~0.50）一起改写，通过窗保持原样。真正决定块分的是整段文字的分布与声口，不是字数/窗口边界；重点整块换掉短口令排比、工整对仗解释、结论式心理/金句、整齐问答与满段“说道”，换成具体动作、活人对白与半截碎念；篇幅自然接近（约 85%~115%）。验证可先用 2~3 窗块探针确认块分下降（首/尾窗 2 窗即单变量测试，只剩 1 窗时优先用），再整章复检。有效判据是新块分 ≤0.45 且明显低于旧块（成功改写常见 0.04~0.39），不是刚过 0.50；只把对白改成「说……」转述、只压长段或只换心理段不算换分布（驱动项是主体叙述句法）。全窗 human 即 100% 人工，停手不动潜在热块。')
    } else if (r.ai_score <= 15) {
      lines.push('窗口纪律：当前无高置信疑似窗，不要整章换腔，也无需锁字数；只改命中摘录邻域和仍有口令排比/对仗解释/结论式总结的句子，保留本来就自然的真人腔。块解码出的潜在热块只记录、不主动改写未造成疑似窗的段落。')
    }
  }
  if (hints.verdict) lines.push(`判定：${hints.verdict}`)
  if (hints.high_band_count != null) lines.push(`高危段数：${hints.high_band_count}`)
  if (hints.signals?.length) {
    const top = hints.signals
      .slice()
      .sort((a, b) => b.score - a.score)
      .slice(0, 6)
      .map(s => `${s.key} ${Math.round(s.score * 100)}%`)
    lines.push(`高发维度：${top.join('、')}`)
  }
  const hotSegs = (hints.segments || []).filter(s => s.band === 'suspected' || s.band === 'ai')
  if (hotSegs.length) {
    lines.push('高危段落（优先改节奏/句式，禁止同义词堆砌）：')
    for (const s of hotSegs.slice(0, 8)) {
      const snip = (s.text || '').replace(/\s+/g, ' ').slice(0, 100)
      lines.push(`- [#${s.index + 1} ${s.band} ${Math.round(s.aigc * 100)}%] ${snip}`)
    }
  }
  if (hints.suggestions?.length) {
    lines.push('修改建议（句级精修优先）：')
    for (const s of hints.suggestions.slice(0, 12)) {
      const parts = [
        s.signal_key ? `[${s.signal_key}]` : '',
        s.match_text ? `命中「${s.match_text.slice(0, 40)}」` : '',
        s.count != null ? `约 ${s.count} 次` : '',
        s.advice || s.excerpt?.slice(0, 80) || '',
      ].filter(Boolean)
      if (parts.length) lines.push(`- ${parts.join(' ')}`)
    }
  }
  return lines.join('\n')
}

function shouldRunDetectionPass(hints?: HumanizeDetectionHint | null): boolean {
  if (!hints) return false
  if ((hints.probability ?? 0) >= 35) return true
  if ((hints.suggestions?.length ?? 0) > 0) return true
  const topSignal = hints.signals?.reduce((m, s) => Math.max(m, s.score), 0) ?? 0
  return topSignal >= 0.55
}

/** humanize-text Method 2 Round 1 — 节奏扰动（网文散文，忌诗化） */
function buildPass1User(original: string): string {
  return [
    '【第1轮·节奏扰动】（humanize-text Method 2 Round 1）',
    WEBNOVEL_HUMAN_PROSE_STYLE,
    WEBNOVEL_STAT_FINGERPRINT_GUIDE,
    '本轮额外要求：',
    '- **句长**：叙述常见 15–40 字，动作宜干脆，写景可稍长；短句与中句混排，忌 uniform',
    '- 禁止连续 3 句以上句长相近（±5 字）；仅超长句（约 55 字+）或逗号堆叠过多时再拆段内长句',
    '- **段落**：短拍/中段/稍长交错，禁止连续多段字数接近',
    '- **用词**：补具体名词与感官，少抽象副词空转',
    '- **短语**：打散「了一/——/。他」等高复读',
    '- 改动幅度宜小，勿整章换腔；保留情节与专名；篇幅相当',
    '- 只输出改写后正文',
    '',
    '【待改写正文】',
    original,
  ].join('\n')
}

/** humanize-text Standard Step 2 — 携带 Pass1 历史的二次改写 */
function buildPass2User(): string {
  return [
    '【第2轮·网文排版收口 + 口语化】（Standard Step 2 + Method 2 Round 2）',
    WEBNOVEL_HUMAN_PROSE_STYLE,
    '本轮额外要求：',
    '- **排版**：短段（1～3 句/段）且段长要参差；段间空一行；碎句/诗化断行合并成正常段落',
    '- 对话用中文双引号 “……” 适度补口气（勿用「」）；书面套话改口语',
    '- 勿为「更口语」整章重写；保留全部信息；只输出改写后正文',
  ].join('\n')
}

/** humanize-text Method 3 — 检测引导句级精修（章节自动闭环主用） */
function buildPass3User(pass2: string, hints: string): string {
  return [
    '【第3轮·检测引导精修】（Method 3 · 保守句级）',
    '硬性约束：',
    '- **外科手术式**：只改检测建议命中的句子/邻近 1～2 句；其余原文逐字保留',
    '- **禁止整章换写**：若建议未覆盖的段落读起来自然，原样输出',
    '- 改动目标是消掉建议里的复读/书面腔；勿用另一套机械句式（如通篇零主语短句、通篇堆语气词）替代',
    '- 针对建议举例：破折号过多→该句改逗号/承接；「了一」同构过多→该处换说法；连续「。他」→仅打散相邻几句主语，勿全文删「他」',
    '- 保留情节、专名、钱数/物件；篇幅约 ±8%；对话仍用 “……”',
    '- 只输出完整正文（非 diff），勿输出【变更记录】',
    '',
    hints ? `【AI 检测参考】\n${hints}` : '',
    '',
    '【当前稿】',
    pass2,
  ].filter(Boolean).join('\n')
}

/** 短语重复专项 */
function buildPass3PhraseRepetitionUser(
  text: string,
  matchText: string,
  count: number | undefined,
  hints: string,
): string {
  const targetKeep = Math.min(3, Math.max(2, Math.ceil((count || 10) * 0.25)))
  return [
    '【专项·短语重复】',
    `命中「${matchText}」约 ${count ?? '多'} 次 → 须降到 ${targetKeep} 次以内。`,
    `- 含该短语的句子多数换说法；其余句子逐字不动`,
    '- **禁止改人名/地名专名**；专名复现不是本项目标',
    '- 禁止整章重写、另造情节、堆语气词',
    '- 只输出完整正文',
    '',
    hints ? `【AI 检测参考】\n${hints}` : '',
    '',
    '【当前稿】',
    text,
  ].filter(Boolean).join('\n')
}

/** 句长均匀专项 */
function buildPass3SentenceUniformityUser(text: string, hints: string, excerpt?: string): string {
  return [
    '【专项·句长均匀度】',
    '问题：连续多句长度过于接近，像流水账。',
    '做法（只动均匀段，其余不动）：',
    '- 把过短相邻句并成一句，或把过长句在自然停顿处拆开',
    '- 故意形成短（十余字）/中/偶长交错；禁止拆成诗化一行一句',
    excerpt ? `- 优先处理附近：${excerpt.slice(0, 80)}` : '',
    '- 保留情节与专名；只输出完整正文',
    '',
    hints ? `【AI 检测参考】\n${hints}` : '',
    '',
    '【当前稿】',
    text,
  ].filter(Boolean).join('\n')
}

/** 用词分布专项 */
function buildPass3LexicalUser(text: string, hints: string, excerpt?: string): string {
  return [
    '【专项·用词分布】',
    '问题：用词偏模型化（过密抽象词或过稀空转）。',
    '做法（只改摘录附近与明显空泛句，其余不动）：',
    '- 换成/补上具体名词、物件、气味、触感、声响；少用微微/缓缓/猛地/似乎/仿佛/四肢百骸/病根/酸软无力空转',
    '- 同一动作换不同动词，勿全程「看/走/拿」',
    '- 勿注水、勿改情节结局',
    excerpt ? `- 优先处理附近：${excerpt.slice(0, 80)}` : '',
    '- 只输出完整正文',
    '',
    hints ? `【AI 检测参考】\n${hints}` : '',
    '',
    '【当前稿】',
    text,
  ].filter(Boolean).join('\n')
}

/** C2：检测定点精修（excerpt-first，零具名文学处方） */
export function buildExcerptFirstHumanizeUser(
  text: string,
  hints: HumanizeDetectionHint | null | undefined,
  opts?: { target?: number; title?: string },
): string {
  const hintsStr = formatDetectionHints(hints) || '（无结构化建议）'
  const { items, usedFallback, wideWindow } = buildHumanizeExcerptList(hints?.suggestions, {
    text,
    probability: hints?.probability,
    perplexity: hints?.perplexity,
    target: opts?.target ?? 39,
  })
  // 高危段摘录优先插入须改列表
  const hotSegItems = (hints?.segments || [])
    .filter(s => (s.band === 'suspected' || s.band === 'ai') && (s.text || '').trim())
    .slice(0, 6)
    .map(s => ({
      signal_key: `segment_${s.band}`,
      text: (s.text || '').replace(/\s+/g, ' ').slice(0, 120),
    }))
  const windowReport = hints?.window_report
  const winThreshold = windowReport?.threshold ?? 0.5
  const hotWindowItems = (windowReport?.windows || [])
    .filter(w => (w.label === 'suspected_ai' || w.conf > winThreshold) && (w.text || '').trim())
    .slice(0, 6)
    .map(w => ({
      signal_key: `platform_window_conf_${Math.round(w.conf * 100)}`,
      text: (w.text || '').replace(/\s+/g, ' ').slice(0, 120),
    }))
  const mergedItems = [
    ...hotWindowItems,
    ...hotSegItems,
    ...items.filter(it => !hotWindowItems.some(h => h.text && it.text.includes(h.text.slice(0, 40)))
      && !hotSegItems.some(h => h.text && it.text.includes(h.text.slice(0, 40)))),
  ].slice(0, 12)
  const title = opts?.title || '【专项·检测定点精修】'
  const pplHeavy = (hints?.signals?.find(s => s.key === 'perplexity')?.score ?? 0) >= 0.55
    || (hints?.probability ?? 0) >= 70
    || (hints?.perplexity != null && hints.perplexity > 0 && hints.perplexity < 3)
  const listLines = mergedItems.length
    ? mergedItems.map((it, i) => `${i + 1}. [${it.signal_key}] ${it.text}`)
    : ['（无摘录：仅按统计指纹轻触，其余不动）']

  const scopeRules = wideWindow || pplHeavy || hotSegItems.length > 0
    ? [
      '1. 优先改「高危段落」与下列摘录所在整段：打乱句长/段长节奏、拆模板过渡；禁止同义词堆砌当主手段',
      '2. 目标：提高对检测模型的不可预测性（换搭配、拆过顺长句、段长参差）；勿只改半句敷衍',
      '3. 未点名段落尽量保留；保专名、情节、数字；禁止堆语气词、另造情节',
      '4. 只输出完整正文',
    ]
    : [
      '1. 下列「须改片段」在正文中首次出现处：向前后扩到最近句界，最多再 ±1 句；找不到则改该串字面邻域 ±40 字',
      '2. 其余原文逐字保留；保专名、情节、数字',
      '3. 禁止整章换腔、堆语气词、用另一套空转词替换',
      '4. 只输出完整正文',
    ]

  return [
    title,
    '说明：只改检测已定位的片段邻域，降低对本次检测模型的续写可预测性；改节奏/结构，不做同义词硬换。',
    usedFallback ? '说明：无定位建议，仅扰动文首/文中样本窗。' : '',
    wideWindow ? '说明：当前困惑度极低（样本窗已加宽），须实质改写开篇与命中段，禁止微调敷衍。' : '',
    hotSegItems.length ? '说明：已标注高危段，须优先改这些段的句段节奏。' : '',
    pplHeavy
      ? '说明：本次主因是困惑度偏低——须刻意换非常用搭配、打乱过顺句式，使检测模型更难猜下一句；仍保持网文可读，勿诗化、勿改情节。'
      : '',
    FANQIE_DEAI_COMPACT,
    '硬性：',
    ...scopeRules,
    '',
    '【须改片段】',
    ...listLines,
    '',
    hintsStr ? `【AI 检测参考】\n${hintsStr}` : '',
    '',
    '【当前稿】',
    text,
  ].filter(Boolean).join('\n')
}

/** 段落均匀专项（检测最高发维之一） */
function buildPass3ParagraphUniformityUser(text: string, hints: string, excerpt?: string): string {
  return [
    '【专项·段落均匀度】',
    '问题：连续多段字数接近、结构板正，像模板切段。',
    '做法（主要改分段，少改正文措辞）：',
    '- 故意做成短拍（1 句成段）/ 中段（2 句）/ 稍长（3 句）交错；禁止连续 ≥4 段字数差不多',
    '- 可把两段并一段，或把一段里的收束句拆成独立短段；对话/惊觉/拟声优先一句成段',
    '- 仍遵守每段最多 3 句；勿诗化一句一行刷屏',
    '- 勿改情节、专名与钱数物件',
    excerpt ? `- 优先处理附近：${excerpt.slice(0, 80)}` : '',
    '- 只输出完整正文',
    '',
    hints ? `【AI 检测参考】\n${hints}` : '',
    '',
    '【当前稿】',
    text,
  ].filter(Boolean).join('\n')
}

/** 口语化专项 */
function buildPass3ColloquialUser(text: string, hints: string, excerpt?: string): string {
  return [
    '【专项·口语化程度】',
    '问题：叙述/对话偏书面，语气词偏少，读起来像说明书。',
    '做法（只改偏书面句与对白，其余不动）：',
    '- 对白补自然口气（吧/呢/啊/嗯/啧/嘿/唉），仍用中文双引号 “……”',
    '- 旁白改成更生活化短句或动作接动作；少工整长喻与排比',
    '- 勿通篇堆语气词；勿改情节结局',
    excerpt ? `- 优先处理附近：${excerpt.slice(0, 80)}` : '',
    '- 只输出完整正文',
    '',
    hints ? `【AI 检测参考】\n${hints}` : '',
    '',
    '【当前稿】',
    text,
  ].filter(Boolean).join('\n')
}

/** 衔接词/套路表达专项 */
function buildPass3TransitionUser(text: string, hints: string, excerpt?: string): string {
  return [
    '【专项·衔接词/套路表达】',
    '问题：紧接着/忍不住/微微/缓缓/仿佛/不禁/嘴角微微等 AI 套路词。',
    '做法（只改命中句，其余不动）：',
    '- 删掉或换成具体动作/心理（如「紧接着」→直接写下一动作；「微微发抖」→「肩头抖了一下」）',
    '- 禁止用另一套空转词替换（勿「微微」改「轻轻」后又堆「缓缓」）',
    '- 勿改情节与专名',
    excerpt ? `- 优先处理附近：${excerpt.slice(0, 80)}` : '',
    '- 只输出完整正文',
    '',
    hints ? `【AI 检测参考】\n${hints}` : '',
    '',
    '【当前稿】',
    text,
  ].filter(Boolean).join('\n')
}

function pickTopSignalKey(hints?: HumanizeDetectionHint | null): string | null {
  if (!hints?.signals?.length) return null
  const top = hints.signals.slice().sort((a, b) => b.score - a.score)[0]
  if (!top || top.score < 0.45) return null
  return top.key
}

function pickPhraseRepetitionTarget(
  hints?: HumanizeDetectionHint | null,
  sourceText?: string,
): {
  match_text: string
  count?: number
} | null {
  const nameBigrams = sourceText ? collectNameCoveredBigrams(sourceText) : new Set<string>()
  const hit = hints?.suggestions?.find(s => {
    if (s.signal_key !== 'phrase_repetition' || !s.match_text?.trim()) return false
    // 禁止把人名覆盖的二字组当精修目标（检测侧已过滤；此处双保险）
    if (nameBigrams.has(s.match_text.trim())) return false
    return true
  })
  if (!hit?.match_text) return null
  return { match_text: hit.match_text, count: hit.count }
}

function pickSuggestionExcerpt(hints: HumanizeDetectionHint | null | undefined, signalKey: string): string | undefined {
  return hints?.suggestions?.find(s => s.signal_key === signalKey)?.excerpt
}

function buildDetectionPassUser(text: string, hints: HumanizeDetectionHint | null | undefined): string {
  return buildExcerptFirstHumanizeUser(text, hints)
}

/** 高 AI 率追加轮：与 DetectionPass 共用 excerpt-first，避免双路径漂移 */
function buildPass4PerplexityUser(text: string, hints?: HumanizeDetectionHint | null): string {
  return buildExcerptFirstHumanizeUser(text, hints, {
    title: '【第4轮·检测定点扰动】',
  })
}

/**
 * 手动按钮整章改写：不走「只改摘录邻域」的保守范围，
 * 否则站内分低（无摘录）时模型几乎原文输出，外部平台分不动。
 */
export function buildManualFullRewriteUser(
  text: string,
  _hints?: HumanizeDetectionHint | null,
  opts?: {
    /** 上一版被审计拦截的具体问题（高频词/句式/比喻/破折号/重复），本次必须改掉 */
    feedback?: string
  },
): string {
  // 手动整章改写不吃站内统计提示：站内 15% 往往与外部平台判定脱节，
  // 喂给模型只会把它往「刷统计维度」的方向引。
  const srcChars = countNovelChars(text)
  const minChars = Math.max(400, Math.round(srcChars * 0.85))
  const maxChars = Math.max(minChars + 100, Math.round(srcChars * 1.15))
  const feedback = (opts?.feedback || '').trim()
  return [
    '【手动·整章去 AI 味改写 · 按优先级改显著问题】',
    '改造优先级（从高到低，前面没改完不要先动后面）：①先清 AI 高频词与套话（Tier-1 旁白出现即换/删、套话微表情）；②再拆固定句式与排比（「不是…而是…」、否定排比、三连排比/同词头、等长长口令、整齐问答、「说道/沉声道/低声道」）；③比喻只留最准的一个（全章≤2）、一名词一修饰、删抽象堆叠与 2mm 精确细节；④破折号≤1 且不接解释、停顿用「······」、中文全角标点、无装饰符号、段落排版（不写文字墙/三五个字成段/句中回车）；⑤最后才是其他（重复表达、段落节奏等）。只改有问题的地方，原文自然通顺的句子保留，不要整章换腔。',
    '按系统提示里的要求，把下面这一章在原位改一遍：只消除 AI 腔，保留原文自然的句子与说话人顺序，情节/人物/数字/专名/对白信息/章节钩子原样保留，不改原文事实。',
    '硬红线（与系统提示里的番茄自查铁律一致，违反视为改坏）：①严禁新增原文没有的对白/台词/说话、人物、事件、设定、背景或解释——原文没有引号的地方不得凭空编对白，旁白里的信息不能变成某角色说的话；②原有对白保留说话人与信息/数字，只换口气与说法，不增加新台词；③同一句对白、同一信息、相邻段刚说过的话不得复述第二遍（删重复表达）；④原文自然通顺的句子保留，不必逐句重写。',
    '内容指标（不锁字数/不锁段落）：段句按说话节奏自然参差，允许合理合并或拆分段落，但必须保持一个说话人一段、不把两个说话人的对白并进同一段（段内不得出现”“式相邻双引号）；重点拆掉连续短口令排比、工整对仗解释、先叙事后补结论/金句、每回合“某某说道/沉声道”整齐问答、段段等长；禁止新增北方土话/方言词与刻意儿化音（瞅、咋、啥、撂、搁、甭、忒、仨、呐、哩、呗、哟、胡噜、剜、支棱等）；对白自然穿插，不必硬凑固定比例；旁白只垫肢体动作、方位和结果，动作后不补解释，禁止微表情、工整对仗和连续比喻。心理活动用中文单引号‘……’整段包住，引号不跨段，禁止英文半角 \'；破折号最多一处且不接解释；停顿用“······”。',
    `原文约 ${srcChars} 字，改写后大致 ${minChars}~${maxChars} 字（原文的 85%~115%，宁短勿注水，绝不靠硬拉长或凑字）。不要为了重写把原本自然的好句子也换掉，更不要把全章统一改成同一种土味/段子腔。不新增原文没有的情节或设定。`,
    '块级口径：外部检测按相邻两窗拼块打分，窗分只是相邻块分均值；若整章只剩开头窗或结尾窗一扇过线，只重写那一窗、不要动相邻通过窗。只把对白改成「说……」的间接转述、只压长段落或只换心理段不算换分布（实测仍在 0.49~0.61 贴线），要把整窗主体叙述的句法分布换掉（如密集对白+外貌堆叠 → 事件驱动长句叙述，或反向换成活人对白+动作+心理），新块分要 ≤0.45 且明显低于旧块。整章全窗都 human 即 100% 人工，停手不动潜在热块。',
    '口气自然、别做作：允许半截话、改口、重复强调，但别为了「像人」硬塞废话、堆怪词偏门词或抖机灵，不要刻意造单字段/拟声段或故意重复同义词。',
    'AI 高频词三级处理：Tier-1（嘴角勾起/眼中闪过/目光/脸色/不易察觉/指节泛白/深吸一口气/淡淡地/平静地/猛地/僵住了/缓缓地说/声音不大/心中一凛/心中一动/不动声色/不可置信/不容置疑/仿佛/如同/像是/一丝/一抹/空气凝固/死寂/沉寂/行云流水/至关重要/不可估量/波涛汹涌/无法想象）在旁白出现即换当场动作、结果或人话，或直接删，禁止只换近义词；Tier-2（顿时/立刻/连忙/显然/似乎/确实/几乎/渐渐/十分/沉重/淡淡/此刻/恐怕/知道/觉得/意识到/感觉到/认为/不断/再次/以及/充满/坚定/一股/些许/有点/略微/瞬间/这一刻/一时之间/纯粹/显著/好像/像/看似/紧锁/果然）只在同一约 240 字窗口出现 4 个以上时清一轮，对白口语可留；Tier-3（发干/轰/炸开/闷响/闪烁/清冷/沸腾/扭曲/撕裂/漆黑/窒息/剧痛/冰凉/巨大/凝固）写实可留，只改抽象化用法。',
    '按平台标准阅读格式输出：每段顶格单独成段（段首不要加全角/半角空格缩进），段与段之间空一行；对白用中文双引号“……”且不并进旁白。',
    '只输出完整正文，不要标题、说明、思考过程或【变更记录】。',
    ...(() => {
      const lexHints = formatAiLexiconRewriteHints(text)
      return lexHints.length
        ? ['', '【AI高频词与约240字窗口预扫（改稿定位线索，不是分数预测）】', ...lexHints]
        : []
    })(),
    '',
    ...formatHumanizeStyleChecklist(text, 'chapter'),
    ...(feedback ? ['', '【上一版仍存在的问题（本次必须优先改掉）】', feedback] : []),
    '',
    '【待重写正文】',
    text,
  ].join('\n')
}

function humanizeRoleLabel(role: HumanizeParagraphRole): string {
  if (role === 'dialogue') return '对白'
  if (role === 'monologue') return '心理'
  if (role === 'mixed') return '对白+心理'
  return '旁白'
}

function humanizeRoleDirective(role: HumanizeParagraphRole): string {
  if (role === 'dialogue') return '保留说话人、信息与数字，换说法/语气；可短、可抢话、半截话，别照抄原句'
  if (role === 'monologue') return '心理用中文单引号‘……’整段包住，改成当场算计/半截吐槽，删掉结论和格言腔'
  if (role === 'mixed') return '对白与心理分清，心理用中文单引号‘……’在同一段内闭合'
  return '旁白只留动作、方位、物件、结果，删掉解释与铺陈；不得把旁白改写成原文没有的新对白/新台词'
}

/** 手动定点精修/病窗重写：只允许改给定片段，输出只含该片段 */
export function buildManualSegmentRewriteUser(
  segment: string,
  opts?: {
    before?: string
    after?: string
    /** 病窗整窗换结构模式（只改结构风险窗）：逐段预算 + 定向换结构 + 段号输出 */
    structural?: boolean
    /** 风险信号对应的定向要求（通用规则，不含章节专名） */
    hints?: string[]
    /** 上一次改写被拒收的原因，供本次避开 */
    feedback?: string
    /** 调用方已算好的逐段计划（不传则内部计算） */
    plan?: HumanizeSegmentPlan
  },
): string {
  const before = (opts?.before || '').trim().slice(-160)
  const after = (opts?.after || '').trim().slice(0, 160)
  const hints = (opts?.hints || []).map(h => h.trim()).filter(Boolean)
  if (opts?.structural) {
    const plan = opts.plan ?? buildHumanizeSegmentPlan(segment)
    const allHints = [...new Set([...hints, ...plan.paragraphs.flatMap(p => p.hints)])]
    return [
      '【手动·病窗整窗换结构改写】',
      `下面【待改写片段】是结构风险集中的窗口（约 260 原始字符一窗），属于容易被外部检测判疑似的区域。只改这一段、只输出这一段；按下面的结构指令一次写到位。窗口只决定改哪里，不决定怎么得分，真正要换掉的是窗内的 AI 结构和腔调。外部检测把相邻两窗拼成块打分、窗分只是相邻块分均值：中间窗会同时影响左右两个块，首/尾窗只受一个块打分（2 窗对照就是单变量测试），改完这一窗就停，不要顺手改前后文/通过区。只把对白改成「说……」的间接转述、只压成长段仍堆形容词、或只换心理段都不算换分布（实测还在 0.49~0.61 贴线）；驱动项是主体叙述句法，必须整窗换主体叙述分布（如事件驱动长句间接叙述，或反向换成活人对白+动作+心理），新块分要 ≤0.45 且明显低于旧块（成功改写常见 0.04~0.39）。`,
      '',
      '【改造优先级（先改显眼处，再谈其他）】① 先清 AI 高频词与套话（Tier-1 旁白出现即换/删、微表情套话）→ ② 再拆固定句式与排比（「不是…而是…」、否定排比、三连排比/同词头、等长短口令、整齐问答）→ ③ 比喻只留最准一个（本窗≤1）、一名词一修饰、删抽象堆叠与 2mm 细节 → ④ 破折号≤1 且不接解释、标点排版 → ⑤ 最后处理其他结构问题；只改有问题的地方，原文自然句不必重写。',
      '',
      '【生成硬指标（必须同时满足）】',
      `1. 段落：按原文段序输出，共 ${plan.paragraphCount} 段，不调换顺序。输出一行一段，段首写「@段号 」（如「@1 改写后的第1段」），段号对应【逐段改写指令】与【待改写片段】的段落顺序。`,
      `2. 篇幅：自然接近原文即可，整体大致 ${plan.minChars}~${plan.maxChars} 字（约 85%~115%）；逐段不必等字数，禁止为凑字数硬塞废话或硬删信息，禁止把句子拧成别扭的长短来对数字。检测看的是内容和结构，不是字数或窗口切点。`,
      '3. 必须真换结构（防照抄）：命中的结构句要换句序、换开头、换主语或改成动作；只换几个近义词、原样保留病句不算改写。除人名、地名、数字、固定称呼外，不要整句照搬原文连续 8 个汉字以上；但原文本来就自然的句子可保留，不得为了避重而编造原文没有的对白/台词/人物/事件。',
      '4. 情节、人物、对白里的信息、数字、专名、动作结果全部保留；**严禁新增原文没有的对白/台词/说话、人物、事件、设定、背景、解释或心理**：原文没有引号的地方不得凭空加对白（旁白里的信息不能变成某角色说的话）；原有对白只换口气/说法，不增加新台词；同一句话/同一信息不得复述两遍；不删冲突。',
      '5. 病理结构必须整块拆掉：连续三句以上同结构短口令/排比/四字垛（“……的站前头，……跟上，……挨紧，……不许露”这类）；工整对仗的解释/教学腔（“正面A，它扛得住；可一旦B，它就废了”这类）；先摆事实再补结论/格言/心理总结（“这才是要练的”“……才是它的命门”这类）；每段都挂“某某说道/沉声道/低声道”的整齐问答。把口令拆进具体动作、半截对白和旁人反应；把解释改成当场顶撞、抢话或人物自己的算计；把结论改成没说完的念头或一个动作。',
      '6. 同时禁用：段末金句与总结升华、连续比喻、微表情与动作后解释（眼中闪过、嘴角勾起、目光、脸色、不易察觉、指节泛白、深吸一口气、仿佛、一丝、一抹、死寂、心中一凛等）。',
      '7. 对白用干净自然的普通话口语，可短、可抢话、可半截话；禁止新增北方土话/方言词/刻意儿化音（瞅、咋、啥、撂、搁、甭、忒、仨、呐、哩、呗、哟、胡噜、剜、支棱等）；禁止为像人硬塞怪词、碎句、拟声段。',
      '8. 标点与排版：对白用中文双引号“……”；心理活动用中文单引号‘……’整段包住、不跨段；禁止英文半角 \'；破折号最多一处且不接解释；停顿用“······”；一行一段、行首顶格。',
      FANQIE_DEAI_COMPACT,
      '9. 只输出改写后的片段正文：每段一行，不要标题、段号说明、序号解释、markdown 或【变更记录】。',
      '',
      '【逐段改写指令（第 n 段 = 【待改写片段】第 n 段）】',
      ...plan.paragraphs.map((p) => {
        const must = p.hints.length ? `；段内必须：${p.hints.join('；')}` : ''
        return `第${p.index + 1}段｜原文约 ${p.sourceChars} 字 → 建议 ${p.minChars}~${p.maxChars} 字（自然表达优先，不必凑字）｜${humanizeRoleLabel(p.role)}｜${humanizeRoleDirective(p.role)}${must}`
      }),
      ...(allHints.length ? ['', '【本窗命中的高风险结构（逐条消除）】', ...allHints.map(h => `- ${h}`)] : []),
      '',
      ...formatHumanizeStyleChecklist(segment, 'segment'),
      ...(opts.feedback ? [`【上一次改写的具体问题（本次生成时直接避开）】${opts.feedback}`] : []),
      ...(before ? [`【前文参考（只读，不要输出、不要改写）】\n${before}`] : []),
      ...(after ? [`【后文参考（只读，不要输出、不要改写）】\n${after}`] : []),
      '【待改写片段】',
      segment,
    ].join('\n')
  }
  const srcChars = flatHumanizeLen(segment)
  const paragraphCount = splitHumanizeSegmentParagraphs(segment).length
  const minChars = Math.max(20, Math.round(srcChars * 0.85))
  const maxChars = Math.max(minChars + 4, Math.round(srcChars * 1.15))
  return [
    '【手动·片段定点去 AI 味】',
    '改造优先级（先改显眼处，再谈其他）：① 先清 AI 高频词与套话（Tier-1 旁白出现即换/删）→ ② 再拆固定句式与排比（「不是…而是…」、否定排比、三连排比/同词头、等长短口令、整齐问答）→ ③ 比喻只留最准一个（本窗≤1）、一名词一修饰、删抽象堆叠与 2mm 细节 → ④ 破折号≤1 且不接解释、标点排版 → ⑤ 最后处理其他；只改有问题的地方，原文自然句不必重写。',
    `只改写下面【待改写片段】这一小段，原位改写，不改情节与信息。原文约 ${srcChars} 字、${paragraphCount} 段；改写后约 ${minChars}~${maxChars} 字，段落可自然小幅调整（约 85%~115%），不必凑字数，也不要为对齐字数硬删信息。检测看内容和结构，不靠字数或窗口位置。`,
    '保留片段里本来就自然的句子与语气，只改有 AI 腔的地方；不要整段换腔。若片段里出现连续短口令排比、工整对仗解释、先叙事后补结论/金句、每回合“某某说道/沉声道”整齐问答，要整块换结构，不要只换近义词。**严禁新增原文没有的对白/台词/说话、人物、事件、设定或解释**：原文没有引号不得凭空加对白（旁白不得变成角色台词）；原有对白只换口气/说法、信息数字不变；同一信息不得复述两遍。',
    '禁止新增土话/方言词/儿化音（瞅、咋、啥、撂、搁、甭、忒、仨、呐、哩、呗、哟、胡噜、剜、支棱等）与怪词碎句；对白用干净自然的普通话口语。',
    '对白用中文双引号“……”；心理活动用中文单引号‘……’整段包住、不跨段；禁止英文半角 \'；破折号最多一处且不接解释；停顿用“······”。',
    FANQIE_DEAI_COMPACT,
    '只输出改写后的片段正文，一行一段，不要标题、序号、说明或【变更记录】。',
    ...(hints.length ? ['【本窗命中的高风险结构（逐条消除）】', ...hints.map(h => `- ${h}`)] : []),
    '',
    ...formatHumanizeStyleChecklist(segment, 'segment'),
    ...(opts?.feedback ? [`【上一次改写被拒收（本次必须避开）】${opts.feedback}`] : []),
    ...(before ? [`【前文参考（只读，不要输出、不要改写）】\n${before}`] : []),
    ...(after ? [`【后文参考（只读，不要输出、不要改写）】\n${after}`] : []),
    '【待改写片段】',
    segment,
  ].join('\n')
}

export type SegmentRepairTarget = {
  /** 0 起段号（对应输出 @index+1） */
  index: number
  sourceParagraph: string
  candidateParagraph: string
  minChars: number
  maxChars: number
  hints: string[]
  /** 问题一句话概括 */
  issue: string
  /** 具体修改要求 */
  feedback: string
}

/** 生成后定向修复：只重写未达标的问题段，其余段不动（不整窗丢弃） */
export function buildManualParagraphRepairUser(args: {
  candidate: string
  targets: SegmentRepairTarget[]
  before?: string
  after?: string
}): string {
  const before = (args.before || '').trim().slice(-160)
  const after = (args.after || '').trim().slice(0, 160)
  const lines: string[] = [
    '【手动·病窗段落定点修复】',
    '上一版改写已经成形，但下面列出的段落没有达到要求。本次只重写这些段落；其它段落一个字都不要改，也不要输出。',
    '',
    '【必须修的问题段】',
  ]
  for (const t of args.targets) {
    const n = t.index + 1
    const hints = t.hints.length ? `；结构要求：${t.hints.join('；')}` : ''
    lines.push(
      `第${n}段｜原文 ${countNovelChars(t.sourceParagraph)} 字 → 写 ${t.minChars}~${t.maxChars} 字｜问题：${t.issue}`,
      `  原文第${n}段：${t.sourceParagraph}`,
      `  上一版第${n}段：${t.candidateParagraph}`,
      `  本次要求：${t.feedback}${hints}；保留人物、数字、专名与对白信息；严禁新增原文没有的对白/台词/说话、人物、事件、设定或解释（原文没有引号不得凭空加对白，旁白不得变成角色台词；本段原文没有引号就只用动作/方位/物件/结果或半句单引号心理改写）；不得复述同一句对白或信息；尽量不照抄原文连续 8 个汉字以上（人名、地名、数字、固定称呼除外），但不得为了避重编造内容；不得新增方言土词或微表情套话。`,
    )
  }
  lines.push(
    '',
    '【上一版完整片段（只读上下文，不要输出其它段）】',
    args.candidate,
    ...(before ? [``, '【前文参考（只读）】', before] : []),
    ...(after ? [``, '【后文参考（只读）】', after] : []),
    '',
    '【输出格式】',
    '只输出上面【必须修的问题段】的改写结果，一行一段，段首写「@段号 」，段号必须与上面一致（如「@3 改写后的第3段」）；不要输出其它段落、标题、序号说明或 markdown。',
  )
  return lines.join('\n')
}

function shouldRunPerplexityPass(hints?: HumanizeDetectionHint | null): boolean {
  return (hints?.probability ?? 0) >= 70
}

async function runPass(
  messages: ChatMessage[],
  options: Awaited<ReturnType<typeof dehumanizerCompletionOptions>>,
  billing?: TextBillingContext,
): Promise<string> {
  const text = await chatCompletionText(messages, { ...options, billing })
  return text.trim()
}

export async function humanizeAiText(args: {
  text: string
  detection?: HumanizeDetectionHint | null
}, billing?: TextBillingContext): Promise<{
  content: string
  char_count: number
  pipeline: string
}> {
  const trimmed = args.text.trim()
  if (!trimmed) throw new Error('请输入待改写正文')
  if (countNovelChars(trimmed) > MAX_HUMANIZE_CHARS) {
    throw new Error(`正文过长，单次改写不超过 ${MAX_HUMANIZE_CHARS} 字`)
  }

  // 注入句式预检（Gate 类 blocking/advisory），与统计/困惑度建议合并
  const detection = mergePatternDetectionHints(trimmed, args.detection)

  const system = await buildDehumanizerSystem()
  const charCount = countNovelChars(trimmed)
  const tokenCeiling = Math.min(16384, Math.max(2048, Math.round(charCount * 2.2)))
  const pass12Options = await dehumanizerCompletionOptions({
    maxTokens: tokenCeiling,
    temperature: 1.05,
  })
  const pass3Options = await dehumanizerCompletionOptions({
    maxTokens: tokenCeiling,
    temperature: 0.82,
  })
  const pass4Options = await dehumanizerCompletionOptions({
    maxTokens: tokenCeiling,
    temperature: 1.15,
  })

  const pipelineSteps: string[] = []

  // Pass 1 — Method 2 R1
  const pass1 = await runPass(
    [
      { role: 'system', content: system },
      { role: 'user', content: buildPass1User(trimmed) },
    ],
    pass12Options,
    billing,
  )
  pipelineSteps.push('method2_round1_burstiness')

  // Pass 2 — Standard history-aware
  const pass2 = await runPass(
    [
      { role: 'system', content: system },
      { role: 'user', content: buildPass1User(trimmed) },
      { role: 'assistant', content: pass1 },
      { role: 'user', content: buildPass2User() },
    ],
    pass12Options,
    billing,
  )
  pipelineSteps.push('standard_step2_history')

  let finalText = pass2
  const hintsStr = formatDetectionHints(detection)
  if (shouldRunDetectionPass(detection) && hintsStr) {
    finalText = await runPass(
      [
        { role: 'system', content: system },
        { role: 'user', content: buildExcerptFirstHumanizeUser(pass2, detection) },
      ],
      pass3Options,
      billing,
    )
    pipelineSteps.push('method3_detection_guided')
  }

  if (shouldRunPerplexityPass(detection)) {
    finalText = await runPass(
      [
        { role: 'system', content: system },
        { role: 'user', content: buildPass4PerplexityUser(finalText, detection) },
      ],
      pass4Options,
      billing,
    )
    pipelineSteps.push('perplexity_perturbation')
  }

  return {
    content: finalText,
    char_count: countNovelChars(finalText),
    pipeline: pipelineSteps.join(' → '),
  }
}

/**
 * 章节自动闭环用：仅跑检测引导精修（Pass3），不跑 Pass1/2。
 * 调用方自行决定是否进入本轮（不套用 shouldRunDetectionPass）。
 */
export async function humanizeAiTextDetectionPass(
  args: {
    text: string
    detection?: HumanizeDetectionHint | null
    temperature?: number
    /** excerpt=自动闭环定点精修；segment=手动定点手术只改一小段；full=手动按钮整章改写 */
    mode?: 'excerpt' | 'segment' | 'full'
    /** segment 模式下的前后只读上下文 */
    segmentContext?: { before?: string; after?: string }
    /** segment 模式：是否按「病窗整窗换结构」重写（锁字数、必须换结构） */
    structural?: boolean
    /** segment 模式：本窗命中的高风险结构对应的定向要求 */
    segmentHints?: string[]
    /** segment 模式：上一次被拒收的反馈 */
    feedback?: string
    /** segment 模式：调用方已算好的逐段预算/指令计划 */
    plan?: HumanizeSegmentPlan
    /** segment 模式：生成后只重写未达标的问题段（不整窗丢弃） */
    repair?: {
      candidate: string
      targets: SegmentRepairTarget[]
    }
  },
  billing?: TextBillingContext,
): Promise<{ content: string; char_count: number }> {
  const trimmed = trimOuterChapterBlankLines(args.text)
  if (!trimmed) throw new Error('请输入待改写正文')
  if (countNovelChars(trimmed) > MAX_HUMANIZE_CHARS) {
    throw new Error(`正文过长，单次改写不超过 ${MAX_HUMANIZE_CHARS} 字`)
  }

  const full = args.mode === 'full'
  const segment = args.mode === 'segment'
  const manual = full || segment
  const detection = mergePatternDetectionHints(trimmed, args.detection)
  const system = await buildDehumanizerSystem(
    segment ? { segmentRewrite: true } : { fullRewrite: full },
  )
  const charCount = countNovelChars(trimmed)
  // 手动改写：deepseek-flash 会大量照抄原句、分数几乎不动；
  // 优先用 kimi-k3（能真正换腔重写），未配置时回退最高优先级文本配置。
  let fullRewriteConfig: Awaited<ReturnType<typeof getTextConfigWithModels>>['cfg'] | undefined
  if (manual) {
    try {
      const kimi = await getTextConfigForModelHint(/kimi-k3/i)
      fullRewriteConfig = kimi?.cfg ?? (await getTextConfigWithModels()).cfg
    } catch {
      fullRewriteConfig = undefined
    }
  }
  // kimi-k3 思考常开（无法 disabled）：8192 曾被思考吃光，正文写到 2207 字就被 length 截断；
  // 整章重写至少给 16384，随原文字数放大，上限 32768；片段精修给小额度即可。
  const repairChars = args.repair
    ? args.repair.targets.reduce((a, t) => a + countNovelChars(t.sourceParagraph), 0)
    : 0
  // 片段/修复调用按实际要写的正文字数估算；kimi-k3 思考会再吃一截，所以下限给足
  const segmentOutChars = args.repair ? Math.max(120, repairChars) : charCount
  const tokenCeiling = full
    ? Math.min(32768, Math.max(16384, Math.round(charCount * 4.5)))
    : segment
      ? Math.min(16384, Math.max(args.structural ? 8192 : 4096, Math.round(segmentOutChars * 4.5)))
      : Math.min(16384, Math.max(2048, Math.round(charCount * 2.2)))
  const pplHeavy = (detection?.signals?.find(s => s.key === 'perplexity')?.score ?? 0) >= 0.55
    || (detection?.probability ?? 0) >= 70
    || (detection?.perplexity != null && detection.perplexity > 0 && detection.perplexity < 3)
  const baseOptions = await dehumanizerCompletionOptions({
    maxTokens: tokenCeiling,
    // 手动重写用高一档温度增加词汇与句式变异；片段精修不要太飞，保持上下文口吻；
    // 自动精修在 PPL 极低时才升温，避免小幅精修改飞。
    temperature: args.temperature ?? (full ? 1.15 : segment ? 0.95 : (pplHeavy ? 0.95 : 0.55)),
    // 截断稿（finish=length）在 AI 层抛错并重试抬额度；不能静默落库半章
    ...(manual ? { enableThinking: false, rejectTruncated: true } : {}),
  })
  const options = fullRewriteConfig ? { ...baseOptions, config: fullRewriteConfig } : baseOptions
  const userContent = full
    ? buildManualFullRewriteUser(trimmed, detection, { feedback: args.feedback })
    : segment
      ? args.repair
        ? buildManualParagraphRepairUser({
            candidate: args.repair.candidate,
            targets: args.repair.targets,
            ...args.segmentContext,
          })
        : buildManualSegmentRewriteUser(trimmed, {
            ...args.segmentContext,
            structural: args.structural,
            hints: args.segmentHints,
            feedback: args.feedback,
            plan: args.plan,
          })
      : buildDetectionPassUser(trimmed, detection)
  const content = await runPass(
    [
      { role: 'system', content: system },
      { role: 'user', content: userContent },
    ],
    options,
    billing,
  )
  if (!content.trim()) throw new Error('去 AI 味精修返回空正文')
  return { content, char_count: countNovelChars(content) }
}
