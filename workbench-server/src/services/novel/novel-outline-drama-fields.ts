/**
 * 小说大纲戏剧要素：总纲 + 分章标签解析与校验（题材无关）
 */
import { SHUANG_TYPE_SET } from './novel-commercial-appeal-isomorph.js'
import { detectStakesMismatchText } from './novel-commercial-appeal-audit.js'
import { OUTLINE_DRAMA_PRIORITY_LINE_SSOT } from './novel-emotion-core-contract.js'

export type ConflictLayer = '外部' | '人际' | '自我'

/** 第1～8章【爽型】闭集（与正文同构簇一致） */
export const OUTLINE_SHUANG_TYPE_SET = SHUANG_TYPE_SET

export type OutlineBookFields = {
  theme: string
  worldRules: string[]
  desireExternal: string
  desireInternal: string
  protagonistFlaw: string
  castCores: string
  arcEnd: string
  emotionPalette: string
}

export type OutlineChapterDramaFields = {
  chapterNumber: number
  time: string
  place: string
  cast: string
  catalyst: string
  desire: string
  obstacle: string
  stakesShift: string
  choice: string
  conflictLayers: ConflictLayer[]
  emotionCraft: string
  endingQuestion: string
  infoDelta: string
  themeEcho: string
  /** 第1～8章显式情绪四拍（章9+可空） */
  hate?: string
  shuang?: string
  ji?: string
  pan?: string
}

export const OUTLINE_CHAPTER_FIELD_LABELS = [
  '本章时间',
  '本章地点',
  '本章人物',
  '本章起因',
  '欲望',
  '阻碍',
  '局面变化',
  '人物选择',
  '冲突层',
  '情绪手法',
  '章末问题',
  '信息增量',
  '主题回响',
] as const

/** 第1～8章须显式写出的情绪四拍标签（与正文分拍节点同名） */
export const OUTLINE_EMOTION_BEAT_LABELS = ['恨', '爽', '急', '盼'] as const

export type OutlineEmotionBeatTexts = {
  hate: string
  shuang: string
  ji: string
  pan: string
}

/** 从大纲抽取显式【恨】【爽】【急】【盼】正文（可为空串） */
export function extractOutlineEmotionBeatTexts(outline: string): OutlineEmotionBeatTexts {
  const o = outline || ''
  const one = (label: string) => (extractTagBlock(o, label) || '').trim().replace(/\s+/g, ' ')
  return {
    hate: one('恨'),
    shuang: one('爽'),
    ji: one('急'),
    pan: one('盼'),
  }
}

/** 是否具备可对齐的情绪四拍（至少恨+爽+急+盼各有实质句） */
export function outlineHasExplicitEmotionBeats(outline: string): boolean {
  const e = extractOutlineEmotionBeatTexts(outline)
  return [e.hate, e.shuang, e.ji, e.pan].every(s => [...s].length >= 4)
}

/**
 * 情绪章硬止点：以【盼】为准（无盼则【急】）。
 * 禁止再用【局面变化】当章终点，否则会把合法急/盼后文当毒尾砍掉。
 */
export function extractEmotionBoundaryActionBeat(outline: string): string {
  const e = extractOutlineEmotionBeatTexts(outline)
  if ([...e.pan].length >= 4) return e.pan
  if ([...e.ji].length >= 4) return e.ji
  return ''
}

const CONFLICT_SET = new Set<string>(['外部', '人际', '自我'])

/** 仅匹配行首章标题；避免「第12章后第三日」等正文被当成下一章边界 */
const CHAPTER_HEADER_RE = /^\s*第\s*(\d+)\s*章/

