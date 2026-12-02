/**
 * 书名/梗概卖点 ↔ 大纲对齐（题材无关结构合同）
 * - 从书名冒号后钩子抽出硬钩；量级仅当含「万/亿」尺度时抽取（禁止把「一日一X」误当量级）
 * - 第1章【信息增量】须以卖点为主条写清可核对事实；禁止句尾「目标仍是…」挂名
 * - 禁止贴具体书示范句（如「眼前先得到一笔较小的」）
 */
import { extractTagBlock, sliceOutlineChapterSection } from './novel-outline-drama-fields.js'
import { outlineBeatCoveredIn } from './novel-outline-beat-cover.js'

const TITLE_HOOK_MAX = 8

/**
 * 量级尺度：须含万/亿（或百万/千万），避免「数词+普通名词」误伤机制书名。
 */
const TITLE_MAGNITUDE_RE =
  /(?:百万|千万|(?:[零一二两三四五六七八九十百千两]+万|[零一二两三四五六七八九十两]+亿|[0-9]+(?:\.[0-9]+)?(?:万|亿)))(?:级|[\u4e00-\u9fff]{0,3})?/g

/** 分章标签里常见的「另一小数额」——用于检测量级被顶替（不含章号） */
const OTHER_QTY_RE =
  /[一二两三四五六七八九十][一二三四五六七八九十百千]*|[1-9]\d{0,3}(?:万|亿|百|千)?/

/** 句尾挂名：把书名钩塞进「(完整)目标仍是…」从句，算未突出 */
const DEFERRED_GOAL_CLAUSE_RE =
  /(?:——|–|-)?(?:完整)?目标(?:\/总量|／总量)?仍是[^。；\n]{0,80}/g

function uniqKeepOrder(items: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of items) {
    const t = raw.replace(/\s+/g, '').trim()
    if ([...t].length < 2 || seen.has(t)) continue
    seen.add(t)
    out.push(t)
    if (out.length >= TITLE_HOOK_MAX) break
  }
  return out
}

/** 从书名（及可选梗概）抽出须在第1章兑现的卖点钩子 */
export function extractTitleSellHooks(title?: string, premise?: string): string[] {
  const t = (title || '').trim()
  if (!t) return []
  const hooks: string[] = []

  // 冒号/破折号后的商业钩（整段 + 逗号切开的短钩，≥4 字）
  const parts = t.split(/[：:——]/)
  const after = parts.slice(1).join('').trim()
  if ([...after].length >= 4) {
    hooks.push(after)
    for (const piece of after.split(/[，,、；;]/)) {
      const s = piece.trim()
      if ([...s].length >= 4) hooks.push(s)
    }
  }

  for (const m of t.matchAll(TITLE_MAGNITUDE_RE)) {
    if (m[0]) hooks.push(m[0])
  }

  // 梗概中与书名相同的量级短语（可选）
  const p = (premise || '').replace(/\s+/g, '').slice(0, 200)
  if (p) {
    for (const m of p.matchAll(TITLE_MAGNITUDE_RE)) {
      if (m[0] && t.includes(m[0])) hooks.push(m[0])
    }
  }

  return uniqKeepOrder(hooks)
}

function earlyBookTags(outline: string): string {
  return [
    extractTagBlock(outline, '总纲') || '',
    extractTagBlock(outline, '卖点偏转') || '',
    extractTagBlock(outline, '非常规压力源') || '',
    extractTagBlock(outline, '能力非常规用法') || '',
  ].join('\n')
}

/** 书名卖点分章落地窗口（默认第1章；局部重生成可为指定起始章） */
function normalizeLandingChapter(chapter?: number): number {
  const n = Math.floor(Number(chapter))
  return n >= 1 ? n : 1
}

function landingChapterSection(outline: string, landingChapter = 1): string {
  return sliceOutlineChapterSection(outline || '', normalizeLandingChapter(landingChapter))
}

/** 落地章卖点相关标签（信息增量+盼，避免章号干扰量级检测） */
function landingSellTags(outline: string, landingChapter = 1): string {
  const section = landingChapterSection(outline, landingChapter)
  return [
    extractTagBlock(section, '信息增量') || '',
    extractTagBlock(section, '盼') || '',
    extractTagBlock(section, '局面变化') || '',
    extractTagBlock(section, '能力非常规用法') || '',
  ].join('\n')
}

