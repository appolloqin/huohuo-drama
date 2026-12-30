<template>
  <div class="page" v-if="activeChapter">
    <div class="page-head">
      <div class="head-left">
        <button class="back-btn" @click="navigateTo(`/drama/${dramaId}`)">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/>
          </svg>
          {{ tm.novel.back }}
        </button>
        <div class="head-info">
          <p class="page-book">{{ dramaTitle }}</p>
          <input
            v-model="chapterTitle"
            class="page-title-input"
            type="text"
            :placeholder="tm.novel.chapterTitlePlaceholder"
            :disabled="savingTitle"
            maxlength="120"
            @blur="saveChapterTitle"
            @keydown.enter.prevent="$event.target.blur()"
          />
          <p class="page-sub">
            {{ tx(tm.novel.chapterNumberBadge, { n: chapterNum }) }}
            <span class="word-badge">{{ tx(tm.novel.wordCount, { n: formatNovelWords(charCount) }) }}</span>
          </p>
        </div>
      </div>
      <div class="head-actions">
        <button class="btn" :disabled="saving" @click="persistChapterBody">{{ saving ? tm.novel.saving : tm.novel.saveContent }}</button>
        <button class="btn" :disabled="!chapterBody.trim()" @click="copyContent">{{ tm.novel.copyContent }}</button>
        <button
          class="btn ai-detect-btn"
          :disabled="!chapterBody.trim() || aiProbeRunning"
          @click="openAiDetectModal"
        >
          {{ aiProbeRunning ? tm.novel.aiDetecting : tm.novel.aiDetect }}
          <span
            v-if="savedAiDetection && !savedAiDetection.is_stale"
            class="ai-detect-badge"
          >{{ savedAiDetection.probability }}%</span>
        </button>
        <button
          class="btn ai-detect-btn chapter-review-btn"
          :disabled="!chapterBody.trim() || reviewRunning"
          @click="openChapterReviewModal"
        >
          {{ reviewRunning ? tm.novel.chapterReviewRunning : tm.novel.chapterReviewRun }}
          <span
            v-if="chapterReview?.verdict"
            class="ai-detect-badge"
            :class="chapterReviewBadgeClass"
          >{{ chapterReviewVerdictShort(chapterReview.verdict) }}</span>
        </button>
        <button
          v-if="prevChapterNum"
          type="button"
          class="btn chapter-nav-btn"
          @click="goPrevChapter"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/>
          </svg>
          {{ tm.novel.prevChapter }}
        </button>
        <button
          v-if="nextChapterNum"
          type="button"
          class="btn btn-primary chapter-nav-btn"
          @click="goNextChapter"
        >
          {{ tm.novel.nextChapter }}
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/>
          </svg>
        </button>
      </div>
    </div>

    <div class="workspace">
      <aside class="side card">
        <div class="side-block">
          <div class="side-block-head">
            <div class="field-label-row">
              <label class="field-label">{{ tm.novel.chapterOutline }}</label>
              <FieldHelp :text="tm.novel.chapterOutlineHelp" />
            </div>
            <span v-if="outlineSource === 'book'" class="outline-source">{{ tm.novel.chapterOutlineFromBook }}</span>
            <span v-else-if="outlineSource === 'episode'" class="outline-source custom">{{ tm.novel.chapterOutlineCustom }}</span>
          </div>
          <textarea
            v-model="chapterOutline"
            class="input side-textarea outline-readonly"
            rows="6"
            :placeholder="tm.novel.chapterOutlinePlaceholder"
          />
          <p v-if="!chapterOutline.trim() && !hasBookOutline" class="side-hint">{{ tm.novel.chapterOutlineEmpty }}</p>
          <button type="button" class="btn btn-sm" :disabled="savingOutline" @click="saveChapterOutline">
            {{ savingOutline ? tm.novel.saving : tm.novel.saveChapterOutline }}
          </button>
        </div>
        <div class="side-block">
          <div class="field-label-row">
            <label class="field-label">{{ tm.novel.generatePrompt }}</label>
            <FieldHelp :text="tm.novel.writingBriefHelp" />
          </div>
          <div class="keywords-row">
            <input
              v-model="briefKeywords"
              class="input"
              :placeholder="tm.novel.writingBriefKeywordsPlaceholder"
              @keydown.enter.prevent="generateWritingBrief"
            />
            <button
              type="button"
              class="btn btn-sm btn-primary keywords-gen-btn"
              :disabled="generatingBrief || !briefKeywords.trim() || !canGenerate"
              @click="generateWritingBrief"
            >
              {{ generatingBrief ? tm.novel.generatingWritingBrief : tm.novel.generateWritingBrief }}
            </button>
          </div>
          <textarea v-model="generatePrompt" class="input side-textarea" rows="4" :placeholder="tm.novel.generatePromptPlaceholder" />
          <button type="button" class="btn btn-sm" :disabled="savingBrief" @click="saveWritingBrief">
            {{ savingBrief ? tm.novel.saving : tm.novel.saveWritingBrief }}
          </button>
        </div>
        <div class="side-block">
          <div class="field-label-row">
            <label class="field-label">{{ tm.novel.targetChapterChars }}</label>
            <FieldHelp :text="tm.novel.targetChapterCharsHelp" />
          </div>
          <input v-model.number="targetChapterChars" class="input" type="number" min="500" max="20000" step="100" @change="saveLengthSettings" />
        </div>
        <div class="side-block">
          <div class="field-label-row">
            <label class="field-label">{{ tm.novel.continueSegmentChars }}</label>
            <FieldHelp :text="tm.novel.continueSegmentCharsHelp" />
          </div>
          <input v-model.number="continueSegmentChars" class="input" type="number" min="200" max="8000" step="100" @change="saveLengthSettings" />
        </div>
        <div class="side-block">
          <div class="field-label-row">
            <label class="field-label">{{ tm.novel.contextChars }}</label>
            <FieldHelp :text="tm.novel.contextCharsHelp" />
          </div>
          <input v-model.number="contextChars" class="input" type="number" min="512" max="12000" step="256" @change="saveLengthSettings" />
        </div>
        <div class="side-block mode-block">
          <div class="field-label-row">
            <label class="field-label">{{ tm.novel.generationMode }}</label>
            <FieldHelp :text="tm.novel.generationModeHelp" />
          </div>
          <div class="mode-tabs">
            <button
              type="button"
              :class="['mode-tab', { active: generationMode === 'stream' }]"
              :disabled="chapterBusy"
              @click="setGenerationMode('stream')"
            >{{ tm.novel.generationModeStream }}</button>
            <button
              type="button"
              :class="['mode-tab', { active: generationMode === 'batch' }]"
              :disabled="chapterBusy"
              @click="setGenerationMode('batch')"
            >{{ tm.novel.generationModeBatch }}</button>
          </div>
        </div>
        <div class="side-actions">
          <p v-if="!canGenerate" class="side-hint credits-hint">{{ tm.credits.noCreditsCannotGenerate }}</p>
          <button class="btn btn-primary" :disabled="chapterBusy || !canGenerate" @click="enqueueContinueWrite">
            {{ continuing ? tm.novel.continuing : tm.novel.continueWrite }}
          </button>
          <button class="btn" :disabled="chapterBusy || !canGenerate" @click="enqueueAiRewrite">
            {{ rewriting ? tm.novel.rewriting : tm.novel.rewriteChapter }}
          </button>
          <button class="btn btn-primary" :disabled="chapterBusy || !canGenerate" @click="enqueueFullGeneration">
            {{ generating ? tm.novel.generating : tm.novel.generateFull }}
          </button>
          <button class="btn" :disabled="chapterBusy || !canGenerate || !chapterBody.trim()" @click="enqueueChapterHumanize">
            {{ humanizing ? tm.novel.humanizingChapter : tm.novel.humanizeChapter }}
          </button>
        </div>
        <div v-if="continuityCheck" class="side-block continuity-check-block" :class="{ 'is-failed': !continuityCheck.passed }">
          <div class="field-label-row">
            <label class="field-label">{{ tm.novel.continuityCheckTitle }}</label>
          </div>
          <p class="continuity-check-status">
            {{ continuityCheck.passed
              ? tx(tm.novel.continuityCheckPassed, { score: continuityCheck.score })
              : tx(tm.novel.continuityCheckFailed, { score: continuityCheck.score }) }}
          </p>
          <p v-if="continuityCheck.reason || continuityCheck.summary" class="continuity-check-summary">
            {{ tm.novel.continuityCheckSummary }}：{{ continuityCheck.reason || continuityCheck.summary }}
          </p>
          <ul v-if="continuityFailDimensions.length" class="continuity-issue-list">
            <li v-for="(dim, idx) in continuityFailDimensions" :key="'dim-' + idx" class="continuity-issue-item">
              <div class="continuity-issue-head">
                <span class="continuity-issue-badge model">{{ tm.novel.continuityCheckLayerModel }}</span>
                <span class="continuity-issue-label">{{ dim.dimension }}</span>
              </div>
              <p class="continuity-issue-msg">{{ dim.reason }}<template v-if="dim.excerpt">（摘录「{{ dim.excerpt }}」）</template></p>
            </li>
          </ul>
          <details v-if="continuityCheck.dimensions?.length" class="continuity-dim-details">
            <summary>{{ tm.novel.continuityCheckDimensions }}（{{ continuityCheck.dimensions.length }}）</summary>
            <ul class="continuity-dim-list">
              <li
                v-for="(dim, idx) in continuityCheck.dimensions"
                :key="'all-dim-' + idx"
                class="continuity-dim-item"
                :class="'status-' + dim.status"
              >
                <span class="continuity-dim-status">{{ dim.status }}</span>
                <strong>{{ dim.dimension }}</strong>
                <span>{{ dim.reason }}</span>
              </li>
            </ul>
          </details>
          <ul v-if="continuityBlockingItems.length" class="continuity-issue-list">
            <li v-for="(item, idx) in continuityBlockingItems" :key="idx" class="continuity-issue-item">
              <div class="continuity-issue-head">
                <span class="continuity-issue-badge" :class="item.layer">
                  {{ item.layer === 'hard' ? tm.novel.continuityCheckLayerHard : tm.novel.continuityCheckLayerModel }}
                </span>
                <span class="continuity-issue-label">{{ item.label }}</span>
              </div>
              <code class="continuity-issue-rule">{{ tm.novel.continuityCheckRuleCode }}: {{ item.rule }}</code>
              <p class="continuity-issue-msg">{{ item.message }}</p>
            </li>
          </ul>
        </div>
        <div class="side-block state-card-block">
          <div class="field-label-row">
            <label class="field-label">{{ tm.novel.stateCardTitle }}</label>
            <button
              type="button"
              class="btn btn-sm"
              :disabled="stateCardBusy"
              @click="toggleStateCardDetail"
            >
              {{ stateCardDetailOpen ? tm.novel.stateCardHide : tm.novel.stateCardView }}
            </button>
          </div>
          <p v-if="stateCardInvalidIssues" class="continuity-check-summary is-warn">
            {{ tx(tm.novel.stateCardInvalidHint, { issues: stateCardInvalidIssues }) }}
          </p>
          <p v-else-if="stateCardStale" class="continuity-check-summary">{{ tm.novel.stateCardStaleHint }}</p>
          <p v-else-if="stateCardSummaryLine" class="continuity-check-summary">{{ stateCardSummaryLine }}</p>
          <dl v-if="stateCardDetailOpen" class="state-card-detail">
            <template v-if="stateCardDetail">
              <div class="state-card-row">
                <dt>{{ tm.novel.stateCardFieldTimeline }}</dt>
                <dd>{{ stateCardDetail.timeline }}</dd>
              </div>
              <div class="state-card-row">
                <dt>{{ tm.novel.stateCardFieldPlace }}</dt>
                <dd>{{ stateCardDetail.place }}</dd>
              </div>
              <div class="state-card-row">
                <dt>{{ tm.novel.stateCardFieldScene }}</dt>
                <dd>{{ stateCardDetail.scene }}</dd>
              </div>
              <div class="state-card-row">
                <dt>{{ tm.novel.stateCardFieldCast }}</dt>
                <dd>{{ stateCardDetail.cast }}</dd>
              </div>
              <div class="state-card-row">
                <dt>{{ tm.novel.stateCardFieldLastEvent }}</dt>
                <dd>{{ stateCardDetail.progress?.last_event }}</dd>
              </div>
              <div v-if="stateCardDetail.progress?.open_threads" class="state-card-row">
                <dt>{{ tm.novel.stateCardFieldOpen }}</dt>
                <dd>{{ stateCardDetail.progress.open_threads }}</dd>
              </div>
              <div v-if="stateCardDetail.progress?.closed_beats" class="state-card-row">
                <dt>{{ tm.novel.stateCardFieldClosed }}</dt>
                <dd>{{ stateCardDetail.progress.closed_beats }}</dd>
              </div>
              <div class="state-card-row">
                <dt>{{ tm.novel.stateCardFieldProps }}</dt>
                <dd>{{ stateCardDetail.props }}</dd>
              </div>
              <div v-if="stateCardDetail.summary_line" class="state-card-row">
                <dt>{{ tm.novel.stateCardFieldSummary }}</dt>
                <dd>{{ stateCardDetail.summary_line }}</dd>
              </div>
              <div class="state-card-row">
                <dt>{{ tm.novel.stateCardFieldStatus }}</dt>
                <dd>
                  {{ stateCardDetail.validation_status || 'unchecked' }}
                  <span v-if="stateCardCatalystLabel"> · {{ stateCardCatalystLabel }}</span>
                </dd>
              </div>
              <div v-if="stateCardDetail.updated_at" class="state-card-row">
                <dt>{{ tm.novel.stateCardFieldUpdated }}</dt>
                <dd>{{ formatStateCardTime(stateCardDetail.updated_at) }}</dd>
              </div>
            </template>
            <p v-else class="continuity-check-summary">{{ tm.novel.stateCardEmpty }}</p>
          </dl>
          <div class="action-row">
            <button
              class="btn"
              type="button"
              :disabled="chapterBusy || stateCardBusy || !canGenerate"
              @click="rebuildCurrentStateCard"
            >
              {{ stateCardBusy ? tm.novel.stateCardRebuilding : tm.novel.stateCardRebuildChapter }}
            </button>
            <button
              class="btn"
              type="button"
              :disabled="chapterBusy || stateCardBusy || !canGenerate"
              @click="validateCurrentStateCard"
            >
              {{ tm.novel.stateCardValidateChapter }}
            </button>
            <button
              class="btn"
              type="button"
              :disabled="chapterBusy || stateCardBusy || !canGenerate"
              @click="rebuildAllStateCards"
            >
              {{ tm.novel.stateCardRebuildAll }}
            </button>
            <button
              class="btn"
              type="button"
              :disabled="chapterBusy || stateCardBusy || !canGenerate"
              @click="validateAllStateCards"
            >
              {{ tm.novel.stateCardValidateAll }}
            </button>
          </div>
        </div>
      </aside>

      <main class="editor card">
        <div class="editor-head">
          <span class="field-label">{{ tm.novel.editorTitle }}</span>
        </div>
        <div class="editor-body">
          <textarea
            ref="editorRef"
            :value="chapterBody"
            class="editor-textarea"
            :placeholder="tm.novel.editorPlaceholder"
            @input="onEditorInput"
          />
          <div v-if="streamWaiting || (chapterBusy && streamStatusText)" class="stream-waiting">{{ streamStatusText || tm.novel.streamWaiting }}</div>
          <div class="editor-foot">
            <span v-if="zhuqueHumanize" class="editor-zhuque-summary">
              {{ tx(tm.novel.aiDetectZhuqueInline, {
                human: formatZhuquePercent(zhuqueHumanize.labels_ratio.human),
                ai: formatZhuquePercent(zhuqueHumanize.labels_ratio.ai),
                suspected: formatZhuquePercent(zhuqueHumanize.labels_ratio.suspected_ai),
              }) }}
              <template v-if="zhuqueHumanize.remaining_count">
                · {{ tx(tm.novel.aiDetectZhuqueInlineRemaining, { n: zhuqueHumanize.remaining_count }) }}
              </template>
            </span>
            <span class="editor-word-count">{{ tx(tm.novel.chapterWordCount, { n: formatNovelWords(charCount) }) }}</span>
          </div>
        </div>
      </main>
    </div>

    <div v-if="aiDetectSheetOpen" class="overlay ai-detect-overlay" @click.self="aiDetectSheetOpen = false">
      <div class="modal card ai-detect-modal">
        <div class="modal-header">
          <div class="modal-header-row">
            <div class="modal-header-text">
              <h2 class="modal-title">{{ tm.novel.aiDetectTitle }}</h2>
            </div>
            <button type="button" class="modal-close-btn" :aria-label="tm.common.closeAria" @click="aiDetectSheetOpen = false">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
                <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
              </svg>
            </button>
          </div>
        </div>
        <div class="ai-detect-body-wrap">
          <div v-if="aiProbeRunning" class="ai-detect-loading-overlay">
            {{ tx(tm.novel.aiDetectAnalyzing, { n: formatNovelWords(charCount) }) }}
          </div>
          <div v-if="aiDetectionResult" class="ai-detect-body" :class="{ 'is-busy': aiProbeRunning }">
          <div v-if="aiDetectionResult.perplexity != null" class="ai-detect-metrics">
            <div class="ai-detect-metric">
              <span class="ai-detect-metric-label">{{ tm.novel.aiDetectPerplexity }}</span>
              <span class="ai-detect-metric-value">{{ aiDetectionResult.perplexity }}</span>
            </div>
            <div v-if="aiDetectionResult.analyzed_tokens" class="ai-detect-metric">
              <span class="ai-detect-metric-label">{{ tm.novel.aiDetectAnalyzedTokens }}</span>
              <span class="ai-detect-metric-value">{{ aiDetectionResult.analyzed_tokens }}</span>
            </div>
          </div>
          <div class="ai-detect-score" :class="aiVerdictClass">
            <p class="ai-detect-score-label">{{ tm.novel.aiDetectProbability }}</p>
            <p class="ai-detect-score-value">{{ aiDetectionResult.probability }}%</p>
            <p class="ai-detect-verdict">{{ aiVerdictLabel }}</p>
            <p class="ai-detect-confidence">{{ aiConfidenceLabel }}</p>
          </div>
          <div v-if="zhuqueHumanize" class="ai-detect-zhuque">
            <p class="ai-detect-method">{{ tm.novel.aiDetectZhuqueTitle }}</p>
            <div class="ai-detect-metrics">
              <div class="ai-detect-metric">
                <span class="ai-detect-metric-label">{{ tm.aiDetectHub.zhuqueLabelHuman }}</span>
                <span class="ai-detect-metric-value">{{ formatZhuquePercent(zhuqueHumanize.labels_ratio.human) }}</span>
              </div>
              <div class="ai-detect-metric">
                <span class="ai-detect-metric-label">{{ tm.aiDetectHub.zhuqueLabelAi }}</span>
                <span class="ai-detect-metric-value">{{ formatZhuquePercent(zhuqueHumanize.labels_ratio.ai) }}</span>
              </div>
              <div class="ai-detect-metric">
                <span class="ai-detect-metric-label">{{ tm.aiDetectHub.zhuqueLabelSuspected }}</span>
                <span class="ai-detect-metric-value">{{ formatZhuquePercent(zhuqueHumanize.labels_ratio.suspected_ai) }}</span>
              </div>
            </div>
            <p class="ai-detect-method">
              {{ tx(tm.novel.aiDetectZhuqueRisk, {
                ratio: formatZhuquePercent(zhuqueHumanize.ratio_confidence),
                softmax: formatZhuquePercent(zhuqueHumanize.softmax_confidence),
              }) }}
            </p>
            <p v-if="zhuqueHumanize.remaining_count" class="ai-detect-stale">
              {{ tx(tm.novel.aiDetectZhuqueRemaining, { n: zhuqueHumanize.remaining_count }) }}
            </p>
            <p v-else class="ai-detect-humanize">{{ tm.novel.aiDetectZhuqueAllHuman }}</p>
            <ul v-if="zhuqueHumanize.remaining?.length" class="ai-segment-list">
              <li
                v-for="item in zhuqueHumanize.remaining"
                :key="item.index"
                class="ai-segment-item"
                :class="item.label === 'ai' ? 'band-ai' : 'band-suspected'"
              >
                <div class="ai-segment-head">
                  <span>#{{ item.index }} · {{ item.label === 'ai' ? tm.aiDetectHub.zhuqueSegAi : tm.aiDetectHub.zhuqueSegSuspected }}</span>
                  <span>{{ formatZhuquePercent(item.conf) }}</span>
                </div>
                <p v-if="item.text" class="ai-segment-text">{{ item.text }}</p>
              </li>
            </ul>
          </div>
          <p v-if="aiDetectionResult.needs_review" class="ai-detect-stale">{{ tm.aiDetectHub.needsReviewBanner }}</p>
          <p v-if="aiCoverageChipText" class="ai-detect-coverage-chip">{{ aiCoverageChipText }}</p>
          <p v-if="aiDetectionResult.is_stale" class="ai-detect-stale">{{ tm.novel.aiDetectStale }}</p>
          <p v-if="aiDetectionResult.detected_at" class="ai-detect-time">
            {{ tx(tm.novel.aiDetectLastAt, { time: formatDetectTime(aiDetectionResult.detected_at) }) }}
            <template v-if="aiDetectionResult.elapsed_ms != null">
              · {{ tx(tm.novel.aiDetectElapsed, { ms: aiDetectionResult.elapsed_ms }) }}
            </template>
          </p>
          <p v-if="aiDetectionResult.method" class="ai-detect-method">
            {{ aiDetectionMethodLabel(aiDetectionResult.method) }}
          </p>
          <p v-if="aiDetectionResult.platform_window" class="ai-detect-method">
            {{ tx(tm.novel.aiDetectPlatformWindow, {
              window: aiDetectionResult.platform_window.window_chars || 240,
              ai: aiDetectionResult.platform_window.ai_score,
              human: aiDetectionResult.platform_window.human_score ?? Math.round((100 - aiDetectionResult.platform_window.ai_score) * 100) / 100,
            }) }}
          </p>
          <p
            v-if="aiDetectionResult.humanize_attempts != null || aiDetectionResult.humanize_warning"
            class="ai-detect-humanize"
            :class="{ 'is-warn': aiDetectionResult.humanize_passed === false }"
          >
            <template v-if="aiDetectionResult.humanize_attempts != null">
              {{ tx(tm.novel.aiDetectHumanizeAttempts, {
                n: aiDetectionResult.humanize_attempts,
                target: aiDetectionResult.humanize_target ?? 39,
              }) }}
              ·
              {{ aiDetectionResult.humanize_passed
                ? tm.novel.aiDetectHumanizePassed
                : tm.novel.aiDetectHumanizeFailed }}
            </template>
            <span v-if="aiDetectionResult.humanize_warning">
              {{ aiDetectionResult.humanize_warning }}
            </span>
          </p>
          <p v-if="aiDetectionResult.ai_detect_warning" class="ai-detect-disclaimer">
            {{ aiDetectionResult.ai_detect_warning }}
          </p>
          <div v-if="aiHotSegments.length" class="ai-detect-segments">
            <p class="ai-detect-signals-title">
              {{ tm.aiDetectHub.segmentsTitle }}
              <span class="dim">（{{ aiDetectionResult.high_band_count ?? aiHotSegments.length }}）</span>
            </p>
            <ul class="ai-segment-list">
              <li
                v-for="seg in aiHotSegments"
                :key="seg.index"
                class="ai-segment-item"
                :class="`band-${seg.band}`"
              >
                <div class="ai-segment-head">
                  <span>#{{ seg.index + 1 }} · {{ aiSegmentBandLabel(seg.band) }}</span>
                  <span>{{ Math.round((seg.aigc ?? 0) * 100) }}%</span>
                </div>
                <p v-if="seg.text" class="ai-segment-text">{{ seg.text }}</p>
              </li>
            </ul>
          </div>
          <div v-if="aiDetectionResult.signals?.length" class="ai-detect-signals">
            <p class="ai-detect-signals-title">{{ tm.novel.aiDetectSignals }}</p>
            <ul class="ai-signal-list">
              <li v-for="signal in aiDetectionResult.signals" :key="signal.key" class="ai-signal-item">
                <span class="ai-signal-label">{{ aiSignalLabel(signal.key) }}</span>
                <span class="ai-signal-bar-wrap">
                  <span class="ai-signal-bar" :style="{ width: `${Math.round(signal.score * 100)}%` }" />
                </span>
                <span class="ai-signal-pct">{{ Math.round(signal.score * 100) }}%</span>
              </li>
            </ul>
          </div>
          <div v-if="aiDetectionResult.suggestions?.length" class="ai-detect-suggestions">
            <p class="ai-detect-suggestions-title">{{ tm.novel.aiDetectSuggestions }}</p>
            <ul class="ai-suggestion-list">
              <li v-for="(item, idx) in aiDetectionResult.suggestions" :key="idx" class="ai-suggestion-item">
                <div class="ai-suggestion-head">
                  <span v-if="item.char_start != null" class="ai-suggestion-where">
                    {{ aiSuggestionLocation(item) }}
                  </span>
                  <span class="ai-suggestion-signal">{{ aiSignalLabel(item.signal_key) }}</span>
                  <button
                    v-if="item.char_start != null"
                    type="button"
                    class="btn btn-sm ai-suggestion-jump"
                    @click="jumpToSuggestion(item)"
                  >
                    {{ tm.novel.aiDetectJumpTo }}
                  </button>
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
          </div>
          <div v-else-if="!aiProbeRunning" class="ai-detect-loading">{{ tm.novel.aiDetectEmpty }}</div>
        </div>
        <div class="ai-detect-actions">
          <button type="button" class="btn" @click="aiDetectSheetOpen = false">{{ tm.common.close }}</button>
          <button
            type="button"
            class="btn btn-primary"
            :disabled="aiProbeRunning || !chapterBody.trim()"
            @click="probeChapterAi"
          >
            {{ aiProbeRunning ? tm.novel.aiDetecting : tm.novel.aiDetectRerun }}
          </button>
        </div>
      </div>
    </div>

    <div v-if="reviewSheetOpen" class="overlay ai-detect-overlay" @click.self="closeChapterReviewModal">
      <div class="modal card ai-detect-modal chapter-review-modal">
        <div class="modal-header">
          <div class="modal-header-row">
            <div class="modal-header-text">
              <h2 class="modal-title">{{ tm.novel.chapterReviewTitle }}</h2>
              <p class="modal-desc">
                {{ reviewStep === 'pick' ? tm.novel.chapterReviewPickHint : tm.novel.chapterReviewHint }}
              </p>
            </div>
            <button type="button" class="modal-close-btn" :aria-label="tm.common.closeAria" @click="closeChapterReviewModal">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
                <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
              </svg>
            </button>
          </div>
        </div>

        <!-- 步骤 1：选平台 -->
        <template v-if="reviewStep === 'pick'">
          <div class="ai-detect-body-wrap">
            <div class="ai-detect-body">
              <p class="field-label">{{ tm.novel.chapterReviewPlatform }}</p>
              <div class="chapter-review-platform-grid" role="radiogroup" :aria-label="tm.novel.chapterReviewPlatform">
                <button
                  v-for="p in reviewPlatforms"
                  :key="p.id"
                  type="button"
                  class="chapter-review-platform-card"
                  :class="{ active: reviewPlatform === p.id }"
                  role="radio"
                  :aria-checked="reviewPlatform === p.id"
                  @click="reviewPlatform = p.id"
                >
                  <span class="chapter-review-platform-name">{{ p.label }}</span>
                  <span v-if="p.id === 'fanqie'" class="chapter-review-platform-tag">{{ tm.novel.chapterReviewPlatformDefault }}</span>
                </button>
              </div>
              <p v-if="chapterReview" class="side-hint">
                {{ tx(tm.novel.chapterReviewLastHint, {
                  platform: chapterReview.platform_label || chapterReview.platform || '',
                  verdict: chapterReviewVerdictLabel(chapterReview.verdict),
                }) }}
              </p>
            </div>
          </div>
          <div class="ai-detect-actions">
            <button
              v-if="chapterReview"
              type="button"
              class="btn"
              @click="reviewStep = 'result'"
            >{{ tm.novel.chapterReviewViewLast }}</button>
            <button type="button" class="btn" @click="closeChapterReviewModal">{{ tm.common.cancel }}</button>
            <button
              type="button"
              class="btn btn-primary"
              :disabled="!reviewPlatform || !chapterBody.trim() || !canGenerate"
              @click="confirmPlatformAndReview"
            >{{ tm.novel.chapterReviewStart }}</button>
          </div>
        </template>

        <!-- 步骤 2：审稿中 / 结果 -->
        <template v-else>
          <div class="ai-detect-body-wrap">
            <div v-if="reviewRunning" class="ai-detect-loading-overlay">
              {{ tm.novel.chapterReviewAnalyzing }}
            </div>
            <div class="ai-detect-body" :class="{ 'is-busy': reviewRunning }">
              <template v-if="chapterReview">
                <div class="ai-detect-score" :class="chapterReviewScoreClass">
                  <p class="ai-detect-score-label">{{ tm.novel.chapterReviewSummary }}</p>
                  <p class="ai-detect-verdict">{{ chapterReviewVerdictLabel(chapterReview.verdict) }}</p>
                  <p v-if="chapterReview.platform_label" class="ai-detect-confidence">{{ chapterReview.platform_label }}</p>
                </div>
                <p v-if="chapterReview.summary" class="continuity-check-summary">{{ chapterReview.summary }}</p>
                <p v-if="chapterReview.checked_at" class="ai-detect-time">
                  {{ tx(tm.novel.chapterReviewLastAt, { time: formatDetectTime(chapterReview.checked_at) }) }}
                </p>
                <div v-if="chapterReview.findings?.length" class="ai-detect-suggestions">
                  <p class="ai-detect-suggestions-title">
                    {{ tm.novel.chapterReviewFindings }}
                    <span class="dim">（{{ chapterReview.findings.length }}）</span>
                  </p>
                  <ul class="continuity-issue-list">
                    <li v-for="(f, idx) in chapterReview.findings" :key="'rev-' + idx" class="continuity-issue-item">
                      <div class="continuity-issue-head">
                        <span class="continuity-issue-badge" :class="f.severity === 'S1' || f.severity === 'S2' ? 'hard' : 'model'">
                          {{ f.severity }} · {{ f.category }}
                        </span>
                        <span class="continuity-issue-label">{{ f.location || tm.novel.chapterReviewFindings }}</span>
                      </div>
                      <p class="continuity-issue-msg">{{ f.issue }}</p>
                      <p v-if="f.evidence" class="continuity-issue-msg dim">「{{ f.evidence }}」</p>
                      <p v-if="f.fix" class="continuity-issue-msg">{{ tm.novel.chapterReviewFix }}：{{ f.fix }}</p>
                    </li>
                  </ul>
                </div>
                <p v-else-if="!reviewRunning" class="ai-detect-loading">{{ tm.novel.chapterReviewNoFindings }}</p>
              </template>
              <div v-else-if="!reviewRunning" class="ai-detect-loading">{{ tm.novel.chapterReviewIdle }}</div>
            </div>
          </div>
          <div class="ai-detect-actions">
            <button type="button" class="btn" :disabled="reviewRunning" @click="reviewStep = 'pick'">
              {{ tm.novel.chapterReviewChangePlatform }}
            </button>
            <button type="button" class="btn" @click="closeChapterReviewModal">{{ tm.common.close }}</button>
            <button
              type="button"
              class="btn btn-primary"
              :disabled="reviewRunning || !chapterBody.trim() || !canGenerate"
              @click="reviewStep = 'pick'"
            >{{ tm.novel.chapterReviewRerun }}</button>
          </div>
        </template>
      </div>
    </div>
  </div>
