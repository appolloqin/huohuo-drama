/**
 * AI 高频词三级表（与 docs/ai-rate-detect/scripts/ai-lexicon.json 同步）。
 *
 * - Tier 1：旁白/叙述出现即处理（微表情套话、心理总结、陈词比喻、量词套式）
 * - Tier 2：同段/同一 ~240 字窗口集群才改（建议单窗 ≥4 个清一轮）
 * - Tier 3：语境实写可留，抽象化才改
 *
 * 这里的扫描只做改稿定位，不是外部平台 conf 预测（conf 是窗口级整体概率）。
 */
import fs from 'fs'
import { fileURLToPath } from 'url'
import { splitPlatformWindows } from './ai-detect-window.js'

export type AiLexiconTier = 1 | 2 | 3

export type AiLexiconEntry = {
  word: string
  tier: AiLexiconTier
  group: string
  note?: string
}

export type AiLexiconHit = {
  word: string
  tier: AiLexiconTier
  group: string
  index: number
}

export type AiLexiconWordSummary = {
  word: string
  tier: AiLexiconTier
  group: string
  note?: string
  count: number
}

export type AiLexiconRisk = 'LOW' | 'MID' | 'HIGH'

export type AiLexiconScanResult = {
  hits: AiLexiconHit[]
  summary: AiLexiconWordSummary[]
  tierTotals: Record<AiLexiconTier, number>
}

export type AiLexiconWindowScan = {
  t1: number
  t2: number
  t3: number
  risk: AiLexiconRisk
  summary: AiLexiconWordSummary[]
}

type LexiconFile = {
  entries?: AiLexiconEntry[]
}

let entriesCache: AiLexiconEntry[] | null = null
let byFirstCache: Map<string, AiLexiconEntry[]> | null = null

function normalizeTier(v: unknown): AiLexiconTier {
  return v === 1 || v === 2 || v === 3 ? v : 2
}

export function getAiLexiconEntries(): AiLexiconEntry[] {
  if (entriesCache) return entriesCache
  try {
    const raw = fs.readFileSync(fileURLToPath(new URL('./ai-lexicon.json', import.meta.url)), 'utf8')
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, '')) as LexiconFile
    entriesCache = (Array.isArray(parsed.entries) ? parsed.entries : [])
      .filter((e): e is AiLexiconEntry => !!e && typeof e.word === 'string' && e.word.length > 0)
      .map((e) => ({
        word: e.word,
        tier: normalizeTier(e.tier),
        group: typeof e.group === 'string' ? e.group : '',
        note: typeof e.note === 'string' ? e.note : undefined,
      }))
  } catch {
    entriesCache = []
  }
  return entriesCache
}

function getByFirstChar(): Map<string, AiLexiconEntry[]> {
  if (byFirstCache) return byFirstCache
  const sorted = getAiLexiconEntries().slice().sort((a, b) => b.word.length - a.word.length)
  const map = new Map<string, AiLexiconEntry[]>()
  for (const e of sorted) {
    const key = e.word[0]!
    const bucket = map.get(key)
    if (bucket) bucket.push(e)
    else map.set(key, [e])
  }
  byFirstCache = map
  return map
}

/** 标记中文双引号/直角引号内的对白位置（用于旁白限定：对白口语可留） */
function buildDialogueMask(text: string): Uint8Array {
  const mask = new Uint8Array(text.length)
  let inQuote = false
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === '“' || ch === '「') {
      if (!inQuote) {
        inQuote = true
        start = i
      }
    } else if ((ch === '”' || ch === '」') && inQuote) {
      const end = Math.min(mask.length - 1, i)
      for (let j = start; j <= end; j++) mask[j] = 1
      inQuote = false
    }
  }
  if (inQuote) {
    for (let j = start; j < mask.length; j++) mask[j] = 1
  }
  return mask
}

/** 左到右最长优先匹配，避免「嘴角」把「嘴角勾起」重复计两次 */
export function scanAiLexicon(
  text: string,
  opts?: { narrationOnly?: boolean },
): AiLexiconScanResult {
  const src = text || ''
  const byFirst = getByFirstChar()
  const mask = opts?.narrationOnly && src.length ? buildDialogueMask(src) : null
  const hits: AiLexiconHit[] = []
  let i = 0
  while (i < src.length) {
    const bucket = byFirst.get(src[i]!)
    let matched: AiLexiconEntry | null = null
    if (bucket) {
      for (const e of bucket) {
        if (src.startsWith(e.word, i)) {
          matched = e
          break
        }
      }
    }
    if (!matched) {
      i += 1
      continue
    }
    if (!(mask && mask[i])) {
      hits.push({ word: matched.word, tier: matched.tier, group: matched.group, index: i })
    }
    i += matched.word.length
  }
  const tierTotals: Record<AiLexiconTier, number> = { 1: 0, 2: 0, 3: 0 }
  for (const h of hits) tierTotals[h.tier] += 1
  return { hits, summary: summarizeLexiconHits(hits), tierTotals }
}

