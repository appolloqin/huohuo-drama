/**
 * 平台窗口模拟 + AI 高频词三级表 + 去 AI 味闭环接线冒烟（不调 LLM）
 * npx tsx scripts/verify-ai-platform-window.ts
 */
import fs from 'fs'
import path from 'path'
import {
  PLATFORM_WINDOW_CHARS,
  PLATFORM_WINDOW_SUSPECTED_THRESHOLD,
  buildPlatformWindowReport,
  splitPlatformWindows,
} from '../src/common/novel/ai-detect-window.js'
import {
  evaluateAiLexiconRisk,
  formatAiLexiconRewriteHints,
  scanAiLexicon,
  scanAiLexiconWindow,
} from '../src/common/novel/ai-lexicon.js'
import { scanNovelAiPatterns } from '../src/common/novel/novel-ai-pattern-scan.js'
import { shouldAcceptHumanizePass } from '../src/services/novel/novel-chapter-ai-humanize-hook.js'
import {
  buildZhuqueBlockProbe,
  decodeZhuqueBlocks,
  decodeZhuqueBlockConfs,
  isZhuqueBlockProbeAcceptable,
  parseZhuqueBlockProbeConfs,
  selectZhuqueBlockTargets,
} from '../src/common/novel/zhuque-block.js'
import { buildExcerptFirstHumanizeUser, buildManualFullRewriteUser } from '../src/services/ai/ai-dehumanizer.js'
import { AI_DEHUMANIZER_MANUAL_FULL_REWRITE_PROMPT } from '../src/agents/ai-dehumanizer-defaults.js'

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg)
}

// —— 1. 窗口切分：约 260 原始字符句末闭窗，保留原始字符（含缩进与换行）——
assert(PLATFORM_WINDOW_CHARS === 260, 'window chars must be 260 raw chars')
assert(PLATFORM_WINDOW_SUSPECTED_THRESHOLD === 0.5, 'threshold must be 0.5')

const sentence = '这一段故意写得很长用来测试窗口切分规则是否按句末累计到约二百六十字。'
const para = `　　${sentence.repeat(9)}`
const chapter = [para, para, para].join('\n')
const windows = splitPlatformWindows(chapter)
assert(windows.length >= 2, `expected multi windows, got ${windows.length}`)
for (const w of windows.slice(0, -1)) {
  assert(w.raw_chars >= 260 && w.raw_chars < 260 + 40, `window raw_chars unexpected: ${w.raw_chars}`)
  assert(w.raw_chars >= w.flat_len, 'raw_chars must include indentation/newlines')
  assert(w.text.length > 0 && w.flat_text.length > 0, 'window text missing')
}
assert(windows[windows.length - 1]!.tail === true, 'last window should be tail')
const totalRaw = windows.reduce((a, w) => a + w.raw_chars, 0)
assert(totalRaw === chapter.length, `raw windows must tile chapter raw chars exactly: ${totalRaw}/${chapter.length}`)
// 去掉段首缩进后，同样的文字原始字符变少，切点不再与带缩进版本重合
const noIndentWindows = splitPlatformWindows(chapter.replace(/^[\u3000]+/gm, ''))
assert(
  noIndentWindows[0]!.char_end !== windows[0]!.char_end || noIndentWindows.length !== windows.length,
  'removing indentation must change raw window cut points',
)

// 句子末尾引号与省略号都作为句界
const quoted = splitPlatformWindows('“先别动。”他说完，转身就走。\n\n　　又过了很久……他终于停下。')
assert(quoted.length === 1 && quoted[0]!.flat_len > 10, 'quoted/ellipsis sentences should merge into one window')