/** 取【标签】后内容（重复则取最后一次），直到下一【或下一行首「第N章」或文末 */
export function extractTagBlock(text: string, label: string): string | null {
  const src = text || ''
  const startRe = new RegExp(`【${label}】`, 'g')
  let m: RegExpExecArray | null
  let lastIndex = -1
  let lastLen = 0
  while ((m = startRe.exec(src)) !== null) {
    lastIndex = m.index
    lastLen = m[0].length
  }
  if (lastIndex < 0) return null
  const from = lastIndex + lastLen
  const rest = src.slice(from)
  const nextTag = rest.search(/【/)
  // 必须换行后才算章头，否则「【本章时间】第12章后…」会被截成空
  const nextCh = rest.search(/\n\s*第\s*\d+\s*章/)
  let end = rest.length
  if (nextTag >= 0) end = Math.min(end, nextTag)
  if (nextCh >= 0) end = Math.min(end, nextCh)
  const value = rest.slice(0, end).replace(/^\s+/, '').replace(/\s+$/, '')
  return value || null
}

function nonEmpty(s: string | null | undefined, min = 2): boolean {
  return !!s && [...s.trim()].length >= min
}

function parseWorldRules(block: string | null): string[] {
  if (!block?.trim()) return []
  return block
    .split(/\n+/)
    .map(l => l.replace(/^\s*[-•*、．.]\s*/, '').trim())
    .filter(l => [...l].length >= 2)
}

export function parseConflictLayers(raw: string | null): { layers: ConflictLayer[]; invalid: string[] } {
  if (!raw?.trim()) return { layers: [], invalid: [] }
  const parts = raw.split(/[、，,/|｜\s]+/).map(s => s.trim()).filter(Boolean)
  const layers: ConflictLayer[] = []
  const invalid: string[] = []
  for (const p of parts) {
    if (CONFLICT_SET.has(p)) layers.push(p as ConflictLayer)
    else invalid.push(p)
  }
  return { layers: [...new Set(layers)], invalid }
}

export function parseOutlineBookFields(outline: string): Partial<OutlineBookFields> {
  const t = outline || ''
  return {
    theme: extractTagBlock(t, '主题') || undefined,
    worldRules: parseWorldRules(extractTagBlock(t, '世界规则')),
    desireExternal: extractTagBlock(t, '主角欲望·外') || extractTagBlock(t, '主角欲望外') || undefined,
    desireInternal: extractTagBlock(t, '主角欲望·内') || extractTagBlock(t, '主角欲望内') || undefined,
    protagonistFlaw: extractTagBlock(t, '主角弱点') || undefined,
    castCores: extractTagBlock(t, '人物核心') || undefined,
    arcEnd: extractTagBlock(t, '结局方向') || undefined,
    emotionPalette: extractTagBlock(t, '情绪调性') || undefined,
  }
}

/**
 * 局部重生成用：第 1～(beforeChapter-1) 章压缩索引（每章一行，非全文）。
 * 格式：第k章｜短标题｜本章时间｜局面变化｜信息增量摘要
 * （时间防另起日历；信息增量摘要防已兑现进度被当成新揭晓，不另开专用摘录块）
 */
export function extractOutlinePriorChapterIndex(
  outline: string,
  beforeChapter: number,
  maxChars = 4500,
): string {
  const before = Math.floor(Number(beforeChapter))
  if (!(before >= 2) || !(outline || '').trim()) return ''
  const lines: string[] = []
  for (let n = 1; n < before; n++) {
    const section = sliceOutlineChapterSection(outline, n)
    if (!section.trim()) continue
    const titleM = section.match(/^第\s*\d+\s*章\s*[：:]\s*([^\n]+)/m)
    const title = (titleM?.[1] || '').trim() || '无题'
    const time = (extractTagBlock(section, '本章时间') || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 40)
    const stakes = (extractTagBlock(section, '局面变化') || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80)
    const infoDelta = (extractTagBlock(section, '信息增量') || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80)
    lines.push(
      `第${n}章｜${title}｜${time || '（无时间）'}｜${stakes || '（无局面变化）'}｜${infoDelta || '（无信息增量）'}`,
    )
  }
  if (!lines.length) return ''
  const body = lines.join('\n')
  return body.length <= maxChars ? body : `${body.slice(0, maxChars)}…`
}

