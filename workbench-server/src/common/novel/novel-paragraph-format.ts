/**
 * 网文章节正文排版辅助
 * - mapTextPreservingLineBreaks：一致性修正时原样保留 \n
 * - normalizeNovelParagraphs / toNaturalNovelParagraphs：长墙拆段、碎行合并为自然短段
 * - 目标：叙述 1～3 句一段（硬上限 3），段间空一行；忌诗化一句一段，也忌多句糊墙
 * - 引号内句末标点不拆句；跨段未闭合对白须粘回
 */

import {
  dialogueQuoteOpenDepth,
  normalizeNovelDialogueQuotes,
  repairUnbalancedDialogueQuotes,
} from './novel-dialogue-quotes.js'

// 单引号心理 ‘…’ 与双引号对白同样是「引号区间」：拆句/重切/合并都必须当一个整体，
// 否则会把一段心理拆成多段、把 ‘/’ 留在段尾/段首（排版错误且引号不闭合）。
const QUOTE_OPEN = new Set(['“', '「', '『', '‘'])
const QUOTE_CLOSE = new Set(['”', '」', '』', '’'])

/**
 * 章节阅读排版归一：顶格段落 + 段间空一行（与平台章节存储/展示格式一致）。
 * 只清段首缩进（全角/半角）、行尾空白与多余空行，不改成句用字与标点。
 * 注意：缩进/空格不是朱雀检测得分手段，这里只解决阅读格式，不用于「锁窗口」。
 */
export function normalizeChapterReadableLayout(text: string): string {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => line.replace(/^[\s\u3000]+/, '').replace(/[ \t\u3000]+$/g, ''))
    .filter(line => line.length > 0)
    .join('\n\n')
}

/**
 * 只去掉章节首尾的空行/末尾行尾空白（不改动正文行内容与段落排版）。
 */
export function trimOuterChapterBlankLines(text: string): string {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n')
  let start = 0
  let end = lines.length
  while (start < end && !lines[start]!.trim()) start += 1
  while (end > start && !lines[end - 1]!.trim()) end -= 1
  if (start >= end) return ''
  const out = lines.slice(start, end)
  out[out.length - 1] = out[out.length - 1]!.replace(/[ \t\u3000]+$/g, '')
  return out.join('\n')
}

/** @deprecated 使用 normalizeNovelDialogueQuotes（含 ASCII/"/「」） */
export function normalizeAsciiDialogueQuotes(text: string): string {
  return normalizeNovelDialogueQuotes(text)
}

/** 仅在非换行片段上变换，原样保留每一段换行序列 */
export function mapTextPreservingLineBreaks(text: string, mapBlock: (block: string) => string): string {
  if (!text) return text
  return text.split(/(\n+)/).map(part => (/^\n+$/.test(part) ? part : mapBlock(part))).join('')
}

/** 段内引号净开合（>0 表示未闭合对白） */
function quoteOpenDepth(text: string): number {
  let depth = 0
  for (const ch of text) {
    if (QUOTE_OPEN.has(ch)) depth += 1
    else if (QUOTE_CLOSE.has(ch) && depth > 0) depth -= 1
  }
  return depth
}

/**
 * 按句末标点拆句：
 * - 勿在「句末+收引号」处断开
 * - **勿在未闭合引号内的 。！？ 处断开**（否则 “……？……” 会被拆成半截对白）
 */
function splitSentences(text: string): string[] {
  if (!text) return []
  const out: string[] = []
  let buf = ''
  let depth = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    buf += ch
    if (QUOTE_OPEN.has(ch)) depth += 1
    else if (QUOTE_CLOSE.has(ch) && depth > 0) depth -= 1

    if (!/[。！？!?]/.test(ch)) continue
    const next = text[i + 1]
    // “西口。” / “人呢？”——句末标点+收引号：纳入同句并断句
    // （旧逻辑 continue 不拆，会把整章对白糊成一段墙）
    if (next && QUOTE_CLOSE.has(next)) {
      buf += next
      i += 1
      if (depth > 0) depth -= 1
      const trimmedClose = buf.trim()
      if (trimmedClose) out.push(trimmedClose)
      buf = ''
      continue
    }
    // 引号内多句对白：保持同一句单元；但丢收引号时不得锁死整章
    if (depth > 0 && buf.length < MAX_OPEN_QUOTE_PROTECT_CHARS) continue
    const trimmed = buf.trim()
    if (trimmed) out.push(trimmed)
    buf = ''
  }
  const tail = buf.trim()
  if (tail) out.push(tail)
  return out
}