// —— 2. conf > 0.50 严格判疑似；ai_score 只按原始字符加权 ——
const three = [
  { index: 0, char_start: 0, char_end: 100, raw_chars: 100, flat_len: 90, text: '', flat_text: '', tail: false },
  { index: 1, char_start: 100, char_end: 300, raw_chars: 200, flat_len: 180, text: '', flat_text: '', tail: false },
  { index: 2, char_start: 300, char_end: 360, raw_chars: 60, flat_len: 50, text: '', flat_text: '', tail: true },
]
const confs = [0.5, 0.5001, 0.49]
const report = buildPlatformWindowReport(three, (w) => confs[w.index]!)
assert(report.windows[0]!.label === 'human', 'conf == 0.50 must be human (strict > threshold)')
assert(report.windows[1]!.label === 'suspected_ai', 'conf > 0.50 must be suspected_ai')
assert(report.windows[2]!.label === 'human', 'conf < 0.50 must be human')
assert(report.suspected_windows === 1, 'exactly one suspected window')
assert(report.suspected_raw_chars === 200, 'suspected raw chars weighted')
assert(report.total_raw_chars === 360, 'total raw chars')
assert(Math.abs(report.ai_score - 55.56) < 0.001, `ai_score formula wrong: ${report.ai_score}`)
assert(Math.abs(report.human_score - 44.44) < 0.001, `human_score formula wrong: ${report.human_score}`)

// —— 3. AI 高频词三级表：最长优先匹配 + 旁白限定 + 窗口风险 ——
const lexSrc = '他嘴角勾起一抹笑，眼中闪过一丝精光。仿佛如有神助。“嘴角勾起，好家伙！”'
const lexNarr = scanAiLexicon(lexSrc, { narrationOnly: true })
assert(
  lexNarr.hits.some((h) => h.word.startsWith('嘴角勾起') && h.tier === 1),
  'longest match should pick a 嘴角勾起 derived entry',
)
assert(
  !lexNarr.hits.some((h) => h.word === '嘴角'),
  'longest-match-first must not also count the shorter 嘴角 entry at the same position',
)
assert(
  lexNarr.hits.filter((h) => h.index === 1).length === 1,
  'must not double count derived entries at the same position',
)
assert(
  !lexNarr.hits.some((h) => h.index === lexSrc.indexOf('嘴角勾起，')),
  'dialogue Tier-1 hit should be excluded in narrationOnly mode',
)
assert(scanAiLexiconWindow('顿时一愣，立刻回头，显然没想到，似乎早就知道。').t2 >= 4, 'tier2 cluster count')
assert(evaluateAiLexiconRisk(2, 0) === 'HIGH', 'risk HIGH on t1>=2')
assert(evaluateAiLexiconRisk(1, 4) === 'HIGH', 'risk HIGH on t1>=1 && t1+t2>=5')
assert(evaluateAiLexiconRisk(1, 0) === 'MID', 'risk MID on t1>=1')
assert(evaluateAiLexiconRisk(0, 4) === 'MID', 'risk MID on t1+t2>=4')
assert(evaluateAiLexiconRisk(0, 1) === 'LOW', 'risk LOW')

const patternScan = scanNovelAiPatterns('他嘴角勾起一抹冷笑，眼中闪过一丝寒光。仿佛一切尽在掌握。')
assert(
  patternScan.findings.some((f) => f.class === 'ai_lexicon_tier1'),
  'pattern scan should surface Tier-1 lexicon hits',
)
assert(patternScan.blocking_count === 0, 'lexicon findings must stay advisory (no new blocking noise)')
const t2ClusterText = `${'他顿时一愣，立刻回头，显然早就知道，似乎并不意外。'.repeat(8)}`
const clusterScan = scanNovelAiPatterns(t2ClusterText)
assert(
  clusterScan.findings.some((f) => f.class === 'ai_lexicon_tier2_cluster'),
  'pattern scan should surface Tier-2 cluster per ~240-char window',
)

// —— 4. 预扫提示注入手动整章重写与手动 prompt ——
const manualUser = buildManualFullRewriteUser('　　' + lexSrc.repeat(40))
assert(manualUser.includes('【AI高频词与约240字窗口预扫'), 'manual user prompt should carry lexicon pre-scan')
assert(manualUser.includes('Tier-1'), 'manual user prompt should mention Tier-1')
assert(/约 \d+ 字窗口预扫/.test(manualUser), 'manual user prompt should carry window scan summary')
assert(AI_DEHUMANIZER_MANUAL_FULL_REWRITE_PROMPT.includes('240 字窗口'), 'manual system prompt should mention 240-char windows')
assert(AI_DEHUMANIZER_MANUAL_FULL_REWRITE_PROMPT.includes('Tier-1'), 'manual system prompt should mention Tier-1 lexicon')
assert(formatAiLexiconRewriteHints('平淡无奇的一句话。').length >= 1, 'lexicon hints always return at least summary')

