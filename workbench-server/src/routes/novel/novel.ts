import { Hono } from 'hono'
import type { Context } from 'hono'
import { success, badRequest, notFound, now } from '../../common/http/response.js'
import { toSnakeCase } from '../../common/http/transform.js'
import { getAuthUser } from '../../common/auth/http-auth.js';
import { dramaOwnedByUser, episodeAndDramaForUser } from '../../services/drama/drama-access-service.js';
import { assertUserCanGenerate } from '../../services/credits/credits.js'
import {
  createNovelChapter,
  listNovelChapters,
  persistNovelChapterProse,
  updateNovelChapter,
  updateNovelDrama,
} from '../../services/novel/novel-route-service.js'
import {
  beginNovelChapterTask,
  chapterTaskConflictMessage,
  getActiveNovelChapterTask,
  type NovelChapterTaskKind,
  type NovelChapterTaskSnapshot,
} from '../../services/novel/novel-chapter-task.js'
import { logTaskError, logTaskStart, logTaskSuccess, logTaskWarn } from '../../common/task/task-logger.js'
import {
  buildContinueNovelMessages,
  buildGenerateNovelChapterMessages,
  generateNovelChapterFull,
  continueNovelChapter,
  generateNovelOutline,
  regenerateNovelOutlineFromChapter,
  generateNovelPremise,
  generateNovelTitle,
  generateNovelWritingBrief,
} from '../../services/novel/novel-writing.js'
import { polishNovelChapterProse } from '../../services/novel/novel-prose-polish.js'
import { resolveChapterBeatBudgets, shouldUseBeatSequentialGenerate } from '../../services/novel/novel-chapter-beat-budget.js'
import { isBeatSequentialGenerateEnabled } from '../../common/novel/novel-meta.js'
import { stripSeamReplayOpening } from '../../services/novel/novel-chapter-seam.js'
import { normalizeNovelTemporalNumerals } from '../../common/novel/novel-temporal-numerals.js'
import { detectChapterSeamColdOpen } from '../../services/novel/novel-chapter-seam.js'
import { loadPrevChapterContentTail } from '../../services/novel/novel-continuity.js'
import { ensureAnchor, stripLeadingAnchorEcho } from '../../services/novel/novel-memory/index.js'
import { streamChatCompletionWithPolish, sseResponse } from '../../common/http/sse-stream.js'
import { batchGenerateNovelChapters } from '../../services/batch/batch-generation.js'
import {
  runNovelChapterPipeline,
  postProcessNovelChapterContent,
  checkAndSaveChapterContinuity,
  runNovelChapterDegradedTail,
} from '../../services/novel/novel-chapter-pipeline.js'
import { manualHumanizeNovelChapter } from '../../services/novel/novel-chapter-manual-humanize.js'
import { runChapterCraftContinueHook } from '../../services/novel/novel-chapter-craft-hook.js'
import { isContinuityRewriteAbortError } from '../../services/novel/novel-continuity-errors.js'
import {
  OutlineDramaFieldsError,
  prepareOutlineDramaForChapterWrite,
} from '../../services/novel/novel-outline-drama-ensure.js'
import { upgradePromptToDramaOutline } from '../../services/novel/novel-outline-drama-fields.js'
import { detachChangeRecordForStorage } from '../../services/novel/novel-causal-chain/index.js'
import type { TextBillingContext } from '../../services/ai/ai.js'
import {
  HOT_RANK_PLATFORMS,
  isHotRankPlatform,
  listHotRank,
  refreshHotRank,
} from '../../services/novel/novel-hot-rank/index.js'
import {
  isNovelProject,
  mergeNovelMetadata,
  parseNovelMetadata,
  resolveNovelGenreSkillKey,
  type NovelMetadata,
} from '../../common/novel/novel-meta.js'
import { getNovelGenreEntryByValue, isActiveNovelGenreSkillKey } from '../../common/novel/novel-genre-registry.js'
import { buildNovelSettingInjectBlock } from '../../common/novel/novel-setting-inject.js'
import {
  ideationPatchFromBody,
  stripCultivationIfNonPower,
} from '../../common/novel/novel-setting-from-body.js'
import {
  bodyHasIdeationSettingKeys,
  validateNovelIdeationSettings,
} from '../../common/novel/novel-setting-validate.js'
import { extractChapterOutline, resolveChapterDisplayTitle } from '../../common/novel/novel-outline.js'
import {
  syncChapterTitlesFromOutline,
  syncEpisodeChapterOutlinesFromBookOutline,
} from '../../common/novel/novel-chapter-titles.js'
import {
  buildNovelImportContent,
  listNovelImportChapters,
  listNovelImportSources,
  novelImportAccessible,
} from '../../common/novel/novel-import-access.js'
import { hashNovelContent } from '../../services/ai/ai-text-detection.js'
import {
  detectAiTextStatisticalFallback,
  detectAiTextWithPerplexity,
} from '../../services/ai/ai-perplexity-detection.js'
import {
  mergeEpisodeMetadata,
  parseEpisodeMetadata,
  readEpisodeChapterStateCard,
} from '../../common/drama/episode-meta.js'
import { isStateCardStale } from '../../common/novel/novel-state-card.js'
import { hydrateEpisodeRow } from '../../common/storage/text-blob-repo.js'
import {
  finalizeChapterContinuity,
  getNovelContinuitySummary,
  rebuildNovelContinuityFromChapters,
} from '../../services/novel/novel-continuity.js'
import {
  listChapterStateCardSummaries,
  rebuildAllChapterStateCards,
  rebuildChapterStateCard,
  validateAllChapterStateCards,
  STATE_CARD_SYNC_REBUILD_MAX_CHAPTERS,
} from '../../services/novel/novel-state-card-service.js'
import { createAndStartBatchJob } from '../../services/batch/batch-job-service.js'
import * as episodesRepo from '../../db/repos/episodes/index.js'
import { NovelMemoryManager, novelMemoryPaths, readAnchor, writeAnchor } from '../../services/novel/novel-memory/index.js'
import fs from 'fs'

function novelTextBilling(
  user: { id: number; role?: string },
  reason: string,
  resourceId?: number,
): TextBillingContext {
  return {
    userId: user.id,
    role: user.role,
    reason,
    resourceType: 'novel',
    resourceId,
  }
}

function resolveChapterOutline(pack: { episode: { episodeNumber: number; description: string | null }; drama: { metadata: string | null } }) {
  const custom = pack.episode.description?.trim()
  if (custom) return { text: custom, source: 'episode' as const }
  const meta = parseNovelMetadata(pack.drama.metadata)
  const fromBook = extractChapterOutline(meta.outline || '', pack.episode.episodeNumber)
  if (fromBook) return { text: fromBook, source: 'book' as const }
  return { text: '', source: 'empty' as const }
}

function resolveTargetChapterChars(body: { target_length?: unknown }, meta: NovelMetadata): number {
  const fromBody = Number(body.target_length)
  if (Number.isFinite(fromBody) && fromBody >= 500 && fromBody <= 20000) return fromBody
  const fromMeta = meta.target_chapter_chars
  if (fromMeta && fromMeta >= 500 && fromMeta <= 20000) return fromMeta
  return 3000
}

function resolveContinueSegmentChars(body: { length?: unknown }, meta: NovelMetadata): number {
  const fromBody = Number(body.length)
  if (Number.isFinite(fromBody) && fromBody >= 200 && fromBody <= 8000) return fromBody
  const fromMeta = meta.continue_segment_chars
  if (fromMeta && fromMeta >= 200 && fromMeta <= 8000) return fromMeta
  return 800
}

function chapterTaskConflictResponse(c: Context, active: NovelChapterTaskSnapshot) {
  return c.json({
    code: 409,
    message: chapterTaskConflictMessage(active),
    data: { task: active },
  }, 409)
}

/** 与前端 shouldRevertForFailedAudit 同口径：审校/大纲硬拒时不落库 */
function shouldPersistGeneratedChapter(args: {
  content: string
  hardReject?: boolean
  outlineCompliance?: {
    passed?: boolean
    hardReject?: boolean
    reasons?: Array<{ code?: string }>
  } | null
  check?: { passed?: boolean } | null
}): boolean {
  if (!String(args.content || '').trim()) return false
  if (args.hardReject === true) return false
  const oc = args.outlineCompliance
  if (oc?.hardReject === true) return false
  if (oc?.passed === false && (oc.reasons || []).some(r => r?.code === 'chapter_seam_cold_open')) return false
  if (args.check && args.check.passed === false) return false
  return true
}

const app = new Hono()

// GET /novel/hot-rank?platform= — 平台热榜缓存（失败仍 200 + error）
app.get('/hot-rank', async (c) => {
  getAuthUser(c)
  const platform = (c.req.query('platform') || '').trim()
  if (!isHotRankPlatform(platform)) {
    return badRequest(
      c,
      `platform 须为 ${HOT_RANK_PLATFORMS.join('|')}`,
    )
  }
  const result = await listHotRank(platform)
  return success(c, result)
})

// POST /novel/hot-rank/refresh — 拉取 Provider 并写缓存（P1：任意登录用户可用）
app.post('/hot-rank/refresh', async (c) => {
  getAuthUser(c)
  const body = await c.req.json().catch(() => ({} as { platform?: string }))
  const raw = typeof body.platform === 'string' ? body.platform.trim() : ''
  if (raw && !isHotRankPlatform(raw)) {
    return badRequest(
      c,
      `platform 须为 ${HOT_RANK_PLATFORMS.join('|')}`,
    )
  }
  const result = await refreshHotRank(raw ? raw : undefined)
  return success(c, result)
})

// GET /novel/import-sources — 短剧原始内容可引用的小说项目列表
app.get('/import-sources', async (c) => {
  const user = getAuthUser(c)
  const keyword = (c.req.query('keyword') || '').trim()
  const page = Math.max(1, Number(c.req.query('page') || 1))
  const pageSize = Math.max(1, Math.min(100, Number(c.req.query('page_size') || 20)))
  return success(c, await listNovelImportSources(user.id, user.role, keyword, page, pageSize))
})

// GET /novel/import-sources/:id/chapters — 可导入的章节列表
app.get('/import-sources/:id/chapters', async (c) => {
  const user = getAuthUser(c)
  const id = Number(c.req.param('id'))
  const pack = await novelImportAccessible(id, user.id, user.role)
  if (!pack) return notFound(c, '小说不存在或无权访问')
  return success(c, { chapters: await listNovelImportChapters(id) })
})