function paragraphBlocks(text: string): string[] {
  return text.replace(/\r\n/g, '\n').split(/\n+/).map(s => s.trim()).filter(Boolean)
}

function nonEmptyLines(text: string): string[] {
  return text.replace(/\r\n/g, '\n').split('\n').map(s => s.trim()).filter(Boolean)
}

/** 原稿是否为短行网文（近一句一行）：行多、行均长短 */
export function isShortLineNovelLayout(text: string): boolean {
  const lines = nonEmptyLines(text)
  if (lines.length < 8) return false
  const avg = lines.reduce((sum, line) => sum + line.length, 0) / lines.length
  const shortRatio = lines.filter(line => line.length <= 80).length / lines.length
  const multiSentenceLines = lines.filter(line => (line.match(/[。！？!?]/g) || []).length >= 2).length
  return avg <= 58 && shortRatio >= 0.72 && multiSentenceLines / lines.length <= 0.25
}

/** 过碎：大量极短行 / 一句一段诗化（需合并成自然短段） */
export function isOverFragmentedLayout(text: string): boolean {
  const lines = nonEmptyLines(text)
  if (lines.length < 5) return false
  const avg = lines.reduce((sum, line) => sum + line.length, 0) / lines.length
  const veryShortRatio = lines.filter(line => line.length <= 28).length / lines.length
  const oneSentenceRatio = lines.filter(line => (line.match(/[。！？!?]/g) || []).length === 1).length / lines.length
  if (oneSentenceRatio >= 0.75 && avg <= 58) return true
  if (avg <= 42) return true
  if (veryShortRatio >= 0.22 && oneSentenceRatio >= 0.7) return true
  return false
}

/** @deprecated 易导致过碎；请用 toNaturalNovelParagraphs */
export function toSentencePerLineLayout(text: string): string {
  const trimmed = text.replace(/\r\n/g, '\n').trim()
  if (!trimmed) return trimmed
  const sentences = splitSentences(trimmed.replace(/\n+/g, ''))
  if (sentences.length <= 1) return trimmed
  return sentences.join('\n')
}

export function hasMultiSentenceLines(text: string): boolean {
  return nonEmptyLines(text).some((line) => (line.match(/[。！？!?]/g) || []).length >= 2)
}

