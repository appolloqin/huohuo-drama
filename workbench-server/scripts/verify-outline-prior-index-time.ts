/**
 * 局部重生成索引须带【本章时间】与【信息增量】摘要，避免情节句另起日历、已立事实当新揭晓
 * Run: npx tsx scripts/verify-outline-prior-index-time.ts
 */
import {
  extractOutlinePriorChapterIndex,
  extractOutlineSeamTimeAnchor,
} from '../src/services/novel/novel-outline-drama-fields.js'

const sample = `【分章概要】
第4章：二叔通匪
【本章时间】穿越第四日
【局面变化】通匪败露
【信息增量】主条：通匪名单落袋

第5章：黑风寨夜袭
【本章时间】穿越第五日戌时
【局面变化】夜袭击退
【信息增量】主条：筒车图纸到手

第11章：筒车引水
【本章时间】穿越第十一日
【局面变化】引水成功
【信息增量】主条：灌渠贯通
`

const index = extractOutlinePriorChapterIndex(sample, 11)
if (!index.includes('第4章｜二叔通匪｜穿越第四日｜通匪败露｜主条：通匪名单落袋')) {
  throw new Error(`index must include time+infoDelta for ch4:\n${index}`)
}
if (!index.includes('第5章｜黑风寨夜袭｜穿越第五日戌时｜夜袭击退｜主条：筒车图纸到手')) {
  throw new Error(`index must include time+infoDelta for ch5:\n${index}`)
}
if (index.includes('第11章')) {
  throw new Error('index must stop before fromChapter')
}
// 缺时间栏的旧格式不得再出现
if (/第5章｜黑风寨夜袭｜夜袭击退(?:\||$)/.test(index)) {
  throw new Error('must not use old title｜stakes-only format')
}

const noDelta = `【分章概要】
第2章：试水
【本章时间】次日
【局面变化】试水失败
`
const idx2 = extractOutlinePriorChapterIndex(noDelta, 3)
if (!idx2.includes('｜（无信息增量）')) {
  throw new Error(`missing infoDelta placeholder:\n${idx2}`)
}

const seam = extractOutlineSeamTimeAnchor(sample, 11)
if (seam !== '穿越第五日戌时') {
  throw new Error(`seam time expected 穿越第五日戌时, got ${JSON.stringify(seam)}`)
}

const emptySeam = extractOutlineSeamTimeAnchor(sample, 1)
if (emptySeam) throw new Error('from=1 has no seam')

console.log('verify-outline-prior-index-time OK')
