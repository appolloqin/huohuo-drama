/**
 * 章节页手动「去AI味」：空正文拒绝；手动触发时即使关闭自动去AI味、或站内分低于目标，也要真正改写。
 * npx tsx scripts/verify-chapter-manual-humanize.ts
 */
import {
  formatManualHumanizeLayout,
  metaForManualHumanize,
  requireChapterHumanizeText,
} from '../src/services/novel/novel-chapter-manual-humanize.js'
import {
  buildZhuqueHumanizeSummary,
  checkHumanizeSegmentRewrite,
  findHumanizeFactDrift,
  isHumanizeRewriteUsable,
  isZhuqueHumanizeImproved,
  locateZhuqueRemainingSpans,
  normalizeHumanizeChapterLayout,
  runZhuqueGuidedHumanize,
  shouldAcceptHumanizePass,
  shouldContinueHumanizeRewriteLoop,
  shouldEnterHumanizeRewriteLoop,
} from '../src/services/novel/novel-chapter-ai-humanize-hook.js'
import { mergeEpisodeMetadata, parseEpisodeMetadata } from '../src/common/drama/episode-meta.js'
import { isTextProviderFallbackError } from '../src/services/ai/ai.js'
import type { ZhuqueDetectResult, ZhuqueSegment } from '../src/services/ai/ai-detect-zhuque.js'
import { classifyTextLocallyAsZhuque } from '../src/services/ai/ai-detect-zhuque-local.js'
import type { NovelMetadata } from '../src/common/novel/novel-meta.js'
import {
  isAiHumanizeAutoEnabled,
  resolveAiHumanizeMax,
} from '../src/common/novel/novel-meta.js'

function expectThrow(fn: () => void, label: string) {
  try {
    fn()
  } catch {
    return
  }
  throw new Error(`${label} should throw`)
}

expectThrow(() => requireChapterHumanizeText(''), 'empty')
expectThrow(() => requireChapterHumanizeText('   \n'), 'blank')
if (requireChapterHumanizeText('\n\n　　正文还在  \n\n') !== '正文还在') {
  throw new Error('requireChapterHumanizeText must normalize to top-aligned readable layout')
}
const laidOut = formatManualHumanizeLayout('　　第一段。\r\n\r\n　　第二段。\n  第三段。')
if (laidOut !== '第一段。\n\n第二段。\n\n第三段。') {
  throw new Error(`manual layout must be top-aligned paragraphs separated by blank lines: ${JSON.stringify(laidOut)}`)
}

const autoOff: NovelMetadata = { ai_humanize_auto: false, ai_humanize_max: 0 }
const forced = metaForManualHumanize(autoOff)
if (!isAiHumanizeAutoEnabled(forced)) {
  throw new Error('manual humanize must ignore auto-off')
}
if (resolveAiHumanizeMax(forced) < 1) {
  throw new Error('manual humanize must rewrite at least 1 round when max is 0')
}

const keep: NovelMetadata = { ai_humanize_max: 2, ai_humanize_target: 35 }
const kept = metaForManualHumanize(keep)
if (resolveAiHumanizeMax(kept) !== 2) {
  throw new Error('manual humanize should keep configured max rounds')
}

if (shouldEnterHumanizeRewriteLoop({
  force: false,
  maxAttempts: 3,
  probability: 15,
  target: 40,
})) {
  throw new Error('auto humanize must skip rewrite when local score is under target')
}
if (!shouldEnterHumanizeRewriteLoop({
  force: true,
  maxAttempts: 3,
  probability: 15,
  target: 40,
})) {
  throw new Error('manual humanize must rewrite even when local score is under target')
}
if (shouldEnterHumanizeRewriteLoop({
  force: true,
  maxAttempts: 0,
  probability: 15,
  target: 40,
})) {
  throw new Error('manual humanize must not rewrite when max attempts is 0')
}
if (shouldContinueHumanizeRewriteLoop({
  force: false,
  attempts: 1,
  maxAttempts: 3,
  probability: 15,
  target: 40,
})) {
  throw new Error('auto humanize must stop once local score is under target')
}
if (!shouldContinueHumanizeRewriteLoop({
  force: true,
  attempts: 1,
  maxAttempts: 3,
  probability: 15,
  target: 40,
  accepted: 0,
})) {
  throw new Error('manual humanize must retry when previous pass was rejected/unusable')
}
if (shouldContinueHumanizeRewriteLoop({
  force: true,
  attempts: 1,
  maxAttempts: 3,
  probability: 15,
  target: 40,
  accepted: 1,
})) {
  throw new Error('manual humanize must adopt only one full rewrite pass, not chain 3 rewrites')
}
if (shouldContinueHumanizeRewriteLoop({
  force: true,
  attempts: 3,
  maxAttempts: 3,
  probability: 15,
  target: 40,
  accepted: 0,
})) {
  throw new Error('manual humanize must stop at max rounds')
}

// 手动模式：改写稿不得被站内采纳门丢弃。
// 站内分本来就低（如 15）时，改写后站内分持平或略升很常见；手动按钮仍须用改写稿。
if (!shouldAcceptHumanizePass(15, 31, { force: true })) {
  throw new Error('manual rewrite must be accepted even if local score rises')
}
if (!shouldAcceptHumanizePass(15, 15, { force: true })) {
  throw new Error('manual rewrite must be accepted even if local score is flat')
}
if (shouldAcceptHumanizePass(15, 31)) {
  throw new Error('auto humanize acceptance gate must stay strict')
}