export function summarizeLexiconHits(hits: AiLexiconHit[]): AiLexiconWordSummary[] {
  const entries = getAiLexiconEntries()
  const noteByWord = new Map(entries.map((e) => [e.word, e.note]))
  const map = new Map<string, AiLexiconWordSummary>()
  for (const h of hits) {
    const cur = map.get(h.word)
    if (cur) {
      cur.count += 1
    } else {
      map.set(h.word, {
        word: h.word,
        tier: h.tier,
        group: h.group,
        note: noteByWord.get(h.word),
        count: 1,
      })
    }
  }
  return [...map.values()].sort(
    (a, b) => b.count - a.count || a.tier - b.tier || a.word.localeCompare(b.word),
  )
}

/** 与 docs 扫描脚本一致的启发式风险档（只做改稿定位，不预测 conf） */
export function evaluateAiLexiconRisk(t1: number, t2: number): AiLexiconRisk {
  if (t1 >= 2 || (t1 >= 1 && t1 + t2 >= 5) || t1 + t2 >= 7) return 'HIGH'
  if (t1 >= 1 || t1 + t2 >= 4) return 'MID'
  return 'LOW'
}

export function scanAiLexiconWindow(flatText: string): AiLexiconWindowScan {
  const scan = scanAiLexicon(flatText, { narrationOnly: true })
  return {
    t1: scan.tierTotals[1],
    t2: scan.tierTotals[2],
    t3: scan.tierTotals[3],
    risk: evaluateAiLexiconRisk(scan.tierTotals[1], scan.tierTotals[2]),
    summary: scan.summary,
  }
}

function summarizeWords(words: AiLexiconWordSummary[], max: number, maxChars = 120): string {
  const text = words
    .slice(0, max)
    .map((w) => `${w.word}×${w.count}`)
    .join('、')
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text
}

/**
 * 给去 AI 味提示用的高频词预扫（旁白命中 + 约 240 字窗口风险）。
 * 只返回定位线索，不编造「某词扣多少分」。
 */
export function formatAiLexiconRewriteHints(
  text: string,
  opts?: { windowChars?: number },
): string[] {
  const src = text || ''
  if (!src.trim()) return []
  const full = scanAiLexicon(src, { narrationOnly: true })
  const lines: string[] = []
  const tier1 = full.summary.filter((w) => w.tier === 1)
  const tier2 = full.summary.filter((w) => w.tier === 2)
  if (tier1.length) {
    lines.push(
      `Tier-1 旁白命中 ${full.tierTotals[1]} 处（出现即处理：换当场动作/结果/人话或删，勿只换近义词）：${summarizeWords(tier1, 16)}`,
    )
  } else {
    lines.push('Tier-1 旁白命中 0 处（若仍有病窗，按结构问题处理：口令排比/旁白铺陈/段末总结）')
  }
  if (tier2.length) {
    lines.push(
      `Tier-2 旁白命中 ${full.tierTotals[2]} 处（同一约 240 字窗口 ≥4 个才清一轮，对白口语可留）：${summarizeWords(tier2, 12)}`,
    )
  }
  const windows = splitPlatformWindows(src, opts?.windowChars)
  if (windows.length) {
    const scored = windows.map((w) => ({ w, scan: scanAiLexiconWindow(w.flat_text) }))
    const risky = scored.filter((x) => x.scan.risk !== 'LOW')
    const high = scored.filter((x) => x.scan.risk === 'HIGH').length
    const mid = scored.filter((x) => x.scan.risk === 'MID').length
    lines.push(
      `约 ${opts?.windowChars ?? 240} 字窗口预扫：共 ${windows.length} 窗，HIGH ${high} / MID ${mid} / LOW ${windows.length - high - mid}`,
    )
    for (const { w, scan } of risky.slice(0, 6)) {
      const words = scan.summary.filter((s) => s.tier <= 2)
      lines.push(
        `- 窗#${w.index + 1}（${w.flat_len}字 ${scan.risk}，T1=${scan.t1} T2=${scan.t2}）：${summarizeWords(words, 8, 72) || '—'}`,
      )
    }
  }
  return lines
}
