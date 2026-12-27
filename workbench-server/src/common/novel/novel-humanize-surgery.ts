/**
 * 手动「去AI味」的定点精修（surgery）策略：
 * 实测教训：简单整章换腔曾把 89% 稿洗成 40%/58%，但把原因归结为「字数/窗口切点漂移」
 * 是错的——真人腔的窗怎么挪位都不会翻线；会翻线的窗本来就在 0.40~0.51 贴线。
 * 更根本的判分单位是「相邻两窗拼块」（见 zhuque-block.ts，2026-12-27 校正）：返回的窗 conf
 * 是相邻块分平均，改一窗会同时影响左右两个块。有朱雀逐窗结果时由 runZhuqueGuidedHumanize
 * 走块解码只选覆盖热块的目标窗；没有真分时才用这里的确定性结构风险扫描定位「病窗」
 * （短句口令/排比/总结心理/纯旁白/词表等），整窗换掉 AI 结构；不锁等字数，靠自然表达把每窗
 * 压到阈值以下。没有病窗可靠时才退回尾窗兜底；成片 AI 指纹（blocking 多条 / 覆盖过半）
 * 才整章重写。
 */
import { splitPlatformWindows } from './ai-detect-window.js'
import {
  pickHumanizeRiskWindows,
  scanHumanizeRiskWindows,
  type HumanizeRiskWindow,
} from './novel-humanize-risk.js'

export type HumanizeParagraphSpan = {
  index: number
  rawStart: number
  rawEnd: number
  text: string
  /** 行首空白（段首全角缩进等）：拼回正文时沿用原文排版风格，避免无谓的版式回归 */
  prefix: string
}

export type HumanizeSurgerySpanReason = 'tail' | 'suspected' | 'risk'

export type HumanizeSurgerySpan = {
  paragraphStart: number
  paragraphEnd: number
  rawStart: number
  rawEnd: number
  text: string
  reason: HumanizeSurgerySpanReason
  /** 各段源行首空白（含首段；首段 prefix 留在 span.rawStart 之前，替换时只需补回第 2 段起） */
  paragraphPrefixes?: string[]
  /** 结构风险窗得分与命中信号（reason=risk 时给出，供改写提示定向消除） */
  riskScore?: number
  riskReasons?: string[]
}

export type HumanizeSurgeryRiskWindowSummary = {
  windowIndex: number
  score: number
  reasons: string[]
  picked: boolean
}

export type HumanizeSurgeryPlan =
  | {
      kind: 'spans'
      spans: HumanizeSurgerySpan[]
      coverage: number
      reason: string
      riskWindows?: HumanizeSurgeryRiskWindowSummary[]
    }
  | { kind: 'full'; reason: string }

/** 列出正文段落及其原始字符区间（行首缩进/行尾空白不计入段落区间，段间换行保留） */
export function listHumanizeParagraphs(text: string): HumanizeParagraphSpan[] {
  const src = String(text || '').replace(/\r\n?/g, '\n')
  const out: HumanizeParagraphSpan[] = []
  let lineStart = 0
  for (const line of src.split('\n')) {
    const prefix = line.match(/^[\s\u3000]+/)?.[0] ?? ''
    const trimmed = line.trim()
    if (trimmed) {
      const rawStart = lineStart + prefix.length
      out.push({
        index: out.length,
        rawStart,
        rawEnd: rawStart + trimmed.length,
        text: trimmed,
        prefix,
      })
    }
    lineStart += line.length + 1
  }
  return out
}

/** 方言/土话堆砌计数：用于拒绝「为像人硬塞土话」（实测这类写法只有 15.43% 人工） */
const DIALECT_PATTERN = /瞅|咋|啥|撂|搁|甭|忒|仨|呐|哩|咧|呗|哟|噜|剜|支棱|咱/g

export function countDialectPastiche(text: string): number {
  return (String(text || '').match(DIALECT_PATTERN) || []).length
}

/**
 * 统一改写稿排版：
 * - 相邻双引号 `”“` 必是两个说话人/两轮对白，拆成独立段落，禁止并进同一段；
 * - 行首缩进清掉、空行去掉；
 * - 段内成对 ASCII `'` 转成中文单引号 ‘…’（奇数个/跨段的留给校验拒收）。
 */
