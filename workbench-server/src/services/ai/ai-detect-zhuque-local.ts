/**
 * 本地「朱雀同口径」文本分类（腾讯朱雀检测接口调用失败时的回退）。
 *
 * 目的：远程接口不可用（超时/网络/HTTP 错误/返回非 JSON）时，仍然输出与
 * `normalizeZhuqueApiResponse` 完全同形的 `ZhuqueDetectResult`——
 * 同样的约 260 原始字符句末窗口切分、逐窗 position / conf / label、
 * 「邻块均分」机制（p0=b0、p_i=(b_{i-1}+b_i)/2、p_N=b_{N-1}）、conf>0.50 判 suspected_ai、
 * labels_ratio 按原始字符权重、ratio_confidence=疑似+AI 字符占比、softmax_confidence 等，
 * 让下游（去 AI 味块解码/定位、疑似窗手术、结果展示/导出、复检比较）在接口挂掉时照常工作。
 *
 * 注意：这是启发式本地近似，不是官方模型；结果带 `local_fallback: true` 与 `analysis_note` 标注。
 * 块分（b_k）由窗口内确定性结构信号给出：novel-humanize-risk 风险分 + 显著问题审计里的固定句式/排版阻塞项。
 */
import { splitPlatformWindows } from '../../common/novel/ai-detect-window.js'
import { assessHumanizeWindowRisk } from '../../common/novel/novel-humanize-risk.js'
import { auditHumanizeStyle } from '../../common/novel/novel-humanize-style-audit.js'
import { countNovelChars } from '../../common/novel/novel-char-limit.js'
import type { ZhuqueDetectResult, ZhuqueLabel, ZhuqueSegment } from './ai-detect-zhuque.js'

/** 与本地平台窗口模拟一致的窗口口径（约 260 原始字符，句末切分） */
export const ZHUQUE_LOCAL_WINDOW_CHARS = 260
/** 与朱雀一致的疑似阈值：conf > 0.50 判 suspected_ai */
export const ZHUQUE_LOCAL_SUSPECTED_THRESHOLD = 0.5
/** 本地高置信 AI 线：conf >= 0.80 记 label=1（ai） */
export const ZHUQUE_LOCAL_AI_THRESHOLD = 0.8

function round4(v: number): number {
  return Math.round(v * 10000) / 10000
}

function clamp01(v: number): number {
  return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0
}

/** 确定性结构风险分 → 块分（0~1）：0 分约 0.05；≥3 分过疑似线；≥5 分到高置信 AI */
export function zhuqueLocalRiskToConf(score: number): number {
  return round4(clamp01(0.05 + Math.max(0, score) * 0.16))
}

/** 与朱雀 label 映射一致：0 人工 / 1 AI / 2 疑似 AI */
export function zhuqueLocalLabelFromConf(conf: number): { label: 0 | 1 | 2; label_name: ZhuqueLabel } {
  const c = clamp01(Number(conf) || 0)
  if (c >= ZHUQUE_LOCAL_AI_THRESHOLD) return { label: 1, label_name: 'ai' }
  if (c > ZHUQUE_LOCAL_SUSPECTED_THRESHOLD) return { label: 2, label_name: 'suspected_ai' }
  return { label: 0, label_name: 'human' }
}

/** 给「块文本」（相邻两窗拼接，或单窗）打结构风险分 */
function scoreBlockText(blockText: string): number {
  const flat = String(blockText || '').replace(/[\s\u3000]+/g, '')
  if (!flat) return 0
  let score = assessHumanizeWindowRisk(flat).score
  // 显著问题审计里的固定句式（不是…而是…/否定排比/套话）与标点排版（破折号>1/装饰符号）也是强信号
  const audit = auditHumanizeStyle({ candidate: String(blockText || ''), scope: 'segment' })
  const styleHits = audit.issues.filter(
    i => i.blocking && (i.category === 'pattern' || i.category === 'format'),
  ).length
  score += Math.min(3, styleHits)
  // 很短文本（尾窗/一句话）按篇幅折减：短句占比、纯旁白墙这类比例信号在小样本上不可靠，
  // 不能让 20~50 字的一句话单凭「全是短句」就被判成 AI。
  const lengthFactor = Math.min(1, flat.length / 120)
  return score * lengthFactor
}

export type ZhuqueLocalClassifyOptions = {
  isMerge?: boolean
  /** 远程调用已耗时（补进 elapsed_ms），未给时按本函数耗时 */
  elapsedMs?: number
  /** 触发本地回退的远程错误信息 */
  reason?: string
  windowChars?: number
}

