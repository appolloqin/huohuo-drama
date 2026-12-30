/**
 * 章节页手动去 AI 味：只改当前正文文风，不按大纲重写情节。
 */
import type { TextBillingContext } from '../ai/ai.js'
import { mergeEpisodeMetadata } from '../../common/drama/episode-meta.js'
import {
  normalizeChapterReadableLayout,
  trimOuterChapterBlankLines,
} from '../../common/novel/novel-paragraph-format.js'
import {
  parseNovelMetadata,
  resolveAiHumanizeMax,
  type NovelMetadata,
} from '../../common/novel/novel-meta.js'
import { parseEpisodeMetadata } from '../../common/drama/episode-meta.js'
import { now } from '../../common/http/response.js'
import { saveChapterContent } from './novel-chapter-service.js'
import { updateNovelChapter } from './novel-route-service.js'
import { loadPrevChapterContentTail } from './novel-continuity.js'
import { runGuardedAiHumanize } from './novel-chapter-pipeline.js'

const MANUAL_HUMANIZE_FALLBACK_MAX = 3

export function requireChapterHumanizeText(text: string): string {
  // 先归一到平台标准阅读排版（顶格段落 + 段间空行）：检测/改写/落库都按同一份文本口径
  const normalized = normalizeChapterReadableLayout(trimOuterChapterBlankLines(text))
  if (!normalized.trim()) throw new Error('去 AI 味需要本章已有正文')
  return normalized
}

/**
 * 手动改写落库前的阅读排版归一：顶格段落 + 段间空一行，去掉段首全角缩进/行尾空白。
 * 只改排版，不再保留 `　　` 缩进或单换行挤在一起的格式（缩进/空格不是朱雀得分手段）。
 */
export function formatManualHumanizeLayout(text: string): string {
  return normalizeChapterReadableLayout(text)
}

/** 手动按钮不受「关闭自动去AI味 / 轮次为 0 / 站内分低于目标」限制 */
export function metaForManualHumanize(meta: NovelMetadata): NovelMetadata {
  const max = resolveAiHumanizeMax(meta)
  return {
    ...meta,
    ai_humanize_auto: true,
    ai_humanize_max: max >= 1 ? max : MANUAL_HUMANIZE_FALLBACK_MAX,
  }
}

export async function manualHumanizeNovelChapter(args: {
  dramaId: number
  episodeId: number
  chapterNumber: number
  dramaMetadata: string | null
  episodeMetadata: string | null
  chapterOutline?: string
  text: string
  billing?: TextBillingContext
}) {
  const text = requireChapterHumanizeText(args.text)
  const meta = metaForManualHumanize(parseNovelMetadata(args.dramaMetadata))
  const prevTail = args.chapterNumber >= 2
    ? await loadPrevChapterContentTail(args.dramaId, args.chapterNumber)
    : ''
  // 上次去 AI 味保存时记录的未合格分段：本次点击优先继续改这些片段。
  const previousDetection = parseEpisodeMetadata(args.episodeMetadata).ai_detection
  const previousZhuqueRemaining = previousDetection?.zhuque_detection?.remaining ?? []
  const humanizeOut = await runGuardedAiHumanize({
    content: text,
    episodeId: args.episodeId,
    chapterNumber: args.chapterNumber,
    meta,
    billing: args.billing,
    prevTail,
    chapterOutline: args.chapterOutline,
    force: true,
    previousZhuqueRemaining,
  })

  // 手动按钮必须有可见结果：所有轮次都没产出可用改写时直接报错，前端保留原稿并提示原因
  if (humanizeOut.content.trim() === text.trim() && humanizeOut.humanize_attempts > 0) {
    const reason = humanizeOut.reverted_reason
      || humanizeOut.ai_detection?.humanize_warning
      || '去 AI 味未产生有效改写，已保留原稿'
    throw new Error(reason)
  }

  const finalContent = formatManualHumanizeLayout(trimOuterChapterBlankLines(humanizeOut.content))
  const saved = saveChapterContent({
    dramaId: args.dramaId,
    episodeId: args.episodeId,
    chapterNumber: args.chapterNumber,
    content: finalContent,
    existingMetadata: args.episodeMetadata,
  })
  const metadata = mergeEpisodeMetadata(saved.metadata, {
    ...(humanizeOut.ai_detection ? { ai_detection: humanizeOut.ai_detection } : {}),
    ...(humanizeOut.causal_change_record
      ? { causal_change_record: humanizeOut.causal_change_record }
      : {}),
  })
  await updateNovelChapter(args.episodeId, {
    content: saved.content,
    contentBlobPath: saved.contentBlobPath,
    metadata,
    updatedAt: now(),
  })

  return {
    content: finalContent,
    ai_detection: humanizeOut.ai_detection,
    causal_change_record: humanizeOut.causal_change_record ?? null,
    humanize_attempts: humanizeOut.humanize_attempts,
  }
}
