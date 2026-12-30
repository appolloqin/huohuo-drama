/**
 * 手动去AI味通用病窗定位与病窗重写验收：
 * npx tsx scripts/verify-humanize-risk-windows.ts
 */
import {
  assessHumanizeWindowRisk,
  buildHumanizeSegmentPlan,
  describeHumanizeRiskReasons,
} from '../src/common/novel/novel-humanize-risk.js'
import {
  checkHumanizeSegmentRewrite,
  diagnoseStructuralSegmentRewrite,
  isHumanizeRewriteUsable,
  parseLabeledParagraphPatches,
  parseLabeledSegmentRewrite,
} from '../src/services/novel/novel-chapter-ai-humanize-hook.js'
import {
  buildManualFullRewriteUser,
  buildManualParagraphRepairUser,
  buildManualSegmentRewriteUser,
} from '../src/services/ai/ai-dehumanizer.js'

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg)
}

const source = [
  '“少给我扣帽子。这三百精兵哪来的？”',
  '秦默把牌面一翻，“昨天三百，今天三百，明早卯时照旧。”',
  '秦默走下台阶，喝了声列阵：“前排架盾，后排出刀，盾沿挨死，别露缝。”他走到排尾，低头看了看令牌：“劈。”',
  '秦默抬手：“左右两翼，轮换。”',
  '队列里只剩甲片相碰的声响，一下接一下，踩在同一个拍子上。',
  '‘命令来了就执行，命令收住便停，喊一声动一下，多一下都不带的，眼前这批省事，省得让人心里发毛。’',
].join('\n')

// —— 结构风险扫描：口令排比 + 总结式心理窗必须高分，普通叙事/对白窗不得误报 ——
const risk = assessHumanizeWindowRisk(source.replace(/\s+/g, ''))
assert(risk.score >= 7, `risk window must score high, got ${risk.score}`)
assert(risk.reasons.some(r => r.startsWith('short_clause')), 'must flag dense short clauses')
assert(risk.reasons.some(r => r.startsWith('equal_clause')), 'must flag parallel equal-length clauses')
assert(risk.reasons.some(r => r.startsWith('summary_monologue')), 'must flag summary monologue')

const healthy = '有人问起这桩旧事怎么处理，管事把账册合上放到案角，回了一句：“这一桩按老规矩办，等东家回来再当面核对。”'.repeat(2)
assert(assessHumanizeWindowRisk(healthy).score === 0, 'healthy narration must not be flagged')

const hints = describeHumanizeRiskReasons(risk.reasons)
assert(hints.length >= 3, 'risk reasons must map to concrete rewrite hints')
assert(hints.join('').includes('排比') && hints.join('').includes('心理'), 'hints must target parallel + monologue')

// —— 病窗整窗换结构验收 ——
const goodRewrite = [
  '“扣帽子？这三百精兵从哪儿弄来的？”',
  '秦默翻过牌面说：“昨天三百，今天还是三百，明早照旧。”',
  '秦默走下台阶喝了声列阵：“前一排并盾，后排的刀从盾缝里递出去。”他绕到排尾低头看了眼令牌，喊道：“劈！”',
  '秦默抬手：“左翼换，右翼跟。”',
  '甲片碰甲片的声响一下接一下，踩在同一个拍子上，一直没停。',
  '‘喊一声他们动一下，不喊就杵着，秦默盯着那排刀背，手指在令牌边上敲了两下，没吭声，半天都没动。’',
].join('\n')
const good = checkHumanizeSegmentRewrite({ rewritten: goodRewrite, source, structural: true })
assert(good.ok, `structural rewrite must pass natural-length check: ${JSON.stringify(good)}`)
if (good.ok) {
  const srcFlatLen = source.replace(/\s+/g, '').length
  assert(Math.abs(good.flatDelta) <= Math.round(srcFlatLen * 0.15), 'structural rewrite must stay in the natural length range (~85%~115%)')
  assert(good.riskAfter < good.riskBefore, 'structural rewrite must lower structural risk')
}

const similar = checkHumanizeSegmentRewrite({
  rewritten: source.replace('三百', '五百'),
  source,
  structural: true,
})
assert(!similar.ok && similar.reason.startsWith('too_similar'), `near-copy must be rejected: ${JSON.stringify(similar)}`)

const randomWords = '“这破事我懒得听。”他蹲下去磕了磕靴底，把土拍掉，又站起来拍了拍手。'.repeat(6)
const noRiskFix = checkHumanizeSegmentRewrite({ rewritten: randomWords, source, structural: true })
assert(!noRiskFix.ok, 'rewrite that drifts length or leaves risk must be rejected')

