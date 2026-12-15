<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  Camera,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  FolderOpen,
  ImagePlus,
  Loader2,
  MessageSquareWarning,
  X,
} from 'lucide-vue-next'
import type {
  FeedbackCategory,
  FeedbackDiagnosticsPreview,
  FeedbackExportResult,
  FeedbackScreenshotInput,
} from '@sailfish/shared-types'
import { toast } from '../composables/useToast'

const MAX_SCREENSHOTS = 3
const MAX_DIMENSION = 1920
const MAX_COMPRESSED_BYTES = 750 * 1024

const emit = defineEmits<{
  close: []
}>()

const { t } = useI18n()

const category = ref<FeedbackCategory>('bug')
const message = ref('')
const contact = ref('')
const includeDiagnostics = ref(true)
const showDiagnosticsPreview = ref(false)
const diagnosticsPreview = ref<FeedbackDiagnosticsPreview | null>(null)
const loadingDiagnostics = ref(false)

const screenshots = ref<FeedbackScreenshotInput[]>([])
const previewImage = ref<string | null>(null)
const capturingScreenshot = ref(false)
const fileInputRef = ref<HTMLInputElement | null>(null)

const submitting = ref(false)
const exporting = ref(false)
const exportResult = ref<FeedbackExportResult | null>(null)
const submittedIssueNumber = ref<number | null>(null)
const numberCopied = ref(false)

const errorMessage = ref<string | null>(null)
const fallbackText = ref<string | null>(null)
const fallbackCopied = ref(false)

const isBusy = computed(() => submitting.value || exporting.value)

const canSubmit = computed(() => {
  return !isBusy.value && (message.value.trim().length > 0 || screenshots.value.length > 0)
})

