/**
 * 腾讯朱雀「邻块平均」解码与 3 窗块级探针（通用，不绑具体章节/篇目）。
 *
 * 实测模型（docs/ai-rate-detect/references/zhuque-detection-evidence.md §3.10）：
 * - 服务端把正文按句末拆成约 240 字底层窗口 W0..W(N-1)；
 * - 真正被模型打分的是相邻两窗拼成的块 B_k = W_k + W_{k+1}，块分为 b_k（0~1）；
 * - 接口返回的每窗 conf 不是独立分，而是相邻块分平均：
 *     p[0] = b[0]
 *     p[i] = (b[i-1] + b[i]) / 2   (1 <= i <= N-2)
 *     p[N-1] = b[N-2]
 * - 块分只取决于这两窗文本本身：同一段文本在别的稿子/位置复现到 4 位小数。
 *
 * 因此：
 * - 改一窗会同时影响相邻两个块；只看窗 conf 会选错改写位置；
 * - 用 3 窗探针（W_{k-1} + W_k' + W_{k+1}）可一次直接读出左右两个新块分 b_{k-1}' 与 b_k'
 *   （返回 p[0]=b_{k-1}'、p[2]=b_k'），不必整章盲测；
 * - 首/尾窗只被一个块打分，2 窗探针（目标窗' + 相邻通过窗逐字不变）就是单变量精确测试；
 *   只剩 1 个疑似窗（常见是首窗 W1）时优先走这条路径，不要动相邻通过窗。
 *
 * 通用诊断（2026-12-27 c60 归纳）：
 * - 对照探针：把目标窗换成已知人工/同章通过窗的等长文本，块分大降 ⇒ 相邻窗干净、热因在目标窗；
 * - 成分交叉探针：旧叙述+新心理段 / 新叙述+旧心理段分别测，定位驱动项（实测主体叙述句法才是主因，
 *   心理段/标点不是开关）；
 * - 有效候选看新块分 <=0.45 且明显低于旧块（成功改写常见 0.04~0.39），不是刚过 0.50；
 * - 全窗 human（ratio_confidence=0）即 100% 人工，只剩不挨疑似窗的潜在热块时停手不动。
 *
 * 注意：探针要能精确对位，替换窗需保持与原子窗相同的原始字符数（只作为探针的对照条件，
 * 等长本身不是得分手段）；若候选窗长度改变，整章会按新长度重切窗口，必须整章重测。
 */

export const ZHUQUE_WINDOW_SUSPECTED_THRESHOLD = 0.5
export const ZHUQUE_HOT_BLOCK_THRESHOLD = 0.45
/** label 缺失时用 conf 推断高置信 AI 窗（与本地同口径分类的 AI 线一致） */
export const ZHUQUE_AI_WINDOW_THRESHOLD = 0.8
const DECODE_RESIDUAL_TOLERANCE = 0.02

export type ZhuqueWindowLabel = 'human' | 'ai' | 'suspected_ai'

export type ZhuqueBlockInputSegment = {
  conf: number
  position?: [number, number] | null
  text?: string
  /** 朱雀逐窗标签：0 人工 / 1 AI / 2 疑似 AI；缺省时按 conf 推断 */
  label?: number | null
  label_name?: string | null
}

export type ZhuqueBlockWindow = {
  index: number
  conf: number
  rawStart: number
  rawEnd: number
  /** 逐窗标签（去 AI 味按「先 AI、后疑似」排序改写的依据） */
  labelName: ZhuqueWindowLabel
}

export type ZhuqueBlockScore = {
  /** 0 起块号：B_index = W_index + W_{index+1} */
  index: number
  windowIndexes: [number, number]
  conf: number
  rawStart: number
  rawEnd: number
}

export type ZhuqueBlockDecodeResult = {
  ok: boolean
  reason?: string
  windows: ZhuqueBlockWindow[]
  windowConfs: number[]
  /** 块分数（长度 = 窗数 - 1）；解码不成立时为空 */
  blocks: ZhuqueBlockScore[]
  /** |p[last] - b[last]|：正常情况下 <= 0.001（4 位小数取整误差） */
  residual: number
}

function round4(v: number): number {
  return Math.round(v * 10000) / 10000
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0
  return Math.max(0, Math.min(1, v))
}

