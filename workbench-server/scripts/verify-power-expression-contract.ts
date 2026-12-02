/**
 * 大纲力量表述合同：命名小阶 vs 层/重（题材无关）
 * Run: npx tsx scripts/verify-power-expression-contract.ts
 */
import {
  buildOutlinePowerExpressionContract,
  detectOutlinePowerExpressionDrift,
} from '../src/common/novel/novel-worldbuilding.js'

const outline = `【世界观设定】
- **修炼体系**：血脉品阶链：凡血-灵血-玄血-王血。修为境界链：锻身-聚元-凝府-化灵。每一大境界内部细分初期、中期、后期、巅峰、圆满五小阶。
- **大陆/地域**：东玄大陆
【总纲】一日一境
`

const contract = buildOutlinePowerExpressionContract(outline, '玄幻')
if (!contract.includes('力量表述硬合同')) throw new Error(`missing contract:\n${contract}`)
if (!contract.includes('命名档') || !/初期/.test(contract)) {
  throw new Error(`named minor stages not locked:\n${contract}`)
}
if (!/层|重/.test(contract) || !contract.includes('禁止')) {
  throw new Error(`must forbid layer units:\n${contract}`)
}

const drift = detectOutlinePowerExpressionDrift(
  '秦昭修为却只刚摸到锻身二层的边，差着整整八个小阶。',
  outline,
  '玄幻',
)
if (!drift || !drift.includes('锻身二层')) {
  throw new Error(`expected drift on 锻身二层, got ${drift}`)
}

const okProse = detectOutlinePowerExpressionDrift(
  '秦昭灵血初成，修为却只刚摸到锻身境初期，对面是锻身境巅峰。',
  outline,
  '玄幻',
)
if (okProse) throw new Error(`named stages should not drift: ${okProse}`)

const layerOutline = `【世界观设定】
- **修炼体系**：淬体-凝气-筑基，每一大境界按一至九层划分。
【总纲】x
`
const layerC = buildOutlinePowerExpressionContract(layerOutline, '玄幻')
if (!layerC.includes('层/重') || layerC.includes('命名档')) {
  throw new Error(`layer canon contract wrong:\n${layerC}`)
}

const mundane = buildOutlinePowerExpressionContract(
  `【世界观设定】
- **时代背景**：1980
- **地域**：北方县城
【总纲】种田
`,
  '年代种田',
)
if (mundane) throw new Error(`mundane must not inject power contract:\n${mundane}`)

console.log('verify-power-expression-contract OK')
