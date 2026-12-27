<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h1 class="page-title">{{ tm.aiDetectHub.title }}</h1>
        <p class="page-desc">{{ tm.aiDetectHub.desc }}</p>
      </div>
    </div>

    <div v-if="!canGenerate" class="credits-bar">{{ tm.credits.noCreditsCannotGenerate }}</div>

    <div class="hub-stack">
      <section
        class="card hub-input"
        :class="{ 'has-result': detectProvider === 'local' ? (scanResult || scanRunning) : (zhuqueResult || zhuqueRunning) }"
      >
        <div class="provider-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            :aria-selected="detectProvider === 'local'"
            :class="['provider-tab', { active: detectProvider === 'local' }]"
            @click="detectProvider = 'local'"
          >
            <span class="provider-tab-title">{{ tm.aiDetectHub.providerLocal }}</span>
            <span class="provider-tab-hint">{{ tm.aiDetectHub.providerLocalHint }}</span>
          </button>
          <button
            type="button"
            role="tab"
            :aria-selected="detectProvider === 'zhuque'"
            :class="['provider-tab', { active: detectProvider === 'zhuque' }]"
            @click="detectProvider = 'zhuque'"
          >
            <span class="provider-tab-title">{{ tm.aiDetectHub.providerZhuque }}</span>
            <span class="provider-tab-hint">{{ tm.aiDetectHub.providerZhuqueHint }}</span>
          </button>
        </div>

        <div class="mode-tabs">
          <button
            v-for="tab in modeTabs"
            :key="tab.id"
            type="button"
            :class="['mode-tab', { active: detectMode === tab.id }]"
            @click="detectMode = tab.id"
          >{{ tab.label }}</button>
        </div>

        <div v-if="detectProvider === 'local'" class="genre-row">
          <span class="field-label">{{ tm.aiDetectHub.genre }}</span>
          <div class="genre-tabs" role="radiogroup" :aria-label="tm.aiDetectHub.genre">
            <button
              v-for="g in genreOptions"
              :key="g.id"
              type="button"
              role="radio"
              :aria-checked="detectGenre === g.id"
              :class="['genre-tab', { active: detectGenre === g.id }]"
              @click="detectGenre = g.id"
            >{{ g.label }}</button>
          </div>
        </div>

        <div v-if="detectMode === 'text'" class="input-block">
          <label class="field-label">{{ tm.aiDetectHub.textLabel }}</label>
          <textarea
            v-model="pasteText"
            class="input hub-textarea"
            :placeholder="tm.aiDetectHub.textPlaceholder"
          />
        </div>

        <div v-else class="input-block">
          <label class="field-label">{{ tm.aiDetectHub.fileLabel }}</label>
          <p class="field-hint">{{ fileHint }}</p>
          <div
            class="file-drop"
            role="button"
            tabindex="0"
            @click="fileInputRef?.click()"
            @keydown.enter.prevent="fileInputRef?.click()"
          >
            <input
              ref="fileInputRef"
              type="file"
              class="file-native"
              :accept="fileAccept"
              @change="onFilePick"
            />
            <p class="file-drop-title">{{ tm.aiDetectHub.pickFile }}</p>
            <p v-if="uploadFile" class="file-drop-name">{{ uploadFile.name }}</p>
            <p v-else class="file-drop-hint">{{ tm.aiDetectHub.dropZoneHint }}</p>
          </div>
        </div>

        <div class="hub-actions">
          <button
            type="button"
            class="btn btn-primary"
            :disabled="scanBusy || !canSubmit || (detectProvider === 'zhuque' && zhuqueConfigured === false)"
            @click="startDetect"
          >
            {{ scanBusy
              ? tm.novel.aiDetecting
              : (detectProvider === 'zhuque' ? tm.aiDetectHub.zhuqueDetect : tm.novel.aiDetect) }}
          </button>
          <button
            type="button"
            class="btn"
            :disabled="rewriteRunning || scanBusy || !canHumanize"
            @click="startHumanizeRewrite"
          >
            {{ rewriteRunning ? tm.aiDetectHub.humanizing : tm.aiDetectHub.humanize }}
          </button>
        </div>
        <p v-if="detectProvider === 'zhuque' && zhuqueConfigured === false" class="hub-needs-review">
          {{ zhuqueConfigMessage || tm.aiDetectHub.zhuqueNotConfigured }}
        </p>
        <p class="hub-action-hint">{{ tm.aiDetectHub.humanizeHint }}</p>
      </section>

      <section v-if="humanizedText" ref="humanizeRef" class="card hub-humanize">
        <div class="hub-humanize-head">
          <h2 class="hub-humanize-title">{{ tm.aiDetectHub.humanizeResultTitle }}</h2>
          <span class="dim">{{ tx(tm.aiDetectHub.humanizeCharCount, { n: formatNovelWords(humanizedCharCount) }) }}</span>
        </div>
        <p v-if="humanizePipeline" class="hub-pipeline">{{ tx(tm.aiDetectHub.humanizePipeline, { p: humanizePipeline }) }}</p>
        <p
          v-if="detectProvider === 'local' && humanizeCompare"
          class="hub-compare"
          :class="{ 'hub-compare-flat': humanizeCompareFlat }"
        >
          {{ humanizeCompare }}
        </p>
        <p
          v-else-if="detectProvider === 'zhuque' && zhuqueCompare"
          class="hub-compare"
          :class="{ 'hub-compare-flat': zhuqueCompareFlat }"
        >
          {{ zhuqueCompare }}
        </p>
        <p class="hub-perplexity-note">{{ tm.aiDetectHub.humanizePerplexityNote }}</p>
        <textarea class="input hub-humanize-text" :value="humanizedText" readonly rows="14" />
        <div class="hub-actions">
          <button type="button" class="btn btn-sm" @click="copyHumanized">{{ tm.aiDetectHub.humanizeCopy }}</button>
          <button
            type="button"
            class="btn btn-sm"
            :disabled="scanBusy || !humanizedText"
            @click="rescanAfterRewrite"
          >
            {{ scanBusy
              ? tm.aiDetectHub.analyzing
              : (detectProvider === 'zhuque' ? tm.aiDetectHub.zhuqueRetest : tm.aiDetectHub.humanizeDetectResult) }}
          </button>
          <button v-if="detectMode === 'text'" type="button" class="btn btn-sm btn-primary" @click="applyHumanized">
            {{ tm.aiDetectHub.humanizeApply }}
          </button>
        </div>
      </section>

      <section ref="scanPanelRef" class="card hub-result" v-if="detectProvider === 'local' && (scanResult || scanRunning)">
        <div v-if="scanRunning" class="hub-loading">{{ tm.aiDetectHub.analyzing }}</div>
        <div v-else-if="scanResult" class="ai-detect-body">
          <p v-if="scanResult.pipeline" class="hub-pipeline">{{ scanResult.pipeline }}</p>
          <p v-if="scanResult.analysis_note" class="hub-note">{{ scanResult.analysis_note }}</p>
          <p v-if="scanResult.source_name" class="hub-source">
            {{ tm.aiDetectHub.sourceFile }}：{{ scanResult.source_name }}
          </p>
          <div v-if="scanResult.perplexity != null" class="ai-detect-metrics">
            <div class="ai-detect-metric">
              <span class="ai-detect-metric-label">{{ tm.novel.aiDetectPerplexity }}</span>
              <span class="ai-detect-metric-value">{{ scanResult.perplexity }}</span>
            </div>
            <div v-if="scanResult.analyzed_tokens" class="ai-detect-metric">
              <span class="ai-detect-metric-label">{{ tm.novel.aiDetectAnalyzedTokens }}</span>
              <span class="ai-detect-metric-value">{{ scanResult.analyzed_tokens }}</span>
            </div>
          </div>
          <div class="ai-detect-score" :class="verdictClass">
            <p class="ai-detect-score-label">{{ tm.novel.aiDetectProbability }}</p>
            <p
              class="ai-detect-score-value"
              :title="showProbabilityBand ? tm.aiDetectHub.shortTextBandHint : undefined"
            >
              <template v-if="showProbabilityBand">{{ scanResult.probability_band }}%</template>
              <template v-else>{{ scanResult.probability }}%</template>
            </p>
            <p class="ai-detect-verdict">{{ verdictLabel }}</p>
            <p class="ai-detect-confidence">{{ confidenceLabel }}</p>
          </div>
          <p v-if="scanResult.needs_review" class="hub-needs-review">{{ tm.aiDetectHub.needsReviewBanner }}</p>
          <p v-if="coverageChipText" class="hub-coverage-chip">{{ coverageChipText }}</p>
          <p v-if="scanResult.detected_at" class="ai-detect-time">
            {{ tx(tm.novel.aiDetectLastAt, { time: formatDetectTime(scanResult.detected_at) }) }}
            <template v-if="scanResult.elapsed_ms != null">
              · {{ tx(tm.novel.aiDetectElapsed, { ms: scanResult.elapsed_ms }) }}
            </template>
          </p>
          <p v-if="scanResult.platform_window" class="ai-detect-time">
            {{ tx(tm.novel.aiDetectPlatformWindow, {
              window: scanResult.platform_window.window_chars || 240,
              ai: scanResult.platform_window.ai_score,
              human: scanResult.platform_window.human_score ?? Math.round((100 - scanResult.platform_window.ai_score) * 100) / 100,
            }) }}
          </p>
          <p v-if="scanResult.ai_detect_warning" class="hub-disclaimer">{{ scanResult.ai_detect_warning }}</p>
          <p v-else class="hub-disclaimer">{{ tm.aiDetectHub.zhuqueDisclaimer }}</p>
          <div v-if="scanResult.evidence?.length" class="ai-detect-evidence">
            <ul class="ai-evidence-list">
              <li v-for="e in scanResult.evidence" :key="e.key" class="ai-evidence-item">
                <span class="ai-evidence-label">{{ evidenceLineLabel(e.key) }}</span>
                <span class="ai-evidence-bar-wrap">
                  <span
                    v-if="!e.missing && e.score != null"
                    class="ai-evidence-bar"
                    :style="{ width: `${Math.round(Math.max(0, Math.min(1, e.score)) * 100)}%` }"
                  />
                  <span v-else class="ai-evidence-missing">{{ tm.aiDetectHub.lineUnavailable }}</span>
                </span>
                <span v-if="!e.missing && e.score != null" class="ai-evidence-pct">
                  {{ Math.round(Math.max(0, Math.min(1, e.score)) * 100) }}%
                </span>
                <p v-if="e.note" class="ai-evidence-note">{{ e.note }}</p>
              </li>
            </ul>
          </div>
          <div v-if="hotSegments.length" class="ai-detect-segments">
            <p class="ai-detect-signals-title">
              {{ tm.aiDetectHub.segmentsTitle }}
              <span class="dim">（{{ scanResult.high_band_count ?? hotSegments.length }}）</span>
            </p>
            <ul class="ai-segment-list">
              <li
                v-for="seg in hotSegments"
                :key="seg.index"
                class="ai-segment-item"
                :class="`band-${seg.band}`"
              >
                <div class="ai-segment-head">
                  <span>#{{ seg.index + 1 }} · {{ segmentBandLabel(seg.band) }}</span>
                  <span>{{ Math.round((seg.aigc ?? 0) * 100) }}%</span>
                </div>
                <p v-if="seg.text" class="ai-segment-text">{{ seg.text }}</p>
              </li>
            </ul>
          </div>
          <div v-if="scanResult.sampling?.windows?.length" class="ai-detect-windows dim">
            <p class="ai-detect-signals-title">{{ tm.aiDetectHub.windowsTitle }}</p>
            <ul>
              <li v-for="w in scanResult.sampling.windows" :key="w.label">
                {{ w.label }}
                <template v-if="w.probability != null"> · {{ w.probability }}%</template>
                <template v-if="w.perplexity != null"> · PPL {{ w.perplexity }}</template>
              </li>
            </ul>
          </div>
          <div v-if="scanResult.signals?.length" class="ai-detect-signals">
            <p class="ai-detect-signals-title">{{ tm.novel.aiDetectSignals }}</p>
            <ul class="ai-signal-list">
              <li v-for="signal in scanResult.signals" :key="signal.key" class="ai-signal-item">
                <span class="ai-signal-label">{{ aiSignalLabel(signal.key) }}</span>
                <span class="ai-signal-bar-wrap">
                  <span class="ai-signal-bar" :style="{ width: `${Math.round(signal.score * 100)}%` }" />
                </span>
                <span class="ai-signal-pct">{{ Math.round(signal.score * 100) }}%</span>
              </li>
            </ul>
          </div>
          <div v-if="scanResult.suggestions?.length" class="ai-detect-suggestions">
            <p class="ai-detect-suggestions-title">{{ tm.novel.aiDetectSuggestions }}</p>
            <ul class="ai-suggestion-list">
              <li v-for="(item, idx) in scanResult.suggestions" :key="idx" class="ai-suggestion-item">
                <div class="ai-suggestion-head">
                  <span v-if="item.char_start != null" class="ai-suggestion-where">
                    {{ aiSuggestionLocation(item) }}
                  </span>
                  <span class="ai-suggestion-signal">{{ aiSignalLabel(item.signal_key) }}</span>
                </div>
                <p v-if="item.match_text" class="ai-suggestion-match">
                  {{ tm.novel.aiDetectSuggestionMatch }}：
                  <mark class="ai-suggestion-mark">{{ item.match_text }}</mark>
                </p>
                <p class="ai-suggestion-advice">{{ aiSuggestionAdvice(item) }}</p>
                <blockquote class="ai-suggestion-excerpt">{{ item.excerpt }}</blockquote>
              </li>
            </ul>
          </div>
          <details v-if="scanResult.transcript && detectMode !== 'text'" class="transcript-box">
            <summary>{{ tm.aiDetectHub.transcriptTitle }}</summary>
            <pre class="transcript-pre">{{ scanResult.transcript }}</pre>
          </details>
          <div v-if="showFeedbackRow" class="hub-feedback">
            <p class="hub-feedback-prompt">{{ tm.aiDetectHub.feedbackPrompt }}</p>
            <label class="hub-feedback-consent">
              <input v-model="feedbackConsent" type="checkbox" />
              <span>{{ tm.aiDetectHub.feedbackConsent }}</span>
            </label>
            <div class="hub-actions hub-feedback-actions">
              <button
                type="button"
                class="btn btn-sm"
                :disabled="feedbackSending"
                @click="submitFeedback('human')"
              >{{ tm.aiDetectHub.feedbackHuman }}</button>
              <button
                type="button"
                class="btn btn-sm"
                :disabled="feedbackSending"
                @click="submitFeedback('ai')"
              >{{ tm.aiDetectHub.feedbackAi }}</button>
            </div>
          </div>
        </div>
      </section>

      <section
        v-if="detectProvider === 'zhuque' && (zhuqueResult || zhuqueRunning)"
        ref="zhuquePanelRef"
        class="card hub-result zhuque-report"
      >
        <div v-if="zhuqueRunning" class="hub-loading">{{ tm.aiDetectHub.zhuqueAnalyzing }}</div>
        <div v-else-if="zhuqueResult" class="ai-detect-body">
          <div class="zhuque-head">
            <div>
              <h2 class="zhuque-title">{{ tm.aiDetectHub.zhuqueReportTitle }}</h2>
              <p v-if="zhuqueResult.source_name" class="hub-source">
                {{ tm.aiDetectHub.sourceFile }}：{{ zhuqueResult.source_name }}
              </p>
            </div>
            <div class="zhuque-head-actions">
              <button type="button" class="btn btn-sm" @click="copyZhuqueReport">
                {{ tm.aiDetectHub.zhuqueCopyReport }}
              </button>
              <button type="button" class="btn btn-sm" @click="downloadZhuqueReport">
                {{ tm.aiDetectHub.zhuqueDownloadReport }}
              </button>
            </div>
          </div>

          <p class="hub-disclaimer">{{ tm.aiDetectHub.zhuqueOfficialNote }}</p>
          <p v-if="zhuqueResult.analysis_note" class="hub-note">{{ zhuqueResult.analysis_note }}</p>

          <div class="ai-detect-score" :class="zhuqueVerdictClass">
            <p class="ai-detect-score-label">{{ tm.aiDetectHub.zhuqueRiskRatio }}</p>
            <p class="ai-detect-score-value">{{ formatRatioPercent(zhuqueResult.ratio_confidence) }}</p>
            <p class="ai-detect-verdict">{{ zhuqueVerdictLabel }}</p>
            <p class="ai-detect-confidence">
              {{ tx(tm.aiDetectHub.zhuqueSoftmax, { v: formatRatioPercent(zhuqueResult.softmax_confidence) }) }}
            </p>
          </div>

          <div class="zhuque-ratio-grid">
            <div class="ai-detect-metric">
              <span class="ai-detect-metric-label">{{ tm.aiDetectHub.zhuqueLabelHuman }}</span>
              <span class="ai-detect-metric-value">{{ formatRatioPercent(zhuqueResult.labels_ratio.human) }}</span>
            </div>
            <div class="ai-detect-metric">
              <span class="ai-detect-metric-label">{{ tm.aiDetectHub.zhuqueLabelAi }}</span>
              <span class="ai-detect-metric-value">{{ formatRatioPercent(zhuqueResult.labels_ratio.ai) }}</span>
            </div>
            <div class="ai-detect-metric">
              <span class="ai-detect-metric-label">{{ tm.aiDetectHub.zhuqueLabelSuspected }}</span>
              <span class="ai-detect-metric-value">{{ formatRatioPercent(zhuqueResult.labels_ratio.suspected_ai) }}</span>
            </div>
          </div>

          <p class="zhuque-meta">{{ zhuqueMetaSummary }}</p>
          <p class="ai-detect-time">
            {{ tx(tm.novel.aiDetectLastAt, { time: formatDetectTime(zhuqueResult.detected_at) }) }}
            · {{ tx(tm.novel.aiDetectElapsed, { ms: zhuqueResult.elapsed_ms }) }}
            · {{ zhuqueResult.is_merge ? tm.aiDetectHub.zhuqueMergedMode : tm.aiDetectHub.zhuqueSplitMode }}
          </p>

          <div class="ai-detect-segments">
            <div class="zhuque-seg-head">
              <p class="ai-detect-signals-title">
                {{ tm.aiDetectHub.zhuqueSegmentsTitle }}
                <span class="dim">（{{ zhuqueResult.risk_segment_count }}/{{ zhuqueResult.segments.length }}）</span>
              </p>
              <div class="genre-tabs" role="radiogroup">
                <button
                  type="button"
                  role="radio"
                  :aria-checked="zhuqueFilter === 'all'"
                  :class="['genre-tab', { active: zhuqueFilter === 'all' }]"
                  @click="zhuqueFilter = 'all'"
                >{{ tm.aiDetectHub.zhuqueFilterAll }}</button>
                <button
                  type="button"
                  role="radio"
                  :aria-checked="zhuqueFilter === 'risk'"
                  :class="['genre-tab', { active: zhuqueFilter === 'risk' }]"
                  @click="zhuqueFilter = 'risk'"
                >{{ tm.aiDetectHub.zhuqueFilterRisk }}</button>
              </div>
            </div>
            <p v-if="!zhuqueVisibleSegments.length" class="field-hint">
              {{ tm.aiDetectHub.zhuqueSegmentsEmpty }}
            </p>
            <ul v-else class="ai-segment-list">
              <li
                v-for="seg in zhuqueVisibleSegments"
                :key="`${seg.order}-${seg.position?.[0] ?? 0}`"
                class="ai-segment-item"
                :class="`band-${zhuqueBand(seg)}`"
              >
                <div class="ai-segment-head">
                  <span>#{{ seg.order }} · {{ zhuqueSegLabel(seg) }}</span>
                  <span>{{ formatRatioPercent(seg.conf) }}</span>
                </div>
                <p class="zhuque-seg-meta">
                  <template v-if="seg.position">
                    [{{ seg.position[0] }}, {{ seg.position[1] }}) ·
                  </template>
                  {{ tx(tm.aiDetectHub.zhuqueCharCount, { n: seg.char_count }) }}
                </p>
                <p v-if="seg.text" class="ai-segment-text">{{ seg.text }}</p>
              </li>
            </ul>
          </div>
        </div>
      </section>
    </div>
  </div>