// —— 5. 窗口模拟注入自动精修提示 + 采纳门支持窗口分下降 ——
const excerptPrompt = buildExcerptFirstHumanizeUser('　　' + lexSrc.repeat(30), {
  probability: 60,
  window_report: {
    window_chars: 260,
    threshold: 0.5,
    ai_score: 40,
    human_score: 60,
    suspected_windows: 1,
    windows: [
      { index: 0, conf: 0.72, label: 'suspected_ai', raw_chars: 260, text: '整窗需要换结构的正文'.repeat(10) },
      { index: 1, conf: 0.21, label: 'human', raw_chars: 260, text: '通过窗逐字保留' },
    ],
  },
})
assert(excerptPrompt.includes('平台窗口模拟'), 'excerpt prompt should carry platform window report')
assert(excerptPrompt.includes('通过窗逐字保留'), 'excerpt prompt should lock passing windows')
assert(excerptPrompt.includes('platform_window_conf_72'), 'suspected window should be listed as must-rewrite item')
assert(excerptPrompt.includes('260 字/窗'), 'excerpt prompt should describe 260 raw-char windows')

assert(
  shouldAcceptHumanizePass(60, 60, { beforeWindowAiScore: 40, afterWindowAiScore: 12 }),
  'window ai_score drop should accept rewrite',
)
assert(
  !shouldAcceptHumanizePass(60, 65, { beforeWindowAiScore: 40, afterWindowAiScore: 40 }),
  'flat window score with higher probability must still reject',
)

// —— 5.5 邻块平均模型：块解码 / 热块目标窗 / 2~3 窗块探针（c52→c59 实测数字）——
const c52Confs = [0.5764, 0.4675, 0.4276, 0.6267, 0.5015, 0.4655, 0.4406, 0.4317, 0.4817, 0.2963]
const c52Segments = c52Confs.map((conf, i) => ({
  conf,
  position: [i * 260, (i + 1) * 260] as [number, number],
}))
const c52Decoded = decodeZhuqueBlocks(c52Segments)
assert(c52Decoded.ok, `c52 segments must decode: ${c52Decoded.reason}`)
assert(c52Decoded.residual <= 0.0002, `c52 residual too large: ${c52Decoded.residual}`)
const c52ExpectedBlocks = [0.5764, 0.3586, 0.4966, 0.7568, 0.2462, 0.6848, 0.1964, 0.667, 0.2964]
assert(c52Decoded.blocks.length === c52ExpectedBlocks.length, 'c52 block count must be N-1')
assert(
  c52Decoded.blocks.every((b, i) => Math.abs(b.conf - c52ExpectedBlocks[i]!) <= 0.0002),
  `c52 decoded blocks mismatch: ${c52Decoded.blocks.map(b => b.conf).join(',')}`,
)
const c52Plan = selectZhuqueBlockTargets(c52Decoded, { blockThreshold: 0.45, maxWindows: 4 })
assert(c52Plan.consistent, 'c52 block plan must be consistent')
assert(c52Plan.suspectedWindows.join(',') === '0,3,4', `c52 suspected windows mismatch: ${c52Plan.suspectedWindows}`)
assert(
  c52Plan.hotBlocks.map(b => b.index).join(',') === '0,2,3',
  `c52 hot blocks mismatch: ${c52Plan.hotBlocks.map(b => b.index).join(',')}`,
)
assert(
  c52Plan.targets.map(t => t.windowIndex).join(',') === '0,3',
  `c52 target windows must be W1+W4 (covers hot blocks with minimal edits), got ${c52Plan.targets.map(t => t.windowIndex).join(',')}`,
)
assert(
  c52Plan.latentHotBlocks.map(b => b.index).join(',') === '5,7',
  `c52 latent hot blocks must be B6/B8: ${c52Plan.latentHotBlocks.map(b => b.index).join(',')}`,
)
// 相邻块平均公式自洽：p2=(b1+b2)/2
assert(
  Math.abs((c52Decoded.blocks[0]!.conf + c52Decoded.blocks[1]!.conf) / 2 - c52Decoded.windowConfs[1]!) <= 0.0002,
  'window conf must equal average of adjacent blocks',
)
const mergedDecode = decodeZhuqueBlocks([
  { conf: 0.3, position: [0, 100] },
  { conf: 0.3, position: [100, 200] },
  { conf: 0.4, position: [200, 300] },
])
assert(!mergedDecode.ok, 'inconsistent merged segments must fail block decode')
assert(decodeZhuqueBlockConfs([0.3, 0.3, 0.4]).ok === false, 'decodeZhuqueBlockConfs must reject residual')

