/**
 * 手动「去AI味」风险窗扫描（通用于任意章节，不针对具体篇目）。
 *
 * 背景（docs/ai-rate-detect 实测反推）：
 * - 外部平台（腾讯朱雀）按约 260 原始字符的句末窗口独立判 conf>0.50 为疑似；窗口按原始字符累计
 *   （段首全角缩进、段间换行都计入），ai_score 只按疑似窗原始字符计权。
 * - 站内统计分对朱雀几乎不敏感（同一批稿都报 15~16），不能拿它定位病窗。
 * - 真正过得去的稿子不靠对齐窗口切点：真人腔的窗无论怎么挪都稳在阈值以下；会因切点
 *   翻转的稿子本来就贴着 0.50 线。所以等字数/锁版式不是解法，内容结构才是。
 * - 实测 c49（89.10%）只改一窗、锁等长、去缩进后掉到 58.12%，暴露的是多个窗本来就在
 *   0.40~0.51 贴线，只改最差一窗不够，靠近阈值的窗也要一起换结构。
 *
 * 因此这里用确定性的结构信号（不依赖具体人名/词表）给每个约 260 原始字符窗口打风险分：
 * 短句口令密度、工整并列/同词头排比、总结式心理、纯旁白墙、比喻链、AI 高频词等。
 * 命中风险的窗进入定点重写；不再锁等字数，也不把「未命中」等同于绝对安全。
 */
import { splitPlatformWindows, type PlatformWindow } from './ai-detect-window.js'
import { scanAiLexiconWindow } from './ai-lexicon.js'

export const HUMANIZE_RISK_THRESHOLD = 2
export const HUMANIZE_RISK_MAX_WINDOWS = 4
/** 风险窗覆盖占比上限：超过则说明整章结构都像 AI，交给整章重写 */
export const HUMANIZE_RISK_MAX_COVERAGE = 0.55

const SHORT_CLAUSE_MAX = 8
/** 总结/议论式心理的常见判断词（非专名，仅结构提示） */
const JUDGEMENT_WORDS =
  /省了?事|得让人|发毛|省心|无非|说白了|说到底|本来|不过|才算|就是|才是|压根|命门|随时|自然|活该|该当|哪能|哪敢|哪有|哪还|也就|只知道|认的只有|眼里只有/
const SIMILE_RE = /仿佛|犹如|宛若|好像|像是|如同|就像/g

export type HumanizeRiskMetrics = {
  flatLen: number
  shortClauseRatio: number
  equalClauseRun: number
  sameHeadRun: number
  maxInnerMonologue: number
  dialogueRatio: number
  innerMonologueRatio: number
  simileCount: number
  lexiconT1: number
  lexiconT2: number
}

export type HumanizeRiskAssessment = {
  score: number
  reasons: string[]
  metrics: HumanizeRiskMetrics
}

export type HumanizeRiskWindow = {
  /** 平台窗口序号（0 起） */
  windowIndex: number
  /** 原文（含缩进/换行）起止偏移 */
  rawStart: number
  rawEnd: number
  flatLen: number
  score: number
  reasons: string[]
  metrics: HumanizeRiskMetrics
}

/** 平台窗口的原始区间（跳过窗口开头的换行/段首缩进，落在首字到末字） */
function toRawRange(src: string, window: PlatformWindow): { rawStart: number; rawEnd: number } {
  const slice = src.slice(window.char_start, window.char_end)
  const lead = slice.match(/^[\s\u3000]*/)?.[0].length ?? 0
  return {
    rawStart: window.char_start + lead,
    rawEnd: Math.max(window.char_start + lead, window.char_end),
  }
}

export function splitClauses(flatText: string): string[] {
  return flatText
    .split(/[，。！？；：、\n]/)
    .map(s => s.replace(/[“”‘’「」『』\s]/g, ''))
    .filter(Boolean)
}

function extractInnerMonologues(flatText: string): string[] {
  const out: string[] = []
  const re = /[‘']([^’']*)[’']/g
  let m: RegExpExecArray | null
  while ((m = re.exec(flatText)) !== null) out.push(m[1] ?? '')
  return out
}