// GET /novel/import-sources/:id/content — 导入小说正文（对应章节或全书）
app.get('/import-sources/:id/content', async (c) => {
  const user = getAuthUser(c)
  const id = Number(c.req.param('id'))
  const pack = await novelImportAccessible(id, user.id, user.role)
  if (!pack) return notFound(c, '小说不存在或无权访问')

  const mode = c.req.query('mode') === 'full' ? 'full' : 'chapter'
  const episodeNumber = Math.max(1, Number(c.req.query('episode_number') || 1))

  try {
    const body = await buildNovelImportContent(id, mode, episodeNumber)
    return success(c, {
      ...body,
      novel_id: id,
      novel_title: pack.drama.title,
      source: pack.source,
    })
  } catch (err: any) {
    return badRequest(c, err?.message || '导入失败')
  }
})

// POST /novel/generate-premise — 根据关键词生成创意梗概（创建项目前可用）
app.post('/generate-premise', async (c) => {
  const user = getAuthUser(c)
  try {
    await assertUserCanGenerate(user.id, user.role)
  } catch (err: any) {
    return badRequest(c, err.message)
  }

  const body = await c.req.json().catch(() => ({}))
  const keywords = typeof body.keywords === 'string' ? body.keywords.trim() : ''
  if (!keywords) return badRequest(c, '关键词不能为空')
  if (keywords.length > 500) return badRequest(c, '关键词过长（最多 500 字）')

  const title = typeof body.title === 'string' ? body.title.trim() : undefined
  const genre = typeof body.genre === 'string' ? body.genre.trim() : undefined
  const totalChapters = Number(body.total_chapters) || undefined
  const ideationRaw = ideationPatchFromBody(body)
  const ideationMeta = stripCultivationIfNonPower({
    ...ideationRaw,
    novel_genre: genre || ideationRaw.novel_genre,
  })
  const settingInject = buildNovelSettingInjectBlock(ideationMeta)

  logTaskStart('Novel', 'generate-premise', { keywordLen: keywords.length })
  try {
    const premise = await generateNovelPremise(
      {
        title,
        keywords,
        genre: ideationMeta.novel_genre || genre,
        totalChapters,
        settingInject: settingInject || undefined,
        novelGenreSkillKey: ideationMeta.novel_genre_skill_key,
      },
      novelTextBilling(user, '小说梗概生成'),
    )
    logTaskSuccess('Novel', 'generate-premise', { len: premise.length })
    return success(c, { premise })
  } catch (err: any) {
    logTaskError('Novel', 'generate-premise', { error: err.message })
    return badRequest(c, err.message || '生成梗概失败')
  }
})

// POST /novel/generate-title — 根据关键词生成书名（创建项目前可用）
app.post('/generate-title', async (c) => {
  const user = getAuthUser(c)
  try {
    await assertUserCanGenerate(user.id, user.role)
  } catch (err: any) {
    return badRequest(c, err.message)
  }

  const body = await c.req.json().catch(() => ({}))
  const keywords = typeof body.keywords === 'string' ? body.keywords.trim() : ''
  if (!keywords) return badRequest(c, '请先填写关键词')
  if (keywords.length > 500) return badRequest(c, '关键词过长（最多 500 字）')

  const genre = typeof body.genre === 'string' ? body.genre.trim() : undefined
  const totalChapters = Number(body.total_chapters) || undefined

  logTaskStart('Novel', 'generate-title', { keywordLen: keywords.length })
  try {
    const title = await generateNovelTitle(
      { keywords, genre, totalChapters },
      novelTextBilling(user, '小说书名生成'),
    )
    logTaskSuccess('Novel', 'generate-title', { len: title.length })
    return success(c, { title })
  } catch (err: any) {
    logTaskError('Novel', 'generate-title', { error: err.message })
    return badRequest(c, err.message || '生成书名失败')
  }
})

async function requireNovelDrama(dramaId: number, userId: number) {
  const drama = await dramaOwnedByUser(dramaId, userId)
  if (!drama) return null
  if (!isNovelProject(drama)) return null
  return drama
}

// GET /novel/dramas/:id/meta
app.get('/dramas/:id/meta', async (c) => {
  const user = getAuthUser(c)
  const id = Number(c.req.param('id'))
  const drama = await requireNovelDrama(id, user.id)
  if (!drama) return notFound(c, '小说项目不存在')
  const meta = parseNovelMetadata(drama.metadata)
  return success(c, {
    outline: meta.outline || '',
    premise: meta.premise || drama.description || '',
    novel_genre: meta.novel_genre || drama.genre || '',
    novel_genre_skill_key: resolveNovelGenreSkillKey(meta) || '',
    novel_genre_secondary_keys: meta.novel_genre_secondary_keys || [],
    worldview_id: meta.worldview_id || '',
    worldview_custom: meta.worldview_custom || '',
    cultivation_id: meta.cultivation_id || meta.cultivation_ids?.[0] || '',
    cultivation_ids: meta.cultivation_ids || (meta.cultivation_id ? [meta.cultivation_id] : []),
    cultivation_custom: meta.cultivation_custom || '',
    golden_finger_id: meta.golden_finger_id || '',
    golden_finger_custom: meta.golden_finger_custom || '',
    hot_source: meta.hot_source || null,
    context_chars: meta.context_chars || 4000,
    target_chapter_chars: meta.target_chapter_chars || 3000,
    continue_segment_chars: meta.continue_segment_chars || 800,
  })
})

// PUT /novel/dramas/:id/meta
app.put('/dramas/:id/meta', async (c) => {
  const user = getAuthUser(c)
  const id = Number(c.req.param('id'))
  const drama = await requireNovelDrama(id, user.id)
  if (!drama) return notFound(c, '小说项目不存在')
  const body = await c.req.json().catch(() => ({}))
  const patch: Partial<NovelMetadata> = {}
  if (typeof body.outline === 'string') patch.outline = body.outline
  if (typeof body.premise === 'string') patch.premise = body.premise
  if (typeof body.novel_genre === 'string') patch.novel_genre = body.novel_genre
  if (typeof body.novel_genre_skill_key === 'string') {
    const skillKey = body.novel_genre_skill_key.trim()
    if (skillKey && !isActiveNovelGenreSkillKey(skillKey)) {
      return badRequest(c, `无效的小说题材类型：${skillKey}`)
    }
    patch.novel_genre_skill_key = skillKey
  } else if (typeof body.novel_genre === 'string') {
    const entry = getNovelGenreEntryByValue(body.novel_genre.trim())
    if (entry?.status === 'active') patch.novel_genre_skill_key = entry.skillKey
  }
  if (body.context_chars !== undefined) {
    const n = Number(body.context_chars)
    if (Number.isFinite(n) && n >= 512 && n <= 12000) patch.context_chars = n
  }
  if (body.target_chapter_chars !== undefined) {
    const n = Number(body.target_chapter_chars)
    if (Number.isFinite(n) && n >= 500 && n <= 20000) patch.target_chapter_chars = n
  }
  if (body.continue_segment_chars !== undefined) {
    const n = Number(body.continue_segment_chars)
    if (Number.isFinite(n) && n >= 200 && n <= 8000) patch.continue_segment_chars = n
  }
  if (typeof body.review_platform === 'string' && body.review_platform.trim()) {
    patch.review_platform = body.review_platform.trim()
  }
  if (body.chapter_review_auto === false) patch.chapter_review_auto = false
  if (body.chapter_review_auto === true) patch.chapter_review_auto = true

  if (bodyHasIdeationSettingKeys(body)) {
    const ideation = ideationPatchFromBody(body)
    Object.assign(patch, ideation)
    const mergedPreview = stripCultivationIfNonPower(
      parseNovelMetadata(mergeNovelMetadata(drama.metadata, patch)),
    )
    const ideationErr = validateNovelIdeationSettings(mergedPreview)
    if (ideationErr) return badRequest(c, ideationErr)
  }

  const metadata = mergeNovelMetadata(drama.metadata, patch)
  const updates: Record<string, unknown> = { metadata, updatedAt: now() }
  if (typeof body.novel_genre === 'string') updates.genre = body.novel_genre
  await updateNovelDrama(id, updates)
  if (typeof body.outline === 'string' && body.outline.trim()) {
    await syncChapterTitlesFromOutline(id, body.outline, { force: true })
    await syncEpisodeChapterOutlinesFromBookOutline(id, body.outline)
  }
  return success(c)
})

// POST /novel/dramas/:id/sync-chapter-titles — 从全书大纲同步章节标题
app.post('/dramas/:id/sync-chapter-titles', async (c) => {
  const user = getAuthUser(c)
  const id = Number(c.req.param('id'))
  const drama = await requireNovelDrama(id, user.id)
  if (!drama) return notFound(c, '小说项目不存在')
  const meta = parseNovelMetadata(drama.metadata)
  const outline = (meta.outline || '').trim()
  if (!outline) return badRequest(c, '请先填写全书大纲')
  const body = await c.req.json().catch(() => ({}))
  // 默认不覆盖已有具体标题；仅 body.force===true 时强制对齐大纲
  const force = body?.force === true
  const updated = await syncChapterTitlesFromOutline(id, outline, { force })
  let outlinesUpdated = 0
  if (force) {
    outlinesUpdated = await syncEpisodeChapterOutlinesFromBookOutline(id, outline)
  }
  return success(c, { updated, outlines_updated: outlinesUpdated })
})

// POST /novel/dramas/:id/outline — AI 生成大纲
app.post('/dramas/:id/outline', async (c) => {
  const user = getAuthUser(c)
  try {
    await assertUserCanGenerate(user.id, user.role)
  } catch (err: any) {
    return badRequest(c, err.message)
  }
  const id = Number(c.req.param('id'))
  const drama = await requireNovelDrama(id, user.id)
  if (!drama) return notFound(c, '小说项目不存在')

  const body = await c.req.json().catch(() => ({}))
  const meta = parseNovelMetadata(drama.metadata)
  const premise = typeof body.premise === 'string' && body.premise.trim()
    ? body.premise.trim()
    : (meta.premise || drama.description || '').trim()
  if (!premise) return badRequest(c, '请先填写创意梗概')

  const chapters = await listNovelChapters(id)
  const totalChapters = chapters.length || drama.totalEpisodes || 10
  const fromChapterRaw = Number(body.from_chapter ?? body.fromChapter)
  const fromChapter = Number.isFinite(fromChapterRaw) && fromChapterRaw >= 1
    ? Math.floor(fromChapterRaw)
    : 0

  logTaskStart('Novel', 'generate-outline', { dramaId: id, fromChapter: fromChapter || null })
  try {
    const billing = novelTextBilling(
      user,
      fromChapter >= 2 ? `小说大纲局部重生成（从第${fromChapter}章）` : '小说大纲生成',
      id,
    )
    const outline = fromChapter >= 2
      ? await regenerateNovelOutlineFromChapter({
          existingOutline: (meta.outline || '').trim()
            || (typeof body.outline === 'string' ? body.outline.trim() : ''),
          fromChapter,
          title: drama.title,
          premise,
          genre: meta.novel_genre || drama.genre || undefined,
          novelGenreSkillKey: resolveNovelGenreSkillKey(meta),
          totalChapters,
          settingInject: buildNovelSettingInjectBlock(meta) || undefined,
        }, billing)
      : await generateNovelOutline({
          title: drama.title,
          premise,
          genre: meta.novel_genre || drama.genre || undefined,
          novelGenreSkillKey: resolveNovelGenreSkillKey(meta),
          totalChapters,
          settingInject: buildNovelSettingInjectBlock(meta) || undefined,
        }, billing)
    const metadata = mergeNovelMetadata(drama.metadata, { outline, premise })
    await updateNovelDrama(id, { metadata, updatedAt: now() })
    const fromOpt = fromChapter >= 2 ? fromChapter : undefined
    const titlesUpdated = await syncChapterTitlesFromOutline(id, outline, {
      force: true,
      fromChapter: fromOpt,
    })
    const outlinesUpdated = await syncEpisodeChapterOutlinesFromBookOutline(id, outline, {
      fromChapter: fromOpt,
    })
    logTaskSuccess('Novel', 'generate-outline', {
      dramaId: id,
      len: outline.length,
      titlesUpdated,
      outlinesUpdated,
      fromChapter: fromChapter || null,
    })
    return success(c, {
      outline,
      titles_updated: titlesUpdated,
      outlines_updated: outlinesUpdated,
      from_chapter: fromChapter || 1,
    })
  } catch (err: any) {
    logTaskError('Novel', 'generate-outline', { dramaId: id, error: err.message })
    return badRequest(c, err.message || '生成大纲失败')
  }
})