</template>

<script setup lang="ts">
definePageMeta({ name: 'ai-detect', keepalive: true })
// ── AI 检测 Hub：文本 / 文件 / 音视频 + 去 AI 味改写 ──

import { toast } from 'vue-sonner'
import {
  aiDetectAPI,
  type AiDetectHubResult,
  type ZhuqueDetectResult,
  type ZhuqueFileDetectResult,
  type ZhuqueSegment,
} from '~/composables/use-api'
import { useCreditsGate } from '~/composables/use-credits-gate'
import { formatNovelCharCount } from '~/common/novel/novelCharCount'
import { useI18n, tx } from '~/composables/use-i18n'

const { messages: tm, init, lang } = useI18n()
const { canGenerate, guardGenerate } = useCreditsGate()

type DetectProvider = 'local' | 'zhuque'
const detectProvider = ref<DetectProvider>('local')
const detectMode = ref<'text' | 'file' | 'audio' | 'video'>('text')
type DetectGenre = 'web_fiction' | 'official' | 'academic' | 'media'
const detectGenre = ref<DetectGenre>('web_fiction')
const pasteText = ref('')
const uploadFile = ref<File | null>(null)
const fileInputRef = ref<HTMLInputElement | null>(null)
const scanRunning = ref(false)
const rewriteRunning = ref(false)
const humanizedText = ref('')
const humanizedCharCount = ref(0)
const humanizePipeline = ref('')
const scanBeforeRewrite = ref<AiDetectHubResult | null>(null)
const scanResult = ref<AiDetectHubResult | null>(null)
const scanPanelRef = ref<HTMLElement | null>(null)
const humanizeRef = ref<HTMLElement | null>(null)
// ── 腾讯朱雀官方检测 ──
const zhuqueRunning = ref(false)
const scanBusy = computed(() => scanRunning.value || zhuqueRunning.value)
const zhuqueConfigured = ref<boolean | null>(null)
const zhuqueConfigMessage = ref('')
const zhuqueResult = ref<ZhuqueFileDetectResult | null>(null)
const zhuqueBeforeRewrite = ref<ZhuqueDetectResult | null>(null)
const zhuqueFilter = ref<'all' | 'risk'>('all')
const zhuquePanelRef = ref<HTMLElement | null>(null)
const feedbackConsent = ref(false)
const feedbackSending = ref(false)
const feedbackSent = ref(false)

