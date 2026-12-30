/**
 * AI 服务抽象层 — 从数据库配置中获取 provider 和 API key
 */
import * as aiConfigsRepo from '../../db/repos/ai-service-configs/index.js'
import { logTaskProgress, logTaskWarn } from '../../common/task/task-logger.js'
import { countNovelChars } from '../../common/novel/novel-char-limit.js'
import { joinProviderUrl } from './adapters/url.js'
import {
  modelFamily,
  sameFamilyDetect,
} from '../../common/novel/novel-model-family.js'
import { chargeTextUsage, parseConfigSettings, resolveThinkingEnabled, resolveTokenUsage } from '../credits/credits.js'
import {
  applyMiniMaxTextRequestParams,
  isMiniMaxTextConfig,
  resolveMiniMaxReasoningSplit,
} from './minimax-text.js'
import {
  applyKimiFixedSamplingOmit,
  applyKimiK3ThinkingGuard,
  isKimiFixedSamplingModel,
  isKimiK3FamilyModel,
} from './kimi-text.js'
import { fetchWithRetry, isTransientNetworkError } from '../../common/http/fetch-retry.js'
import {
  formatTextApiError,
  isTextProviderSensitiveError,
  TEXT_SENSITIVE_RETRY_STEER,
} from '../../common/ai/text-api-errors.js'
import { resolveUserServiceConfig } from './user-ai-config-resolve.js'
import { getUserTextAuditModelSettings, resolveTextAuditAiConfig } from './text-audit-model.js'
import {
  defaultPerplexityModelName,
  getUserDefaultPerplexityModelSettings,
  resolveDefaultPerplexityAiConfig,
} from './text-perplexity-model.js'
import { normalizeNovelDialogueQuotes } from '../../common/novel/novel-dialogue-quotes.js'
import { repairNovelReplacementCharsLexicon } from '../../common/novel/novel-replacement-char.js'

export type ServiceType = 'text' | 'image' | 'video' | 'audio'

export {
  UserAiConfigError,
  assertEpisodeMediaConfigReady,
  assertHuohuoAgentReady,
  assertHuohuoPresetReady,
  assertUserAiConfigReady,
  assertUserDefaultCatalogReady,
  assertUserServiceConfigReady,
  getUserAiConfigReadiness,
  isHuohuoPresetEffective,
  resolveMediaGenerationConfig,
  resolveUserCatalogModel,
  resolveUserServiceConfig,
  shouldChargeMediaGeneration,
  shouldChargeServiceGeneration,
} from './user-ai-config-resolve.js'
export {
  getUserTextAuditModelSettings,
  saveUserTextAuditModelSettings,
  isTextAuditModelActive,
} from './text-audit-model.js'
export {
  getUserDefaultPerplexityModelSettings,
  saveUserDefaultPerplexityModelSettings,
  isDefaultPerplexityModelActive,
} from './text-perplexity-model.js'
export { resolveServiceConfigById, resolveActiveConfigForUser } from './user-ai-config-resolve.js'

export interface AIConfig {
  id?: number
  serviceType?: ServiceType
  provider: string
  baseUrl: string
  apiKey: string
  model: string
  settings?: string | Record<string, unknown> | null
}

export function getTextProviderBaseUrl(config: AIConfig) {
  const provider = config.provider.toLowerCase()

  if (provider === 'openai' || provider === 'openrouter' || provider === 'huohuo' || provider === 'deepseek' || provider === 'minimax') {
    return joinProviderUrl(config.baseUrl, '/v1', '')
  }

  if (provider === 'volcengine') {
    return joinProviderUrl(config.baseUrl, '/api/v3', '')
  }

  if (provider === 'ali') {
    return joinProviderUrl(config.baseUrl, '/compatible-mode/v1', '')
  }

  return config.baseUrl
}

export type ConfigResolveOpts = { userId?: number; role?: string }

export async function getActiveConfig(
  serviceType: ServiceType,
  opts?: ConfigResolveOpts,
): Promise<AIConfig | null> {
  try {
    const { config } = await resolveUserServiceConfig(serviceType, opts)
    return config
  } catch (err) {
    if (opts?.userId && opts.role !== 'admin') throw err
    logTaskWarn('AIConfig', 'active-config-missing', { serviceType, error: (err as Error).message })
    return null
  }
}

export async function getTextConfig(opts?: ConfigResolveOpts): Promise<AIConfig> {
  const { config } = await resolveUserServiceConfig('text', opts)
  return config
}

/**
 * 审/判用文本配置：启用独立审核模型时，解析到「该型号所属」的文本服务行（正确的 provider/key）；
 * 未启用 / 未配置 / 找不到对应服务 → 回退写作文本配置。
 *
 * 须带 userId 才会读用户「文本审核模型」；无 userId 会落到平台火火 preset（易误用已关停的型号）。
 */
export async function getTextAuditConfig(opts?: ConfigResolveOpts): Promise<AIConfig> {
  if (opts?.userId) {
    const audit = await getUserTextAuditModelSettings(opts.userId)
    if (audit.enabled && audit.model) {
      let preferProvider: string | undefined
      try {
        preferProvider = (await getTextConfig(opts)).provider
      } catch {
        preferProvider = undefined
      }
      const resolved = await resolveTextAuditAiConfig(audit.model, preferProvider)
      if (resolved) return resolved
      logTaskWarn('AIConfig', 'text-audit-model-unresolved', {
        userId: opts.userId,
        model: audit.model,
      })
    }
  }
  return getTextConfig(opts)
}

export async function getTextConfigWithModels(): Promise<{
  cfg: AIConfig
  models: string[]
  settings: Record<string, unknown>
}> {
  const rows = (await aiConfigsRepo.listServiceConfigsByType('text'))
    .filter(r => r.isActive)
    .sort((a, b) => (b.priority || 0) - (a.priority || 0))
  const active = rows[0]
  if (!active) throw new Error('No active text AI config')
  return rowToTextConfigBundle(active)
}

/**
 * 按模型名提示挑选已启用的文本配置（例：手动整章去AI味优先走 kimi-k3）。
 * 未命中时返回 null，调用方自行回退到默认最高优先级配置。
 */
export async function getTextConfigForModelHint(modelPattern: RegExp): Promise<{
  cfg: AIConfig
  models: string[]
  settings: Record<string, unknown>
} | null> {
  const rows = (await aiConfigsRepo.listServiceConfigsByType('text'))
    .filter(r => r.isActive)
    .sort((a, b) => (b.priority || 0) - (a.priority || 0))
  for (const row of rows) {
    const bundle = rowToTextConfigBundle(row)
    const hit = bundle.models.find(m => modelPattern.test(m))
    if (hit) return { ...bundle, cfg: { ...bundle.cfg, model: hit } }
  }
  return null
}

function rowToTextConfigBundle(active: {
  id: number
  provider: string | null
  baseUrl: string
  apiKey: string
  model: string | null
  settings: string | Record<string, unknown> | null
}): {
  cfg: AIConfig
  models: string[]
  settings: Record<string, unknown>
} {
  const models = active.model ? JSON.parse(active.model) : []
  const modelList = Array.isArray(models)
    ? models.filter((m): m is string => typeof m === 'string' && m.trim().length > 0)
    : []
  return {
    cfg: {
      id: active.id,
      serviceType: 'text',
      provider: active.provider || '',
      baseUrl: active.baseUrl,
      apiKey: active.apiKey,
      model: modelList[0] || '',
      settings: active.settings,
    },
    models: modelList,
    settings: parseConfigSettings(active.settings),
  }
}

/** 某文本服务行是否可能承载指定困惑度型号（按厂商/根地址启发式） */
export function textConfigCanHostPerplexityModel(args: {
  provider: string
  baseUrl: string
  models?: string[]
  targetModel: string
}): boolean {
  const target = (args.targetModel || '').trim()
  if (!target) return false
  if ((args.models || []).some((m) => m.trim() === target)) return true
  const family = modelFamily(target)
  const p = (args.provider || '').toLowerCase()
  const u = (args.baseUrl || '').toLowerCase()
  if (family === 'qwen') return p === 'ali' || /dashscope|aliyun/.test(u)
  if (family === 'deepseek') return p === 'deepseek' || /deepseek/.test(u)
  if (family === 'openai') return p === 'openai' || /openai\.com|azure/.test(u)
  if (family === 'anthropic') return p === 'anthropic' || /anthropic/.test(u)
  if (family === 'zhipu') return p === 'zhipu' || /bigmodel|zhipu/.test(u)
  return false
}

type TextConfigRowLite = {
  id: number
  isActive?: boolean | number | null
  priority?: number | null
  provider: string | null
  baseUrl: string
  apiKey: string
  model: string | null
  settings: string | Record<string, unknown> | null
}

function isRowActive(row: TextConfigRowLite): boolean {
  return row.isActive === true || row.isActive === 1
}

function readRowPerplexityModel(row: TextConfigRowLite): string {
  const settings = parseConfigSettings(row.settings)
  return typeof settings.perplexityModel === 'string' ? settings.perplexityModel.trim() : ''
}

function readRowModelList(row: TextConfigRowLite): string[] {
  if (!row.model) return []
  try {
    const models = JSON.parse(row.model)
    return Array.isArray(models)
      ? models.filter((m): m is string => typeof m === 'string' && m.trim().length > 0)
      : []
  } catch {
    return []
  }
}

function hostArgsForRow(row: TextConfigRowLite, targetModel: string) {
  return {
    provider: row.provider || '',
    baseUrl: row.baseUrl || '',
    models: readRowModelList(row),
    targetModel,
  }
}

/**
 * 困惑度模型全局复用：不必每个写作文本配置都填一遍。
 * 优先级：当前写作配置 → 其他启用配置 → 曾配置过的停用配置 → 其他配置模型列表里更可能支持 logprobs 的型号。
 */