function landingInfoDelta(outline: string, landingChapter = 1): string {
  return extractTagBlock(landingChapterSection(outline, landingChapter), '信息增量') || ''
}

/** 量级短语的尺度核（百万/十亿等） */
export function titleMagnitudeAmount(titleMag: string): string {
  const p = titleMag.replace(/\s+/g, '')
  const m = p.match(
    /^(百万|千万|(?:[零一二两三四五六七八九十百千两]+万|[零一二两三四五六七八九十两]+亿|[0-9]+(?:\.[0-9]+)?(?:万|亿)))/,
  )
  return m?.[1] || p
}

/**
 * 文中「万/亿级」数词段（含百万/千万）。
 * 用于硬闸：只认字面，禁止意译/分句 OR 漏掉目标量级。
 */
export function extractScaleAmountTokens(text: string): string[] {
  const t = (text || '').replace(/\s+/g, '')
  if (!t) return []
  const out: string[] = []
  if (t.includes('百万')) out.push('百万')
  if (t.includes('千万')) out.push('千万')
  for (const m of t.matchAll(/(?:[零一二两三四五六七八九十百千]+|[0-9]+)(?:万|亿)/g)) {
    if (m[0]) out.push(m[0])
  }
  return [...new Set(out)]
}

/** 书名中的量级数词（如百万）；无万/亿尺度则空 */
export function extractTitleScaleAmount(title?: string): string {
  const mag = (title || '').match(TITLE_MAGNITUDE_RE)?.[0]
  if (!mag) return ''
  return titleMagnitudeAmount(mag)
}

function hookCoveredIn(haystack: string, hook: string): boolean {
  const h = haystack.replace(/\s+/g, '')
  const p = hook.replace(/\s+/g, '')
  if (!p) return true
  if (h.includes(p)) return true
  // 量级钩：必须字面数词段，禁止 outlineBeatCoveredIn 意译把「三百」当成「百万兵」
  const scales = extractScaleAmountTokens(p)
  if (scales.length) {
    return scales.every(s => h.includes(s))
  }
  const mag = p.match(
    /^(百万|千万|(?:[零一二两三四五六七八九十百千两]+万|[零一二两三四五六七八九十两]+亿|[0-9]+(?:\.[0-9]+)?(?:万|亿)))([\u4e00-\u9fff]{0,3})$/,
  )
  if (mag) {
    const [, amount, unit] = mag
    if (amount && h.includes(amount) && (!unit || h.includes(unit))) return true
    return false
  }
  if (outlineBeatCoveredIn(h, p)) return true
  return false
}

/**
 * 钩子是否仅出现在「目标仍是…」挂名从句中（去掉后信息增量不再覆盖该钩）。
 */
export function hookOnlyAsDeferredGoal(infoDelta: string, hook: string): boolean {
  const raw = (infoDelta || '').replace(/\s+/g, '')
  const h = hook.replace(/\s+/g, '')
  if (!h || [...h].length < 2) return false
  if (!hookCoveredIn(raw, h)) return false
  const stripped = raw.replace(DEFERRED_GOAL_CLAUSE_RE, '')
  return !hookCoveredIn(stripped, h)
}

/**
 * 【信息增量】是否突出了至少一个书名钩（去掉挂名从句后仍能覆盖）。
 */
export function infoDeltaHighlightsTitleSell(infoDelta: string, hooks: string[]): boolean {
  const delta = (infoDelta || '').trim()
  if (!delta || !hooks.length) return false
  const stripped = delta.replace(/\s+/g, '').replace(DEFERRED_GOAL_CLAUSE_RE, '')
  const ordered = [...hooks].sort((a, b) => [...a].length - [...b].length)
  for (const hook of ordered) {
    if (!hookCoveredIn(delta, hook)) continue
    // 去掉「完整目标仍是…」后仍覆盖 → 主条突出；否则只是句尾挂名
    if (hookCoveredIn(stripped, hook)) return true
  }
  return false
}

export type TitleSellAlignResult = {
  ok: boolean
  reasons: string[]
  hooks: string[]
}

