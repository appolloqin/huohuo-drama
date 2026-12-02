/** 第 1 章写作固定注入：有真实世界观块时展开；无则不注入修真占位 */
import {
  NOVEL_OUTLINE_WORLD_SECTION,
  isCultivationPowerGenre,
  isMundaneNonCultivationGenre,
} from '../../agents/novel-defaults.js'
import { extractWorldRules } from '../../services/novel/novel-memory/novel-memory-parser.js'
import { NovelMemoryManager } from '../../services/novel/novel-memory/novel-memory-manager.js'

/** 从全书大纲截取【世界观设定】块 */
export function extractOutlineWorldBlock(outline: string, maxChars = 2800): string {
  const trimmed = outline.trim()
  if (!trimmed) return ''
  const start = trimmed.indexOf(NOVEL_OUTLINE_WORLD_SECTION)
  if (start < 0) return ''
  const rest = trimmed.slice(start)
  const endMatch = rest.search(/\n【(?:总纲|主要人物|分卷)/)
  const section = (endMatch > 0 ? rest.slice(0, endMatch) : rest).trim()
  if (!section) return ''
  return section.length <= maxChars ? section : `${section.slice(0, maxChars)}…`
}

/** 是否存在可注入的真实世界观（大纲或 world_bible），非修真占位 */
export function hasRealWorldBlock(args: { outline?: string; dramaId?: number }): boolean {
  if (extractOutlineWorldBlock(args.outline || '')) return true
  if (args.dramaId && NovelMemoryManager.exists(args.dramaId)) {
    const mgr = new NovelMemoryManager(args.dramaId)
    if (extractWorldRules(mgr.readWorld(), 2800).trim()) return true
  }
  return false
}

function pickWorldLines(section: string): { cultivation: string; regions: string; factions: string } {
  const lines = section.split('\n')
  let cultivation = ''
  let regions = ''
  let factions = ''
  for (const line of lines) {
    if (/修炼体系|力量体系|境界/.test(line)) cultivation = line.replace(/^[-*•\s]+/, '').trim()
    if (/大陆|地域|地理/.test(line)) regions = line.replace(/^[-*•\s]+/, '').trim()
    if (/门派|势力|种族/.test(line)) factions = line.replace(/^[-*•\s]+/, '').trim()
  }
  return { cultivation, regions, factions }
}

/**
 * 大纲是否含真·修真境界链（有则第1章可展开；无则禁止灌淬体凝气）。
 * 题材优先：种田修真等力量标签 → 可展开；明确年代现实 → 禁灌。
 */
export function outlineHasCultivationRealmChain(section: string, genre?: string): boolean {
  const s = section || ''
  if (isMundaneNonCultivationGenre(genre)) return false
  if (isCultivationPowerGenre(genre)) {
    return /淬体|凝气|筑基|炼气|金丹|元婴|化神|灵气|修真|境界链|修炼体系/.test(s)
  }
  // 无题材或模糊题材：看大纲是否显式修炼体系+境界，或宗门仙侠语境
  if (!/淬体|凝气|筑基|炼气|金丹|元婴|化神|灵气|修真|境界链/.test(s)) return false
  if (/修炼体系\s*[：:]/.test(s) && /淬体|凝气|筑基|炼气|金丹|元婴|化神/.test(s)) return true
  const xianxiaCtx = /宗门|灵根|修仙|仙侠|玄幻|东荒|南荒|北域|中州|散修|灵石|功法|飞升/.test(s)
  if (xianxiaCtx) return true
  // 年代/农村强信号且无宗门语境 → 旧大纲误塞的淬体词不当修真链
  const ruralOrMundane = /公社|大队|工分|供销社|知青|户口|生产队|197\d|198\d|199\d/.test(s)
  if (ruralOrMundane) return false
  return true
}

/**
 * 从大纲【世界观设定】抽出力量表述硬合同（题材无关）。
 * - 有命名小阶（初期/中期/后期/…）→ 禁止正文改用「X层/X重」
 * - 有层/重小阶 → 禁止另造命名小阶
 * - 无力量体系 → 空串
 */
export function buildOutlinePowerExpressionContract(outline?: string, genre?: string): string {
  const world = extractOutlineWorldBlock(outline || '', 2400)
  if (!world.trim()) return ''
  if (!outlineHasCultivationRealmChain(world, genre) && !/修炼体系|力量体系|境界链|品阶链/.test(world)) {
    return ''
  }

  const cultLine = (world.split('\n').find((l) => /修炼体系|力量体系|境界链|品阶链/.test(l)) || '')
    .replace(/^[-*•\s]+/, '')
    .replace(/\*\*/g, '')
    .trim()

  const namedMinorHit = world.match(
    /(?:细分|小阶)[^。\n]{0,12}((?:初期|中期|后期|巅峰|圆满|大圆满)(?:[、，,/]|与|及|到|至|～|~)[^。\n]{0,36})/,
  )
  const hasNamedMinors =
    Boolean(namedMinorHit)
    || (/初期/.test(world) && /中期/.test(world) && /后期/.test(world)
      && /小阶|细分/.test(world))
  const namedSeq = (namedMinorHit?.[1] || '初期、中期、后期、巅峰、圆满')
    .replace(/\s+/g, '')
    .replace(/五小阶.*$/, '')
    .trim()

  const canonUsesLayer =
    /(?:小阶|细分)[^。\n]{0,24}[层重]/.test(world)
    || (/(?:按|以)[^。\n]{0,8}[层重]/.test(world) && !hasNamedMinors)

  const lines = [
    '【力量表述硬合同】正文能力/境界/品阶档位须与大纲【世界观设定】字面一致，禁止自造别称或另一套进阶单位。',
  ]
  if (cultLine) {
    lines.push(`大纲摘录：${cultLine.slice(0, 320)}${cultLine.length > 320 ? '…' : ''}`)
  }
  if (hasNamedMinors) {
    lines.push(
      `大境内小阶须用命名档（${namedSeq}），禁止写成「XX二层/三层/二重」等数词层重（除非大纲明文以层/重为小阶）。`,
    )
  } else if (canonUsesLayer) {
    lines.push('大境内层级须用大纲规定的层/重/阶数词，禁止另造「初期/中期/后期」命名小阶（除非大纲已写）。')
  }
  lines.push('本章大纲已写明的档位（如锻身境巅峰、灵血）须原样承接，勿改写成另一体系说法。')
  return lines.join('')
}