</template>

<script setup>
import { toast } from 'vue-sonner'
import FieldHelp from '~/components/field-help.vue'
import { dramaAPI, episodeAPI, novelAPI } from '~/composables/use-api'
import { stripNovelChangeRecord } from '~/common/novel/novelChangeRecord'
import { useCreditsGate } from '~/composables/use-credits-gate'
import { chapterDisplayTitle as resolveChapterTitle } from '~/common/novel/novelChapter'
import { countNovelChars, formatNovelCharCount } from '~/common/novel/novelCharCount'
import { useI18n, tx } from '~/composables/use-i18n'

const { messages: tm, init, lang } = useI18n()
const { canGenerate, guardGenerate } = useCreditsGate()

// ── 路由与章节元数据 ─────────────────────────────────────────
const route = useRoute()
const dramaId = Number(route.params.id)
const chapterNum = computed(() => Number(route.params.chapterNumber))

// ── 章节正文与设定 ───────────────────────────────────────────
const dramaTitle = ref('')
const chapterList = ref([])
const chapterTitle = ref('')
const titleSaved = ref('')
const savingTitle = ref(false)
const activeChapter = ref(null)
const chapterBody = ref('')
const chapterOutline = ref('')
const outlineSource = ref('empty')
const hasBookOutline = ref(false)
const savingOutline = ref(false)
const savingBrief = ref(false)
const briefKeywords = ref('')
const generatingBrief = ref(false)
const generatePrompt = ref('')
const saving = ref(false)
const continuing = ref(false)
const generating = ref(false)
const rewriting = ref(false)
const humanizing = ref(false)
const chapterBusy = computed(() => continuing.value || generating.value || rewriting.value || humanizing.value || reviewRunning.value)
const targetChapterChars = ref(3000)
const continueSegmentChars = ref(800)
const contextChars = ref(4000)
const lastContinuePos = ref(-1)
const editorRef = ref(null)
const GENERATION_MODE_KEY = 'huohuo_novel_generation_mode'
const generationMode = ref('stream')
const streamWaiting = ref(false)
const streamStatusText = ref('')
/** 刷新后从服务端恢复的后台任务类型（'continue' | 'generate' | 'rewrite' | 'humanize'） */
const resumedTaskKind = ref(null)
const editorDirty = ref(false)
let chapterTaskPollTimer = null
let chapterTaskPollChapterId = null
const aiProbeRunning = ref(false)
const aiDetectSheetOpen = ref(false)
const reviewSheetOpen = ref(false)
/** 'pick' 选平台 → 'result' 审稿中/结果 */
const reviewStep = ref('pick')
const savedAiDetection = ref(null)
const aiDetectionResult = ref(null)
const continuityCheck = ref(null)
const chapterReview = ref(null)
const reviewRunning = ref(false)
const reviewPlatform = ref('fanqie')
const reviewPlatforms = ref([
  { id: 'fanqie', label: '番茄小说' },
  { id: 'qidian', label: '起点中文网' },
  { id: 'jinjiang', label: '晋江文学城' },
  { id: 'generic', label: '通用网文' },
])
const stateCardBusy = ref(false)
const stateCardStale = ref(false)
const stateCardSummaryLine = ref('')
const stateCardInvalidIssues = ref('')
const stateCardDetailOpen = ref(false)
const stateCardDetail = ref(null)
const charCount = computed(() => countNovelChars(chapterBody.value))
const stateCardCatalystLabel = computed(() => {
  const done = stateCardDetail.value?.progress?.catalyst_done
  if (done === true) return tm.value.novel.stateCardCatalystDone
  if (done === false) return tm.value.novel.stateCardCatalystPending
  if (done === 'unknown') return tm.value.novel.stateCardCatalystUnknown
  return ''
})