/**
 * 书名硬钩须在分章【信息增量】突出（非句尾挂名）；真量级不得只写在总纲。
 * @param landingChapter 默认 1。
 *   - =1：验第1章首次立规
 *   - >1（局部重生成起始章）：若第1～landing 任一章已突出则过关（承接已定稿，不逼起始章从零重开）；
 *     仅当此前各章都未突出时，才要求起始章写出与书名钩相关的本阶段增量主条
 */
export function assertOutlineTitleSellAlignment(
  outline: string,
  title?: string,
  premise?: string,
  landingChapter = 1,
): TitleSellAlignResult {
  const hooks = extractTitleSellHooks(title, premise)
  if (!hooks.length) return { ok: true, reasons: [], hooks }

  const land = normalizeLandingChapter(landingChapter)
  const book = earlyBookTags(outline || '')

  // 局部重生成：前序已突出书名卖点 → 视为已对齐，不逼第 N 章从零立规
  if (land > 1) {
    for (let ch = 1; ch <= land; ch++) {
      const delta = landingInfoDelta(outline || '', ch)
      const tags = landingSellTags(outline || '', ch)
      const win = [landingChapterSection(outline || '', ch), tags].join('\n')
      const scaleAmount = extractTitleScaleAmount(title)
      const hookOk = hooks.some(h => hookCoveredIn(win, h)) && infoDeltaHighlightsTitleSell(delta, hooks)
      const scaleOk = !scaleAmount || scaleAmount.length < 2 || win.includes(scaleAmount)
      if (hookOk && scaleOk) return { ok: true, reasons: [], hooks }
    }
  }

  const section = landingChapterSection(outline || '', land)
  const sellTags = landingSellTags(outline || '', land)
  const infoDelta = landingInfoDelta(outline || '', land)
  const landWindow = [section, sellTags].join('\n')

  if ([...section.replace(/\s+/g, '')].length < 40) {
    return { ok: false, reasons: [`第${land}章分章过短，无法核对书名卖点`], hooks }
  }

  const reasons: string[] = []
  const anyHook = hooks.some(h => hookCoveredIn(landWindow, h))
  if (!anyHook) {
    reasons.push(
      land > 1
        ? `第1～${land}章均未写入书名卖点：${hooks.slice(0, 4).join('、')}（须在起始章【信息增量】承接前序写本阶段增量主条；禁止从零重开已发生进度）`
        : `书名卖点未写入第${land}章：${hooks.slice(0, 4).join('、')}（须在【信息增量】主条落地；禁止只写在总纲/分卷终局）`,
    )
  }

  if (!infoDeltaHighlightsTitleSell(infoDelta, hooks)) {
    reasons.push(
      land > 1
        ? `第1～${land}章【信息增量】均未突出书名卖点：起始章须承接已定稿写本阶段与书名钩相关的增量主条（禁止从零重开、禁止句尾挂名）`
        : `第${land}章【信息增量】未突出书名卖点：须把书名硬钩写成可核对的主条事实（规则/机制/承诺），禁止只在句尾用「完整目标仍是…」挂名`,
    )
  }

  const scaleAmount = extractTitleScaleAmount(title)
  if (scaleAmount) {
    const titleMag = (title || '').match(TITLE_MAGNITUDE_RE)?.[0] || scaleAmount
    const inInfo = infoDelta.replace(/\s+/g, '').includes(scaleAmount)
    const inLand = scaleAmount.length >= 2 && (landWindow.includes(scaleAmount) || sellTags.includes(scaleAmount))
    const inBookOnly = scaleAmount.length >= 2 && !inLand && book.includes(scaleAmount)
    if (inBookOnly) {
      reasons.push(
        `书名量级尺度「${titleMag}」仅出现在总纲/偏转标签，未写入分章；须在第${land}章【信息增量】交代尺度「${scaleAmount}」`,
      )
    }
    const hasOtherQty = OTHER_QTY_RE.test(sellTags.replace(/\s+/g, ''))
    if (hasOtherQty && !inLand && scaleAmount.length >= 2) {
      reasons.push(
        `第${land}章【信息增量】【盼】用了其他数额，却未点名书名尺度「${scaleAmount}」（须同章写清尺度字面）`,
      )
    }
    if (inLand && !inInfo && scaleAmount.length >= 2) {
      reasons.push(
        `书名量级尺度「${scaleAmount}」须写入第${land}章【信息增量】主条，不能只写在其他标签`,
      )
    }
  }

  return { ok: reasons.length === 0, reasons: [...new Set(reasons)], hooks }
}