export function longestEqualLenRun(clauses: string[]): number {
  let max = 0
  let run = 1
  let prev = -1
  for (const c of clauses) {
    const l = c.length
    if (l >= 2 && l <= 9) {
      if (l === prev) run += 1
      else {
        run = 1
        prev = l
      }
      if (run > max) max = run
    } else {
      run = 1
      prev = -1
    }
  }
  return max
}

export function longestSameHeadRun(clauses: string[]): number {
  let max = 0
  let run = 1
  let prev = ''
  for (const c of clauses) {
    if (c.length >= 2 && c.length <= 9) {
      if (c[0] === prev) run += 1
      else {
        run = 1
        prev = c[0]!
      }
      if (run > max) max = run
    } else {
      run = 1
      prev = ''
    }
  }
  return max
}

function assessRiskCore(text: string, opts?: { paragraphMode?: boolean }): HumanizeRiskAssessment {
  const paragraphMode = opts?.paragraphMode === true
  const reasons: string[] = []
  let score = 0
  const clauses = splitClauses(text)
  const shortRatio = clauses.length
    ? clauses.filter(c => c.length <= SHORT_CLAUSE_MAX).length / clauses.length
    : 0
  // 段落级不判「短句过密」：正常中文对白/动作本来就多短分句，逐段强改会把自然对白改坏。
  // 该信号只在约 240 字整窗级参与计分与全局提示。
  if (!paragraphMode) {
    if (shortRatio >= 0.85) {
      score += 3
      reasons.push(`short_clause:${shortRatio.toFixed(2)}`)
    } else if (shortRatio >= 0.75) {
      score += 1
      reasons.push(`short_clause:${shortRatio.toFixed(2)}`)
    }
  }

  const equalRun = longestEqualLenRun(clauses)
  if (equalRun >= 3) {
    score += 2
    reasons.push(`equal_clause:${equalRun}`)
  }

  const sameHead = longestSameHeadRun(clauses)
  if (sameHead >= 3) {
    score += 2
    reasons.push(`same_head:${sameHead}`)
  }

  const monologues = extractInnerMonologues(text)
  const maxMono = monologues.reduce((a, m) => Math.max(a, m.length), 0)
  if (maxMono >= 40 && monologues.some(m => m.length >= 40 && JUDGEMENT_WORDS.test(m))) {
    score += 2
    reasons.push(`summary_monologue:${maxMono}`)
  } else if (maxMono >= 60) {
    score += 1
    reasons.push(`long_monologue:${maxMono}`)
  }

  let dialogueLen = 0
  for (const m of text.matchAll(/“[^”]*”/g)) dialogueLen += m[0].length
  const monoLen = monologues.reduce((a, m) => a + m.length, 0)
  const dialogueRatio = text.length ? dialogueLen / text.length : 0
  const innerMonologueRatio = text.length ? monoLen / text.length : 0
  // 段落级纯旁白墙：必须整段既无对白也无心理，且有足够长度（混合「动作+短对白」的段不算）。
  // 段落模式下门槛提高到 90 字：50 字左右的正常动作/环境旁白不是「纯旁白铺陈」，
  // 否则会被误判成病段、被逼着「把旁白改成对白」，反而逼出原文没有的假台词。
  const narrationWallOk = !paragraphMode || (text.length >= 90 && dialogueLen === 0 && monoLen === 0)
  if (narrationWallOk && dialogueRatio < 0.15 && innerMonologueRatio < 0.15) {
    score += 2
    reasons.push(`narration_wall:${dialogueRatio.toFixed(2)}`)
  }

  const simileCount = (text.match(SIMILE_RE) || []).length
  if (simileCount >= 2) {
    score += 2
    reasons.push(`simile_chain:${simileCount}`)
  }

  const lex = scanAiLexiconWindow(text)
  if (lex.t1 >= 2) {
    score += 3
    reasons.push(`t1:${lex.t1}`)
  } else if (lex.t1 >= 1) {
    score += 1
    reasons.push(`t1:${lex.t1}`)
  }
  if (lex.t2 >= 4) {
    score += 2
    reasons.push(`t2:${lex.t2}`)
  }

  return {
    score,
    reasons,
    metrics: {
      flatLen: text.length,
      shortClauseRatio: Math.round(shortRatio * 100) / 100,
      equalClauseRun: equalRun,
      sameHeadRun: sameHead,
      maxInnerMonologue: maxMono,
      dialogueRatio: Math.round(dialogueRatio * 100) / 100,
      innerMonologueRatio: Math.round(innerMonologueRatio * 100) / 100,
      simileCount,
      lexiconT1: lex.t1,
      lexiconT2: lex.t2,
    },
  }
}