export function classifyTextLocallyAsZhuque(
  text: string,
  opts?: ZhuqueLocalClassifyOptions,
): ZhuqueDetectResult {
  const startedAt = Date.now()
  const trimmed = String(text || '').trim()
  if (!trimmed) throw new Error('请输入待检测文本')
  const isMerge = opts?.isMerge === true
  const windowChars = opts?.windowChars ?? ZHUQUE_LOCAL_WINDOW_CHARS

  // 与远程提交同口径：trim 后按句末约 260 原始字符切窗，position 相对 trim 后文本连续递进
  const windows = splitPlatformWindows(trimmed, windowChars)
  const n = windows.length

  // 先算块分 b_k（相邻两窗拼块的文本本身决定块分，与朱雀机制一致）
  const blockConfs: number[] = []
  if (n === 1) {
    blockConfs.push(zhuqueLocalRiskToConf(scoreBlockText(windows[0]!.text)))
  } else {
    for (let k = 0; k < n - 1; k++) {
      const blockText = windows[k]!.text + windows[k + 1]!.text
      blockConfs.push(zhuqueLocalRiskToConf(scoreBlockText(blockText)))
    }
  }

  // 逐窗 conf = 相邻块分平均（p0=b0、p_i=(b_{i-1}+b_i)/2、p_N=b_{N-1}），
  // 保证 decodeZhuqueBlocks 解码回同一组块分（残差仅为 4 位取整误差）
  const windowConfs: number[] = []
  for (let i = 0; i < n; i++) {
    if (n === 1) windowConfs.push(blockConfs[0]!)
    else if (i === 0) windowConfs.push(blockConfs[0]!)
    else if (i === n - 1) windowConfs.push(blockConfs[n - 2]!)
    else windowConfs.push(round4((blockConfs[i - 1]! + blockConfs[i]!) / 2))
  }

  const windowSegments: ZhuqueSegment[] = windows.map((w, i) => {
    const conf = round4(clamp01(windowConfs[i]!))
    const { label, label_name } = zhuqueLocalLabelFromConf(conf)
    const pos: [number, number] = [
      Math.max(0, Math.round(w.char_start)),
      Math.max(0, Math.round(w.char_end)),
    ]
    return {
      order: i + 1,
      label,
      label_name,
      conf,
      text: w.text.trim(),
      position: pos,
      char_count: Math.max(0, pos[1] - pos[0]),
    }
  })

  // is_merge=true 时按朱雀「合并展示段」形式：相邻同标签窗合并为一个展示段（位置连续、conf 按字符加权）
  let segments: ZhuqueSegment[] = windowSegments
  if (isMerge && windowSegments.length > 1) {
    const merged: ZhuqueSegment[] = []
    for (const seg of windowSegments) {
      const last = merged[merged.length - 1]
      if (last && last.label === seg.label && last.position && seg.position) {
        const total = last.char_count + seg.char_count
        const conf = total > 0
          ? (last.conf * last.char_count + seg.conf * seg.char_count) / total
          : seg.conf
        last.conf = round4(clamp01(conf))
        last.position = [last.position[0], Math.max(last.position[1], seg.position[1])]
        last.char_count = Math.max(0, last.position[1] - last.position[0])
        last.text = `${last.text}\n${seg.text}`.trim()
      } else {
        merged.push({
          ...seg,
          position: seg.position ? [seg.position[0], seg.position[1]] : null,
        })
      }
    }
    segments = merged.map((s, i) => ({ ...s, order: i + 1 }))
  }

  const totalRaw = segments.reduce((a, s) => a + Math.max(0, s.char_count), 0)
  const shareOf = (pred: (s: ZhuqueSegment) => boolean): number => {
    if (totalRaw <= 0) return 0
    const chars = segments.filter(pred).reduce((a, s) => a + Math.max(0, s.char_count), 0)
    return round4(chars / totalRaw)
  }
  const humanRatio = shareOf(s => s.label_name === 'human')
  const aiRatio = shareOf(s => s.label_name === 'ai')
  const suspectedRatio = shareOf(s => s.label_name === 'suspected_ai')
  // 与朱雀一致：ratio_confidence = AI + 疑似 的原始字符占比（= ai_score / 100）
  const ratioConfidence = round4(clamp01(aiRatio + suspectedRatio))
  // 整体置信度：块分最高值（越大越可能命中风险）
  const softmaxConfidence = round4(clamp01(Math.max(...blockConfs, 0)))

  const elapsed = typeof opts?.elapsedMs === 'number' && Number.isFinite(opts.elapsedMs)
    ? Math.max(0, Math.round(opts.elapsedMs))
    : Date.now() - startedAt
  const reason = String(opts?.reason || '').trim()
  const note = [
    '本地近似分类（朱雀检测接口调用失败，已回退本地启发式）',
    `同口径：约 ${windowChars} 原始字符句末窗口 → 邻块均分 conf → conf>${ZHUQUE_LOCAL_SUSPECTED_THRESHOLD} 判疑似`,
    reason ? `远程失败原因：${reason.slice(0, 160)}` : '',
    '非官方检测结果，仅供改写定位参考',
  ].filter(Boolean).join('；')

  return {
    provider: 'zhuque',
    status: 'success',
    text_chars: countNovelChars(trimmed),
    is_merge: isMerge,
    softmax_confidence: softmaxConfidence,
    ratio_confidence: ratioConfidence,
    labels_ratio: {
      human: humanRatio,
      ai: aiRatio,
      suspected_ai: suspectedRatio,
      // 与官方 normalizeZhuqueApiResponse 一致的 raw 键（'0'/'1'/'2'）
      raw: {
        '0': humanRatio,
        '1': aiRatio,
        '2': suspectedRatio,
      },
    },
    segments,
    segment_count: segments.length,
    risk_segment_count: segments.filter(s => s.label_name !== 'human').length,
    usage: {
      total_tokens: null,
      makers_total_tokens: null,
    },
    detected_at: new Date().toISOString(),
    elapsed_ms: elapsed,
    analysis_note: note,
    msg: '',
    local_fallback: true,
    fallback_reason: reason || undefined,
  }
}
