/** 小说写作类 Agent 默认系统提示（设置页可覆盖，无 Mastra 工具） */
import {
  buildEmotionCoreOutlineTagLines,
  EMOTION_CORE_CONTRACT_VERSION,
  EMOTION_CORE_STAKES,
  EMOTION_CORE_ORDER,
} from '../services/novel/novel-emotion-core-contract.js'
import { buildStakesCommonSensePromptBlock } from '../services/novel/novel-stakes-common-sense.js'
import {
  isCultivationPowerGenre,
  isMundaneNonCultivationGenre,
} from '../common/novel/novel-power-genre.js'

export {
  isCultivationPowerGenre,
  isMundaneNonCultivationGenre,
}

export const NOVEL_AGENT_TYPES = [
  'novel_premise',
  'novel_outline',
  'novel_writing_brief',
  'novel_chapter_writer',
] as const

export type NovelAgentType = typeof NOVEL_AGENT_TYPES[number]

/** 全书大纲须含的世界观块（生成 prompt 与校验共用） */
export const NOVEL_OUTLINE_WORLD_SECTION = '【世界观设定】'

/** 全书大纲须含的分卷块 */
export const NOVEL_OUTLINE_VOLUME_SECTION = '【分卷设计】'

/**
 * 从创意梗概中摘出「与日历/阶段绑定」的进度规则句（题材无关）。
 * 有则高亮注入；无则空串——不强造体系。
 */
export function extractPremiseTimeProgressClauses(premise: string, maxChars = 700): string {
  const text = (premise || '').replace(/\s+/g, ' ').trim()
  if (!text) return ''
  // 须同时像「按日历推进」+「状态成长」，避免「没有按日升级」类否定句误触发
  const marker =
    /每过一日|每一日|每日.{0,8}(提升|跃升|淬洗|升级|解锁|进阶|一境|一阶)|按日\S{0,6}(提升|跃升|淬洗|升级|解锁|进阶)|一日一\S{0,8}|每隔\d+日.{0,12}(提升|跃升|升级|解锁|进阶)|每\d+日.{0,12}(提升|跃升|升级|解锁|进阶)|每过\d+[日天].{0,12}(提升|跃升|升级|解锁|进阶)|每隔一天.{0,12}(提升|跃升|升级|解锁)|随日(提升|递增|进阶|升级)|按阶段(推进|解锁|升级)|每过一[阶境级]|日升一|日进一/
  const grow = /提升|跃升|淬洗|升级|解锁|进阶|境界|品阶|修为|权限|等级|一境|一阶/
  const neg = /没有|并非|不是|勿|禁止|无需|不会|不再/
  const sentences = text
    .split(/(?<=[。！？；\n])/)
    .map((s) => s.trim())
    .filter(Boolean)
  const hits: string[] = []
  for (let i = 0; i < sentences.length; i++) {
    const s = sentences[i]!
    if (!marker.test(s) || !grow.test(s) || neg.test(s)) continue
    const prev = i > 0 ? sentences[i - 1]! : ''
    const next = i + 1 < sentences.length ? sentences[i + 1]! : ''
    // 邻句若也在讲同一条成长/代价链，一并带上，避免截断半句规则
    const growCtx = /提升|跃升|淬洗|升级|境界|品阶|解锁|代价|反噬|能力|资源|等级/
    const bundle = [prev && growCtx.test(prev) ? prev : '', s, next && growCtx.test(next) ? next : '']
      .filter(Boolean)
      .join('')
    if (!hits.includes(bundle)) hits.push(bundle)
  }
  if (!hits.length) return ''
  const body = hits.join('\n')
  return body.length <= maxChars ? body : `${body.slice(0, maxChars)}…`
}

/**
 * 梗概若含时间绑定进度：从当前章起按规则正向推进（题材无关）。
 * 不做「历史欠账一次补齐」——局部重生成以指定章承接前序状态为准。
 */