const probeWindows = c52Confs.map((_, i) => ({ text: `窗${i + 1}`.padEnd(260, '字') }))
const probeW4 = buildZhuqueBlockProbe(probeWindows, 3, probeWindows[3]!.text)
assert(probeW4.ok && probeW4.probe.windowCount === 3, 'middle window probe must be 3 windows')
assert(probeW4.ok && probeW4.probe.coversBlocks.join(',') === '2,3', 'W4 probe must cover B3+B4')
assert(probeW4.ok && probeW4.probe.lengthMatched, 'equal-length replacement must be flagged lengthMatched')
const probeW4Check = parseZhuqueBlockProbeConfs([0.2919, 0.1657, 0.0396], 3)
assert(probeW4Check.ok, `c59 probe parse must succeed: ${probeW4Check.reason}`)
assert(
  Math.abs(probeW4Check.blockConfs[0]! - 0.2919) < 1e-6
  && Math.abs(probeW4Check.blockConfs[1]! - 0.0396) < 1e-6,
  '3-window probe must read b_left=p1, b_right=p3',
)
assert(
  isZhuqueBlockProbeAcceptable({ beforeBlockConfs: [0.4966, 0.7568], after: probeW4Check }).ok,
  'c59 probe must be accepted (B3 0.4966->0.2919, B4 0.7568->0.0396)',
)
assert(
  !isZhuqueBlockProbeAcceptable({
    beforeBlockConfs: [0.4966, 0.7568],
    after: parseZhuqueBlockProbeConfs([0.55, 0.55, 0.55], 3),
  }).ok,
  'probe with still-hot block must be rejected',
)
const edgeProbe = buildZhuqueBlockProbe(probeWindows, 0, probeWindows[0]!.text)
assert(edgeProbe.ok && edgeProbe.probe.windowCount === 2, 'first/last window probe must be 2 windows')
const edgeCheck = parseZhuqueBlockProbeConfs([0.4567, 0.4567], 2)
assert(edgeCheck.ok && edgeCheck.blockConfs[0] === 0.4567, '2-window probe must read single block from p1')
const changedLengthProbe = buildZhuqueBlockProbe(probeWindows, 3, probeWindows[3]!.text + '多写一段。')
assert(changedLengthProbe.ok && !changedLengthProbe.probe.lengthMatched, 'length change must be flagged')
// 首窗 2 窗探针 = 单变量精确测试：替换 W1 后探针必须是「新 W1' + 原 W2」，且只覆盖 B1
const edgeReplace = buildZhuqueBlockProbe(probeWindows, 0, '首窗候选'.padEnd(260, '文'))
assert(edgeReplace.ok && edgeReplace.probe.windowCount === 2 && edgeReplace.probe.coversBlocks.join(',') === '0', 'first-window probe covers only B1')
assert(edgeReplace.ok && edgeReplace.probe.text === '首窗候选'.padEnd(260, '文') + probeWindows[1]!.text, 'first-window probe must keep neighbor W2 verbatim')