/** 接缝用：beforeChapter 之前最后一章有值的【本章时间】 */
export function extractOutlineSeamTimeAnchor(
  outline: string,
  beforeChapter: number,
): string {
  const before = Math.floor(Number(beforeChapter))
  if (!(before >= 2) || !(outline || '').trim()) return ''
  for (let n = before - 1; n >= 1; n--) {
    const section = sliceOutlineChapterSection(outline, n)
    if (!section.trim()) continue
    const time = (extractTagBlock(section, '本章时间') || '').replace(/\s+/g, ' ').trim()
    if (time) return time
  }
  return ''
}

/** 截取第 chapterNumber 章段落（含标题行至下一章前） */
export function sliceOutlineChapterSection(outline: string, chapterNumber: number): string {
  const lines = (outline || '').split(/\n/)
  let start = -1
  let end = lines.length
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i]!.match(CHAPTER_HEADER_RE)
    if (!m) continue
    const n = Number(m[1])
    if (n === chapterNumber && start < 0) start = i
    else if (start >= 0 && n > chapterNumber) {
      end = i
      break
    }
  }
  if (start < 0) return ''
  return lines.slice(start, end).join('\n')
}

/**
 * 把本章大纲正文规范成总大纲分章块（含「第N章：标题」行）。
 * 集 description 常以短标题起行、无「第N章」头，此处补齐以便写回总纲。
 */
export function normalizeChapterSectionForBook(args: {
  chapterNumber: number
  chapterOutline: string
  fallbackTitle?: string
}): string {
  const n = args.chapterNumber
  const t = (args.chapterOutline || '').trim()
  if (!t || !(n >= 1)) return ''
  const lines = t.split(/\n/)
  const first = (lines[0] || '').trim()
  const headerRe = new RegExp(`^第\\s*${n}\\s*章\\s*[：:]`)
  if (headerRe.test(first) || /^第\s*\d+\s*章\s*[：:]/.test(first)) {
    // 统一章号为当前章
    const rest = t.replace(/^[^\n]+/, '').replace(/^\n/, '')
    const titleMatch = first.match(/^第\s*\d+\s*章\s*[：:]\s*(.*)$/)
    const title = (titleMatch?.[1] || '').trim() || args.fallbackTitle || `第${n}章`
    return rest.trim() ? `第${n}章：${title}\n${rest.trim()}` : `第${n}章：${title}`
  }
  const looksLikeTitle = !!first && !first.startsWith('【') && [...first].length <= 24
  const title = looksLikeTitle
    ? first
    : ((args.fallbackTitle || '').trim() || `第${n}章`)
  const body = looksLikeTitle ? lines.slice(1).join('\n').trim() : t
  return body ? `第${n}章：${title}\n${body}` : `第${n}章：${title}`
}

/**
 * 用新分章块替换总大纲中第 N 章（含标题行至下一章前）；无则按章号插入。
 */
export function replaceOutlineChapterSection(
  outline: string,
  chapterNumber: number,
  newSection: string,
): string {
  const section = (newSection || '').trim()
  if (!section || !(chapterNumber >= 1)) return outline || ''
  const lines = (outline || '').split(/\n/)
  let start = -1
  let end = lines.length
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i]!.match(CHAPTER_HEADER_RE)
    if (!m) continue
    const n = Number(m[1])
    if (n === chapterNumber && start < 0) start = i
    else if (start >= 0 && n > chapterNumber) {
      end = i
      break
    }
  }
  const mid = section.split(/\n/)
  if (start >= 0) {
    // 保留替换块后多余空行收敛为至多一个空行
    const after = lines.slice(end)
    while (after.length && !after[0]!.trim()) after.shift()
    const before = lines.slice(0, start)
    const joined = [...before, ...mid]
    if (after.length) joined.push('', ...after)
    return joined.join('\n').replace(/\n{3,}/g, '\n\n')
  }
  let insertAt = lines.length
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i]!.match(CHAPTER_HEADER_RE)
    if (m && Number(m[1]) > chapterNumber) {
      insertAt = i
      break
    }
  }
  const before = lines.slice(0, insertAt)
  const after = lines.slice(insertAt)
  while (before.length && !before[before.length - 1]!.trim()) before.pop()
  while (after.length && !after[0]!.trim()) after.shift()
  const joined = [...before]
  if (joined.length) joined.push('')
  joined.push(...mid)
  if (after.length) joined.push('', ...after)
  return joined.join('\n').replace(/\n{3,}/g, '\n\n')
}