const FEEDBACK_TTL_MS = 5 * 60 * 1000
function feedbackStorageKey(hash: string) {
  return `aiDetectFeedbackDone:${hash}`
}
function isFeedbackRecentlyDone(hash: string) {
  if (!import.meta.client || !hash) return false
  try {
    const raw = localStorage.getItem(feedbackStorageKey(hash))
    if (!raw) return false
    const ts = Number(raw)
    if (!Number.isFinite(ts) || Date.now() - ts > FEEDBACK_TTL_MS) {
      localStorage.removeItem(feedbackStorageKey(hash))
      return false
    }
    return true
  } catch {
    return false
  }
}
function markFeedbackDone(hash: string) {
  if (!import.meta.client || !hash) return
  try {
    localStorage.setItem(feedbackStorageKey(hash), String(Date.now()))
  } catch { /* ignore quota */ }
}

function scrollToScanPanel() {
  nextTick(() => {
    scanPanelRef.value?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  })
}

const genreOptions = computed(() => [
  { id: 'web_fiction' as const, label: tm.value.aiDetectHub.genreWebFiction },
  { id: 'official' as const, label: tm.value.aiDetectHub.genreOfficial },
  { id: 'academic' as const, label: tm.value.aiDetectHub.genreAcademic },
  { id: 'media' as const, label: tm.value.aiDetectHub.genreMedia },
])