export function resolveSharedPerplexitySelection(rows: TextConfigRowLite[]): {
  writingRow: TextConfigRowLite
  pplModel: string
  hostRow: TextConfigRowLite
  source: 'writing' | 'shared-active' | 'shared-inactive' | 'host-model-list' | 'none'
} {
  const sorted = [...rows].sort((a, b) => (b.priority || 0) - (a.priority || 0))
  const active = sorted.filter(isRowActive)
  const writingRow = active[0]
  if (!writingRow) throw new Error('No active text AI config')

  type Hit = { model: string; row: TextConfigRowLite; source: 'writing' | 'shared-active' | 'shared-inactive' }
  let hit: Hit | null = null

  const writingPpl = readRowPerplexityModel(writingRow)
  if (writingPpl) hit = { model: writingPpl, row: writingRow, source: 'writing' }

  if (!hit) {
    for (const r of active) {
      const m = readRowPerplexityModel(r)
      if (m) {
        hit = { model: m, row: r, source: 'shared-active' }
        break
      }
    }
  }

  if (!hit) {
    for (const r of sorted) {
      if (isRowActive(r)) continue
      const m = readRowPerplexityModel(r)
      if (m) {
        hit = { model: m, row: r, source: 'shared-inactive' }
        break
      }
    }
  }

  if (!hit) {
    const pickFromList = (list: TextConfigRowLite[]) => {
      for (const r of list) {
        const models = readRowModelList(r)
        const preferred = models.find((m) => /qwen-plus|qwen-turbo/i.test(m) && supportsLogprobsHeuristic(m))
          || models.find((m) => supportsLogprobsHeuristic(m))
        if (preferred) return { model: preferred, row: r as TextConfigRowLite }
      }
      return null
    }
    const fromActive = pickFromList(active)
    const fromAny = fromActive || pickFromList(sorted)
    if (fromAny) {
      return {
        writingRow,
        pplModel: fromAny.model,
        hostRow: fromAny.row,
        source: 'host-model-list',
      }
    }
    return { writingRow, pplModel: '', hostRow: writingRow, source: 'none' }
  }

  // 宿主：优先「写出该困惑度型号」的配置，否则任意能承载的启用/停用配置
  const preferHost = hit.row
  let hostRow = preferHost
  if (!textConfigCanHostPerplexityModel(hostArgsForRow(preferHost, hit.model))) {
    const better =
      active.find((r) => textConfigCanHostPerplexityModel(hostArgsForRow(r, hit!.model)))
      || sorted.find((r) => textConfigCanHostPerplexityModel(hostArgsForRow(r, hit!.model)))
    if (!better) {
      throw new Error(
        `困惑度模型「${hit.model}」无法通过已有文本服务调用。请启用可承载该型号的文本配置（如阿里云 DashScope），或在任一文本配置中改填可支持 logprobs 的困惑度模型（如 qwen-plus）。`,
      )
    }
    hostRow = better
  }

  return { writingRow, pplModel: hit.model, hostRow, source: hit.source }
}

/**
 * 困惑度专用：优先用户「默认困惑度模型」；否则全站复用已配置的困惑度型号。
 * 异系检测时改走能承载该型号的文本服务。
 */
export async function getPerplexityConfigWithModels(opts?: {
  userId?: number
}): Promise<{
  cfg: AIConfig
  models: string[]
  settings: Record<string, unknown>
  writingProvider: string
  perplexityModel: string
}> {
  const rows = await aiConfigsRepo.listServiceConfigsByType('text')
  const activeRows = rows.filter(isRowActive).sort((a, b) => (b.priority || 0) - (a.priority || 0))
  const writingRow = activeRows[0]
  if (!writingRow) throw new Error('No active text AI config')
  const writingBundle = rowToTextConfigBundle(writingRow)

  if (opts?.userId) {
    const userPpl = await getUserDefaultPerplexityModelSettings(opts.userId)
    if (userPpl.enabled && userPpl.model.trim()) {
      const resolved = await resolveDefaultPerplexityAiConfig(userPpl.model, writingBundle.cfg.provider)
      if (resolved) {
        const modelName = defaultPerplexityModelName(userPpl.model)
        logTaskWarn('AI', 'perplexity-user-default', {
          userId: opts.userId,
          writingProvider: writingBundle.cfg.provider,
          hostProvider: resolved.provider,
          hostBaseUrl: resolved.baseUrl,
          perplexityModel: modelName,
          ref: userPpl.model,
        })
        return {
          cfg: resolved,
          models: [modelName, ...((await rowModelsIfAny(resolved.id)) || [])].filter(
            (m, i, arr) => m && arr.indexOf(m) === i,
          ),
          settings: {
            perplexityModel: modelName,
          },
          writingProvider: writingBundle.cfg.provider,
          perplexityModel: modelName,
        }
      }
      logTaskWarn('AI', 'perplexity-user-default-unresolved', {
        userId: opts.userId,
        ref: userPpl.model,
      })
    }
  }

  const { pplModel, hostRow, source } = resolveSharedPerplexitySelection(rows)

  if (!pplModel) {
    return {
      ...writingBundle,
      writingProvider: writingBundle.cfg.provider,
      perplexityModel: '',
    }
  }

  if (hostRow.id !== writingRow.id || source !== 'writing') {
    logTaskWarn('AI', 'perplexity-shared-reuse', {
      writingProvider: writingRow.provider,
      writingBaseUrl: writingRow.baseUrl,
      hostProvider: hostRow.provider,
      hostBaseUrl: hostRow.baseUrl,
      perplexityModel: pplModel,
      source,
      hostActive: isRowActive(hostRow),
    })
  }

  const hostBundle = rowToTextConfigBundle(hostRow)
  return {
    cfg: hostBundle.cfg,
    models: hostBundle.models,
    settings: {
      ...hostBundle.settings,
      perplexityModel: pplModel,
    },
    writingProvider: writingBundle.cfg.provider,
    perplexityModel: pplModel,
  }
}

async function rowModelsIfAny(configId?: number): Promise<string[]> {
  if (!configId) return []
  const row = await aiConfigsRepo.findServiceConfigById(configId)
  if (!row) return []
  return readRowModelList(row)
}

/** 启发式：哪些型号更可能支持 logprobs（仅作排序参考，不再注入未配置的型号） */
function supportsLogprobsHeuristic(model: string): boolean {
  const m = model.toLowerCase()
  // qwen3.5/3.7/3.8 常不支持 OpenAI compat completions/logprobs
  if (/qwen3\.(5|7|8)|qwen3-[578]|qwen-max|vl|omni|tts/i.test(m)) return false
  // DeepSeek V3/V4 flash 等常不返回 chat logprobs
  if (/deepseek.*flash|deepseek-v[34]|deepseek-reasoner/i.test(m)) return false
  // kimi-k3 / k2.5+ 官方不支持自定义 logprobs
  if (/kimi-k3|kimi-k2\.[567]/.test(m)) return false
  if (/qwen-plus|qwen-turbo|qwen3-(?!5|7|8)/i.test(m)) return true
  return !/3\.[578]|thinking/i.test(m)
}

/**
 * DashScope OpenAI 兼容模式常不认带日期快照 ID（报 Unsupported model … compatibility mode）。
 * 展开为稳定别名：qwen-plus-2025-04-28 → qwen-plus。
 */
export function expandPerplexityModelAliases(model: string): string[] {
  const m = (model || '').trim()
  if (!m) return []
  const out: string[] = [m]
  const snap = m.match(/^(qwen-plus|qwen-turbo|qwen-flash|qwen-max)(?:-\d{4}-\d{2}-\d{2}|-latest)$/i)
  if (snap?.[1] && snap[1].toLowerCase() !== m.toLowerCase()) {
    out.push(snap[1])
  }
  return out
}

/** /completions 失败后是否应直接换下一候选（跳过 chat）。兼容模式「型号不支持」应改试 chat。 */
export function shouldSkipChatAfterCompletionsFail(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || '')
  if (/unsupported model[^]*compatibility mode/i.test(msg)) return false
  if (/unsupported model/i.test(msg) && /compatibility mode/i.test(msg)) return false
  // 网关无 /completions：应改试 chat，勿当终态失败
  if (isCompletionsEndpointMissing(err)) return false
  return /does not support.*logprobs|logprobs.*not support|not support.*logprobs/i.test(msg)
}

/** 网关未实现 POST /v1/completions（中转站常见） */
export function isCompletionsEndpointMissing(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || '')
  return /接口不存在[^]*\/completions|\/v1\/completions|not found[^]*completions|completions[^]*(?:not found|does not exist|404)/i.test(
    msg,
  )
}

/**
 * 是否优先走 chat 续写 logprobs（跳过 /completions）。
 * DashScope、多数中转、Qwen/DeepSeek 商用常无可用的 completions+echo+logprobs。
 */
export function shouldPreferChatLogprobs(cfg: AIConfig, model?: string): boolean {
  const provider = (cfg.provider || '').toLowerCase()
  const base = cfg.baseUrl || ''
  if (provider === 'ali' || /dashscope|aliyun/i.test(base)) return true
  if (provider === 'deepseek' || /deepseek/i.test(base)) return true
  const m = (model || cfg.model || '').toLowerCase()
  if (/qwen|deepseek/i.test(m)) return true
  // 明确像官方 OpenAI 时才优先 completions
  if (provider === 'openai' || /api\.openai\.com|openai\.azure/i.test(base)) return false
  // 其余中转/自建默认 chat-first，避免先打一枪「接口不存在」
  return true
}

/**
 * 困惑度检测候选模型：只使用设置中的「困惑度检测模型」+ 文本服务已配置的模型列表。
 * 不再硬编码 qwen-plus / qwen-turbo 等回退型号。
 * 若已明确填写困惑度模型，不再追加异系写作主模型（避免 DeepSeek 无 logprobs 盖掉真实错误）。
 */
export function buildPerplexityModelCandidates(
  cfg: AIConfig,
  models: string[],
  settings: Record<string, unknown>,
): string[] {
  const ordered: string[] = []
  const seen = new Set<string>()
  const push = (m: string) => {
    const v = m.trim()
    if (!v || seen.has(v)) return
    seen.add(v)
    ordered.push(v)
  }

  const fromSettings = typeof settings.perplexityModel === 'string' ? settings.perplexityModel : ''
  if (fromSettings.trim()) {
    for (const alias of expandPerplexityModelAliases(fromSettings.trim())) push(alias)
    for (const m of models) {
      if (supportsLogprobsHeuristic(m) && sameFamilyDetect(fromSettings, m)) push(m)
    }
    return ordered
  }

  // 配置列表中更可能支持 logprobs 的优先
  for (const m of models) {
    if (supportsLogprobsHeuristic(m)) push(m)
  }
  if (cfg.model && supportsLogprobsHeuristic(cfg.model)) push(cfg.model)

  // 其余已配置型号（含主模型）作为兜底，仍不引入列表外硬编码名
  for (const m of models) push(m)
  if (cfg.model) push(cfg.model)

  return ordered
}