export function parseOutlineChapterFields(
  outline: string,
  chapterNumber: number,
): Partial<OutlineChapterDramaFields> & { conflictInvalid?: string[] } {
  const section = sliceOutlineChapterSection(outline, chapterNumber)
  if (!section.trim()) return { chapterNumber }
  const conflictRaw = extractTagBlock(section, '冲突层')
  const { layers, invalid } = parseConflictLayers(conflictRaw)
  return {
    chapterNumber,
    time: extractTagBlock(section, '本章时间') || undefined,
    place: extractTagBlock(section, '本章地点') || undefined,
    cast: extractTagBlock(section, '本章人物') || undefined,
    catalyst: extractTagBlock(section, '本章起因') || undefined,
    desire: extractTagBlock(section, '欲望') || undefined,
    obstacle: extractTagBlock(section, '阻碍') || undefined,
    stakesShift: extractTagBlock(section, '局面变化') || undefined,
    choice: extractTagBlock(section, '人物选择') || undefined,
    conflictLayers: layers,
    conflictInvalid: invalid,
    emotionCraft: extractTagBlock(section, '情绪手法') || undefined,
    endingQuestion: extractTagBlock(section, '章末问题') || undefined,
    infoDelta: extractTagBlock(section, '信息增量') || undefined,
    themeEcho: extractTagBlock(section, '主题回响') || undefined,
    hate: extractTagBlock(section, '恨') || undefined,
    shuang: extractTagBlock(section, '爽') || undefined,
    ji: extractTagBlock(section, '急') || undefined,
    pan: extractTagBlock(section, '盼') || undefined,
  }
}

export function assertOutlineBookFields(outline: string): {
  ok: boolean
  missing: string[]
  fields: OutlineBookFields | null
} {
  const p = parseOutlineBookFields(outline)
  const missing: string[] = []
  if (!nonEmpty(p.theme)) missing.push('主题')
  if (!p.worldRules || p.worldRules.length < 3 || p.worldRules.length > 8) missing.push('世界规则')
  if (!nonEmpty(p.desireExternal)) missing.push('主角欲望·外')
  if (!nonEmpty(p.desireInternal)) missing.push('主角欲望·内')
  if (!nonEmpty(p.protagonistFlaw)) missing.push('主角弱点')
  if (!nonEmpty(p.castCores, 4)) missing.push('人物核心')
  if (!nonEmpty(p.arcEnd)) missing.push('结局方向')
  if (!nonEmpty(p.emotionPalette)) missing.push('情绪调性')
  if (missing.length) return { ok: false, missing, fields: null }
  return {
    ok: true,
    missing: [],
    fields: {
      theme: p.theme!.trim(),
      worldRules: p.worldRules!,
      desireExternal: p.desireExternal!.trim(),
      desireInternal: p.desireInternal!.trim(),
      protagonistFlaw: p.protagonistFlaw!.trim(),
      castCores: p.castCores!.trim(),
      arcEnd: p.arcEnd!.trim(),
      emotionPalette: p.emotionPalette!.trim(),
    },
  }
}

