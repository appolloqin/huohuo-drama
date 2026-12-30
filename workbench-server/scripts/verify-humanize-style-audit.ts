/**
 * 去 AI 味「显著问题」优先级审计冒烟（不调 LLM）
 * 验证：①高频词→②句式/排比/套话→③比喻→④破折号/排版→⑤重复 的定位与阻塞判定，
 * 以及提示词里的优先级/问题定位清单注入与片段验收拦截。
 */
import assert from 'node:assert/strict'
import {
  auditHumanizeStyle,
  formatHumanizeStyleChecklist,
} from '../src/common/novel/novel-humanize-style-audit.js'
import {
  checkHumanizeSegmentRewrite,
} from '../src/services/novel/novel-chapter-ai-humanize-hook.js'
import {
  buildManualFullRewriteUser,
  buildManualSegmentRewriteUser,
} from '../src/services/ai/ai-dehumanizer.js'
import { AI_DEHUMANIZER_MANUAL_FULL_REWRITE_PROMPT } from '../src/agents/ai-dehumanizer-defaults.js'
import { FANQIE_DEAI_GUIDE } from '../src/agents/fanqie-craft-guide.js'

// —— 1. AI 高频词：旁白 Tier-1 未减少 → 阻塞；清掉后通过 ——
const t1Src = '他目光扫过众人，嘴角勾起一抹冷笑，低声道：“行了。”\n他深吸一口气，缓缓地说：“再等等。”'
const t1Same = auditHumanizeStyle({ candidate: t1Src, source: t1Src, scope: 'segment' })
assert(t1Same.blockingCount > 0, 'unchanged Tier-1 narration must be blocking')
assert(t1Same.issues.some(i => i.code === 'lexicon_t1' && i.blocking), 'must flag lexicon_t1')
assert(t1Same.issues.some(i => i.paragraphIndex === 0), 'must locate Tier-1 to paragraph 1')
const t1Fixed = '他扫了众人一眼，冷笑，声音压得很低：“行了。”\n他把气吸进胸口，说：“再等等。”'
const t1Ok = auditHumanizeStyle({ candidate: t1Fixed, source: t1Src, scope: 'segment' })
assert(!t1Ok.issues.some(i => i.code.startsWith('lexicon_t1') && i.blocking), 'cleaned Tier-1 should pass')
// 原文干净、改写却新增 Tier-1 → 必报
const t1New = auditHumanizeStyle({
  candidate: '他目光扫过门口，低声道：“走。”',
  source: '他看了一眼门口，说：“走。”',
  scope: 'segment',
})
assert(t1New.issues.some(i => i.code === 'lexicon_t1' && i.blocking), 'newly introduced Tier-1 must be blocking')

// —— 2. 破折号：>1 阻塞，1 处允许 ——
const dashBad = auditHumanizeStyle({
  candidate: '他推开门——看了一眼——没吭声，转身就走。',
  source: '他推开门，看了一眼屋里，没吭声，转身就走。',
  scope: 'segment',
})
assert(dashBad.issues.some(i => i.code === 'dash_limit' && i.blocking), 'multiple dashes must be blocking')
const dashOk = auditHumanizeStyle({
  candidate: '他推开门——看了一眼，没吭声，转身就走。',
  source: '他推开门，看了一眼屋里，没吭声，转身就走。',
  scope: 'segment',
})
assert(!dashOk.issues.some(i => i.code === 'dash_limit'), 'single dash allowed')

// —— 3. 比喻：片段 ≤1、全章 ≤2 ——
const simileSeg = auditHumanizeStyle({
  candidate: '他跑得像风一样，脸色白得好像纸，屋里仿佛没人似的。',
  source: '他跑出去，屋里没人说话。',
  scope: 'segment',
})
assert(simileSeg.issues.some(i => i.code === 'simile' && i.blocking), 'segment simile over limit must block')
const simileChapter3 = auditHumanizeStyle({
  candidate: '他好像很累。\n她仿佛知道。\n风如同刀子。'.replace(/他好像很累/, '他累得好像要倒'),
  source: '他累。她早知道。风很冷。',
  scope: 'chapter',
})
assert(
  simileChapter3.issues.filter(i => i.code === 'simile').length >= 1,
  'chapter with 3 narration similes must report simile',
)