const exportSizeText = computed(() => {
  const bytes = exportResult.value?.sizeBytes ?? 0
  if (!bytes) return ''
  return bytes >= 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`
})

function estimateDataUrlBytes(dataUrl: string): number {
  const idx = dataUrl.indexOf(',')
  if (idx < 0) return dataUrl.length
  const b64 = dataUrl.slice(idx + 1)
  return Math.floor((b64.length * 3) / 4)
}

function compressImageDataUrl(rawDataUrl: string): Promise<{ dataUrl: string; width: number; height: number }> {
  return new Promise((resolve) => {
    const img = new Image()
    img.onload = () => {
      const origW = img.naturalWidth || img.width
      const origH = img.naturalHeight || img.height
      const scale = Math.min(1, MAX_DIMENSION / Math.max(origW, origH, 1))
      const targetW = Math.max(1, Math.round(origW * scale))
      const targetH = Math.max(1, Math.round(origH * scale))

      // 原图本身就很小且格式受支持时，直接保留无损清晰度
      if (scale === 1 && estimateDataUrlBytes(rawDataUrl) <= MAX_COMPRESSED_BYTES && /^data:image\/(png|jpeg|webp);base64,/.test(rawDataUrl)) {
        resolve({ dataUrl: rawDataUrl, width: origW, height: origH })
        return
      }

      const canvas = document.createElement('canvas')
      canvas.width = targetW
      canvas.height = targetH
      const ctx = canvas.getContext('2d')
      if (!ctx) {
        resolve({ dataUrl: rawDataUrl, width: origW, height: origH })
        return
      }
      ctx.drawImage(img, 0, 0, targetW, targetH)

      let compressed = canvas.toDataURL('image/webp', 0.84)
      if (!compressed.startsWith('data:image/webp') || estimateDataUrlBytes(compressed) > MAX_COMPRESSED_BYTES) {
        compressed = canvas.toDataURL('image/jpeg', 0.8)
      }
      if (estimateDataUrlBytes(compressed) > MAX_COMPRESSED_BYTES) {
        compressed = canvas.toDataURL('image/jpeg', 0.65)
      }
      resolve({ dataUrl: compressed, width: targetW, height: targetH })
    }
    img.onerror = () => {
      resolve({ dataUrl: rawDataUrl, width: 0, height: 0 })
    }
    img.src = rawDataUrl
  })
}

async function appendScreenshot(rawDataUrl: string, name: string) {
  if (screenshots.value.length >= MAX_SCREENSHOTS) {
    toast.error(t('feedback.screenshotLimitReached', { max: MAX_SCREENSHOTS }))
    return
  }
  const { dataUrl, width, height } = await compressImageDataUrl(rawDataUrl)
  screenshots.value.push({ name, dataUrl, width, height })
  errorMessage.value = null
}

function waitTwoFrames(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
  })
}

async function captureScreen() {
  if (capturingScreenshot.value || submitting.value) return
  if (screenshots.value.length >= MAX_SCREENSHOTS) {
    toast.error(t('feedback.screenshotLimitReached', { max: MAX_SCREENSHOTS }))
    return
  }

  const api = window.electronAPI?.screenshot
  if (!api?.captureInteractive) {
    toast.error(t('feedback.screenshotFailed'))
    return
  }

  // 临时隐藏反馈弹窗本身，但保留旗鱼主窗口可见，方便用户直接框选并标注界面问题
  capturingScreenshot.value = true
  await waitTwoFrames()

  try {
    const result = await api.captureInteractive({ hideMainWindow: false })
    if (result.cancelled) return
    if (!result.success || !result.dataUrl) {
      if (result.errorCode === 'permission') {
        const openSettings = api.openPermissionSettings
        if (typeof openSettings === 'function') {
          toast.show(t('feedback.screenshotPermissionDenied'), 'error', 8000, true, {
            action: t('feedback.screenshotOpenSystemSettings'),
            onClick: () => { void openSettings() },
          })
        } else {
          toast.error(t('feedback.screenshotPermissionDenied'))
        }
        return
      }
      toast.error(t('feedback.screenshotFailed'))
      return
    }

    const stamp = new Date().toISOString().replace(/[:.TZ-]/g, '').slice(0, 14)
    await appendScreenshot(result.dataUrl, `feedback-${stamp}.png`)
  } finally {
    capturingScreenshot.value = false
  }
}

function triggerFileUpload() {
  if (screenshots.value.length >= MAX_SCREENSHOTS) {
    toast.error(t('feedback.screenshotLimitReached', { max: MAX_SCREENSHOTS }))
    return
  }
  fileInputRef.value?.click()
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(new Error('read failed'))
    reader.readAsDataURL(file)
  })
}

async function onFileSelected(event: Event) {
  const input = event.target as HTMLInputElement
  const files = Array.from(input.files ?? [])
  input.value = ''
  for (const file of files) {
    if (!file.type.startsWith('image/')) continue
    if (screenshots.value.length >= MAX_SCREENSHOTS) break
    try {
      const dataUrl = await readFileAsDataUrl(file)
      await appendScreenshot(dataUrl, file.name || 'image.png')
    } catch {
      /* 忽略单个损坏文件 */
    }
  }
}

async function onPaste(event: ClipboardEvent) {
  if (submittedIssueNumber.value !== null || capturingScreenshot.value) return
  const items = Array.from(event.clipboardData?.items ?? [])
  const imageItems = items.filter((item) => item.type.startsWith('image/'))
  if (imageItems.length === 0) return

  event.preventDefault()
  for (const item of imageItems) {
    if (screenshots.value.length >= MAX_SCREENSHOTS) {
      toast.error(t('feedback.screenshotLimitReached', { max: MAX_SCREENSHOTS }))
      break
    }
    const file = item.getAsFile()
    if (!file) continue
    try {
      const dataUrl = await readFileAsDataUrl(file)
      await appendScreenshot(dataUrl, file.name || `paste-${Date.now()}.png`)
    } catch {
      /* ignore */
    }
  }
}

function removeScreenshot(index: number) {
  screenshots.value.splice(index, 1)
}

async function submitFeedback() {
  if (isBusy.value) return
  if (!message.value.trim() && screenshots.value.length === 0) {
    errorMessage.value = t('feedback.emptyError')
    return
  }

  submitting.value = true
  errorMessage.value = null
  fallbackText.value = null
  exportResult.value = null

  try {
    const result = await window.electronAPI.feedback.submit({
      category: category.value,
      message: message.value,
      contact: contact.value || undefined,
      includeDiagnostics: includeDiagnostics.value,
      screenshots: screenshots.value.map((s) => ({
        name: s.name,
        dataUrl: s.dataUrl,
        width: s.width,
        height: s.height,
      })),
    })

    if (result.success && typeof result.issueNumber === 'number') {
      submittedIssueNumber.value = result.issueNumber
      return
    }

    errorMessage.value = result.error || t('feedback.screenshotFailed')
    fallbackText.value = result.fallbackText ?? null
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : String(err)
  } finally {
    submitting.value = false
  }
}

async function exportOfflinePackage() {
  if (isBusy.value) return
  if (!message.value.trim() && screenshots.value.length === 0) {
    errorMessage.value = t('feedback.emptyError')
    return
  }

  exporting.value = true
  errorMessage.value = null
  exportResult.value = null

  try {
    const result = await window.electronAPI.feedback.exportOfflinePackage({
      category: category.value,
      message: message.value,
      contact: contact.value || undefined,
      includeDiagnostics: includeDiagnostics.value,
      screenshots: screenshots.value.map((s) => ({
        name: s.name,
        dataUrl: s.dataUrl,
        width: s.width,
        height: s.height,
      })),
    })

    if (result.canceled) return
    if (result.success && result.filePath) {
      exportResult.value = result
      return
    }
    errorMessage.value = result.error || t('feedback.screenshotFailed')
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : String(err)
  } finally {
    exporting.value = false
  }
}

function revealExportedPackage() {
  const filePath = exportResult.value?.filePath
  if (filePath) void window.electronAPI.feedback.revealFile(filePath)
}

async function copyFallbackText() {
  if (!fallbackText.value) return
  try {
    await navigator.clipboard.writeText(fallbackText.value)
    fallbackCopied.value = true
    setTimeout(() => { fallbackCopied.value = false }, 2000)
  } catch {
    /* ignore */
  }
}

async function copyIssueNumber() {
  if (submittedIssueNumber.value === null) return
  try {
    await navigator.clipboard.writeText(`#${submittedIssueNumber.value}`)
    numberCopied.value = true
    setTimeout(() => { numberCopied.value = false }, 2000)
  } catch {
    /* ignore */
  }
}

