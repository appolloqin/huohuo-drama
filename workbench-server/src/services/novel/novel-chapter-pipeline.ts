import type { TextBillingContext } from '../ai/ai.js'
import {
  checkNovelChapterContinuity,
  buildContinuityFixPrompt,
  formatCheckProgressHints,
} from './novel-continuity-check.js'
import { patchNovelChapterContinuity } from './novel-continuity-patch.js'
import { finalizeChapterContinuity } from './novel-continuity.js'
import { applyNovelMemoryFromChapter } from './novel-memory/index.js'
import {
  updateCausalChainFromChapter,
  isCausalChainEnabled,
  detachChangeRecordForStorage,
  ensureCausalChangeRecordAppended,
  needsCausalChangeRecordFix,
  isOnlyCausalChangeRecordIssue,
  hasValidChangeRecord,
  resolveFullChapterForAudit,
} from './novel-causal-chain/index.js'
import { hashNovelContent } from '../ai/ai-text-detection.js'
import {
  mergeEpisodeMetadata,
  parseEpisodeMetadata,
  type ZhuqueHumanizeRemainingItem,
} from '../../common/drama/episode-meta.js'
import * as episodesRepo from '../../db/repos/episodes/index.js'
import { now } from '../../common/http/response.js'
import {
  resolveNovelGenreSkillKey,
  type NovelMetadata,
} from '../../common/novel/novel-meta.js'
import { resolveContinuityRewriteMax, resolveContinuityStagnantStreak } from '../../common/novel/novel-meta.js'
import type { NovelContinuityLedger } from '../../common/novel/novel-continuity-state.js'
import type { ContinuityCheckResult, ContinuityRewriteLogEntry } from '../../common/novel/novel-continuity-state.js'
import { continuityRuleLabel } from '../../common/novel/novel-continuity-rules.js'
import { logTaskError, logTaskWarn } from '../../common/task/task-logger.js'
import { enforceAssembledLengthFloor, countNovelChars, assertNovelChapterLengthBand } from '../../common/novel/novel-char-limit.js'

/** ??/?????????????????????????? UI */
function buildHardRejectContinuityCheck(
  reasons: Array<{ code: string; message: string }>,
): ContinuityCheckResult {
  const softCodes = new Set([
    'outline_boundary_model',
    'chapter_event_replay',
    'draft_orphan_replay',
    'catalyst_agency_fail',
    'chapter_forward_seam_copy',
    'brief_pacing',
    'brief_pending_overshoot',
    'named_as_generic_epithet',
    'head_orphan_span',
    'named_as_generic',
    'opening_mid_dialogue',
    'opening_unexplained_name',
    'early_beats_missing',
    'weather_process_soft',
  ])
  const hardReasons = reasons.filter(r => !softCodes.has(r.code || ''))
  const use = hardReasons.length ? hardReasons : reasons
  const reasonText = use.map(r => r.message).filter(Boolean).join(';')
  return {
    passed: false,
    score: 0,
    summary: reasonText || 'outline/seam hard reject',
    conflicts: use.map(r => r.message).filter(Boolean),
    blocking_items: use.map(r => {
      const rule = r.code || 'chapter_seam_replay'
      const soft = softCodes.has(rule)
      return {
        rule,
        label: continuityRuleLabel(rule),
        message: r.message,
        layer: (soft ? 'model' : 'hard') as 'hard' | 'model',
      }
    }),
    checked_at: new Date().toISOString(),
    content_hash: hashNovelContent(`hard_reject:${reasonText}`),
  }
}

import { generateNovelChapterFull } from './novel-writing.js'
import { normalizeNovelTemporalNumerals } from '../../common/novel/novel-temporal-numerals.js'
import {
  assertNovelProseLayoutContract,
  enforceNovelProseDeliveryLayout,
} from '../../common/novel/novel-paragraph-format.js'
import {
  ContinuityRewriteAbortError,
  type ContinuityAbortReason,
} from './novel-continuity-errors.js'
import { runChapterCraftPipelineHook } from './novel-chapter-craft-hook.js'
import { runChapterReviewPipelineHook } from './novel-chapter-review-hook.js'
import { maybeFixChapterSeamOpening } from './novel-chapter-seam-fix.js'
import { maybeFixOutlineCompliance } from './novel-outline-compliance-fix.js'
import { maybeRepairNovelReplacementChars } from './novel-replacement-char-fix.js'
import { alignNovelChapterOutlineBoundary } from './novel-outline-boundary.js'
import { resolveEffectiveChapterTarget } from './novel-chapter-target.js'
import { runNovelChapterAiHumanizeHook } from './novel-chapter-ai-humanize-hook.js'
import { loadPrevChapterContentTail } from './novel-continuity.js'
import { detectChapterSeamColdOpen } from './novel-chapter-seam.js'
import type { EpisodeAiDetection } from '../../common/drama/episode-meta.js'

/** 去AI味前排版（默认软修复）；合同仍不过只打日志，不打断末两环。 */
function enforceLayoutBeforeHumanize(content: string, chapterNumber: number): string {
  const out = enforceNovelProseDeliveryLayout(content)
  const gate = assertNovelProseLayoutContract(out)
  if (!gate.ok) {
    logTaskWarn('Novel', 'layout-soft-fail-before-humanize', {
      chapterNumber,
      reasons: gate.reasons.slice(0, 4),
    })
  }
  return out
}

/**
 * 流式后处理降级后仍须跑末两环：去AI味检测 + 平台审稿。
 * 避免「审校中途抛错 → 正文落库但无 AI 检测/审稿」。
 */
export async function runNovelChapterDegradedTail(args: {
  content: string
  dramaId: number
  episodeId: number
  chapterNumber: number
  dramaTitle: string
  meta: NovelMetadata
  chapterOutline?: string
  billing?: TextBillingContext
  onProgress?: (status: string) => void
}): Promise<{
  content: string
  ai_detection: EpisodeAiDetection | null
  chapter_review: import('./novel-chapter-review.js').ChapterReviewResult | null
}> {
  const {
    dramaId, episodeId, chapterNumber, dramaTitle, meta, chapterOutline, billing, onProgress,
  } = args
  let content = enforceLayoutBeforeHumanize(args.content, chapterNumber)
  const prevTail = chapterNumber >= 2
    ? await loadPrevChapterContentTail(dramaId, chapterNumber, 1600)
    : ''
  const humanizeOut = await runGuardedAiHumanize({
    content,
    episodeId,
    chapterNumber,
    meta,
    billing,
    onProgress,
    prevTail,
    chapterOutline,
  })
  content = humanizeOut.content
  let chapterReview: import('./novel-chapter-review.js').ChapterReviewResult | null = null
  if (content.trim()) {
    onProgress?.('平台审稿中…')
    chapterReview = await runChapterReviewPipelineHook({
      content,
      episodeId,
      chapterNumber,
      dramaTitle,
      meta,
      chapterOutline,
      billing: billing ? { ...billing, reason: '小说章节平台审稿（降级补跑）' } : undefined,
    })
  }
  return {
    content,
    ai_detection: humanizeOut.ai_detection,
    chapter_review: chapterReview,
  }
}