// 改写稿可用性护栏：截断/混入模型思考独白的稿子绝不能落库
const src = '晨光还没爬过院墙，黑风岭领主府后院的空地上已经乌压压立了一片人。'.repeat(20)
const rewritten = '院墙那头还没见着日头，后院的空地上人就挤满了。'.repeat(20)
if (!isHumanizeRewriteUsable(rewritten, src).ok) {
  throw new Error('same-length clean rewrite must be usable')
}
const truncated = rewritten.slice(0, Math.floor(rewritten.length * 0.45))
if (isHumanizeRewriteUsable(truncated, src).ok) {
  throw new Error('truncated rewrite must be rejected')
}
const leaked = '让我把原文接着看完。我需要判断是否被截断了。' + rewritten
if (isHumanizeRewriteUsable(leaked, src).ok) {
  throw new Error('rewrite leaking model reasoning must be rejected')
}
if (isHumanizeRewriteUsable('', src).ok) {
  throw new Error('empty rewrite must be rejected')
}
// 手动整章重写被 length 截断：比例 86% 的半章稿必须拒收
const cutAt86 = rewritten.slice(0, Math.floor(rewritten.length * 0.86))
if (isHumanizeRewriteUsable(cutAt86, src, { minRatio: 0.9 }).ok) {
  throw new Error('86% truncated rewrite must be rejected for manual full rewrite')
}
// 停在逗号或未闭合引号上，即使篇幅够长也必须判为截断
if (isHumanizeRewriteUsable(rewritten.slice(0, -1) + '，', src).ok) {
  throw new Error('rewrite ending on comma must be rejected as truncated')
}
if (isHumanizeRewriteUsable('“' + rewritten, src).ok) {
  throw new Error('rewrite with unbalanced quote must be rejected')
}
const flushRewrite = '院墙那头还没见着日头，后院的空地上乌压压站满了人，一眼望不到头。'.repeat(20)
if (!isHumanizeRewriteUsable(flushRewrite, src, { minRatio: 0.9 }).ok) {
  throw new Error('complete full rewrite must still be usable')
}

// 事实不漂移护栏：去 AI 味只改文风，不得改人名/数量/时间事实
const factSrc = '秦默走到墙下，赵铁柱跟上来。周文远把舆图铺开，三百骑压过来。秦默回头看了赵铁柱一眼，三百二十七支箭码在席上。'
if (!findHumanizeFactDrift(factSrc, factSrc.replaceAll('赵铁柱', '李四'))) {
  throw new Error('renamed character must be rejected')
}
if (findHumanizeFactDrift(factSrc, factSrc.replaceAll('压过来', '压上来'))) {
  throw new Error('pure wording change must pass fact guard')
}
if (!findHumanizeFactDrift(factSrc, factSrc.replaceAll('三百二十七', '三百'))) {
  throw new Error('changed number must be rejected')
}
if (findHumanizeFactDrift(factSrc, factSrc.replace('三百骑', '300骑'))) {
  throw new Error('numeric paraphrase 三百→300 should pass')
}
if (findHumanizeFactDrift('他捏起一支箭。', '他捻起一根箭。')) {
  throw new Error('measure-word paraphrase 一支→一根 should not be treated as fact drift')
}
const factSeg = checkHumanizeSegmentRewrite({
  source: factSrc,
  rewritten: factSrc.replaceAll('赵铁柱', '李四'),
  structural: false,
})
if (factSeg.ok || !factSeg.reason.includes('fact_drift')) {
  throw new Error(`segment fact drift must be rejected: ${JSON.stringify(factSeg)}`)
}

// 手动整章改写提示：不再命令「全章换腔/八成句子重写」，改为只改 AI 腔 + 保留自然句 + 禁土话/禁并段/单引号不跨段
import {
  AI_DEHUMANIZER_MANUAL_FULL_REWRITE_PROMPT,
  AI_DEHUMANIZER_MANUAL_SEGMENT_PROMPT,
} from '../src/agents/ai-dehumanizer-defaults.js'
import { MANUAL_HUMAN_VOICE_ANCHOR } from '../src/agents/ai-dehumanizer-voice-anchor.js'
import {
  buildManualFullRewriteUser,
  buildManualSegmentRewriteUser,
} from '../src/services/ai/ai-dehumanizer.js'
import {
  countDialectPastiche,
  countInnerMonologueQuoteIssues,
  normalizeHumanizeMarkup,
  planHumanizeSurgery,
  restoreHumanizeParagraphPrefixes,
  validateInnerMonologueQuotes,
} from '../src/common/novel/novel-humanize-surgery.js'