function resolveWindowLabel(
  seg: ZhuqueBlockInputSegment,
  conf: number,
  suspectedThreshold: number,
): ZhuqueWindowLabel {
  const name = typeof seg.label_name === 'string' ? seg.label_name : ''
  if (name === 'ai' || seg.label === 1) return 'ai'
  if (name === 'suspected_ai' || name === 'suspected' || seg.label === 2) return 'suspected_ai'
  // 正式结果里的 human（label 0）但 conf 高于 suspected 阈值时，以 conf 为准仍记疑似
  if (name === 'human' || seg.label === 0) {
    return conf > suspectedThreshold ? 'suspected_ai' : 'human'
  }
  // 无标签（离线测试/旧数据）：按 conf 推断
  if (conf >= ZHUQUE_AI_WINDOW_THRESHOLD) return 'ai'
  if (conf > suspectedThreshold) return 'suspected_ai'
  return 'human'
}

/**
 * 从「未合并的逐窗结果」（is_merge=false，segments 每项对应一个底层窗口）解码块分。
 * 合并展示段/缺 position 的 JSON 无法解码，返回 ok=false 并给出原因。
 */
export function decodeZhuqueBlocks(
  segments: ZhuqueBlockInputSegment[],
): ZhuqueBlockDecodeResult {
  const segs = Array.isArray(segments) ? segments : []
  const empty = (reason: string, residual = 0): ZhuqueBlockDecodeResult => ({
    ok: false,
    reason,
    windows: [],
    windowConfs: [],
    blocks: [],
    residual,
  })
  if (segs.length < 2) return empty('too_few_segments')

  const windows: ZhuqueBlockWindow[] = []
  for (let i = 0; i < segs.length; i++) {
    const pos = segs[i]?.position
    if (!Array.isArray(pos) || pos.length < 2) return empty('missing_position')
    const start = Number(pos[0])
    const end = Number(pos[1])
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
      return empty(`invalid_position:${i}`)
    }
    if (i > 0 && Math.abs(start - windows[i - 1]!.rawEnd) > 1) {
      return empty(`non_contiguous_position:${i}`)
    }
    const conf = round4(clamp01(Number(segs[i]!.conf)))
    windows.push({
      index: i,
      conf,
      rawStart: Math.max(0, Math.round(start)),
      rawEnd: Math.max(0, Math.round(end)),
      labelName: resolveWindowLabel(segs[i]!, conf, ZHUQUE_WINDOW_SUSPECTED_THRESHOLD),
    })
  }

  const q = windows.map(w => w.conf)
  const b: number[] = [q[0]!]
  for (let i = 1; i <= q.length - 2; i++) {
    b.push(2 * q[i]! - b[i - 1]!)
  }
  const residual = Math.abs(q[q.length - 1]! - b[b.length - 1]!)
  if (residual > DECODE_RESIDUAL_TOLERANCE) {
    return {
      ok: false,
      reason: `residual_too_large:${round4(residual)}（可能是合并展示段或窗口未按单窗返回）`,
      windows,
      windowConfs: q,
      blocks: [],
      residual: round4(residual),
    }
  }
  const blocks: ZhuqueBlockScore[] = b.map((raw, k) => ({
    index: k,
    windowIndexes: [k, k + 1],
    conf: round4(clamp01(raw)),
    rawStart: windows[k]!.rawStart,
    rawEnd: windows[k + 1]!.rawEnd,
  }))
  return {
    ok: true,
    windows,
    windowConfs: q,
    blocks,
    residual: round4(residual),
  }
}

/** 直接由逐窗 conf 解码块分（离线分析/测试用；不等价于带 position 的完整结果） */
export function decodeZhuqueBlockConfs(confs: number[]): { ok: boolean; blocks: number[]; residual: number; reason?: string } {
  const q = (confs || []).map(v => round4(clamp01(Number(v))))
  if (q.length < 2) return { ok: false, blocks: [], residual: 0, reason: 'too_few_windows' }
  const b: number[] = [q[0]!]
  for (let i = 1; i <= q.length - 2; i++) b.push(2 * q[i]! - b[i - 1]!)
  const residual = Math.abs(q[q.length - 1]! - b[b.length - 1]!)
  if (residual > DECODE_RESIDUAL_TOLERANCE) {
    return { ok: false, blocks: [], residual: round4(residual), reason: `residual_too_large:${round4(residual)}` }
  }
  return {
    ok: true,
    blocks: b.map(v => round4(clamp01(v))),
    residual: round4(residual),
  }
}