export type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string }

/**
 * 调用当前启用的文本服务（OpenAI 兼容 /chat/completions），用于一次性补全。
 */
export type TextBillingContext = {
  userId: number
  role?: string
  reason: string
  resourceType?: string
  resourceId?: number
}

export type ChatCompletionOptions = {
  maxTokens?: number
  temperature?: number
  /** 显式 top_p；须在 extraBody 之后写回，避免被配置盖掉 */
  topP?: number
  /** 可复现采样（OpenAI/DeepSeek 兼容；best-effort） */
  seed?: number
  billing?: TextBillingContext
  /** 困惑度检测可指定模型（如 qwen-plus 快照，qwen3.5-plus 不支持 logprobs） */
  model?: string
  /** 覆盖默认写作文本配置（困惑度异系宿主） */
  config?: AIConfig
  /** 显式开启思考；MiniMax 默认强制关闭（避免 reasoning 有、content 空） */
  enableThinking?: boolean
  /**
   * MiniMax reasoning_split 覆盖；未传则读服务配置 minimaxReasoningSplit（默认 true）。
   * 仅当配置显式关闭时，空正文重试才可改为 false。
   */
  minimaxReasoningSplit?: boolean
  /**
   * MiniMax-M3.1-Flash reasoning_effort；未传默认 medium（官方省略=max，长请求易超时）。
   * 审校/变更记录等短任务建议 low。
   */
  minimaxReasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  /**
   * content 空时从 reasoning 抢救的策略：
   * - auto：先 JSON 再叙事（写作）
   * - json：只接受可解析审校/结构化 JSON（审校调用）
   */
  salvageMode?: 'auto' | 'json'
  /**
   * 强制 JSON 对象输出（OpenAI/DeepSeek 兼容 response_format）。
   * 审校调用建议开启，减少散文总因挤掉 dimensions。
   */
  responseFormatJsonObject?: boolean
  /**
   * 正文类调用：finish_reason=length 时抛出可重试错误（并触发 maxTokens 抬升），
   * 避免截断稿被静默当成完整输出。
   */
  rejectTruncated?: boolean
}

async function maybeChargeText(cfg: AIConfig, messages: ChatMessage[], output: string, usage: any, billing?: TextBillingContext) {
  if (!billing) return
  const { totalTokens, estimated } = resolveTokenUsage(usage, messages, output)
  await chargeTextUsage({
    userId: billing.userId,
    role: billing.role,
    config: cfg,
    totalTokens,
    tokensEstimated: estimated,
    reason: billing.reason,
    resourceType: billing.resourceType,
    resourceId: billing.resourceId,
  })
}

/** reference 打分计费出口（内部复用 maybeChargeText 语义与估算逻辑） */
export async function maybeChargeTextPublic(
  cfg: AIConfig, messages: ChatMessage[], output: string, usage: any, billing?: TextBillingContext,
): Promise<void> {
  return maybeChargeText(cfg, messages, output, usage, billing)
}

function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** 常见思考链标签（各厂商 / 网关格式不一，统一在此剥离） */
const DS_TAG = 'think'
const DS_OPEN = `<${DS_TAG}>`
const DS_CLOSE = `</${DS_TAG}>`

const THINKING_BLOCK_PATTERNS: RegExp[] = [
  /<think>[\s\S]*?<\/redacted_thinking>/gi,
  /<thinking>[\s\S]*?<\/thinking>/gi,
  /<reasoning>[\s\S]*?<\/reasoning>/gi,
  new RegExp(`${DS_OPEN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${DS_CLOSE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n?`, 'gi'),
]

/** 工具/记忆等非正文 XML（常见于网关/RAG 泄漏） */
const TOOL_MEMORY_BLOCK_PATTERNS: RegExp[] = [
  /<memory\b[^>]*>[\s\S]*?<\/memory>/gi,
  /<tool_call\b[^>]*>[\s\S]*?<\/tool_call>/gi,
  /<tool_result\b[^>]*>[\s\S]*?<\/tool_result>/gi,
  /<function_call\b[^>]*>[\s\S]*?<\/function_call>/gi,
  // 模型幻觉的笔记本/扩展伪标签，如 <jupytext.ext.vars>{...}</jupytext.ext.vars>
  /<jupytext(?:\.[a-z0-9_-]+)+(?:\s[^>]*)?>[\s\S]*?<\/jupytext(?:\.[a-z0-9_-]+)+>/gi,
  /<[a-z][\w-]*\.(?:ext|vars|meta|tool|data)\b[^>]*>[\s\S]*?<\/[a-z][\w.-]*>/gi,
]