// POST /novel/dramas/:id/chapters — 添加章节（无需音视频配置）
app.post('/dramas/:id/chapters', async (c) => {
  const user = getAuthUser(c)
  const id = Number(c.req.param('id'))
  if (!await requireNovelDrama(id, user.id)) return notFound(c, '小说项目不存在')

  const body = await c.req.json().catch(() => ({}))
  const ep = await createNovelChapter(id, body.title)
  if (!ep) return badRequest(c, '创建章节失败')
  return success(c, toSnakeCase(ep))
})

// GET /novel/chapters/:id/brief — 本章大纲（从全书大纲解析或章节自定义）
app.get('/chapters/:id/brief', async (c) => {
  const user = getAuthUser(c)
  const id = Number(c.req.param('id'))
  const pack = await episodeAndDramaForUser(id, user.id)
  if (!pack || !isNovelProject(pack.drama)) return notFound(c, '章节不存在')

  const episode = hydrateEpisodeRow(pack.episode)
  const { text, source } = resolveChapterOutline({ episode, drama: pack.drama })
  const meta = parseNovelMetadata(pack.drama.metadata)
  const writingBrief = (episode.scriptContent || '').trim()
  const displayTitle = resolveChapterDisplayTitle({
    episodeTitle: episode.title,
    chapterNumber: episode.episodeNumber,
    bookOutline: meta.outline,
  })
  const epMeta = parseEpisodeMetadata(episode.metadata)
  const contentForHash = (episode.content || '').trim()
  const aiDetection = epMeta.ai_detection
    ? {
      ...epMeta.ai_detection,
      is_stale: aiDetectionIsStale(epMeta.ai_detection, contentForHash),
    }
    : null

  return success(c, {
    chapter_number: episode.episodeNumber,
    chapter_title: episode.title,
    display_title: displayTitle,
    chapter_outline: text,
    writing_brief: writingBrief,
    source,
    has_book_outline: !!(meta.outline || '').trim(),
    ai_detection: aiDetection,
    continuity_ledger: epMeta.continuity_ledger ?? null,
    continuity_check: epMeta.continuity_check ?? null,
    chapter_review: epMeta.chapter_review ?? null,
    review_platform: meta.review_platform || 'fanqie',
  })
})

// GET /novel/chapters/:id/active-task — 本章是否有后台长任务在跑（刷新后恢复按钮禁用态）
app.get('/chapters/:id/active-task', async (c) => {
  const user = getAuthUser(c)
  const id = Number(c.req.param('id'))
  const pack = await episodeAndDramaForUser(id, user.id)
  if (!pack || !isNovelProject(pack.drama)) return notFound(c, '章节不存在')
  return success(c, {
    active: getActiveNovelChapterTask(id, user.id),
  })
})

// GET /novel/dramas/:id/continuity — 全书当前状态与各章账本摘要
app.get('/dramas/:id/continuity', async (c) => {
  const user = getAuthUser(c)
  const id = Number(c.req.param('id'))
  if (!await requireNovelDrama(id, user.id)) return notFound(c, '小说项目不存在')
  return success(c, await getNovelContinuitySummary(id))
})

// POST /novel/chapters/:id/humanize — 手动去 AI 味（只改文风，写回正文）
app.post('/chapters/:id/humanize', async (c) => {
  const user = getAuthUser(c)
  try {
    await assertUserCanGenerate(user.id, user.role)
  } catch (err: any) {
    return badRequest(c, err.message)
  }
  const id = Number(c.req.param('id'))
  const pack = await episodeAndDramaForUser(id, user.id)
  if (!pack || !isNovelProject(pack.drama)) return notFound(c, '章节不存在')

  const episode = hydrateEpisodeRow(pack.episode)
  const body = await c.req.json().catch(() => ({}))
  // 以用户当前编辑器里的正文为准（手动去 AI 味会在 manualHumanizeNovelChapter 内归一到标准阅读排版）
  const fromBody = typeof body.text === 'string' ? body.text : ''
  // 小说正文落盘在 novel-memory，DB episodes.content 可能为空；不能回退到 script_content（写作说明）
  const stored = episode.content || ''
  const prose = fromBody.trim() ? fromBody : stored.trim() ? stored : ''
  if (!prose.trim()) return badRequest(c, '去 AI 味需要本章已有正文')

  const { text: chapterOutline } = resolveChapterOutline(pack)
  const task = beginNovelChapterTask({ chapterId: id, dramaId: pack.drama.id, userId: user.id, kind: 'humanize' })
  if (!task.ok) return chapterTaskConflictResponse(c, task.active)
  logTaskStart('Novel', 'manual-humanize', { chapterId: id, chars: prose.length })
  try {
    const out = await manualHumanizeNovelChapter({
      dramaId: pack.drama.id,
      episodeId: id,
      chapterNumber: episode.episodeNumber,
      dramaMetadata: pack.drama.metadata,
      episodeMetadata: episode.metadata,
      chapterOutline,
      text: prose,
      billing: novelTextBilling(user, '小说章节去AI味', id),
    })
    logTaskSuccess('Novel', 'manual-humanize', {
      chapterId: id,
      attempts: out.humanize_attempts,
      probability: out.ai_detection?.probability,
    })
    return success(c, out)
  } catch (err: any) {
    logTaskError('Novel', 'manual-humanize', { chapterId: id, error: err?.message })
    return badRequest(c, err?.message || '去 AI 味失败')
  } finally {
    task.finish()
  }
})

// POST /novel/chapters/:id/continuity/check — 一致性审校（不写正文）
app.post('/chapters/:id/continuity/check', async (c) => {
  const user = getAuthUser(c)
  try {
    await assertUserCanGenerate(user.id, user.role)
  } catch (err: any) {
    return badRequest(c, err.message)
  }
  const id = Number(c.req.param('id'))
  const pack = await episodeAndDramaForUser(id, user.id)
  if (!pack || !isNovelProject(pack.drama)) return notFound(c, '章节不存在')

  const body = await c.req.json().catch(() => ({}))
  const fromBody = typeof body.text === 'string' ? body.text.trim() : ''
  const prose = fromBody || (pack.episode.content || pack.episode.scriptContent || '').trim()
  if (!prose) return badRequest(c, '章节正文为空，无法审校')

  const { text: chapterOutline } = resolveChapterOutline(pack)
  const meta = parseNovelMetadata(pack.drama.metadata)

  try {
    // 与流式降级审校共用：先补【变更记录】再审；START/DONE 在 checkNovelChapterContinuity 内统一打
    const check = await checkAndSaveChapterContinuity({
      content: prose,
      dramaId: pack.drama.id,
      episodeId: id,
      chapterNumber: pack.episode.episodeNumber,
      dramaTitle: pack.drama.title,
      meta,
      chapterOutline,
      billing: novelTextBilling(user, '小说一致性审校', id),
    })
    return success(c, check)
  } catch (err: any) {
    logTaskError('Novel', 'continuity-check', { chapterId: id, error: err?.message })
    return badRequest(c, err?.message || '审校失败')
  }
})

// POST /novel/chapters/:id/continuity/refresh — 从正文重新提取本章账本并更新全局状态
app.post('/chapters/:id/continuity/refresh', async (c) => {
  const user = getAuthUser(c)
  try {
    await assertUserCanGenerate(user.id, user.role)
  } catch (err: any) {
    return badRequest(c, err.message)
  }
  const id = Number(c.req.param('id'))
  const pack = await episodeAndDramaForUser(id, user.id)
  if (!pack || !isNovelProject(pack.drama)) return notFound(c, '章节不存在')

  const body = await c.req.json().catch(() => ({}))
  const fromBody = typeof body.text === 'string' ? body.text.trim() : ''
  const content = fromBody || (pack.episode.content || pack.episode.scriptContent || '').trim()
  if (!content) return badRequest(c, '章节正文为空，无法提取状态账本')

  logTaskStart('Novel', 'continuity-refresh', { chapterId: id })
  try {
    const result = await finalizeChapterContinuity({
      dramaId: pack.drama.id,
      episodeId: id,
      chapterNumber: pack.episode.episodeNumber,
      content,
      dramaTitle: pack.drama.title,
      billing: novelTextBilling(user, '小说一致性账本提取', id),
      skipIfUnchanged: body.force !== true,
    })
    logTaskSuccess('Novel', 'continuity-refresh', {
      chapterId: id,
      globalUpdated: result.globalUpdated,
      hasLedger: !!result.ledger,
    })
    return success(c, {
      ledger: result.ledger,
      global_updated: result.globalUpdated,
    })
  } catch (err: any) {
    logTaskError('Novel', 'continuity-refresh', { chapterId: id, error: err?.message })
    return badRequest(c, err?.message || '状态账本提取失败')
  }
})

// POST /novel/dramas/:id/continuity/rebuild — 按章号顺序批量重建账本
app.post('/dramas/:id/continuity/rebuild', async (c) => {
  const user = getAuthUser(c)
  try {
    await assertUserCanGenerate(user.id, user.role)
  } catch (err: any) {
    return badRequest(c, err.message)
  }
  const id = Number(c.req.param('id'))
  if (!await requireNovelDrama(id, user.id)) return notFound(c, '小说项目不存在')

  logTaskStart('Novel', 'continuity-rebuild', { dramaId: id })
  try {
    const summary = await rebuildNovelContinuityFromChapters({
      dramaId: id,
      billing: novelTextBilling(user, '小说一致性账本批量重建', id),
    })
    logTaskSuccess('Novel', 'continuity-rebuild', { dramaId: id, ...summary })
    return success(c, summary)
  } catch (err: any) {
    logTaskError('Novel', 'continuity-rebuild', { dramaId: id, error: err?.message })
    return badRequest(c, err?.message || '批量重建失败')
  }
})