/**
 * 书名卖点生成合同：仅用于首次立规窗口（默认第1章）。
 * 局部重生成（起始章>1）不要注入本函数——改用已定稿承接合同，避免逼模型从零重开卖点。
 */
export function buildTitleSellHardRequirement(
  title?: string,
  premise?: string,
  landingChapter = 1,
): string {
  const land = normalizeLandingChapter(landingChapter)
  // 局部重生成不走「书名卖点首次立规」合同
  if (land > 1) return ''
  const hooks = extractTitleSellHooks(title, premise)
  if (!hooks.length) return ''
  const scaleAmount = extractTitleScaleAmount(title)
  const scaleLine = scaleAmount
    ? `若书名含量级尺度，第${land}章【信息增量】须字面出现「${scaleAmount}」；可同时写眼前较小一步，但尺度字面不得省略、不得只写在总纲/卷末。`
    : ''
  return [
    `【书名卖点硬合同】书名钩子：${hooks.join('、')}。`,
    `第${land}章【信息增量】必须把书名卖点写成**主条**（可核对事实：是什么 / 怎么运作 / 代价或节奏，至少写清其一），禁止只在句尾用「完整目标仍是…」「目标仍是…」挂名点到为止。`,
    `【盼】须回扣同一卖点缺口；总纲【卖点偏转】【能力非常规用法】可点名，但不能替代第${land}章【信息增量】。`,
    scaleLine,
  ].filter(Boolean).join('')
}

/**
 * 第1章正文写引导（注入生成 prompt，非交付后检查）。
 */
export function buildChapterTitleSellHardRequirement(
  title?: string,
  premise?: string,
  chapterNumber = 1,
): string {
  if (chapterNumber !== 1) return ''
  const hooks = extractTitleSellHooks(title, premise)
  if (!hooks.length) return ''
  const scaleAmount = extractTitleScaleAmount(title)
  const scaleLine = scaleAmount
    ? `书名含尺度「${scaleAmount}」：正文须字面出现该尺度；可写眼前较小一步，但不得省略尺度字面。`
    : ''
  return [
    `【书名卖点·写引导｜第1章】钩子：${hooks.join('、')}。`,
    '正文场面化写出书名卖点主事实（规则/机制/承诺），勿只写无关压力或句尾挂名；具体道具跟大纲，勿另造题材套路。',
    scaleLine,
  ].filter(Boolean).join('')
}

/**
 * 第1章读者正文须兑现书名硬钩（与大纲闸门同钩子）。
 */
export function assertChapterTitleSellAlignment(
  prose: string,
  title?: string,
  premise?: string,
  chapterNumber = 1,
): TitleSellAlignResult {
  if (chapterNumber !== 1) return { ok: true, reasons: [], hooks: [] }
  const hooks = extractTitleSellHooks(title, premise)
  if (!hooks.length) return { ok: true, reasons: [], hooks }
  const window = (prose || '').replace(/\s+/g, '')
  if ([...window].length < 80) {
    return { ok: false, reasons: ['正文过短，无法核对书名卖点'], hooks }
  }

  const reasons: string[] = []
  if (!hooks.some(h => hookCoveredIn(window, h))) {
    reasons.push(
      `第1章正文未兑现书名卖点：${hooks.slice(0, 4).join('、')}（须场面化写出书名硬钩；有尺度须字面出现）`,
    )
  }

  const scaleAmount = extractTitleScaleAmount(title)
  if (scaleAmount && scaleAmount.length >= 2 && !window.includes(scaleAmount)) {
    const titleMag = (title || '').match(TITLE_MAGNITUDE_RE)?.[0] || scaleAmount
    reasons.push(
      `第1章未点明书名量级尺度「${titleMag}」字面「${scaleAmount}」（可写眼前较小一步，但尺度字面不得省略）`,
    )
  }

  return { ok: reasons.length === 0, reasons: [...new Set(reasons)], hooks }
}