function formatStateCardTime(iso) {
  if (!iso) return ''
  try {
    return new Date(iso).toLocaleString()
  } catch {
    return iso
  }
}

async function loadStateCardDetail() {
  const ch = activeChapter.value
  const chapterId = ch?.id ?? ch?.episode_id
  if (!chapterId) {
    stateCardDetail.value = null
    return
  }
  try {
    const res = await novelAPI.getChapterStateCard(Number(chapterId))
    stateCardDetail.value = res.card || null
    if (res.stale != null) stateCardStale.value = !!res.stale
    if (res.card?.summary_line) stateCardSummaryLine.value = res.card.summary_line
    stateCardInvalidIssues.value = res.card?.validation_status === 'invalid'
      ? (res.card.validation_issues || []).slice(0, 2).join('；')
      : ''
  } catch {
    stateCardDetail.value = null
  }
}

async function toggleStateCardDetail() {
  stateCardDetailOpen.value = !stateCardDetailOpen.value
  if (stateCardDetailOpen.value) await loadStateCardDetail()
}

async function refreshStateCardHint() {
  try {
    const data = await novelAPI.listStateCards(dramaId)
    const n = chapterNum.value
    const row = (data.chapters || []).find(c => c.chapter_number === n)
    stateCardStale.value = !row || row.stale || !row.has_card
    stateCardSummaryLine.value = row?.summary_line || ''
    stateCardInvalidIssues.value = row?.validation_status === 'invalid'
      ? (row.validation_issues || []).slice(0, 2).join('；')
      : ''
    if (stateCardDetailOpen.value) await loadStateCardDetail()
  } catch {
    /* ignore */
  }
}