const modeTabs = computed(() => {
  const tabs: Array<{ id: 'text' | 'file' | 'audio' | 'video'; label: string }> = [
    { id: 'text', label: tm.value.aiDetectHub.tabText },
    { id: 'file', label: tm.value.aiDetectHub.tabFile },
  ]
  if (detectProvider.value === 'local') {
    tabs.push({ id: 'audio', label: tm.value.aiDetectHub.tabAudio })
    tabs.push({ id: 'video', label: tm.value.aiDetectHub.tabVideo })
  }
  return tabs
})

const fileAccept = computed(() => {
  if (detectMode.value === 'file') return '.txt,.md,.text,.srt,.vtt,.csv,.log,.json,.pdf,.doc,.docx'
  if (detectMode.value === 'audio') return 'audio/*,.mp3,.wav,.m4a,.aac,.ogg,.flac'
  return 'video/*,.mp4,.mov,.mkv,.webm,.avi,.m4v'
})

const fileHint = computed(() => {
  if (detectMode.value === 'file') return tm.value.aiDetectHub.fileHint
  if (detectMode.value === 'audio') return tm.value.aiDetectHub.audioHint
  return tm.value.aiDetectHub.videoHint
})

const canSubmit = computed(() => {
  if (detectMode.value === 'text') return pasteText.value.trim().length > 0
  return !!uploadFile.value
})

const humanizeSourceText = computed(() => {
  if (detectMode.value === 'text') return pasteText.value.trim()
  if (detectProvider.value === 'zhuque') return (zhuqueResult.value?.transcript || '').trim()
  if (scanResult.value?.transcript?.trim()) return scanResult.value.transcript.trim()
  return pasteText.value.trim()
})

const canHumanize = computed(() => humanizeSourceText.value.length > 0 && canGenerate.value)

const humanizeCompareFlat = computed(() => {
  const before = scanBeforeRewrite.value
  const after = scanResult.value
  if (!before || !after || !humanizedText.value) return false
  return Math.abs((after.probability ?? 0) - (before.probability ?? 0)) < 5
})

const humanizeCompare = computed(() => {
  const before = scanBeforeRewrite.value
  const after = scanResult.value
  if (!before || !after || !humanizedText.value) return ''
  if (humanizeCompareFlat.value) {
    return tm.value.aiDetectHub.humanizeCompareNoChange
  }
  return tx(tm.value.aiDetectHub.humanizeCompare, {
    before: before.probability ?? '—',
    after: after.probability ?? '—',
    pplBefore: before.perplexity ?? '—',
    pplAfter: after.perplexity ?? '—',
  })
})

function formatRatioPercent(v: number | null | undefined) {
  if (v == null || !Number.isFinite(v)) return '—'
  const pct = Math.max(0, Math.min(1, v)) * 100
  return `${Number(pct.toFixed(2))}%`
}

const zhuqueRisk = computed(() => {
  const r = zhuqueResult.value
  if (!r) return 0
  if (Number.isFinite(r.ratio_confidence)) return r.ratio_confidence
  return (r.labels_ratio?.ai ?? 0) + (r.labels_ratio?.suspected_ai ?? 0)
})

const zhuqueVerdictClass = computed(() => {
  const v = zhuqueRisk.value
  if (v >= 0.5) return 'verdict-ai'
  if (v >= 0.15) return 'verdict-mixed'
  return 'verdict-human'
})

const zhuqueVerdictLabel = computed(() => {
  const v = zhuqueRisk.value
  if (v >= 0.8) return tm.value.aiDetectHub.zhuqueVerdictAiHigh
  if (v >= 0.5) return tm.value.aiDetectHub.zhuqueVerdictSuspected
  if (v >= 0.15) return tm.value.aiDetectHub.zhuqueVerdictMixed
  return tm.value.aiDetectHub.zhuqueVerdictHuman
})

const zhuqueVisibleSegments = computed(() => {
  const segs = zhuqueResult.value?.segments || []
  return zhuqueFilter.value === 'risk' ? segs.filter(s => s.label_name !== 'human') : segs
})

const zhuqueMetaSummary = computed(() => {
  const r = zhuqueResult.value
  if (!r) return ''
  const tokens = r.usage.makers_total_tokens ?? r.usage.total_tokens
  return tx(tm.value.aiDetectHub.zhuqueMetaSummary, {
    chars: formatNovelWords(r.text_chars),
    segs: r.segments.length,
    risk: r.risk_segment_count,
    tokens: tokens ?? '—',
  })
})

const zhuqueCompareFlat = computed(() => {
  const before = zhuqueBeforeRewrite.value
  const after = zhuqueResult.value
  if (!before || !after || !humanizedText.value) return false
  return Math.abs((after.ratio_confidence ?? 0) - (before.ratio_confidence ?? 0)) < 0.02
})

const zhuqueCompare = computed(() => {
  const before = zhuqueBeforeRewrite.value
  const after = zhuqueResult.value
  if (!before || !after || !humanizedText.value) return ''
  if (zhuqueCompareFlat.value) return tm.value.aiDetectHub.zhuqueCompareNoChange
  return tx(tm.value.aiDetectHub.zhuqueCompare, {
    before: formatRatioPercent(before.ratio_confidence),
    after: formatRatioPercent(after.ratio_confidence),
  })
})

function zhuqueBand(seg: ZhuqueSegment) {
  if (seg.label_name === 'ai') return 'ai'
  if (seg.label_name === 'suspected_ai') return 'suspected'
  return 'human'
}

function zhuqueSegLabel(seg: ZhuqueSegment) {
  const h = tm.value.aiDetectHub
  if (seg.label_name === 'ai') return h.zhuqueSegAi
  if (seg.label_name === 'suspected_ai') return h.zhuqueSegSuspected
  return h.zhuqueSegHuman
}