function isDialogueHeavy(sentence: string): boolean {
  return /[「」『』“”]/.test(sentence) || /^["“「『]/.test(sentence.trim())
}

function isShortOnomatopoeia(sentence: string): boolean {
  const t = sentence.trim()
  return t.length <= 24 && /——/.test(t)
}

function isUltraShortFragment(sentence: string): boolean {
  const t = sentence.trim()
  return t.length > 0 && t.length <= 12 && !isDialogueHeavy(t)
}

const MAX_SENTENCES_PER_PARAGRAPH = 3
/** 引号内对白保护上限：丢收引号时禁止锁死整章拆句 */
const MAX_OPEN_QUOTE_PROTECT_CHARS = 160
/** 桶内强制换段字数（含未闭合引号） */
const HARD_FLUSH_CHARS = 280

/** 用引号感知拆句计数，避免引号内多句被当成超限而硬拆 */
function sentenceCountInBlock(block: string): number {
  return splitSentences(block).length
}

/** 句数/字数换段目标轮转：避免规范化后段落字数过匀（检测 paragraph_uniformity） */
const FLUSH_SENTENCE_TARGETS = [1, 3, 1, 2, 3, 1] as const
const FLUSH_CHAR_TARGETS = [52, 200, 60, 120, 220, 48] as const

function splitWallIntoParagraphs(text: string): string[] {
  const sentences = splitSentences(text)
  if (sentences.length <= 1) return [text.trim()]

  const out: string[] = []
  let bucket: string[] = []
  let bucketChars = 0
  let patternIdx = 0

  const flush = () => {
    if (!bucket.length) return
    out.push(bucket.join(''))
    bucket = []
    bucketChars = 0
    patternIdx += 1
  }

  for (const sent of sentences) {
    if (isShortOnomatopoeia(sent)) {
      flush()
      out.push(sent)
      continue
    }

    if (isUltraShortFragment(sent) && !bucket.length) {
      bucket.push(sent)
      bucketChars += sent.length
      continue
    }

    if (isDialogueHeavy(sent) && bucket.length && bucketChars > 40) {
      flush()
    }

    bucket.push(sent)
    bucketChars += sent.length

    const sentTarget = FLUSH_SENTENCE_TARGETS[patternIdx % FLUSH_SENTENCE_TARGETS.length]!
    const charTarget = FLUSH_CHAR_TARGETS[patternIdx % FLUSH_CHAR_TARGETS.length]!
    const preferFlush = bucket.length >= sentTarget
      || bucket.length >= MAX_SENTENCES_PER_PARAGRAPH
      || bucketChars >= charTarget
    const openDepth = quoteOpenDepth(bucket.join(''))
    // 正常：引号未闭合不换段；硬上限：丢收引号也必须换段，避免文字墙
    const canFlush = openDepth === 0 || bucketChars >= HARD_FLUSH_CHARS
    // 极短句可暂缓换段并入下一长句；句数硬顶由 enforceMaxSentencesPerParagraph 兜底
    if (preferFlush && !isUltraShortFragment(sent) && canFlush) {
      flush()
    }
  }
  flush()
  return out.filter(Boolean)
}

function paragraphLengthCv(blocks: string[]): number {
  if (blocks.length < 2) return 1
  const lens = blocks.map(b => [...b.replace(/\s/g, '')].length)
  const mean = lens.reduce((a, b) => a + b, 0) / lens.length
  if (mean <= 0) return 1
  const variance = lens.reduce((s, l) => s + (l - mean) ** 2, 0) / lens.length
  return Math.sqrt(variance) / mean
}

/** 短拍(1句)/稍长(3句)交替——专治「连续等长段」 */
function splitWallAlternatingShortLong(text: string): string[] {
  const sentences = splitSentences(text)
  if (sentences.length <= 1) return [text.trim()]
  const out: string[] = []
  let i = 0
  let wantShort = true
  while (i < sentences.length) {
    if (wantShort || i === sentences.length - 1) {
      out.push(sentences[i]!)
      i += 1
    } else {
      const n = Math.min(3, sentences.length - i)
      const take = n >= 3 ? 3 : n
      out.push(sentences.slice(i, i + take).join(''))
      i += take
    }
    wantShort = !wantShort
  }
  return out.filter(Boolean)
}

/**
 * 已分段正文的段落节奏打散：在 ≤3 句/段前提下重切，短拍/中段/稍长交错。
 */
export function varyNovelParagraphRhythm(text: string): string {
  const trimmed = text.replace(/\r\n/g, '\n').trim()
  if (!trimmed) return trimmed
  const blocks = paragraphBlocks(trimmed)
  if (blocks.length < 3) {
    return enforceMaxSentencesPerParagraph(trimmed)
  }
  const flat = blocks.join('')
  let varied = splitWallIntoParagraphs(flat)
  if (paragraphLengthCv(varied) < 0.5 && splitSentences(flat).length >= 4) {
    varied = splitWallAlternatingShortLong(flat)
  }
  return repairNovelQuoteParagraphs(
    enforceMaxSentencesPerParagraph(varied.length ? varied.join('\n\n') : trimmed),
  )
}

/**
 * 超 max 句的段：按句切开，每段最多 max 句（4 句 → 前 3 + 最后 1）。
 * 不走节奏/极短暂缓逻辑——那是拆墙用的；交付合同只需句数硬顶。
 */
function chunkBlockByMaxSentences(block: string, maxSentences: number): string[] {
  const sentences = splitSentences(block)
  if (sentences.length <= maxSentences) return [block.trim()].filter(Boolean)
  const out: string[] = []
  for (let i = 0; i < sentences.length; i += maxSentences) {
    const chunk = sentences.slice(i, i + maxSentences).join('').trim()
    if (chunk) out.push(chunk)
  }
  return out
}

/**
 * 任一叙述段超过 max 句则按句硬切（对话/拟声可 1 句成段，仍受 max 约束）。
 */
export function enforceMaxSentencesPerParagraph(
  text: string,
  maxSentences = MAX_SENTENCES_PER_PARAGRAPH,
): string {
  const trimmed = text.replace(/\r\n/g, '\n').trim()
  if (!trimmed) return trimmed
  const blocks = paragraphBlocks(trimmed)
  const out: string[] = []
  for (const block of blocks) {
    if (sentenceCountInBlock(block) <= maxSentences) {
      out.push(block)
      continue
    }
    out.push(...chunkBlockByMaxSentences(block, maxSentences))
  }
  return repairNovelQuoteParagraphs(mergeOrphanShortParagraphs(out.join('\n\n')))
}

/**
 * 与交付闸门 DELIVERY_MAX_PARAGRAPH_CHARS 对齐：句数合规但字数超限时按句/硬切。
 * 写侧已要求 ≤420 字/段；此处保证程序可修，避免「模型按 3 句写却因长句被闸门打回」。
 */
export function enforceMaxCharsPerParagraph(
  text: string,
  maxChars = 420,
): string {
  const trimmed = text.replace(/\r\n/g, '\n').trim()
  if (!trimmed) return trimmed
  const blocks = paragraphBlocks(trimmed)
  const out: string[] = []
  for (const block of blocks) {
    if (block.length <= maxChars) {
      out.push(block)
      continue
    }
    const bySent = splitWallIntoParagraphs(block)
    if (bySent.length > 1 && bySent.every(p => p.length <= maxChars)) {
      out.push(...bySent)
      continue
    }
    // 仍超长：按句累加；单句超长则硬切
    const sents = splitSentences(block)
    let bucket = ''
    const flush = () => {
      const t = bucket.trim()
      if (t) out.push(t)
      bucket = ''
    }
    for (const sent of sents) {
      if (!sent) continue
      if (sent.length > maxChars) {
        flush()
        const step = Math.max(120, Math.floor(maxChars * 0.7))
        for (let i = 0; i < sent.length; i += step) {
          const chunk = sent.slice(i, i + step).trim()
          if (chunk) out.push(chunk)
        }
        continue
      }
      if (bucket && bucket.length + sent.length > maxChars) flush()
      bucket += sent
    }
    flush()
  }
  return repairNovelQuoteParagraphs(mergeOrphanShortParagraphs(out.join('\n\n')))
}

function isOrphanShortBeat(block: string): boolean {
  const t = block.trim()
  if (!t || t.length > 12) return false
  if (isDialogueHeavy(t)) return false
  if (isShortOnomatopoeia(t)) return false
  return (t.match(/[。！？!?]/g) || []).length <= 1
}

/**
 * 段首收引号粘回上一段（拆句/模型偶发把 ” 独自成段）。
 */
export function mergeLeadingCloseQuoteParagraphs(text: string): string {
  const blocks = paragraphBlocks(text)
  if (blocks.length < 2) return text.trim()
  const merged: string[] = []
  for (const raw of blocks) {
    const b = raw.trim()
    if (!b) continue
    if (merged.length && /^[」』”’]/.test(b)) {
      merged[merged.length - 1] = `${merged[merged.length - 1]}${b}`
      continue
    }
    merged.push(b)
  }
  return merged.join('\n\n')
}

/**
 * 下一段是否像「未闭合对白的续句」（含收引号或短碎片）。
 * 禁止：仅因上段丢收引号就把整章后文全部粘回。
 */
function looksLikeUnclosedDialogueContinuation(next: string): boolean {
  const t = next.trim()
  if (!t) return false
  if (/^[」』”’]/.test(t)) return true
  // 续句里很快出现收引号（模型把右引号拆到下一段）
  const early = t.slice(0, 96)
  if (/[」』”’]/.test(early)) return true
  // 极短碎片（非新叙述墙）
  if ([...t].length <= 36 && sentenceCountInBlock(t) <= 1) return true
  return false
}

/**
 * 上一段对白未闭合（开引号多于收引号）时，与「像续句」的下一段粘回。
 * 若下一段已是新叙述墙，不粘——否则丢一个收引号会把整章糊成一段。
 */
export function mergeUnclosedDialogueParagraphs(text: string): string {
  const blocks = paragraphBlocks(text)
  if (blocks.length < 2) return text.trim()
  const merged: string[] = []
  for (const raw of blocks) {
    const b = raw.trim()
    if (!b) continue
    if (
      merged.length
      && quoteOpenDepth(merged[merged.length - 1]!) > 0
      && looksLikeUnclosedDialogueContinuation(b)
    ) {
      merged[merged.length - 1] = `${merged[merged.length - 1]}${b}`
      continue
    }
    merged.push(b)
  }
  return merged.join('\n\n')
}

/**
 * 仅处理「两句对白粘连」：。” “ / ！” “ → 中间加一个空格。
 * 不换段（避免诗化碎行）；收引号后接叙述保持原样。
 */
export function spaceBetweenAdjacentDialogueQuotes(text: string): string {
  const src = text.replace(/\r\n/g, '\n')
  if (!src) return src
  let depth = 0
  let out = ''
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!
    out += ch
    if (QUOTE_OPEN.has(ch)) {
      depth += 1
      continue
    }
    if (!QUOTE_CLOSE.has(ch) || depth <= 0) continue
    depth -= 1
    if (depth !== 0) continue

    const rest = src.slice(i + 1)
    if (!rest || /^\s/.test(rest)) continue
    if (!QUOTE_OPEN.has(rest[0]!)) continue

    out += ' '
  }
  return out
}