if (AI_DEHUMANIZER_MANUAL_FULL_REWRITE_PROMPT.includes('八成以上句子')) {
  throw new Error('manual full rewrite must not force rewriting 80%+ sentences (wrongly rewrites human sentences)')
}
if (!/老作者/.test(AI_DEHUMANIZER_MANUAL_FULL_REWRITE_PROMPT)) {
  throw new Error('manual full rewrite prompt missing persona/voice direction')
}
for (const requirement of ['对白', '肢体动作', '破折号', '解释腔', '85%~115%', '只改 AI 腔', '瞅、咋、啥']) {
  if (!AI_DEHUMANIZER_MANUAL_FULL_REWRITE_PROMPT.includes(requirement)) {
    throw new Error(`manual full rewrite prompt missing concrete rule: ${requirement}`)
  }
}
if (/赵铁柱|秦默|黑风岭|刀盾手/.test(AI_DEHUMANIZER_MANUAL_FULL_REWRITE_PROMPT)) {
  throw new Error('manual full rewrite prompt must not leak chapter-specific names/scenes')
}
if (/赵铁柱|秦默|黑风岭|刀盾手/.test(AI_DEHUMANIZER_MANUAL_SEGMENT_PROMPT)) {
  throw new Error('manual segment rewrite prompt must not leak chapter-specific names/scenes')
}
for (const requirement of ['约 85%~115%', '只输出改写后的片段正文', '瞅、咋、啥']) {
  if (!AI_DEHUMANIZER_MANUAL_SEGMENT_PROMPT.includes(requirement)) {
    throw new Error(`manual segment prompt missing concrete rule: ${requirement}`)
  }
}
if (!MANUAL_HUMAN_VOICE_ANCHOR.includes('时过黄昏后，天色渐沉')
  || !MANUAL_HUMAN_VOICE_ANCHOR.includes('机关马车')
  || !MANUAL_HUMAN_VOICE_ANCHOR.includes('【目标文风参考结束】')) {
  throw new Error('manual human voice anchor missing')
}
if (!MANUAL_HUMAN_VOICE_ANCHOR.includes('——')) {
  throw new Error('manual human voice anchor must keep the reference em-dash beat')
}
const manualUser = buildManualFullRewriteUser('正'.repeat(3200))
if (!manualUser.includes('2720~3680 字') || !manualUser.includes('【待重写正文】')) {
  throw new Error('manual full rewrite user prompt must carry dynamic natural length window (85%~115%)')
}
if (manualUser.includes('段落数、段落顺序与原文一致') || manualUser.includes('每段字数与原文相差不超过 10%')) {
  throw new Error('manual full rewrite user prompt must not lock paragraph count or per-paragraph length')
}
if (!manualUser.includes('不锁字数/不锁段落') || !manualUser.includes('不必硬凑固定比例')) {
  throw new Error('manual full rewrite user prompt must drop length/dialogue-quota locks')
}
if (!manualUser.includes('旁白只垫肢体动作、方位和结果')
  || !manualUser.includes('破折号最多一处且不接解释')) {
  throw new Error('manual full rewrite user prompt must carry action/no-explanation metrics')
}
if (!AI_DEHUMANIZER_MANUAL_FULL_REWRITE_PROMPT.includes('结构病理清单')
  || !AI_DEHUMANIZER_MANUAL_SEGMENT_PROMPT.includes('同结构短口令')) {
  throw new Error('manual prompts must target AI structural pathology (not character/window alignment)')
}
// 块级通用方法（c52→c59→c60 归纳）：整窗换主体叙述分布、末窗/首尾窗、潜热块停手，不含章节专名
for (const requirement of [
  '主体叙述',
  '间接转述',
  '心理段',
  '首窗',
  '0.45',
  '100% 人工',
  '潜在热块',
]) {
  if (!AI_DEHUMANIZER_MANUAL_FULL_REWRITE_PROMPT.includes(requirement)) {
    throw new Error(`manual full rewrite prompt missing generic block-level rule: ${requirement}`)
  }
}
for (const requirement of [
  '主体叙述',
  '间接转述',
  '心理段',
  '首/尾窗',
  '0.45',
  '潜在热块',
]) {
  if (!AI_DEHUMANIZER_MANUAL_SEGMENT_PROMPT.includes(requirement)) {
    throw new Error(`manual segment prompt missing generic block-level rule: ${requirement}`)
  }
}
if (!manualUser.includes('块级口径') || !manualUser.includes('100% 人工')) {
  throw new Error('manual full rewrite user prompt must carry generic block-level guidance')
}
if (!manualUser.includes('不做') && !manualUser.includes('禁止新增北方土话')) {
  throw new Error('manual full rewrite user prompt must ban dialect pastiche')
}
if (/统计分布要求|任意 200~300 字内必须同时有/.test(manualUser)) {
  throw new Error('manual full rewrite must not force artificial stat-gaming quirks (dropped to 15.43%)')
}
const segUser = buildManualSegmentRewriteUser('正'.repeat(300), { before: '前文一段。', after: '后文一段。' })
if (!segUser.includes('原文约 300 字') || !segUser.includes('255~345 字') || !segUser.includes('【待改写片段】')
  || !segUser.includes('【前文参考') || !segUser.includes('【后文参考')) {
  throw new Error('manual segment user prompt missing natural-length/context/segment markers')
}
if (segUser.includes('一字不少') || segUser.includes('必须与原文完全一致')) {
  throw new Error('manual segment user prompt must not lock exact character count')
}

// —— 定点手术计划：只切结构风险最高的病窗，其余窗锁定；扫不出风险才退回尾窗 ——
const sampleParas = Array.from(
  { length: 20 },
  (_, i) => `有人问起第${i + 1}桩旧事怎么处理，管事把账册合上放到案角，回了一句：“这一桩按老规矩办，等东家回来再当面核对。”`,
)
const sample = sampleParas.join('\n')
const tailPlan = planHumanizeSurgery(sample)
if (tailPlan.kind !== 'spans') throw new Error('healthy chapter surgery must be spans, not full rewrite')
if (tailPlan.spans.length !== 1 || tailPlan.spans[0]!.reason !== 'tail') {
  throw new Error('chapter with no structural risk must fall back to exactly the tail window')
}
if (tailPlan.coverage > 0.45) throw new Error('tail surgery coverage must stay small')
if (!tailPlan.spans[0]!.text.includes(sampleParas[sampleParas.length - 1]!)) {
  throw new Error('tail surgery span must end at chapter end')
}
if (tailPlan.spans[0]!.text.includes('第1桩旧事')) {
  throw new Error('tail surgery must not touch chapter opening')
}