function onKeydown(event: KeyboardEvent) {
  if (capturingScreenshot.value) return
  if (event.key === 'Escape') {
    if (previewImage.value) {
      previewImage.value = null
      return
    }
    if (!isBusy.value) {
      emit('close')
    }
    return
  }
  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && submittedIssueNumber.value === null) {
    event.preventDefault()
    void submitFeedback()
  }
}

async function toggleDiagnosticsPreview() {
  showDiagnosticsPreview.value = !showDiagnosticsPreview.value
  if (!showDiagnosticsPreview.value || diagnosticsPreview.value || loadingDiagnostics.value) {
    return
  }
  loadingDiagnostics.value = true
  try {
    diagnosticsPreview.value = await window.electronAPI.feedback.getDiagnosticsPreview()
  } catch {
    diagnosticsPreview.value = null
  } finally {
    loadingDiagnostics.value = false
  }
}

onMounted(() => {
  window.addEventListener('keydown', onKeydown)
  window.addEventListener('paste', onPaste)
})

onUnmounted(() => {
  window.removeEventListener('keydown', onKeydown)
  window.removeEventListener('paste', onPaste)
})
</script>

<template>
  <div
    v-show="!capturingScreenshot"
    class="feedback-backdrop"
    role="dialog"
    aria-modal="true"
    :aria-label="t('feedback.title')"
    @click.self="!isBusy && emit('close')"
  >
    <div class="feedback-modal">
      <header class="feedback-header">
        <div class="feedback-title-row">
          <MessageSquareWarning :size="16" class="feedback-title-icon" />
          <h2 class="feedback-title">{{ t('feedback.title') }}</h2>
        </div>
        <button
          type="button"
          class="feedback-close-btn"
          :disabled="submitting"
          :aria-label="t('common.close')"
          @click="emit('close')"
        >
          <X :size="16" />
        </button>
      </header>

      <!-- 提交成功态 -->
      <template v-if="submittedIssueNumber !== null">
        <div class="feedback-body feedback-success">
          <CheckCircle2 :size="36" class="feedback-success-icon" />
          <div class="feedback-success-title">{{ t('feedback.successTitle') }}</div>
          <p class="feedback-success-desc">{{ t('feedback.successDesc') }}</p>
          <div class="feedback-issue-badge">
            <span class="feedback-issue-label">{{ t('feedback.issueNumberLabel') }}</span>
            <code class="feedback-issue-num">#{{ submittedIssueNumber }}</code>
            <button type="button" class="feedback-inline-btn" @click="copyIssueNumber">
              <Check v-if="numberCopied" :size="13" />
              <Copy v-else :size="13" />
              <span>{{ numberCopied ? t('feedback.numberCopied') : t('feedback.copyNumber') }}</span>
            </button>
          </div>
        </div>
        <footer class="feedback-footer">
          <div class="feedback-footer-actions">
            <button type="button" class="fb-btn fb-btn--primary" @click="emit('close')">
              {{ t('feedback.done') }}
            </button>
          </div>
        </footer>
      </template>

      <!-- 填写表单态 -->
      <template v-else>
        <div class="feedback-body">
          <!-- 类型分段 -->
          <div class="feedback-segment" role="tablist">
            <button
              type="button"
              role="tab"
              class="feedback-segment-item"
              :class="{ active: category === 'bug' }"
              :aria-selected="category === 'bug'"
              @click="category = 'bug'"
            >
              {{ t('feedback.categoryBug') }}
            </button>
            <button
              type="button"
              role="tab"
              class="feedback-segment-item"
              :class="{ active: category === 'suggestion' }"
              :aria-selected="category === 'suggestion'"
              @click="category = 'suggestion'"
            >
              {{ t('feedback.categorySuggestion') }}
            </button>
          </div>

          <!-- 问题描述 -->
          <div class="feedback-field">
            <label class="feedback-label" for="feedback-message">{{ t('feedback.messageLabel') }}</label>
            <textarea
              id="feedback-message"
              v-model="message"
              class="feedback-textarea"
              rows="4"
              :placeholder="t('feedback.messagePlaceholder')"
              :disabled="submitting"
            />
          </div>

          <!-- 截图与标注 -->
          <div class="feedback-field">
            <div class="feedback-label-row">
              <span class="feedback-label">{{ t('feedback.screenshotsLabel') }}</span>
              <span class="feedback-meta">
                {{ t('feedback.screenshotsCount', { count: screenshots.length, max: MAX_SCREENSHOTS }) }}
              </span>
            </div>

            <div class="feedback-capture-actions">
              <button
                type="button"
                class="fb-btn fb-btn--secondary"
                :disabled="submitting || screenshots.length >= MAX_SCREENSHOTS"
                @click="captureScreen"
              >
                <Camera :size="15" />
                <span>{{ t('feedback.captureBtn') }}</span>
              </button>
              <button
                type="button"
                class="fb-btn fb-btn--ghost"
                :disabled="submitting || screenshots.length >= MAX_SCREENSHOTS"
                @click="triggerFileUpload"
              >
                <ImagePlus :size="15" />
                <span>{{ t('feedback.uploadBtn') }}</span>
              </button>
              <input
                ref="fileInputRef"
                type="file"
                accept="image/png,image/jpeg,image/webp"
                multiple
                class="feedback-file-input"
                @change="onFileSelected"
              />
            </div>

            <p class="feedback-hint">{{ t('feedback.screenshotHint') }}</p>

            <div v-if="screenshots.length > 0" class="feedback-thumbs">
              <div v-for="(shot, idx) in screenshots" :key="`${shot.name}-${idx}`" class="feedback-thumb-card">
                <button
                  type="button"
                  class="feedback-thumb-preview-btn"
                  :title="t('feedback.previewScreenshot')"
                  @click="previewImage = shot.dataUrl"
                >
                  <img :src="shot.dataUrl" :alt="shot.name" class="feedback-thumb-img" />
                </button>
                <button
                  type="button"
                  class="feedback-thumb-remove"
                  :title="t('feedback.removeScreenshot')"
                  :disabled="submitting"
                  @click="removeScreenshot(idx)"
                >
                  <X :size="12" />
                </button>
              </div>
            </div>
          </div>

          <!-- 联系方式 -->
          <div class="feedback-field">
            <div class="feedback-label-row">
              <label class="feedback-label" for="feedback-contact">{{ t('feedback.contactLabel') }}</label>
              <span class="feedback-meta">{{ t('feedback.contactOptional') }}</span>
            </div>
            <input
              id="feedback-contact"
              v-model="contact"
              type="text"
              class="feedback-input"
              :placeholder="t('feedback.contactPlaceholder')"
              :disabled="submitting"
            />
          </div>

          <!-- 脱敏诊断摘要 -->
          <div class="feedback-diag-box">
            <div class="feedback-diag-row">
              <label class="feedback-checkbox-label">
                <input v-model="includeDiagnostics" type="checkbox" :disabled="submitting" />
                <span>{{ t('feedback.includeDiagnostics') }}</span>
              </label>
              <button
                type="button"
                class="feedback-inline-btn"
                @click="toggleDiagnosticsPreview"
              >
                <ChevronDown v-if="showDiagnosticsPreview" :size="14" />
                <ChevronRight v-else :size="14" />
                <span>{{ showDiagnosticsPreview ? t('feedback.hideDiagnostics') : t('feedback.showDiagnostics') }}</span>
              </button>
            </div>
            <p class="feedback-diag-note">{{ t('feedback.diagnosticsPrivacyNote') }}</p>

            <div v-if="showDiagnosticsPreview" class="feedback-diag-preview">
              <div v-if="loadingDiagnostics" class="feedback-diag-loading">
                {{ t('feedback.loadingDiagnostics') }}
              </div>
              <pre v-else-if="diagnosticsPreview?.summaryText" class="feedback-diag-code">{{ diagnosticsPreview.summaryText }}</pre>
              <div v-else class="feedback-diag-loading">
                {{ t('feedback.diagnosticsUnavailable') }}
              </div>
            </div>
          </div>

          <!-- 离线导出成功提示 -->
          <div v-if="exportResult?.success" class="feedback-export-banner" role="status">
            <span class="feedback-export-text">
              {{ t('feedback.exportSuccessTitle', { size: exportSizeText }) }}
            </span>
            <button
              type="button"
              class="feedback-inline-btn feedback-export-reveal"
              @click="revealExportedPackage"
            >
              <FolderOpen :size="13" />
              <span>{{ t('feedback.revealPackage') }}</span>
            </button>
          </div>

          <!-- 错误提示与兜底操作 -->
          <div v-if="errorMessage" class="feedback-error-banner" role="alert">
            <span class="feedback-error-text">{{ errorMessage }}</span>
            <div class="feedback-error-actions">
              <button
                type="button"
                class="feedback-inline-btn feedback-error-copy"
                :disabled="isBusy"
                @click="exportOfflinePackage"
              >
                <Download :size="13" />
                <span>{{ t('feedback.exportOffline') }}</span>
              </button>
              <button
                v-if="fallbackText"
                type="button"
                class="feedback-inline-btn feedback-error-copy"
                @click="copyFallbackText"
              >
                <Check v-if="fallbackCopied" :size="13" />
                <Copy v-else :size="13" />
                <span>{{ fallbackCopied ? t('feedback.fallbackCopied') : t('feedback.copyFallback') }}</span>
              </button>
            </div>
          </div>
        </div>

        <footer class="feedback-footer">
          <button
            type="button"
            class="fb-btn fb-btn--secondary"
            :disabled="!canSubmit"
            :title="t('feedback.exportOfflineHint')"
            @click="exportOfflinePackage"
          >
            <Loader2 v-if="exporting" :size="14" class="feedback-spin" />
            <Download v-else :size="14" />
            <span>{{ exporting ? t('feedback.exportingOffline') : t('feedback.exportOffline') }}</span>
          </button>
          <div class="feedback-footer-actions">
            <button type="button" class="fb-btn fb-btn--secondary" :disabled="isBusy" @click="emit('close')">
              {{ t('feedback.cancel') }}
            </button>
            <button type="button" class="fb-btn fb-btn--primary" :disabled="!canSubmit" @click="submitFeedback">
              <Loader2 v-if="submitting" :size="14" class="feedback-spin" />
              <span>{{ submitting ? t('feedback.submitting') : t('feedback.submit') }}</span>
            </button>
          </div>
        </footer>
      </template>
    </div>

    <!-- 截图大图预览 -->
    <div v-if="previewImage" class="feedback-lightbox" @click.self="previewImage = null">
      <button type="button" class="feedback-lightbox-close" @click="previewImage = null">
        <X :size="18" />
      </button>
      <img :src="previewImage" alt="" class="feedback-lightbox-img" />
    </div>
  </div>