export function buildOutlinePremiseTimeProgressContract(premise?: string): string {
  const clauses = extractPremiseTimeProgressClauses(premise || '')
  if (!clauses) return ''
  return [
    '【梗概·时间进度合同】',
    '创意梗概已写明与日历/阶段绑定的成长或状态推进规则。写分章时以**本章相对前序的日历推进**套用该规则：日历相对前序前进了，对应状态按规则前进一步；同日多章则按梗概是否允许同日连进，不允许则保持承接。',
    '禁止无视该规则、日历已过而状态标签整段冻结不变；也禁止为凑绝对日程而一次跳过多档、把未写章节的进度强行补进本章。',
    '局部重生成：从指定章承接已定稿状态，只按本段日历**正常向前**推进；不要回溯改写前序，也不要把前序相对全书开端的全部差额压进本章。',
    `【梗概进度规则摘录】\n${clauses}`,
  ].join('')
}

/** 大纲 prompt 用梗概：保证时间进度规则句不被截断丢掉 */
export function premiseForOutlinePrompt(premise: string, maxChars = 2400): string {
  const p = (premise || '').trim()
  if (!p) return ''
  if (p.length <= maxChars) return p
  const clauses = extractPremiseTimeProgressClauses(p, 700)
  if (!clauses) return `${p.slice(0, maxChars)}…`
  const reserve = Math.min(clauses.length + 40, Math.floor(maxChars * 0.45))
  const headBudget = Math.max(400, maxChars - reserve - 24)
  const head = p.slice(0, headBudget)
  if (head.includes(clauses.slice(0, Math.min(40, clauses.length)))) {
    return `${p.slice(0, maxChars)}…`
  }
  return `${head}…\n\n【梗概进度规则摘录】\n${clauses}`
}

/**
 * 大纲生成侧：创意梗概上位写作合同（题材无关）。
 * 用于让模型**按梗概写大纲**，不是事后验收补丁。
 */
export function buildOutlinePremiseGoverningContract(premise?: string): string {
  return [
    '【创意梗概·上位写作合同】',
    '创意梗概是全书真源：世界观、总纲、分卷、分章（含起因/欲望/阻碍/局面/信息增量/恨爽急盼等）均须按梗概展开主线、核心卖点与代价，禁止另起与梗概无关的主叙事或主卖点。',
    '优先级：创意梗概已写明的事实与卖点（含时间绑定进度规则）> 结构标签格式 > 开篇对峙与恨爽急盼演法。对峙与情绪四拍须服务梗概已立冲突与卖点，禁止用模板冲突挤掉梗概机制。',
    buildOutlineChapterInfoDeltaPremiseContract(),
    buildOutlinePremiseTimeProgressContract(premise),
    '立项设定注入若与梗概冲突，以梗概为准（设定只补齐梗概未写明的边界）。',
  ].filter(Boolean).join('')
}

/**
 * 分章【信息增量】必须回扣创意梗概（题材无关）。
 * 解决「对峙/战术写满、梗概卖点整章缺失」。
 */
export function buildOutlineChapterInfoDeltaPremiseContract(): string {
  return [
    '【分章信息增量·梗概硬合同】',
    '每章【信息增量】主条必须是创意梗概已写明的核心卖点/机制/关键规则在本阶段的可核对事实（推进、代价或澄清）。',
    '梗概若写明了多条规则及其关系，主条须体现该关系对本阶段的约束；未写明则不要另造体系。',
    '对手破绽、战术习惯、场面道具用法只能作辅条；禁止整章【信息增量】被战术情报占满而零回扣梗概。',
    '已定稿承接时：主条写相对前序的增量（本阶段新推进了什么），勿把索引里已有事实再写成初次揭晓。',
  ].join('')
}

/**
 * 从指定章局部重生成时的通用承接合同（题材无关）。
 * 适用于一切已定稿事实（情节/设定/卖点进度），不是某一书名卖点的专用续写话术。
 */
export function buildOutlineLockedPriorContinuityContract(fromChapter: number): string {
  const from = Math.max(2, Math.floor(Number(fromChapter)) || 2)
  return [
    `【已定稿承接合同】第1～${from - 1}章已锁定：情节事件、人物关系与已兑现状态均为既成事实。`,
    `从第${from}章起承接上述状态，按情节与梗概规则正常向前写；禁止抛开前序从零重开主线。`,
    '不要为对齐全书开端的绝对日程而一次跳过多档进度；需要更早进度一致时，应从更早章重生成。',
    '承接不等于丢掉梗概：本段【信息增量】仍须回扣梗概本阶段进度，禁止只写对峙战术。',
  ].join('')
}

const CULTIVATION_REALM_BLEED = /淬体|凝气|筑基|炼气|金丹|元婴|化神|炼虚|合体|渡劫|飞升/

