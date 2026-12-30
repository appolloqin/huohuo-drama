import * as dramasRepo from '../../db/repos/dramas/index.js'
import * as episodesRepo from '../../db/repos/episodes/index.js'
import type { EpisodeRow } from '../../db/repos/types.js'
import { now } from '../../common/http/response.js'

export async function updateNovelDrama(id: number, patch: Record<string, unknown>) {
  await dramasRepo.updateDrama(id, patch)
}

export async function listNovelChapters(dramaId: number) {
  return dramasRepo.listActiveEpisodesByDrama(dramaId)
}

export async function listOrderedNovelChapters(dramaId: number) {
  return episodesRepo.listSiblingEpisodesOrdered(dramaId)
}

export async function createNovelChapter(
  dramaId: number,
  title: string,
): Promise<EpisodeRow | null> {
  const existing = await episodesRepo.listSiblingEpisodesOrdered(dramaId)
  const nextNum = existing.length ? Math.max(...existing.map((e) => e.episodeNumber)) + 1 : 1
  const ts = now()
  const res = await episodesRepo.insertEpisode({
    dramaId,
    episodeNumber: nextNum,
    title: title || `第${nextNum}章`,
    status: 'draft',
    createdAt: ts,
    updatedAt: ts,
  })
  return episodesRepo.findEpisodeById(Number(res.lastInsertRowid))
}

export async function updateNovelChapter(id: number, patch: Record<string, unknown>) {
  await episodesRepo.updateEpisode(id, patch)
}

/**
 * 服务端落盘章节正文（updateEpisode 会按小说项目走 novel-chapter-service + 最新 metadata 合并）。
 * 用于后台长任务完成时持久化结果：即使页面已刷新/SSE 已断开，任务完成后正文也不会丢。
 */
export async function persistNovelChapterProse(episodeId: number, content: string): Promise<void> {
  await updateNovelChapter(episodeId, { content, updatedAt: now() })
}