/** @deprecated 使用 spaceBetweenAdjacentDialogueQuotes */
export function breakNarrationAfterClosingQuote(text: string): string {
  return spaceBetweenAdjacentDialogueQuotes(text)
}

/** 引号相关段落修复：中文引号归一 + 段首收引号 + 跨段未闭合对白 + 粘连对白加空格 */
export function repairNovelQuoteParagraphs(text: string): string {
  const normalized = normalizeNovelDialogueQuotes(text)
  return spaceBetweenAdjacentDialogueQuotes(
    mergeUnclosedDialogueParagraphs(mergeLeadingCloseQuoteParagraphs(normalized)),
  )
}

/**
 * 极短独占段并入下一段（按长度/结构，不按具体词）。
 * 合并后不得破坏交付合同（≤3 句/段、≤420 字），否则宁可不并——
 * 否则会出现「刚按句数拆完，又被并回 4 句墙，合同永远不过」的死循环（第22章）。
 */
export function mergeOrphanShortParagraphs(text: string): string {
  const blocks = paragraphBlocks(repairNovelQuoteParagraphs(text))
  if (blocks.length < 2) {
    return blocks.length === 1 ? punchStandaloneBeat(blocks[0]!) : text.trim()
  }

  const merged: string[] = []
  for (let i = 0; i < blocks.length; i++) {
    const cur = blocks[i]!
    const next = blocks[i + 1]
    if (next && isOrphanShortBeat(cur)) {
      const combined = cur + next
      const okSentences = sentenceCountInBlock(combined) <= MAX_SENTENCES_PER_PARAGRAPH
      const okChars = combined.length <= DELIVERY_MAX_PARAGRAPH_CHARS
      if (okSentences && okChars) {
        merged.push(combined)
        i += 1
        continue
      }
    }
    merged.push(cur)
  }

  if (merged.length < blocks.length && merged.some(isOrphanShortBeat)) {
    return mergeOrphanShortParagraphs(merged.join('\n\n'))
  }
  return repairNovelQuoteParagraphs(merged.map(punchStandaloneBeat).join('\n\n'))
}