function escapeReportCell(text: string) {
  return String(text || '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

function buildZhuqueReportText() {
  const r = zhuqueResult.value
  if (!r) return ''
  const h = tm.value.aiDetectHub
  const lines: string[] = []
  lines.push(`# ${h.zhuqueReportTitle}`)
  if (r.source_name) lines.push(`${h.zhuqueReportSource}: ${r.source_name}`)
  lines.push(`${h.zhuqueReportTime}: ${formatDetectTime(r.detected_at)}`)
  lines.push(`${h.zhuqueReportElapsed}: ${r.elapsed_ms} ms`)
  lines.push('')
  lines.push(`## ${h.zhuqueReportOverall}`)
  lines.push(`- ${h.zhuqueRiskRatio}: ${formatRatioPercent(r.ratio_confidence)}`)
  lines.push(`- ${tx(h.zhuqueSoftmax, { v: formatRatioPercent(r.softmax_confidence) })}`)
  lines.push(`- ${h.zhuqueLabelHuman}: ${formatRatioPercent(r.labels_ratio.human)}`)
  lines.push(`- ${h.zhuqueLabelAi}: ${formatRatioPercent(r.labels_ratio.ai)}`)
  lines.push(`- ${h.zhuqueLabelSuspected}: ${formatRatioPercent(r.labels_ratio.suspected_ai)}`)
  lines.push(`- ${zhuqueMetaSummary.value}`)
  if (r.usage.total_tokens != null) lines.push(`- ${h.zhuqueReportTokens}: ${r.usage.total_tokens}`)
  if (r.usage.makers_total_tokens != null) lines.push(`- ${h.zhuqueReportMakersTokens}: ${r.usage.makers_total_tokens}`)
  lines.push(`- ${r.is_merge ? h.zhuqueMergedMode : h.zhuqueSplitMode}`)
  if (r.analysis_note) lines.push(`- ${h.zhuqueReportNote}: ${r.analysis_note}`)
  lines.push('')
  lines.push(`## ${h.zhuqueReportSegments} (${r.risk_segment_count}/${r.segments.length})`)
  lines.push(`| # | ${h.zhuqueReportLabel} | ${h.zhuqueReportConf} | ${h.zhuqueReportPosition} | ${h.zhuqueReportChars} | ${h.zhuqueReportText} |`)
  lines.push('|---|---|---:|---|---:|---|')
  for (const seg of r.segments) {
    const pos = seg.position ? `[${seg.position[0]}, ${seg.position[1]})` : '—'
    lines.push(`| ${seg.order} | ${zhuqueSegLabel(seg)} (label ${seg.label}) | ${formatRatioPercent(seg.conf)} | ${pos} | ${seg.char_count} | ${escapeReportCell(seg.text)} |`)
  }
  return lines.join('\n')
}

async function copyZhuqueReport() {
  if (!zhuqueResult.value || !import.meta.client) return
  try {
    await navigator.clipboard.writeText(buildZhuqueReportText())
    toast.success(tm.value.aiDetectHub.zhuqueReportCopied)
  } catch {
    toast.error(tm.value.aiDetectHub.zhuqueCopyReport)
  }
}

function downloadZhuqueReport() {
  if (!zhuqueResult.value || !import.meta.client) return
  const blob = new Blob([buildZhuqueReportText()], { type: 'text/markdown;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  a.href = url
  a.download = `zhuque-detect-report-${stamp}.md`
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
  toast.success(tm.value.aiDetectHub.zhuqueReportDownloaded)
}

const verdictClass = computed(() => {
  const v = scanResult.value?.verdict
  if (v === 'likely_ai') return 'verdict-ai'
  if (v === 'likely_human') return 'verdict-human'
  return 'verdict-mixed'
})

const verdictLabel = computed(() => {
  const v = scanResult.value?.verdict
  if (v === 'likely_ai') return tm.value.novel.aiDetectVerdictLikelyAi
  if (v === 'likely_human') return tm.value.novel.aiDetectVerdictLikelyHuman
  return tm.value.novel.aiDetectVerdictMixed
})

const confidenceLabel = computed(() => {
  const c = scanResult.value?.confidence
  if (c === 'low') return tm.value.novel.aiDetectConfidenceLow
  if (c === 'high') return tm.value.novel.aiDetectConfidenceHigh
  return tm.value.novel.aiDetectConfidenceMedium
})

const hotSegments = computed(() => {
  const segs = scanResult.value?.segments
  if (!Array.isArray(segs)) return []
  return segs.filter((s: any) => s?.band === 'suspected' || s?.band === 'ai')
})

const showProbabilityBand = computed(() => {
  const r = scanResult.value
  if (!r?.probability_band) return false
  const chars = r.char_count ?? [...(pasteText.value || r.transcript || '')].length
  return chars < 300
})

const coverageChipText = computed(() => {
  const c = scanResult.value?.coverage
  if (!c) return ''
  return tx(tm.value.aiDetectHub.coverageChip, {
    scored: c.windows_scored,
    total: c.windows_total,
    chars: c.scored_chars,
  })
})

const showFeedbackRow = computed(() => {
  const r = scanResult.value
  if (!r?.content_hash || feedbackSent.value) return false
  return !isFeedbackRecentlyDone(r.content_hash)
})

function segmentBandLabel(band: string) {
  if (band === 'ai') return tm.value.aiDetectHub.bandAi
  if (band === 'suspected') return tm.value.aiDetectHub.bandSuspected
  return tm.value.aiDetectHub.bandHuman
}

function evidenceLineLabel(key: string) {
  const map = tm.value.aiDetectEvidence as Record<string, string>
  return map[key] || key
}

function formatNovelWords(n: number) {
  return formatNovelCharCount(n, lang.value)
}

function formatDetectTime(iso: string) {
  try {
    return new Date(iso).toLocaleString(lang.value === 'zh-CN' ? 'zh-CN' : 'en-US')
  } catch {
    return iso
  }
}

function onFilePick(e: Event) {
  const input = e.target as HTMLInputElement
  uploadFile.value = input.files?.[0] || null
}

function aiSuggestionLocation(item: NonNullable<AiDetectHubResult['suggestions']>[number]) {
  return tx(tm.value.novel.aiDetectSuggestionWhere, {
    para: item.paragraph_index ?? 1,
    sent: item.sentence_index ?? 1,
    line: item.line_number ?? 1,
    char: formatNovelWords(item.char_offset ?? 1),
  })
}

function aiSuggestionAdvice(item: NonNullable<AiDetectHubResult['suggestions']>[number]) {
  const n = tm.value.novel
  const count = item.count ?? 0
  switch (item.kind) {
    case 'transition_phrase':
      return tx(n.aiDetectAdviceTransitionPhrase, { phrase: item.phrase || '', count })
    case 'logical_connector':
      return tx(n.aiDetectAdviceLogicalConnector, { phrase: item.phrase || '', count })
    case 'sentence_uniformity':
      return tx(n.aiDetectAdviceSentenceUniformity, { count })
    case 'paragraph_uniformity':
      return tx(n.aiDetectAdviceParagraphUniformity, { count })
    case 'phrase_repetition':
      {
        const bigram = item.bigram || item.match_text || ''
        if (!bigram || !count) return n.aiDetectAdviceLexical
        return tx(n.aiDetectAdvicePhraseRepetition, { bigram, count })
      }
    case 'colloquial':
      return n.aiDetectAdviceColloquial
    case 'punctuation':
      return n.aiDetectAdvicePunctuation
    case 'lexical':
      return n.aiDetectAdviceLexical
    case 'ai_lexicon':
      return tx(n.aiDetectAdviceAiLexicon, { word: item.match_text || '', count })
    case 'perplexity': {
      const parts = []
      const isHead = (item.char_start ?? 0) <= 4
      if (isHead && item.count) parts.push(tx(n.aiDetectAdvicePerplexitySample, { n: formatNovelWords(item.count) }))
      if (isHead) parts.push(n.aiDetectAdvicePerplexityHead)
      else parts.push(n.aiDetectAdvicePerplexityBody)
      return parts.join(' ')
    }
    default:
      return n.aiDetectAdviceLexical
  }
}

function aiSignalLabel(key: string) {
  const map: Record<string, string> = {
    sentence_uniformity: tm.value.novel.aiDetectSignalSentenceUniformity,
    paragraph_uniformity: tm.value.novel.aiDetectSignalParagraphUniformity,
    transition_patterns: tm.value.novel.aiDetectSignalTransitionPatterns,
    logical_connectors: tm.value.novel.aiDetectSignalLogicalConnectors,
    lexical_pattern: tm.value.novel.aiDetectSignalLexicalPattern,
    phrase_repetition: tm.value.novel.aiDetectSignalPhraseRepetition,
    punctuation_rhythm: tm.value.novel.aiDetectSignalPunctuationRhythm,
    colloquial_markers: tm.value.novel.aiDetectSignalColloquialMarkers,
    ai_lexicon_tier1: tm.value.novel.aiDetectSignalAiLexicon,
    perplexity: tm.value.novel.aiDetectPerplexity,
    mean_logprob: tm.value.novel.aiDetectMeanLogprob,
  }
  return map[key] || key
}

function buildDetectionPayload() {
  if (detectProvider.value !== 'local' || !scanResult.value) return null
  const r = scanResult.value
  return {
    probability: r.probability,
    verdict: r.verdict,
    signals: r.signals,
    suggestions: r.suggestions?.map(s => ({
      signal_key: s.signal_key,
      excerpt: s.excerpt,
      advice: aiSuggestionAdvice(s),
      match_text: s.match_text,
    })),
  }
}

function scrollToZhuquePanel() {
  nextTick(() => {
    zhuquePanelRef.value?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  })
}

async function rescanAfterRewrite() {
  const text = humanizedText.value.trim()
  if (!text) return
  if (detectProvider.value === 'zhuque') {
    zhuqueRunning.value = true
    try {
      zhuqueResult.value = await aiDetectAPI.zhuqueDetect({ text, is_merge: false })
      zhuqueFilter.value = 'all'
      scrollToZhuquePanel()
    } catch (e: any) {
      toast.error(e.message)
    } finally {
      zhuqueRunning.value = false
    }
    return
  }
  if (!guardGenerate()) return
  scanRunning.value = true
  try {
    scanResult.value = await aiDetectAPI.detectText(text, { genre: detectGenre.value })
    feedbackSent.value = false
    feedbackConsent.value = false
    scrollToScanPanel()
  } catch (e: any) {
    toast.error(e.message)
  } finally {
    scanRunning.value = false
  }
}

async function startHumanizeRewrite() {
  if (!guardGenerate()) return
  const text = humanizeSourceText.value
  if (!text) {
    toast.error(tm.value.aiDetectHub.humanizeNoSource)
    return
  }
  rewriteRunning.value = true
  humanizedText.value = ''
  humanizePipeline.value = ''
  scanBeforeRewrite.value = scanResult.value ? { ...scanResult.value } : null
  zhuqueBeforeRewrite.value = zhuqueResult.value ? { ...zhuqueResult.value } : null
  try {
    const res = await aiDetectAPI.humanize({
      text,
      provider: detectProvider.value === 'zhuque' ? 'zhuque' : 'local',
      detection: buildDetectionPayload(),
    })
    humanizedText.value = res.content || ''
    humanizedCharCount.value = res.char_count || 0
    humanizePipeline.value = res.pipeline || ''
    if (res.warning) {
      toast.warning(res.warning)
    } else {
      toast.success(tm.value.aiDetectHub.humanizeDone)
    }
    nextTick(() => humanizeRef.value?.scrollIntoView({ behavior: 'smooth', block: 'start' }))
    if (detectProvider.value === 'zhuque' && res.zhuque_result) {
      // 后端已用朱雀完成基线/复检，直接展示最终报告，避免再次扣额度
      zhuqueResult.value = res.zhuque_result
      zhuqueFilter.value = 'all'
      scrollToZhuquePanel()
    } else {
      await rescanAfterRewrite()
    }
  } catch (e: any) {
    toast.error(e.message)
  } finally {
    rewriteRunning.value = false
  }
}

async function copyHumanized() {
  if (!humanizedText.value || !import.meta.client) return
  try {
    await navigator.clipboard.writeText(humanizedText.value)
    toast.success(tm.value.aiDetectHub.humanizeCopied)
  } catch {
    toast.error(tm.value.aiDetectHub.humanizeCopy)
  }
}

function applyHumanized() {
  if (!humanizedText.value) return
  pasteText.value = humanizedText.value
  toast.success(tm.value.aiDetectHub.humanizeApplied)
}

async function submitFeedback(label: 'human' | 'ai') {
  const r = scanResult.value
  if (!r?.content_hash || feedbackSending.value) return
  feedbackSending.value = true
  try {
    const consent = feedbackConsent.value
    const sourceText = (pasteText.value.trim() || r.transcript || '').slice(0, 8000)
    await aiDetectAPI.feedback({
      content_hash: r.content_hash,
      label,
      consent_store: consent,
      source_type: r.source_type,
      genre: detectGenre.value,
      text: consent ? sourceText : undefined,
    })
    markFeedbackDone(r.content_hash)
    feedbackSent.value = true
    toast.success(tm.value.aiDetectHub.feedbackDone)
  } catch (e: any) {
    toast.error(e.message)
  } finally {
    feedbackSending.value = false
  }
}

async function startZhuqueScan() {
  if (!guardGenerate()) return
  zhuqueRunning.value = true
  zhuqueResult.value = null
  zhuqueBeforeRewrite.value = null
  scanBeforeRewrite.value = null
  humanizedText.value = ''
  humanizePipeline.value = ''
  zhuqueFilter.value = 'all'
  scrollToZhuquePanel()
  try {
    if (detectMode.value === 'text') {
      zhuqueResult.value = await aiDetectAPI.zhuqueDetect({
        text: pasteText.value,
        is_merge: false,
      })
    } else if (detectMode.value === 'file' && uploadFile.value) {
      zhuqueResult.value = await aiDetectAPI.zhuqueDetectFile(uploadFile.value, { is_merge: false })
    }
    scrollToZhuquePanel()
  } catch (e: any) {
    toast.error(e.message)
  } finally {
    zhuqueRunning.value = false
  }
}

async function startDetect() {
  if (detectProvider.value === 'zhuque') {
    await startZhuqueScan()
    return
  }
  await startAiScan()
}

async function startAiScan() {
  if (!guardGenerate()) return
  scanRunning.value = true
  scanResult.value = null
  scanBeforeRewrite.value = null
  humanizedText.value = ''
  humanizePipeline.value = ''
  feedbackSent.value = false
  feedbackConsent.value = false
  scrollToScanPanel()
  const genreOpts = { genre: detectGenre.value }
  try {
    if (detectMode.value === 'text') {
      scanResult.value = await aiDetectAPI.detectText(pasteText.value, genreOpts)
    } else if (detectMode.value === 'file' && uploadFile.value) {
      scanResult.value = await aiDetectAPI.detectFile(uploadFile.value, genreOpts)
    } else if (detectMode.value === 'audio' && uploadFile.value) {
      scanResult.value = await aiDetectAPI.detectAudio(uploadFile.value, genreOpts)
    } else if (detectMode.value === 'video' && uploadFile.value) {
      scanResult.value = await aiDetectAPI.detectVideo(uploadFile.value, genreOpts)
    }
    scrollToScanPanel()
  } catch (e: any) {
    toast.error(e.message)
  } finally {
    scanRunning.value = false
  }
}

async function refreshZhuqueStatus() {
  try {
    const st = await aiDetectAPI.zhuqueStatus()
    zhuqueConfigured.value = !!st?.configured
    zhuqueConfigMessage.value = st?.message || ''
  } catch {
    zhuqueConfigured.value = null
  }
}

watch(detectProvider, () => {
  if (detectProvider.value === 'zhuque') {
    refreshZhuqueStatus()
  }
  if (detectProvider.value === 'zhuque' && (detectMode.value === 'audio' || detectMode.value === 'video')) {
    detectMode.value = 'text'
  }
  scanResult.value = null
  zhuqueResult.value = null
  scanBeforeRewrite.value = null
  zhuqueBeforeRewrite.value = null
  humanizedText.value = ''
  humanizePipeline.value = ''
  feedbackSent.value = false
  feedbackConsent.value = false
  zhuqueFilter.value = 'all'
})

watch(detectMode, () => {
  uploadFile.value = null
  humanizedText.value = ''
  humanizePipeline.value = ''
  scanBeforeRewrite.value = null
  zhuqueBeforeRewrite.value = null
  if (fileInputRef.value) fileInputRef.value.value = ''
})

onMounted(async () => {
  await init()
  await refreshZhuqueStatus()
})
</script>

<style scoped>
.page {
  padding: 24px 32px 40px;
  width: 100%;
  max-width: 1280px;
  margin: 0 auto;
  height: 100%;
  overflow-y: auto;
  animation: fadeUp 0.35s var(--ease-out) both;
}
.page-head { margin-bottom: 20px; }
.page-title {
  margin: 0;
  font-family: var(--font-display);
  font-size: 24px;
  font-weight: 700;
}
.page-desc {
  margin: 8px 0 0;
  font-size: 13px;
  color: var(--text-2);
  line-height: 1.55;
  max-width: 900px;
}
.credits-bar {
  margin-bottom: 12px;
  padding: 10px 14px;
  border-radius: var(--radius);
  background: rgba(201, 122, 46, 0.1);
  color: var(--warn, #c97a2e);
  font-size: 13px;
}
.hub-stack {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.hub-input, .hub-result {
  padding: 24px;
  width: 100%;
}
.hub-input {
  min-height: min(68vh, 640px);
  display: flex;
  flex-direction: column;
}
.hub-input.has-result {
  min-height: auto;
}
.hub-input.has-result .hub-textarea,
.hub-input.has-result .file-drop {
  min-height: 220px;
  flex: none;
}
.mode-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 16px;
}
.mode-tab {
  height: 34px;
  padding: 0 14px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--bg-0);
  font-size: 12px;
  font-weight: 600;
  color: var(--text-2);
  cursor: pointer;
}
.mode-tab.active {
  background: var(--accent-bg);
  border-color: rgba(76,125,255,0.25);
  color: var(--accent-text);
}
.genre-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px 14px;
  margin-bottom: 14px;
}
.genre-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.genre-tab {
  height: 30px;
  padding: 0 12px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--bg-0);
  font-size: 12px;
  font-weight: 600;
  color: var(--text-2);
  cursor: pointer;
}
.genre-tab.active {
  background: var(--accent-bg);
  border-color: rgba(76,125,255,0.25);
  color: var(--accent-text);
}
.input-block {
  display: flex;
  flex-direction: column;
  gap: 10px;
  flex: 1;
  min-height: 0;
}
.field-label { font-size: 13px; font-weight: 700; color: var(--text-1); }
.field-hint { margin: 0; font-size: 12px; color: var(--text-3); line-height: 1.5; }
.hub-textarea {
  flex: 1;
  min-height: min(52vh, 480px);
  width: 100%;
  resize: vertical;
  line-height: 1.75;
  font-size: 15px;
  padding: 16px 18px;
  font-family: inherit;
}
.file-native { display: none; }
.file-drop {
  flex: 1;
  min-height: min(52vh, 480px);
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 32px 24px;
  border: 1px dashed var(--border-strong, var(--border));
  border-radius: var(--radius-lg);
  background: var(--bg-0);
  cursor: pointer;
  text-align: center;
  transition: border-color 0.15s, background 0.15s;
}
.file-drop:hover {
  border-color: rgba(76, 125, 255, 0.45);
  background: var(--accent-bg);
}
.file-drop-title {
  margin: 0;
  font-size: 15px;
  font-weight: 700;
  color: var(--accent-text);
}
.file-drop-name {
  margin: 0;
  font-size: 14px;
  color: var(--text-1);
  word-break: break-all;
}
.file-drop-hint {
  margin: 0;
  max-width: 520px;
  font-size: 12px;
  color: var(--text-3);
  line-height: 1.55;
}
.hub-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 18px;
  padding-top: 16px;
  border-top: 1px solid var(--border);
}
.hub-action-hint {
  margin: 10px 0 0;
  font-size: 12px;
  color: var(--text-3);
  line-height: 1.5;
}
.hub-actions .btn-primary {
  min-width: 140px;
  height: 40px;
  font-size: 14px;
}
.hub-humanize {
  padding: 18px 20px;
}
.hub-humanize-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 12px;
}
.hub-humanize-title {
  margin: 0;
  font-size: 16px;
  font-weight: 700;
}
.hub-humanize-text {
  width: 100%;
  min-height: 280px;
  line-height: 1.75;
  font-size: 15px;
  resize: vertical;
}
.hub-loading {
  padding: 40px 16px;
  text-align: center;
  color: var(--accent-text);
  font-size: 13px;
}
.hub-pipeline {
  margin: 0 0 8px;
  padding: 8px 10px;
  border-radius: var(--radius);
  background: var(--accent-bg);
  font-size: 12px;
  line-height: 1.5;
  color: var(--accent-text);
}
.hub-compare {
  margin: 0 0 8px;
  padding: 10px 12px;
  border-radius: var(--radius);
  background: var(--success-bg, rgba(34, 197, 94, 0.12));
  font-size: 13px;
  line-height: 1.55;
  color: var(--text-1);
}
.hub-compare-flat {
  background: var(--warn-bg, rgba(245, 158, 11, 0.12));
}
.hub-perplexity-note {
  margin: 0 0 10px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-2);
}
.hub-note, .hub-source {
  margin: 0 0 10px;
  font-size: 12px;
  color: var(--text-2);
  line-height: 1.5;
}
.transcript-box {
  margin-top: 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 10px 12px;
  background: var(--bg-0);
}
.transcript-box summary {
  cursor: pointer;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-2);
}
.transcript-pre {
  margin: 10px 0 0;
  max-height: 200px;
  overflow: auto;
  white-space: pre-wrap;
  font-size: 12px;
  line-height: 1.55;
  color: var(--text-3);
}
.ai-detect-body { display: flex; flex-direction: column; gap: 14px; }
.ai-detect-metrics { display: flex; gap: 12px; flex-wrap: wrap; }
.ai-detect-metric {
  flex: 1;
  min-width: 120px;
  padding: 10px 12px;
  border-radius: var(--radius);
  border: 1px solid var(--border);
  background: var(--bg-0);
}
.ai-detect-metric-label {
  display: block;
  font-size: 11px;
  color: var(--text-3);
  margin-bottom: 4px;
}
.ai-detect-metric-value {
  font-family: var(--font-mono);
  font-size: 18px;
  font-weight: 700;
}
.ai-detect-score {
  text-align: center;
  padding: 18px 14px;
  border-radius: var(--radius);
  border: 1px solid var(--border);
  background: var(--bg-1, var(--bg-2));
}
.ai-detect-score.verdict-ai {
  background: rgba(220, 90, 90, 0.08);
  border-color: rgba(220, 90, 90, 0.2);
}
.ai-detect-score.verdict-mixed {
  background: rgba(201, 122, 46, 0.08);
  border-color: rgba(201, 122, 46, 0.2);
}
.ai-detect-score.verdict-human {
  background: rgba(56, 142, 60, 0.08);
  border-color: rgba(56, 142, 60, 0.2);
}
.ai-detect-score-label { margin: 0; font-size: 12px; color: var(--text-3); }
.ai-detect-score-value {
  margin: 6px 0 0;
  font-size: 36px;
  font-weight: 800;
  font-family: var(--font-mono);
}
.ai-detect-verdict { margin: 4px 0 0; font-size: 14px; font-weight: 700; }
.ai-detect-confidence { margin: 2px 0 0; font-size: 12px; color: var(--text-3); }
.ai-detect-time { margin: 0; font-size: 11px; color: var(--text-3); }
.hub-disclaimer, .ai-detect-disclaimer {
  margin: 0 0 10px;
  font-size: 12px;
  color: var(--text-3);
  line-height: 1.45;
}
.hub-needs-review {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: #c97a2e;
  padding: 10px 12px;
  border-radius: var(--radius);
  background: rgba(201, 122, 46, 0.08);
  border: 1px solid rgba(201, 122, 46, 0.2);
}
.hub-coverage-chip {
  margin: 0;
  display: inline-block;
  width: fit-content;
  font-size: 12px;
  color: var(--text-2);
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--bg-0);
}
.ai-detect-evidence {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ai-evidence-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.ai-evidence-item {
  display: grid;
  grid-template-columns: minmax(120px, 160px) 1fr auto;
  gap: 6px 10px;
  align-items: center;
}
.ai-evidence-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-1);
}
.ai-evidence-bar-wrap {
  position: relative;
  height: 8px;
  border-radius: 999px;
  background: var(--bg-0);
  border: 1px solid var(--border);
  overflow: hidden;
  min-width: 80px;
}
.ai-evidence-bar {
  display: block;
  height: 100%;
  background: var(--accent, #4c7dff);
  border-radius: 999px;
}
.ai-evidence-missing {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 10px;
  color: var(--text-3);
  background: var(--bg-1, var(--bg-2));
}
.ai-evidence-pct {
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--text-2);
  min-width: 36px;
  text-align: right;
}
.ai-evidence-note {
  grid-column: 1 / -1;
  margin: 0;
  font-size: 11px;
  color: var(--text-3);
  line-height: 1.4;
}
.hub-feedback {
  margin-top: 4px;
  padding-top: 14px;
  border-top: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.hub-feedback-prompt {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--text-1);
}
.hub-feedback-consent {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  font-size: 12px;
  color: var(--text-2);
  line-height: 1.5;
  cursor: pointer;
}
.hub-feedback-consent input {
  margin-top: 2px;
}
.hub-feedback-actions {
  margin-top: 0;
  padding-top: 0;
  border-top: none;
}
.ai-detect-segments { margin: 12px 0; }
.ai-segment-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ai-segment-item {
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 8px 10px;
  background: var(--bg-1);
}
.ai-segment-item.band-ai { border-color: rgba(198, 40, 40, 0.35); background: rgba(198, 40, 40, 0.06); }
.ai-segment-item.band-suspected { border-color: rgba(245, 124, 0, 0.35); background: rgba(245, 124, 0, 0.06); }
.ai-segment-head {
  display: flex;
  justify-content: space-between;
  font-size: 12px;
  font-weight: 700;
  margin-bottom: 4px;
}
.ai-segment-text {
  margin: 0;
  font-size: 12px;
  color: var(--text-2);
  line-height: 1.5;
}
.ai-detect-windows { margin: 8px 0 12px; font-size: 12px; }
.ai-detect-windows ul { margin: 4px 0 0; padding-left: 1.2em; }
.ai-detect-signals-title, .ai-detect-suggestions-title {
  margin: 0 0 8px;
  font-size: 13px;
  font-weight: 700;
}
.ai-signal-list, .ai-suggestion-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ai-signal-item {
  display: grid;
  grid-template-columns: 1fr 100px 32px;
  gap: 8px;
  align-items: center;
  font-size: 12px;
}
.ai-signal-label { color: var(--text-2); }
.ai-signal-bar-wrap {
  height: 6px;
  border-radius: 99px;
  background: var(--bg-2);
  overflow: hidden;
}
.ai-signal-bar {
  display: block;
  height: 100%;
  border-radius: 99px;
  background: linear-gradient(90deg, rgba(76,125,255,0.55), rgba(220, 90, 90, 0.75));
}
.ai-signal-pct {
  text-align: right;
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-3);
}
.ai-suggestion-item {
  padding: 10px 12px;
  border-radius: var(--radius);
  border: 1px solid var(--border);
  background: var(--bg-0);
}
.ai-suggestion-head {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 6px;
}
.ai-suggestion-where {
  font-size: 11px;
  font-weight: 700;
  color: var(--accent-text);
  padding: 2px 8px;
  border-radius: 99px;
  background: var(--accent-bg);
}
.ai-suggestion-signal { font-size: 11px; color: var(--text-3); }
.ai-suggestion-match { margin: 0 0 6px; font-size: 12px; color: var(--text-2); }
.ai-suggestion-mark {
  padding: 1px 4px;
  border-radius: 3px;
  background: rgba(220, 90, 90, 0.12);
  font-weight: 600;
}
.ai-suggestion-advice {
  margin: 0 0 8px;
  font-size: 12px;
  line-height: 1.55;
  color: var(--text-2);
}
.ai-suggestion-excerpt {
  margin: 0;
  padding: 8px 10px;
  border-left: 3px solid rgba(76,125,255,0.35);
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-3);
  background: var(--bg-1);
}
.hub-result {
  scroll-margin-top: 16px;
}
.provider-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-bottom: 16px;
}
.provider-tab {
  flex: 1;
  min-width: 200px;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 3px;
  padding: 10px 14px;
  border-radius: var(--radius);
  border: 1px solid var(--border);
  background: var(--bg-0);
  cursor: pointer;
  text-align: left;
  transition: border-color 0.15s, background 0.15s;
}
.provider-tab:hover {
  border-color: rgba(76, 125, 255, 0.35);
}
.provider-tab.active {
  background: var(--accent-bg);
  border-color: rgba(76, 125, 255, 0.35);
}
.provider-tab-title {
  font-size: 13px;
  font-weight: 700;
  color: var(--text-1);
}
.provider-tab.active .provider-tab-title {
  color: var(--accent-text);
}
.provider-tab-hint {
  font-size: 11px;
  color: var(--text-3);
  line-height: 1.4;
}
.zhuque-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px 14px;
}
.zhuque-title {
  margin: 0 0 4px;
  font-size: 17px;
  font-weight: 700;
}
.zhuque-report .hub-source {
  margin-bottom: 0;
}
.zhuque-head-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.zhuque-ratio-grid {
  display: flex;
  gap: 12px;
  flex-wrap: wrap;
}
.zhuque-meta {
  margin: 0;
  font-size: 12px;
  color: var(--text-2);
  line-height: 1.5;
}
.zhuque-seg-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  margin-bottom: 8px;
}
.zhuque-seg-head .ai-detect-signals-title {
  margin: 0;
}
.zhuque-seg-meta {
  margin: 0 0 4px;
  font-size: 11px;
  color: var(--text-3);
  font-family: var(--font-mono);
}
</style>