async function rebuildCurrentStateCard() {
  const ch = activeChapter.value
  const chapterId = ch?.id ?? ch?.episode_id
  if (!chapterId) {
    toast.error(tm.value.novel.stateCardMissingChapter)
    return
  }
  stateCardBusy.value = true
  try {
    const res = await novelAPI.rebuildChapterStateCard(Number(chapterId), {
      text: chapterBody.value,
      force: true,
    })
    toast.success(tx(tm.value.novel.stateCardRebuildOk, { source: res.source || 'ok' }))
    await refreshStateCardHint()
  } catch (err) {
    toast.error(err?.message || tm.value.novel.stateCardRebuilding)
  } finally {
    stateCardBusy.value = false
  }
}

async function rebuildAllStateCards() {
  stateCardBusy.value = true
  try {
    const res = await novelAPI.rebuildAllStateCards(dramaId)
    if (res.mode === 'batch_job') {
      toast.success(tm.value.novel.stateCardRebuildAllJobOk)
    } else {
      toast.success(tx(tm.value.novel.stateCardRebuildAllSyncOk, {
        ok: res.processed ?? 0,
        skip: res.skipped ?? 0,
        fail: res.failed ?? 0,
      }))
    }
    await refreshStateCardHint()
  } catch (err) {
    toast.error(err?.message || tm.value.novel.stateCardRebuilding)
  } finally {
    stateCardBusy.value = false
  }
}

async function validateCurrentStateCard() {
  const ch = activeChapter.value
  const chapterId = ch?.id ?? ch?.episode_id
  if (!chapterId) {
    toast.error(tm.value.novel.stateCardMissingChapter)
    return
  }
  stateCardBusy.value = true
  try {
    const res = await novelAPI.validateChapterStateCard(Number(chapterId), {
      text: chapterBody.value,
      repair: true,
    })
    const cardMeta = res.card && typeof res.card === 'object'
      ? res.card
      : null
    const status = cardMeta?.validation_status || res.validation?.status || 'ok'
    if (status === 'ok') toast.success(tm.value.novel.stateCardValidateOk)
    else toast.success(tx(tm.value.novel.stateCardValidateFixed, { status }))
    await refreshStateCardHint()
  } catch (err) {
    toast.error(err?.message || tm.value.novel.stateCardRebuilding)
  } finally {
    stateCardBusy.value = false
  }
}

async function validateAllStateCards() {
  stateCardBusy.value = true
  try {
    const res = await novelAPI.validateAllStateCards(dramaId)
    if (res.mode === 'batch_job') {
      toast.success(tm.value.novel.stateCardValidateAllJobOk)
    } else {
      toast.success(tx(tm.value.novel.stateCardValidateAllOk, {
        n: res.checked ?? 0,
        bad: res.invalid ?? 0,
        fix: res.repaired ?? 0,
      }))
    }
    await refreshStateCardHint()
  } catch (err) {
    toast.error(err?.message || tm.value.novel.stateCardRebuilding)
  } finally {
    stateCardBusy.value = false
  }
}

// ── AI 检测 / 连贯性展示 ─────────────────────────────────────
const continuityBlockingItems = computed(() => {
  const check = continuityCheck.value
  if (!check) return []
  if (check.blocking_items?.length) return check.blocking_items
  return []
})

const continuityFailDimensions = computed(() => {
  const dims = continuityCheck.value?.dimensions
  if (!Array.isArray(dims)) return []
  return dims.filter(d => d && d.status === 'fail')
})

const aiVerdictClass = computed(() => {
  const v = aiDetectionResult.value?.verdict
  if (v === 'likely_ai') return 'verdict-ai'
  if (v === 'likely_human') return 'verdict-human'
  return 'verdict-mixed'
})

const aiVerdictLabel = computed(() => {
  const v = aiDetectionResult.value?.verdict
  if (v === 'likely_ai') return tm.value.novel.aiDetectVerdictLikelyAi
  if (v === 'likely_human') return tm.value.novel.aiDetectVerdictLikelyHuman
  return tm.value.novel.aiDetectVerdictMixed
})

const aiConfidenceLabel = computed(() => {
  const c = aiDetectionResult.value?.confidence
  if (c === 'low') return tm.value.novel.aiDetectConfidenceLow
  if (c === 'high') return tm.value.novel.aiDetectConfidenceHigh
  return tm.value.novel.aiDetectConfidenceMedium
})

const aiHotSegments = computed(() => {
  const segs = aiDetectionResult.value?.segments
  if (!Array.isArray(segs)) return []
  return segs.filter((s) => s?.band === 'suspected' || s?.band === 'ai')
})

const zhuqueHumanize = computed(() => (
  aiDetectionResult.value?.zhuque_detection
  || savedAiDetection.value?.zhuque_detection
  || null
))

function formatZhuquePercent(v) {
  const n = Number(v)
  if (!Number.isFinite(n)) return '--'
  return `${(n * 100).toFixed(2)}%`
}

const aiCoverageChipText = computed(() => {
  const c = aiDetectionResult.value?.coverage
  if (!c) return ''
  return tx(tm.value.aiDetectHub.coverageChip, {
    scored: c.windows_scored,
    total: c.windows_total,
    chars: c.scored_chars,
  })
})

function aiSegmentBandLabel(band) {
  if (band === 'ai') return tm.value.aiDetectHub.bandAi
  if (band === 'suspected') return tm.value.aiDetectHub.bandSuspected
  return tm.value.aiDetectHub.bandHuman
}

const prevChapterNum = computed(() => {
  const num = chapterNum.value
  const idx = chapterList.value.findIndex(e => (e.episode_number || e.episodeNumber) === num)
  if (idx <= 0) return null
  const prev = chapterList.value[idx - 1]
  return prev.episode_number || prev.episodeNumber
})

const nextChapterNum = computed(() => {
  const num = chapterNum.value
  const idx = chapterList.value.findIndex(e => (e.episode_number || e.episodeNumber) === num)
  if (idx < 0 || idx >= chapterList.value.length - 1) return null
  const next = chapterList.value[idx + 1]
  return next.episode_number || next.episodeNumber
})

function formatNovelWords(n) {
  return formatNovelCharCount(n, lang.value)
}

function onEditorInput(e) {
  chapterBody.value = e.target.value
  editorDirty.value = true
  lastContinuePos.value = -1
  markAiDetectionStale()
}

function markAiDetectionStale() {
  if (savedAiDetection.value && !savedAiDetection.value.is_stale) {
    savedAiDetection.value = { ...savedAiDetection.value, is_stale: true }
  }
}

function setGenerationMode(mode) {
  generationMode.value = mode
  if (import.meta.client) localStorage.setItem(GENERATION_MODE_KEY, mode)
}

// ── 章节后台任务恢复（刷新后保持按钮禁用态）──────────────────
function setChapterTaskBusyFlag(kind, value) {
  if (kind === 'continue') continuing.value = value
  else if (kind === 'generate') generating.value = value
  else if (kind === 'rewrite') rewriting.value = value
  else if (kind === 'humanize') humanizing.value = value
}

function chapterTaskKindLabel(kind) {
  const n = tm.value.novel
  if (kind === 'continue') return n.continuing
  if (kind === 'generate') return n.generating
  if (kind === 'rewrite') return n.rewriting
  if (kind === 'humanize') return n.humanizingChapter
  return n.generating
}

function stopChapterTaskWatch() {
  if (chapterTaskPollTimer) {
    clearTimeout(chapterTaskPollTimer)
    chapterTaskPollTimer = null
  }
  chapterTaskPollChapterId = null
}

function clearResumedChapterTask() {
  if (!resumedTaskKind.value) return
  setChapterTaskBusyFlag(resumedTaskKind.value, false)
  resumedTaskKind.value = null
  streamWaiting.value = false
  streamStatusText.value = ''
}

function scheduleChapterTaskPoll(chapterId) {
  if (chapterTaskPollTimer) clearTimeout(chapterTaskPollTimer)
  chapterTaskPollTimer = setTimeout(() => { void pollChapterTask(chapterId) }, 3000)
}

async function pollChapterTask(chapterId) {
  chapterTaskPollTimer = null
  if (chapterTaskPollChapterId !== chapterId) return
  let active = null
  try {
    const res = await novelAPI.getActiveChapterTask(chapterId)
    active = res?.active || null
  } catch {
    // 网络抖动：继续轮询，避免误判任务已结束
    if (chapterTaskPollChapterId === chapterId) scheduleChapterTaskPoll(chapterId)
    return
  }
  if (chapterTaskPollChapterId !== chapterId) return
  if (active) {
    if (resumedTaskKind.value !== active.kind) {
      const prev = resumedTaskKind.value
      if (prev) setChapterTaskBusyFlag(prev, false)
      resumedTaskKind.value = active.kind
      setChapterTaskBusyFlag(active.kind, true)
    }
    streamWaiting.value = true
    streamStatusText.value = chapterTaskKindLabel(active.kind)
    scheduleChapterTaskPoll(chapterId)
    return
  }
  // 后台任务已结束
  chapterTaskPollChapterId = null
  clearResumedChapterTask()
  if (activeChapter.value?.id !== chapterId) return
  if (!editorDirty.value) {
    try {
      await reloadChapterWorkbench()
      toast.success(tm.value.novel.chapterTaskDone)
    } catch (e) {
      toast.error(e.message)
    }
  } else {
    toast.info(tm.value.novel.chapterTaskDoneEditorDirty)
  }
}