// GET /novel/dramas/:id/state-cards — 各章状态卡摘要
app.get('/dramas/:id/state-cards', async (c) => {
  const user = getAuthUser(c)
  const id = Number(c.req.param('id'))
  if (!await requireNovelDrama(id, user.id)) return notFound(c, '小说项目不存在')
  const chapters = await listChapterStateCardSummaries(id)
  return success(c, {
    chapters,
    sync_rebuild_max: STATE_CARD_SYNC_REBUILD_MAX_CHAPTERS,
  })
})

// GET /novel/chapters/:id/state-card — 查看本章完整状态卡
app.get('/chapters/:id/state-card', async (c) => {
  const user = getAuthUser(c)
  const id = Number(c.req.param('id'))
  const pack = await episodeAndDramaForUser(id, user.id)
  if (!pack || !isNovelProject(pack.drama)) return notFound(c, '章节不存在')
  const content = (pack.episode.content || pack.episode.scriptContent || '').trim()
  const card = readEpisodeChapterStateCard(pack.episode.metadata, pack.episode.episodeNumber)
  const stale = !card || (content ? isStateCardStale(card, hashNovelContent(content)) : true)
  return success(c, {
    card,
    stale,
    has_card: !!card,
    chapter_number: pack.episode.episodeNumber,
  })
})

// POST /novel/chapters/:id/state-card/rebuild — 单章重抽状态卡
app.post('/chapters/:id/state-card/rebuild', async (c) => {
  const user = getAuthUser(c)
  try {
    await assertUserCanGenerate(user.id, user.role)
  } catch (err: any) {
    return badRequest(c, err.message)
  }
  const id = Number(c.req.param('id'))
  const pack = await episodeAndDramaForUser(id, user.id)
  if (!pack || !isNovelProject(pack.drama)) return notFound(c, '章节不存在')

  const body = await c.req.json().catch(() => ({}))
  const fromBody = typeof body.text === 'string' ? body.text.trim() : ''
  const content = fromBody || (pack.episode.content || pack.episode.scriptContent || '').trim()
  if (!content) return badRequest(c, '章节正文为空，无法生成状态卡')

  const { text: chapterOutline } = resolveChapterOutline(pack)
  logTaskStart('Novel', 'state-card-rebuild', { chapterId: id })
  try {
    const result = await rebuildChapterStateCard({
      dramaId: pack.drama.id,
      episodeId: id,
      chapterNumber: pack.episode.episodeNumber,
      content,
      dramaTitle: pack.drama.title,
      billing: novelTextBilling(user, '小说状态卡抽取', id),
      preferLlm: body.project_only !== true,
      outlineBeats: chapterOutline || undefined,
      skipIfUnchanged: body.force !== true,
    })
    logTaskSuccess('Novel', 'state-card-rebuild', {
      chapterId: id,
      source: result.source,
      hasCard: !!result.card,
    })
    return success(c, {
      card: result.card,
      source: result.source,
      validation: result.validation ?? null,
      repaired: !!result.repaired,
    })
  } catch (err: any) {
    logTaskError('Novel', 'state-card-rebuild', { chapterId: id, error: err?.message })
    return badRequest(c, err?.message || '状态卡重建失败')
  }
})

// POST /novel/chapters/:id/state-card/validate — 校验本章卡（失败可重抽修复）
app.post('/chapters/:id/state-card/validate', async (c) => {
  const user = getAuthUser(c)
  try {
    await assertUserCanGenerate(user.id, user.role)
  } catch (err: any) {
    return badRequest(c, err.message)
  }
  const id = Number(c.req.param('id'))
  const pack = await episodeAndDramaForUser(id, user.id)
  if (!pack || !isNovelProject(pack.drama)) return notFound(c, '章节不存在')
  const body = await c.req.json().catch(() => ({}))
  const fromBody = typeof body.text === 'string' ? body.text.trim() : ''
  const content = fromBody || (pack.episode.content || pack.episode.scriptContent || '').trim()
  if (!content) return badRequest(c, '章节正文为空，无法校验状态卡')

  logTaskStart('Novel', 'state-card-validate', { chapterId: id })
  try {
    const result = await rebuildChapterStateCard({
      dramaId: pack.drama.id,
      episodeId: id,
      chapterNumber: pack.episode.episodeNumber,
      content,
      dramaTitle: pack.drama.title,
      billing: novelTextBilling(user, '小说状态卡校验', id),
      preferLlm: body.repair !== false,
      skipIfUnchanged: false,
    })
    logTaskSuccess('Novel', 'state-card-validate', {
      chapterId: id,
      status: result.card?.validation_status,
    })
    return success(c, {
      card: result.card,
      validation: result.validation ?? null,
      repaired: !!result.repaired,
    })
  } catch (err: any) {
    logTaskError('Novel', 'state-card-validate', { chapterId: id, error: err?.message })
    return badRequest(c, err?.message || '状态卡校验失败')
  }
})

// POST /novel/dramas/:id/state-cards/rebuild — 全书串行重建（>40 章走 batch-job）
app.post('/dramas/:id/state-cards/rebuild', async (c) => {
  const user = getAuthUser(c)
  try {
    await assertUserCanGenerate(user.id, user.role)
  } catch (err: any) {
    return badRequest(c, err.message)
  }
  const id = Number(c.req.param('id'))
  if (!await requireNovelDrama(id, user.id)) return notFound(c, '小说项目不存在')

  const episodes = await episodesRepo.listSiblingEpisodesOrdered(id)
  const withContent = episodes.filter(e => (e.content || e.scriptContent || '').trim())
  const chapterCount = withContent.length

  if (chapterCount > STATE_CARD_SYNC_REBUILD_MAX_CHAPTERS) {
    logTaskStart('Novel', 'state-cards-rebuild-job', { dramaId: id, chapterCount })
    try {
      const { job, alreadyRunning } = await createAndStartBatchJob({
        userId: user.id,
        userRole: user.role,
        dramaId: id,
        kind: 'state_card_rebuild',
      })
      if (alreadyRunning) {
        return c.json({
          code: 409,
          message: '该项目已有批量任务进行中',
          data: { mode: 'batch_job', job, already_running: true, chapter_count: chapterCount },
        }, 409)
      }
      logTaskSuccess('Novel', 'state-cards-rebuild-job', { dramaId: id, jobId: job.id })
      return success(c, {
        mode: 'batch_job',
        job,
        chapter_count: chapterCount,
        sync_rebuild_max: STATE_CARD_SYNC_REBUILD_MAX_CHAPTERS,
      })
    } catch (err: any) {
      logTaskError('Novel', 'state-cards-rebuild-job', { dramaId: id, error: err?.message })
      return badRequest(c, err?.message || '创建状态卡批量任务失败')
    }
  }

  logTaskStart('Novel', 'state-cards-rebuild-sync', { dramaId: id, chapterCount })
  try {
    const summary = await rebuildAllChapterStateCards({
      dramaId: id,
      billing: novelTextBilling(user, '小说状态卡批量重建', id),
      preferLlm: true,
      stopOnError: true,
    })
    logTaskSuccess('Novel', 'state-cards-rebuild-sync', { dramaId: id, ...summary })
    return success(c, {
      mode: 'sync',
      chapter_count: chapterCount,
      ...summary,
    })
  } catch (err: any) {
    logTaskError('Novel', 'state-cards-rebuild-sync', { dramaId: id, error: err?.message })
    return badRequest(c, err?.message || '状态卡批量重建失败')
  }
})

// POST /novel/dramas/:id/state-cards/validate — 全书串行校验（>40 章走 batch-job）
app.post('/dramas/:id/state-cards/validate', async (c) => {
  const user = getAuthUser(c)
  try {
    await assertUserCanGenerate(user.id, user.role)
  } catch (err: any) {
    return badRequest(c, err.message)
  }
  const id = Number(c.req.param('id'))
  if (!await requireNovelDrama(id, user.id)) return notFound(c, '小说项目不存在')

  const episodes = await episodesRepo.listSiblingEpisodesOrdered(id)
  const withContent = episodes.filter(e => (e.content || e.scriptContent || '').trim())
  const chapterCount = withContent.length

  if (chapterCount > STATE_CARD_SYNC_REBUILD_MAX_CHAPTERS) {
    logTaskStart('Novel', 'state-cards-validate-job', { dramaId: id, chapterCount })
    try {
      const { job, alreadyRunning } = await createAndStartBatchJob({
        userId: user.id,
        userRole: user.role,
        dramaId: id,
        kind: 'state_card_validate',
      })
      if (alreadyRunning) {
        return c.json({
          code: 409,
          message: '该项目已有批量任务进行中',
          data: { mode: 'batch_job', job, already_running: true, chapter_count: chapterCount },
        }, 409)
      }
      return success(c, {
        mode: 'batch_job',
        job,
        chapter_count: chapterCount,
        sync_rebuild_max: STATE_CARD_SYNC_REBUILD_MAX_CHAPTERS,
      })
    } catch (err: any) {
      logTaskError('Novel', 'state-cards-validate-job', { dramaId: id, error: err?.message })
      return badRequest(c, err?.message || '创建状态卡校验任务失败')
    }
  }

  logTaskStart('Novel', 'state-cards-validate-sync', { dramaId: id, chapterCount })
  try {
    const summary = await validateAllChapterStateCards({
      dramaId: id,
      billing: novelTextBilling(user, '小说状态卡批量校验', id),
      repairInvalid: true,
    })
    logTaskSuccess('Novel', 'state-cards-validate-sync', { dramaId: id, ...summary })
    return success(c, { mode: 'sync', chapter_count: chapterCount, ...summary })
  } catch (err: any) {
    logTaskError('Novel', 'state-cards-validate-sync', { dramaId: id, error: err?.message })
    return badRequest(c, err?.message || '状态卡批量校验失败')
  }
})

function aiDetectionIsStale(
  saved: { content_hash?: string; char_count?: number },
  currentText: string,
): boolean {
  if (!saved.content_hash) return true
  const trimmed = currentText.trim()
  if (!trimmed) return true
  return saved.content_hash !== hashNovelContent(trimmed)
}

// GET /novel/review-platforms — 可选审稿平台列表
app.get('/review-platforms', async (c) => {
  const { listNovelReviewPlatforms } = await import('../../common/novel/novel-review-platforms.js')
  return success(c, { platforms: listNovelReviewPlatforms() })
})

