/**
 * 小说章节级后台任务登记（进程内）。
 *
 * 手动去AI味 / 一次生成本章 / AI 重写 / AI 续写 都是长耗时操作；
 * 页面刷新或 SSE 断线后服务端任务仍会继续执行，前端通过状态接口恢复
 * 「进行中」禁用态，并阻止同一章节并发启动第二个改写任务（避免正文互相覆盖、重复扣积分）。
 */
export type NovelChapterTaskKind = 'humanize' | 'generate' | 'rewrite' | 'continue'

export type NovelChapterTaskSnapshot = {
  id: string
  chapter_id: number
  drama_id: number
  user_id: number
  kind: NovelChapterTaskKind
  started_at: string
}

type ChapterTaskEntry = NovelChapterTaskSnapshot

const activeByChapter = new Map<number, ChapterTaskEntry>()

let taskSeq = 0

function toSnapshot(entry: ChapterTaskEntry): NovelChapterTaskSnapshot {
  return { ...entry }
}

export const NOVEL_CHAPTER_TASK_LABELS: Record<NovelChapterTaskKind, string> = {
  humanize: '去AI味',
  generate: '一次生成本章',
  rewrite: 'AI 重写',
  continue: 'AI 续写',
}

export function chapterTaskConflictMessage(active: NovelChapterTaskSnapshot): string {
  const label = NOVEL_CHAPTER_TASK_LABELS[active.kind] || '章节任务'
  return `本章后台仍在执行「${label}」，请等待任务完成后再操作`
}

export function beginNovelChapterTask(args: {
  chapterId: number
  dramaId: number
  userId: number
  kind: NovelChapterTaskKind
}):
  | { ok: true; task: NovelChapterTaskSnapshot; finish: () => void }
  | { ok: false; active: NovelChapterTaskSnapshot } {
  const existing = activeByChapter.get(args.chapterId)
  if (existing) {
    return { ok: false, active: toSnapshot(existing) }
  }
  taskSeq += 1
  const entry: ChapterTaskEntry = {
    id: `chapter-${args.chapterId}-${Date.now()}-${taskSeq}`,
    chapter_id: args.chapterId,
    drama_id: args.dramaId,
    user_id: args.userId,
    kind: args.kind,
    started_at: new Date().toISOString(),
  }
  activeByChapter.set(args.chapterId, entry)
  let finished = false
  const finish = () => {
    if (finished) return
    finished = true
    if (activeByChapter.get(args.chapterId)?.id === entry.id) {
      activeByChapter.delete(args.chapterId)
    }
  }
  return { ok: true, task: toSnapshot(entry), finish }
}

export function getActiveNovelChapterTask(chapterId: number, userId?: number): NovelChapterTaskSnapshot | null {
  const entry = activeByChapter.get(chapterId)
  if (!entry) return null
  if (userId != null && entry.user_id !== userId) return null
  return toSnapshot(entry)
}

export function listActiveNovelChapterTasksForDrama(dramaId: number, userId: number): NovelChapterTaskSnapshot[] {
  const list: NovelChapterTaskSnapshot[] = []
  for (const entry of activeByChapter.values()) {
    if (entry.drama_id === dramaId && entry.user_id === userId) list.push(toSnapshot(entry))
  }
  return list
}
