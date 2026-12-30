import { Hono } from 'hono'
import { success, badRequest } from '../../common/http/response.js'
import { getAuthUser } from '../../common/auth/http-auth.js'
import { assertUserCanGenerate } from '../../services/credits/credits.js'
import { saveUploadedFile } from '../../common/media/storage.js'
import {
  detectHubAudioFile,
  detectHubText,
  detectHubTextFile,
  detectHubVideoFile,
  resolveUploadedPath,
  type DetectHubOptions,
} from '../../services/ai/ai-detect-hub.js'
import { logTaskError, logTaskStart, logTaskSuccess } from '../../common/task/task-logger.js'
import { humanizeAiText, type HumanizeDetectionHint } from '../../services/ai/ai-dehumanizer.js'
import { requireAdmin } from '../../middleware/auth.js'
import * as aiDetectRetrain from '../../services/ai/ai-detect-retrain.js'
import { rebuildFingerprintProfile } from '../../services/ai/ai-detect-model-fingerprint.js'
import * as aiDetectStore from '../../services/ai/ai-detect-store.js'
import {
  detectTextFileWithZhuque,
  detectTextWithZhuque,
  resolveZhuqueConfig,
} from '../../services/ai/ai-detect-zhuque.js'
import { runZhuqueGuidedHumanize } from '../../services/novel/novel-chapter-ai-humanize-hook.js'
import { countNovelChars } from '../../common/novel/novel-char-limit.js'
import { now } from '../../common/http/response.js'

const app = new Hono()

function parseDetectOpts(body: Record<string, unknown>): DetectHubOptions {
  const genre = typeof body.genre === 'string' ? body.genre : undefined
  const enableAdversarial = body.enable_adversarial === false ? false : undefined
  const tier = typeof body.budget_tier === 'string' ? body.budget_tier : undefined
  const budgetTier = tier === 'short' || tier === 'standard' || tier === 'long' ? tier : undefined
  return { genre, enableAdversarial, budgetTier }
}

function parseDetectOptsFromForm(body: Record<string, unknown>): DetectHubOptions {
  return parseDetectOpts(body)
}

// POST /ai-detect/text — 直接输入文本
app.post('/text', async (c) => {
  const user = getAuthUser(c)
  try {
    await assertUserCanGenerate(user.id, user.role)
  } catch (err: any) {
    return badRequest(c, err.message)
  }
  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>
  const text = typeof body.text === 'string' ? body.text : ''
  if (!text.trim()) return badRequest(c, '请输入待检测文本')

  logTaskStart('AiDetect', 'text', { userId: user.id, chars: text.length })
  try {
    const result = await detectHubText(text, user.id, user.role, parseDetectOpts(body))
    logTaskSuccess('AiDetect', 'text', { probability: result.probability, method: result.method })
    return success(c, result)
  } catch (err: any) {
    logTaskError('AiDetect', 'text', { error: err?.message })
    return badRequest(c, err?.message || '检测失败')
  }
})

async function handleUpload(
  c: any,
  kind: 'file' | 'audio' | 'video',
) {
  const user = getAuthUser(c)
  try {
    await assertUserCanGenerate(user.id, user.role)
  } catch (err: any) {
    return badRequest(c, err.message)
  }

  const body = await c.req.parseBody()
  const file = body['file']
  if (!file || !(file instanceof File)) return badRequest(c, '请上传文件')
  const opts = parseDetectOptsFromForm(body as Record<string, unknown>)

  logTaskStart('AiDetect', kind, { userId: user.id, name: file.name, size: file.size })
  try {
    const buffer = await file.arrayBuffer()
    const relative = await saveUploadedFile(buffer, 'ai-detect-uploads', file.name)
    const absPath = resolveUploadedPath(relative)

    let result
    if (kind === 'file') {
      result = await detectHubTextFile(absPath, file.name, user.id, user.role, opts)
    } else if (kind === 'audio') {
      result = await detectHubAudioFile(absPath, file.name, user.id, user.role, opts)
    } else {
      result = await detectHubVideoFile(absPath, file.name, user.id, user.role, opts)
    }

    logTaskSuccess('AiDetect', kind, {
      probability: result.probability,
      source: result.transcript_source,
    })
    return success(c, result)
  } catch (err: any) {
    logTaskError('AiDetect', kind, { error: err?.message })
    return badRequest(c, err?.message || '检测失败')
  }
}