export function assertOutlineChapterFields(outline: string, chapterNumber: number): {
  ok: boolean
  missing: string[]
  invalid: string[]
  fields: OutlineChapterDramaFields | null
} {
  const p = parseOutlineChapterFields(outline, chapterNumber)
  const missing: string[] = []
  const invalid: string[] = [...(p.conflictInvalid || [])]
  if (!sliceOutlineChapterSection(outline, chapterNumber).trim()) {
    return { ok: false, missing: [`第${chapterNumber}章`], invalid, fields: null }
  }
  const req: Array<[keyof OutlineChapterDramaFields, string]> = [
    ['time', '本章时间'],
    ['place', '本章地点'],
    ['cast', '本章人物'],
    ['catalyst', '本章起因'],
    ['desire', '欲望'],
    ['obstacle', '阻碍'],
    ['stakesShift', '局面变化'],
    ['choice', '人物选择'],
    ['emotionCraft', '情绪手法'],
    ['endingQuestion', '章末问题'],
    ['infoDelta', '信息增量'],
    ['themeEcho', '主题回响'],
  ]
  for (const [key, label] of req) {
    const v = p[key]
    if (typeof v !== 'string' || !nonEmpty(v)) missing.push(label)
  }
  if (!p.conflictLayers?.length) missing.push('冲突层')
  // 第1～8章须【恨】【爽】【急】【盼】+【爽型】；不并入 OUTLINE_CHAPTER_FIELD_LABELS，避免 ch9+ 契约膨胀
  if (chapterNumber >= 1 && chapterNumber <= 8) {
    const section = sliceOutlineChapterSection(outline, chapterNumber)
    for (const label of OUTLINE_EMOTION_BEAT_LABELS) {
      const raw = (extractTagBlock(section, label) || '').trim()
      if (!nonEmpty(raw, 4)) missing.push(label)
    }
    const shuangRaw = (extractTagBlock(section, '爽型') || '').trim()
    if (!nonEmpty(shuangRaw, 1)) {
      missing.push('爽型')
    } else {
      const head = shuangRaw.split(/[|｜、，,\s]/)[0]?.trim() || ''
      if (!OUTLINE_SHUANG_TYPE_SET.has(head)) {
        invalid.push(`爽型:${shuangRaw}`)
      }
    }
    const stakeBlob = [
      extractTagBlock(outline, '常识锚'),
      extractTagBlock(section, '常识锚'),
      extractTagBlock(section, '本章起因'),
      extractTagBlock(section, '恨'),
      extractTagBlock(section, '急'),
      extractTagBlock(section, '局面变化'),
      extractTagBlock(section, '阻碍'),
    ].filter(Boolean).join('\n')
    const stakeBad = detectStakesMismatchText(stakeBlob)
    if (stakeBad) invalid.push(`赌注错位:${stakeBad}`)
  }
  if (missing.length || invalid.length) {
    return { ok: false, missing, invalid, fields: null }
  }
  const emotion =
    chapterNumber >= 1 && chapterNumber <= 8
      ? {
        hate: p.hate!.trim(),
        shuang: p.shuang!.trim(),
        ji: p.ji!.trim(),
        pan: p.pan!.trim(),
      }
      : {}
  return {
    ok: true,
    missing: [],
    invalid: [],
    fields: {
      chapterNumber,
      time: p.time!.trim(),
      place: p.place!.trim(),
      cast: p.cast!.trim(),
      catalyst: p.catalyst!.trim(),
      desire: p.desire!.trim(),
      obstacle: p.obstacle!.trim(),
      stakesShift: p.stakesShift!.trim(),
      choice: p.choice!.trim(),
      conflictLayers: p.conflictLayers!,
      emotionCraft: p.emotionCraft!.trim(),
      endingQuestion: p.endingQuestion!.trim(),
      infoDelta: p.infoDelta!.trim(),
      themeEcho: p.themeEcho!.trim(),
      ...emotion,
    },
  }
}