const THINKING_OPEN_TAG = /^<(?:redacted_thinking|thinking|think|reasoning)\b[^>]*>/i
const THINKING_CLOSE_TAG = /<\/(?:redacted_thinking|thinking|think|reasoning)>|<\/think>/i
const DS_THINK_OPEN = new RegExp(`^${DS_OPEN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i')
const DS_THINK_BLOCK = new RegExp(`${DS_OPEN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${DS_CLOSE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n?`, 'gi')
const DS_THINK_LEAD = new RegExp(`^[\\s\\S]*?${DS_CLOSE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\n?`, 'i')

/** 去掉以拉丁字母为主的污染块（含中英夹杂时的英文长串） */
function stripLatinHeavyArtifacts(text: string): string {
  const parts = text.split(/(\n+)/)
  const cleaned = parts.map((part) => {
    if (!part || /^\n+$/.test(part)) return part
    const latin = (part.match(/[A-Za-z]/g) || []).length
    const cjk = (part.match(/[\u4e00-\u9fff]/g) || []).length
    if (latin >= 40 && cjk < 8) return ''
    if (latin >= 80 && latin > cjk * 2) return ''
    if (cjk >= 8 && latin >= 60) {
      // 句中突然出现大段英文/JSON：从首个长拉丁串截断
      return part.replace(/[A-Za-z][A-Za-z0-9_{}\[\]"':,\s.\\\/|<>/=-]{50,}/g, '')
    }
    return part
  }).join('')
  return cleaned.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

/** 剥离模型混入正文的思考链（MiniMax、DeepSeek-R1、Qwen thinking、网关转译等） */
export function stripThinkingArtifactsFromText(text: string): string {
  let result = text.replace(/\r\n/g, '\n')
  for (const pattern of THINKING_BLOCK_PATTERNS) {
    result = result.replace(pattern, '')
  }
  for (const pattern of TOOL_MEMORY_BLOCK_PATTERNS) {
    result = result.replace(pattern, '')
  }
  // 未闭合的 memory / tool / jupytext 伪标签：从开标签起丢弃到文末
  result = result.replace(/<(?:memory|tool_call|tool_result|function_call)\b[^>]*>[\s\S]*$/gi, '')
  result = result.replace(/<jupytext(?:\.[a-z0-9_-]+)+(?:\s[^>]*)?>[\s\S]*$/gi, '')
  result = result.replace(/<[a-z][\w-]*\.(?:ext|vars|meta|tool|data)\b[^>]*>[\s\S]*$/gi, '')
  // 残留的成对/自闭合点号标签（正文不应出现）
  result = result.replace(/<\/?jupytext(?:\.[a-z0-9_-]+)+(?:\s[^>]*)?\/?>/gi, '')
  result = result.replace(/<\/?[a-z][\w-]*\.(?:ext|vars|meta|tool|data)\b[^>]*\/?>/gi, '')
  result = result.replace(DS_THINK_BLOCK, '')
  // DeepSeek / 部分网关：正文前的  块（含未闭合）
  result = result.replace(DS_THINK_LEAD, '')
  if (THINKING_OPEN_TAG.test(result.trim())) {
    result = result.replace(/^<(?:redacted_thinking|thinking|think|reasoning)\b[^>]*>[\s\S]*/i, '')
  }
  if (DS_THINK_OPEN.test(result.trim())) {
    result = result.replace(new RegExp(`^${DS_OPEN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*`, 'i'), '')
  }
  return stripLatinHeavyArtifacts(result)
}

const THINKING_LEAK_ENGLISH = /\b(?:The user wants me to|Let me (?:analyze|re-read|think)|Critical conflicts|I need to resolve|Wait, this is Chapter)\b/i
const THINKING_LEAK_CN_META = /^(?:【任务理解】|让我仔细分析|以下是(?:思考|分析))/m

/** 判定文本是否仍为模型思考链/英文任务分析（剥离标签后仍可能残留） */
export function looksLikeModelThinkingLeak(text: string): boolean {
  const t = text.trim()
  if (!t) return false
  if (THINKING_OPEN_TAG.test(t) || DS_THINK_OPEN.test(t)) return true
  if (/<(?:memory|tool_call|tool_result|function_call)\b/i.test(t)) return true
  if (/<jupytext(?:\.[a-z0-9_-]+)+/i.test(t)) return true
  if (/<[a-z][\w-]*\.(?:ext|vars|meta|tool|data)\b/i.test(t)) return true
  if (THINKING_LEAK_ENGLISH.test(t)) return true
  if (THINKING_LEAK_CN_META.test(t)) return true
  const latin = (t.match(/[A-Za-z]/g) || []).length
  const cjk = (t.match(/[\u4e00-\u9fff]/g) || []).length
  if (latin >= 120 && cjk < 40) return true
  if (latin > 0 && cjk === 0 && latin >= 60) return true
  // 中文正文里夹大段英文（污染未剥净）
  if (cjk >= 40 && latin >= 100 && latin > cjk * 0.35) return true
  return false
}

/** 剥离思考链并丢弃仍为思考/英文分析的片段 */
export function sanitizeModelCreativeOutput(text: string): string {
  const stripped = stripThinkingArtifactsFromText(text)
  if (!stripped || looksLikeModelThinkingLeak(stripped)) return ''
  // 程序强制中文弯引号 + 常见 U+FFFD 词表修复，不依赖模型自觉
  return repairNovelReplacementCharsLexicon(normalizeNovelDialogueQuotes(stripped))
}

function rawMessageContentString(message: unknown): string {
  if (!message || typeof message !== 'object') return ''
  const msg = message as Record<string, unknown>
  const content = msg.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (typeof part === 'string') return part
      if (part && typeof part === 'object') {
        const p = part as Record<string, unknown>
        if (typeof p.text === 'string') return p.text
        if (typeof p.content === 'string') return p.content
      }
      return ''
    }).join('')
  }
  return ''
}

/** 流式输出：跳过思考块，仅向下游 yield 正文增量 */
export function createThinkingStreamFilter() {
  let pending = ''
  let insideThinking = false

  const tryCloseThinking = (): boolean => {
    const close = pending.match(THINKING_CLOSE_TAG)
    if (!close || close.index == null) return false
    pending = pending.slice(close.index + close[0].length)
    insideThinking = false
    return true
  }

  return {
    push(raw: string): string {
      if (!raw) return ''
      pending += raw
      let emit = ''

      while (pending.length > 0) {
        if (insideThinking) {
          if (!tryCloseThinking()) break
          continue
        }

        const trimmed = pending.replace(/^\s+/, '')
        const lead = pending.length - trimmed.length

        if (THINKING_OPEN_TAG.test(trimmed)) {
          const tagEnd = trimmed.indexOf('>')
          if (tagEnd === -1) break
          pending = pending.slice(lead + tagEnd + 1)
          insideThinking = true
          continue
        }

        if (DS_THINK_OPEN.test(trimmed)) {
          insideThinking = true
          pending = pending.slice(lead + DS_OPEN.length)
          continue
        }

        const nextOpen = pending.search(/<(?:redacted_thinking|thinking|think|reasoning)\b/i)
        if (nextOpen > 0) {
          emit += pending.slice(0, nextOpen)
          pending = pending.slice(nextOpen)
          continue
        }

        emit += pending
        pending = ''
        break
      }

      return emit
    },
    flush(): string {
      if (insideThinking) {
        pending = ''
        insideThinking = false
        return ''
      }
      const out = stripThinkingArtifactsFromText(pending)
      pending = ''
      return out
    },
  }
}

/** 兼容 OpenAI / 阿里 / 部分网关的多段 content 结构 */
export function extractChatCompletionText(data: any): string {
  const tryMessage = (message: unknown): string => {
    if (!message || typeof message !== 'object') return ''
    const msg = message as Record<string, unknown>
    const content = msg.content
    if (typeof content === 'string') return stripThinkingArtifactsFromText(content)
    if (Array.isArray(content)) {
      const joined = content.map((part) => {
        if (typeof part === 'string') return part
        if (part && typeof part === 'object') {
          const p = part as Record<string, unknown>
          const type = String(p.type || '').toLowerCase()
          if (type === 'thinking' || type === 'reasoning' || type === 'reasoning_content') return ''
          if (typeof p.text === 'string') return p.text
          if (typeof p.content === 'string') return p.content
        }
        return ''
      }).join('').trim()
      return stripThinkingArtifactsFromText(joined)
    }
    if (typeof msg.text === 'string') return stripThinkingArtifactsFromText(msg.text)
    return ''
  }

  const choice = data?.choices?.[0]
  const fromChoice = tryMessage(choice?.message)
  if (fromChoice) return fromChoice
  if (typeof choice?.text === 'string' && choice.text.trim()) {
    return stripThinkingArtifactsFromText(choice.text)
  }

  const fromAli = tryMessage(data?.output?.choices?.[0]?.message)
  if (fromAli) return fromAli
  if (typeof data?.output?.text === 'string' && data.output.text.trim()) {
    return stripThinkingArtifactsFromText(data.output.text)
  }

  return ''
}

/**
 * MiniMax 偶发把正文误放入 reasoning_content：仅当其像中文小说正文时才抢救。
 * 不含英文任务分析 / 润色计划。
 */
function extractCjkNarrativeFromMixed(text: string): string {
  const stripped = stripThinkingArtifactsFromText(text)
  const lines = stripped.split(/\n/)
  const keep: string[] = []
  for (const line of lines) {
    const t = line.trim()
    if (!t) {
      if (keep.length && keep[keep.length - 1] !== '') keep.push('')
      continue
    }
    if (THINKING_LEAK_ENGLISH.test(t) || THINKING_LEAK_CN_META.test(t)) continue
    if (/^(?:任务理解|润色原则|输出前自检|我需要|首先分析|用户要求)/.test(t)) continue
    const cjk = (t.match(/[\u4e00-\u9fff]/g) || []).length
    const latin = (t.match(/[A-Za-z]/g) || []).length
    if (cjk < 6) continue
    if (latin > cjk * 0.5) continue
    keep.push(t)
  }
  return keep.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

/** 从文本中按括号平衡抽出候选 JSON 对象（避免「第一个 { 到最后一个 }」截错） */
export function extractBalancedJsonObjectSlices(text: string, max = 12): string[] {
  if (!text?.trim()) return []
  const out: string[] = []
  const s = text
  for (let i = 0; i < s.length && out.length < max; i++) {
    if (s[i] !== '{') continue
    let depth = 0
    let inStr = false
    let esc = false
    for (let j = i; j < s.length; j++) {
      const ch = s[j]!
      if (inStr) {
        if (esc) esc = false
        else if (ch === '\\') esc = true
        else if (ch === '"') inStr = false
        continue
      }
      if (ch === '"') {
        inStr = true
        continue
      }
      if (ch === '{') depth += 1
      else if (ch === '}') {
        depth -= 1
        if (depth === 0) {
          out.push(s.slice(i, j + 1))
          i = j
          break
        }
      }
    }
  }
  return out
}

const AUDIT_JSON_KEY_RE = /"(?:score|passed|dimensions|conflicts|functions_hit|summary|reason)"\s*:/

/**
 * 抽出审校约定 JSON（含 score/passed/dimensions 等）。
 * 优先：可 JSON.parse 且带关键键；次选：带键的最大平衡对象（交给下游再修）。
 */
export function extractAuditJsonFromText(text: string): string {
  if (!text?.trim()) return ''
  const fenced = text.trim().match(/```(?:json)?\s*([\s\S]*?)```/i)
  const body = (fenced?.[1] ?? text).trim()
  const slices = extractBalancedJsonObjectSlices(body)
  let bestLoose = ''
  for (const slice of slices) {
    if (!AUDIT_JSON_KEY_RE.test(slice)) continue
    try {
      const obj = JSON.parse(slice) as Record<string, unknown>
      if (obj && typeof obj === 'object' && ('score' in obj || 'passed' in obj || 'dimensions' in obj)) {
        return slice
      }
    } catch {
      if (slice.length > bestLoose.length) bestLoose = slice
    }
  }
  if (bestLoose) return bestLoose
  // 回退：旧逻辑（可能截错，仅当整体像审校 JSON）
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start >= 0 && end > start) {
    const slice = body.slice(start, end + 1)
    if (AUDIT_JSON_KEY_RE.test(slice)) return slice
  }
  return ''
}

/** 从混杂 reasoning 中抽出可解析 / 像审校结果的 JSON */
export function extractJsonBlobFromText(text: string): string {
  const audit = extractAuditJsonFromText(text)
  if (audit) {
    try {
      JSON.parse(audit)
      return audit
    } catch {
      if (AUDIT_JSON_KEY_RE.test(audit) && audit.length >= 40) return audit
    }
  }
  if (!text?.trim()) return ''
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return ''
  const slice = text.slice(start, end + 1).trim()
  try {
    JSON.parse(slice)
    return slice
  } catch {
    if (/"score"\s*:|"functions_hit"\s*:|"passed"\s*:|"conflicts"\s*:/.test(slice) && slice.length >= 40) {
      return slice
    }
    return ''
  }
}

export function salvageProseFromReasoningMessage(
  message: unknown,
  mode: 'auto' | 'json' = 'auto',
): string {
  if (!message || typeof message !== 'object') return ''
  const msg = message as Record<string, unknown>
  const candidates: string[] = []
  for (const key of ['reasoning_content', 'reasoning'] as const) {
    const v = msg[key]
    if (typeof v === 'string' && v.trim()) candidates.push(v)
  }
  const details = msg.reasoning_details
  if (Array.isArray(details)) {
    for (const d of details) {
      if (typeof d === 'string') candidates.push(d)
      else if (d && typeof d === 'object' && typeof (d as { text?: string }).text === 'string') {
        candidates.push((d as { text: string }).text)
      }
    }
  }
  for (const raw of candidates) {
    // 优先：reasoning 末尾夹带的 JSON（审校 score/passed；账本 environment/realm 等也算）
    const jsonBlob = mode === 'json'
      ? (extractAuditJsonFromText(raw) || extractJsonBlobFromText(raw))
      : extractJsonBlobFromText(raw)
    if (jsonBlob) return jsonBlob
    if (mode === 'json') continue

    const cleaned = sanitizeModelCreativeOutput(raw)
    if (cleaned && cleaned.length >= 80) {
      const cjk = (cleaned.match(/[\u4e00-\u9fff]/g) || []).length
      const punct = (cleaned.match(/[。！？「」]/g) || []).length
      if (cjk >= 60 && punct >= 2) return cleaned
    }
    // 审校/结构化：JSON 或短评常被塞进 reasoning
    if (cleaned && cleaned.length >= 40) {
      const looksJson = /^\s*[\{\[]/.test(cleaned) || /"[a-z_]+"\s*:/.test(cleaned)
      const cjk = (cleaned.match(/[\u4e00-\u9fff]/g) || []).length
      if (looksJson && (cjk >= 8 || cleaned.length >= 60)) return cleaned
    }
    // sanitize 过严时：从混杂 reasoning 里抽中文叙事块
    const narrative = extractCjkNarrativeFromMixed(raw)
    if (narrative.length >= 80) {
      const cjk = (narrative.match(/[\u4e00-\u9fff]/g) || []).length
      const punct = (narrative.match(/[。！？「」]/g) || []).length
      if (cjk >= 40 && punct >= 1 && !looksLikeModelThinkingLeak(narrative)) return narrative
    }
  }
  return ''
}

function messageHasReasoningOnly(message: unknown): boolean {
  if (!message || typeof message !== 'object') return false
  const msg = message as Record<string, unknown>
  const reasoning = msg.reasoning_content ?? msg.reasoning
  const rawContent = rawMessageContentString(message)
  const sanitized = sanitizeModelCreativeOutput(rawContent)
  const hasUsableContent = sanitized.length > 0
  if (hasUsableContent) return false
  if (typeof reasoning === 'string' && reasoning.length > 20) return true
  if (Array.isArray(msg.reasoning_details) && msg.reasoning_details.length > 0) return true
  if (rawContent.trim().length > 20 && THINKING_OPEN_TAG.test(rawContent.trim())) return true
  if (rawContent.trim().length > 20 && looksLikeModelThinkingLeak(rawContent)) return true
  return false
}

function describeEmptyCompletion(data: any, model: string, requestedMaxTokens?: number, cfg?: AIConfig): string {
  const choice = data?.choices?.[0]
  const finish = choice?.finish_reason || choice?.finishReason || 'unknown'
  const usage = data?.usage
  const promptTokens = usage?.prompt_tokens ?? usage?.input_tokens
  const completionTokens = usage?.completion_tokens ?? usage?.output_tokens

  const stats: string[] = []
  if (promptTokens != null) stats.push(`prompt≈${promptTokens}`)
  if (completionTokens != null) stats.push(`completion=${completionTokens}`)
  if (requestedMaxTokens != null) stats.push(`max_tokens=${requestedMaxTokens}`)

  const statHint = stats.length ? `（${stats.join('，')}）` : ''
  const prefix = `模型 ${model} 未返回正文${statHint}`

  if (messageHasReasoningOnly(choice?.message)) {
    const underCap = requestedMaxTokens != null
      && completionTokens != null
      && completionTokens < requestedMaxTokens * 0.5
    if (cfg && isMiniMaxTextConfig(cfg)) {
      if (underCap) {
        const splitOn = resolveMiniMaxReasoningSplit(cfg.settings, false)
        return splitOn
          ? `${prefix}：MiniMax 只返回了 reasoning、content 为空（finish=${finish}）。当前已开启 reasoning_split，将提高 max_tokens 并纠偏重试`
          : `${prefix}：MiniMax 只返回了 reasoning、content 为空（finish=${finish}）。将尝试关闭 reasoning_split 重试；若型号强制要求开启，请在设置中打开「推理分离」`
      }
      return `${prefix}：MiniMax 思考输出挤占正文（已请求 thinking.type=disabled）。请提高 max_completion_tokens 或换模型`
    }
    if (cfg && isDeepSeekV4FamilyModel(cfg.model)) {
      if (underCap) {
        return `${prefix}：已请求 thinking.disabled，但网关仍只返回 reasoning_content、content 为空（finish=${finish}）。属模型/代理未遵守关思考，非设置未关；将抢救 reasoning 或重试`
      }
      return `${prefix}：已请求 thinking.disabled，仍被 reasoning 占满。请换官方 DeepSeek 端点、换非 V4-flash，或提高 max_tokens`
    }
    return `${prefix}：输出 token 被推理/思考过程占满，正文 content 为空。请提高 max_tokens（建议 16384+）`
  }

  if (finish === 'length') {
    const hitOutputCap = requestedMaxTokens != null
      && completionTokens != null
      && completionTokens >= requestedMaxTokens - 8
    if (hitOutputCap) {
      return `${prefix}：已达输出上限 max_tokens=${requestedMaxTokens}，与输入 prompt 大小无关。小说单章建议 8192～16384`
    }
    if (promptTokens != null && promptTokens > 120_000) {
      return `${prefix}：输入 prompt 过长导致截断（finish_reason=length）`
    }
    return `${prefix}：生成在 length 处结束，请提高 max_tokens 或检查网关是否截断输出`
  }

  if (finish === 'content_filter') {
    return `${prefix}：内容被安全策略过滤`
  }
  // 关思考且无 reasoning，却有 completion tokens：多为「有输出但不是约定 JSON」（如账本字段被当成审校 JSON 丢掉）
  if (
    finish === 'stop'
    && completionTokens != null
    && Number(completionTokens) > 32
    && !messageHasReasoningOnly(choice?.message)
  ) {
    return `${prefix}：已关思考且非 reasoning 占位，但输出无法解析为约定 JSON（finish=${finish}）。请重试或更换模型`
  }
  return `${prefix}，请稍后重试或更换模型`
}

/** 长文创作：默认关闭 thinking；开启后交给模型/网关默认行为 */
function buildChatCompletionExtraBody(cfg: AIConfig): Record<string, unknown> {
  const provider = cfg.provider.toLowerCase()
  const model = cfg.model.toLowerCase()
  const settings = parseConfigSettings(cfg.settings)
  const extra: Record<string, unknown> = {}

  // 用户自定义 extraBody 先合并；关思考时在后面强制覆盖，避免 extraBody 误开 enable_thinking
  if (settings.extraBody && typeof settings.extraBody === 'object' && !Array.isArray(settings.extraBody)) {
    Object.assign(extra, settings.extraBody as Record<string, unknown>)
  }

  const thinkingEnabled = resolveThinkingEnabled(settings)

  if (!thinkingEnabled) {
    if (!isMiniMaxTextConfig(cfg)) {
      extra.enable_thinking = false
    }

    if (provider === 'ali') {
      extra.enable_thinking = false
    }

    const reasoningLike = /reasoner|thinking|deepseek-v[34]|deepseek-flash|deepseek-r1|r1-|o[134]-|gpt-5|gemini.*thinking/i.test(model)
    if (reasoningLike && !isMiniMaxTextConfig(cfg)) {
      extra.enable_thinking = false
      extra.thinking = { type: 'disabled' }
    }
  }

  return extra
}

function resolveRequestMaxTokens(cfg: AIConfig, options: ChatCompletionOptions): number {
  const raw = Number(options.maxTokens)
  let maxTokens = Number.isFinite(raw) && raw > 0 ? raw : 8192
  // MiniMax 偶发把少量 token 打进 reasoning：略留余量，但不再强制抬到 8192（会冲掉章节字数预算）
  if (isMiniMaxTextConfig(cfg) && maxTokens >= 1024) {
    maxTokens = Math.min(32768, Math.max(maxTokens, Math.round(maxTokens * 1.15) + 384))
  }
  // DeepSeek V4：关思考仍可能漏 reasoning；短调用 4096 不够稳，抬到至少 8192
  if (isDeepSeekV4FamilyModel(cfg.model) && maxTokens >= 512 && maxTokens < 8192) {
    maxTokens = Math.min(16384, Math.max(8192, maxTokens * 2))
  }
  return Math.min(32768, maxTokens)
}

function resolveThinkingForRequest(cfg: AIConfig, options: ChatCompletionOptions): boolean {
  if (options.enableThinking === true) return true
  if (options.enableThinking === false && !isMiniMaxTextConfig(cfg)) return false
  // MiniMax 请求层须 adaptive（M3.1-Flash-Preview 禁止 disabled）；正文靠 reasoning_split
  if (isMiniMaxTextConfig(cfg)) return true
  return resolveThinkingEnabled(parseConfigSettings(cfg.settings))
}

/**
 * DeepSeek 空正文重试时是否开思考。
 * 审校/显式关思考必须保持关闭（thinking 模式下 temperature 无效）。
 */
export function shouldOpenDeepseekThinkingOnRetry(args: {
  sensitive: boolean
  deepseekV4: boolean
  attempt: number
  enableThinking?: boolean
  salvageMode?: ChatCompletionOptions['salvageMode']
}): boolean {
  const keepThinkingOff = args.enableThinking === false || args.salvageMode === 'json'
  return !args.sensitive && args.deepseekV4 && args.attempt >= 1 && !keepThinkingOff
}

export function buildChatCompletionRequestBody(
  cfg: AIConfig,
  messages: ChatMessage[],
  options: ChatCompletionOptions,
): Record<string, unknown> {
  const thinkingEnabled = resolveThinkingForRequest(cfg, options)
  const maxTokens = resolveRequestMaxTokens(cfg, options)
  const extra = buildChatCompletionExtraBody(cfg)
  // 禁止 extraBody 覆盖调用方的输出上限 / 思考开关（稍后按 thinkingEnabled 统一写回）
  delete extra.max_tokens
  delete extra.max_completion_tokens
  delete extra.thinking
  delete extra.enable_thinking
  delete extra.reasoning_split
  delete extra.reasoning_effort
  delete extra.thinking_budget
  const omitSampling = isKimiFixedSamplingModel(cfg.model)
  const body: Record<string, unknown> = {
    model: cfg.model,
    messages,
    ...(omitSampling ? {} : { temperature: options.temperature ?? 0.75 }),
    ...extra,
    max_tokens: maxTokens,
  }
  if (options.responseFormatJsonObject) {
    body.response_format = { type: 'json_object' }
  }
  // extraBody 可能又塞回 temperature/top_p；调用方显式值必须压过配置
  if (!omitSampling && options.temperature != null) {
    body.temperature = options.temperature
  }
  if (!omitSampling && options.topP != null) {
    body.top_p = options.topP
  }
  // 固定采样型号必须再剥一次
  applyKimiFixedSamplingOmit(body, cfg)
  applyMiniMaxTextRequestParams(body, cfg, thinkingEnabled, {
    reasoningSplit: options.minimaxReasoningSplit != null
      ? options.minimaxReasoningSplit
      : resolveMiniMaxReasoningSplit(cfg.settings, thinkingEnabled),
    reasoningEffort: options.minimaxReasoningEffort,
  })
  // MiniMax 已在 applyMiniMax 写 thinking；DeepSeek/Ali/网关推理模型须在此补回，否则删 extra 后等于未关思考
  // kimi-k3 始终开思考，不可写 disabled
  if (!thinkingEnabled && !isMiniMaxTextConfig(cfg) && !isKimiK3FamilyModel(cfg.model)) {
    applyNonMiniMaxThinkingDisable(body, cfg)
  }
  applyKimiK3ThinkingGuard(body, cfg)
  // MiniMax/Kimi 处理后再次钉死调用方采样（避免中间步骤改写）
  if (!omitSampling && options.temperature != null) {
    body.temperature = options.temperature
  }
  if (!omitSampling && options.topP != null) {
    body.top_p = options.topP
  }
  if (options.seed != null && Number.isFinite(options.seed)) {
    body.seed = Math.floor(options.seed)
  }
  return body
}

/** DeepSeek V4：默认开思考；关思考后部分网关仍把正文塞进 reasoning_content */
export function isDeepSeekV4FamilyModel(model: string): boolean {
  return /deepseek-v[34]|deepseek-chat|deepseek-reasoner|deepseek-flash/i.test(model || '')
}

/** DeepSeek-V4 / reasoner / 阿里等：把关思考写进最终请求体 */
export function applyNonMiniMaxThinkingDisable(body: Record<string, unknown>, cfg: AIConfig): void {
  const provider = cfg.provider.toLowerCase()
  const model = cfg.model.toLowerCase()
  // 避免 extraBody / 兼容字段把思考又打开
  delete body.reasoning_effort
  delete body.thinking_budget
  body.enable_thinking = false
  const reasoningLike = /reasoner|thinking|deepseek-v[34]|deepseek-flash|deepseek-r1|r1-|o[134]-|gpt-5|gemini.*thinking/i.test(model)
  const deepseekFamily = provider === 'deepseek' || isDeepSeekV4FamilyModel(model)
  if (reasoningLike || provider === 'ali' || deepseekFamily) {
    // Chat Completions 官方：thinking.type=disabled
    body.thinking = { type: 'disabled' }
  }
  if (deepseekFamily) {
    // Responses / 部分兼容网关：reasoning.effort=none 才真正关思考
    body.reasoning = { effort: 'none' }
  } else {
    delete body.reasoning
  }
}

/** 从流式 delta 取出应展示的正文片段（reasoning 仅累计，不挡 content） */
export function extractStreamContentPieces(delta: Record<string, unknown> | null | undefined): string[] {
  if (!delta || typeof delta !== 'object') return []
  return [delta.content, delta.text]
    .filter((p): p is string => typeof p === 'string' && p.length > 0)
}

export function appendStreamReasoning(acc: string, delta: Record<string, unknown> | null | undefined): string {
  if (!delta || typeof delta !== 'object') return acc
  let next = acc
  for (const key of ['reasoning_content', 'reasoning'] as const) {
    const v = delta[key]
    if (typeof v === 'string' && v) next += v
  }
  const details = delta.reasoning_details
  if (Array.isArray(details)) {
    for (const d of details) {
      if (typeof d === 'string') next += d
      else if (d && typeof d === 'object' && typeof (d as { text?: string }).text === 'string') {
        next += (d as { text: string }).text
      }
    }
  }
  return next
}

async function chatCompletionTextOnce(
  messages: ChatMessage[],
  options: ChatCompletionOptions,
  cfg: AIConfig,
): Promise<{ text: string; data: any }> {
  const base = getTextProviderBaseUrl(cfg).replace(/\/+$/, '')
  const url = `${base}/chat/completions`
  const maxTokens = resolveRequestMaxTokens(cfg, options)
  const requestBody = buildChatCompletionRequestBody(cfg, messages, { ...options, maxTokens })
  // 每次请求打印提示词（可用 NOVEL_LOG_PROMPTS=0 关闭）
  if (process.env.NOVEL_LOG_PROMPTS !== '0') {
    const model = options.model || cfg.model
    const reason = options.billing?.reason || ''
    console.log(
      `[AI] chat-completion-prompt | model=${model} reason=${reason} maxTokens=${maxTokens} messages=${messages.length}`
        + ` temperature=${requestBody.temperature ?? '∅'} top_p=${requestBody.top_p ?? '∅'}`
        + ` seed=${requestBody.seed ?? '∅'} thinking=${JSON.stringify(requestBody.thinking ?? null)}`,
    )
    for (const m of messages) {
      const raw = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')
      const max = m.role === 'system' ? 8000 : 16000
      const body = raw.length > max ? `${raw.slice(0, max)}\n…[truncated ${raw.length - max} chars]` : raw
      console.log(`---------- ${m.role} (${raw.length} chars) ----------\n${body}\n`)
    }
  }
  const res = await fetchWithRetry(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.apiKey}`,
    },
    body: JSON.stringify(requestBody),
  })
  const raw = await res.text()
  let data: any
  try {
    data = raw ? JSON.parse(raw) : {}
  } catch {
    throw new Error(raw.slice(0, 200) || `AI 响应无效 (${res.status})`)
  }
  if (!res.ok) {
    const msg = data?.error?.message || data?.message || raw.slice(0, 300) || `AI 请求失败 (${res.status})`
    throw new Error(formatTextApiError(typeof msg === 'string' ? msg : JSON.stringify(msg)))
  }
  const rawExtracted = extractChatCompletionText(data)
  let text = sanitizeModelCreativeOutput(rawExtracted)
  const salvageMode = options.salvageMode === 'json' ? 'json' : 'auto'
  const finishReason = data?.choices?.[0]?.finish_reason || data?.choices?.[0]?.finishReason
  // 审校 JSON 被 length 截断时，往往只剩 score/passed/reason、dimensions 未写完
  if (salvageMode === 'json' && finishReason === 'length') {
    logTaskWarn('AI', 'chat-completion-audit-truncated', {
      model: cfg.model,
      maxTokens,
      completionTokens: data?.usage?.completion_tokens,
      head: (rawExtracted || text || '').replace(/\s+/g, ' ').slice(0, 120),
    })
    throw new Error(
      `审校输出被截断（finish_reason=length，maxTokens=${maxTokens}），dimensions 可能未交齐，请提高输出上限后重试`,
    )
  }
  // 正文类调用（如整章去AI味）：思考模型可能把 completion 预算烧在 thinking 上，
  // 正文写到一半被 length 截断；必须抛出并重试，不能静默落库半章。
  if (options.rejectTruncated && finishReason === 'length') {
    logTaskWarn('AI', 'chat-completion-text-truncated', {
      model: cfg.model,
      maxTokens,
      promptTokens: data?.usage?.prompt_tokens,
      completionTokens: data?.usage?.completion_tokens,
      chars: text.length,
    })
    throw new Error(
      `正文输出被截断（finish_reason=length，maxTokens=${maxTokens}），请提高输出上限后重试`,
    )
  }
  const hasStructuredJson = (s: string) =>
    !!(extractAuditJsonFromText(s) || extractJsonBlobFromText(s))
  if (!text || (salvageMode === 'json' && !hasStructuredJson(text))) {
    // 审校 JSON（score/passed）或结构化 JSON（连续性账本 environment/realm…）
    const rawForJson = rawExtracted || text
    const fromContent = salvageMode === 'json'
      ? (extractAuditJsonFromText(rawForJson) || extractJsonBlobFromText(rawForJson))
      : ''
    const salvaged = fromContent
      || salvageProseFromReasoningMessage(data?.choices?.[0]?.message, salvageMode)
    if (salvaged) {
      logTaskWarn('AI', 'chat-completion-salvaged-reasoning', {
        model: cfg.model,
        chars: salvaged.length,
        salvageMode,
        from: fromContent ? 'content' : 'reasoning',
      })
      text = salvaged
    } else if (salvageMode === 'json') {
      text = ''
    }
  }
  if (!text) {
    logTaskWarn('AI', 'chat-completion-empty', {
      model: cfg.model,
      finish: data?.choices?.[0]?.finish_reason,
      maxTokens,
      promptTokens: data?.usage?.prompt_tokens,
      completionTokens: data?.usage?.completion_tokens,
      hasReasoning: messageHasReasoningOnly(data?.choices?.[0]?.message),
      thinking: (requestBody as { thinking?: unknown }).thinking,
      reasoningSplit: (requestBody as { reasoning_split?: unknown }).reasoning_split,
    })
    throw new Error(describeEmptyCompletion(data, cfg.model, maxTokens, cfg))
  }
  const out = text.trim()
  // 与 prompt 对称：审校 JSON / 写作用途均落盘回复（可用 NOVEL_LOG_PROMPTS=0 关闭）
  if (process.env.NOVEL_LOG_PROMPTS !== '0') {
    const reason = options.billing?.reason || ''
    const max = salvageMode === 'json' ? 12000 : 4000
    const body = out.length > max ? `${out.slice(0, max)}\n…[truncated ${out.length - max} chars]` : out
    console.log(
      `[AI] chat-completion-response | model=${options.model || cfg.model} reason=${reason}`
        + ` finish=${finishReason || '∅'} chars=${out.length}`
        + ` promptTokens=${data?.usage?.prompt_tokens ?? '∅'}`
        + ` completionTokens=${data?.usage?.completion_tokens ?? '∅'}`,
    )
    console.log(`---------- assistant (${out.length} chars) ----------\n${body}\n`)
  }
  return { text: out, data }
}

async function chatCompletionWithConfig(
  messages: ChatMessage[],
  options: ChatCompletionOptions,
  cfg: AIConfig,
): Promise<string> {
  const deepseekV4 = isDeepSeekV4FamilyModel(cfg.model)
  const kimiK3 = isKimiK3FamilyModel(cfg.model)
  const maxAttempts = isMiniMaxTextConfig(cfg) || deepseekV4 || kimiK3 ? 3 : 2
  let lastErr: Error | null = null
  let attemptOptions: ChatCompletionOptions = { ...options }
  let attemptMessages = messages

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const { text, data } = await chatCompletionTextOnce(attemptMessages, attemptOptions, cfg)
      await maybeChargeText(cfg, attemptMessages, text, data?.usage, options.billing)
      return text
    } catch (err: any) {
      lastErr = err instanceof Error ? err : new Error(String(err?.message || err))
      const sensitive = isTextProviderSensitiveError(lastErr)
      const retriable = lastErr.message.includes('未返回正文')
        || lastErr.message.includes('思考链')
        || lastErr.message.includes('英文分析')
        || lastErr.message.includes('finish_reason=length')
        || lastErr.message.includes('输出被截断')
        || isTransientNetworkError(lastErr)
        || sensitive
      if (retriable && attempt < maxAttempts) {
        const prev = resolveRequestMaxTokens(cfg, attemptOptions)
        // DeepSeek V4：空正文时直接抬到 ≥8192，并追加纠偏；避免 2048→3584 仍被 reasoning 占满
        const bumped = sensitive
          ? prev
          : deepseekV4
            ? Math.min(32768, Math.max(16384, prev * 2, prev + 4096))
            : kimiK3
              ? Math.min(32768, Math.max(16384, Math.round(prev * 1.6)))
              : Math.min(16384, Math.max(prev + 1536, Math.round(prev * 1.35)))
        // DeepSeek 官方：thinking 模式下 temperature 无效。
        // 审校/显式关思考时禁止重试开思考，否则同文 temp=0 也会漂。
        const openThinking = shouldOpenDeepseekThinkingOnRetry({
          sensitive,
          deepseekV4,
          attempt,
          enableThinking: options.enableThinking,
          salvageMode: options.salvageMode,
        })
        // 配置要求 reasoning_split=true 时不可在重试里改成 false（M3.1 等会 400）
        const splitOn = resolveMiniMaxReasoningSplit(cfg.settings, false)
        attemptOptions = {
          ...attemptOptions,
          maxTokens: bumped,
          enableThinking: openThinking ? true : false,
          minimaxReasoningSplit: splitOn ? true : false,
        }
        if (sensitive) {
          attemptMessages = [
            ...messages,
            { role: 'user', content: TEXT_SENSITIVE_RETRY_STEER },
          ]
        } else if ((isMiniMaxTextConfig(cfg) || deepseekV4) && attempt === 1) {
          const reasoningOnly = /reasoning_content|只返回了 reasoning|思考输出挤占|只输出了思考/i.test(
            lastErr.message,
          )
          const jsonSteer =
            '【系统纠偏】上一次未返回可解析的约定 JSON。请只输出一个 JSON 对象（不要 markdown 围栏、不要解释），键名按系统任务要求（审校含 score/passed/dimensions，账本含 environment/realm 等）。'
          attemptMessages = [
            ...messages,
            {
              role: 'user',
              content: deepseekV4
                ? (openThinking
                  ? '【系统纠偏】上一次 content 为空、仅有 reasoning。请保留简短思考，但必须在 content 中输出最终可用的简体中文正文或完整 JSON，禁止只写思考。'
                  : reasoningOnly
                    ? '【系统纠偏】上一次只输出了思考（reasoning），content 为空。请关闭思考，直接输出最终可用的简体中文正文或 JSON，不要思考过程、不要英文分析、不要 XML 标签。'
                    : jsonSteer)
                : (reasoningOnly
                  ? '【系统纠偏】上一次只输出了思考未输出正文。请直接输出最终可用的简体中文正文，不要思考过程、不要英文、不要 XML 标签。'
                  : jsonSteer),
            },
          ]
        }
        logTaskWarn('AI', 'chat-completion-retry', {
          attempt,
          model: cfg.model,
          serviceType: cfg.serviceType || 'text',
          maxTokens: bumped,
          enableThinking: openThinking,
          reasoningSplit: splitOn ? true : false,
          sensitive,
          error: lastErr.message,
        })
        await sleep(800 * attempt)
        continue
      }
      throw new Error(formatTextApiError(lastErr.message))
    }
  }
  throw lastErr || new Error('模型未返回正文，请稍后重试')
}

