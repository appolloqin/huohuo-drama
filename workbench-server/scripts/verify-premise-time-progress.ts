/**
 * 梗概时间绑定进度：摘录与合同（题材无关；不做历史欠账一次补齐）
 * Run: npx tsx scripts/verify-premise-time-progress.ts
 */
import {
  extractPremiseTimeProgressClauses,
  buildOutlinePremiseTimeProgressContract,
  buildOutlinePremiseGoverningContract,
  buildOutlineLockedPriorContinuityContract,
  premiseForOutlinePrompt,
} from '../src/agents/novel-defaults.js'

const premise = `魂穿第一天凡血觉醒。可这空间有个邪门之处：每过一日，修为提升一个修炼境界。王血前，血脉便自行淬洗一阶，凡血转灵血，灵血跃玄血，一日一境，王血后需要达到相应条件才能升级血脉。读者追的是打脸。`

const clauses = extractPremiseTimeProgressClauses(premise)
if (!clauses.includes('每过一日') || !clauses.includes('一日一境')) {
  throw new Error(`expected time-progress clauses, got:\n${clauses}`)
}

const contract = buildOutlinePremiseTimeProgressContract(premise)
if (!contract.includes('时间进度合同') || !contract.includes('【梗概进度规则摘录】')) {
  throw new Error(`contract missing blocks:\n${contract}`)
}
if (!contract.includes('每过一日')) {
  throw new Error('contract must embed extracted clauses')
}
if (/欠账|补齐到规则应有|须按日历补齐/.test(contract)) {
  throw new Error(`must not force bulk arrears catch-up:\n${contract}`)
}
if (!contract.includes('正常向前') || !contract.includes('一次跳过多档')) {
  throw new Error(`must require incremental forward progress:\n${contract}`)
}

const empty = buildOutlinePremiseTimeProgressContract('都市里两个 intern 抢 quota，没有按日升级。')
if (empty) throw new Error(`expected empty contract without time rule, got:\n${empty}`)

const gov = buildOutlinePremiseGoverningContract(premise)
if (!gov.includes('时间进度合同')) {
  throw new Error('governing must include time-progress when premise has it')
}

const cont = buildOutlineLockedPriorContinuityContract(9)
if (!cont.includes('正常向前') || !cont.includes('更早章重生成')) {
  throw new Error(`continuity must be forward-from-locked, not bulk catch-up:\n${cont}`)
}
if (/欠账|补齐到规则/.test(cont)) {
  throw new Error(`continuity must not force arrears fill:\n${cont}`)
}

const long = `${'前戏。'.repeat(800)}每过一日解锁一阶权限。后戏。${'尾。'.repeat(200)}`
const sliced = premiseForOutlinePrompt(long, 600)
if (!sliced.includes('每过一日解锁一阶权限')) {
  throw new Error(`truncate must keep time-progress clause:\n${sliced}`)
}

console.log('verify-premise-time-progress OK')
