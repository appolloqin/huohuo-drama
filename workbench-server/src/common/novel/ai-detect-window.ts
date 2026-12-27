/**
 * 平台窗口切分（约 260 原始字符的句末窗口，**近似定位**）与字符权重 AI 率核算。
 *
 * 实测反推（docs/ai-rate-detect/references/zhuque-detection-evidence.md §3.10）：
 * - 外部平台（腾讯朱雀）底层按句末标点切出约 240 字的窗口 W1..WN，**权威边界是接口逐窗结果的 position**；
 *   本模块的本地 260 原始字符切窗只是近似（c59 实测 W4 起会偏 1 字），不要用它反推块分；
 * - 真正打分的是相邻两窗拼块 B_k = W_k + W_{k+1}，返回的每窗 conf 是相邻块分平均
 *   （p1=b1、p_i=(b_{i-1}+b_i)/2、p_N=b_{N-1}）；块解码/探针见 `zhuque-block.ts`；
 * - 单窗 conf > 0.50 判可疑，整窗原始字符计入 ai_score，
 *   ai_score = 疑似窗原始字符数 ÷ 全文原始字符数 × 100%；
 * - 同一份文字改排版/增删字数，后续窗口切点会按新文本重切（切窗机制，不是分数规则）。
 *
 * 本模块只提供纯文本近似切分与核算；窗口 conf 由站内检测引擎逐窗打分（启发式，非官方分）。
 */

export const PLATFORM_WINDOW_CHARS = 260
export const PLATFORM_WINDOW_SUSPECTED_THRESHOLD = 0.5

const SENTENCE_RE = /^[\s\S]*?(?:[。！？](?:[”’])?|……)/

export type PlatformWindow = {
  index: number
  /** 原文（含段首缩进/段间换行）起止偏移 */
  char_start: number
  char_end: number
  /** 原始字符数（含段首全角缩进与换行，与平台计分口径一致） */
  raw_chars: number
  /** 去空白正文字数 */
  flat_len: number
  /** 原文切片（含缩进与换行） */
  text: string
  /** 去空白正文 */
  flat_text: string
  tail: boolean
}

export type PlatformWindowLabel = 'human' | 'suspected_ai'

export type PlatformWindowRecord = {
  index: number
  char_start: number
  char_end: number
  raw_chars: number
  flat_len: number
  tail: boolean
  conf: number
  label: PlatformWindowLabel
}

export type PlatformWindowReport = {
  window_chars: number
  threshold: number
  /** 疑似窗原始字符占比（0~100，保留两位小数） */
  ai_score: number
  human_score: number
  suspected_raw_chars: number
  total_raw_chars: number
  windows_total: number
  suspected_windows: number
  windows: PlatformWindowRecord[]
}

type SentencePiece = {
  text: string
  rawEnd: number
}

/** 按外部平台实测规则切窗：逐句累计到 >= windowChars 就闭窗，余量作尾窗 */
export function splitPlatformWindows(
  text: string,
  windowChars: number = PLATFORM_WINDOW_CHARS,
): PlatformWindow[] {
  const src = text || ''
  const size = Number.isFinite(windowChars) && windowChars > 0 ? Math.floor(windowChars) : PLATFORM_WINDOW_CHARS
  if (!src.trim()) return []

  const sentences: SentencePiece[] = []
  let rawLineStart = 0
  for (const line of src.split('\n')) {
    const lead = line.match(/^[\s\u3000]+/)?.[0].length ?? 0
    const flat = line.replace(/^[\s\u3000]+/, '').trim()
    if (flat.length) {
      const rawFlatStart = rawLineStart + lead
      let rest = flat
      let consumed = 0
      while (rest.length) {
        const m = rest.match(SENTENCE_RE)
        const piece = m && m[0].length ? m[0] : rest
        sentences.push({
          text: piece,
          rawEnd: rawFlatStart + consumed + piece.length,
        })
        consumed += piece.length
        rest = rest.slice(piece.length)
      }
    }
    rawLineStart += line.length + 1
  }

  const out: PlatformWindow[] = []
  let curFlat = 0
  let curFlatText = ''
  let hasCur = false
  let curEndRaw = 0
  // 窗口首尾按原始文本连续分块：段首缩进、段间换行都按外部平台「原始字符」口径计入
  let lastBoundary = 0

  const close = (tail: boolean) => {
    if (!hasCur || curFlat <= 0) return
    const charStart = lastBoundary
    const charEnd = curEndRaw
    out.push({
      index: out.length,
      char_start: charStart,
      char_end: charEnd,
      raw_chars: Math.max(0, charEnd - charStart),
      flat_len: curFlat,
      text: src.slice(charStart, charEnd),
      flat_text: curFlatText,
      tail,
    })
    lastBoundary = charEnd
    curFlat = 0
    curFlatText = ''
    hasCur = false
    curEndRaw = 0
  }

  for (const s of sentences) {
    hasCur = true
    curFlat += s.text.length
    curFlatText += s.text
    curEndRaw = s.rawEnd
    // 按原始字符累计闭窗（含段首缩进与段间换行），与平台实测切点一致；
    // 若按去空白字数切窗，去掉全角缩进或改几个字后切点会整体漂移。
    if (s.rawEnd - lastBoundary >= size) close(false)
  }
  if (curFlat > 0) close(true)
  return out
}

/**
 * 逐窗打分并核算 ai_score：
 * 单窗 conf > threshold（严格大于 0.50）判 suspected_ai，只按原始字符权重算占比。
 */
export function buildPlatformWindowReport(
  windows: PlatformWindow[],
  confOf: (w: PlatformWindow) => number,
  opts?: { windowChars?: number; threshold?: number },
): PlatformWindowReport {
  const threshold = opts?.threshold ?? PLATFORM_WINDOW_SUSPECTED_THRESHOLD
  const records: PlatformWindowRecord[] = windows.map((w) => {
    const raw = Number(confOf(w))
    const conf = Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 0
    const label: PlatformWindowLabel = conf > threshold ? 'suspected_ai' : 'human'
    return {
      index: w.index,
      char_start: w.char_start,
      char_end: w.char_end,
      raw_chars: w.raw_chars,
      flat_len: w.flat_len,
      tail: w.tail,
      conf: Math.round(conf * 10000) / 10000,
      label,
    }
  })
  const totalRaw = records.reduce((a, r) => a + r.raw_chars, 0)
  const suspectedRaw = records
    .filter((r) => r.label === 'suspected_ai')
    .reduce((a, r) => a + r.raw_chars, 0)
  const aiScore = totalRaw > 0 ? Math.round((suspectedRaw / totalRaw) * 10000) / 100 : 0
  const humanScore = totalRaw > 0 ? Math.round((100 - aiScore) * 100) / 100 : 100
  return {
    window_chars: opts?.windowChars ?? PLATFORM_WINDOW_CHARS,
    threshold,
    ai_score: aiScore,
    human_score: humanScore,
    suspected_raw_chars: suspectedRaw,
    total_raw_chars: totalRaw,
    windows_total: records.length,
    suspected_windows: records.filter((r) => r.label === 'suspected_ai').length,
    windows: records,
  }
}