const tooLong = checkHumanizeSegmentRewrite({
  rewritten: goodRewrite + '\n' + '又补了一句不疼不痒的话，还多说了两句没人听得进去的长篇大论。'.repeat(8),
  source,
  structural: true,
})
assert(!tooLong.ok, 'extreme length drift must still be rejected')

// —— 生成期控制：逐段参考区间 + 段号输出 + 定向指令 ——
const plan = buildHumanizeSegmentPlan(source)
assert(plan.paragraphCount === 6, `plan must split into 6 paragraphs, got ${plan.paragraphCount}`)
assert(
  plan.paragraphs.every(p => p.minChars < p.sourceChars && p.maxChars > p.sourceChars),
  'every paragraph budget must be a natural range around source length (not exact lock)',
)
assert(plan.minChars < plan.sourceChars && plan.maxChars > plan.sourceChars, 'segment total budget must be a natural range')
assert(plan.paragraphs[2]!.hints.some(h => h.includes('排比')), 'parallel paragraph must carry targeted hint')
assert(plan.paragraphs[5]!.hints.some(h => h.includes('心理')), 'monologue paragraph must carry targeted hint')

const parsedLabeled = parseLabeledSegmentRewrite(
  goodRewrite.split('\n').map((line, i) => `@${i + 1} ${line}`).join('\n'),
  6,
)
assert(parsedLabeled.ok && parsedLabeled.labeled && parsedLabeled.paragraphs.length === 6, 'labeled rewrite must parse')
assert(parsedLabeled.ok && parsedLabeled.paragraphs[0] === goodRewrite.split('\n')[0], 'labeled rewrite must keep paragraph text')
const parsedFallback = parseLabeledSegmentRewrite(goodRewrite, 6)
assert(parsedFallback.ok && !parsedFallback.labeled, 'unlabeled output with exact line count may fall back')
const parsedMissing = parseLabeledSegmentRewrite('@1 只有一段', 6)
assert(!parsedMissing.ok, 'missing labels must be rejected')
const parsedPatches = parseLabeledParagraphPatches('@2 修好的第二段\n@5 修好的第五段', 6)
assert(parsedPatches.ok && parsedPatches.patches.length === 2 && parsedPatches.patches[0]!.index === 2, 'partial repair patches must parse')

const diagGood = diagnoseStructuralSegmentRewrite({ source, paragraphs: goodRewrite.split('\n') })
assert(diagGood.ok, `good structural rewrite must pass per-paragraph diagnosis: ${diagGood.feedbackText}`)
const diagSimilar = diagnoseStructuralSegmentRewrite({
  source,
  paragraphs: source.replace('三百', '五百').split('\n'),
})
assert(!diagSimilar.ok && diagSimilar.issues.some(i => i.index != null), 'near-copy must produce paragraph-targeted issues')
const diagNatural = diagnoseStructuralSegmentRewrite({
  source,
  paragraphs: [...goodRewrite.split('\n').slice(0, -1), `院里的风停了，${goodRewrite.split('\n').at(-1)!}`],
})
assert(diagNatural.ok, `moderate per-paragraph length variation must not be rejected: ${diagNatural.feedbackText}`)
const diagRunaway = diagnoseStructuralSegmentRewrite({
  source,
  paragraphs: [...goodRewrite.split('\n').slice(0, -1), `${goodRewrite.split('\n').at(-1)!}${'又补了一句不疼不痒的话，还多说了两句没人听得进去的长篇大论。'.repeat(8)}`],
})
assert(
  !diagRunaway.ok && diagRunaway.issues.some(i => /^total_length_ratio:/.test(i.reason)),
  'extreme whole-window length drift must still be flagged',
)