// 病窗在中段时（如 c49 第 4 窗），必须切中段风险窗并连带开头窗，而不是盲改篇尾
const riskBlock = [
  '“少给我扣帽子。这三百精兵哪来的？”',
  '秦默把牌面一翻，“昨天三百，今天三百，明早卯时照旧。”',
  '秦默走下台阶，喝了声列阵：“前排架盾，后排出刀，盾沿挨死，别露缝。”他走到排尾，低头看了看令牌：“劈。”',
  '秦默抬手：“左右两翼，轮换。”',
  '队列里只剩甲片相碰的声响，一下接一下，踩在同一个拍子上。',
  '‘命令来了就执行，命令收住便停，喊一声动一下，多一下都不带的，眼前这批省事，省得让人心里发毛。’',
].join('\n')
const riskBlock2 = riskBlock.replace(/秦默/g, '老赵').replace(/令牌/g, '铁牌')
const riskBlock3 = riskBlock.replace(/三百/g, '五百').replace(/队列/g, '场子')
const middleRiskChapter = [
  ...sampleParas.slice(0, 10),
  riskBlock,
  riskBlock2,
  riskBlock3,
  ...sampleParas.slice(10),
].join('\n')
const riskPlan = planHumanizeSurgery(middleRiskChapter)
if (riskPlan.kind !== 'spans') throw new Error('middle-risk chapter must stay on spans surgery')
const riskSpans = riskPlan.spans.filter(s => s.reason === 'risk')
if (riskSpans.length !== riskPlan.spans.length || riskSpans.length < 1) {
  throw new Error(`middle-risk chapter must target risk windows, got ${JSON.stringify(riskPlan.kind === 'spans' ? riskPlan.spans.map(s => s.reason) : riskPlan.reason)}`)
}
const commandSpan = riskSpans.find(s => s.text.includes('前排架盾，后排出刀'))
if (!commandSpan) throw new Error('risk span must cover the parallel command window')
if ((commandSpan.riskScore ?? 0) < 7) throw new Error('risk span must carry its structural score')
const openingSpan = riskSpans.find(s => s.text.includes('第1桩旧事'))
if (!openingSpan) throw new Error('opening window must be reviewed alongside risk windows (it sits near threshold)')
if (riskSpans.some(s => s.text.includes('第20桩旧事'))) {
  throw new Error('risk surgery must leave healthy tail windows untouched')
}
if (!riskPlan.riskWindows?.some(w => w.picked && w.score >= 7)) {
  throw new Error('plan must report which risk windows were picked')
}
// 带段首全角缩进的正文：span 必须记录各段前缀，改写稿还原前缀后保持原排版风格
// （用单个风险块，避免高覆盖直接触发整章重写）
const indentedRiskSource = [...sampleParas.slice(0, 10), riskBlock, ...sampleParas.slice(10)].join('\n')
const indentedRiskChapter = indentedRiskSource.split('\n').map(line => `　　${line}`).join('\n')
const indentedRiskPlan = planHumanizeSurgery(indentedRiskChapter)
if (indentedRiskPlan.kind !== 'spans' || indentedRiskPlan.spans.length < 1) {
  throw new Error('indented risk chapter must still produce risk spans')
}
const indentedSpan = indentedRiskPlan.spans.find(s => s.text.includes('前排架盾，后排出刀'))
if (!indentedSpan) throw new Error('indented risk chapter must cover the command window')
const spanParaCount = indentedSpan.paragraphEnd - indentedSpan.paragraphStart + 1
if (indentedSpan.paragraphPrefixes?.length !== spanParaCount
  || indentedSpan.paragraphPrefixes.some(p => p !== '　　')) {
  throw new Error(`span must record every paragraph indentation prefix: ${JSON.stringify(indentedSpan.paragraphPrefixes)}`)
}
const restoredSpanText = restoreHumanizeParagraphPrefixes(
  indentedSpan.text.split('\n').map(line => line.trim()).join('\n'),
  indentedSpan,
)
if (restoredSpanText !== indentedSpan.text) {
  throw new Error('restoring paragraph prefixes must reproduce the exact source span raw text')
}
const splicedSameLength = indentedRiskChapter.slice(0, indentedSpan.rawStart)
  + restoredSpanText
  + indentedRiskChapter.slice(indentedSpan.rawEnd)
if (splicedSameLength !== indentedRiskChapter) {
  throw new Error('span replacement with restored prefixes must keep the whole chapter raw bytes unchanged')
}
const wideSuspect = planHumanizeSurgery(sample, {
  suspectedRawSpans: [{ start: 0, end: sample.length }],
})
if (wideSuspect.kind !== 'full') {
  throw new Error('suspected coverage over half chapter should fall back to full rewrite')
}
const blocked = planHumanizeSurgery(sample, { blockingPatterns: 3 })
if (blocked.kind !== 'full') {
  throw new Error('multiple blocking AI patterns should trigger full rewrite')
}
// 朱雀已定位目标窗时：覆盖率高 / 篇章短也按片段改，不退回整章重写
const widePreferSpans = planHumanizeSurgery(sample, {
  suspectedRawSpans: [{ start: 0, end: sample.length }],
  riskWindows: [],
  preferSpans: true,
})
if (widePreferSpans.kind !== 'spans' || widePreferSpans.spans.length < 1) {
  throw new Error('preferSpans must stay on targeted spans even when coverage is high')
}
const shortChapter = sampleParas.slice(0, 2).join('\n')
const shortPreferSpans = planHumanizeSurgery(shortChapter, {
  suspectedRawSpans: [{ start: 0, end: 30 }],
  riskWindows: [],
  preferSpans: true,
})
if (shortPreferSpans.kind !== 'spans' || shortPreferSpans.spans.length < 1) {
  throw new Error('preferSpans must stay on targeted spans for short chapters too')
}