export function normalizeHumanizeMarkup(text: string): string {
  let out = String(text || '').replace(/\r\n?/g, '\n')
  // 相邻双引号（含模型加空格的 `” “`）拆成独立段落，不保留粘连空格
  out = out.replace(/”[ \t\u3000]*“/g, '”\n“')
  const lines = out
    .split('\n')
    .map(line => line.replace(/^[\s\u3000]+/, '').trim())
    .filter(Boolean)
  const converted = lines.map((line) => {
    const count = (line.match(/'/g) || []).length
    if (count === 0) return line
    if (count % 2 !== 0) return line
    let open = true
    return line.replace(/'/g, () => {
      const ch = open ? '‘' : '’'
      open = !open
      return ch
    })
  })
  return converted.join('\n')
}

/**
 * 校验单引号心理/对白引号是否像正常中文连载稿：
 * - 不允许英文半角 `'`（模型常把「单引号心理」写成跨段错位的 `'`）；
 * - 每一段内 `‘` `’` 必须成对，且不能一段开头就是收引号/段尾还是开引号；
 * - 双引号已由 normalizeNovelDialogueQuotes 兜底，这里只兜单引号。
 */
export function countInnerMonologueQuoteIssues(text: string): number {
  const src = String(text || '')
  let issues = (src.match(/'/g) || []).length
  for (const raw of src.split(/\n+/)) {
    const line = raw.trim()
    if (!line) continue
    const opens = (line.match(/‘/g) || []).length
    const closes = (line.match(/’/g) || []).length
    if (opens !== closes) {
      issues += 1
      continue
    }
    if (line.startsWith('’') || line.endsWith('‘')) {
      issues += 1
      continue
    }
    // 收引号后紧跟零散内容、却没有新开引号：多半是把心理旁白和下一段旁白粘反了
    const firstClose = line.indexOf('’')
    if (firstClose >= 0 && opens === 1 && firstClose < line.length - 1) {
      const tail = line.slice(firstClose + 1).trim()
      if (tail && !/^[。！？…”」』]/.test(tail)) issues += 1
    }
  }
  return issues
}

export function validateInnerMonologueQuotes(text: string): { ok: true } | { ok: false; reason: string } {
  const src = String(text || '')
  if (src.includes("'")) return { ok: false, reason: 'ascii_single_quote' }
  for (const raw of src.split(/\n+/)) {
    const line = raw.trim()
    if (!line) continue
    const opens = (line.match(/‘/g) || []).length
    const closes = (line.match(/’/g) || []).length
    if (opens !== closes) {
      return { ok: false, reason: `unbalanced_inner_quote:${opens}/${closes}` }
    }
    if (line.startsWith('’') || line.endsWith('‘')) {
      return { ok: false, reason: 'misplaced_inner_quote' }
    }
    // 收引号后紧跟零散内容、却没有新开引号：多半是把心理旁白和下一段旁白粘反了
    const firstClose = line.indexOf('’')
    if (firstClose >= 0 && opens === 1 && firstClose < line.length - 1) {
      const tail = line.slice(firstClose + 1).trim()
      if (tail && !/^[。！？…”」』]/.test(tail)) {
        return { ok: false, reason: 'misplaced_inner_quote_tail' }
      }
    }
  }
  return { ok: true }
}

/**
 * 把模型输出的多段改写稿补回源片段各段的段首缩进/前缀：
 * - 首段前缀位于 span.rawStart 之前，替换时已在目标字符串里，不重复补；
 * - 第 2 段起按源片段逐段原样补回，保证整章缩进风格不漂移；段数变化时沿用源片段首个非空缩进兜底。
 */
export function restoreHumanizeParagraphPrefixes(
  acceptedText: string,
  span: Pick<HumanizeSurgerySpan, 'paragraphPrefixes'>,
): string {
  const lines = acceptedText.split('\n')
  const prefixes = span.paragraphPrefixes ?? []
  if (!prefixes.length) return acceptedText
  const fallback = prefixes.find(p => p.trim().length > 0) ?? prefixes[0] ?? ''
  return lines.map((line, i) => (i === 0 ? line : `${prefixes[i] ?? fallback}${line}`)).join('\n')
}

export function mapRawSpanToParagraphs(
  paragraphs: HumanizeParagraphSpan[],
  rawStart: number,
  rawEnd: number,
): { from: number; to: number } | null {
  let from = -1
  let to = -1
  for (const p of paragraphs) {
    if (p.rawEnd > rawStart && p.rawStart < rawEnd) {
      if (from < 0) from = p.index
      to = p.index
    }
  }
  return from >= 0 && to >= from ? { from, to } : null
}

type SpanRange = {
  from: number
  to: number
  reason: HumanizeSurgerySpanReason
  riskScore?: number
  riskReasons?: string[]
}

const REASON_PRIORITY: Record<HumanizeSurgerySpanReason, number> = {
  suspected: 3,
  risk: 2,
  tail: 1,
}

function mergeSpanRanges(ranges: SpanRange[]): SpanRange[] {
  const sorted = [...ranges].sort((a, b) => a.from - b.from)
  const out: SpanRange[] = []
  for (const r of sorted) {
    const last = out[out.length - 1]
    if (last && r.from <= last.to + 1) {
      last.to = Math.max(last.to, r.to)
      if (REASON_PRIORITY[r.reason] > REASON_PRIORITY[last.reason]) last.reason = r.reason
      if (r.riskScore != null) last.riskScore = Math.max(last.riskScore ?? 0, r.riskScore)
      if (r.riskReasons?.length) {
        last.riskReasons = [...new Set([...(last.riskReasons || []), ...r.riskReasons])]
      }
    } else {
      out.push({ ...r, riskReasons: r.riskReasons ? [...r.riskReasons] : undefined })
    }
  }
  return out
}

function buildSpan(
  text: string,
  paragraphs: HumanizeParagraphSpan[],
  range: SpanRange,
): HumanizeSurgerySpan | null {
  const first = paragraphs[range.from]
  const last = paragraphs[range.to]
  if (!first || !last) return null
  return {
    paragraphStart: range.from,
    paragraphEnd: range.to,
    rawStart: first.rawStart,
    rawEnd: last.rawEnd,
    text: text.slice(first.rawStart, last.rawEnd),
    paragraphPrefixes: paragraphs.slice(range.from, range.to + 1).map(p => p.prefix),
    reason: range.reason,
    ...(range.riskScore != null ? { riskScore: range.riskScore } : {}),
    ...(range.riskReasons?.length ? { riskReasons: range.riskReasons } : {}),
  }
}

export function planHumanizeSurgery(
  text: string,
  opts?: {
    /** 本地检测判疑似的原始字符区间（通常对朱雀盲，仅作参考） */
    suspectedRawSpans?: Array<{ start: number; end: number }>
    /** 结构化 AI 指纹 blocking 条数：成片出现说明整章有问题，才走整章重写 */
    blockingPatterns?: number
    /** 尾窗最少去空白字数（兜底时覆盖约一个朱雀 240 字窗） */
    minTailFlatChars?: number
    /** 疑似/风险区间覆盖占比超过此阈值则整章重写 */
    maxCoverage?: number
    /** 风险窗命中阈值（默认 2：贴近阈值的轻风险窗也一并处理） */
    riskThreshold?: number
    /** 单次最多改几个风险窗（默认 4） */
    maxRiskWindows?: number
    /** 可由调用方传入已扫描的风险窗（便于日志/测试）；不传则内部扫描 */
    riskWindows?: HumanizeRiskWindow[]
  },
): HumanizeSurgeryPlan {
  const src = String(text || '').replace(/\r\n?/g, '\n')
  const paragraphs = listHumanizeParagraphs(src)
  if (paragraphs.length === 0) return { kind: 'full', reason: 'empty' }
  const flatTotal = paragraphs.reduce((a, p) => a + p.text.length, 0)
  const blocking = opts?.blockingPatterns ?? 0
  if (blocking >= 2) return { kind: 'full', reason: `blocking_patterns:${blocking}` }

  const ranges: SpanRange[] = []
  for (const span of opts?.suspectedRawSpans || []) {
    const mapped = mapRawSpanToParagraphs(paragraphs, span.start, span.end)
    if (mapped) ranges.push({ ...mapped, reason: 'suspected' })
  }

  // 通用病窗定位：按结构风险扫描选窗（不绑章节、不只盯篇尾）
  const riskWindows = opts?.riskWindows ?? scanHumanizeRiskWindows(src)
  const picked = pickHumanizeRiskWindows(riskWindows, {
    threshold: opts?.riskThreshold,
    maxWindows: opts?.maxRiskWindows,
  })
  for (const w of picked) {
    const mapped = mapRawSpanToParagraphs(paragraphs, w.rawStart, w.rawEnd)
    if (mapped) {
      ranges.push({
        ...mapped,
        reason: 'risk',
        riskScore: w.score,
        riskReasons: w.reasons,
      })
    }
  }
  // 开头窗是平台高频误伤区（c49 的 W1 conf 0.51、c49 的 0.4076 也贴着线）：
  // 既然已有风险命中，就把开头窗也一起换结构，别让它继续贴着阈值赌切点。
  const firstWindow = riskWindows[0]
  if (
    picked.length > 0
    && firstWindow
    && !picked.some(w => w.windowIndex === firstWindow.windowIndex)
  ) {
    const mapped = mapRawSpanToParagraphs(paragraphs, firstWindow.rawStart, firstWindow.rawEnd)
    if (mapped) {
      ranges.push({
        ...mapped,
        reason: 'risk',
        riskScore: firstWindow.score,
        riskReasons: firstWindow.reasons,
      })
    }
  }

  // 兜底：整章都没扫出任何结构风险信号时，才退回篇尾约一窗（常见章末总结/升华位）
  let usedTailFallback = false
  if (!ranges.length) {
    usedTailFallback = true
    const minTail = Math.max(160, opts?.minTailFlatChars ?? 240)
    let tailFlat = 0
    let tailFrom = paragraphs.length - 1
    for (let i = paragraphs.length - 1; i >= 0; i--) {
      tailFlat += paragraphs[i]!.text.length
      tailFrom = i
      if (tailFlat >= minTail) break
    }
    ranges.push({ from: tailFrom, to: paragraphs.length - 1, reason: 'tail' })
  }

  const merged = mergeSpanRanges(ranges)
  const spans = merged
    .map(r => buildSpan(src, paragraphs, r))
    .filter((s): s is HumanizeSurgerySpan => !!s)
  const coveredFlat = spans.reduce((a, s) => a + s.text.replace(/\s+/g, '').length, 0)
  const coverage = flatTotal > 0 ? coveredFlat / flatTotal : 0
  const maxCoverage = opts?.maxCoverage ?? 0.55
  if (coverage > maxCoverage) {
    return { kind: 'full', reason: `suspected_coverage:${Math.round(coverage * 100)}%` }
  }
  if (!spans.length) return { kind: 'full', reason: 'no_span' }
  // 全文太短（<600 字）时切窗没有意义，直接整章重写
  if (flatTotal < 600) return { kind: 'full', reason: `short_chapter:${flatTotal}` }
  const reasons = [...new Set(spans.map(s => s.reason))]
  return {
    kind: 'spans',
    spans,
    coverage: Math.round(coverage * 10000) / 10000,
    reason: usedTailFallback ? 'tail' : reasons.join('+'),
    riskWindows: riskWindows.map(w => ({
      windowIndex: w.windowIndex,
      score: w.score,
      reasons: w.reasons,
      picked: picked.some(p => p.windowIndex === w.windowIndex),
    })),
  }
}

/** 供测试/诊断：按平台窗口规则列出原始区间（与外部 240 字切窗同口径） */
export function listHumanizePlatformRawWindows(text: string): Array<{ index: number; start: number; end: number }> {
  return splitPlatformWindows(text).map(w => ({ index: w.index, start: w.char_start, end: w.char_end }))
}