/** 仍独占一行的极短拍：凡以句号收束的，统一改为感叹号（不维护词表） */
function punchStandaloneBeat(block: string): string {
  const t = block.trim()
  if (!isOrphanShortBeat(t)) return t
  if (/[！!?]$/.test(t)) return t
  if (/。$/.test(t)) return `${t.slice(0, -1)}！`
  return t
}

/** 合并碎行 / 拆长墙 → 自然短段，段间空一行 */
export function toNaturalNovelParagraphs(text: string): string {
  const trimmed = mergeOrphanShortParagraphs(text.replace(/\r\n/g, '\n').trim())
  if (!trimmed) return trimmed
  const flat = paragraphBlocks(trimmed).join('')
  const paragraphs = splitWallIntoParagraphs(flat)
  return repairNovelQuoteParagraphs(
    enforceMaxSentencesPerParagraph(
      mergeOrphanShortParagraphs(paragraphs.length ? paragraphs.join('\n\n') : flat),
    ),
  )
}

/**
 * 排版收口：先并极短独占段；过碎再合成自然短段；过长墙则拆段；最后强制 ≤3 句/段。
 */
export function preserveNovelLineLayout(_reference: string, output: string, _force = false): string {
  let out = mergeOrphanShortParagraphs(output.trim())
  if (!out) return output
  if (isOverFragmentedLayout(out) || isShortLineNovelLayout(out)) {
    out = toNaturalNovelParagraphs(out)
  } else if (needsParagraphSplit(out)) {
    out = normalizeNovelParagraphs(out)
  } else if (!/\n\n/.test(out) && nonEmptyLines(out).length >= 8) {
    const avg = nonEmptyLines(out).reduce((s, l) => s + l.length, 0) / nonEmptyLines(out).length
    if (avg <= 55) out = toNaturalNovelParagraphs(out)
  }
  return repairNovelQuoteParagraphs(
    enforceMaxSentencesPerParagraph(mergeOrphanShortParagraphs(out)),
  )
}