// —— 引号/并段后处理与校验：模型爱把单引号心理写成跨段 ASCII ' 或把两人对白并段 ——
const splitSpeakers = normalizeHumanizeMarkup('甲说：“走。”“等等。”')
if (splitSpeakers !== '甲说：“走。”\n“等等。”') {
  throw new Error(`adjacent speaker quotes must split into paragraphs: ${JSON.stringify(splitSpeakers)}`)
}
const inlineQuotes = normalizeHumanizeMarkup("他心想：'不能等。'")
if (inlineQuotes !== '他心想：‘不能等。’') {
  throw new Error(`inline ASCII pair must convert to Chinese single quotes: ${JSON.stringify(inlineQuotes)}`)
}
if (validateInnerMonologueQuotes("他心想：'不能等。'").ok) {
  throw new Error('ASCII single quote must be rejected by quote validation')
}
if (!validateInnerMonologueQuotes('他心想：‘不能等。’').ok) {
  throw new Error('clean Chinese single quote must pass validation')
}
if (validateInnerMonologueQuotes('‘这话对。\n接下来说。').ok) {
  throw new Error('cross-paragraph inner monologue must be rejected')
}
// 回归：心理单引号闭合后正常接旁白（‘……。’他低头……）不是引号错位，不能拒收整篇改写稿
const innerQuoteThenNarration = '‘两百四十两，三天，封地收回。’他低头看了眼自己领口磨白的旧锦袍。'
if (!validateInnerMonologueQuotes(innerQuoteThenNarration).ok || countInnerMonologueQuoteIssues(innerQuoteThenNarration) !== 0) {
  throw new Error('closed inner quote followed by narration must pass quote validation')
}
const innerQuoteUsable = isHumanizeRewriteUsable(
  '正堂里挤满了人。\n他低头看了眼领口：‘两百四十两，三天，封地收回。’他攥紧了袖口。\n案上摊着几本旧账。',
  '正堂里站满了人。\n他低头看了眼领口。\n案上摆着几本旧账。',
)
if (!innerQuoteUsable.ok) {
  throw new Error(`inner quote followed by narration must stay usable: ${JSON.stringify(innerQuoteUsable)}`)
}

// —— 可用性护栏：土话爆量 / 段落并段漂移必须拒收（实测分别掉到 15% 与 21%）——
if (countDialectPastiche(sample) !== 0) throw new Error('sample must have no dialect markers')
const dialectBomb = sample + '\n' + '瞅'.repeat(10)
const dialectReject = isHumanizeRewriteUsable(dialectBomb, sample)
if (dialectReject.ok || !dialectReject.reason.startsWith('dialect_pastiche')) {
  throw new Error(`dialect pastiche must be rejected: ${JSON.stringify(dialectReject)}`)
}
const mergedParas = sampleParas.slice(0, 14).join('\n')
const driftReject = isHumanizeRewriteUsable(mergedParas, sample)
if (driftReject.ok || !driftReject.reason.startsWith('paragraph_drift')) {
  throw new Error(`paragraph drift must be rejected: ${JSON.stringify(driftReject)}`)
}
// 回归：真人改写常把「动作+多轮对白」密段按说话节奏拆开（如 32 段→56 段），不能误判为碎片拒收
const splitParas = sampleParas
  .flatMap(p => [p.slice(0, p.indexOf('，')), p.slice(p.indexOf('，') + 1)])
  .filter(Boolean)
  .join('\n')
const splitUsable = isHumanizeRewriteUsable(splitParas, sample)
if (!splitUsable.ok) {
  throw new Error(`natural paragraph splitting must stay usable: ${JSON.stringify(splitUsable)}`)
}

// —— 朱雀引导闭环：只能用朱雀真分定位/验收；疑似占比没真实下降必须保留原稿 ——
function makeZhuqueResult(args: {
  ratio: number
  riskSegments: number
  segments: Array<{ conf: number; label: number; start: number; length: number; text: string }>
}): ZhuqueDetectResult {
  const segments: ZhuqueSegment[] = args.segments.map((s, i) => ({
    order: i + 1,
    label: s.label,
    label_name: s.label === 2 ? 'suspected_ai' : s.label === 1 ? 'ai' : 'human',
    conf: s.conf,
    text: s.text,
    position: [s.start, s.start + s.length],
    char_count: s.length,
  }))
  return {
    provider: 'zhuque',
    status: 'success',
    text_chars: 1000,
    is_merge: false,
    softmax_confidence: 0.66,
    ratio_confidence: args.ratio,
    labels_ratio: {
      human: Math.max(0, 1 - args.ratio),
      ai: 0,
      suspected_ai: args.ratio,
      raw: { '0': Math.max(0, 1 - args.ratio), '1': 0, '2': args.ratio },
    },
    segments,
    segment_count: segments.length,
    risk_segment_count: args.riskSegments,
    usage: { total_tokens: 100, makers_total_tokens: 120 },
    detected_at: new Date().toISOString(),
    elapsed_ms: 10,
  }
}

if (!isZhuqueHumanizeImproved(
  { ratio_confidence: 0.62, risk_segment_count: 6 },
  { ratio_confidence: 0.20, risk_segment_count: 2 },
)) throw new Error('lower Zhuque risk ratio must count as improved')
if (isZhuqueHumanizeImproved(
  { ratio_confidence: 0.38, risk_segment_count: 6 },
  { ratio_confidence: 0.62, risk_segment_count: 6 },
)) throw new Error('higher Zhuque risk ratio must not count as improved')
if (isZhuqueHumanizeImproved(
  { ratio_confidence: 0.62, risk_segment_count: 6 },
  { ratio_confidence: 0.62, risk_segment_count: 7 },
)) throw new Error('same ratio with more risk segments must not count as improved')

// 满格文本（ratio=100%、risk=N 段）上仍能识别真实提升：AI 段降级或置信度下降都算提升
const saturatedBefore = makeZhuqueResult({
  ratio: 1,
  riskSegments: 2,
  segments: [
    { conf: 0.99, label: 1, start: 0, length: 300, text: sample.slice(0, 300) },
    { conf: 0.9, label: 1, start: 300, length: 300, text: sample.slice(300, 600) },
  ],
})
const saturatedAfter = makeZhuqueResult({
  ratio: 1,
  riskSegments: 2,
  segments: [
    { conf: 0.7, label: 2, start: 0, length: 300, text: sample.slice(0, 300) },
    { conf: 0.6, label: 2, start: 300, length: 300, text: sample.slice(300, 600) },
  ],
})
if (!isZhuqueHumanizeImproved(saturatedBefore, saturatedAfter)) {
  throw new Error('saturated 100% text with AI segments downgraded or lower conf must count as improved')
}
if (isZhuqueHumanizeImproved(saturatedAfter, saturatedBefore)) {
  throw new Error('saturated text with more AI segments / higher conf must not count as improved')
}