// ── 腾讯朱雀官方检测（经 EdgeOne Makers 网关）────────────────

// GET /ai-detect/zhuque/status — 是否已在「设置 → AI 服务 → 检测模型」配置朱雀检测
app.get('/zhuque/status', async (c) => {
  const resolved = await resolveZhuqueConfig()
  return success(c, {
    configured: resolved.configured,
    message: resolved.configured ? '' : resolved.reason,
  })
})

// POST /ai-detect/zhuque — 朱雀官方文本检测报告
app.post('/zhuque', async (c) => {
  const user = getAuthUser(c)
  try {
    await assertUserCanGenerate(user.id, user.role)
  } catch (err: any) {
    return badRequest(c, err.message)
  }
  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>
  const text = typeof body.text === 'string' ? body.text : ''
  if (!text.trim()) return badRequest(c, '请输入待检测文本')
  const isMerge = body.is_merge === true || body.is_merge === 'true'

  logTaskStart('AiDetect', 'zhuque', { userId: user.id, chars: text.length })
  try {
    // 朱雀接口调用失败（超时/网络/HTTP/返回异常）时自动回退本地同口径分类（local_fallback=true）
    const result = await detectTextWithZhuque(text, { isMerge, localFallback: true })
    logTaskSuccess('AiDetect', 'zhuque', {
      risk: result.ratio_confidence,
      segments: result.segment_count,
      localFallback: result.local_fallback === true,
    })
    return success(c, result)
  } catch (err: any) {
    logTaskError('AiDetect', 'zhuque', { error: err?.message })
    return badRequest(c, err?.message || '朱雀检测失败')
  }
})

// POST /ai-detect/zhuque/file — 文件提取正文后送朱雀检测
app.post('/zhuque/file', async (c) => {
  const user = getAuthUser(c)
  try {
    await assertUserCanGenerate(user.id, user.role)
  } catch (err: any) {
    return badRequest(c, err.message)
  }
  const body = await c.req.parseBody()
  const file = body['file']
  if (!file || !(file instanceof File)) return badRequest(c, '请上传文件')
  const isMergeRaw = body['is_merge']
  const isMerge = isMergeRaw === 'true'

  logTaskStart('AiDetect', 'zhuque_file', { userId: user.id, name: file.name, size: file.size })
  try {
    const buffer = await file.arrayBuffer()
    const relative = await saveUploadedFile(buffer, 'ai-detect-uploads', file.name)
    const absPath = resolveUploadedPath(relative)
    const result = await detectTextFileWithZhuque(absPath, file.name, { isMerge, localFallback: true })
    logTaskSuccess('AiDetect', 'zhuque_file', {
      risk: result.ratio_confidence,
      source: result.source_name,
      localFallback: result.local_fallback === true,
    })
    return success(c, result)
  } catch (err: any) {
    logTaskError('AiDetect', 'zhuque_file', { error: err?.message })
    return badRequest(c, err?.message || '朱雀检测失败')
  }
})

// POST /ai-detect/file — 长文本文件
app.post('/file', c => handleUpload(c, 'file'))

// POST /ai-detect/audio — 音频转写后检测
app.post('/audio', c => handleUpload(c, 'audio'))

// POST /ai-detect/video — 字幕/转写后检测
app.post('/video', c => handleUpload(c, 'video'))