const prompt = buildManualSegmentRewriteUser(source, {
  before: '前文一句。',
  after: '后文一句。',
  structural: true,
  hints,
  feedback: '第3段太长，合并成两句',
})
assert(prompt.includes('病窗整窗换结构'), 'structural prompt must announce structural rewrite')
assert(prompt.includes(source), 'structural prompt must include the segment')
assert(prompt.includes(`${plan.minChars}~${plan.maxChars} 字`) && prompt.includes('约 85%~115%'), 'structural prompt must carry natural total length range')
assert(!prompt.includes('必须一字不差') && !prompt.includes('必须恰好'), 'structural prompt must not lock exact character count')
assert(
  prompt.includes(`原文约 ${plan.paragraphs[0]!.sourceChars} 字 → 建议 ${plan.paragraphs[0]!.minChars}~${plan.paragraphs[0]!.maxChars} 字`),
  'structural prompt must carry per-paragraph natural ranges',
)
assert(prompt.includes('逐段改写指令'), 'structural prompt must carry per-paragraph directives')
assert(prompt.includes('病理结构必须整块拆掉'), 'structural prompt must target AI structural pathology')
assert(prompt.includes('@段号') || prompt.includes('@1 '), 'structural prompt must fix labeled output format')
assert(prompt.includes('连续 8 个汉字'), 'structural prompt must forbid copying 8+ consecutive chars')
assert(prompt.includes(plan.paragraphs[2]!.hints.join('；')), 'structural prompt must carry paragraph-level hints')
assert(prompt.includes('逐条消除'), 'structural prompt must carry risk hints')
assert(prompt.includes('上一次改写的具体问题'), 'structural prompt must carry retry feedback')
assert(prompt.includes('【前文参考') && prompt.includes('【后文参考'), 'structural prompt must keep context')

const repairPrompt = buildManualParagraphRepairUser({
  candidate: goodRewrite,
  targets: [{
    index: 2,
    sourceParagraph: source.split('\n')[2]!,
    candidateParagraph: goodRewrite.split('\n')[2]!,
    minChars: 30,
    maxChars: 36,
    hints: plan.paragraphs[2]!.hints,
    issue: '本段写长了',
    feedback: '压到 30~36 字',
  }],
  before: '前文一句。',
  after: '后文一句。',
})
assert(repairPrompt.includes('@段号') && repairPrompt.includes('第3段'), 'repair prompt must target exact paragraph labels')
assert(repairPrompt.includes('上一版第3段') && repairPrompt.includes('原文第3段'), 'repair prompt must show source/current paragraph')
assert(repairPrompt.includes('本段写长了'), 'repair prompt must explain the failing requirement')

// —— 不得把旁白编成新对白（第五章实测：旁白段被强制「改成对白」后出现原文没有的假台词） ——
const narrationOnly = '赵铁柱蹲在旁边，旧甲洗得发白，铁枪靠在腿边，他捏块粗布顺着枪杆来回蹭。'
const fabricated = '赵铁柱蹲在旁边，低声道：“少爷，我这条命是你爹给的。”'
const invented = diagnoseStructuralSegmentRewrite({ source: narrationOnly, paragraphs: [fabricated] })
assert(
  !invented.ok && invented.issues.some(i => i.reason === 'invented_dialogue'),
  'narration paragraph must not be rewritten into new dialogue',
)
const inventedSeg = checkHumanizeSegmentRewrite({ rewritten: fabricated, source: narrationOnly, structural: true })
assert(
  !inventedSeg.ok && inventedSeg.reason.startsWith('segment:invented_dialogue'),
  'segment rewrite must reject dialogue invented from a quote-free source',
)
assert(
  !isHumanizeRewriteUsable('他低声道：“新加的台词。”', '他蹲在墙角擦枪。').ok,
  'usable guard must reject dialogue invented from a quote-free source',
)
const narrationSegmentPrompt = buildManualSegmentRewriteUser(narrationOnly, { structural: true })
assert(narrationSegmentPrompt.includes('严禁新增原文没有的对白'), 'segment prompt must ban invented dialogue')
assert(!narrationSegmentPrompt.includes('改成对白或半截对白'), 'narration directive must not push narration into invented dialogue')
const fullPromptGuard = buildManualFullRewriteUser('正'.repeat(3200))
assert(fullPromptGuard.includes('严禁新增原文没有的对白'), 'full prompt must ban invented dialogue')
assert(fullPromptGuard.includes('不得复述第二遍'), 'full prompt must ban repeated dialogue/info')
assert(describeHumanizeRiskReasons(['narration_wall:0.00']).join('').includes('不得把旁白改写成原文没有的新台词'), 'narration_wall hint must not force invented dialogue')

// —— 原文自带单引号旧伤时，不得把所有候选稿一律拒收（按相对新增判定） ——
const preInjured = '‘这话对。\n接下来说。' + '有人问起这桩旧事怎么处理，管事把账册合上放到案角。'.repeat(8)
assert(isHumanizeRewriteUsable(preInjured + '补一句。', preInjured).ok, 'pre-existing inner-quote issue must not reject clean candidate')
assert(!isHumanizeRewriteUsable(preInjured + '\n‘没闭合。', preInjured).ok, 'new inner-quote issue must still be rejected')

console.log('verify-humanize-risk-windows OK')