</template>

<style scoped>
.feedback-backdrop {
  position: fixed;
  inset: 0;
  z-index: 1200;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.56);
  animation: feedback-fade-in 0.12s ease-out;
}

.feedback-modal {
  width: 520px;
  max-width: calc(100vw - 32px);
  max-height: calc(100vh - 48px);
  display: flex;
  flex-direction: column;
  background: var(--bg-secondary);
  border: 1px solid var(--border-color);
  border-radius: 12px;
  box-shadow: var(--shadow-xl, 0 20px 40px rgba(0, 0, 0, 0.3));
  color: var(--text-primary);
  overflow: hidden;
  animation: feedback-pop-in 0.12s ease-out;
}

.feedback-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 14px 18px;
  border-bottom: 1px solid var(--border-color);
  flex-shrink: 0;
}

.feedback-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.feedback-title-icon {
  color: var(--accent-primary);
}

.feedback-title {
  margin: 0;
  font-size: var(--fs-title, 15px);
  font-weight: 600;
  color: var(--text-primary);
}

.feedback-close-btn {
  width: 28px;
  height: 28px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: var(--radius-sm, 6px);
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
}

.feedback-close-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.feedback-close-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.feedback-body {
  padding: 16px 18px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 14px;
  font-size: var(--fs-body, 13px);
  line-height: 1.55;
}