export type ZhuqueBlockTarget = {
  /** 0 起窗口号 */
  windowIndex: number
  rawStart: number
  rawEnd: number
  conf: number
  /** 该窗当前是否被判疑似（conf > windowThreshold，或标签为非 human） */
  suspected: boolean
  /** 改写优先级：ai=朱雀高置信 AI 段；suspected=疑似 AI 段；hot=为消除热块被顺带选中的邻窗 */
  priority: 'ai' | 'suspected' | 'hot'
  /** 改写该窗会覆盖到的热块（块号） */
  coversBlocks: number[]
  coversBlockConfs: number[]
}

export type ZhuqueBlockTargetPlan = {
  consistent: boolean
  reason?: string
  suspectedWindows: number[]
  /** 被朱雀直接判为 ai（label=1）的窗口号 */
  aiWindows: number[]
  /** 与疑似窗相邻、且块分 >= blockThreshold 的块（必须处理，才能让疑似窗落线） */
  hotBlocks: ZhuqueBlockScore[]
  /** 不挨着疑似窗、但块分 >= blockThreshold 的潜在热块（先记录不强制改） */
  latentHotBlocks: ZhuqueBlockScore[]
  targets: ZhuqueBlockTarget[]
  residual: number
}

/**
 * 选出「为消除当前疑似窗」必须改写的窗口（通用贪心覆盖，不绑词句/篇目）：
 * 1. 只看与疑似窗相邻的块，块分 >= blockThreshold 的记为热块；
 * 2. 每个候选窗会同时覆盖左右两个块（改 W_j 影响 B_{j-1}、B_j）；
 * 3. **优先级：先改朱雀标为 AI（label=1）的窗口/热块，再改疑似 AI（label=2）**；
 *    同一优先级内贪心选能覆盖最多未覆盖热块的窗，最少改动，不碰与热块无关的通过窗；
 * 4. 不在疑似窗邻域的贴线 human 窗（conf 0.45~0.50）不在目标里——解码后它们的相邻块并不热。
 * 5. 若无任何疑似窗（全窗 human = 100% 人工），targets 为空、潜在热块只记录：调用方应停止改写，
 *    不要动通过区或潜在热块（否则可能把相邻通过窗的平均分顶红）。
 */