/**
 * 厂商限流 / 额度用尽 / 网关过载 / 瞬时网络故障：当前模型不可用时，
 * 文本调用应自动切换到其他已启用的文本模型，而不是直接把整轮任务判失败。
 */
export function isTextProviderFallbackError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || '')
  if (isTransientNetworkError(err)) return true
  return /rate[\s_-]?limit|too many requests|\b429\b|quota|insufficient|limit exceeded|exceeded your|capacity|overloaded|service unavailable|\b503\b|\b529\b|余额不足|额度|频率|超限|请求过于频繁|限流/i.test(msg)
}

/**
 * 构造文本模型回退候选：首选当前配置，其次同配置行的其他模型，再按优先级尝试其余已启用文本配置与用户默认文本配置。
 * 与首选配置相同的模型会去重，避免重复打同一个限流账号。
 */
export async function listTextModelFallbackConfigs(
  preferred: AIConfig,
  opts?: ConfigResolveOpts,
): Promise<AIConfig[]> {
  const out: AIConfig[] = []
  const seen = new Set<string>()
  const push = (cfg: AIConfig | null | undefined) => {
    if (!cfg?.model) return
    const key = `${cfg.provider}|${cfg.baseUrl}|${cfg.apiKey}|${cfg.model}`
    if (seen.has(key)) return
    seen.add(key)
    out.push(cfg)
  }
  push(preferred)
  try {
    const rows = (await aiConfigsRepo.listServiceConfigsByType('text'))
      .filter(r => r.isActive)
      .sort((a, b) => (b.priority || 0) - (a.priority || 0))
    for (const row of rows) {
      const bundle = rowToTextConfigBundle(row)
      const models = bundle.models.length ? bundle.models : [bundle.cfg.model]
      for (const model of models) {
        push({ ...bundle.cfg, model })
      }
    }
  } catch {
    /* 读取配置行失败时仍可用用户默认配置兜底 */
  }
  try {
    const userCfg = await getTextConfig(opts)
    push(userCfg)
  } catch {
    /* ignore */
  }
  return out
}