// —— 5.6 c60（100.00% 人工）：全窗 human + 潜在热块原样保留，计划必须无目标窗（停手）——
const c60Confs = [0.3861, 0.3723, 0.3252, 0.1657, 0.1429, 0.4655, 0.4406, 0.4317, 0.4817, 0.2963]
const c60Segments = c60Confs.map((conf, i) => ({
  conf,
  position: [i * 260, (i + 1) * 260] as [number, number],
}))
const c60Decoded = decodeZhuqueBlocks(c60Segments)
assert(c60Decoded.ok, `c60 segments must decode: ${c60Decoded.reason}`)
assert(c60Decoded.residual <= 0.0002, `c60 residual too large: ${c60Decoded.residual}`)
assert(c60Decoded.windows.every(w => w.conf <= 0.5), 'c60 windows must all be human (100% human)')
const c60Plan = selectZhuqueBlockTargets(c60Decoded, { blockThreshold: 0.45, maxWindows: 4 })
assert(c60Plan.consistent, 'c60 block plan must be consistent')
assert(c60Plan.suspectedWindows.length === 0, 'c60 must have zero suspected windows (100% human)')
assert(c60Plan.hotBlocks.length === 0, 'c60 must have zero hot blocks adjacent to suspected windows')
assert(c60Plan.targets.length === 0, 'c60 all-human chapter must stop rewriting (no target windows)')
assert(
  c60Plan.latentHotBlocks.map(b => b.index).join(',') === '5,7',
  `c60 latent hot blocks must stay B6/B8 and be left untouched: ${c60Plan.latentHotBlocks.map(b => b.index).join(',')}`,
)

// —— 5.7 改写优先级：先改朱雀标为 AI（label=1）的段，再改疑似 AI（label=2）——
// 块分 b=[0.2,0.55,0.52,0.85] ⇒ 窗 conf=[0.2,0.375,0.535,0.685,0.85]，W5 为 AI 标签
const prioritySegments = [0.2, 0.375, 0.535, 0.685, 0.85].map((conf, i) => ({
  conf,
  position: [i * 260, (i + 1) * 260] as [number, number],
  label: i === 4 ? 1 : conf > 0.5 ? 2 : 0,
  label_name: i === 4 ? 'ai' : conf > 0.5 ? 'suspected_ai' : 'human',
}))
const priorityDecoded = decodeZhuqueBlocks(prioritySegments)
assert(priorityDecoded.ok, `priority segments must decode: ${priorityDecoded.reason}`)
assert(priorityDecoded.windows[4]?.labelName === 'ai', 'W5 must decode as AI-labeled window')
const priorityPlan = selectZhuqueBlockTargets(priorityDecoded, { blockThreshold: 0.45, maxWindows: 1 })
assert(priorityPlan.aiWindows.join(',') === '4', `aiWindows must list W5, got ${priorityPlan.aiWindows}`)
assert(
  priorityPlan.targets.map(t => t.windowIndex).join(',') === '4',
  `AI-labeled window must be rewritten before suspected ones, got ${priorityPlan.targets.map(t => t.windowIndex).join(',')}`,
)
assert(priorityPlan.targets[0]?.priority === 'ai', 'first target must carry ai priority')
const priorityPlanAll = selectZhuqueBlockTargets(priorityDecoded, { blockThreshold: 0.45, maxWindows: 4 })
assert(
  priorityPlanAll.targets.some(t => t.windowIndex === 4 && t.priority === 'ai'),
  `AI-labeled window must be included before suspected windows, got ${priorityPlanAll.targets.map(t => `${t.windowIndex}:${t.priority}`).join(',')}`,
)

// —— 6. 词表 JSON 与 docs 技能副本保持一致（防漂移）——
const docsJson = path.resolve(process.cwd(), '../docs/ai-rate-detect/scripts/ai-lexicon.json')
const srcJson = path.resolve(process.cwd(), 'src/common/novel/ai-lexicon.json')
if (fs.existsSync(docsJson)) {
  assert(
    fs.readFileSync(docsJson, 'utf8') === fs.readFileSync(srcJson, 'utf8'),
    'src/common/novel/ai-lexicon.json drifted from docs/ai-rate-detect/scripts/ai-lexicon.json',
  )
}

console.log('verify-ai-platform-window OK', {
  windows: windows.length,
  ai_score: report.ai_score,
  tierTotals: lexNarr.tierTotals,
  findings: patternScan.findings.length,
})
process.exit(0)