export function selectZhuqueBlockTargets(
  decode: ZhuqueBlockDecodeResult,
  opts?: {
    windowThreshold?: number
    blockThreshold?: number
    maxWindows?: number
  },
): ZhuqueBlockTargetPlan {
  const windowThreshold = opts?.windowThreshold ?? ZHUQUE_WINDOW_SUSPECTED_THRESHOLD
  const blockThreshold = opts?.blockThreshold ?? ZHUQUE_HOT_BLOCK_THRESHOLD
  const maxWindows = Math.max(1, opts?.maxWindows ?? 4)
  const base: ZhuqueBlockTargetPlan = {
    consistent: decode.ok,
    reason: decode.reason,
    suspectedWindows: [],
    aiWindows: [],
    hotBlocks: [],
    latentHotBlocks: [],
    targets: [],
    residual: decode.residual,
  }
  if (!decode.ok || !decode.blocks.length) return base

  const aiWindows = decode.windows
    .filter(w => w.labelName === 'ai')
    .map(w => w.index)
  const aiSet = new Set(aiWindows)
  const suspected = decode.windows
    .filter(w => w.conf > windowThreshold || w.labelName !== 'human')
    .map(w => w.index)
  const suspectedSet = new Set(suspected)
  const contributing = new Set<number>()
  for (const i of suspected) {
    if (i - 1 >= 0 && i - 1 < decode.blocks.length) contributing.add(i - 1)
    if (i < decode.blocks.length) contributing.add(i)
  }
  const hotIndexes = new Set<number>()
  for (const k of contributing) {
    if ((decode.blocks[k]?.conf ?? 0) >= blockThreshold) hotIndexes.add(k)
  }
  const hotBlocks = [...hotIndexes].sort((a, b) => a - b).map(k => decode.blocks[k]!)
  const latentHotBlocks = decode.blocks
    .filter(b => !hotIndexes.has(b.index) && b.conf >= blockThreshold)

  // 与 AI 窗口（label=1）相邻的热块：第一优先级；其余热块（疑似 AI 邻域）第二优先级
  const aiHotIndexes = new Set<number>()
  for (const k of hotIndexes) {
    const block = decode.blocks[k]!
    if (aiSet.has(block.windowIndexes[0]) || aiSet.has(block.windowIndexes[1])) aiHotIndexes.add(k)
  }
  const suspectedHotIndexes = new Set<number>()
  for (const k of hotIndexes) {
    if (!aiHotIndexes.has(k)) suspectedHotIndexes.add(k)
  }

  // 贪心覆盖：每窗覆盖 B_{j-1}, B_j；AI 窗口 > 疑似窗口 > 邻接通过窗
  const coversAllOf = (j: number): number[] => {
    const out: number[] = []
    if (hotIndexes.has(j - 1)) out.push(j - 1)
    if (hotIndexes.has(j)) out.push(j)
    return out
  }
  const windowRank = (j: number): number => (aiSet.has(j) ? 0 : suspectedSet.has(j) ? 1 : 2)
  const chosen: number[] = []
  const covered = new Set<number>()
  const pickFrom = (targetHot: Set<number>) => {
    const uncovered = new Set([...targetHot].filter(k => !covered.has(k)))
    while (uncovered.size && chosen.length < maxWindows) {
      let best: { j: number; rank: number; gain: number; conf: number } | null = null
      for (let j = 0; j < decode.windows.length; j++) {
        if (chosen.includes(j)) continue
        const covers = coversAllOf(j).filter(k => uncovered.has(k))
        if (!covers.length) continue
        const rank = windowRank(j)
        const conf = decode.windows[j]!.conf
        if (
          !best
          || rank < best.rank
          || (rank === best.rank && covers.length > best.gain)
          || (rank === best.rank && covers.length === best.gain && conf > best.conf)
          || (rank === best.rank && covers.length === best.gain && conf === best.conf && j < best.j)
        ) {
          best = { j, rank, gain: covers.length, conf }
        }
      }
      if (!best) break
      chosen.push(best.j)
      for (const k of coversAllOf(best.j)) {
        covered.add(k)
        uncovered.delete(k)
      }
    }
  }
  // 先把 AI 段邻域热块改掉，再用剩余名额处理疑似 AI 热块
  pickFrom(aiHotIndexes)
  pickFrom(suspectedHotIndexes)

  chosen.sort((a, b) => a - b)
  const targets: ZhuqueBlockTarget[] = chosen.map((j) => {
    const w = decode.windows[j]!
    const covers = coversAllOf(j)
    const priority: ZhuqueBlockTarget['priority'] = aiSet.has(j)
      ? 'ai'
      : suspectedSet.has(j) ? 'suspected' : 'hot'
    return {
      windowIndex: j,
      rawStart: w.rawStart,
      rawEnd: w.rawEnd,
      conf: w.conf,
      suspected: suspectedSet.has(j),
      priority,
      coversBlocks: covers,
      coversBlockConfs: covers.map(k => decode.blocks[k]!.conf),
    }
  })
  return {
    ...base,
    suspectedWindows: suspected,
    aiWindows,
    hotBlocks,
    latentHotBlocks,
    targets,
  }
}

export type ZhuqueBlockProbe = {
  text: string
  /** 探针提交后会返回几个窗（中间窗 3 个、首尾窗 2 个） */
  windowCount: 2 | 3
  /** 被替换的窗口序号（0 起） */
  windowIndex: number
  /** 候选窗与原子窗原始字符数是否一致（探针精确对位的前提） */
  lengthMatched: boolean
  originalRawLength: number
  replacementRawLength: number
  /** 该探针能读出的块号 */
  coversBlocks: number[]
}

/**
 * 构造块级探针文本：
 * - 中间窗：W_{i-1} + W_i' + W_{i+1}（3 窗），返回 p[0]=B_{i-1}'、p[2]=B_i'；
 * - 首窗：W_0' + W_1（2 窗），返回 p[0]=B_0'；
 * - 尾窗：W_{N-2} + W_{N-1}'（2 窗），返回 p[0]=B_{N-2}'。
 */