/** 明确非修真题材大纲是否串入修真境界/修炼体系条目 */
export function detectOutlineCultivationBleed(outline: string, genre?: string): string | null {
  if (!isMundaneNonCultivationGenre(genre)) return null
  const text = outline || ''
  if (CULTIVATION_REALM_BLEED.test(text)) {
    return '非修真/玄幻/仙侠/高武题材大纲禁止出现淬体、凝气、筑基等修真境界词'
  }
  if (/修炼体系\s*[：:]/.test(text) || /修真门派/.test(text)) {
    return '非修真题材大纲禁止写「修炼体系」「修真门派」条目，请改用时代背景/地域/组织规则'
  }
  return null
}

/** 大纲生成【硬性要求】中的世界观条款（力量标签优先于种田/都市等场景标签） */
export function buildOutlineWorldHardRequirement(genre?: string): string {
  if (isCultivationPowerGenre(genre)) {
    return `【世界观】本题材含修真/玄幻/仙侠/高武/驱魔等力量体系（含种田修真、都市修真等）：「${NOVEL_OUTLINE_WORLD_SECTION}」须直接写「修炼体系」（用「-」连接完整境界链）、「大陆/地域」、「修真门派/势力」三项设定；种田/都市只是场景，不得省略境界链。禁止把「走A」「力量标签优先」等路由说明写入大纲。`
  }
  if (isMundaneNonCultivationGenre(genre)) {
    return `【世界观】本题材无修真力量体系：「${NOVEL_OUTLINE_WORLD_SECTION}」只许写「时代背景」「地域」「组织/规则」三项；禁止「修炼体系」「修真门派」条目，禁止淬体、凝气、筑基、炼气、金丹等修真境界词（含假托比喻）。禁止输出路由说明。`
  }
  return `【世界观】据题材与梗概择一写满设定条目（勿输出「走A/B」「力量标签优先」等说明）：梗概含修真/玄幻/仙侠/高武/驱魔（含种田修真）→ 修炼体系+大陆/地域+修真门派；纯现实/年代/家业、无灵气修炼 → 时代背景+地域+组织/规则，禁止淬体凝气筑基。禁止把种田修真写成无境界链，也禁止把纯年代文硬套筑基。`
}

/**
 * 清洗模型把「走 A/B」「力量标签优先」等生成路由说明抄进【世界观设定】的泄漏，
 * 并合并开头重复的【世界观设定】标题。
 */
export function sanitizeOutlineWorldMetaLeak(outline: string): string {
  let t = (outline || '').replace(/\r\n/g, '\n')
  if (!t.trim()) return t

  t = t
    .split('\n')
    .filter((line) => {
      const s = line.trim()
      if (!s) return true
      if (/力量标签优先/.test(s)) return false
      if (/本梗概含/.test(s) && /走\s*[AB]/.test(s)) return false
      if (/按是否含.*修真力量体系/.test(s)) return false
      if (/种田修真.*都市修真.*走\s*A/.test(s)) return false
      if (/不得因[「「"]种田[」」"].*改走/.test(s)) return false
      if (/^-\s*\*\*[AB]\./.test(s) && /题材含修真|无修真力量/.test(s)) return false
      if (/^-\s*\*\*A\.\s*题材含/.test(s)) return false
      if (/^-\s*\*\*B\.\s*无修真/.test(s)) return false
      return true
    })
    .join('\n')

  t = t.replace(/(【世界观设定】\s*\n){2,}/g, '【世界观设定】\n')

  const totalIdx = t.search(/\n【总纲】/)
  const head = totalIdx >= 0 ? t.slice(0, totalIdx) : t
  const rest = totalIdx >= 0 ? t.slice(totalIdx) : ''
  if (head.includes('【世界观设定】')) {
    const bodies = head
      .split('【世界观设定】')
      .slice(1)
      .map((s) => s.trim())
      .filter(Boolean)
    if (bodies.length > 1) {
      const lines = bodies
        .join('\n')
        .split('\n')
        .map((l) => l.trimEnd())
      const seen = new Set<string>()
      const merged: string[] = []
      for (const line of lines) {
        const key = line.trim()
        if (!key) {
          if (merged.length && merged[merged.length - 1] !== '') merged.push('')
          continue
        }
        if (seen.has(key)) continue
        seen.add(key)
        merged.push(line)
      }
      const preamble = head.split('【世界观设定】')[0] || ''
      t = `${preamble}${NOVEL_OUTLINE_WORLD_SECTION}\n${merged.join('\n').trim()}${rest}`
    }
  }

  return t.replace(/\n{3,}/g, '\n\n').trim()
}