const sameCompositionBefore = makeZhuqueResult({
  ratio: 1,
  riskSegments: 2,
  segments: [
    { conf: 0.96, label: 2, start: 0, length: 300, text: sample.slice(0, 300) },
    { conf: 0.94, label: 2, start: 300, length: 300, text: sample.slice(300, 600) },
  ],
})
const sameCompositionAfter = makeZhuqueResult({
  ratio: 1,
  riskSegments: 2,
  segments: [
    { conf: 0.72, label: 2, start: 0, length: 300, text: sample.slice(0, 300) },
    { conf: 0.66, label: 2, start: 300, length: 300, text: sample.slice(300, 600) },
  ],
})
if (!isZhuqueHumanizeImproved(sameCompositionBefore, sameCompositionAfter)) {
  throw new Error('same ratio/labels with lower segment confidence must count as improved')
}
if (isZhuqueHumanizeImproved(sameCompositionAfter, sameCompositionBefore)) {
  throw new Error('same ratio/labels with higher segment confidence must not count as improved')
}

const zSource = sampleParas.join('\n\n')
const zBaseline = makeZhuqueResult({
  ratio: 0.62,
  riskSegments: 1,
  segments: [
    { conf: 0.72, label: 2, start: 0, length: 300, text: sample.slice(0, 300) },
    { conf: 0.2, label: 0, start: 300, length: 300, text: sample.slice(300, 600) },
  ],
})
const zImproved = makeZhuqueResult({
  ratio: 0.12,
  riskSegments: 0,
  segments: [{ conf: 0.2, label: 0, start: 0, length: 300, text: sample.slice(0, 300) }],
})
let fullRewriteCalls = 0
let acceptedDetectCalls = 0
let acceptedSpans: Array<{ text: string }> = []
const acceptedOut = await runZhuqueGuidedHumanize({
  text: zSource,
  maxAttempts: 2,
  deps: {
    detect: async () => {
      acceptedDetectCalls += 1
      return acceptedDetectCalls === 1 ? zBaseline : zImproved
    },
    rewriteSpans: async ({ prose, spans }) => {
      acceptedSpans = spans.map(s => ({ text: s.text }))
      return {
        ok: true,
        content: normalizeHumanizeChapterLayout(prose.replaceAll('这一桩按老规矩办', '这桩照旧例办')),
      }
    },
    rewriteFull: async ({ text }) => {
      fullRewriteCalls += 1
      return normalizeHumanizeChapterLayout(text.replaceAll('这一桩按老规矩办', '这桩照旧例办'))
    },
  },
})
if (!acceptedOut.configured || !acceptedOut.ok) throw new Error('Zhuque loop must complete with mocked deps')
if (acceptedOut.accepted !== 1 || acceptedOut.attempts !== 1) {
  throw new Error(`Zhuque loop should accept one improved attempt, got attempts=${acceptedOut.attempts} accepted=${acceptedOut.accepted}`)
}
// 定点改写：只把目标片段交给模型，整章正文不得进入重写 prompt
if (fullRewriteCalls !== 0) {
  throw new Error(`partial rewrite must not fall back to whole-chapter rewrite, got fullRewriteCalls=${fullRewriteCalls}`)
}
if (!acceptedSpans.length) throw new Error('targeted spans must be sent to rewriteSpans')
if (acceptedSpans.some(s => s.text.length >= zSource.length)) {
  throw new Error('targeted rewrite must only send the located spans, not the whole chapter')
}

// 片段改失败也不得回退整章重写（回退整章就等于每次把全部文章都塞给模型）
let failedSurgeryFullCalls = 0
const failedSurgeryOut = await runZhuqueGuidedHumanize({
  text: zSource,
  maxAttempts: 1,
  deps: {
    detect: async () => zBaseline,
    rewriteSpans: async () => ({ ok: false, reason: 'segment:rejected' }),
    rewriteFull: async ({ text }) => {
      failedSurgeryFullCalls += 1
      return normalizeHumanizeChapterLayout(text.replaceAll('这一桩按老规矩办', '这桩照旧例办'))
    },
  },
})
if (!failedSurgeryOut.configured || !failedSurgeryOut.ok) {
  throw new Error('span surgery failure must still return an outcome')
}
if (failedSurgeryOut.accepted !== 0 || failedSurgeryOut.content !== zSource) {
  throw new Error('span surgery failure must keep the original text')
}
if (failedSurgeryFullCalls !== 0) {
  throw new Error(`span surgery failure must not fall back to whole-chapter rewrite, got ${failedSurgeryFullCalls}`)
}
if (acceptedOut.final.ratio_confidence !== 0.12) throw new Error('Zhuque loop must return improved final report')
if (acceptedOut.warning) throw new Error('accepted Zhuque rewrite must not carry a failure warning')
if (acceptedOut.content === zSource) throw new Error('accepted Zhuque rewrite must return rewritten content')