/**
 * 正文是否相对大纲力量小阶表述漂移（通用检测，供校验/提示）。
 * 命名小阶体系下出现「体系名+数词+层/重」→ 命中。
 */
export function detectOutlinePowerExpressionDrift(prose: string, outline?: string, genre?: string): string | null {
  const contract = buildOutlinePowerExpressionContract(outline, genre)
  if (!contract || !/命名档/.test(contract)) return null
  const text = prose || ''
  const layerHit = text.match(/([\u4e00-\u9fa5]{1,6})([一二三四五六七八九十两\d]+)([层重])/g)
  if (!layerHit?.length) return null
  // 排除与大纲无关的日常量词误伤较少：要求前缀像境界大境（含「境」或出现在合同摘录中）
  const cultSlice = contract.match(/大纲摘录：([^\n]+)/)?.[1] || ''
  const suspects = layerHit.filter((raw) => {
    const sys = raw.replace(/[一二三四五六七八九十两\d]+[层重]$/, '')
    if (/境$/.test(sys)) return true
    if (cultSlice && cultSlice.includes(sys.replace(/境$/, ''))) return true
    return /锻身|聚元|凝府|化灵|淬体|凝气|筑基|炼气|金丹|元婴|化神|炼体|练气/.test(sys)
  })
  if (!suspects.length) return null
  return `力量小阶表述漂移：大纲为命名小阶，正文出现「${suspects.slice(0, 3).join('、')}」`
}

/** 第 1 章世界观注入块；无真实块时返回空字符串（勿注入修真占位） */
export function buildChapter1WorldIntroBlock(args: {
  outline?: string
  dramaId?: number
  genre?: string
}): string {
  let raw = extractOutlineWorldBlock(args.outline || '')
  if (!raw && args.dramaId && NovelMemoryManager.exists(args.dramaId)) {
    const mgr = new NovelMemoryManager(args.dramaId)
    raw = extractWorldRules(mgr.readWorld(), 2800)
  }
  if (!raw) return ''

  const { cultivation, regions, factions } = pickWorldLines(raw)
  const hasRealmChain = outlineHasCultivationRealmChain(raw, args.genre)
  const bullets = [
    cultivation
      ? (hasRealmChain
        ? `- 修炼体系/境界：${cultivation.replace(/^\*\*[^*]+\*\*[：:]\s*/, '')}`
        : `- 力量/规则要点：${cultivation.replace(/^\*\*[^*]+\*\*[：:]\s*/, '')}`)
      : '',
    regions ? `- 地域：${regions.replace(/^\*\*[^*]+\*\*[：:]\s*/, '')}` : '',
    factions ? `- 势力/组织：${factions.replace(/^\*\*[^*]+\*\*[：:]\s*/, '')}` : '',
  ].filter(Boolean)

  const writeRules = hasRealmChain
    ? [
      '写作要求（第1章专用，优先级高于「快节奏」）：',
      '1. **修炼体系**：须自然交代大纲中的**完整境界链**；说明当前主角所处位置；可借路人/回忆带出，禁止说明书堆砌',
      '2. **地域**：须写出大纲主要地理单元及关系',
      '3. **门派/势力**：须至少自然带出 2 个大纲中的势力名及与主角关系',
      '4. 世界观展开建议占全章 400～800 字（分散在对话、动作、环境中）',
      '5. 禁止自造大纲未列的地名/境界别称',
    ]
    : [
      '写作要求（第1章专用）：',
      '1. 按大纲交代时代/地域/组织规则即可；**禁止**写入淬体、凝气、筑基、炼气、金丹等修真境界词（含比喻、村语假托）',
      '2. 地域与组织按大纲自然带出，勿编造宗门修真设定',
      '3. 禁止把无修真力量体系的现实/年代题材写成修真升级文',
    ]

  const powerContract = buildOutlinePowerExpressionContract(args.outline, args.genre)
  return [
    hasRealmChain
      ? '【第1章须介绍的世界观 — 正文前 1/3 须充分展开，名称须与下列完全一致】'
      : '【第1章世界观要点 — 按大纲落地；禁止修真境界串味】',
    raw,
    bullets.length ? '\n要点：\n' + bullets.join('\n') : '',
    '',
    ...writeRules,
    powerContract,
  ].filter(Boolean).join('\n')
}