export function buildChapterOutlineDramaPromptBlock(fields: OutlineChapterDramaFields): string {
  const emotionLines =
    fields.hate || fields.shuang || fields.ji || fields.pan
      ? [
        fields.hate ? `恨：${fields.hate}` : '',
        fields.shuang ? `爽：${fields.shuang}` : '',
        fields.ji ? `急：${fields.ji}` : '',
        fields.pan ? `盼：${fields.pan}` : '',
      ].filter(Boolean)
      : []
  return [
    '【本章大纲·戏剧要素 — 须在正文落地】',
    '硬性：下列结构化标签事实优先于恨/爽/急/盼长对白；禁止只演情绪场而跳过信息增量等标签。',
    `信息增量：${fields.infoDelta}`,
    `起因：${fields.catalyst}`,
    `欲望：${fields.desire}`,
    `阻碍：${fields.obstacle}`,
    `局面变化：${fields.stakesShift}`,
    `人物选择：${fields.choice}`,
    `章末问题：${fields.endingQuestion}`,
    `主题回响：${fields.themeEcho}`,
    `时间：${fields.time}`,
    `地点：${fields.place}`,
    `人物：${fields.cast}`,
    `冲突层：${fields.conflictLayers.join('、')}`,
    `情绪手法：${fields.emotionCraft}`,
    ...emotionLines,
    emotionLines.length
      ? '落地顺序：结构化标签事实 → 恨→爽→急→盼演法（正文分拍硬绑定；同源 EmotionCoreContract SSOT）。禁止开篇纯盘点、章尾纯感慨。'
      : '落地顺序：承接上章末 → 结构化标签（含信息增量）场面化 → 欲望/阻碍/局面/选择 → 章末问题未决。禁止跳过标签事实只写情绪词。',
  ].join('\n')
}

export function buildOutlineBookPromptBlock(fields: OutlineBookFields): string {
  return [
    '【全书大纲·总纲要素】',
    `主题：${fields.theme}`,
    `世界规则：\n${fields.worldRules.map(r => `- ${r}`).join('\n')}`,
    `主角欲望·外：${fields.desireExternal}`,
    `主角欲望·内：${fields.desireInternal}`,
    `主角弱点：${fields.protagonistFlaw}`,
    `人物核心：\n${fields.castCores}`,
    `结局方向：${fields.arcEnd}`,
    `情绪调性：${fields.emotionPalette}`,
  ].join('\n')
}

export const OUTLINE_DRAMA_PRIORITY_LINE = OUTLINE_DRAMA_PRIORITY_LINE_SSOT

/**
 * 写作用本章大纲：
 * - 若 fallback（本章自定义）已是戏剧标签块 → 优先用它（与 UI「本章大纲」一致）
 * - 否则用全书大纲第 N 章块
 */
export function resolveWritingChapterOutline(
  bookOutline: string | undefined,
  chapterNumber: number,
  fallback?: string,
): { text: string; source: 'book_drama' | 'fallback' | 'empty' } {
  const fb = (fallback || '').trim()
  if (fb) {
    let hits = 0
    for (const label of ['本章起因', '恨', '信息增量', '欲望', '阻碍', '局面变化']) {
      if (fb.includes(`【${label}】`)) hits += 1
    }
    if (hits >= 2) return { text: fb, source: 'fallback' }
  }
  const book = (bookOutline || '').trim()
  if (book) {
    const check = assertOutlineChapterFields(book, chapterNumber)
    if (check.ok) {
      const section = sliceOutlineChapterSection(book, chapterNumber).trim()
      if (section) return { text: section, source: 'book_drama' }
    }
  }
  if (fb) return { text: fb, source: 'fallback' }
  return { text: '', source: 'empty' }
}

/** 旧一行概要 / 无戏剧标签的 prompt，升级为带标签的本章大纲块 */
export function upgradePromptToDramaOutline(args: {
  prompt: string
  oldChapterOutline: string
  writingChapterOutline: string
}): string {
  const prompt = (args.prompt || '').trim()
  const drama = (args.writingChapterOutline || '').trim()
  if (!drama) return prompt
  if (!prompt) return drama
  if (/【欲望】/.test(prompt) && /【阻碍】/.test(prompt)) return prompt
  const stripped = prompt
    .replace(/^【结构以本章大纲为准[^\n]*】\s*/m, '')
    .trim()
  const old = (args.oldChapterOutline || '').trim()
  if (!old || stripped === old || stripped.includes(old.slice(0, Math.min(40, old.length)))) {
    return drama
  }
  // 仍无戏剧标签的短大纲型 prompt → 换用戏剧块
  if (![...stripped].length || ([...stripped].length < 500 && !/【欲望】/.test(stripped))) {
    return drama
  }
  return prompt
}