/** 对单个约 240 字窗口（去空白正文）做结构风险评估 */
export function assessHumanizeWindowRisk(flatText: string): HumanizeRiskAssessment {
  return assessRiskCore(String(flatText || ''))
}

/** 对单个自然段（去空白正文）做结构风险评估（供逐段生成预算/定向指令使用） */
export function assessHumanizeParagraphRisk(flatText: string): HumanizeRiskAssessment {
  return assessRiskCore(String(flatText || ''), { paragraphMode: true })
}

/** 按平台约 240 字窗口扫描全章风险窗（保留全部窗口评分，便于日志/测试） */
export function scanHumanizeRiskWindows(text: string): HumanizeRiskWindow[] {
  const src = String(text || '').replace(/\r\n?/g, '\n')
  const windows = splitPlatformWindows(src)
  return windows.map((w) => {
    const assessment = assessHumanizeWindowRisk(w.flat_text)
    const range = toRawRange(src, w)
    return {
      windowIndex: w.index,
      rawStart: range.rawStart,
      rawEnd: range.rawEnd,
      flatLen: w.flat_len,
      score: assessment.score,
      reasons: assessment.reasons,
      metrics: assessment.metrics,
    }
  })
}

/**
 * 选出生病窗（按分数从高到低，最多 maxWindows 个）：
 * - 优先取 score >= threshold 的窗；
 * - 一个都没有但存在 score >= 1 的窗时，只取分数最高的那个（宁可少改，绝不整章乱改）；
 * - 全部 0 分返回空数组，由调用方决定是否退回尾窗。
 */
export function pickHumanizeRiskWindows(
  windows: HumanizeRiskWindow[],
  opts?: { threshold?: number; maxWindows?: number },
): HumanizeRiskWindow[] {
  const threshold = opts?.threshold ?? HUMANIZE_RISK_THRESHOLD
  const maxWindows = Math.max(1, opts?.maxWindows ?? HUMANIZE_RISK_MAX_WINDOWS)
  const sorted = [...windows].sort((a, b) => b.score - a.score || a.windowIndex - b.windowIndex)
  const flagged = sorted.filter(w => w.score >= threshold).slice(0, maxWindows)
  if (flagged.length) return flagged.sort((a, b) => a.windowIndex - b.windowIndex)
  const best = sorted[0]
  if (best && best.score >= 1) return [best]
  return []
}

export type HumanizeParagraphRole = 'dialogue' | 'monologue' | 'mixed' | 'narration'

export type HumanizeSegmentParagraphPlan = {
  /** 0 起段号 */
  index: number
  /** 原文去空白字数 */
  sourceChars: number
  /** 逐段篇幅参考区间（去空白计）：给模型大致范围，不要求凑字，也不为对齐字数硬写 */
  minChars: number
  maxChars: number
  role: HumanizeParagraphRole
  reasons: string[]
  hints: string[]
}

export type HumanizeSegmentPlan = {
  paragraphCount: number
  sourceChars: number
  minChars: number
  maxChars: number
  paragraphs: HumanizeSegmentParagraphPlan[]
}

export function flatHumanizeLen(text: string): number {
  return String(text || '').replace(/[\s\u3000]+/g, '').length
}

/** 把待改写小段拆成自然段（一行一段，去行首尾空白） */
export function splitHumanizeSegmentParagraphs(text: string): string[] {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
}