/**
 * 文本调用统一入口（含模型回退）：首选模型限流/额度不足/过载/网络异常时自动切换其他已启用模型。
 * 显式 fallback: false（如需要严格绑定单模型的逻辑）可关闭回退。
 */
async function chatCompletionWithFallback(
  messages: ChatMessage[],
  options: ChatCompletionOptions,
  preferred: AIConfig,
): Promise<string> {
  const resolveOpts = options.billing
    ? { userId: options.billing.userId, role: options.billing.role }
    : undefined
  try {
    return await chatCompletionWithConfig(messages, options, preferred)
  } catch (err) {
    const firstErr = err instanceof Error ? err : new Error(String(err))
    if (!isTextProviderFallbackError(firstErr)) throw firstErr
    let candidates: AIConfig[] = []
    try {
      candidates = await listTextModelFallbackConfigs(preferred, resolveOpts)
    } catch {
      candidates = []
    }
    const sameAsPreferred = (c: AIConfig) =>
      c.provider === preferred.provider
      && c.baseUrl === preferred.baseUrl
      && c.apiKey === preferred.apiKey
      && c.model === preferred.model
    const fallbacks = candidates.filter(c => !sameAsPreferred(c))
    let lastErr = firstErr
    for (const next of fallbacks) {
      try {
        logTaskWarn('AI', 'text-model-fallback', {
          from: preferred.model,
          fromProvider: preferred.provider,
          to: next.model,
          toProvider: next.provider,
          reason: String(options.billing?.reason || ''),
          error: lastErr.message.slice(0, 200),
        })
        return await chatCompletionWithConfig(messages, { ...options, config: next }, next)
      } catch (err2) {
        const e2 = err2 instanceof Error ? err2 : new Error(String(err2))
        if (!isTextProviderFallbackError(e2)) throw e2
        lastErr = e2
      }
    }
    throw lastErr
  }
}