// —— 4. 排比/等长同词头短口令 ——
const parallel = auditHumanizeStyle({
  candidate: '他抬手，他转身，他开口。\n门外风正紧。',
  source: '他把手抬起来，又转了个身，最后才张嘴说话。\n门外风大。',
  scope: 'segment',
})
assert(parallel.issues.some(i => i.code.startsWith('parallel:') && i.blocking), 'same-head run of 3 must be blocking')

// —— 5. 重复表达：原文只说一次，改写复述两遍 → 阻塞 ——
const repeatSrc = '他把门推开，回头看了一眼屋里的人。'
const repeatBad = auditHumanizeStyle({
  candidate: `${repeatSrc}${repeatSrc}`,
  source: repeatSrc,
  scope: 'segment',
})
assert(repeatBad.issues.some(i => i.code === 'repeat_sentence' && i.blocking), 'new sentence repetition must be blocking')
assert(
  !auditHumanizeStyle({ candidate: repeatSrc, source: repeatSrc, scope: 'segment' }).issues
    .some(i => i.code === 'repeat_sentence'),
  'source-carried repetition must not be flagged when not increased',
)

// —— 6. 定位清单：按 ①→②→③→④→⑤ 输出，且先列高频词 ——
const checklist = formatHumanizeStyleChecklist(
  '他嘴角勾起一抹冷笑，目光扫过众人，好像在等人。\n他抬手——又放下。\n他抬手——又放下。',
  'segment',
).join('\n')
assert(checklist.includes('【显著问题定位'), 'checklist header')
assert(checklist.includes('① AI 高频词'), 'checklist must list lexicon first')
assert(checklist.indexOf('① AI 高频词') < checklist.indexOf('④ 破折号'), 'priority order lexicon before dash')

// —— 7. 提示词注入：优先级 + 问题定位 + 反馈回填 ——
const fullUser = buildManualFullRewriteUser(t1Src, null, { feedback: '- 清掉「目光」' })
assert(fullUser.includes('改造优先级'), 'full user prompt must state priority order')
assert(fullUser.includes('【显著问题定位'), 'full user prompt must inject checklist')
assert(fullUser.includes('【上一版仍存在的问题'), 'full user prompt must carry style feedback')
assert(fullUser.includes('【AI高频词与约240字窗口预扫'), 'keep existing lexicon pre-scan section')
const segUser = buildManualSegmentRewriteUser(t1Src, { structural: false })
assert(segUser.includes('改造优先级'), 'segment user prompt must state priority order')
assert(segUser.includes('【显著问题定位'), 'segment user prompt must inject checklist')
const structUser = buildManualSegmentRewriteUser(t1Src, { structural: true })
assert(structUser.includes('改造优先级'), 'structural segment prompt must state priority order')
assert(structUser.includes('【显著问题定位'), 'structural segment prompt must inject checklist')
assert(AI_DEHUMANIZER_MANUAL_FULL_REWRITE_PROMPT.includes('改造顺序'), 'full system prompt must state priority order')
assert(FANQIE_DEAI_GUIDE.includes('改写优先级'), 'guide must state priority order')

// —— 8. 片段验收：破折号超标被 style: 拦截（其他条件均满足）——
const gateSrc = '他推开门，看了一眼屋里，没吭声，转身就走。'
const gateBad = '他推开门——看了一眼——没吭声，转身就走。'
const gate = checkHumanizeSegmentRewrite({ rewritten: gateBad, source: gateSrc, structural: false })
assert(!gate.ok && gate.reason === 'style:dash_limit', `expected style:dash_limit, got ${gate.ok ? 'ok' : gate.reason}`)
const gateGood = '他推开门，看了一眼屋里。没吭声，转身就走。'
const gateOk = checkHumanizeSegmentRewrite({ rewritten: gateGood, source: gateSrc, structural: false })
assert(gateOk.ok, 'clean rewrite with natural short pause should pass')

console.log('verify-humanize-style-audit OK')