// 越改越差：必须拒收并保留原稿（这次 89.10% → 38.01% 的直接复现）
let worseCalls = 0
const zWorse = makeZhuqueResult({
  ratio: 0.6199,
  riskSegments: 6,
  segments: [{ conf: 0.72, label: 2, start: 0, length: 300, text: sample.slice(0, 300) }],
})
const worseOut = await runZhuqueGuidedHumanize({
  text: zSource,
  maxAttempts: 2,
  deps: {
    detect: async () => {
      worseCalls += 1
      return worseCalls === 1 ? makeZhuqueResult({
        ratio: 0.109,
        riskSegments: 1,
        segments: [{ conf: 0.6986, label: 2, start: 0, length: 300, text: sample.slice(0, 300) }],
      }) : zWorse
    },
    rewriteSpans: async ({ prose }) => ({
      ok: true,
      content: normalizeHumanizeChapterLayout(prose.replaceAll('这一桩按老规矩办', '这桩照旧例办')),
    }),
    rewriteFull: async () => normalizeHumanizeChapterLayout(zSource.replaceAll('这一桩按老规矩办', '这桩照旧例办')),
  },
})
if (!worseOut.configured || !worseOut.ok) throw new Error('Zhuque loop must return result when every candidate regresses')
if (worseOut.accepted !== 0) throw new Error('worse Zhuque score must never be accepted')
if (worseOut.content !== zSource) throw new Error('regressed rewrite must roll back to original text')
if (!worseOut.warning || !worseOut.warning.includes('保留原稿')) {
  throw new Error(`regressed rewrite must carry warning, got ${JSON.stringify(worseOut.warning)}`)
}

// 满格 100% 文本：占比/风险段数不变但 AI 段降级、置信度下降时必须采纳并保存新稿
let saturatedDetectCalls = 0
const saturatedOut = await runZhuqueGuidedHumanize({
  text: zSource,
  maxAttempts: 1,
  deps: {
    detect: async () => {
      saturatedDetectCalls += 1
      return saturatedDetectCalls === 1 ? saturatedBefore : saturatedAfter
    },
    rewriteSpans: async ({ prose }) => ({
      ok: true,
      content: normalizeHumanizeChapterLayout(prose.replaceAll('这一桩按老规矩办', '这桩照旧例办')),
    }),
    rewriteFull: async ({ text }) => normalizeHumanizeChapterLayout(text.replaceAll('这一桩按老规矩办', '这桩照旧例办')),
  },
})
if (!saturatedOut.configured || !saturatedOut.ok) {
  throw new Error('saturated Zhuque loop must complete with mocked deps')
}
if (saturatedOut.accepted !== 1 || saturatedOut.content === zSource) {
  throw new Error(`saturated improvement must be accepted, got accepted=${saturatedOut.accepted}`)
}
if (saturatedOut.final.ratio_confidence !== 1) {
  throw new Error('saturated accepted candidate must still report ratio_confidence=1')
}
if (saturatedOut.warning) {
  throw new Error(`accepted saturated rewrite must not carry warning, got ${JSON.stringify(saturatedOut.warning)}`)
}

// 朱雀接口调用失败回退本地同口径分类：闭环照常可跑（结果带 local_fallback，warning 标注非官方）
const localAiHeavyText = [
  '他目光扫过众人，嘴角勾起一抹冷笑，心中涌起一股寒意，仿佛一切都尽在掌握。',
  '不是他不想走，而是没有退路。没有援兵，没有消息，只有沉默。',
  '他深吸一口气，缓缓地说：“再等等。”',
].join('\n').repeat(3)
const localHumanText = '他把碗搁在桌上，抬头问：“还吃吗？”\n“吃。”她夹了一筷子菜。'.repeat(3)
const fallbackOut = await runZhuqueGuidedHumanize({
  text: localAiHeavyText,
  maxAttempts: 2,
  deps: {
    detect: async (text) => classifyTextLocallyAsZhuque(text, { isMerge: false, reason: 'timeout' }),
    rewriteSpans: async ({ prose }) => ({ ok: true, content: normalizeHumanizeChapterLayout(prose.replace(/[^\n]+/g, localHumanText)) }),
    rewriteFull: async () => normalizeHumanizeChapterLayout(localHumanText),
  },
})
if (!fallbackOut.configured || !fallbackOut.ok) {
  throw new Error(`local fallback Zhuque loop must complete, got ${JSON.stringify(fallbackOut)}`)
}
if (!fallbackOut.baseline.local_fallback || !fallbackOut.final.local_fallback) {
  throw new Error('local fallback results must carry local_fallback flag')
}
if (!fallbackOut.warning || !fallbackOut.warning.includes('本地同口径')) {
  throw new Error(`local fallback outcome must warn non-official detection, got ${JSON.stringify(fallbackOut.warning)}`)
}

// 改写稿统一归一到平台阅读排版：顶格段落 + 段间空一行（不沿用源文缩进/单换行）
if (normalizeHumanizeChapterLayout('第一段。\n第二段。') !== '第一段。\n\n第二段。') {
  throw new Error('normalizeHumanizeChapterLayout must separate paragraphs with a blank line')
}
if (normalizeHumanizeChapterLayout('　　第一段改。\n　　第二段改。') !== '第一段改。\n\n第二段改。') {
  throw new Error('normalizeHumanizeChapterLayout must strip full-width indentation')
}
if (normalizeHumanizeChapterLayout(normalizeHumanizeChapterLayout('　　第一段。\n　　第二段。')) !== '第一段。\n\n第二段。') {
  throw new Error('normalizeHumanizeChapterLayout must be idempotent')
}