// POST /novel/chapters/:id/review — 多维审稿（平台标准 + novel_review + 句式预检）
app.post('/chapters/:id/review', async (c) => {
  const user = getAuthUser(c)
  try {
    await assertUserCanGenerate(user.id, user.role)
  } catch (err: any) {
    return badRequest(c, err.message)
  }
  const id = Number(c.req.param('id'))
  const pack = await episodeAndDramaForUser(id, user.id)
  if (!pack || !isNovelProject(pack.drama)) return notFound(c, '章节不存在')

  const body = await c.req.json().catch(() => ({} as Record<string, unknown>))
  const fromBody = typeof body.text === 'string' ? body.text.trim() : ''
  const content = fromBody || (pack.episode.content || '').trim()
  if (!content) return badRequest(c, '章节正文为空，无法审稿')

  let meta = parseNovelMetadata(pack.drama.metadata)
  const platformRaw = typeof body.platform === 'string' ? body.platform : meta.review_platform
  if (typeof body.platform === 'string' && body.platform.trim() && body.platform !== meta.review_platform) {
    const nextMeta = mergeNovelMetadata(pack.drama.metadata, { review_platform: body.platform.trim() })
    await updateNovelDrama(pack.drama.id, { metadata: nextMeta, updatedAt: now() })
    meta = parseNovelMetadata(nextMeta)
  }

  const chapterNumber = Number(pack.episode.episodeNumber) || 1
  const chapterOutline = extractChapterOutline(meta.outline || '', chapterNumber) || undefined
  const writingBrief = typeof pack.episode.scriptContent === 'string'
    ? pack.episode.scriptContent
    : undefined

  logTaskStart('Novel', 'chapter-review', { chapterId: id, charCount: content.length, platform: platformRaw })
  try {
    const { runChapterReviewPipelineHook } = await import('../../services/novel/novel-chapter-review-hook.js')
    const result = await runChapterReviewPipelineHook({
      content,
      episodeId: id,
      chapterNumber,
      dramaTitle: pack.drama.title,
      meta,
      writingBrief,
      chapterOutline: chapterOutline || undefined,
      platform: platformRaw,
      force: true,
      billing: novelTextBilling(user, '小说章节审稿', id),
    })
    if (!result) return badRequest(c, '审稿未返回结果')
    logTaskSuccess('Novel', 'chapter-review', {
      chapterId: id,
      verdict: result.verdict,
      findings: result.findings.length,
      platform: result.platform,
      blocking: result.pattern_scan.blocking_count,
    })
    return success(c, toSnakeCase(result))
  } catch (err: any) {
    logTaskError('Novel', 'chapter-review', { chapterId: id, error: err?.message })
    return badRequest(c, err?.message || '审稿失败')
  }
})

// POST /novel/chapters/:id/detect-ai — 困惑度检测（优先）+ 统计特征回退
app.post('/chapters/:id/detect-ai', async (c) => {
  const user = getAuthUser(c)
  try {
    await assertUserCanGenerate(user.id, user.role)
  } catch (err: any) {
    return badRequest(c, err.message)
  }
  const id = Number(c.req.param('id'))
  const pack = await episodeAndDramaForUser(id, user.id)
  if (!pack || !isNovelProject(pack.drama)) return notFound(c, '章节不存在')

  const episode = hydrateEpisodeRow(pack.episode)
  const body = await c.req.json().catch(() => ({}))
  const fromBody = typeof body.text === 'string' ? body.text.trim() : ''
  const content = fromBody || (episode.content || '').trim()
  if (!content) return badRequest(c, '章节正文为空，无法检测')

  logTaskStart('Novel', 'detect-ai', { chapterId: id, charCount: content.length })
  try {
    const genre = typeof body.genre === 'string' ? body.genre : 'web_fiction'
    const enableAdversarial = body.enable_adversarial === false ? false : undefined
    let result
    try {
      result = await detectAiTextWithPerplexity(
        content,
        novelTextBilling(user, '小说章节 AI 率检测（困惑度）', id),
        { genre, enableAdversarial },
      )
    } catch (perplexityErr: any) {
      const reason = perplexityErr?.message || '困惑度检测不可用'
      logTaskError('Novel', 'detect-ai-perplexity-fallback', { chapterId: id, error: reason })
      result = await detectAiTextStatisticalFallback(content, reason, { genre })
    }

    const metadata = mergeEpisodeMetadata(pack.episode.metadata, { ai_detection: result })
    await updateNovelChapter(id, { metadata, updatedAt: now() })

    logTaskSuccess('Novel', 'detect-ai', {
      chapterId: id,
      probability: result.probability,
      method: result.method,
      perplexity: result.perplexity,
    })
    return success(c, {
      ...result,
      is_stale: false,
    })
  } catch (err: any) {
    logTaskError('Novel', 'detect-ai', { chapterId: id, error: err?.message })
    return badRequest(c, err?.message || '检测失败')
  }
})

// POST /novel/chapters/:id/generate-brief — 根据关键词生成本章写作说明
app.post('/chapters/:id/generate-brief', async (c) => {
  const user = getAuthUser(c)
  try {
    await assertUserCanGenerate(user.id, user.role)
  } catch (err: any) {
    return badRequest(c, err.message)
  }
  const id = Number(c.req.param('id'))
  const pack = await episodeAndDramaForUser(id, user.id)
  if (!pack || !isNovelProject(pack.drama)) return notFound(c, '章节不存在')

  const body = await c.req.json().catch(() => ({}))
  const keywords = typeof body.keywords === 'string' ? body.keywords.trim() : ''
  if (!keywords) return badRequest(c, '关键词不能为空')
  if (keywords.length > 500) return badRequest(c, '关键词过长（最多 500 字）')

  const { text: chapterOutline } = resolveChapterOutline(pack)
  const meta = parseNovelMetadata(pack.drama.metadata)

  logTaskStart('Novel', 'generate-brief', { chapterId: id })
  try {
    const brief = await generateNovelWritingBrief({
      keywords,
      dramaTitle: pack.drama.title,
      chapterNumber: pack.episode.episodeNumber,
      chapterTitle: pack.episode.title,
      chapterOutline,
      genre: meta.novel_genre || pack.drama.genre || undefined,
      dramaId: pack.drama.id,
      chapterId: id,
      meta,
    }, novelTextBilling(user, '小说写作说明', id))
    logTaskSuccess('Novel', 'generate-brief', { chapterId: id, len: brief.length })
    return success(c, { writing_brief: brief })
  } catch (err: any) {
    logTaskError('Novel', 'generate-brief', { chapterId: id, error: err.message })
    return badRequest(c, err.message || '生成写作说明失败')
  }
})

// POST /novel/chapters/:id/continue — 续写（参考 AI-Writer 取文末上下文）
app.post('/chapters/:id/continue', async (c) => {
  const user = getAuthUser(c)
  try {
    await assertUserCanGenerate(user.id, user.role)
  } catch (err: any) {
    return badRequest(c, err.message)
  }
  const id = Number(c.req.param('id'))
  const pack = await episodeAndDramaForUser(id, user.id)
  if (!pack || !isNovelProject(pack.drama)) return notFound(c, '章节不存在')

  const body = await c.req.json().catch(() => ({}))
  const existingText = typeof body.text === 'string' ? body.text : (pack.episode.content || '')
  const meta = parseNovelMetadata(pack.drama.metadata)
  const lengthHint = resolveContinueSegmentChars(body, meta)
  const skipCheck = body.skip_continuity_check === true
  const { text: chapterOutline } = resolveChapterOutline(pack)
  const writingBrief = (pack.episode.scriptContent || '').trim() || chapterOutline

  const continueArgs = {
    dramaTitle: pack.drama.title,
    chapterNumber: pack.episode.episodeNumber,
    chapterTitle: pack.episode.title,
    existingText,
    meta,
    dramaId: pack.drama.id,
    chapterId: id,
    lengthHint,
    writingBrief,
    chapterOutline,
  }

  const task = beginNovelChapterTask({ chapterId: id, dramaId: pack.drama.id, userId: user.id, kind: 'continue' })
  if (!task.ok) return chapterTaskConflictResponse(c, task.active)
  logTaskStart('Novel', 'continue', { chapterId: id })
  try {
    let segment = await continueNovelChapter(
      continueArgs,
      novelTextBilling(user, '小说续写', id),
    )
    const craftOut = await runChapterCraftContinueHook({
      existingText,
      segment,
      continueArgs,
      episodeId: id,
      chapterNumber: pack.episode.episodeNumber,
      dramaTitle: pack.drama.title,
      meta,
      writingBrief,
      chapterOutline,
      billing: novelTextBilling(user, '小说续写质量审校', id),
    })
    segment = craftOut.segment
    const detached = detachChangeRecordForStorage(segment)
    if (detached.changeBlock) segment = detached.prose

    let continuity_check = null
    if (!skipCheck) {
      const fullAfterContinue = `${existingText}${existingText && !existingText.endsWith('\n') ? '\n' : ''}${segment}`
      continuity_check = await checkAndSaveChapterContinuity({
        content: fullAfterContinue,
        dramaId: pack.drama.id,
        episodeId: id,
        chapterNumber: pack.episode.episodeNumber,
        dramaTitle: pack.drama.title,
        meta,
        chapterOutline,
        billing: novelTextBilling(user, '小说续写一致性审校', id),
      })
    }
    if (segment.trim()) {
      // 后台落盘：即使页面刷新/断线，续写结果也不会丢
      await persistNovelChapterProse(id, `${existingText}${segment}`)
    }
    logTaskSuccess('Novel', 'continue', {
      chapterId: id,
      segmentLen: segment.length,
      craftRewritten: craftOut.rewritten,
      craftScore: craftOut.craft?.score,
    })
    return success(c, {
      segment,
      continuity_check,
      chapter_craft: craftOut.craft,
      rewritten: craftOut.rewritten,
      rewrite_attempts: craftOut.rewriteAttempts,
    })
  } catch (err: any) {
    logTaskError('Novel', 'continue', { chapterId: id, error: err.message })
    if (isContinuityRewriteAbortError(err)) return badRequest(c, err.message)
    return badRequest(c, err.message || '续写失败')
  } finally {
    task.finish()
  }
})

