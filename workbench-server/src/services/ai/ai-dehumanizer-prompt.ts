import { loadAgentSkills } from '../../agents/skills.js'
import {
  AI_DEHUMANIZER_AGENT_TYPE,
  AI_DEHUMANIZER_DEFAULT_PROMPT,
  AI_DEHUMANIZER_MANUAL_FULL_REWRITE_PROMPT,
  AI_DEHUMANIZER_MANUAL_SEGMENT_PROMPT,
} from '../../agents/ai-dehumanizer-defaults.js'
import { WEBNOVEL_HUMAN_PROSE_STYLE, WEBNOVEL_STAT_FINGERPRINT_GUIDE } from '../../agents/webnovel-prose-style.js'
import { getAgentConfig } from '../../common/agent/agent-config.js'
import { appendLessonsToPrompt } from '../lesson/generation-lessons.js'
import type { ChatCompletionOptions } from './ai.js'

export async function buildDehumanizerSystem(opts?: {
  fullRewrite?: boolean
  segmentRewrite?: boolean
}): Promise<string> {
  // 手动整章改写：不叠通用 SKILL.md 的「宁少改 / 删改≤15%」与通用统计指纹合同。
  // 不再注入长篇“100% 人工参考稿”锚点：实测模型会连它的铺陈旁白/解释句一起模仿，
  // 朱雀人工特征从 54.21% 跌到 26.45%；手动模式直接用短对白+动作+心理吐槽的专项提示。
  if (opts?.segmentRewrite) {
    return await appendLessonsToPrompt(AI_DEHUMANIZER_MANUAL_SEGMENT_PROMPT, AI_DEHUMANIZER_AGENT_TYPE)
  }
  if (opts?.fullRewrite) {
    return await appendLessonsToPrompt(AI_DEHUMANIZER_MANUAL_FULL_REWRITE_PROMPT, AI_DEHUMANIZER_AGENT_TYPE)
  }
  const cfg = await getAgentConfig(AI_DEHUMANIZER_AGENT_TYPE)
  const base = cfg?.systemPrompt?.trim() || AI_DEHUMANIZER_DEFAULT_PROMPT
  const skills = loadAgentSkills(AI_DEHUMANIZER_AGENT_TYPE)
  const parts = [base]
  // 轻量排版 + 三件套指纹规则；勿叠完整口语化清单（易整章重写、分数反升）
  parts.push('', WEBNOVEL_HUMAN_PROSE_STYLE, '', WEBNOVEL_STAT_FINGERPRINT_GUIDE)
  if (skills) parts.push('', skills)
  return await appendLessonsToPrompt(parts.join('\n'), AI_DEHUMANIZER_AGENT_TYPE)
}

export async function dehumanizerCompletionOptions(fallback: ChatCompletionOptions = {}): Promise<ChatCompletionOptions> {
  const cfg = await getAgentConfig(AI_DEHUMANIZER_AGENT_TYPE)
  return {
    // 保留调用方的 config / enableThinking 等选项（整章重写需要显式模型和关思考）
    ...fallback,
    maxTokens: cfg?.maxTokens ?? fallback.maxTokens ?? 8192,
    // humanize-text 推荐 1.0–1.3 以增加 burstiness；可被设置页覆盖
    temperature: cfg?.temperature ?? fallback.temperature ?? 1.05,
  }
}