// —— 去 AI 味后的朱雀三档分数 + 未合格项记录 / 下次继续修改 ——
const humanText = '天色刚亮，院里的人各自忙着手里的活，灶房飘出一阵饭香。'.repeat(10)
const suspectedText = '他淡淡地笑了笑，眼中闪过一丝不易察觉的复杂情绪，仿佛一切尽在掌握。'.repeat(10)
const aiText = '这一刻，空气中仿佛凝固了一般，一股无形的压力笼罩着在场的每一个人。'.repeat(10)
const summaryProse = `${humanText}\n\n${suspectedText}\n\n${aiText}`
const segLen = [humanText.length, suspectedText.length, aiText.length] as const
const suspectedStart = segLen[0] + 2
const aiStart = suspectedStart + segLen[1] + 2
const summaryResult = makeZhuqueResult({
  ratio: 0.7,
  riskSegments: 2,
  segments: [
    { conf: 0.1, label: 0, start: 0, length: segLen[0], text: humanText },
    { conf: 0.66, label: 2, start: suspectedStart, length: segLen[1], text: suspectedText },
    { conf: 0.92, label: 1, start: aiStart, length: segLen[2], text: aiText },
  ],
})
const summary = buildZhuqueHumanizeSummary({
  final: summaryResult,
  baseline: summaryResult,
  attempts: 2,
  accepted: 1,
})
if (summary.labels_ratio.human !== 0.3) throw new Error('summary must carry human ratio')
if (summary.remaining_count !== 2 || summary.remaining.length !== 2) {
  throw new Error(`summary must record remaining non-human segments, got ${summary.remaining_count}`)
}
if (summary.remaining[0]!.label !== 'suspected_ai' || summary.remaining[1]!.label !== 'ai') {
  throw new Error('summary remaining must preserve suspected/AI labels')
}
if (!summary.remaining[0]!.text?.includes('淡淡地笑了笑')) {
  throw new Error('summary remaining must keep source snippet for next-click targeting')
}

const metaWithZhuque = mergeEpisodeMetadata(null, {
  ai_detection: {
    probability: 10,
    confidence: 'low',
    verdict: 'likely_human',
    char_count: summaryProse.length,
    content_hash: 'hash',
    detected_at: new Date().toISOString(),
    signals: [],
    zhuque_detection: summary,
  },
})
const parsedMeta = parseEpisodeMetadata(metaWithZhuque)
if (parsedMeta.ai_detection?.zhuque_detection?.remaining_count !== 2) {
  throw new Error('zhuque_detection summary must survive episode metadata parse')
}
if (parsedMeta.ai_detection?.zhuque_detection?.labels_ratio.ai !== summary.labels_ratio.ai) {
  throw new Error('zhuque_detection labels_ratio must survive metadata parse')
}

// 正文前部新增内容后，下次点击仍能按摘录重新定位未合格片段
const shiftedProse = `新写的开头段落。\n\n${summaryProse}`
const locatedSpans = locateZhuqueRemainingSpans(shiftedProse, parsedMeta.ai_detection?.zhuque_detection?.remaining)
if (locatedSpans.length !== 2) {
  throw new Error(`previous remaining must be located in shifted prose, got ${locatedSpans.length}`)
}
const firstLocatedText = shiftedProse.slice(locatedSpans[0]!.start, locatedSpans[0]!.end)
if (!firstLocatedText.includes('淡淡地笑了笑')) {
  throw new Error('located previous remaining span must cover the recorded segment')
}

// 下次点击去 AI 味：传入上次未合格记录时，改写范围必须覆盖这些片段
const improvedForContinuation = makeZhuqueResult({
  ratio: 0.3,
  riskSegments: 1,
  segments: [
    { conf: 0.1, label: 0, start: 0, length: segLen[0], text: humanText },
    { conf: 0.2, label: 0, start: suspectedStart, length: segLen[1], text: suspectedText },
    { conf: 0.6, label: 2, start: aiStart, length: segLen[2], text: aiText },
  ],
})
let continuationDetectCalls = 0
let continuationSpans: Array<{ text: string }> = []
const continuationOut = await runZhuqueGuidedHumanize({
  text: shiftedProse,
  maxAttempts: 1,
  previousRemaining: parsedMeta.ai_detection?.zhuque_detection?.remaining,
  deps: {
    detect: async () => {
      continuationDetectCalls += 1
      if (continuationDetectCalls === 1) {
        // 模拟当前基线检测位置前移（新增开头后重新检测）
        const prefixLen = shiftedProse.length - summaryProse.length
        return makeZhuqueResult({
          ratio: 0.7,
          riskSegments: 2,
          segments: [
            { conf: 0.1, label: 0, start: 0, length: prefixLen + segLen[0], text: shiftedProse.slice(0, prefixLen + segLen[0]) },
            { conf: 0.66, label: 2, start: prefixLen + suspectedStart, length: segLen[1], text: suspectedText },
            { conf: 0.92, label: 1, start: prefixLen + aiStart, length: segLen[2], text: aiText },
          ],
        })
      }
      return improvedForContinuation
    },
    rewriteSpans: async ({ spans }) => {
      continuationSpans = spans.map(s => ({ text: s.text }))
      return { ok: true, content: normalizeHumanizeChapterLayout(shiftedProse.replace('淡淡地笑了笑', '只是笑了一下')) }
    },
    rewriteFull: async ({ text }) => normalizeHumanizeChapterLayout(text.replace('淡淡地笑了笑', '只是笑了一下')),
  },
})
if (!continuationOut.configured || !continuationOut.ok) {
  throw new Error('continuation Zhuque loop must complete with mocked deps')
}
if (!continuationSpans.some(s => s.text.includes('淡淡地笑了笑'))) {
  throw new Error('next-click rewrite must continue with the previously remaining segments')
}

// —— 模型限流/余额不足应触发自动切换其他文本模型 ——
if (!isTextProviderFallbackError(new Error('User API Key Rate limit exceeded. Reduce request frequency or upgrade your plan.'))) {
  throw new Error('kimi rate limit error must trigger text model fallback')
}
if (!isTextProviderFallbackError(new Error('429 Too Many Requests'))) {
  throw new Error('429 error must trigger text model fallback')
}
if (!isTextProviderFallbackError(new Error('Insufficient quota for this API key'))) {
  throw new Error('quota error must trigger text model fallback')
}
if (isTextProviderFallbackError(new Error('Invalid request body: messages is required'))) {
  throw new Error('normal 400 parameter error must not trigger model fallback')
}

console.log('verify-chapter-manual-humanize OK')