// POST /novel/chapters/:id/continue/stream — 续写（SSE 流式）
app.post('/chapters/:id/continue/stream', async (c) => {
  const user = getAuthUser(c)
  try {
    await assertUserCanGenerate(user.id, user.role)
  } catch (err: any) {
    return badRequest(c, err.message)
  }
  const id = Number(c.req.param('id'))
  const pack = await episodeAndDramaForUser(id, user.id)
  if (!pack || !isNovelProject(pack.drama)) return notFound(c, '章节不存在')

  const body = await c.req.json().catch(() => ({}))
  const existingText = typeof body.text === 'string' ? body.text : (pack.episode.content || '')
  const meta = parseNovelMetadata(pack.drama.metadata)
  const lengthHint = resolveContinueSegmentChars(body, meta)
  const skipCheck = body.skip_continuity_check === true
  const { text: chapterOutline } = resolveChapterOutline(pack)
  const writingBrief = (pack.episode.scriptContent || '').trim() || chapterOutline

  const continueArgs = {
    dramaTitle: pack.drama.title,
    chapterNumber: pack.episode.episodeNumber,
    chapterTitle: pack.episode.title,
    existingText,
    meta,
    dramaId: pack.drama.id,
    chapterId: id,
    lengthHint,
    writingBrief,
    chapterOutline,
  }

  const { messages, options } = await buildContinueNovelMessages(continueArgs)

  const task = beginNovelChapterTask({ chapterId: id, dramaId: pack.drama.id, userId: user.id, kind: 'continue' })
  if (!task.ok) return chapterTaskConflictResponse(c, task.active)
  logTaskStart('Novel', 'continue-stream', { chapterId: id })
  const billing = novelTextBilling(user, '小说续写（流式）', id)
  return streamChatCompletionWithPolish(c, messages, { ...options, billing }, draft =>
    polishNovelChapterProse(draft, { ...billing, reason: '小说续写润色（流式）' }, { mode: 'segment', colloquialBoost: true }).then(
      (text) => normalizeNovelTemporalNumerals(text),
    ),
    async (polished) => {
      const craftOut = await runChapterCraftContinueHook({
        existingText,
        segment: polished,
        continueArgs,
        episodeId: id,
        chapterNumber: pack.episode.episodeNumber,
        dramaTitle: pack.drama.title,
        meta,
        writingBrief,
        chapterOutline,
        billing: novelTextBilling(user, '小说续写质量审校', id),
      })
      let segment = craftOut.segment
      const detached = detachChangeRecordForStorage(segment)
      if (detached.changeBlock) segment = detached.prose

      let continuity_check = null
      if (!skipCheck) {
        const fullText = `${existingText}${existingText && !existingText.endsWith('\n') ? '\n' : ''}${segment}`
        continuity_check = await checkAndSaveChapterContinuity({
          content: fullText,
          dramaId: pack.drama.id,
          episodeId: id,
          chapterNumber: pack.episode.episodeNumber,
          dramaTitle: pack.drama.title,
          meta,
          chapterOutline,
          billing: novelTextBilling(user, '小说续写一致性审校', id),
        })
      }
      if (segment.trim()) {
        // 后台落盘：页面刷新/SSE 断开后任务仍会跑完并保存续写结果
        await persistNovelChapterProse(id, `${existingText}${segment}`)
      }
      return {
        content: segment,
        continuity_check,
        chapter_craft: craftOut.craft,
        rewritten: craftOut.rewritten,
        rewrite_attempts: craftOut.rewriteAttempts,
      }
    },
    { onClose: () => task.finish() },
  )
})

