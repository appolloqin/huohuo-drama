/**
 * 去 AI 味「显著问题」确定性审计（按番茄《投稿前必查：告别文风呆板与错误排版》优先级）：
 *   ① AI 高频词（Tier-1 旁白出现即换/删；Tier-2 同窗集群）
 *   ② 固定句式/套路（不是…而是…、否定排比、声音不大却…、章尾预告/总结）
 *      + 套话短语（眼中闪过/嘴角勾起/深吸一口气…）+ 排比（三连等长短句/同词头）
 *   ③ 比喻（只留最准一个；片段内 ≤1、全章 ≤2；一名词一修饰；删抽象堆叠与 2mm 细节）
 *   ④ 破折号（全章 ≤1 且不接解释）、装饰符号、标点排版
 *   ⑤ 重复表达（同一句/同一对白/刚说过的信息复述）
 *   ⑥ 其他（段落节奏/结构病理另见 novel-humanize-risk）
 *
 * 用途：
 * - 生成前把「问题在哪」列给模型，先把显而易见的地方改掉，再谈结构/剧情层面；
 * - 生成后验收：阻塞项（新增或未减少）拒收并回填到段落定点修复的反馈里。
 * 只做改稿定位与验收，不是朱雀分预测。
 */
import { scanAiLexicon, type AiLexiconWordSummary } from './ai-lexicon.js'
import { scanNovelAiPatterns, type AiPatternFinding } from './novel-ai-pattern-scan.js'
import { splitClauses, longestEqualLenRun, longestSameHeadRun } from './novel-humanize-risk.js'

export type HumanizeStyleScope = 'segment' | 'chapter'

export type HumanizeStyleCategory = 'lexicon' | 'pattern' | 'parallel' | 'simile' | 'format' | 'repeat'

export type HumanizeStyleIssue = {
  category: HumanizeStyleCategory
  /** 0 起段号（候选稿段落）；null 表示全窗/全章级问题 */
  paragraphIndex: number | null
  code: string
  detail: string
  feedback: string
  /** 阻塞：候选稿没有减少/反而新增了该问题，需拒收或回炉；false 表示已有改善、作为提示保留 */
  blocking: boolean
}

export type HumanizeStyleAudit = {
  issues: HumanizeStyleIssue[]
  blockingCount: number
  summary: string
}