export function buildZhuqueBlockProbe(
  windows: Array<{ text: string }>,
  windowIndex: number,
  replacement: string,
): { ok: true; probe: ZhuqueBlockProbe } | { ok: false; reason: string } {
  const n = windows.length
  if (n < 2) return { ok: false, reason: 'too_few_windows' }
  const i = Number(windowIndex)
  if (!Number.isInteger(i) || i < 0 || i >= n) return { ok: false, reason: 'invalid_window_index' }
  const original = String(windows[i]?.text ?? '')
  const repl = String(replacement ?? '')
  if (!repl.trim()) return { ok: false, reason: 'empty_replacement' }
  const lengthMatched = repl.length === original.length
  if (i === 0) {
    return {
      ok: true,
      probe: {
        text: repl + String(windows[1]?.text ?? ''),
        windowCount: 2,
        windowIndex: 0,
        lengthMatched,
        originalRawLength: original.length,
        replacementRawLength: repl.length,
        coversBlocks: [0],
      },
    }
  }
  if (i === n - 1) {
    return {
      ok: true,
      probe: {
        text: String(windows[n - 2]?.text ?? '') + repl,
        windowCount: 2,
        windowIndex: i,
        lengthMatched,
        originalRawLength: original.length,
        replacementRawLength: repl.length,
        coversBlocks: [n - 2],
      },
    }
  }
  return {
    ok: true,
    probe: {
      text: String(windows[i - 1]?.text ?? '') + repl + String(windows[i + 1]?.text ?? ''),
      windowCount: 3,
      windowIndex: i,
      lengthMatched,
      originalRawLength: original.length,
      replacementRawLength: repl.length,
      coversBlocks: [i - 1, i],
    },
  }
}

export type ZhuqueBlockProbeCheck = {
  ok: boolean
  reason?: string
  windowConfs: number[]
  /** 从探针返回窗 conf 反解出的块分（顺序同 coversBlocks） */
  blockConfs: number[]
  /** 一致性误差（3 窗时 |p[1]-(p[0]+p[2])/2|；2 窗时 |p[1]-p[0]|） */
  residual: number
}

/** 解析探针返回：只提交 2~3 个窗，按公式直接读出新块分 */
export function parseZhuqueBlockProbeConfs(
  confs: number[],
  expectedWindowCount: 2 | 3,
): ZhuqueBlockProbeCheck {
  const q = (confs || []).map(v => round4(clamp01(Number(v))))
  if (q.length !== expectedWindowCount) {
    return {
      ok: false,
      reason: `window_count_mismatch:${q.length}/${expectedWindowCount}`,
      windowConfs: q,
      blockConfs: [],
      residual: 0,
    }
  }
  if (expectedWindowCount === 2) {
    const residual = round4(Math.abs(q[1]! - q[0]!))
    return {
      ok: residual <= DECODE_RESIDUAL_TOLERANCE,
      ...(residual > DECODE_RESIDUAL_TOLERANCE ? { reason: `residual_too_large:${residual}` } : {}),
      windowConfs: q,
      blockConfs: [q[0]!],
      residual,
    }
  }
  const bLeft = q[0]!
  const bRight = q[2]!
  const residual = round4(Math.abs(q[1]! - (bLeft + bRight) / 2))
  return {
    ok: residual <= DECODE_RESIDUAL_TOLERANCE,
    ...(residual > DECODE_RESIDUAL_TOLERANCE ? { reason: `residual_too_large:${residual}` } : {}),
    windowConfs: q,
    blockConfs: [bLeft, bRight],
    residual,
  }
}

/** 探针验收：新块分必须全部降下来且不超过目标线（默认 0.45，给 0.50 阈值留余量） */
export function isZhuqueBlockProbeAcceptable(args: {
  beforeBlockConfs: number[]
  after: ZhuqueBlockProbeCheck
  target?: number
  minDrop?: number
}): { ok: boolean; reason?: string } {
  if (!args.after.ok) return { ok: false, reason: args.after.reason || 'probe_inconsistent' }
  if (args.after.blockConfs.length !== args.beforeBlockConfs.length) {
    return { ok: false, reason: 'block_count_mismatch' }
  }
  const target = args.target ?? ZHUQUE_HOT_BLOCK_THRESHOLD
  const minDrop = args.minDrop ?? 0.005
  for (let i = 0; i < args.after.blockConfs.length; i++) {
    const before = args.beforeBlockConfs[i]!
    const after = args.after.blockConfs[i]!
    if (after > target + 1e-9) return { ok: false, reason: `block_${i}_still_hot:${after}` }
    if (after > before - minDrop) return { ok: false, reason: `block_${i}_not_lowered:${before}->${after}` }
  }
  return { ok: true }
}