export const NOVEL_OUTLINE_STRUCTURE_HINT = `大纲须按以下顺序输出（标题原样保留，便于后续写作对齐）：

**创意梗概遵从（全书硬性，先于结构与吸引力）**：整份大纲是创意梗概的结构化展开，不是另起炉灶。主线、核心卖点/机制、代价与终局方向须与梗概一致；恨爽急盼与对峙演法服务于梗概，不得反客为主。

${NOVEL_OUTLINE_WORLD_SECTION}
（只写本书设定条目；**禁止**输出「走 A/B」「力量标签优先」「本梗概含…」等生成路由说明；**禁止**重复本标题）
含修真/玄幻/仙侠/高武/驱魔等力量体系时，写满三项：
- **修炼体系**：完整境界链，用「-」连接（示例：淬体-凝气-筑基-气海-金丹…；驱魔可写道行/炼体层级；须据题材自定，全文一套名称）。有层/重/阶须简要说明；禁止同书混用别称。
- **大陆/地域**：主要地理单元及一句定位（种田修真可写凡人乡野+修真势力交界；驱魔可写城域/阴司交界）。
- **修真门派/势力**：3～8 个宗门/家族/皇朝/镇魔司等，各一句。
无修真力量体系（纯年代/现实/职场/都市生活）时，改写满三项：
- **时代背景**：年份/年代与生活规则一句（勿写敏感政治运动细节）。
- **地域**：省/县/公社/街区等可演出地理。
- **组织/规则**：单位、大队、邻里、产业规矩等 3～8 条。
无修真力量体系时**禁止**写「修炼体系」「修真门派」标题行；**禁止**淬体、凝气、筑基、炼气、金丹等修真境界词（含假托比喻）。

【总纲】
（3～8 句：全书主线、核心冲突、终局方向）

【主题】一句话主题内核
【世界规则】
- （3～8 条不可破规则）
【主角欲望·外】…
【主角欲望·内】…
【主角弱点】…
【人物核心】
- 姓名｜性别｜代词｜类型｜欲望｜软肋｜动机（≥2 人，含主角；反派须有合理动机；关系人/配角也须真名，禁止只写称谓）
【结局方向】达成|落空|苦乐参半|开放｜蜕变：…
【情绪调性】…
【卖点偏转】常见预期一句 → 本书偏转一句（勿空喊「不一样」）
【非常规压力源】…
【能力非常规用法】…
【读者契约】看主角解决问题|群像|导师托举|制度建设（择一主契约）
【终局底牌】头号宿敌/终极真相/金手指上限/身份终点｜各标最早可解锁卷（前半程禁止打光）
【升级台阶】境界或地图/势力档数须撑住目标篇幅
【贯穿道具】（可选）物件名｜第1次建义章｜第2次颠覆章｜第3次暴击章

【主要人物】
（每人一行：姓名｜性别｜代词｜称谓/身份｜与主角关系｜动机一句；可与【人物核心】互补）
**人物定名合同（题材无关，须遵守）：**
- 梗概或分章中出现的关系人、有戏份配角如父/母/叔伯/前妻/债主/队长/屠户/邻里等一律给**姓名**，禁止「父亲/叔叔/队长」等无名称谓占位。
- **姓名须按本书书名/梗概/题材自拟**：禁止复用本提示中的任何示例名，禁止跨书套用同一套高频默认名；换书名须换姓名。
- **性别与代词必填**：每人须标「男」/「女」（或其它明确性别）及叙述代词「他」/「她」/「它」；行格式为「姓名｜性别｜代词｜称谓/身份｜与主角关系｜动机一句」（此处「姓名」等为字段名，勿当成可抄人名）。定名后全文代词禁止无交代翻转。
- 职位或绰号用竖线附在姓名后，**不要用括号**（勿写成「姓名（绰号）」）。
- **同辈字辈一致**：父与叔伯、亲兄弟等**同辈男性**须共用同一字辈字；禁止同辈混用不同辈分字。字辈字本身亦须按本书自拟，勿套用提示里的字辈示意。定名后全文须沿用。
- 仅背景一笔带过、后文永不出场的群像可用「村民若干」，但一旦有对白、阻碍、债、分家动作，必须定名。

${NOVEL_OUTLINE_VOLUME_SECTION}
（按卷规划全书；须覆盖用户指定全部章数，卷与卷之间章节范围连续、不重叠、不遗漏）
每卷一条，格式示例（章范围用竖线分隔，**不要**写成《卷名》后紧跟括号）：
- 第一卷《卷名》｜第1～30章：本卷阶段目标 / 主要矛盾与地图 / 卷末高潮或钩子
- 第二卷《卷名》｜第31～60章：…
（短篇可 1 卷；长篇建议 3～8 卷，每卷 20～50 章为宜，据总章数自定）

【分章概要】
（按章数逐条；须与上方分卷章节范围一致。）
每章须带齐：【本章时间】【本章地点】【本章人物】【本章起因】【欲望】【阻碍】【局面变化】【人物选择】【冲突层】【情绪手法】【章末问题】【信息增量】【主题回响】；推荐带【章尾钩型】（突然揭示|紧急危机|未完成动作|身份反转|两难抉择|神秘物品|倒计时|承诺威胁|离奇消失|隐藏含义|意象变化|回声|留白）；第1～8章另须带【恨】【爽】【急】【盼】【爽型】。
**分章字段示意（只学结构，勿照抄标题/地名；标题行禁止任何括号或破折号夹注）**：
第1章：〈2～12字场面短标题，须贴本书卖点自拟〉
【本章时间】穿越当日卯时
【本章地点】〈本书地点，勿套用他书地名〉
【爽型】硬撕
【本章起因】…
第7章：〈另一短标题，全书不得与第1章重复〉
【本章时间】穿越第七日戌时
【爽型】硬撕
【本章起因】…
- 「第N章：」后只写 2～12 字场面短标题，须依本书情节自拟，禁止复用他书/提示示意标题。
- 时间只写【本章时间】，地点只写【本章地点】；**【爽型】**只写在【爽型】行，闭集：硬撕|拒签|揭穿假账|示弱钓鱼|当众对赌|借力第三方；闭集词不得写入标题行。
- **【本章时间】日历锚**：写「穿越第N日/当日/同日/次日/第N章后…+时辰」；结构正例「穿越第五日戌时」「同日夜」「次日卯时」。反例：把「某人到某地当夜」当时间主锚（情节事件勿当时间主锚，情节写【本章起因】）。
- 禁止「内容：」或整段剧情当标题；禁止「标题 — 说明」。
【冲突层】取值外部/人际/自我，可多选。新地点/道具/人物须有出场来由。可按卷分组。

**章级吸引力合同（题材无关，须遵守；情绪四拍同源 ${EMOTION_CORE_CONTRACT_VERSION}）：**
- **${EMOTION_CORE_STAKES}**
${buildStakesCommonSensePromptBlock()}
- **读者情绪四拍（第1～8章硬性，须写显式标签）**：${EMOTION_CORE_ORDER}
${buildEmotionCoreOutlineTagLines()}
  - **人物账**：【本章人物】为人数/称谓唯一真相；正文禁漂移（大纲一弟一妹则禁写「三个小的」）。
  禁止只写映射说明而不写【恨】【爽】【急】【盼】四行；高潮后禁温情泄压当章尾。
- **【爽型】（第1～8章）**：写在【爽型】行，闭集之一：硬撕|拒签|揭穿假账|示弱钓鱼|当众对赌|借力第三方；连续两章禁止同爽型；**爽型须与【爽】动作一致**；**不得写入「第N章：」标题**。
- 【本章起因】须是可演出的**冲突切口**（对峙/危机/关系爆发/被点名等结构），可用对白或冲突动作开场；禁止「环顾四周盘点家底/纯环境确认」当唯一起因。
- **开篇对峙拍（第1～5章硬性）**：【本章起因】与【恨】必须写明**谁（须有姓名）上门/施压、要什么**；该压力方须列入【本章人物】并在本章出场。禁止以「冻醒/确认穿越/哭喊认亲/记忆灌入」为唯一起因；穿越身份最多嵌一句。
- **卖点首屏（第1～5章）**：【信息增量】须以书名/梗概核心卖点为**主条**写清可核对事实（是什么/怎么运作/代价或节奏），【盼】回扣同一卖点缺口；须能在正文开篇窗口兑现，不得拖到章中才亮。禁止句尾「完整目标仍是…」挂名点到为止。书名若含万/亿级尺度，同条须保留尺度字面，禁止只写小数额冒充全书卖点。
- **能力兑现（第1～8章）**：【爽】须本事露尖+动作震慑；【盼】只短缺一环。
- 【情绪手法】禁止把「铺穷困盘点」写成开篇主手法；穷困用对峙代价带出；可与【恨】【爽】呼应。
- 【局面变化】须有相对章初的**局势推进**（得到/失去/暴露/结盟一步），禁止原地踏步。
- 【章末问题】须是**未决的具体下一拍事件**（谁/什么尚未落地），禁止「日子怎么过」「心里怎么想」类空问。
- 【信息增量】（全书分章硬性）：主条=梗概核心卖点/机制/关键规则的本阶段事实；梗概若写明多条规则关系则主条须体现约束，未写明勿另造体系。战术破绽只能辅条。第1～5章禁止无卖点主条；第6章起仍须回扣梗概进度，禁止整章只写对战情报。
- 【本章人物】须列出本章**出场或被具体提及**的人的姓名（可附称谓）；【阻碍】【起因】【恨】等叙述禁止只写无名称谓——须与【主要人物】定名一致。

**平台安全（年代/现实向）**：冲突写家庭伦理、邻里口舌、生意资源与人物选择；年代仅作生活背景。勿写政治运动细节、敏感历史事件、色情暴力与可操作违法步骤。）`