// POST /novel/chapters/:id/generate/stream — 一次生成长章节（SSE 流式）
app.post('/chapters/:id/generate/stream', async (c) => {
  const user = getAuthUser(c)
  try {
    await assertUserCanGenerate(user.id, user.role)
  } catch (err: any) {
    return badRequest(c, err.message)
  }
  const id = Number(c.req.param('id'))
  const pack = await episodeAndDramaForUser(id, user.id)
  if (!pack || !isNovelProject(pack.drama)) return notFound(c, '章节不存在')

  const body = await c.req.json().catch(() => ({}))
  const { text: oldChapterOutline } = resolveChapterOutline(pack)
  let prompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''
  if (!prompt && oldChapterOutline) prompt = oldChapterOutline
  if (!prompt) return badRequest(c, '写作说明不能为空（请填写本章大纲或写作说明）')
  if (prompt.length > 8000) return badRequest(c, '写作说明过长')

  const existingText = typeof body.text === 'string' ? body.text : (pack.episode.content || '')
  let meta = parseNovelMetadata(pack.drama.metadata)
  const billingPrep = novelTextBilling(user, '小说大纲补全', id)
  let chapterOutline = oldChapterOutline
  try {
    const prepared = await prepareOutlineDramaForChapterWrite({
      meta,
      chapterNumber: pack.episode.episodeNumber,
      title: pack.drama.title,
      billing: billingPrep,
      fallbackChapterOutline: oldChapterOutline,
    })
    meta = prepared.meta
    chapterOutline = prepared.writingChapterOutline || oldChapterOutline
    prompt = upgradePromptToDramaOutline({
      prompt,
      oldChapterOutline,
      writingChapterOutline: chapterOutline,
    })
    if (prepared.outlineChanged) {
      await updateNovelDrama(pack.drama.id, {
        metadata: mergeNovelMetadata(pack.drama.metadata, { outline: meta.outline }),
        updatedAt: now(),
      })
    }
  } catch (err: any) {
    if (err instanceof OutlineDramaFieldsError) {
      return badRequest(c, err.message)
    }
    throw err
  }
  const targetLength = resolveTargetChapterChars(body, meta)
  const rewriteMode = body.rewrite === true
  if (rewriteMode && !existingText.trim()) {
    return badRequest(c, '重写需要本章已有正文')
  }

  const generateArgs = {
    dramaTitle: pack.drama.title,
    chapterNumber: pack.episode.episodeNumber,
    chapterTitle: pack.episode.title,
    prompt,
    chapterOutline,
    meta,
    dramaId: pack.drama.id,
    chapterId: id,
    existingText,
    targetLength,
    mode: rewriteMode ? 'rewrite' as const : 'generate' as const,
  }

  const outlineAlignForBeats = (await import('../../services/novel/novel-outline-boundary.js')).alignNovelChapterOutlineBoundary({
    chapterOutline,
    writingBrief: prompt,
    existingText,
    mode: rewriteMode ? 'rewrite' : 'generate',
    chapterNumber: pack.episode.episodeNumber,
  })
  const prevTailForBeats = pack.episode.episodeNumber >= 2
    ? await (await import('../../services/novel/novel-continuity.js')).loadPrevChapterContentTail(
      pack.drama.id,
      pack.episode.episodeNumber,
      1600,
    )
    : ''
  const beatBudgets = resolveChapterBeatBudgets({
    chapterOutline,
    userTarget: targetLength,
    endpointPending: outlineAlignForBeats.endpointPending,
    prevChapterTail: prevTailForBeats,
    chapterNumber: pack.episode.episodeNumber,
    title: pack.drama.title,
  })
  const useBeatSequential = shouldUseBeatSequentialGenerate({
    beatCount: beatBudgets.beatCount,
    enabled: isBeatSequentialGenerateEnabled(meta),
  })

  const billing = novelTextBilling(user, rewriteMode ? '小说章节重写（流式）' : '小说章节生成（流式）', id)
  const skipCheck = body.skip_continuity_check === true

  const taskKind: NovelChapterTaskKind = rewriteMode ? 'rewrite' : 'generate'

  if (useBeatSequential) {
    const beatTask = beginNovelChapterTask({ chapterId: id, dramaId: pack.drama.id, userId: user.id, kind: taskKind })
    if (!beatTask.ok) return chapterTaskConflictResponse(c, beatTask.active)
    logTaskStart('Novel', 'generate-chapter-stream', {
      chapterId: id,
      targetLength,
      rewrite: rewriteMode,
      mode: 'beat_sequential',
      beats: beatBudgets.beatCount,
    })
    return sseResponse(c, async (send) => {
      send({ started: true, status: '按大纲拍点分段生成中…', mode: 'beat_sequential' })
      let generated = ''
      try {
        generated = await generateNovelChapterFull({
          ...generateArgs,
          onBeatProgress: ({ status, textDelta, polishing }) => {
            if (polishing) send({ polishing: true, phase: 'polish', status: status || '正在润色正文…' })
            else if (status) send({ status })
            if (textDelta) send({ text: textDelta })
          },
        }, billing)
        send({ phase: 'review', status: '正在审校（连贯性 / 质量 / 大纲边界）…' })
        try {
          const post = await postProcessNovelChapterContent({
            content: generated,
            dramaId: pack.drama.id,
            episodeId: id,
            chapterNumber: pack.episode.episodeNumber,
            dramaTitle: pack.drama.title,
            meta,
            chapterOutline,
            billing,
            skipCheck,
            generateArgs,
            onProgress: (status) => send({ phase: 'review', status }),
          })
          const hardReject = post.hard_reject === true || post.outline_compliance?.hardReject === true
          if (!hardReject && shouldPersistGeneratedChapter({
            content: post.content,
            outlineCompliance: post.outline_compliance,
            check: post.check,
          })) {
            // 后台落盘：页面刷新后任务仍跑完并写入正文
            await persistNovelChapterProse(id, post.content)
          }
          logTaskSuccess('Novel', 'generate-chapter-stream', {
            chapterId: id,
            len: hardReject ? 0 : post.content.length,
            checkScore: post.check?.score,
            checkPassed: post.check?.passed,
            hardReject,
            mode: 'beat_sequential',
          })
          send({
            content: hardReject ? '' : post.content,
            continuity_check: post.check,
            continuity_ledger: post.ledger,
            chapter_craft: post.craft,
            outline_compliance: post.outline_compliance,
            ai_detection: post.ai_detection,
            chapter_review: post.chapter_review,
            hard_reject: hardReject,
            status: hardReject ? '未通过' : '完成',
          })
          send({ done: true })
          return
        } catch (postErr: any) {
          // 正文已生成：审校链路 LLM busy 时不得整单失败，否则 UI 一直挂旧章缝结论
          logTaskWarn('Novel', 'generate-stream-beat-sequential-post-degraded', {
            chapterId: id,
            error: postErr?.message || String(postErr),
          })
          const chapterNumber = pack.episode.episodeNumber
          let body = generated
          if (chapterNumber >= 2) {
            try {
              const prevTail = await loadPrevChapterContentTail(pack.drama.id, chapterNumber, 1600)
              const purged = stripSeamReplayOpening({
                content: body,
                chapterNumber,
                prevChapterTail: prevTail,
                chapterOutline,
              })
              if (purged.stripped) body = purged.text
            } catch { /* ignore */ }
          }
          let continuity_check = null
          if (!skipCheck) {
            continuity_check = await checkAndSaveChapterContinuity({
              content: body,
              dramaId: pack.drama.id,
              episodeId: id,
              chapterNumber,
              dramaTitle: pack.drama.title,
              meta,
              chapterOutline,
              billing,
            })
          }
          // 降级仍补跑去AI味 + 审稿，避免正文落库却无检测/审稿
          let ai_detection = null as Awaited<ReturnType<typeof runNovelChapterDegradedTail>>['ai_detection']
          let chapter_review = null as Awaited<ReturnType<typeof runNovelChapterDegradedTail>>['chapter_review']
          try {
            const tail = await runNovelChapterDegradedTail({
              content: body,
              dramaId: pack.drama.id,
              episodeId: id,
              chapterNumber,
              dramaTitle: pack.drama.title,
              meta,
              chapterOutline,
              billing,
              onProgress: (status) => send({ phase: 'review', status }),
            })
            body = tail.content
            ai_detection = tail.ai_detection
            chapter_review = tail.chapter_review
          } catch (tailErr: any) {
            logTaskWarn('Novel', 'generate-stream-beat-sequential-degraded-tail-fail', {
              chapterId: id,
              error: tailErr?.message || String(tailErr),
            })
            try {
              const epRow = await episodesRepo.findEpisodeById(id)
              const cleared = mergeEpisodeMetadata(epRow?.metadata, { ai_detection: undefined })
              await episodesRepo.updateEpisode(id, { metadata: cleared, updatedAt: now() })
            } catch { /* ignore */ }
          }
          if (shouldPersistGeneratedChapter({ content: body, check: continuity_check })) {
            await persistNovelChapterProse(id, body)
          }
          logTaskSuccess('Novel', 'generate-chapter-stream', {
            chapterId: id,
            len: body.length,
            checkScore: continuity_check?.score,
            checkPassed: continuity_check?.passed,
            degraded: true,
            mode: 'beat_sequential',
          })
          send({
            content: body,
            continuity_check,
            ai_detection,
            chapter_review,
            status: '完成（审校降级）',
            degraded: true,
          })
          send({ done: true })
          return
        }
      } catch (err: any) {
        logTaskWarn('Novel', 'generate-stream-beat-sequential-fail', {
          chapterId: id,
          error: err?.message || String(err),
          hadGenerated: [...generated].length,
        })
        send({ error: err?.message || '生成失败' })
      }
    }, { onClose: () => beatTask.finish() })
  }

  const { messages, options, minLen, maxLen } = await buildGenerateNovelChapterMessages(generateArgs)

  const task = beginNovelChapterTask({ chapterId: id, dramaId: pack.drama.id, userId: user.id, kind: taskKind })
  if (!task.ok) return chapterTaskConflictResponse(c, task.active)
  logTaskStart('Novel', 'generate-chapter-stream', { chapterId: id, targetLength, maxLen, rewrite: rewriteMode })
  return streamChatCompletionWithPolish(
    c,
    messages,
    { ...options, billing },
    async (draft) => {
      const chapterNumber = pack.episode.episodeNumber
      let pre = normalizeNovelTemporalNumerals(draft)
      try {
        const anchor = await ensureAnchor(pack.drama.id, chapterNumber)
        pre = normalizeNovelTemporalNumerals(stripLeadingAnchorEcho(pre, anchor))
      } catch {
        pre = normalizeNovelTemporalNumerals(stripLeadingAnchorEcho(pre, ''))
      }
      let polished = normalizeNovelTemporalNumerals(
        await polishNovelChapterProse(pre, { ...billing, reason: '小说章节润色（流式）' }, {
          minLen,
          maxLen,
          mode: 'chapter',
          colloquialBoost: true,
        }),
      )
      polished = normalizeNovelTemporalNumerals(stripLeadingAnchorEcho(polished, ''))
      // 流式润色/补字若把开篇冲早于上章末（冷开篇），回退润色前稿
      if (chapterNumber >= 2 && chapterOutline?.trim() && pre.trim()) {
        try {
          const prevTail = await loadPrevChapterContentTail(pack.drama.id, chapterNumber, 1600)
          const coldArgs = {
            chapterNumber,
            prevChapterTail: prevTail,
            chapterOutline,
          }
          const draftCold = !!detectChapterSeamColdOpen({ content: pre, ...coldArgs })
          const polishCold = !!detectChapterSeamColdOpen({ content: polished, ...coldArgs })
          if (polishCold && !draftCold) {
            logTaskWarn('Novel', 'stream-polish-reverted-cold-open', {
              chapterNumber,
              draftChars: [...pre].length,
              polishChars: [...polished].length,
            })
            polished = pre
          }
        } catch {
          /* ignore */
        }
      }
      // 流式路径必须本地 purge（不经 generateNovelChapterFull）
      if (chapterNumber >= 2) {
        try {
          const prevTail = await loadPrevChapterContentTail(pack.drama.id, chapterNumber, 1600)
          const purged = stripSeamReplayOpening({
            content: polished,
            chapterNumber,
            prevChapterTail: prevTail,
            chapterOutline,
          })
          if (purged.stripped) {
            logTaskWarn('Novel', 'stream-seam-purged-after-polish', { chapterNumber })
            polished = purged.text
          }
        } catch { /* ignore */ }
      }
      return polished
    },
    async (polished, _billing, notify) => {
      logTaskWarn('Novel', 'generate-stream-post-process-start', {
        chapterId: id,
        chars: [...polished].length,
      })
      try {
        const post = await postProcessNovelChapterContent({
          content: polished,
          dramaId: pack.drama.id,
          episodeId: id,
          chapterNumber: pack.episode.episodeNumber,
          dramaTitle: pack.drama.title,
          meta,
          chapterOutline,
          billing,
          skipCheck,
          generateArgs,
          onProgress: (status) => notify?.({ phase: 'review', status }),
        })
        const hardReject = post.hard_reject === true
        if (shouldPersistGeneratedChapter({
          content: post.content,
          hardReject,
          outlineCompliance: post.outline_compliance,
          check: post.check,
        })) {
          // 后台落盘：页面刷新后任务仍跑完并写入正文
          await persistNovelChapterProse(id, post.content)
        }
        logTaskSuccess('Novel', 'generate-chapter-stream', {
          chapterId: id,
          len: hardReject ? 0 : (post.content || '').length,
          checkScore: post.check?.score,
          checkPassed: post.check?.passed,
          hardReject,
        })
        return {
          content: post.content,
          continuity_check: post.check,
          continuity_ledger: post.ledger,
          chapter_craft: post.craft,
          outline_compliance: post.outline_compliance,
          ai_detection: post.ai_detection,
          chapter_review: post.chapter_review,
          hard_reject: hardReject,
        }
      } catch (err: any) {
        logTaskWarn('Novel', 'generate-stream-post-process-fail', {
          chapterId: id,
          error: err?.message || String(err),
        })
        // 润色稿已出：审校失败时降级返回，避免 UI 一直挂旧章缝结论
        const chapterNumber = pack.episode.episodeNumber
        let body = polished
        if (chapterNumber >= 2) {
          try {
            const prevTail = await loadPrevChapterContentTail(pack.drama.id, chapterNumber, 1600)
            const purged = stripSeamReplayOpening({
              content: body,
              chapterNumber,
              prevChapterTail: prevTail,
              chapterOutline,
            })
            if (purged.stripped) body = purged.text
          } catch { /* ignore */ }
        }
        let continuity_check = null
        if (!skipCheck) {
          continuity_check = await checkAndSaveChapterContinuity({
            content: body,
            dramaId: pack.drama.id,
            episodeId: id,
            chapterNumber,
            dramaTitle: pack.drama.title,
            meta,
            chapterOutline,
            billing,
          })
        }
        let ai_detection = null as Awaited<ReturnType<typeof runNovelChapterDegradedTail>>['ai_detection']
        let chapter_review = null as Awaited<ReturnType<typeof runNovelChapterDegradedTail>>['chapter_review']
        try {
          const tail = await runNovelChapterDegradedTail({
            content: body,
            dramaId: pack.drama.id,
            episodeId: id,
            chapterNumber,
            dramaTitle: pack.drama.title,
            meta,
            chapterOutline,
            billing,
            onProgress: (status) => notify?.({ phase: 'review', status }),
          })
          body = tail.content
          ai_detection = tail.ai_detection
          chapter_review = tail.chapter_review
        } catch (tailErr: any) {
          logTaskWarn('Novel', 'generate-stream-post-process-degraded-tail-fail', {
            chapterId: id,
            error: tailErr?.message || String(tailErr),
          })
          try {
            const epRow = await episodesRepo.findEpisodeById(id)
            const cleared = mergeEpisodeMetadata(epRow?.metadata, { ai_detection: undefined })
            await episodesRepo.updateEpisode(id, { metadata: cleared, updatedAt: now() })
          } catch { /* ignore */ }
        }
        if (shouldPersistGeneratedChapter({ content: body, check: continuity_check })) {
          await persistNovelChapterProse(id, body)
        }
        logTaskSuccess('Novel', 'generate-chapter-stream', {
          chapterId: id,
          len: body.length,
          checkScore: continuity_check?.score,
          checkPassed: continuity_check?.passed,
          degraded: true,
        })
        return {
          content: body,
          continuity_check,
          ai_detection,
          chapter_review,
          degraded: true,
        }
      }
    },
    { onClose: () => task.finish() },
  )
})