/**
 * 去AI味（含章缝防护回退）。管线末环之一：须在大纲合规 + 一致性通过之后、平台审稿之前调用。
 */
export async function runGuardedAiHumanize(args: {
  content: string
  episodeId: number
  chapterNumber: number
  meta: NovelMetadata
  billing?: TextBillingContext
  onProgress?: (status: string) => void
  prevTail: string
  chapterOutline?: string
  force?: boolean
  /** 上次去 AI 味记录仍未合格的分段（手动继续处理） */
  previousZhuqueRemaining?: ZhuqueHumanizeRemainingItem[]
}): Promise<{
  content: string
  ai_detection: EpisodeAiDetection | null
  causal_change_record?: string | null
  humanize_attempts: number
  /** 改写稿被护栏回退到原稿时的具体原因（面板/接口报错直接展示） */
  reverted_reason?: string
}> {
  const {
    episodeId, chapterNumber, meta, billing, onProgress, prevTail, chapterOutline,
  } = args
  const beforeHumanize = args.content
  let revertedReason: string | undefined
  try {
    const beforeCold = chapterNumber >= 2 && !!detectChapterSeamColdOpen({
      content: beforeHumanize,
      chapterNumber,
      prevChapterTail: prevTail,
      chapterOutline,
    })
    const humanizeOut = await runNovelChapterAiHumanizeHook({
      content: beforeHumanize,
      episodeId,
      chapterNumber,
      meta,
      billing,
      onProgress,
      force: args.force,
      previousZhuqueRemaining: args.previousZhuqueRemaining,
    })
    let content = humanizeOut.content
    let aiDetection = humanizeOut.ai_detection
    const afterColdHit = chapterNumber >= 2
      ? detectChapterSeamColdOpen({
          content,
          chapterNumber,
          prevChapterTail: prevTail,
          chapterOutline,
        })
      : null
    const afterCold = !!afterColdHit
    if (afterCold && !beforeCold) {
      logTaskWarn('Novel', 'humanize-reverted-cold-open', { chapterNumber, message: afterColdHit.message })
      content = beforeHumanize
      revertedReason = `去 AI 味改写稿未通过章缝冷开篇校验：${afterColdHit.message || '开篇未承接上章或未进入本章前段拍点'}`
    }
    if (chapterNumber >= 2 && prevTail.trim()) {
      const { stripSeamReplayOpening, detectChapterSeamReplay } = await import('./novel-chapter-seam.js')
      const isLexicalSeam = (msg?: string) => !!msg && /高度重合|字面/.test(msg || '')
      const beforeSeam = detectChapterSeamReplay({
        content: beforeHumanize,
        chapterNumber,
        prevChapterTail: prevTail,
        chapterOutline,
      })
      const afterSeam = detectChapterSeamReplay({
        content,
        chapterNumber,
        prevChapterTail: prevTail,
        chapterOutline,
      })
      if (afterSeam && isLexicalSeam(afterSeam.message) && !isLexicalSeam(beforeSeam?.message)) {
        logTaskWarn('Novel', 'humanize-reverted-seam-replay', { chapterNumber, message: afterSeam.message })
        content = beforeHumanize
        revertedReason = `去 AI 味改写稿开头与上章末尾高度重合（章缝回放）：${afterSeam.message || '需改写开头承接方式'}`
      } else if (afterSeam && isLexicalSeam(afterSeam.message)) {
        const purged = stripSeamReplayOpening({
          content,
          chapterNumber,
          prevChapterTail: prevTail,
          chapterOutline,
        })
        if (purged.stripped) {
          logTaskWarn('Novel', 'humanize-seam-replay-purged', { chapterNumber })
          content = purged.text
        }
      }
    }
    // 护栏把正文回退到原稿后，hook 落库的 ai_detection 对应的是被丢弃的改写稿，
    // 与当前正文口径不一致：清掉，避免面板显示错误分数/轮次。
    if (revertedReason && content === beforeHumanize) {
      aiDetection = null
      try {
        const ep = await episodesRepo.findEpisodeById(episodeId)
        const metadata = mergeEpisodeMetadata(ep?.metadata, { ai_detection: undefined })
        await episodesRepo.updateEpisode(episodeId, { metadata, updatedAt: now() })
      } catch { /* ignore */ }
    }
    return {
      content,
      ai_detection: aiDetection,
      causal_change_record: content === beforeHumanize
        ? undefined
        : humanizeOut.causal_change_record,
      humanize_attempts: humanizeOut.humanize_attempts,
      reverted_reason: revertedReason,
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    logTaskWarn('Novel', 'ai-humanize-hook-failed', { chapterNumber, error: msg })
    try {
      const ep = await episodesRepo.findEpisodeById(episodeId)
      const metadata = mergeEpisodeMetadata(ep?.metadata, { ai_detection: undefined })
      await episodesRepo.updateEpisode(episodeId, { metadata, updatedAt: now() })
    } catch { /* ignore */ }
    return {
      content: beforeHumanize,
      ai_detection: null,
      humanize_attempts: 0,
    }
  }
}

async function runOutlineComplianceGate(args: {
  content: string
  dramaId: number
  chapterNumber: number
  chapterOutline?: string
  writingBrief?: string
  existingText?: string
  mode?: 'generate' | 'rewrite' | 'continue'
  targetLength?: number
  billing?: TextBillingContext
  onProgress?: (status: string) => void
  novelGenreSkillKey?: string
}): Promise<{
  content: string
  report: import('./novel-outline-compliance-fix.js').OutlineComplianceReport
  stillCold: boolean
}> {
  const userTarget = Math.min(20000, Math.max(500, Number(args.targetLength) || 3000))
  const beatTarget = resolveEffectiveChapterTarget({
    chapterOutline: args.chapterOutline,
    userTarget,
  })
  const target = beatTarget.effectiveTarget
  const briefAlign = alignNovelChapterOutlineBoundary({
    chapterOutline: args.chapterOutline,
    writingBrief: args.writingBrief,
    existingText: args.existingText || args.content,
    mode: args.mode,
    chapterNumber: args.chapterNumber,
  })
  args.onProgress?.('?????????')
  try {
    const outlineFix = await maybeFixOutlineCompliance({
      content: args.content,
      dramaId: args.dramaId,
      chapterNumber: args.chapterNumber,
      chapterOutline: args.chapterOutline,
      writingBrief: briefAlign.alignedBrief || undefined,
      existingText: args.existingText || args.content,
      billing: args.billing,
      userTarget,
      minLen: briefAlign.endpointPending ? Math.round(target * 0.82) : Math.round(target * 0.9),
      maxLen: Math.round(target * 1.12),
      onProgress: args.onProgress,
      mode: args.mode === 'continue' ? 'continue' : args.mode === 'generate' ? 'generate' : 'rewrite',
      novelGenreSkillKey: args.novelGenreSkillKey,
    })
    const stillCold = outlineFix.reasons.some(r => r.code === 'chapter_seam_cold_open')
    return {
      content: outlineFix.content,
      report: {
        passed: outlineFix.passed,
        attempts: outlineFix.attempts,
        reasons: outlineFix.reasons,
        hardReject: outlineFix.hardReject,
      },
      stillCold,
    }
  } catch (err: unknown) {
    logTaskWarn('Novel', 'outline-compliance-gate-llm-failed', {
      chapterNumber: args.chapterNumber,
      error: err instanceof Error ? err.message : String(err),
    })
    const { detectOutlineCompliance } = await import('./novel-outline-compliance.js')
    const detected = detectOutlineCompliance({
      content: args.content,
      chapterOutline: args.chapterOutline || '',
      chapterNumber: args.chapterNumber,
      writingBrief: briefAlign.alignedBrief || args.writingBrief,
    })
    const reasons = detected.reasons
    return {
      content: args.content,
      report: {
        passed: detected.ok,
        attempts: 0,
        reasons,
        // LLM 失败时：机械越界不再 hardReject（避免伪造 continuity score=0）；仅空正文/真冷开篇硬拒由其它路径处理
        hardReject: false,
      },
      stillCold: false,
    }
  }
}

export type NovelChapterPipelineResult = {
  content: string
  check: ContinuityCheckResult | null
  ledger: NovelContinuityLedger | null
  rewritten: boolean
  rewrite_attempts: number
  globalUpdated: boolean
  /** ????????????????????? metadata */
  causal_change_record?: string
  craft?: import('./novel-chapter-craft-check.js').ChapterCraftResult | null
  outline_compliance?: import('./novel-outline-compliance-fix.js').OutlineComplianceReport | null
  ai_detection?: EpisodeAiDetection | null
  chapter_review?: import('./novel-chapter-review.js').ChapterReviewResult | null
  hard_reject?: boolean
}

type GenerateArgs = Parameters<typeof generateNovelChapterFull>[0]

export async function postProcessNovelChapterContent(args: {
  content: string
  dramaId: number
  episodeId: number
  chapterNumber: number
  dramaTitle: string
  meta: NovelMetadata
  chapterOutline?: string
  billing?: TextBillingContext
  skipCheck?: boolean
  /** ???????????/????? */
  generateArgs?: GenerateArgs
  /** ????????? SSE? */
  onProgress?: (status: string) => void
}): Promise<{
  content: string
  check: ContinuityCheckResult | null
  ledger: NovelContinuityLedger | null
  craft: import('./novel-chapter-craft-check.js').ChapterCraftResult | null
  causal_change_record?: string
  outline_compliance?: import('./novel-outline-compliance-fix.js').OutlineComplianceReport | null
  ai_detection?: EpisodeAiDetection | null
  chapter_review?: import('./novel-chapter-review.js').ChapterReviewResult | null
  hard_reject?: boolean
}> {
  const {
    dramaId, episodeId, chapterNumber, dramaTitle, meta, chapterOutline, billing, skipCheck,
    generateArgs, onProgress,
  } = args

  let content = args.content
  const assembledBaseline = args.content
  // ??????????????????????????? generateNovelChapterFull?
  if (chapterNumber >= 2) {
    try {
      const prevForPurge = await loadPrevChapterContentTail(dramaId, chapterNumber, 1600)
      const { stripSeamReplayOpening } = await import('./novel-chapter-seam.js')
      const purged = stripSeamReplayOpening({
        content,
        chapterNumber,
        prevChapterTail: prevForPurge,
        chapterOutline,
      })
      if (purged.stripped) {
        content = purged.text
        logTaskWarn('Novel', 'post-process-seam-purged-on-entry', { chapterNumber })
      }
    } catch { /* ignore */ }
  }
  let check: ContinuityCheckResult | null = null
  let outlineCompliance: import('./novel-outline-compliance-fix.js').OutlineComplianceReport | null = null

  /** 与正文分离的变更记录；审校临时拼接，禁止写回 content */
  let workingChangeRecord: string | undefined

  const runStreamContinuityCheck = async (reason: string) => {
    // 写章不附变更记录：审前固定补一次（正文 / 记录分离）
    if (isCausalChainEnabled(meta)) {
      onProgress?.('生成变更记录')
      const ensured = await ensureCausalChangeRecordAppended({
        content,
        chapterNumber,
        force: true,
        storedChangeRecord: workingChangeRecord,
        billing: billing ? { ...billing, reason: `流式审校前生成变更记录（${reason}）` } : undefined,
      })
      content = ensured.prose
      if (ensured.changeBlock) workingChangeRecord = ensured.changeBlock
    }
    return checkNovelChapterContinuity({
      content: resolveFullChapterForAudit(content, workingChangeRecord),
      chapterNumber,
      dramaId,
      dramaTitle,
      meta,
      chapterOutline,
      billing: billing ? { ...billing, reason: `小说一致性审校${reason}` } : undefined,
    })
  }

  if (!skipCheck) {
    let checkResult = await runStreamContinuityCheck('')
    check = checkResult
    // ????/????????????????????????
    const seamHit = (checkResult.blocking_items || []).some(i => i.rule === 'chapter_seam_replay')
      || (checkResult.conflicts || []).some(c => /章缝|回放|chapter_seam_replay/.test(c))
    if (seamHit && chapterNumber >= 2) {
      const fixed = await maybeFixChapterSeamOpening({
        content,
        dramaId,
        chapterNumber,
        chapterOutline,
        billing: billing ? { ...billing, reason: '????????' } : undefined,
        novelGenreSkillKey: resolveNovelGenreSkillKey(meta),
      })
      if (fixed.fixed) {
        content = fixed.content
        logTaskWarn('Novel', 'post-process-seam-opening-fixed', { chapterNumber })
        checkResult = await runStreamContinuityCheck('???????')
        check = checkResult
      }
    }
    await saveContinuityCheck(episodeId, check)
  }

  // Craft / 章缝 / 爽型同构：上章取更长尾（同构需覆盖中段撕契等，不只章末）
  const prevTail = chapterNumber >= 2
    ? await loadPrevChapterContentTail(dramaId, chapterNumber, 4000)
    : ''
  {
    const gate = await runOutlineComplianceGate({
      content,
      dramaId,
      chapterNumber,
      chapterOutline,
      writingBrief: generateArgs?.prompt,
      existingText: content,
      mode: generateArgs?.mode || 'generate',
      targetLength: generateArgs?.targetLength,
      billing,
      onProgress,
      novelGenreSkillKey: resolveNovelGenreSkillKey(meta),
    })

    content = gate.content
    outlineCompliance = gate.report
    // 大纲未过关：不去AI味、不审稿
    if (gate.report.hardReject) {
      logTaskWarn('Novel', 'post-process-outline-hard-reject', {
        chapterNumber,
        codes: gate.report.reasons.map(r => r.code),
        chars: countNovelChars(content),
      })
      if (!skipCheck) {
        check = buildHardRejectContinuityCheck(gate.report.reasons)
        await saveContinuityCheck(episodeId, check)
      }
      return {
        content: '',
        check,
        ledger: null,
        craft: null,
        outline_compliance: outlineCompliance,
        ai_detection: null,
        hard_reject: true,
      }
    }
  }

  let craft: import('./novel-chapter-craft-check.js').ChapterCraftResult | null = null
  if (generateArgs) {
    const { loadPrevChapterEndSnapshot } = await import('./novel-chapter-end-snapshot.js')
    const prevSnapshot = chapterNumber >= 2
      ? await loadPrevChapterEndSnapshot(dramaId, chapterNumber)
      : null
    const blockStructureRewrite = !!outlineCompliance?.reasons.some(
      r => r.code === 'chapter_seam_cold_open',
    )
    const beforeCraft = content
    const craftOut = await runChapterCraftPipelineHook({
      content,
      generateArgs: {
        ...generateArgs,
        existingText: content,
        mode: 'rewrite',
        includeNextChapter: generateArgs.includeNextChapter ?? generateArgs.mode === 'rewrite',
      },
      dramaId,
      episodeId,
      chapterNumber,
      dramaTitle,
      meta,
      chapterOutline,
      billing,
      prevChapterTail: prevTail,
      prevSnapshot,
      blockStructureRewrite,
    })
    content = craftOut.content
    craft = craftOut.craft
    // Craft ???????????????????
    if (chapterNumber >= 2 && craftOut.rewritten) {
      const { detectChapterSeamReplay } = await import('./novel-chapter-seam.js')
      const after = detectChapterSeamReplay({
        content,
        chapterNumber,
        prevChapterTail: prevTail,
        chapterOutline,
        prevSnapshot,
      })
      const beforeHit = detectChapterSeamReplay({
        content: beforeCraft,
        chapterNumber,
        prevChapterTail: prevTail,
        chapterOutline,
        prevSnapshot,
      })
      if (after && !beforeHit) {
        logTaskWarn('Novel', 'craft-reverted-seam-replay', { chapterNumber })
        content = beforeCraft
      }
    }
  }

  // Craft 后若仍冷开篇：先大纲再修（必须在去AI味之前）
  if (
    chapterNumber >= 2
    && detectChapterSeamColdOpen({
      content,
      chapterNumber,
      prevChapterTail: prevTail,
      chapterOutline,
    })
  ) {
    logTaskWarn('Novel', 'post-process-outline-recheck-before-humanize', { chapterNumber })
    const gate = await runOutlineComplianceGate({
      content,
      dramaId,
      chapterNumber,
      chapterOutline,
      writingBrief: generateArgs?.prompt,
      existingText: content,
      mode: generateArgs?.mode || 'generate',
      targetLength: generateArgs?.targetLength,
      billing,
      onProgress,
      novelGenreSkillKey: resolveNovelGenreSkillKey(meta),
    })
    content = gate.content
    outlineCompliance = {
      passed: gate.report.passed,
      attempts: (outlineCompliance?.attempts || 0) + gate.report.attempts,
      reasons: gate.report.reasons,
      hardReject: gate.report.hardReject,
    }
    if (gate.report.hardReject) {
      logTaskWarn('Novel', 'post-process-outline-hard-reject-before-humanize', {
        chapterNumber,
        codes: gate.report.reasons.map(r => r.code),
      })
      if (!skipCheck) {
        check = buildHardRejectContinuityCheck(gate.report.reasons)
        await saveContinuityCheck(episodeId, check)
      }
      return {
        content: '',
        check,
        ledger: null,
        craft,
        outline_compliance: outlineCompliance,
        ai_detection: null,
        hard_reject: true,
      }
    }
  }

  // 去AI味前：恢复删毒/Craft 碎片 + 一致性终审（未通过则不去AI味/审稿）
  {
    const target = Math.min(20000, Math.max(500, Number(generateArgs?.targetLength) || 3000))
    const minLen = Math.round(target * 0.88)
    const floored = enforceAssembledLengthFloor({
      assembled: assembledBaseline,
      candidate: content,
      minLen,
    })
    if (floored.rejected) {
      logTaskWarn('Novel', 'pre-humanize-restored-from-assembled', {
        chapterNumber,
        assembled: countNovelChars(assembledBaseline),
        candidate: countNovelChars(content),
        floor: floored.floor,
      })
      content = floored.text
    }
  }

  if (!skipCheck) {
    if (!content.trim()) {
      const emptyReasons = outlineCompliance?.reasons?.length
        ? outlineCompliance.reasons
        : [{
            code: 'outline_endpoint_overshoot',
            message: '删毒/修正后无有效正文，未落库；请按本章大纲重写',
          }]
      check = buildHardRejectContinuityCheck(emptyReasons)
      await saveContinuityCheck(episodeId, check)
      return {
        content: '',
        check,
        ledger: null,
        craft,
        outline_compliance: outlineCompliance,
        ai_detection: null,
        hard_reject: true,
      }
    }
    const afterHooks = await runStreamContinuityCheck('hooks')
    check = afterHooks
    await saveContinuityCheck(episodeId, check)
    if (check.passed === false) {
      logTaskWarn('Novel', 'post-process-continuity-fail-skip-humanize', {
        chapterNumber,
        score: check.score,
        rules: (check.blocking_items || []).map((i: { rule?: string }) => i.rule).slice(0, 8),
      })
      return {
        content: '',
        check,
        ledger: null,
        craft,
        outline_compliance: outlineCompliance,
        ai_detection: null,
        hard_reject: true,
      }
    }
  } else if (isCausalChainEnabled(meta)) {
    const ensured = await ensureCausalChangeRecordAppended({
      content,
      chapterNumber,
      force: true,
      storedChangeRecord: workingChangeRecord,
      billing: billing ? { ...billing, reason: '跳过审校时生成变更记录' } : undefined,
    })
    content = ensured.prose
    if (ensured.changeBlock) workingChangeRecord = ensured.changeBlock
  }

  // 大纲+一致性已通过：机械收口 → 记忆/账本 →【末两环】去AI味 → 审稿（不再回头改大纲/一致性）
  {
    const repaired = await maybeRepairNovelReplacementChars({
      content,
      chapterNumber,
      billing: billing ? { ...billing, reason: '流式收口替换符修补' } : undefined,
    })
    content = repaired.content
  }
  content = normalizeNovelTemporalNumerals(enforceLayoutBeforeHumanize(content, chapterNumber))
  {
    const { stripIntraChapterNearDuplicate } = await import('./novel-intra-chapter-dedupe.js')
    content = stripIntraChapterNearDuplicate(content).text
    content = enforceLayoutBeforeHumanize(content, chapterNumber)
  }
  {
    const target = Math.min(20000, Math.max(500, Number(generateArgs?.targetLength) || 3000))
    const minLen = Math.round(target * 0.88)
    const maxLen = Math.round(target * 1.12)
    const floored = enforceAssembledLengthFloor({
      assembled: assembledBaseline,
      candidate: content,
      minLen,
    })
    if (floored.rejected) {
      logTaskWarn('Novel', 'post-process-refuse-short-delivery', {
        chapterNumber,
        assembled: countNovelChars(assembledBaseline),
        candidate: countNovelChars(content),
        floor: floored.floor,
      })
      content = floored.text
    }
    assertNovelChapterLengthBand({ text: content, minLen, maxLen, chapterNumber })
  }

  let ledger: NovelContinuityLedger | null = null
  try {
    const prose = await applyNovelMemoryFromChapter({
      dramaId, chapterNumber, content, meta,
      billing: billing ? { ...billing, reason: '章节记忆提炼' } : undefined,
    })
    content = prose
    const fin = await finalizeChapterContinuity({
      dramaId,
      episodeId,
      chapterNumber,
      content: prose,
      dramaTitle,
      billing: billing ? { ...billing, reason: '章节连续性收口' } : undefined,
    })
    ledger = fin.ledger
  } catch (err: any) {
    logTaskError('Novel', 'continuity-finalize', {
      chapterId: episodeId,
      error: err?.message || '连续性收口失败',
    })
  }

  let causalChangeRecord: string | undefined = workingChangeRecord
  if (isCausalChainEnabled(meta)) {
    const detached = detachChangeRecordForStorage(content)
    if (detached.changeBlock) {
      content = detached.prose
      causalChangeRecord = detached.changeBlock
    }
    if (causalChangeRecord) {
      const ep = await episodesRepo.findEpisodeById(episodeId)
      const metadata = mergeEpisodeMetadata(ep?.metadata, {
        causal_change_record: causalChangeRecord,
      })
      await episodesRepo.updateEpisode(episodeId, { metadata, updatedAt: now() })
    }
  }

  let aiDetection: EpisodeAiDetection | null = null
  {
    const humanizeOut = await runGuardedAiHumanize({
      content,
      episodeId,
      chapterNumber,
      meta,
      billing,
      onProgress,
      prevTail,
      chapterOutline,
    })
    content = humanizeOut.content
    aiDetection = humanizeOut.ai_detection
    if (humanizeOut.causal_change_record) workingChangeRecord = humanizeOut.causal_change_record
  }

  let chapterReview: import('./novel-chapter-review.js').ChapterReviewResult | null = null
  if (content.trim()) {
    onProgress?.('平台审稿中…')
    chapterReview = await runChapterReviewPipelineHook({
      content,
      episodeId,
      chapterNumber,
      dramaTitle,
      meta,
      writingBrief: generateArgs?.prompt,
      chapterOutline,
      billing: billing ? { ...billing, reason: '小说章节平台审稿' } : undefined,
    })
  }

  return {
    content,
    check,
    ledger,
    craft,
    causal_change_record: causalChangeRecord,
    outline_compliance: outlineCompliance,
    ai_detection: aiDetection,
    chapter_review: chapterReview,
  }
}

export async function runNovelChapterPipeline(args: {
  generateArgs: GenerateArgs
  dramaId: number
  episodeId: number
  chapterNumber: number
  dramaTitle: string
  meta: NovelMetadata
  chapterOutline?: string
  billing?: TextBillingContext
  /** ??????????????????? meta.continuity_strict */
  strictContinuity?: boolean
  /** ?????????null/0 ??????????? */
  maxRewriteAttempts?: number
  skipCheck?: boolean
  skipFinalize?: boolean
  skipFinalizeWhenCheckFails?: boolean
  shouldStop?: () => boolean
  onPhase?: (phase: 'chapter' | 'check' | 'rewrite', detail?: Record<string, unknown>) => void
}): Promise<NovelChapterPipelineResult> {
  const {
    generateArgs,
    dramaId,
    episodeId,
    chapterNumber,
    dramaTitle,
    meta,
    chapterOutline,
    billing,
    strictContinuity = meta.continuity_strict !== false,
    maxRewriteAttempts,
    skipCheck = false,
    skipFinalize = false,
    skipFinalizeWhenCheckFails = false,
    shouldStop,
    onPhase,
  } = args

  const rewriteMax = resolveContinuityRewriteMax(meta, maxRewriteAttempts)
  const stagnantLimit = resolveContinuityStagnantStreak(meta)

  const assertNotStopped = () => {
    if (shouldStop?.()) throw new Error('?????')
  }

  onPhase?.('chapter')
  assertNotStopped()
  let content = await generateNovelChapterFull(generateArgs, billing)
  const assembledBaseline = content
  let rewritten = false
  let rewriteAttempts = 0
  let check: ContinuityCheckResult | null = null
  let patchStagnant = 0
  let stagnantRewrites = 0
  let rejectedIssueStreak = 0
  let lastRejectedFingerprint = ''
  /** 与正文分离；审校用 resolveFullChapterForAudit，禁止写回 content */
  let workingChangeRecord: string | undefined
  const rewriteLog: ContinuityRewriteLogEntry[] = []

  const rejectedFingerprint = (check: ContinuityCheckResult): string => {
    const items = (check.audit?.model_rejected ?? []).slice(0, 2).map(r => r.replace(/\s+/g, ' ').trim())
    return items.join('|')
  }

  const continuityRewriteDetail = (result: ContinuityCheckResult, extra: {
    rewriteAttempt?: number
    mode?: 'patch' | 'regen' | 'ensure_record'
  } = {}) => ({
    rewriteAttempt: extra.rewriteAttempt,
    conflicts: result.conflicts,
    blocking_items: result.blocking_items,
    score: result.score,
    summary: result.summary,
    mode: extra.mode === 'ensure_record' ? 'patch' : extra.mode,
    ...formatCheckProgressHints(result),
  })

  const abortContinuity = (
    reason: ContinuityAbortReason,
    result: ContinuityCheckResult,
    extra?: { rewriteMax?: number; sameIssueStreak?: number },
  ) => {
    onPhase?.('rewrite', continuityRewriteDetail(result, { rewriteAttempt: rewriteAttempts, mode: 'regen' }))
    throw new ContinuityRewriteAbortError({
      chapterNumber,
      rewriteAttempts,
      score: result.score,
      conflicts: result.conflicts,
      summary: result.summary,
      reason,
      rewriteMax: extra?.rewriteMax ?? rewriteMax ?? undefined,
      sameIssueStreak: extra?.sameIssueStreak,
    })
  }

  const maybeEnsureChangeRecord = async (reason: string): Promise<boolean> => {
    if (!isCausalChainEnabled(meta)) return false
    const ensured = await ensureCausalChangeRecordAppended({
      content,
      chapterNumber,
      force: true,
      storedChangeRecord: workingChangeRecord,
      billing: billing ? { ...billing, reason } : undefined,
    })
    content = ensured.prose
    if (ensured.changeBlock) workingChangeRecord = ensured.changeBlock
    return ensured.fixed
  }

  const runCheck = async (reasonSuffix = '') => {
    await maybeEnsureChangeRecord(`审前补变更记录${reasonSuffix}`)
    onPhase?.('check')
    assertNotStopped()
    const reason = `小说一致性审校${reasonSuffix}`
    const checkResult = await checkNovelChapterContinuity({
      content: resolveFullChapterForAudit(content, workingChangeRecord),
      chapterNumber,
      dramaId,
      dramaTitle,
      meta,
      chapterOutline,
      billing: billing ? { ...billing, reason } : undefined,
    })
    await saveContinuityCheck(episodeId, checkResult)
    return checkResult
  }

  if (!skipCheck) {
    let checkResult = await runCheck()

    while (strictContinuity && !checkResult.passed) {
      // 模型审 JSON 解析失败：改写正文无效，直接中止避免空转 regen
      if (checkResult.model_parse_failed) {
        abortContinuity('audit_parse_failed', checkResult)
      }
      if (rewriteMax != null && rewriteAttempts >= rewriteMax) {
        abortContinuity('max_attempts', checkResult, { rewriteMax })
      }

      // ?????????????? + ???????? regen/patch
      if (isOnlyCausalChangeRecordIssue(checkResult)) {
        const before = hashNovelContent(content.trim())
        const fixed = await maybeEnsureChangeRecord('??????????????')
        if (fixed) {
          checkResult = await runCheck('?????????')
          stagnantRewrites = 0
          continue
        }
        if (hashNovelContent(content.trim()) === before) {
          stagnantRewrites += 1
          if (stagnantRewrites >= stagnantLimit) {
            abortContinuity('stagnant_rewrite', checkResult, { sameIssueStreak: stagnantLimit })
          }
        }
      }

      rewriteAttempts += 1

      const conflicts = checkResult.conflicts
      const hasHard = (checkResult.audit?.hard.length ?? 0) > 0
      const hasModel = (checkResult.audit?.model.length ?? 0) > 0
      const rejectedFp = rejectedFingerprint(checkResult)
      if (rejectedFp && rejectedFp === lastRejectedFingerprint) {
        rejectedIssueStreak += 1
      } else if (rejectedFp) {
        lastRejectedFingerprint = rejectedFp
        rejectedIssueStreak = 1
      } else {
        rejectedIssueStreak = 0
        lastRejectedFingerprint = ''
      }
      const plotModelConflicts = (checkResult.audit?.model ?? []).filter(m =>
        /时空|人物|吃书|回放|章缝|地点|时间|身份|称谓|因果|矛盾|大纲|拍点|越界|接缝/.test(m.message),
      )
      const rejectedPlotHints = (checkResult.audit?.model_rejected ?? []).filter(r =>
        /时空|章缝|回放|吃书|大纲|拍点|越界/.test(r),
      )
      const needsStructuralFix = plotModelConflicts.length > 0 || rejectedPlotHints.length > 0
      const lastMode = rewriteLog.at(-1)?.mode
      const needsChangeRecord = needsCausalChangeRecordFix(checkResult)
      const useRegen = needsChangeRecord
        || !conflicts.length
        || rejectedPlotHints.length > 0
        || patchStagnant >= 2
        || rejectedIssueStreak >= 2
        || (needsStructuralFix && rewriteAttempts <= 1)
        || (needsStructuralFix && lastMode === 'patch')
        || (hasHard && lastMode === 'patch')
        || (hasHard && patchStagnant >= 1)
        || (hasModel && !hasHard && patchStagnant >= 2)
      const mode: 'patch' | 'regen' = (needsChangeRecord || useRegen) ? 'regen' : 'patch'

      onPhase?.('rewrite', continuityRewriteDetail(checkResult, { rewriteAttempt: rewriteAttempts, mode }))
      assertNotStopped()

      const prevContent = content
      const prevHash = hashNovelContent(prevContent.trim())
      if (mode === 'regen') {
        const fixedPrompt = buildContinuityFixPrompt(generateArgs.prompt, checkResult, rewriteLog)
        content = await generateNovelChapterFull(
          { ...generateArgs, prompt: fixedPrompt },
          billing
            ? { ...billing, reason: `????????????${rewriteAttempts}??` }
            : undefined,
        )
        rewritten = true
        patchStagnant = 0
      } else {
        content = await patchNovelChapterContinuity({
          content,
          check: checkResult,
          chapterNumber,
          dramaId,
          dramaTitle,
          attemptHistory: rewriteLog,
          billing: billing
            ? { ...billing, reason: `???????????${rewriteAttempts}??` }
            : undefined,
        })

        if (content !== prevContent) {
          rewritten = true
          patchStagnant = 0
        } else {
          patchStagnant += 1
        }
      }

      const afterHash = hashNovelContent(content.trim())
      if (afterHash === prevHash) {
        stagnantRewrites += 1
        if (stagnantRewrites >= stagnantLimit) {
          abortContinuity('stagnant_rewrite', checkResult, { sameIssueStreak: stagnantLimit })
        }
      } else {
        stagnantRewrites = 0
      }

      rewriteLog.push({
        attempt: rewriteAttempts,
        score: checkResult.score,
        conflicts: [...checkResult.conflicts],
        blocking_items: checkResult.blocking_items?.length ? [...checkResult.blocking_items] : undefined,
        summary: checkResult.summary,
        patch_changed: content !== prevContent,
        mode,
        at: new Date().toISOString(),
      })
      await saveContinuityRewriteLog(episodeId, rewriteLog)

      checkResult = await runCheck(`??${rewriteAttempts}?????`)
    }
    check = checkResult
  }

  // Craft / 爽型同构：上章取更长尾
  const prevTailBatch = chapterNumber >= 2
    ? await loadPrevChapterContentTail(dramaId, chapterNumber, 4000)
    : ''
  let outlineCompliance: import('./novel-outline-compliance-fix.js').OutlineComplianceReport | null = null
  {
    const gate = await runOutlineComplianceGate({
      content,
      dramaId,
      chapterNumber,
      chapterOutline,
      writingBrief: generateArgs?.prompt,
      existingText: content,
      mode: generateArgs?.mode || 'generate',
      targetLength: generateArgs?.targetLength,
      billing,
      novelGenreSkillKey: resolveNovelGenreSkillKey(meta),
    })
    content = gate.content
    outlineCompliance = gate.report
    if (!gate.report.passed || gate.report.attempts > 0) {
      rewritten = true
      rewriteAttempts += gate.report.attempts
    }
    if (gate.report.hardReject) {
      logTaskWarn('Novel', 'pipeline-outline-hard-reject', {
        chapterNumber,
        codes: gate.report.reasons.map(r => r.code),
        chars: countNovelChars(content),
      })
      const rejectCheck = buildHardRejectContinuityCheck(gate.report.reasons)
      await saveContinuityCheck(episodeId, rejectCheck)
      return {
        content: '',
        check: rejectCheck,
        ledger: null,
        rewritten,
        rewrite_attempts: rewriteAttempts,
        globalUpdated: false,
        craft: null,
        outline_compliance: outlineCompliance,
        ai_detection: null,
        hard_reject: true,
      }
    }
  }

  let craft: import('./novel-chapter-craft-check.js').ChapterCraftResult | null = null
  try {
    const { loadPrevChapterEndSnapshot } = await import('./novel-chapter-end-snapshot.js')
    const prevSnapshotBatch = chapterNumber >= 2
      ? await loadPrevChapterEndSnapshot(dramaId, chapterNumber)
      : null
    const blockStructureRewrite = !!outlineCompliance?.reasons.some(
      r => r.code === 'chapter_seam_cold_open',
    )
    const beforeCraftBatch = content
    const craftOut = await runChapterCraftPipelineHook({
      content,
      generateArgs: {
        ...generateArgs,
        existingText: content,
        mode: 'rewrite',
        includeNextChapter: generateArgs.includeNextChapter ?? generateArgs.mode === 'rewrite',
      },
      dramaId,
      episodeId,
      chapterNumber,
      dramaTitle,
      meta,
      chapterOutline,
      billing,
      shouldStop,
      prevChapterTail: prevTailBatch,
      prevSnapshot: prevSnapshotBatch,
      blockStructureRewrite,
      onPhase: (phase, detail) => {
        if (phase === 'check') onPhase?.('check', detail)
        if (phase === 'rewrite') onPhase?.('rewrite', detail)
      },
    })
    content = craftOut.content
    craft = craftOut.craft
    if (chapterNumber >= 2 && craftOut.rewritten) {
      const { detectChapterSeamReplay } = await import('./novel-chapter-seam.js')
      const after = detectChapterSeamReplay({
        content,
        chapterNumber,
        prevChapterTail: prevTailBatch,
        chapterOutline,
        prevSnapshot: prevSnapshotBatch,
      })
      const beforeHit = detectChapterSeamReplay({
        content: beforeCraftBatch,
        chapterNumber,
        prevChapterTail: prevTailBatch,
        chapterOutline,
        prevSnapshot: prevSnapshotBatch,
      })
      if (after && !beforeHit) {
        logTaskWarn('Novel', 'craft-reverted-seam-replay', { chapterNumber })
        content = beforeCraftBatch
      }
    }
    if (craftOut.rewritten) {
      rewritten = true
      rewriteAttempts += craftOut.rewriteAttempts
    }
  } catch (err) {
    throw err
  }

  // Craft 后冷开篇：大纲再修（去AI味之前）
  if (
    chapterNumber >= 2
    && detectChapterSeamColdOpen({
      content,
      chapterNumber,
      prevChapterTail: prevTailBatch,
      chapterOutline,
    })
  ) {
    logTaskWarn('Novel', 'pipeline-outline-recheck-before-humanize', { chapterNumber })
    const gate = await runOutlineComplianceGate({
      content,
      dramaId,
      chapterNumber,
      chapterOutline,
      writingBrief: generateArgs?.prompt,
      existingText: content,
      mode: generateArgs?.mode || 'generate',
      targetLength: generateArgs?.targetLength,
      billing,
      novelGenreSkillKey: resolveNovelGenreSkillKey(meta),
    })
    content = gate.content
    outlineCompliance = {
      passed: gate.report.passed,
      attempts: (outlineCompliance?.attempts || 0) + gate.report.attempts,
      reasons: gate.report.reasons,
      hardReject: gate.report.hardReject,
    }
    if (!gate.report.passed || gate.report.attempts > 0) rewritten = true
    if (gate.report.hardReject) {
      const rejectCheck = buildHardRejectContinuityCheck(gate.report.reasons)
      await saveContinuityCheck(episodeId, rejectCheck)
      return {
        content: '',
        check: rejectCheck,
        ledger: null,
        rewritten,
        rewrite_attempts: rewriteAttempts,
        globalUpdated: false,
        craft,
        outline_compliance: outlineCompliance,
        ai_detection: null,
        hard_reject: true,
      }
    }
  }

  {
    const target = Math.min(20000, Math.max(500, Number(generateArgs?.targetLength) || 3000))
    const minLen = Math.round(target * 0.88)
    const floored = enforceAssembledLengthFloor({
      assembled: assembledBaseline,
      candidate: content,
      minLen,
    })
    if (floored.rejected) {
      logTaskWarn('Novel', 'pre-humanize-restored-from-assembled', {
        chapterNumber,
        assembled: countNovelChars(assembledBaseline),
        candidate: countNovelChars(content),
        floor: floored.floor,
      })
      content = floored.text
    }
  }

  // 大纲/Craft 可能改写正文：去AI味前再跑一致性；未通过则不去AI味/审稿
  if (!skipCheck) {
    check = await checkNovelChapterContinuity({
      content: resolveFullChapterForAudit(content, workingChangeRecord),
      chapterNumber,
      dramaId,
      dramaTitle,
      meta,
      chapterOutline,
      billing: billing ? { ...billing, reason: '小说一致性审校·去AI味前' } : undefined,
    })
    await saveContinuityCheck(episodeId, check)
    if (check.passed === false) {
      logTaskWarn('Novel', 'pipeline-continuity-fail-skip-humanize', {
        chapterNumber,
        score: check.score,
      })
      return {
        content: '',
        check,
        ledger: null,
        rewritten,
        rewrite_attempts: rewriteAttempts,
        globalUpdated: false,
        craft,
        outline_compliance: outlineCompliance,
        ai_detection: null,
        hard_reject: true,
      }
    }
  }

  // 机械收口 + 记忆/账本 →【末两环】去AI味 → 审稿（不再回头改大纲）
  if (content.trim()) {
    {
      const repaired = await maybeRepairNovelReplacementChars({
        content,
        chapterNumber,
        billing: billing ? { ...billing, reason: '管线收口替换符修补' } : undefined,
      })
      content = repaired.content
    }
    content = normalizeNovelTemporalNumerals(enforceLayoutBeforeHumanize(content, chapterNumber))
    {
      const { stripIntraChapterNearDuplicate } = await import('./novel-intra-chapter-dedupe.js')
      content = stripIntraChapterNearDuplicate(content).text
      content = enforceLayoutBeforeHumanize(content, chapterNumber)
    }
    const target = Math.min(20000, Math.max(500, Number(generateArgs?.targetLength) || 3000))
    const minLen = Math.round(target * 0.88)
    const maxLen = Math.round(target * 1.12)
    const floored = enforceAssembledLengthFloor({
      assembled: assembledBaseline,
      candidate: content,
      minLen,
    })
    if (floored.rejected) {
      logTaskWarn('Novel', 'pipeline-refuse-short-delivery', {
        chapterNumber,
        assembled: countNovelChars(assembledBaseline),
        candidate: countNovelChars(content),
        floor: floored.floor,
      })
      content = floored.text
    }
    assertNovelChapterLengthBand({ text: content, minLen, maxLen, chapterNumber })
  }

  let ledger: NovelContinuityLedger | null = null
  let globalUpdated = false
  const shouldFinalize = !skipFinalize && !(skipFinalizeWhenCheckFails && check != null && !check.passed)

  content = await applyNovelMemoryFromChapter({
    dramaId,
    chapterNumber,
    content,
    meta,
    billing: billing ? { ...billing, reason: '章节记忆提炼' } : undefined,
  })

  if (shouldFinalize) {
    try {
      const fin = await finalizeChapterContinuity({
        dramaId,
        episodeId,
        chapterNumber,
        content,
        dramaTitle,
        billing: billing
          ? { ...billing, reason: '章节连续性收口' }
          : undefined,
      })
      ledger = fin.ledger
      globalUpdated = fin.globalUpdated
    } catch (err: any) {
      logTaskError('Novel', 'continuity-finalize', {
        chapterId: episodeId,
        error: err?.message || '连续性收口失败',
      })
    }
    if (isCausalChainEnabled(meta)) {
      try {
        await updateCausalChainFromChapter({
          dramaId,
          chapterNumber,
          fullContent: resolveFullChapterForAudit(content, workingChangeRecord),
          dramaTitle,
          billing: billing ? { ...billing, reason: '更新因果链' } : undefined,
        })
      } catch (err: any) {
        logTaskError('Novel', 'causal-chain-update', {
          chapterId: episodeId,
          error: err?.message || '因果链更新失败',
        })
      }
    }
  }

  let causalChangeRecord: string | undefined = workingChangeRecord
  if (isCausalChainEnabled(meta)) {
    const detached = detachChangeRecordForStorage(content)
    if (detached.changeBlock) {
      content = detached.prose
      causalChangeRecord = detached.changeBlock
    }
  }

  let aiDetection: EpisodeAiDetection | null = null
  {
    const humanizeOut = await runGuardedAiHumanize({
      content,
      episodeId,
      chapterNumber,
      meta,
      billing,
      onProgress: (status) => onPhase?.('rewrite', { status, humanize: true }),
      prevTail: prevTailBatch,
      chapterOutline,
    })
    content = humanizeOut.content
    aiDetection = humanizeOut.ai_detection
    if (humanizeOut.causal_change_record) workingChangeRecord = humanizeOut.causal_change_record
    if (humanizeOut.humanize_attempts > 0) rewritten = true
  }

  let chapterReview: import('./novel-chapter-review.js').ChapterReviewResult | null = null
  if (content.trim()) {
    onPhase?.('rewrite', { status: '平台审稿中…', review: true })
    chapterReview = await runChapterReviewPipelineHook({
      content,
      episodeId,
      chapterNumber,
      dramaTitle,
      meta,
      writingBrief: generateArgs.prompt,
      chapterOutline,
      billing: billing ? { ...billing, reason: '小说章节平台审稿' } : undefined,
    })
  }

  return {
    content,
    check,
    ledger,
    rewritten,
    rewrite_attempts: rewriteAttempts,
    globalUpdated,
    causal_change_record: causalChangeRecord,
    outline_compliance: outlineCompliance,
    craft,
    ai_detection: aiDetection,
    chapter_review: chapterReview,
  }
}

async function saveContinuityRewriteLog(episodeId: number, log: ContinuityRewriteLogEntry[]) {
  const ep = await episodesRepo.findEpisodeById(episodeId)
  const metadata = mergeEpisodeMetadata(ep?.metadata, { continuity_rewrite_log: log })
  await episodesRepo.updateEpisode(episodeId, { metadata, updatedAt: now() })
}

async function saveContinuityCheck(episodeId: number, check: ContinuityCheckResult) {
  const ep = await episodesRepo.findEpisodeById(episodeId)
  const metadata = mergeEpisodeMetadata(ep?.metadata, { continuity_check: check })
  await episodesRepo.updateEpisode(episodeId, { metadata, updatedAt: now() })
}

/**
 * 一致性审校入口（含流式降级、手动复审）：
 * 因果链模式下先补【变更记录】再审，与正常 postProcess 对齐，避免「只审正文 → 硬挂缺记录」。
 */
export async function checkAndSaveChapterContinuity(args: {
  content: string
  dramaId: number
  episodeId: number
  chapterNumber: number
  dramaTitle: string
  meta: NovelMetadata
  chapterOutline?: string
  billing?: TextBillingContext
}): Promise<ContinuityCheckResult> {
  const { episodeId, chapterNumber, meta, billing } = args
  const ep = await episodesRepo.findEpisodeById(episodeId)
  const epMeta = parseEpisodeMetadata(ep?.metadata)

  // 写章禁止附【变更记录】：审前补记录并与正文分离落库
  let proseToSave = detachChangeRecordForStorage(args.content).prose || args.content.trim()
  let changeRecordToSave: string | undefined
  let auditContent = resolveFullChapterForAudit(proseToSave, epMeta.causal_change_record)

  if (isCausalChainEnabled(meta)) {
    const ensured = await ensureCausalChangeRecordAppended({
      content: proseToSave,
      chapterNumber,
      force: true,
      storedChangeRecord: epMeta.causal_change_record,
      billing: billing
        ? { ...billing, reason: '一致性审校前补变更记录' }
        : undefined,
    })
    proseToSave = ensured.prose
    if (ensured.changeBlock && hasValidChangeRecord(ensured.changeBlock)) {
      changeRecordToSave = ensured.changeBlock
    }
    auditContent = ensured.auditContent
  }

  const check = await checkNovelChapterContinuity({
    ...args,
    content: auditContent,
    billing: billing ? { ...billing, reason: '小说一致性审校' } : undefined,
  })

  const metadata = mergeEpisodeMetadata(ep?.metadata, {
    continuity_check: check,
    ...(changeRecordToSave ? { causal_change_record: changeRecordToSave } : {}),
  })
  await episodesRepo.updateEpisode(episodeId, {
    content: proseToSave,
    metadata,
    updatedAt: now(),
  })
  return check
}

export function refreshNovelChapterContinuityIfNeeded(args: {
  dramaId: number
  episodeId: number
  chapterNumber: number
  content: string
  dramaTitle?: string
  billing?: TextBillingContext
  force?: boolean
}) {
  return finalizeChapterContinuity({
    ...args,
    skipIfUnchanged: !args.force,
  })
}