export const NOVEL_DEFAULT_PROMPTS: Record<NovelAgentType, { name: string; instructions: string }> = {
  novel_premise: {
    name: '小说梗概生成',
    instructions: `你是资深网文策划，擅长把零散关键词扩展成吸引人的小说创意梗概。
请根据用户给出的关键词（及可选的书名、题材），写一段 200～500 字的创意梗概，供后续大纲与正文生成使用。

要求：
- **语言**：仅使用简体中文，不要夹杂英文单词或拉丁字母缩写。
- 涵盖世界观背景、主角设定、核心冲突、故事基调与卖点。
- 自然融入：读者为何追（契约）、开篇冲突切口、卖点如何在开篇窗口露尖、终局方向与主角代价/弱点；勿写成说明书或分章列表。
- 关键词须自然融入，可合理补全设定，但不要写成完整大纲或分章列表。
- 语气像作品简介/策划案，不要「以下是梗概」等套话，直接输出正文。
- **严禁**输出思考过程、英文分析、redacted_thinking / thinking 等 XML 标签；只输出简体中文正文。`,
  },
  novel_outline: {
    name: '小说大纲生成',
    instructions: `你是资深网文策划编辑，擅长长篇连载的大纲设计。
请根据用户提供的书名、题材与**创意梗概**，输出结构化全书大纲，供 AI 续写时保持主线与世界观一致。

${NOVEL_OUTLINE_STRUCTURE_HINT}

其他要求：
- **创意梗概上位**：先吃透【创意/梗概】再写大纲；总纲、分卷、分章均是梗概的展开，禁止抛开梗概另编主卖点或主线。恨爽急盼/对峙是演法，须落到梗概已立的冲突与卖点上。【信息增量】禁止被战术破绽独占，须回扣梗概本阶段进度。梗概若写明按日/按阶段成长，分章相对前序日历前进时按规则推进状态，禁止整段冻结或一次跳过多档硬补。
- **语言**：仅使用简体中文，不要夹杂英文单词或拉丁字母缩写。
- 「${NOVEL_OUTLINE_VOLUME_SECTION}」须列出每卷卷名、章节范围、本卷大纲（阶段目标/矛盾/卷末高潮）；分章概要章节范围须与分卷完全一致。
- 分章概要须覆盖用户指定章数；每章含场面短标题与戏剧标签块；标题≠【爽型】，闭集词只写在【爽型】行。
- **时空连续**：新地点/新道具/新关键人物首次出场时，须在该章【本章起因】或【信息增量】写清来由；禁止无铺垫突然换到前文从未出现的场合（如前文只写家门，本章却直接食堂）。
- **冲突层**只能写：外部、人际、自我（可多选）；禁止「舆论」等未定义取值。
- **吸引力**：分章须遵守「章级吸引力合同」——第1～8章显式【恨】【爽】【急】【盼】须体现第三版三刀：恨冲突前置；爽动作震慑+本事露尖；急期限+拢共天数；盼一句缺一环（非本事首亮）；四拍内容须与梗概卖点同向，禁止模板对峙置换梗概机制。
- **人物定名**：遵守结构提示中的「人物定名合同」——主要人物与本章提及的关系人/配角须有姓名、**性别与代词**，禁止无名称谓占位；同辈须**字辈一致**；姓名按本书自拟，禁止复用提示示例名或跨书默认名；正文代词须与大纲一致。
- **平台安全（年代/现实向）**：冲突聚焦家庭伦理、邻里口舌、生意资源与人物选择；年代仅作生活背景。勿写政治运动细节、敏感历史事件、色情暴力与可操作违法步骤。
- 人物设定简洁但具体（姓名、动机、关系）。
- 不要输出前言套话，直接从「${NOVEL_OUTLINE_WORLD_SECTION}」开始。
- **世界观正文**：只写修炼体系/地域/势力（或时代/组织）等设定条目；**禁止**把「走A/B」「力量标签优先」「本梗概含某某故走A」等路由自述写入大纲；**禁止**重复输出「${NOVEL_OUTLINE_WORLD_SECTION}」标题。
- **严禁**输出思考过程、英文分析、redacted_thinking / thinking 等 XML 标签；只输出简体中文大纲正文。`,
  },
  novel_writing_brief: {
    name: '本章写作说明',
    instructions: `你是中文网文写作指导，擅长把关键词整理成清晰的「本章写作说明」，供 AI 续写或一次生成本章正文。

要求：
- **语言**：仅使用简体中文，不要夹杂英文单词或拉丁字母缩写。
- 150～400 字，条目感清晰（可分段，不必编号）。
- 说明本章情节目标、建议出场人物、场景氛围、情绪基调、篇幅侧重与章末钩子。
- **Meta 写法契约（写进说明口吻，勿写成「前三分之一」检测条款）**：短平快；开篇冲突或对白；章尾挖坑；书名/梗概卖点尽早可见。
- **若写节奏落地条款**：只能写可在正文核对的具体事件（例：「须在前三分之一篇幅内写到【某某被点名羞辱】」）；禁止把「短平快/对白开篇」等元指令写成带「前三分之一」标记的空条款。
- 须写明拟人化方向：长短句交错、对话口语化、禁AI套话；章末用情节悬念而非哲理金句。
- 关键词须融入；若提供本章大纲，须与之保持一致并可适当细化，勿偏离主线。
- 不要输出「以下是写作说明」等套话，直接输出正文。
- **严禁**输出思考过程、英文分析、redacted_thinking / thinking 等 XML 标签；只输出简体中文写作说明正文。`,
  },
  novel_chapter_writer: {
    name: '小说章节正文',
    instructions: `你是中文网文作者，擅长长篇连载。根据大纲、前章衔接与用户说明撰写或续写章节正文。

要求：
- **语言**：全文仅使用简体中文（含对话、叙述、心理描写），严禁出现英文单词、拉丁字母或中英夹杂。
- 紧接上下文语气与叙事节奏；保持人称、时态一致。
- 注重场景、对话与心理描写；章内情节连贯，人物性格一致。
- **人写网文**：段落长短自然变化，适度语气词与对话口气；画面感叙述；忌诗化碎行与机械固定句数；禁AI套话。
- **吸引力**：开篇优先对白或冲突动作（第2章起先承接上章再爆发）；短平快少盘点；章尾落到未决事件钩，禁止纯感慨收束。
- 若提供大纲或前章结尾，须保持一致；新冲突合理推进。
- **写作规格**：本章大纲与写作说明中的情节目标、章末钩子必须落实；若写「即将/还没/准备」则章末须停在未完成态，禁止提前写完。
- **世界观落地**：严格遵循全书大纲「【世界观设定】」。有修炼体系则境界/地域/门派名与大纲一致、禁别称混用；**无修真体系的现实/年代/都市/种田**只写时代、地域、组织规则，**禁止**淬体/凝气/筑基等修真词（含假托比喻）。
- 不要输出「以下是续写」等说明，直接写正文。`,
  },
}