// POST /novel/chapters/:id/generate — 一次生成长章节
app.post('/chapters/:id/generate', async (c) => {
  const user = getAuthUser(c)
  try {
    await assertUserCanGenerate(user.id, user.role)
  } catch (err: any) {
    return badRequest(c, err.message)
  }
  const id = Number(c.req.param('id'))
  const pack = await episodeAndDramaForUser(id, user.id)
  if (!pack || !isNovelProject(pack.drama)) return notFound(c, '章节不存在')

  const body = await c.req.json().catch(() => ({}))
  const { text: oldChapterOutline } = resolveChapterOutline(pack)
  let prompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''
  if (!prompt && oldChapterOutline) prompt = oldChapterOutline
  if (!prompt) return badRequest(c, '写作说明不能为空（请填写本章大纲或写作说明）')
  if (prompt.length > 8000) return badRequest(c, '写作说明过长')

  const existingText = typeof body.text === 'string' ? body.text : (pack.episode.content || '')
  let meta = parseNovelMetadata(pack.drama.metadata)
  let chapterOutline = oldChapterOutline
  try {
    const prepared = await prepareOutlineDramaForChapterWrite({
      meta,
      chapterNumber: pack.episode.episodeNumber,
      title: pack.drama.title,
      billing: novelTextBilling(user, '小说大纲补全', id),
      fallbackChapterOutline: oldChapterOutline,
    })
    meta = prepared.meta
    chapterOutline = prepared.writingChapterOutline || oldChapterOutline
    prompt = upgradePromptToDramaOutline({
      prompt,
      oldChapterOutline,
      writingChapterOutline: chapterOutline,
    })
    if (prepared.outlineChanged) {
      await updateNovelDrama(pack.drama.id, {
        metadata: mergeNovelMetadata(pack.drama.metadata, { outline: meta.outline }),
        updatedAt: now(),
      })
    }
  } catch (err: any) {
    if (err instanceof OutlineDramaFieldsError) {
      return badRequest(c, err.message)
    }
    throw err
  }
  const targetLength = resolveTargetChapterChars(body, meta)
  const rewriteMode = body.rewrite === true
  if (rewriteMode && !existingText.trim()) {
    return badRequest(c, '重写需要本章已有正文')
  }

  const task = beginNovelChapterTask({
    chapterId: id,
    dramaId: pack.drama.id,
    userId: user.id,
    kind: rewriteMode ? 'rewrite' : 'generate',
  })
  if (!task.ok) return chapterTaskConflictResponse(c, task.active)
  logTaskStart('Novel', 'generate-chapter', { chapterId: id, rewrite: rewriteMode })
  try {
    const strictContinuity = body.skip_continuity_rewrite === true
      ? false
      : meta.continuity_strict !== false
    const pipeline = await runNovelChapterPipeline({
      generateArgs: {
        dramaTitle: pack.drama.title,
        chapterNumber: pack.episode.episodeNumber,
        chapterTitle: pack.episode.title,
        prompt,
        chapterOutline,
        meta,
        dramaId: pack.drama.id,
        chapterId: id,
        existingText,
        targetLength,
        mode: rewriteMode ? 'rewrite' : 'generate',
      },
      dramaId: pack.drama.id,
      episodeId: id,
      chapterNumber: pack.episode.episodeNumber,
      dramaTitle: pack.drama.title,
      meta,
      chapterOutline,
      billing: novelTextBilling(user, rewriteMode ? '小说章节重写' : '小说章节生成', id),
      strictContinuity,
      skipFinalizeWhenCheckFails: strictContinuity,
      skipCheck: body.skip_continuity_check === true,
    })

    logTaskSuccess('Novel', 'generate-chapter', {
      chapterId: id,
      len: pipeline.content.length,
      rewritten: pipeline.rewritten,
      rewriteAttempts: pipeline.rewrite_attempts,
      checkScore: pipeline.check?.score,
      rewriteMode,
    })

    const metaPatch: Partial<import('../../common/drama/episode-meta.js').EpisodeMetadata> = {}
    if (pipeline.causal_change_record) metaPatch.causal_change_record = pipeline.causal_change_record
    if (pipeline.check) metaPatch.continuity_check = pipeline.check
    if (pipeline.ai_detection) metaPatch.ai_detection = pipeline.ai_detection
    const nextMetadata = Object.keys(metaPatch).length
      ? mergeEpisodeMetadata(pack.episode.metadata, metaPatch)
      : pack.episode.metadata
    const hardReject = pipeline.hard_reject === true || pipeline.outline_compliance?.hardReject === true
    // 硬拒不写正文（可写审校元数据），避免跳场冷开篇落库
    await updateNovelChapter(id, {
      ...(hardReject || !pipeline.content.trim() ? {} : { content: pipeline.content }),
      ...(nextMetadata !== pack.episode.metadata ? { metadata: nextMetadata } : {}),
      updatedAt: now(),
    })

    return success(c, {
      content: hardReject ? '' : pipeline.content,
      causal_change_record: pipeline.causal_change_record,
      continuity_check: pipeline.check,
      continuity_ledger: pipeline.ledger,
      rewritten: pipeline.rewritten,
      rewrite_attempts: pipeline.rewrite_attempts,
      outline_compliance: pipeline.outline_compliance,
      chapter_craft: pipeline.craft,
      ai_detection: pipeline.ai_detection,
      chapter_review: pipeline.chapter_review,
      hard_reject: hardReject,
    })
  } catch (err: any) {
    logTaskError('Novel', 'generate-chapter', { chapterId: id, error: err.message })
    return badRequest(c, err.message || '生成失败')
  } finally {
    task.finish()
  }
})

// POST /novel/dramas/:id/generate-remaining/stream — 批量撰写章节（SSE 进度）
app.post('/dramas/:id/generate-remaining/stream', async (c) => {
  const user = getAuthUser(c)
  try {
    await assertUserCanGenerate(user.id, user.role)
  } catch (err: any) {
    return badRequest(c, err.message)
  }
  const id = Number(c.req.param('id'))
  if (!await requireNovelDrama(id, user.id)) return notFound(c, '小说项目不存在')

  const body = await c.req.json().catch(() => ({} as Record<string, unknown>))
  const scope = {
    mode: body.mode as 'remaining' | 'all' | 'range' | 'chapters' | undefined,
    chapter_numbers: Array.isArray(body.chapter_numbers)
      ? body.chapter_numbers.map((n: unknown) => Number(n)).filter((n: number) => Number.isFinite(n))
      : undefined,
    from_chapter: body.from_chapter != null ? Number(body.from_chapter) : undefined,
    to_chapter: body.to_chapter != null ? Number(body.to_chapter) : undefined,
    overwrite: body.overwrite === true,
  }

  return sseResponse(c, async (send) => {
    const signal = c.req.raw.signal
    const summary = await batchGenerateNovelChapters({
      dramaId: id,
      userId: user.id,
      userRole: user.role,
      scope,
      onProgress: (progress) => send({ progress }),
      shouldStop: () => signal.aborted,
    })
    send({ summary, stopped: signal.aborted })
  })
})

// --- 三层长记忆（world_bible / character_sheets / plot_ledger）---

// POST /novel/dramas/:id/memory/init
app.post('/dramas/:id/memory/init', async (c) => {
  const user = getAuthUser(c)
  const id = Number(c.req.param('id'))
  const pack = await requireNovelDrama(id, user.id)
  if (!pack) return notFound(c, '小说项目不存在')
  const meta = parseNovelMetadata(pack.metadata)
  const mgr = new NovelMemoryManager(id)
  const result = mgr.init({
    outline: meta.outline,
    premise: meta.premise,
    title: pack.title,
  })
  return success(c, { ...result, paths: novelMemoryPaths(id) })
})

// GET /novel/dramas/:id/memory
app.get('/dramas/:id/memory', async (c) => {
  const user = getAuthUser(c)
  const id = Number(c.req.param('id'))
  if (!await requireNovelDrama(id, user.id)) return notFound(c, '小说项目不存在')
  const mgr = new NovelMemoryManager(id)
  if (!NovelMemoryManager.exists(id)) {
    return success(c, { initialized: false, paths: novelMemoryPaths(id) })
  }
  return success(c, {
    initialized: true,
    paths: novelMemoryPaths(id),
    anchor: readAnchor(id) || null,
    world_bible: mgr.readWorld(),
    character_sheets: mgr.readChars(),
    plot_ledger: mgr.readPlot(),
  })
})

// PUT /novel/dramas/:id/memory/:file
app.put('/dramas/:id/memory/:file', async (c) => {
  const user = getAuthUser(c)
  const id = Number(c.req.param('id'))
  if (!await requireNovelDrama(id, user.id)) return notFound(c, '小说项目不存在')
  const file = c.req.param('file') as 'world_bible' | 'character_sheets' | 'plot_ledger'
  if (!['world_bible', 'character_sheets', 'plot_ledger'].includes(file)) {
    return badRequest(c, '无效文件键')
  }
  const body = await c.req.json().catch(() => ({} as { content?: string }))
  if (typeof body.content !== 'string') return badRequest(c, '缺少 content')
  const mgr = new NovelMemoryManager(id)
  if (!NovelMemoryManager.exists(id)) mgr.init()
  if (file === 'world_bible') mgr.writeWorld(body.content)
  else if (file === 'character_sheets') mgr.writeChars(body.content)
  else mgr.writePlot(body.content)
  return success(c, { saved: file })
})

// POST /novel/dramas/:id/memory/brief — 生成创作提示词
app.post('/dramas/:id/memory/brief', async (c) => {
  const user = getAuthUser(c)
  const id = Number(c.req.param('id'))
  const pack = await requireNovelDrama(id, user.id)
  if (!pack) return notFound(c, '小说项目不存在')
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>))
  const chapter = Number(body.chapter)
  const vol = body.vol != null ? Number(body.vol) : undefined
  if (!Number.isFinite(chapter) || chapter < 1) return badRequest(c, '无效 chapter')
  const meta = parseNovelMetadata(pack.metadata)
  const mgr = new NovelMemoryManager(id)
  if (!NovelMemoryManager.exists(id)) {
    mgr.init({ outline: meta.outline, premise: meta.premise, title: pack.title })
  }
  const resolvedVol = vol ?? mgr.resolveVol(chapter, meta.outline)
  const title = typeof body.title === 'string' ? body.title : undefined
  const brief = typeof body.brief === 'string' ? body.brief : undefined
  const prompt = await mgr.buildChapterPrompt({
    vol: resolvedVol,
    chapter,
    title,
    brief,
    outline: meta.outline,
  })
  const outPath = `${novelMemoryPaths(id).root}/prompt_vol${resolvedVol}_ch${chapter}.txt`
  fs.writeFileSync(outPath, prompt, 'utf-8')
  return success(c, { prompt, path: outPath, vol: resolvedVol, chapter })
})

// POST /novel/dramas/:id/memory/review
app.post('/dramas/:id/memory/review', async (c) => {
  const user = getAuthUser(c)
  const id = Number(c.req.param('id'))
  if (!await requireNovelDrama(id, user.id)) return notFound(c, '小说项目不存在')
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>))
  const vol = Number(body.vol) || 1
  const lastChapter = Number(body.last_chapter)
  if (!Number.isFinite(lastChapter) || lastChapter < 1) return badRequest(c, '无效 last_chapter')
  const mgr = new NovelMemoryManager(id)
  if (!NovelMemoryManager.exists(id)) return badRequest(c, '长记忆未初始化')
  const issues = await mgr.review(vol, lastChapter)
  return success(c, { issues, passed: issues.length === 0 })
})

// POST /novel/dramas/:id/memory/snapshot
app.post('/dramas/:id/memory/snapshot', async (c) => {
  const user = getAuthUser(c)
  const id = Number(c.req.param('id'))
  if (!await requireNovelDrama(id, user.id)) return notFound(c, '小说项目不存在')
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>))
  const vol = Number(body.vol) || 1
  const mgr = new NovelMemoryManager(id)
  if (!NovelMemoryManager.exists(id)) return badRequest(c, '长记忆未初始化')
  const path = mgr.snapshot(vol)
  return success(c, { path })
})

// GET /novel/dramas/:id/memory/anchor
app.get('/dramas/:id/memory/anchor', async (c) => {
  const user = getAuthUser(c)
  const id = Number(c.req.param('id'))
  if (!await requireNovelDrama(id, user.id)) return notFound(c, '小说项目不存在')
  return success(c, { anchor: readAnchor(id) || null, path: novelMemoryPaths(id).anchor })
})

// PUT /novel/dramas/:id/memory/anchor
app.put('/dramas/:id/memory/anchor', async (c) => {
  const user = getAuthUser(c)
  const id = Number(c.req.param('id'))
  if (!await requireNovelDrama(id, user.id)) return notFound(c, '小说项目不存在')
  const body = await c.req.json().catch(() => ({} as { anchor?: string }))
  if (typeof body.anchor !== 'string' || !body.anchor.trim()) return badRequest(c, '缺少 anchor 一行文本')
  writeAnchor(id, body.anchor)
  return success(c, { anchor: body.anchor.trim() })
})

export default app