async function syncActiveChapterTask(chapterId) {
  stopChapterTaskWatch()
  clearResumedChapterTask()
  if (!chapterId) return
  let active = null
  try {
    const res = await novelAPI.getActiveChapterTask(chapterId)
    active = res?.active || null
  } catch {
    return
  }
  if (!active) return
  if (activeChapter.value?.id !== chapterId) return
  resumedTaskKind.value = active.kind
  setChapterTaskBusyFlag(active.kind, true)
  streamWaiting.value = true
  streamStatusText.value = chapterTaskKindLabel(active.kind)
  chapterTaskPollChapterId = chapterId
  scheduleChapterTaskPoll(chapterId)
}

// ── 数据加载与持久化 ─────────────────────────────────────────
async function reloadChapterWorkbench() {
  stopChapterTaskWatch()
  clearResumedChapterTask()
  const drama = await dramaAPI.get(dramaId, { include_episodes: false, include_assets: false })
  if ((drama.project_type || drama.projectType) !== 'novel') {
    await navigateTo(`/drama/${dramaId}`)
    return
  }
  dramaTitle.value = drama.title
  const bookOutline = drama.novel_outline || ''
  chapterList.value = await dramaAPI.listAllEpisodes(dramaId)
  const epLite = chapterList.value.find(e => (e.episode_number || e.episodeNumber) === chapterNum.value)
  if (!epLite) {
    toast.error('章节不存在')
    await navigateTo(`/drama/${dramaId}`)
    return
  }
  const ep = await episodeAPI.get(epLite.id)
  activeChapter.value = ep
  chapterBody.value = stripNovelChangeRecord(ep.content || '')
  editorDirty.value = false
  chapterTitle.value = resolveChapterTitle(ep)
  titleSaved.value = chapterTitle.value
  try {
    const [meta, brief] = await Promise.all([
      novelAPI.getMeta(dramaId),
      novelAPI.getChapterBrief(ep.id),
    ])
    contextChars.value = meta.context_chars || 4000
    targetChapterChars.value = meta.target_chapter_chars || 3000
    continueSegmentChars.value = meta.continue_segment_chars || 800
    chapterTitle.value = brief.display_title || resolveChapterTitle(ep)
    titleSaved.value = chapterTitle.value
    chapterOutline.value = brief.chapter_outline
      || epLite.chapter_outline
      || ep.description
      || ''
    outlineSource.value = brief.source || (chapterOutline.value.trim() ? 'book' : 'empty')
    hasBookOutline.value = brief.has_book_outline || !!meta.outline?.trim() || !!bookOutline.trim()
    const savedBrief = (brief.writing_brief || ep.script_content || ep.scriptContent || '').trim()
    generatePrompt.value = savedBrief || chapterOutline.value.trim()
    savedAiDetection.value = brief.ai_detection || null
    // 刷新/切章后同步恢复已保存的检测结果（含朱雀人工/AI/疑似 AI 三档占比），
    // 否则仅 savedAiDetection 有值而 aiDetectionResult 为空，底栏与弹窗的朱雀分值会像「临时值」一样刷新即消失。
    aiDetectionResult.value = savedAiDetection.value ? { ...savedAiDetection.value } : null
    continuityCheck.value = brief.continuity_check || null
    chapterReview.value = brief.chapter_review || null
    if (brief.review_platform) reviewPlatform.value = brief.review_platform
    await refreshStateCardHint()
  } catch {
    chapterOutline.value = epLite.chapter_outline || ep.description || ''
    outlineSource.value = chapterOutline.value.trim() ? 'episode' : 'empty'
    hasBookOutline.value = !!bookOutline.trim()
    generatePrompt.value = chapterOutline.value.trim()
  }
  await syncActiveChapterTask(ep.id)
}

function aiSuggestionLocation(item) {
  return tx(tm.value.novel.aiDetectSuggestionWhere, {
    para: item.paragraph_index ?? 1,
    sent: item.sentence_index ?? 1,
    line: item.line_number ?? 1,
    char: formatNovelWords(item.char_offset ?? 1),
  })
}

function jumpToSuggestion(item) {
  if (item.char_start == null) return
  aiDetectSheetOpen.value = false
  nextTick(() => {
    const el = editorRef.value
    if (!el) return
    const start = item.char_start
    const end = item.char_end != null && item.char_end > start ? item.char_end : start
    el.focus()
    el.setSelectionRange(start, end)
    const lineHeight = 28
    const line = item.line_number ?? chapterBody.value.slice(0, start).split('\n').length
    el.scrollTop = Math.max(0, (line - 4) * lineHeight)
  })
}

function aiSuggestionAdvice(item) {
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
    case 'phrase_repetition': {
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
      if (isHead && item.count) {
        parts.push(tx(n.aiDetectAdvicePerplexitySample, { n: formatNovelWords(item.count) }))
      }
      if (isHead) parts.push(n.aiDetectAdvicePerplexityHead)
      else parts.push(n.aiDetectAdvicePerplexityBody)
      return parts.join(' ')
    }
    default:
      return n.aiDetectAdviceLexical
  }
}