.feedback-segment {
  display: inline-flex;
  align-self: flex-start;
  padding: 2px;
  border-radius: var(--radius-sm, 6px);
  background: var(--bg-tertiary);
  border: 1px solid var(--border-color);
  gap: 2px;
}

.feedback-segment-item {
  border: none;
  border-radius: 4px;
  padding: 5px 12px;
  font-size: var(--fs-desc, 12px);
  font-weight: 500;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
}

.feedback-segment-item:hover {
  color: var(--text-primary);
}

.feedback-segment-item.active {
  background: var(--bg-surface);
  color: var(--text-primary);
  font-weight: 600;
}

.feedback-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.feedback-label-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.feedback-label {
  font-size: var(--fs-label, 13px);
  font-weight: 500;
  color: var(--text-primary);
}

.feedback-meta {
  font-size: var(--fs-meta, 11px);
  color: var(--text-muted);
}

.feedback-textarea,
.feedback-input {
  width: 100%;
  box-sizing: border-box;
  background: var(--bg-tertiary);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm, 6px);
  color: var(--text-primary);
  font-family: inherit;
  font-size: var(--fs-body, 13px);
  padding: 8px 10px;
  outline: none;
}

.feedback-textarea {
  resize: vertical;
  min-height: 84px;
  line-height: 1.5;
}