export function needsParagraphSplit(text: string): boolean {
  const blocks = paragraphBlocks(text)
  if (!blocks.length) return false
  if (isOverFragmentedLayout(text)) return true
  if (blocks.some(b => sentenceCountInBlock(b) > MAX_SENTENCES_PER_PARAGRAPH)) return true
  if (blocks.length === 1) return blocks[0]!.length > 120
  return Math.max(...blocks.map(b => b.length)) > 320
}

/** 规范化段间空行；无分段或段落过长时按句拆段 */
export function normalizeNovelParagraphs(text: string): string {
  const trimmed = text.replace(/\r\n/g, '\n').trim()
  if (!trimmed) return trimmed
  return toNaturalNovelParagraphs(trimmed)
}

const DELIVERY_MAX_PARAGRAPH_CHARS = 420

export type NovelProseLayoutContract = {
  ok: boolean
  reasons: string[]
}

/** 交付合同：引号成对 + 不得文字墙（程序可验，不靠题材词表） */
export function assertNovelProseLayoutContract(text: string): NovelProseLayoutContract {
  const trimmed = (text || '').replace(/\r\n/g, '\n').trim()
  const reasons: string[] = []
  if (!trimmed) return { ok: true, reasons }
  if (dialogueQuoteOpenDepth(trimmed) > 0) {
    reasons.push('对白引号未闭合')
  }
  const opens = (trimmed.match(/“/g) || []).length
  const closes = (trimmed.match(/”/g) || []).length
  if (opens !== closes) {
    reasons.push(`对白引号不成对（开${opens}/收${closes}）`)
  }
  const blocks = paragraphBlocks(trimmed)
  const maxLen = blocks.length ? Math.max(...blocks.map(b => b.length)) : 0
  const overSent = blocks.filter(b => sentenceCountInBlock(b) > MAX_SENTENCES_PER_PARAGRAPH)
  // 句数墙与字数墙分开报，避免「其实是 4 句并段」被误诊成超长段
  if (overSent.length) {
    reasons.push(`存在超句数段（>${MAX_SENTENCES_PER_PARAGRAPH}句，共${overSent.length}段）`)
  }
  if (maxLen > DELIVERY_MAX_PARAGRAPH_CHARS) {
    reasons.push(`单段过长（${maxLen}>${DELIVERY_MAX_PARAGRAPH_CHARS}）`)
  }
  // 正文够长却几乎无段间空行 → 墙
  const chars = [...trimmed.replace(/\s+/g, '')].length
  if (chars >= 400 && blocks.length <= 1) {
    reasons.push('整章无分段')
  }
  return { ok: reasons.length === 0, reasons }
}

export class NovelProseLayoutError extends Error {
  readonly reasons: string[]
  constructor(reasons: string[]) {
    super(`正文排版交付合同未通过：${reasons.join('；')}`)
    this.name = 'NovelProseLayoutError'
    this.reasons = reasons
  }
}

/**
 * 交付口强制排版（方案 B）：
 * 1) 修未闭合引号 2) 强制自然短段 3) 再验合同。
 *
 * 默认软修复、不抛错。硬抛会被流式 `post-degraded` 吞掉，反而落未修的拼稿并跳过
 * 去AI味/审稿（见第22章密匣夜盗）；润色路径本就 throwOnFail:false。
 * 仅测试或显式闸门可传 `{ throwOnFail: true }`。
 */
export function enforceNovelProseDeliveryLayout(text: string, opts?: { throwOnFail?: boolean }): string {
  const throwOnFail = opts?.throwOnFail === true
  let out = (text || '').replace(/\r\n/g, '\n').trim()
  if (!out) return out

  out = repairUnbalancedDialogueQuotes(out)
  out = toNaturalNovelParagraphs(out)
  out = enforceMaxSentencesPerParagraph(mergeOrphanShortParagraphs(out))
  out = enforceMaxCharsPerParagraph(out, DELIVERY_MAX_PARAGRAPH_CHARS)

  let gate = assertNovelProseLayoutContract(out)
  if (!gate.ok) {
    // 第二轮：再修引号 + 全量重切 + 字数硬切（与写侧 420 字合同对齐）
    out = toNaturalNovelParagraphs(repairUnbalancedDialogueQuotes(out))
    out = enforceMaxSentencesPerParagraph(mergeOrphanShortParagraphs(out))
    out = enforceMaxCharsPerParagraph(out, DELIVERY_MAX_PARAGRAPH_CHARS)
    gate = assertNovelProseLayoutContract(out)
  }
  if (!gate.ok && throwOnFail) {
    throw new NovelProseLayoutError(gate.reasons)
  }
  return out
}