function aiSignalLabel(key) {
  const map = {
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

function formatDetectTime(iso) {
  try {
    return new Date(iso).toLocaleString(lang.value === 'zh-CN' ? 'zh-CN' : 'en-US')
  } catch {
    return iso
  }
}

function openAiDetectModal() {
  if (!chapterBody.value.trim()) {
    toast.error(tm.value.novel.aiDetectEmpty)
    return
  }
  if (savedAiDetection.value) {
    aiDetectionResult.value = { ...savedAiDetection.value }
    aiDetectSheetOpen.value = true
    return
  }
  probeChapterAi()
}

function chapterReviewVerdictLabel(verdict) {
  if (verdict === 'APPROVE') return tm.value.novel.chapterReviewVerdictApprove
  if (verdict === 'REJECT') return tm.value.novel.chapterReviewVerdictReject
  return tm.value.novel.chapterReviewVerdictConcerns
}

function chapterReviewVerdictShort(verdict) {
  if (verdict === 'APPROVE') return tm.value.novel.chapterReviewBadgeApprove
  if (verdict === 'REJECT') return tm.value.novel.chapterReviewBadgeReject
  return tm.value.novel.chapterReviewBadgeConcerns
}

const chapterReviewBadgeClass = computed(() => {
  const v = chapterReview.value?.verdict
  if (v === 'REJECT') return 'verdict-reject'
  if (v === 'CONCERNS') return 'verdict-concerns'
  if (v === 'APPROVE') return 'verdict-approve'
  return ''
})

const chapterReviewScoreClass = computed(() => {
  const v = chapterReview.value?.verdict
  if (v === 'REJECT') return 'verdict-ai'
  if (v === 'CONCERNS') return 'verdict-mixed'
  if (v === 'APPROVE') return 'verdict-human'
  return ''
})

function openChapterReviewModal() {
  if (!chapterBody.value.trim()) {
    toast.error(tm.value.novel.chapterReviewEmpty)
    return
  }
  if (reviewRunning.value) {
    reviewStep.value = 'result'
    reviewSheetOpen.value = true
    return
  }
  reviewStep.value = 'pick'
  reviewSheetOpen.value = true
}

function closeChapterReviewModal() {
  if (reviewRunning.value) return
  reviewSheetOpen.value = false
  reviewStep.value = 'pick'
}

async function persistReviewPlatform() {
  try {
    await novelAPI.saveMeta(dramaId, { review_platform: reviewPlatform.value })
  } catch { /* ignore */ }
}

async function confirmPlatformAndReview() {
  if (!reviewPlatform.value) return
  await persistReviewPlatform()
  await runChapterReview()
}

async function runChapterReview() {
  if (!guardGenerate()) return
  if (!activeChapter.value?.id) return
  if (!chapterBody.value.trim()) {
    toast.error(tm.value.novel.chapterReviewEmpty)
    return
  }
  try {
    reviewSheetOpen.value = true
    reviewStep.value = 'result'
    reviewRunning.value = true
    const result = await novelAPI.reviewChapter(activeChapter.value.id, {
      text: chapterBody.value,
      platform: reviewPlatform.value,
    })
    if (result.platform) reviewPlatform.value = result.platform
    notifyChapterReview(result)
    if (result.verdict === 'APPROVE') {
      toast.success(chapterReviewVerdictLabel(result.verdict))
    }
  } catch (e) {
    toast.error(e.message)
    reviewStep.value = 'pick'
  } finally {
    reviewRunning.value = false
  }
}
async function probeChapterAi() {
  if (!guardGenerate()) return
  if (!activeChapter.value?.id) return
  if (!chapterBody.value.trim()) {
    toast.error(tm.value.novel.aiDetectEmpty)
    return
  }
  try {
    aiProbeRunning.value = true
    aiDetectSheetOpen.value = true
    const result = await novelAPI.detectChapterAi(activeChapter.value.id, {
      text: chapterBody.value,
      genre: 'web_fiction',
      enable_adversarial: false,
    })
    savedAiDetection.value = result
    aiDetectionResult.value = result
  } catch (e) {
    toast.error(e.message)
    if (!aiDetectionResult.value) aiDetectSheetOpen.value = false
  } finally {
    aiProbeRunning.value = false
  }
}

async function saveChapterTitle() {
  if (!activeChapter.value?.id) return
  const next = chapterTitle.value.trim() || `第${chapterNum.value}章`
  if (next === titleSaved.value) return
  try {
    savingTitle.value = true
    await episodeAPI.update(activeChapter.value.id, { title: next })
    activeChapter.value.title = next
    chapterTitle.value = resolveChapterTitle({
      title: next,
      episode_number: chapterNum.value,
      episodeNumber: chapterNum.value,
    })
    titleSaved.value = chapterTitle.value
    toast.success(tm.value.novel.toastChapterTitleSaved)
  } catch (e) {
    toast.error(e.message)
    chapterTitle.value = titleSaved.value
  } finally {
    savingTitle.value = false
  }
}

async function saveChapterOutline() {
  if (!activeChapter.value?.id) return
  const outline = chapterOutline.value.trim()
  const writingBriefEmpty = !generatePrompt.value.trim()
  try {
    savingOutline.value = true
    await episodeAPI.update(activeChapter.value.id, { description: chapterOutline.value })
    outlineSource.value = outline ? 'episode' : outlineSource.value
    if (writingBriefEmpty && outline) {
      generatePrompt.value = outline
      await episodeAPI.update(activeChapter.value.id, { script_content: outline })
    }
    toast.success(tm.value.novel.toastChapterOutlineSaved)
  } catch (e) {
    toast.error(e.message)
  } finally {
    savingOutline.value = false
  }
}

async function saveWritingBrief() {
  if (!activeChapter.value?.id) return
  try {
    savingBrief.value = true
    await episodeAPI.update(activeChapter.value.id, { script_content: generatePrompt.value })
    toast.success(tm.value.novel.toastWritingBriefSaved)
  } catch (e) {
    toast.error(e.message)
  } finally {
    savingBrief.value = false
  }
}

async function generateWritingBrief() {
  if (!guardGenerate()) return
  if (!activeChapter.value?.id) return
  const keywords = briefKeywords.value.trim()
  if (!keywords) return
  try {
    generatingBrief.value = true
    const { writing_brief: brief } = await novelAPI.generateWritingBrief(activeChapter.value.id, { keywords })
    if (brief) generatePrompt.value = brief
  } catch (e) {
    toast.error(e.message)
  } finally {
    generatingBrief.value = false
  }
}

async function persistChapterBody() {
  if (!activeChapter.value?.id) return
  try {
    saving.value = true
    await episodeAPI.update(activeChapter.value.id, { content: chapterBody.value })
    editorDirty.value = false
    // 正文清空后服务端会抹掉变更记录/21维等；同步清本地徽章，避免仍显示旧审校
    if (!chapterBody.value.trim()) {
      continuityCheck.value = null
      savedAiDetection.value = null
      aiDetectionResult.value = null
      chapterReview.value = null
    }
    toast.success(tm.value.novel.toastSaved)
  } catch (e) {
    toast.error(e.message)
  } finally {
    saving.value = false
  }
}

async function copyContent() {
  const content = chapterBody.value
  if (!content.trim()) {
    toast.error(tm.value.novel.copyEmpty)
    return
  }
  try {
    await navigator.clipboard.writeText(content)
    toast.success(tm.value.novel.toastCopied)
  } catch {
    try {
      const el = document.createElement('textarea')
      el.value = content
      el.setAttribute('readonly', '')
      el.style.position = 'fixed'
      el.style.left = '-9999px'
      document.body.appendChild(el)
      el.select()
      document.execCommand('copy')
      document.body.removeChild(el)
      toast.success(tm.value.novel.toastCopied)
    } catch (e) {
      toast.error(e.message || tm.value.novel.copyFailed)
    }
  }
}

async function saveLengthSettings() {
  const ctx = Math.min(12000, Math.max(512, Number(contextChars.value) || 4000))
  const target = Math.min(20000, Math.max(500, Number(targetChapterChars.value) || 3000))
  const segment = Math.min(8000, Math.max(200, Number(continueSegmentChars.value) || 800))
  contextChars.value = ctx
  targetChapterChars.value = target
  continueSegmentChars.value = segment
  try {
    await novelAPI.saveMeta(dramaId, {
      context_chars: ctx,
      target_chapter_chars: target,
      continue_segment_chars: segment,
    })
  } catch { /* ignore */ }
}

async function enqueueContinueWrite() {
  if (!guardGenerate()) return
  if (!activeChapter.value?.id) return
  if (lastContinuePos.value < 0) {
    lastContinuePos.value = chapterBody.value.length
  }
  const baseText = chapterBody.value
  let segment = ''
  try {
    continuing.value = true
    if (generationMode.value === 'stream') {
      streamWaiting.value = true
      streamStatusText.value = '已连接，等待模型输出…'
      await novelAPI.continueChapterStream(
        activeChapter.value.id,
        { text: baseText, length: continueSegmentChars.value },
        (chunk) => {
          streamWaiting.value = false
          streamStatusText.value = ''
          segment += chunk
          chapterBody.value = baseText + stripNovelChangeRecord(segment)
          scrollEditorToBottom()
        },
        () => { streamWaiting.value = true },
        (finalSegment, meta) => {
          if (finalSegment) {
            segment = stripNovelChangeRecord(finalSegment)
            chapterBody.value = baseText + segment
          }
          if (meta?.continuity_check !== undefined) {
            continuityCheck.value = meta.continuity_check
            if (meta.continuity_check && !meta.continuity_check.passed) {
              toast.warning(tx(tm.value.novel.continuityCheckToastFailed, { score: meta.continuity_check.score }))
            }
          }
        },
        (status) => {
          streamWaiting.value = true
          streamStatusText.value = status
        },
      )
    } else {
      const res = await novelAPI.continueChapter(activeChapter.value.id, { text: baseText, length: continueSegmentChars.value })
      segment = stripNovelChangeRecord(res.segment || '')
      if (segment) chapterBody.value = baseText + segment
      if (res.continuity_check !== undefined) {
        continuityCheck.value = res.continuity_check
        if (res.continuity_check && !res.continuity_check.passed) {
          toast.warning(tx(tm.value.novel.continuityCheckToastFailed, { score: res.continuity_check.score }))
        }
      }
    }
    if (segment) await episodeAPI.update(activeChapter.value.id, { content: chapterBody.value })
  } catch (e) {
    toast.error(e.message)
  } finally {
    continuing.value = false
    streamWaiting.value = false
    streamStatusText.value = ''
  }
}

function isSeamFailCompliance(oc) {
  if (!oc || oc.passed !== false) return false
  if (oc.hardReject) return true
  return (oc.reasons || []).some(r =>
    r?.code === 'chapter_seam_cold_open',
  )
}

/** 一致性未通过 / 章缝·大纲硬拒：不覆盖原文、不落库 */
function shouldRevertForFailedAudit(meta, check) {
  if (meta?.hard_reject || meta?.outline_compliance?.hardReject) return true
  if (isSeamFailCompliance(meta?.outline_compliance)) return true
  if (check && check.passed === false) return true
  return false
}

function revertAuditFailToast(kind) {
  const label = kind === 'rewrite' ? '重写' : '生成'
  return `本次${label}未通过一致性审校，未保存；已恢复原文。`
}

function notifyOutlineCompliance(oc) {
  if (!oc || oc.passed !== false) return
  if (oc.hardReject) {
    const tip = (oc.reasons || []).map(r => r.message).filter(Boolean).slice(0, 2).join('；')
    toast.error(tip
      ? `大纲硬拒未落库：${tip}`
      : tx(tm.value.novel.outlineComplianceToastWarn, { attempts: oc.attempts || 0 }))
    return
  }
  const tip = (oc.reasons || []).map(r => r.message).filter(Boolean).slice(0, 2).join('；')
  toast.warning(tip
    ? `大纲边界告警（已修正 ${oc.attempts || 0} 轮，已落库）：${tip}`
    : tx(tm.value.novel.outlineComplianceToastWarn, { attempts: oc.attempts || 0 }))
}

function notifyChapterCraft(craft) {
  if (craft && craft.passed === false) {
    const missingGates = craft.drama_gates
      ? Object.entries(craft.drama_gates)
        .filter(([, g]) => g && g.level === '无')
        .map(([code]) => code)
        .slice(0, 4)
      : []
    const tip = missingGates.length
      ? `；大纲未落地：${missingGates.join('、')}`
      : ''
    toast.warning(tx(tm.value.novel.chapterCraftToastWarn, {
      score: craft.score ?? 0,
      min: craft.min_score ?? 70,
    }) + tip)
  }
  const appeal = craft?.appeal
  if (appeal && appeal.layer === 'appeal') {
    if (appeal.passed === false) {
      toast.warning(tx(tm.value.novel.chapterAppealToastWarn, {
        summary: appeal.summary || '',
      }))
    } else {
      const soft = (appeal.dimensions || []).find(d => d.level === 'soft')
      if (soft?.message) {
        toast.info(tx(tm.value.novel.chapterAppealToastSoft, { tip: soft.message }))
      }
    }
  }
}

function notifyAiHumanize(det, opts = {}) {
  // 生成结束若未带回检测结果（审校降级/去AI味失败），清掉陈旧徽章，勿一直显示上一轮「过短跳过」
  if (!det) {
    if (opts.clearIfMissing) {
      savedAiDetection.value = null
      aiDetectionResult.value = null
    }
    return
  }
  savedAiDetection.value = det
  aiDetectionResult.value = { ...det, is_stale: false }
  if (det.humanize_passed === false) {
    toast.warning(det.humanize_warning || tx(tm.value.novel.aiDetectHumanizeToastWarn, {
      n: det.humanize_attempts ?? 0,
      score: det.probability ?? 0,
      target: det.humanize_target ?? 39,
    }))
  }
}

function notifyChapterReview(rev) {
  if (!rev?.verdict) return
  chapterReview.value = rev
  const platform = rev.platform_label || rev.platform || ''
  const summary = rev.summary || ''
  if (rev.verdict === 'REJECT') {
    toast.error(tx(tm.value.novel.chapterReviewToastReject, { platform, summary }))
  } else if (rev.verdict === 'CONCERNS') {
    toast.warning(tx(tm.value.novel.chapterReviewToastConcerns, { platform, summary }))
  }
}

function aiDetectionMethodLabel(method) {
  if (!method) return ''
  if (String(method).includes('perplexity')) return tm.value.novel.aiDetectMethodPerplexityShort
  if (String(method).includes('statistical') || String(method).includes('fallback')) {
    return tm.value.novel.aiDetectMethodStatisticalShort
  }
  return String(method)
}

/**
 * 生成用写作说明：附带本章大纲硬块，避免他章写作说明串入导致结构跑偏。
 * @param {{ outlineOnly?: boolean }} [opts] 重写时 outlineOnly=true：不传毒 brief（离别叮嘱等），只认大纲
 */
function buildAlignedGeneratePrompt(opts) {
  const brief = generatePrompt.value.trim()
  const outline = chapterOutline.value.trim()
  const marker = '【结构以本章大纲为准'
  if (opts?.outlineOnly && outline) {
    return `${marker} — 开篇不得早于上章末已发生事实；写作说明结构段作废】\n${outline}`
  }
  if (!outline) return brief
  if (!brief) return outline
  if (brief.includes(marker) || brief.includes(outline.slice(0, Math.min(24, outline.length)))) {
    return brief
  }
  return `${brief}\n\n${marker} — 开篇不得早于上章末已发生事实】\n${outline}`
}

/** 章缝硬拒：勿回滚到旧冷开篇正文（避免「还是旧文」假象） */
function isSeamHardReject(err) {
  const m = String(err?.message || err || '')
  return /冷开篇|已拒绝落库|开篇未进入本章大纲/.test(m)
}

/** AI 重写：结合上章上下文，整章重写当前正文 */
async function enqueueAiRewrite() {
  if (!guardGenerate()) return
  if (!activeChapter.value?.id) return
  if (!chapterBody.value.trim()) {
    toast.error(tm.value.novel.rewriteNeedContent)
    return
  }
  // 重写：只传大纲，避免写作说明「离别与叮嘱」等起势种子进服务端
  const prompt = buildAlignedGeneratePrompt({ outlineOnly: true })
  if (!prompt) {
    toast.error(tm.value.novel.chapterOutlineEmpty)
    return
  }
  const existingText = chapterBody.value
  let content = ''
  const bodyBackup = existingText
  try {
    rewriting.value = true
    if (generationMode.value === 'stream') {
      streamWaiting.value = true
      streamStatusText.value = '已连接，正在流式生成…'
      let streamed = ''
      await novelAPI.generateChapterStream(
        activeChapter.value.id,
        {
          prompt,
          text: existingText,
          target_length: targetChapterChars.value,
          rewrite: true,
        },
        (chunk) => {
          streamWaiting.value = false
          // 进度行偶发进 text 块：勿写入正文
          if (/^[?？\uFFFD\s.…]{3,}\d+\s*\/\s*\d+/.test(chunk.trim())
            || /正在(?:大纲|审校|润色|修正|降低|检测)/.test(chunk)
            || (/[?？]{3,}/.test(chunk) && /\d+\s*\/\s*\d+/.test(chunk))) {
            streamStatusText.value = chunk.trim()
            return
          }
          streamed += chunk
          chapterBody.value = stripNovelChangeRecord(streamed)
          scrollEditorToBottom()
        },
        () => { streamWaiting.value = true },
        (finalContent, meta) => {
          streamWaiting.value = false
          streamStatusText.value = ''
          if (meta?.continuity_check !== undefined) {
            continuityCheck.value = meta.continuity_check
          }
          notifyChapterReview(meta?.chapter_review)
          notifyOutlineCompliance(meta?.outline_compliance)
          notifyChapterCraft(meta?.chapter_craft)
          notifyAiHumanize(meta?.ai_detection, { clearIfMissing: true })
          if (shouldRevertForFailedAudit(meta, meta?.continuity_check)) {
            content = ''
            chapterBody.value = bodyBackup
            toast.error(revertAuditFailToast('rewrite'))
          } else if (finalContent) {
            content = stripNovelChangeRecord(finalContent)
            chapterBody.value = content
          }
        },
        (status) => {
          // 润色/审校阶段保留已流式正文，仅更新状态条
          streamStatusText.value = status
          // 勿用「大纲」匹配拍点进度（会把 streamWaiting 又拉回 true，盖住已流出的正文）
          if (/润色|审校|审稿|AI 痕迹|去AI|降低 AI/.test(status)) streamWaiting.value = true
        },
      )
    } else {
      const res = await novelAPI.generateChapter(activeChapter.value.id, {
        prompt,
        text: existingText,
        target_length: targetChapterChars.value,
        rewrite: true,
      })
      const resText = stripNovelChangeRecord(res.content || '')
      if (res.continuity_check !== undefined) {
        continuityCheck.value = res.continuity_check
      }
      notifyChapterReview(res.chapter_review)
      notifyOutlineCompliance(res.outline_compliance)
      notifyChapterCraft(res.chapter_craft)
      notifyAiHumanize(res.ai_detection, { clearIfMissing: true })
      if (shouldRevertForFailedAudit(res, res.continuity_check)) {
        content = ''
        chapterBody.value = bodyBackup
        toast.error(revertAuditFailToast('rewrite'))
      } else if (resText) {
        content = resText
        chapterBody.value = resText
      }
    }
    if (content) {
      lastContinuePos.value = -1
      await episodeAPI.update(activeChapter.value.id, { content: chapterBody.value })
      toast.success(tm.value.novel.toastSaved)
    } else if (!continuityCheck.value && !chapterBody.value.trim()) {
      toast.error('重写未返回正文，请重试')
    }
  } catch (e) {
    if (!isSeamHardReject(e)) {
      chapterBody.value = bodyBackup
    }
    content = ''
    toast.error(e.message)
  } finally {
    rewriting.value = false
    streamWaiting.value = false
    streamStatusText.value = ''
  }
}

async function enqueueChapterHumanize() {
  if (!guardGenerate()) return
  if (!activeChapter.value?.id) return
  if (!chapterBody.value.trim()) {
    toast.error(tm.value.novel.humanizeNeedContent)
    return
  }
  const bodyBackup = chapterBody.value
  try {
    humanizing.value = true
    streamWaiting.value = true
    streamStatusText.value = tm.value.novel.humanizingChapter
    const res = await novelAPI.humanizeChapter(activeChapter.value.id, {
      text: chapterBody.value,
    })
    const next = stripNovelChangeRecord(res.content || '')
    if (next) chapterBody.value = next
    notifyAiHumanize(res.ai_detection, { clearIfMissing: true })
    const zq = res.ai_detection?.zhuque_detection
    if (zq?.labels_ratio) {
      toast.success(tx(tm.value.novel.toastHumanizeDoneWithScores, {
        human: formatZhuquePercent(zq.labels_ratio.human),
        ai: formatZhuquePercent(zq.labels_ratio.ai),
        suspected: formatZhuquePercent(zq.labels_ratio.suspected_ai),
        remaining: zq.remaining_count ?? 0,
      }))
    } else {
      toast.success(tm.value.novel.toastHumanizeDone)
    }
  } catch (e) {
    chapterBody.value = bodyBackup
    toast.error(e.message)
  } finally {
    humanizing.value = false
    streamWaiting.value = false
    streamStatusText.value = ''
  }
}

async function enqueueFullGeneration() {
  if (!guardGenerate()) return
  if (!activeChapter.value?.id) return
  const prompt = buildAlignedGeneratePrompt()
  if (!prompt) {
    toast.error(tm.value.novel.chapterOutlineEmpty)
    return
  }
  const existingText = chapterBody.value
  let content = ''
  const bodyBackup = existingText
  try {
    generating.value = true
    if (generationMode.value === 'stream') {
      streamWaiting.value = true
      streamStatusText.value = '已连接，正在流式生成…'
      let streamed = ''
      await novelAPI.generateChapterStream(
        activeChapter.value.id,
        {
          prompt,
          text: existingText,
          target_length: targetChapterChars.value,
        },
        (chunk) => {
          streamWaiting.value = false
          // 进度行偶发进 text 块：勿写入正文
          if (/^[?？\uFFFD\s.…]{3,}\d+\s*\/\s*\d+/.test(chunk.trim())
            || /正在(?:大纲|审校|润色|修正|降低|检测)/.test(chunk)
            || (/[?？]{3,}/.test(chunk) && /\d+\s*\/\s*\d+/.test(chunk))) {
            streamStatusText.value = chunk.trim()
            return
          }
          streamed += chunk
          chapterBody.value = stripNovelChangeRecord(streamed)
          scrollEditorToBottom()
        },
        () => { streamWaiting.value = true },
        (finalContent, meta) => {
          streamWaiting.value = false
          streamStatusText.value = ''
          if (meta?.continuity_check !== undefined) {
            continuityCheck.value = meta.continuity_check
          }
          notifyChapterReview(meta?.chapter_review)
          notifyOutlineCompliance(meta?.outline_compliance)
          notifyChapterCraft(meta?.chapter_craft)
          notifyAiHumanize(meta?.ai_detection, { clearIfMissing: true })
          if (shouldRevertForFailedAudit(meta, meta?.continuity_check)) {
            content = ''
            chapterBody.value = bodyBackup
            toast.error(revertAuditFailToast('generate'))
          } else if (finalContent) {
            content = stripNovelChangeRecord(finalContent)
            chapterBody.value = content
          }
        },
        (status) => {
          streamStatusText.value = status
          // 勿用「大纲」匹配拍点进度（会把 streamWaiting 又拉回 true，盖住已流出的正文）
          if (/润色|审校|审稿|AI 痕迹|去AI|降低 AI/.test(status)) streamWaiting.value = true
        },
      )
    } else {
      const res = await novelAPI.generateChapter(activeChapter.value.id, {
        prompt,
        text: existingText,
        target_length: targetChapterChars.value,
      })
      const resText = stripNovelChangeRecord(res.content || '')
      if (res.continuity_check !== undefined) {
        continuityCheck.value = res.continuity_check
      }
      notifyChapterReview(res.chapter_review)
      notifyOutlineCompliance(res.outline_compliance)
      notifyChapterCraft(res.chapter_craft)
      notifyAiHumanize(res.ai_detection, { clearIfMissing: true })
      if (shouldRevertForFailedAudit(res, res.continuity_check)) {
        content = ''
        chapterBody.value = bodyBackup
        toast.error(revertAuditFailToast('generate'))
      } else if (resText) {
        content = resText
        chapterBody.value = resText
      }
    }
    if (content) {
      lastContinuePos.value = -1
      await episodeAPI.update(activeChapter.value.id, { content: chapterBody.value })
      toast.success(tm.value.novel.toastSaved)
    } else if (!chapterBody.value.trim()) {
      toast.error('生成未返回正文，请重试')
    }
  } catch (e) {
    if (!isSeamHardReject(e)) {
      chapterBody.value = bodyBackup
    }
    content = ''
    toast.error(e.message)
  } finally {
    generating.value = false
    streamWaiting.value = false
    streamStatusText.value = ''
  }
}

function scrollEditorToBottom() {
  nextTick(() => {
    const el = editorRef.value
    if (el) el.scrollTop = el.scrollHeight
  })
}

async function goPrevChapter() {
  if (!prevChapterNum.value) return
  await navigateTo(`/drama/${dramaId}/chapter/${prevChapterNum.value}`)
}

async function goNextChapter() {
  if (!nextChapterNum.value) return
  await navigateTo(`/drama/${dramaId}/chapter/${nextChapterNum.value}`)
}

watch(() => route.params.chapterNumber, async () => {
  try {
    await reloadChapterWorkbench()
  } catch (e) {
    toast.error(e.message)
  }
})

onBeforeUnmount(() => {
  stopChapterTaskWatch()
})

onMounted(async () => {
  init()
  if (import.meta.client) {
    const saved = localStorage.getItem(GENERATION_MODE_KEY)
    if (saved === 'stream' || saved === 'batch') generationMode.value = saved
  }
  try {
    const plat = await novelAPI.listReviewPlatforms().catch(() => null)
    if (plat?.platforms?.length) reviewPlatforms.value = plat.platforms
    await reloadChapterWorkbench()
  } catch (e) {
    toast.error(e.message)
  }
})
</script>

<style scoped>
.page {
  padding: 24px 32px 32px;
  height: 100%;
  display: flex;
  flex-direction: column;
  gap: 16px;
  animation: fadeUp 0.35s var(--ease-out) both;
}
.page-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 16px;
}
.head-left { display: flex; align-items: flex-start; gap: 12px; min-width: 0; }
.head-info { min-width: 0; }
.page-book {
  margin: 0 0 4px;
  font-size: 12px;
  color: var(--text-3);
  font-weight: 500;
}
.page-title-input {
  display: block;
  font-family: var(--font-display);
  font-size: 22px;
  font-weight: 700;
  line-height: 1.25;
  margin: 0;
  width: 100%;
  max-width: 520px;
  border: none;
  border-bottom: 1px dashed transparent;
  background: transparent;
  color: var(--text-0);
  padding: 0 0 3px;
  transition: border-color 0.15s;
}
.page-title-input::placeholder {
  color: var(--text-3);
  font-weight: 600;
}
.page-title-input:hover:not(:disabled) {
  border-bottom-color: var(--border);
}
.page-title-input:focus {
  outline: none;
  border-bottom-color: var(--accent-text);
}
.page-title-input:disabled {
  opacity: 0.7;
}
.page-sub {
  margin: 4px 0 0;
  font-size: 13px;
  color: var(--text-2);
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.word-badge {
  font-size: 11px;
  padding: 2px 8px;
  border-radius: 99px;
  background: var(--bg-2);
  color: var(--text-3);
  font-family: var(--font-mono);
}
.head-actions { display: flex; gap: 8px; flex-shrink: 0; align-items: center; flex-wrap: wrap; }
.ai-detect-badge.verdict-reject {
  background: color-mix(in srgb, var(--danger, #e55) 18%, transparent);
  color: var(--danger, #c43);
}
.ai-detect-badge.verdict-concerns {
  background: color-mix(in srgb, #d97706 18%, transparent);
  color: #b45309;
}
.ai-detect-badge.verdict-approve {
  background: color-mix(in srgb, #16a34a 18%, transparent);
  color: #15803d;
}
.chapter-review-platform-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
}
.chapter-review-platform-card {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
  padding: 12px 14px;
  border: 1px solid var(--border);
  border-radius: var(--radius, 8px);
  background: var(--bg-1, var(--bg-2));
  color: var(--text-1);
  cursor: pointer;
  text-align: left;
  transition: border-color 0.15s, background 0.15s;
}
.chapter-review-platform-card:hover {
  border-color: color-mix(in srgb, var(--primary, #3b82f6) 45%, var(--border));
}
.chapter-review-platform-card.active {
  border-color: var(--primary, #3b82f6);
  background: color-mix(in srgb, var(--primary, #3b82f6) 8%, var(--bg-1, var(--bg-2)));
}
.chapter-review-platform-name {
  font-size: 14px;
  font-weight: 600;
  color: var(--text-0);
}
.chapter-review-platform-tag {
  font-size: 11px;
  color: var(--primary, #3b82f6);
}
.chapter-review-modal .continuity-issue-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.ai-detect-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.ai-detect-badge {
  font-size: 10px;
  font-weight: 700;
  padding: 1px 6px;
  border-radius: 99px;
  background: rgba(76,125,255,0.12);
  color: var(--accent-text);
  font-family: var(--font-mono);
}
.ai-detect-overlay {
  padding: 20px 16px;
  overflow-y: auto;
  align-items: flex-start;
  justify-content: center;
}
.ai-detect-overlay .ai-detect-modal {
  margin: auto;
}
.ai-detect-modal {
  width: min(520px, calc(100vw - 32px));
  max-height: min(92vh, 920px);
  padding: 28px;
  box-shadow: var(--shadow-elevated);
  animation: fadeUp 0.25s var(--ease-out);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.ai-detect-modal .modal-header {
  flex-shrink: 0;
  margin-bottom: 12px;
}
.ai-detect-modal .modal-header-row {
  display: flex;
  align-items: flex-start;
  gap: 12px;
}
.ai-detect-modal .modal-header-text { flex: 1; min-width: 0; }
.ai-detect-modal .modal-title {
  margin: 0;
  font-family: var(--font-display);
  font-size: 18px;
  font-weight: 700;
}
.ai-detect-modal .modal-desc {
  margin: 6px 0 0;
  font-size: 12px;
  color: var(--text-3);
  line-height: 1.55;
}
.ai-detect-body-wrap {
  position: relative;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  -webkit-overflow-scrolling: touch;
  padding-right: 4px;
}
.ai-detect-loading-overlay {
  position: absolute;
  inset: 0;
  z-index: 2;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  text-align: center;
  font-size: 13px;
  font-weight: 600;
  color: var(--accent-text);
  background: rgba(255, 255, 255, 0.72);
  backdrop-filter: blur(2px);
  border-radius: var(--radius);
}
html[data-theme="dark"] .ai-detect-loading-overlay {
  background: rgba(20, 24, 32, 0.78);
}
.ai-detect-body.is-busy {
  opacity: 0.35;
  pointer-events: none;
}
.ai-detect-metrics {
  display: flex;
  gap: 12px;
  flex-wrap: wrap;
}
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
  color: var(--text-0);
}
.ai-detect-loading {
  padding: 32px 16px;
  text-align: center;
  font-size: 13px;
  color: var(--text-3);
}
.ai-detect-actions {
  flex-shrink: 0;
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  margin-top: 16px;
  padding-top: 16px;
  border-top: 1px solid var(--border);
}
.ai-detect-body { display: flex; flex-direction: column; gap: 16px; }
.ai-detect-score {
  text-align: center;
  padding: 20px 16px;
  border-radius: var(--radius);
  border: 1px solid var(--border);
  background: var(--bg-1, var(--bg-2));
}
.ai-detect-score.verdict-ai {
  border-color: rgba(220, 90, 90, 0.35);
  background: rgba(220, 90, 90, 0.06);
}
.ai-detect-score.verdict-mixed {
  border-color: rgba(200, 150, 50, 0.35);
  background: rgba(200, 150, 50, 0.06);
}
.ai-detect-score.verdict-human {
  border-color: rgba(60, 160, 100, 0.35);
  background: rgba(60, 160, 100, 0.06);
}
.ai-detect-score-label {
  margin: 0;
  font-size: 12px;
  color: var(--text-3);
  font-weight: 600;
}
.ai-detect-score-value {
  margin: 6px 0 4px;
  font-family: var(--font-display);
  font-size: 42px;
  font-weight: 800;
  line-height: 1;
  color: var(--text-0);
}
.ai-detect-verdict {
  margin: 0;
  font-size: 15px;
  font-weight: 700;
  color: var(--text-1);
}
.ai-detect-confidence {
  margin: 6px 0 0;
  font-size: 12px;
  color: var(--text-3);
}
.ai-detect-stale {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: #c97a2e;
  padding: 10px 12px;
  border-radius: var(--radius);
  background: rgba(201, 122, 46, 0.08);
  border: 1px solid rgba(201, 122, 46, 0.2);
}
.ai-detect-coverage-chip {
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
.ai-detect-method {
  margin: 0.35rem 0 0;
  font-size: 0.8rem;
  color: var(--text-muted, #888);
}
.ai-detect-humanize {
  margin: 0.5rem 0 0;
  font-size: 0.85rem;
  color: var(--text-secondary, #666);
  line-height: 1.45;
}
.ai-detect-humanize.is-warn {
  color: var(--danger, #c44);
}
.ai-detect-time {
  margin: 0;
  font-size: 12px;
  color: var(--text-3);
}
.ai-detect-signals-title {
  margin: 0 0 4px;
  font-size: 13px;
  font-weight: 700;
  color: var(--text-1);
}
.ai-detect-disclaimer {
  margin: 0 0 10px;
  font-size: 12px;
  color: var(--text-3);
  line-height: 1.45;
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
.ai-signal-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ai-signal-item {
  display: grid;
  grid-template-columns: 1fr 120px 36px;
  gap: 8px;
  align-items: center;
  font-size: 12px;
}
.ai-signal-label {
  color: var(--text-2);
  line-height: 1.35;
}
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
.ai-detect-suggestions-title {
  margin: 0 0 8px;
  font-size: 13px;
  font-weight: 700;
  color: var(--text-1);
}
.ai-suggestion-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 12px;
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
  align-items: center;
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
.ai-suggestion-signal {
  font-size: 11px;
  color: var(--text-3);
}
.ai-suggestion-jump {
  height: 26px;
  padding: 0 10px;
  font-size: 11px;
}
.ai-suggestion-match {
  margin: 0 0 6px;
  font-size: 12px;
  color: var(--text-2);
}
.ai-suggestion-mark {
  padding: 1px 4px;
  border-radius: 3px;
  background: rgba(220, 90, 90, 0.12);
  color: var(--text-1);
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
  border-radius: 0 var(--radius-sm, 4px) var(--radius-sm, 4px) 0;
}
.chapter-nav-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.back-btn {
  display: flex; align-items: center; gap: 6px;
  padding: 7px 12px; font-size: 13px; font-weight: 500;
  border: 1px solid var(--border); border-radius: var(--radius);
  background: var(--bg-0); color: var(--text-2);
  cursor: pointer;
}
.workspace {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: 300px 1fr;
  gap: 16px;
}
.side {
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 14px;
  overflow-y: auto;
}
.side-block { display: flex; flex-direction: column; gap: 6px; overflow: visible; }
.field-label-row {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.side-block-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.outline-source {
  font-size: 10px;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: 99px;
  background: rgba(76,125,255,0.1);
  color: var(--accent-text);
}
.outline-source.custom {
  background: rgba(120, 90, 200, 0.12);
  color: #6b4fc7;
}
.side-hint {
  margin: 0;
  font-size: 11px;
  line-height: 1.5;
  color: var(--text-3);
}
.credits-hint {
  color: var(--warn, #c97a2e);
}
.btn-sm {
  align-self: flex-start;
  height: 30px;
  padding: 0 12px;
  font-size: 12px;
}
.keywords-row {
  display: flex;
  gap: 8px;
  align-items: stretch;
}
.keywords-row .input {
  flex: 1;
  min-width: 0;
}
.keywords-gen-btn {
  flex-shrink: 0;
  white-space: nowrap;
}
.side-textarea {
  min-height: 100px;
  resize: vertical;
  line-height: 1.55;
  font-family: inherit;
}
.mode-block { margin-top: 4px; }
.mode-tabs {
  display: flex;
  gap: 6px;
}
.mode-tab {
  flex: 1;
  height: 32px;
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
.mode-tab:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.side-actions { display: flex; flex-direction: column; gap: 8px; margin-top: auto; }
.editor {
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-height: 0;
}
.editor-body {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg-0);
  overflow: hidden;
}
.editor-textarea {
  flex: 1;
  min-height: 420px;
  width: 100%;
  border: none;
  border-radius: 0;
  padding: 16px 18px 12px;
  background: transparent;
  color: var(--text-0);
  font-size: 15px;
  line-height: 1.85;
  resize: none;
  font-family: var(--font-body, inherit);
  white-space: pre-wrap;
}
.editor-textarea:focus {
  outline: none;
}
.stream-waiting {
  padding: 8px 14px;
  font-size: 12px;
  color: var(--accent-text);
  background: var(--accent-bg);
  border-top: 1px solid var(--border);
  animation: pulse 1.4s ease-in-out infinite;
}
@keyframes pulse {
  0%, 100% { opacity: 0.65; }
  50% { opacity: 1; }
}
.editor-foot {
  display: flex;
  justify-content: flex-end;
  align-items: center;
  gap: 12px;
  padding: 8px 14px;
  border-top: 1px solid var(--border);
  background: var(--bg-1, var(--bg-2));
  flex-shrink: 0;
}
.editor-zhuque-summary {
  margin-right: auto;
  font-size: 12px;
  color: var(--text-2);
}
.editor-word-count {
  font-size: 12px;
  color: var(--text-3);
  font-family: var(--font-mono);
  letter-spacing: 0.02em;
}
.field-label { font-size: 12px; font-weight: 600; color: var(--text-1); }

.state-card-block .action-row {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.state-card-block .continuity-check-summary.is-warn {
  color: var(--warn, #c97a2e);
}
.state-card-detail {
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--bg-0);
  border: 1px solid var(--border);
  max-height: 280px;
  overflow: auto;
}
.state-card-row {
  display: grid;
  grid-template-columns: 64px 1fr;
  gap: 8px;
  align-items: start;
}
.state-card-row dt {
  margin: 0;
  font-size: 11px;
  font-weight: 600;
  color: var(--text-3);
}
.state-card-row dd {
  margin: 0;
  font-size: 12px;
  line-height: 1.45;
  color: var(--text-1);
  word-break: break-word;
}
.continuity-check-block {
  border: 1px solid var(--border);
  border-radius: var(--radius, 8px);
  padding: 10px 12px;
  background: var(--bg-1, var(--bg-2));
}
.continuity-check-block.is-failed {
  border-color: color-mix(in srgb, var(--danger, #e55) 45%, var(--border));
  background: color-mix(in srgb, var(--danger, #e55) 6%, var(--bg-1, var(--bg-2)));
}
.continuity-check-status {
  margin: 6px 0 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--text-0);
}
.continuity-dim-details {
  margin: 0.4rem 0 0.6rem;
  font-size: 0.78rem;
  color: var(--text-muted, #6b7280);
}
.continuity-dim-details summary {
  cursor: pointer;
  user-select: none;
}
.continuity-dim-list {
  list-style: none;
  margin: 0.35rem 0 0;
  padding: 0;
  max-height: 14rem;
  overflow: auto;
}
.continuity-dim-item {
  display: grid;
  grid-template-columns: 2.2rem 1fr;
  gap: 0.15rem 0.4rem;
  padding: 0.25rem 0;
  border-bottom: 1px solid color-mix(in srgb, var(--border, #e5e7eb) 70%, transparent);
}
.continuity-dim-item strong {
  grid-column: 2;
  font-size: 0.78rem;
}
.continuity-dim-item span:last-child {
  grid-column: 2;
  opacity: 0.9;
}
.continuity-dim-status {
  font-size: 0.68rem;
  text-transform: uppercase;
  opacity: 0.75;
}
.continuity-dim-item.status-fail .continuity-dim-status,
.continuity-dim-item.status-fail strong {
  color: var(--danger, #b42318);
}
.continuity-check-summary {
  margin: 6px 0 0;
  font-size: 12px;
  color: var(--text-2);
  line-height: 1.5;
}
.continuity-issue-list {
  list-style: none;
  margin: 10px 0 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.continuity-issue-item {
  padding-top: 8px;
  border-top: 1px dashed var(--border);
}
.continuity-issue-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-bottom: 4px;
}
.continuity-issue-badge {
  font-size: 10px;
  font-weight: 700;
  padding: 2px 6px;
  border-radius: 4px;
  letter-spacing: 0.04em;
}
.continuity-issue-badge.hard {
  color: var(--danger, #c44);
  background: color-mix(in srgb, var(--danger, #e55) 12%, transparent);
}
.continuity-issue-badge.model {
  color: var(--accent-text, #6af);
  background: color-mix(in srgb, var(--accent-text, #6af) 12%, transparent);
}
.continuity-issue-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-0);
}
.continuity-issue-rule {
  display: block;
  font-size: 10px;
  color: var(--text-3);
  margin-bottom: 4px;
}
.continuity-issue-msg {
  margin: 0;
  font-size: 12px;
  line-height: 1.55;
  color: var(--text-1);
}

@media (max-width: 900px) {
  .workspace { grid-template-columns: 1fr; }
  .side-actions { flex-direction: row; flex-wrap: wrap; }
}
</style>