const SIMILE_RE = /仿佛|犹如|宛若|好像|像是|如同|就像|活像|恰似|宛如|好似|活似/g
const DASH_RE = /—+|-{2,}/g
const SYMBOL_RE = /[△▲★☆♥♛√※]/g
const UNIT_PUNCT = /[\s\u3000“”‘’"'，。！？；：、,.!?;:…—\-（）()《》【】\[\]]/g

const PATTERN_LABELS: Partial<Record<AiPatternFinding['class'], string>> = {
  'not-is-comparison': '固定关联词句式（不是…而是…）',
  'voice-contrast': '声音不大却带着…',
  'negation-parade': '否定排比（没有…没有…只有…）',
  'trailer-ending': '章尾预告腔',
  'trailer-summary': '章末总结体',
}

function splitParagraphs(text: string): string[] {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
}

function stripDialogue(text: string): string {
  return String(text || '').replace(/“[^”]*”/g, '')
}

function countMatches(text: string, re: RegExp): number {
  const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`
  return (String(text || '').match(new RegExp(re.source, flags)) || []).length
}

function findParaIndex(paras: string[], snippet: string): number | null {
  const s = String(snippet || '').trim()
  if (!s) return null
  const idx = paras.findIndex(p => p.includes(s))
  return idx >= 0 ? idx : null
}

/** 排比/同词头短口令：返回最长连续等长句/同词头句数 */
export function detectParallelRuns(flatText: string): { equalRun: number; sameHeadRun: number } {
  const clauses = splitClauses(flatText)
  return {
    equalRun: longestEqualLenRun(clauses),
    sameHeadRun: longestSameHeadRun(clauses),
  }
}

function normalizeUnit(s: string): string {
  return s.replace(UNIT_PUNCT, '')
}

type DuplicateUnit = { count: number; sample: string; paragraphIndex: number | null }

/** 收集重复的句子/对白（标准化后长度≥minLen 且出现≥2次） */
function collectDuplicateUnits(text: string, kind: 'sentence' | 'dialogue', minLen: number): Map<string, DuplicateUnit> {
  const src = String(text || '').replace(/\r\n?/g, '\n')
  const paras = splitParagraphs(src)
  const map = new Map<string, DuplicateUnit>()
  const pushUnit = (raw: string) => {
    const sample = raw.trim()
    const key = normalizeUnit(sample)
    if (key.length < minLen) return
    const cur = map.get(key)
    if (cur) {
      cur.count += 1
      return
    }
    map.set(key, {
      count: 1,
      sample: sample.length > 24 ? `${sample.slice(0, 24)}…` : sample,
      paragraphIndex: findParaIndex(paras, sample.slice(0, 12)),
    })
  }
  if (kind === 'dialogue') {
    const re = /“([^”]{2,})”/g
    let m: RegExpExecArray | null
    while ((m = re.exec(src)) != null) pushUnit(m[1] ?? '')
  } else {
    for (const raw of src.split(/[\n。！？!?…]+/)) pushUnit(raw)
  }
  for (const [k, v] of map) {
    if (v.count < 2) map.delete(k)
  }
  return map
}

function summarizeT2Words(lex: AiLexiconWordSummary[], max = 8): string {
  return lex
    .filter(w => w.tier === 2)
    .slice(0, max)
    .map(w => `${w.word}×${w.count}`)
    .join('、')
}

export function auditHumanizeStyle(args: {
  candidate: string
  /** 原文（省略时视为“定位清单”用途：所有命中都算待处理） */
  source?: string
  scope: HumanizeStyleScope
}): HumanizeStyleAudit {
  const candidate = String(args.candidate || '')
  const source = typeof args.source === 'string' && args.source.trim() ? args.source : undefined
  const scope = args.scope
  const issues: HumanizeStyleIssue[] = []
  if (!candidate.trim()) return { issues, blockingCount: 0, summary: 'empty' }

  const candParas = splitParagraphs(candidate)
  const candNarr = candParas.map(stripDialogue)

  // —— ① AI 高频词 ——
  const candLex = scanAiLexicon(candidate, { narrationOnly: true })
  const srcLex = source ? scanAiLexicon(source, { narrationOnly: true }) : null
  const srcT1ByWord = new Map<string, number>()
  if (srcLex) {
    for (const h of srcLex.hits) {
      if (h.tier === 1) srcT1ByWord.set(h.word, (srcT1ByWord.get(h.word) ?? 0) + 1)
    }
  }
  const candT1ByWord = new Map<string, number>()
  for (const h of candLex.hits) {
    if (h.tier === 1) candT1ByWord.set(h.word, (candT1ByWord.get(h.word) ?? 0) + 1)
  }
  const candT1Total = [...candT1ByWord.values()].reduce((a, b) => a + b, 0)
  const srcT1Total = srcLex ? srcLex.tierTotals[1] : null
  const t1NotReduced = candT1Total > 0 && (srcT1Total == null || candT1Total >= srcT1Total)
  const newT1Words = [...candT1ByWord.keys()].filter(w => !srcT1ByWord.has(w))
  if (candT1Total > 0 && (t1NotReduced || newT1Words.length)) {
    const wordsToFix = new Set(t1NotReduced ? candT1ByWord.keys() : newT1Words)
    for (let i = 0; i < candParas.length; i++) {
      const paraScan = scanAiLexicon(candParas[i]!, { narrationOnly: true })
      const hitWords = [...new Set(
        paraScan.hits.filter(h => h.tier === 1 && wordsToFix.has(h.word)).map(h => h.word),
      )]
      if (!hitWords.length) continue
      issues.push({
        category: 'lexicon',
        paragraphIndex: i,
        code: 'lexicon_t1',
        detail: `AI 高频词 Tier-1：${hitWords.map(w => `${w}×${candT1ByWord.get(w) ?? 1}`).join('、')}`,
        feedback: `先清掉本段 AI 高频词 ${hitWords.map(w => `「${w}」`).join('')}：换成当场动作/结果/人话或直接删，禁止只换近义词`,
        blocking: true,
      })
    }
  }
  const candT2 = candLex.tierTotals[2]
  const srcT2 = srcLex ? srcLex.tierTotals[2] : null
  if (candT2 >= 4 && (srcT2 == null || candT2 >= srcT2)) {
    const t2Words = summarizeT2Words(candLex.summary)
    issues.push({
      category: 'lexicon',
      paragraphIndex: null,
      code: 'lexicon_t2_cluster',
      detail: `AI 高频虚词/程度词集群：${t2Words}`,
      feedback: `Tier-2 集群（同一约 240 字窗口 ≥4 个）：${t2Words} 按上下文淡出或改具体动作/结果，对白口语可留`,
      blocking: true,
    })
  }

  // —— ② 固定句式 / 套话 / 排比 ——
  const candPatterns = scanNovelAiPatterns(candidate)
  const srcPatterns = source ? scanNovelAiPatterns(source) : null
  const patternClasses: AiPatternFinding['class'][] = [
    'not-is-comparison',
    'voice-contrast',
    'negation-parade',
    'trailer-ending',
    'trailer-summary',
  ]
  for (const cls of patternClasses) {
    const candList = candPatterns.findings.filter(f => f.class === cls)
    if (!candList.length) continue
    const srcCount = srcPatterns ? srcPatterns.findings.filter(f => f.class === cls).length : 0
    const blocking = srcPatterns == null || candList.length >= srcCount
    const label = PATTERN_LABELS[cls] || cls
    for (const f of candList.slice(0, 4)) {
      issues.push({
        category: 'pattern',
        paragraphIndex: findParaIndex(candParas, f.excerpt.slice(0, 12)),
        code: `pattern:${cls}`,
        detail: `${label}「${f.excerpt}」`,
        feedback: `拆掉固定句式/套路（${label}「${f.excerpt}」）：${f.advice}`,
        blocking,
      })
    }
  }
  const candStock = candPatterns.findings.filter(f => f.class === 'stock-phrase')
  const srcStock = srcPatterns ? srcPatterns.findings.filter(f => f.class === 'stock-phrase').length : 0
  if (candStock.length && (srcPatterns == null || candStock.length >= srcStock)) {
    for (const f of candStock.slice(0, 4)) {
      issues.push({
        category: 'pattern',
        paragraphIndex: findParaIndex(candParas, f.excerpt.slice(0, 12)),
        code: 'pattern:stock-phrase',
        detail: `AI 套话「${f.excerpt}」`,
        feedback: `去掉套话「${f.excerpt}」：${f.advice}`,
        blocking: true,
      })
    }
  }

  const candParallel = detectParallelRuns(candNarr.join('\n'))
  const srcParallel = source
    ? detectParallelRuns(splitParagraphs(source).map(stripDialogue).join('\n'))
    : null
  const candParallelRun = Math.max(candParallel.equalRun, candParallel.sameHeadRun)
  const srcParallelRun = srcParallel ? Math.max(srcParallel.equalRun, srcParallel.sameHeadRun) : 0
  if (candParallelRun >= 3) {
    const blocking = srcParallel == null || candParallelRun >= srcParallelRun
    for (let i = 0; i < candParas.length; i++) {
      const run = detectParallelRuns(candNarr[i]!)
      const n = Math.max(run.equalRun, run.sameHeadRun)
      if (n < 3) continue
      issues.push({
        category: 'parallel',
        paragraphIndex: i,
        code: run.sameHeadRun >= run.equalRun ? 'parallel:same_head' : 'parallel:equal_len',
        detail: `排比/等长短口令连续 ${n} 连`,
        feedback: `拆掉连续 ${n} 句同结构排比/短口令：合并同类项、一略一详，或拆进动作与半截对白，不要工整并列`,
        blocking,
      })
    }
  }

  // —— ③ 比喻（旁白；片段内 ≤1、全章 ≤2） ——
  const candSimParas = candNarr.map(t => countMatches(t, SIMILE_RE))
  const candSim = candSimParas.reduce((a, b) => a + b, 0)
  const srcSim = source
    ? countMatches(splitParagraphs(source).map(stripDialogue).join('\n'), SIMILE_RE)
    : null
  const simileLimit = scope === 'chapter' ? 2 : 1
  if (candSim > simileLimit) {
    const blocking = srcSim == null || candSim >= srcSim
    for (let i = 0; i < candParas.length; i++) {
      const n = candSimParas[i]!
      if (!n) continue
      const words = [...new Set(candNarr[i]!.match(new RegExp(SIMILE_RE.source, 'g')) || [])]
      issues.push({
        category: 'simile',
        paragraphIndex: i,
        code: 'simile',
        detail: `比喻 ${n} 处（${words.join('、')}；${scope === 'chapter' ? '全章' : '本窗'}上限 ${simileLimit} 处）`,
        feedback: `比喻只留最准的一个（${scope === 'chapter' ? '全章' : '本窗'}≤${simileLimit} 处），其余删掉；一个名词最多一个修饰成分，删抽象堆叠与 2mm 式精确细节，用具体反应代替抽象形容`,
        blocking,
      })
    }
  }

  // —— ④ 破折号 / 装饰符号 / 标点排版 ——
  const candDash = countMatches(candidate, DASH_RE)
  const srcDash = source ? countMatches(source, DASH_RE) : 0
  if (candDash > 1) {
    const dashParas = candParas
      .map((p, i) => (countMatches(p, DASH_RE) ? i + 1 : 0))
      .filter(n => n > 0)
    issues.push({
      category: 'format',
      paragraphIndex: dashParas.length ? dashParas[0]! - 1 : null,
      code: 'dash_limit',
      detail: `破折号共 ${candDash} 处（上限 1 处）${dashParas.length ? `，位于第 ${dashParas.join('、')} 段` : ''}`,
      feedback: '破折号全章最多一处且不接解释：其余改成逗号、句号或「······」停顿，不要用破折号补说明',
      blocking: srcDash <= 1 || candDash >= srcDash,
    })
  }
  const candSymbols = countMatches(candidate, SYMBOL_RE)
  const srcSymbols = source ? countMatches(source, SYMBOL_RE) : 0
  if (candSymbols > 0 && (source == null || candSymbols >= srcSymbols)) {
    issues.push({
      category: 'format',
      paragraphIndex: null,
      code: 'decor_symbol',
      detail: `正文出现装饰符号 ${candSymbols} 处（△★♥等）`,
      feedback: '删掉 △、★、♥、♛、√ 等装饰符号，正文只用常规中文全角标点',
      blocking: true,
    })
  }

  // —— ⑤ 重复表达（同一句/同一对白复述） ——
  const candSentenceDups = collectDuplicateUnits(candidate, 'sentence', 8)
  const srcSentenceDups = source ? collectDuplicateUnits(source, 'sentence', 8) : new Map<string, DuplicateUnit>()
  let sentenceRepeatReported = 0
  for (const [key, dup] of candSentenceDups) {
    const srcCount = srcSentenceDups.get(key)?.count ?? 0
    if (dup.count <= srcCount) continue
    if (sentenceRepeatReported >= 2) break
    sentenceRepeatReported += 1
    issues.push({
      category: 'repeat',
      paragraphIndex: dup.paragraphIndex,
      code: 'repeat_sentence',
      detail: `重复表达：「${dup.sample}」出现 ${dup.count} 次`,
      feedback: '同一句/同一信息只写一遍：删掉重复的那处或合并，不要复述刚说过的内容',
      blocking: true,
    })
  }
  const candDialogueDups = collectDuplicateUnits(candidate, 'dialogue', 4)
  const srcDialogueDups = source ? collectDuplicateUnits(source, 'dialogue', 4) : new Map<string, DuplicateUnit>()
  let dialogueRepeatReported = 0
  for (const [key, dup] of candDialogueDups) {
    const srcCount = srcDialogueDups.get(key)?.count ?? 0
    if (dup.count <= srcCount) continue
    if (dialogueRepeatReported >= 2) break
    dialogueRepeatReported += 1
    issues.push({
      category: 'repeat',
      paragraphIndex: dup.paragraphIndex,
      code: 'repeat_dialogue',
      detail: `对白复述：「${dup.sample}」出现 ${dup.count} 次`,
      feedback: '同一句对白只出现一次：删掉重复的引语，不要让人物把刚说过的话再说一遍',
      blocking: true,
    })
  }

  const blocking = issues.filter(i => i.blocking)
  const summary = blocking.length
    ? blocking
      .slice(0, 4)
      .map(i => `${i.code}${i.paragraphIndex != null ? `@P${i.paragraphIndex + 1}` : ''}`)
      .join(',')
    : 'style_ok'
  return { issues, blockingCount: blocking.length, summary }
}

/**
 * 生成前定位清单：先告诉模型「哪里有问题」，严格按 ①高频词→②句式/排比→③比喻→④破折号/排版→⑤重复 排序。
 * 供手动整章/病窗提示注入；没有命中时输出一行「未扫到明显问题」。
 */
export function formatHumanizeStyleChecklist(text: string, scope: HumanizeStyleScope): string[] {
  const audit = auditHumanizeStyle({ candidate: text, scope })
  const groups: Array<{ categories: HumanizeStyleCategory[]; label: string }> = [
    { categories: ['lexicon'], label: '① AI 高频词/套话' },
    { categories: ['pattern', 'parallel'], label: '② 固定句式/排比/整齐问答' },
    { categories: ['simile'], label: '③ 比喻' },
    { categories: ['format'], label: '④ 破折号/标点排版' },
    { categories: ['repeat'], label: '⑤ 重复表达' },
  ]
  const lines: string[] = [
    `【显著问题定位（按优先级逐项改：①AI高频词→②句式/排比→③比喻→④破折号/标点→⑤重复；${scope === 'chapter' ? '全章' : '本片段'}）】`,
  ]
  let any = false
  for (const g of groups) {
    const hits = audit.issues.filter(i => g.categories.includes(i.category))
    if (!hits.length) continue
    any = true
    const items = hits.slice(0, 5).map((i) => {
      const at = i.paragraphIndex != null ? `第${i.paragraphIndex + 1}段：` : ''
      return `${at}${i.detail}`
    })
    lines.push(`- ${g.label}：${items.join('；')}`)
  }
  if (!any) {
    lines.push('- 未扫到明显高频词/固定句式/比喻/破折号/重复问题：按结构风险与番茄自查清单处理')
  }
  lines.push('（先把这些显眼处改掉，再处理其他；只改问题处，原文自然句不必重写）')
  return lines
}