.feedback-textarea::placeholder,
.feedback-input::placeholder {
  color: var(--text-muted);
}

.feedback-textarea:focus,
.feedback-input:focus {
  border-color: var(--accent-primary);
}

.feedback-capture-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.feedback-file-input {
  display: none;
}

.feedback-hint {
  margin: 0;
  font-size: var(--fs-desc, 12px);
  color: var(--text-secondary);
}

.feedback-thumbs {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 2px;
}

.feedback-thumb-card {
  position: relative;
  width: 112px;
  height: 76px;
  border-radius: var(--radius-sm, 6px);
  border: 1px solid var(--border-color);
  background: var(--bg-tertiary);
  overflow: hidden;
}

.feedback-thumb-preview-btn {
  width: 100%;
  height: 100%;
  padding: 0;
  border: none;
  background: transparent;
  cursor: zoom-in;
  display: block;
}

.feedback-thumb-img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.feedback-thumb-remove {
  position: absolute;
  top: 4px;
  right: 4px;
  width: 20px;
  height: 20px;
  border: none;
  border-radius: 999px;
  background: rgba(0, 0, 0, 0.65);
  color: #fff;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}

.feedback-thumb-remove:hover:not(:disabled) {
  background: rgba(0, 0, 0, 0.85);
}

.feedback-diag-box {
  padding: 10px 12px;
  border-radius: var(--radius-md, 10px);
  background: var(--bg-surface);
  border: 1px solid var(--border-color);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.feedback-diag-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.feedback-checkbox-label {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: var(--fs-label, 13px);
  font-weight: 500;
  color: var(--text-primary);
  cursor: pointer;
}

.feedback-diag-note {
  margin: 0;
  font-size: var(--fs-desc, 12px);
  color: var(--text-secondary);
}

.feedback-diag-preview {
  margin-top: 4px;
  border-radius: var(--radius-sm, 6px);
  background: var(--bg-tertiary);
  border: 1px solid var(--border-color);
  max-height: 150px;
  overflow: auto;
  padding: 8px 10px;
}

.feedback-diag-code {
  margin: 0;
  font-size: 11px;
  line-height: 1.45;
  white-space: pre-wrap;
  word-break: break-all;
  color: var(--text-secondary);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

.feedback-diag-loading {
  font-size: var(--fs-desc, 12px);
  color: var(--text-secondary);
}

.feedback-export-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 12px;
  border-radius: var(--radius-sm, 6px);
  background: rgba(var(--color-success-rgb), 0.1);
  border: 1px solid rgba(var(--color-success-rgb), 0.25);
  color: var(--color-success);
  font-size: var(--fs-desc, 12px);
}

.feedback-export-text {
  flex: 1;
}

.feedback-export-reveal {
  flex-shrink: 0;
  color: var(--color-success);
}

.feedback-error-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 12px;
  border-radius: var(--radius-sm, 6px);
  background: rgba(var(--color-error-rgb), 0.1);
  border: 1px solid rgba(var(--color-error-rgb), 0.25);
  color: var(--color-error);
  font-size: var(--fs-desc, 12px);
}

.feedback-error-text {
  flex: 1;
}

.feedback-error-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.feedback-error-copy {
  flex-shrink: 0;
  color: var(--color-error);
}

.feedback-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 12px 18px;
  border-top: 1px solid var(--border-color);
  flex-shrink: 0;
}