// POST /ai-detect/humanize — 去 AI 味改写（引用 ai_dehumanizer Agent + Skill）
app.post('/humanize', async (c) => {
  const user = getAuthUser(c)
  try {
    await assertUserCanGenerate(user.id, user.role)
  } catch (err: any) {
    return badRequest(c, err.message)
  }

  const body = await c.req.json().catch(() => ({}))
  const text = typeof body.text === 'string' ? body.text : ''
  const detection = (body.detection || null) as HumanizeDetectionHint | null
  const useZhuque = body.provider === 'zhuque' || body.use_zhuque === true

  logTaskStart('AiDetect', 'humanize', { userId: user.id, chars: text.length, provider: useZhuque ? 'zhuque' : 'local' })
  try {
    if (useZhuque) {
      const out = await runZhuqueGuidedHumanize({
        text,
        billing: {
          userId: user.id,
          role: user.role,
          reason: '去AI味改写',
          resourceType: 'ai_dehumanizer',
        },
        maxAttempts: 3,
        logModule: 'AiDetect',
        billingReasonPrefix: 'AI检测页去AI味',
      })
      if (!out.configured) {
        return badRequest(c, '朱雀检测尚未配置：请在「设置 → AI 服务 → 检测模型」配置后再用朱雀引导改写')
      }
      if (!out.ok) {
        logTaskError('AiDetect', 'humanize', { provider: 'zhuque', error: out.error })
        return badRequest(c, `朱雀检测失败：${out.error}`)
      }
      const content = out.content
      const charCount = countNovelChars(content)
      const baselinePct = (out.baseline.ratio_confidence * 100).toFixed(2)
      const finalPct = (out.final.ratio_confidence * 100).toFixed(2)
      const pipeline = out.accepted > 0
        ? `zhuque-guided-surgery (${out.attempts}轮, 朱雀疑似 ${baselinePct}% → ${finalPct}%)`
        : `zhuque-guarded (${out.attempts}轮, 朱雀疑似 ${baselinePct}% → ${finalPct}%，未改善已保留原文)`
      logTaskSuccess('AiDetect', 'humanize', {
        provider: 'zhuque',
        char_count: charCount,
        attempts: out.attempts,
        accepted: out.accepted,
        baseline_ratio: out.baseline.ratio_confidence,
        final_ratio: out.final.ratio_confidence,
      })
      return success(c, {
        content,
        char_count: charCount,
        pipeline,
        zhuque_result: out.final,
        warning: out.warning,
      })
    }
    const out = await humanizeAiText(
      { text, detection },
      {
        userId: user.id,
        role: user.role,
        reason: '去AI味改写',
        resourceType: 'ai_dehumanizer',
      },
    )
    logTaskSuccess('AiDetect', 'humanize', { char_count: out.char_count })
    return success(c, out)
  } catch (err: any) {
    logTaskError('AiDetect', 'humanize', { error: err?.message })
    return badRequest(c, err?.message || '改写失败')
  }
})

// POST /ai-detect/feedback — 用户反馈（可选授权存 excerpt）
app.post('/feedback', async (c) => {
  const user = getAuthUser(c)
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>))
  const contentHash = typeof body.content_hash === 'string' ? body.content_hash.trim() : ''
  const label = body.label === 'human' || body.label === 'ai' ? body.label : null
  if (!contentHash || !label) return badRequest(c, '缺少 content_hash 或 label（human/ai）')
  const consent = body.consent_store === true || body.consent_store === 1
  const excerpt = consent && typeof body.text === 'string'
    ? [...body.text.trim()].slice(0, 4000).join('')
    : ''
  const id = await aiDetectStore.feedbackRepo.insert({
    runId: Number.isFinite(Number(body.run_id)) ? Number(body.run_id) : null,
    contentHash,
    userId: user.id,
    sourceType: typeof body.source_type === 'string' ? body.source_type : 'text',
    declaredLabel: label,
    adminLabel: null,
    consentStore: excerpt ? 1 : 0,
    note: typeof body.note === 'string' ? body.note.slice(0, 500) : null,
    excerpt: excerpt || null,
    genre: typeof body.genre === 'string' ? body.genre : 'web_fiction',
    createdAt: now(),
  })
  return success(c, { id })
})

app.get('/admin/calibration/status', requireAdmin, async (c) => {
  return success(c, await aiDetectRetrain.getCalibrationStatus())
})

app.post('/admin/calibration/retrain', requireAdmin, async (c) => {
  const result = await aiDetectRetrain.retrainFromSamplesFile()
  if (!result.ok) return badRequest(c, result.reason || '重训失败')
  return success(c, result)
})

app.post('/admin/calibration/rollback', requireAdmin, async (c) => {
  const r = await aiDetectRetrain.rollbackProfile()
  if (!r.ok) return badRequest(c, r.reason || '回滚失败')
  return success(c, r)
})

app.post('/admin/calibration/fingerprints/rebuild', requireAdmin, async (c) => {
  return success(c, await rebuildFingerprintProfile())
})

app.post('/admin/feedback/:id/review', requireAdmin, async (c) => {
  const id = Number(c.req.param('id'))
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>))
  const label = body.admin_label === 'human' || body.admin_label === 'ai' ? body.admin_label : null
  if (!Number.isFinite(id) || !label) return badRequest(c, 'id 与 admin_label(human/ai) 必填')
  await aiDetectStore.feedbackRepo.setAdminLabel(id, label)
  return success(c, { ok: true })
})

export default app