function detectParagraphRole(text: string): HumanizeParagraphRole {
  const hasDialogue = /“[^”]+”/.test(text)
  const hasMono = /[‘'][^’']+[’']/.test(text)
  if (hasDialogue && hasMono) return 'mixed'
  if (hasDialogue) return 'dialogue'
  if (hasMono) return 'monologue'
  return 'narration'
}

/**
 * 生成期逐段计划（通用于任意章节）：
 * - 给每段一个自然篇幅参考区间（约 85%~115%），不锁等字数：
 *   锁等字会逼模型硬塞/硬删，反而写出别扭句子；检测看的是语言结构，不是字数或窗口切点；
 * - 同时把段内结构风险指令挂到对应的段上，让模型生成时整块换掉口令排比、对仗解释、
 *   总结式心理与整齐问答。
 */
export function buildHumanizeSegmentPlan(segment: string): HumanizeSegmentPlan {
  const paras = splitHumanizeSegmentParagraphs(segment)
  const total = paras.reduce((a, p) => a + flatHumanizeLen(p), 0)
  const paragraphs: HumanizeSegmentParagraphPlan[] = paras.map((para, index) => {
    const flat = para.replace(/[\s\u3000]+/g, '')
    const s = flat.length
    const assessment = assessHumanizeParagraphRisk(flat)
    const minChars = Math.max(4, Math.floor(s * 0.85))
    const maxChars = Math.max(minChars + 4, Math.ceil(s * 1.15))
    return {
      index,
      sourceChars: s,
      minChars,
      maxChars,
      role: detectParagraphRole(para),
      reasons: assessment.reasons,
      hints: describeHumanizeRiskReasons(assessment.reasons),
    }
  })
  const minChars = Math.max(20, Math.floor(total * 0.85))
  const maxChars = Math.max(minChars + 8, Math.ceil(total * 1.15))
  return {
    paragraphCount: paras.length,
    sourceChars: total,
    minChars: Math.max(minChars, paragraphs.reduce((a, p) => a + p.minChars, 0) - 20),
    maxChars: Math.min(maxChars, paragraphs.reduce((a, p) => a + p.maxChars, 0) + 20),
    paragraphs,
  }
}

/** 把风险信号翻译成给改写模型的定向要求（通用于任意章节） */
export function describeHumanizeRiskReasons(reasons: string[]): string[] {
  const out: string[] = []
  for (const r of reasons) {
    if (r.startsWith('short_clause')) {
      out.push('短句/口令过密：禁止三连以上等长口令或短句，把口令拆进动作、反应和半截话里，句长参差不齐')
    } else if (r.startsWith('equal_clause')) {
      out.push('有工整并列/四字排比：拆开并列项，改成长短不齐的口语与动作，不要对仗')
    } else if (r.startsWith('same_head')) {
      out.push('有同词头排比：去掉重复的开头字，换成不同人说、不同句式的说法')
    } else if (r.startsWith('summary_monologue')) {
      out.push('有总结式/下结论的心理：删掉结论和格言腔（不要出现「省事/省得…/发毛/无非/说白了/说到底/本来/不过/才算/就是/才是/压根/命门/随时/自然/活该/该当/哪能/哪敢/哪有/哪还/也就/只知道/只有」这类下结论词），改成当场算计、半句吐槽或直接落到动作')
    } else if (r.startsWith('long_monologue')) {
      out.push('心理段落过长：拆成短念头和可见动作，别整段独白')
    } else if (r.startsWith('narration_wall')) {
      out.push('纯旁白铺陈过多：旁白只留动作、方位、物件、结果，删掉解释与铺陈；可用原文已有的对白或心理穿插推进，但不得把旁白改写成原文没有的新台词/新说话内容（原文没有对白就改成动作、环境或结果）')
    } else if (r.startsWith('simile_chain')) {
      out.push('连续比喻：删掉比喻链，改写成具体可见的动作/物件')
    } else if (r.startsWith('t1:') || r.startsWith('t2:')) {
      out.push('有 AI 高频词/陈词：换当场动作、结果或人话，禁止只换近义词')
    }
  }
  return out
}