.feedback-shortcut-hint {
  font-size: var(--fs-meta, 11px);
  color: var(--text-muted);
}

.feedback-footer-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
}

.fb-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 32px;
  padding: 0 12px;
  border-radius: var(--radius-sm, 6px);
  font-size: var(--fs-body, 13px);
  font-weight: 500;
  cursor: pointer;
  border: 1px solid transparent;
  transition: background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease;
}

.fb-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.fb-btn--primary {
  background: var(--accent-primary);
  color: var(--accent-contrast);
}

.fb-btn--primary:hover:not(:disabled) {
  background: var(--accent-secondary, var(--accent-primary));
}

.fb-btn--secondary {
  background: var(--bg-surface);
  border-color: var(--border-color);
  color: var(--text-primary);
}

.fb-btn--secondary:hover:not(:disabled) {
  background: var(--bg-hover);
}

.fb-btn--ghost {
  background: transparent;
  color: var(--text-secondary);
}

.fb-btn--ghost:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.feedback-inline-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  border: none;
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--fs-desc, 12px);
  cursor: pointer;
  padding: 2px 6px;
  border-radius: 4px;
}

.feedback-inline-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.feedback-success {
  align-items: center;
  text-align: center;
  padding: 28px 24px;
  gap: 10px;
}

.feedback-success-icon {
  color: var(--color-success);
}

.feedback-success-title {
  font-size: var(--fs-title, 15px);
  font-weight: 600;
  color: var(--text-primary);
}

.feedback-success-desc {
  margin: 0;
  font-size: var(--fs-body, 13px);
  color: var(--text-secondary);
}

.feedback-issue-badge {
  margin-top: 6px;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 6px 12px;
  border-radius: var(--radius-sm, 6px);
  background: var(--bg-surface);
  border: 1px solid var(--border-color);
}

.feedback-issue-label {
  font-size: var(--fs-desc, 12px);
  color: var(--text-secondary);
}

.feedback-issue-num {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary);
}

.feedback-spin {
  animation: feedback-spin 0.9s linear infinite;
}

.feedback-lightbox {
  position: fixed;
  inset: 0;
  z-index: 1300;
  background: rgba(0, 0, 0, 0.8);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
}

.feedback-lightbox-img {
  max-width: 100%;
  max-height: 100%;
  border-radius: 8px;
  box-shadow: 0 20px 50px rgba(0, 0, 0, 0.5);
}

.feedback-lightbox-close {
  position: absolute;
  top: 16px;
  right: 16px;
  width: 34px;
  height: 34px;
  border: none;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.15);
  color: #fff;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}

.feedback-lightbox-close:hover {
  background: rgba(255, 255, 255, 0.25);
}

@keyframes feedback-fade-in {
  from { opacity: 0; }
  to { opacity: 1; }
}

@keyframes feedback-pop-in {
  from { opacity: 0; transform: scale(0.97); }
  to { opacity: 1; transform: scale(1); }
}

@keyframes feedback-spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}
</style>