export async function chatCompletionText(
  messages: ChatMessage[],
  options: ChatCompletionOptions = {},
): Promise<string> {
  // 与 completionPromptLogprobs / chatContinuationLogprobs 同口径：显式 config 优先
  const cfg = options.config || await getTextConfig(options.billing ? {
    userId: options.billing.userId,
    role: options.billing.role,
  } : undefined)
  return chatCompletionWithFallback(messages, options, cfg)
}

/** 审/判类调用：启用 text_audit 时用审校模型，否则回退写作模型 */
export async function chatCompletionTextAudit(
  messages: ChatMessage[],
  options: ChatCompletionOptions = {},
): Promise<string> {
  const cfg = await getTextAuditConfig(options.billing ? {
    userId: options.billing.userId,
    role: options.billing.role,
  } : undefined)
  // 审校只要约定 JSON：禁止把 reasoning 叙事散文当「成功正文」交给下游
  // MiniMax-M3.1：审校/变更记录用 low，避免 max 思考拖过网关超时
  // response_format=json_object：降低「只写总因、不交 dimensions」概率
  return chatCompletionWithFallback(messages, {
    ...options,
    salvageMode: 'json',
    responseFormatJsonObject: options.responseFormatJsonObject !== false,
    minimaxReasoningEffort: options.minimaxReasoningEffort ?? 'low',
  }, cfg)
}

/** OpenAI 兼容 /completions：echo + logprobs，用于困惑度检测 */
export async function completionPromptLogprobs(
  prompt: string,
  options: ChatCompletionOptions = {},
): Promise<{ perplexity: number; tokenCount: number; meanLogprob: number }> {
  const cfg = options.config || await getTextConfig(options.billing ? {
    userId: options.billing.userId,
    role: options.billing.role,
  } : undefined)
  const model = options.model || cfg.model
  const base = getTextProviderBaseUrl(cfg).replace(/\/+$/, '')
  const url = `${base}/completions`
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.apiKey}`,
    },
    body: JSON.stringify({
      model,
      prompt,
      max_tokens: 0,
      echo: true,
      logprobs: 1,
      temperature: 0,
    }),
  })
  const raw = await res.text()
  let data: any
  try {
    data = raw ? JSON.parse(raw) : {}
  } catch {
    throw new Error(raw.slice(0, 200) || `AI 响应无效 (${res.status})`)
  }
  if (!res.ok) {
    const msg = data?.error?.message || data?.message || raw.slice(0, 300) || `AI 请求失败 (${res.status})`
    throw new Error(typeof msg === 'string' ? msg : JSON.stringify(msg))
  }

  const tokenLogprobs = data?.choices?.[0]?.logprobs?.token_logprobs as (number | null)[] | undefined
  if (!Array.isArray(tokenLogprobs)) {
    throw new Error('当前文本模型未返回 logprobs，无法计算困惑度')
  }
  const valid = tokenLogprobs.filter((x): x is number => x !== null && Number.isFinite(x))
  if (valid.length < 8) {
    throw new Error('logprobs 样本过少，无法计算困惑度')
  }
  const meanLogprob = valid.reduce((a, b) => a + b, 0) / valid.length
  const perplexity = Math.exp(-meanLogprob)

  await maybeChargeText(cfg, [{ role: 'user', content: prompt }], '', data?.usage, options.billing)

  return { perplexity, tokenCount: valid.length, meanLogprob }
}

function logprobExtraBody(cfg: AIConfig): Record<string, unknown> {
  if (cfg.provider.toLowerCase() === 'ali') {
    return { enable_thinking: false }
  }
  return {}
}

function extractChatContentLogprobs(data: any): number[] {
  const choice = data?.choices?.[0]
  if (!choice) return []

  const content = choice?.logprobs?.content
  if (Array.isArray(content)) {
    const fromContent = content
      .map((item: { logprob?: number }) => item?.logprob)
      .filter((x): x is number => typeof x === 'number' && Number.isFinite(x))
    if (fromContent.length > 0) return fromContent
  }

  const tokenLogprobs = choice?.logprobs?.token_logprobs
  if (Array.isArray(tokenLogprobs)) {
    return tokenLogprobs.filter((x): x is number => x !== null && Number.isFinite(x))
  }

  return []
}

function splitForContinuationScoring(text: string, targetSegments = 5): string[] {
  const trimmed = text.trim()
  if (!trimmed) return []
  const parts = trimmed.split(/(?<=[。！？…])/).map(s => s.trim()).filter(Boolean)
  if (parts.length >= targetSegments) {
    const bucketSize = Math.ceil(parts.length / targetSegments)
    const segments: string[] = []
    for (let i = 0; i < parts.length; i += bucketSize) {
      segments.push(parts.slice(i, i + bucketSize).join(''))
    }
    return segments.filter(s => countNovelChars(s) >= 8)
  }
  const chars = [...trimmed]
  const segLen = Math.max(80, Math.ceil(chars.length / targetSegments))
  const segments: string[] = []
  for (let i = 0; i < chars.length; i += segLen) {
    segments.push(chars.slice(i, i + segLen).join(''))
  }
  return segments.filter(s => countNovelChars(s) >= 8)
}

function perplexityFromLogprobs(logprobs: number[]): { perplexity: number; tokenCount: number; meanLogprob: number } {
  if (logprobs.length < 8) {
    throw new Error('logprobs 样本过少，无法计算困惑度')
  }
  const meanLogprob = logprobs.reduce((a, b) => a + b, 0) / logprobs.length
  return { perplexity: Math.exp(-meanLogprob), tokenCount: logprobs.length, meanLogprob }
}

async function fetchChatContinuationLogprobs(
  cfg: AIConfig,
  model: string,
  messages: ChatMessage[],
  maxTokens: number,
): Promise<{ logprobs: number[]; output: string; usage: any }> {
  const base = getTextProviderBaseUrl(cfg).replace(/\/+$/, '')
  const url = `${base}/chat/completions`
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages,
      max_tokens: maxTokens,
      temperature: 0,
      logprobs: true,
      top_logprobs: 1,
      ...logprobExtraBody(cfg),
    }),
  })
  const raw = await res.text()
  let data: any
  try {
    data = raw ? JSON.parse(raw) : {}
  } catch {
    throw new Error(raw.slice(0, 200) || `AI 响应无效 (${res.status})`)
  }
  if (!res.ok) {
    const msg = data?.error?.message || data?.message || raw.slice(0, 300) || `AI 请求失败 (${res.status})`
    throw new Error(typeof msg === 'string' ? msg : JSON.stringify(msg))
  }
  const logprobs = extractChatContentLogprobs(data)
  if (logprobs.length === 0) {
    throw new Error(`模型 ${model} 未返回 logprobs`)
  }
  const output = extractChatCompletionText(data)
  return { logprobs, output, usage: data?.usage }
}

/** Chat 模型：分段续写并收集生成 token 的 logprobs（适配 Qwen 等仅支持 chat 的接口） */
export async function chatContinuationLogprobs(
  text: string,
  options: ChatCompletionOptions = {},
): Promise<{ perplexity: number; tokenCount: number; meanLogprob: number }> {
  const cfg = options.config || await getTextConfig(options.billing ? {
    userId: options.billing.userId,
    role: options.billing.role,
  } : undefined)
  const model = options.model || cfg.model
  const segments = splitForContinuationScoring(text, 4)
  if (segments.length < 2) {
    throw new Error('正文过短，无法进行困惑度续写分析')
  }

  const allLogprobs: number[] = []
  let prefix = segments[0]

  for (let i = 1; i < segments.length; i++) {
    const segment = segments[i]
    const segChars = countNovelChars(segment)
    const messages: ChatMessage[] = [
      {
        role: 'system',
        content: '你是小说续写助手。紧接上文续写正文，不要解释、不要标题、不要列表。',
      },
      {
        role: 'user',
        content: `请紧接以下小说正文续写（保持风格与人称一致）：\n\n${prefix}`,
      },
    ]
    const maxTokens = Math.min(512, Math.max(48, Math.round(segChars * 2)))
    const { logprobs, output, usage } = await fetchChatContinuationLogprobs(cfg, model, messages, maxTokens)
    allLogprobs.push(...logprobs)
    await maybeChargeText(cfg, messages, output, usage, options.billing)
    prefix += segment
  }

  return perplexityFromLogprobs(allLogprobs)
}

/** @deprecated 旧接口：转调 ai-detect-reference。保留导出兼容 verify-perplexity-host-reroute 与过渡调用点。 */
export async function promptLogprobs(text: string, options: ChatCompletionOptions = {}) {
  const { scoreWithReference } = await import('./ai-detect-reference.js')
  const r = await scoreWithReference(text, options)
  return { perplexity: r.ppl, tokenCount: r.tokenCount, meanLogprob: r.meanLogprob, model: r.model }
}

/** OpenAI 兼容 SSE 流式补全，逐段 yield 文本增量（已过滤 reasoning / thinking） */
export async function* chatCompletionStream(
  messages: ChatMessage[],
  options: ChatCompletionOptions = {},
): AsyncGenerator<string> {
  const cfg = await getTextConfig(options.billing ? {
    userId: options.billing.userId,
    role: options.billing.role,
  } : undefined)
  const base = getTextProviderBaseUrl(cfg).replace(/\/+$/, '')
  const url = `${base}/chat/completions`
  const body = buildChatCompletionRequestBody(cfg, messages, options)
  body.stream = true
  const res = await fetchWithRetry(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.apiKey}`,
    },
    body: JSON.stringify(body),
  })

  if (!res.ok) {
    const raw = await res.text()
    let data: any
    try { data = raw ? JSON.parse(raw) : {} } catch { data = {} }
    const msg = data?.error?.message || data?.message || raw.slice(0, 300) || `AI 请求失败 (${res.status})`
    throw new Error(formatTextApiError(typeof msg === 'string' ? msg : JSON.stringify(msg)))
  }

  const reader = res.body?.getReader()
  if (!reader) throw new Error('模型未返回流式响应')

  const decoder = new TextDecoder()
  let buffer = ''
  const thinkFilter = createThinkingStreamFilter()
  let reasoningAcc = ''
  let yieldedChars = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() || ''
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed.startsWith('data:')) continue
      const payload = trimmed.slice(5).trim()
      if (!payload || payload === '[DONE]') continue
      try {
        const json = JSON.parse(payload)
        const choice = json?.choices?.[0]
        const delta = (choice?.delta && typeof choice.delta === 'object')
          ? choice.delta as Record<string, unknown>
          : null
        // 累计 reasoning 供末尾抢救；切勿因有 reasoning 就跳过整段（DeepSeek 常同包带 content）
        reasoningAcc = appendStreamReasoning(reasoningAcc, delta)
        const pieces = [
          ...extractStreamContentPieces(delta),
          ...(typeof choice?.message?.content === 'string' && choice.message.content
            ? [choice.message.content as string]
            : []),
          ...(typeof choice?.text === 'string' && choice.text ? [choice.text as string] : []),
        ]
        for (const piece of pieces) {
          const cleaned = thinkFilter.push(piece)
          if (cleaned) {
            yieldedChars += cleaned.length
            yield cleaned
          }
        }
      } catch {
        // 忽略无法解析的行
      }
    }
  }
  const tail = sanitizeModelCreativeOutput(thinkFilter.flush())
  if (tail) {
    yieldedChars += tail.length
    yield tail
  }
  if (yieldedChars < 80 && reasoningAcc.trim()) {
    const salvaged = salvageProseFromReasoningMessage({ reasoning_content: reasoningAcc })
    if (salvaged) {
      logTaskWarn('AI', 'chat-completion-stream-salvaged-reasoning', {
        model: cfg.model,
        chars: salvaged.length,
        yieldedChars,
      })
      yield salvaged
    }
  }
}

export async function getAudioConfig(opts?: ConfigResolveOpts): Promise<AIConfig> {
  const { config } = await resolveUserServiceConfig('audio', opts)
  return config
}

export async function getAudioConfigById(id?: number | null, opts?: ConfigResolveOpts): Promise<AIConfig> {
  const { config } = await resolveUserServiceConfig('audio', { ...opts, configId: id ?? null })
  return config
}

export async function getConfigById(id: number): Promise<AIConfig | null> {
  const row = await aiConfigsRepo.findServiceConfigById(id)
  if (!row || !row.isActive) {
    logTaskWarn('AIConfig', 'config-by-id-missing', { configId: id })
    return null
  }
  const models = row.model ? JSON.parse(row.model) : []
  logTaskProgress('AIConfig', 'config-by-id-selected', {
    configId: id,
    provider: row.provider,
    model: models[0] || '',
    serviceType: row.serviceType,
  })
  return {
    id: row.id,
    serviceType: row.serviceType as ServiceType,
    provider: row.provider || '',
    baseUrl: row.baseUrl,
    apiKey: row.apiKey,
    model: models[0] || '',
    settings: row.settings,
  }
}
