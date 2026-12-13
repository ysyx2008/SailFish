<script setup lang="ts">
import { ref, computed, inject, onMounted, onBeforeUnmount, nextTick, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Plus, X } from 'lucide-vue-next'
import FileAttachmentChip from './FileAttachmentChip.vue'
import ComposerAddMenu from './ComposerAddMenu.vue'
import { useImageUpload, SUPPORTED_IMAGE_TYPES } from '../composables/useImageUpload'
import { planComposerPaste, ingestComposerAttachments } from '../composables/useComposerPaste'
import { useFileDropTarget } from '../composables/useFileDropTarget'
import { useScreenshotCapture } from '../composables/useScreenshotCapture'
import { useConfigStore } from '../stores/config'
import type { AttachmentInfo } from '@shared/types'

const props = defineProps<{
  initialText: string
  initialImages?: string[]
  initialAttachments?: AttachmentInfo[]
  submitting?: boolean
  formatFileSize: (bytes: number) => string
  openImagePreview?: (url: string) => void
}>()

const emit = defineEmits<{
  cancel: []
  submit: [payload: {
    message: string
    images: string[]
    attachments: AttachmentInfo[]
  }]
}>()

const { t } = useI18n()
const configStore = useConfigStore()
const openAppSettings = inject<((tab?: string, section?: string) => void) | null>('openAppSettings', null)

const text = ref(props.initialText)
// 保留的历史图片（可能为 sft-local://history-image/... 或 data:）
const retainedImages = ref<string[]>([...(props.initialImages ?? [])])
const attachments = ref<AttachmentInfo[]>((props.initialAttachments ?? []).map(a => ({ ...a })))
const rootRef = ref<HTMLElement | null>(null)
const textareaRef = ref<HTMLTextAreaElement | null>(null)
const addBtnEl = ref<HTMLElement | null>(null)
const addMenuOpen = ref(false)
const addMenuByKeyboard = ref(false)
const isParsingDocs = ref(false)
let submittedSuccessfully = false

// 编辑期间新增的图片（粘贴 / 拖放 / 选择文件 / 截图），复用完整压缩与落盘管道
const {
  pendingImages: newImages,
  isProcessingImage,
  handleDroppedImages,
  addImageDataUrl,
  removeImage: removeNewImage,
  discardImages: discardNewImages,
  ensurePendingImagePaths,
  getImageDataUrls,
  getImageAttachments,
} = useImageUpload()

const isAttaching = computed(() => isProcessingImage.value || isParsingDocs.value)

const addEditorScreenshot = async (image: {
  dataUrl: string
  name: string
  width?: number
  height?: number
  filePath?: string
}) => {
  const added = await addImageDataUrl(image.dataUrl, image.name, image.width ?? 0, image.height ?? 0, image.filePath)
  if (!added) return
  void nextTick(() => textareaRef.value?.focus())
}

const { captureScreenshot } = useScreenshotCapture(addEditorScreenshot, {
  isActive: () => !props.submitting,
  getShortcut: () => configStore.keyboardShortcuts.captureScreenshot,
})

const ingestDocumentFiles = async (files: FileList | File[]) => {
  const fileInfos: Array<{ name: string; path: string; size: number; mimeType?: string }> = []
  for (const file of Array.from(files)) {
    if (SUPPORTED_IMAGE_TYPES.includes(file.type)) continue
    let filePath: string | undefined
    try {
      filePath = window.electronAPI?.fileUtils?.getPathForFile(file)
    } catch {
      filePath = (file as File & { path?: string }).path
    }
    if (!filePath) continue
    fileInfos.push({
      name: file.name,
      path: filePath,
      size: file.size,
      mimeType: file.type || undefined,
    })
  }
  if (fileInfos.length === 0) return

  isParsingDocs.value = true
  try {
    const documentAPI = (window.electronAPI as { document?: typeof window.electronAPI.document })?.document
    if (documentAPI?.parseMultiple) {
      const parsedDocs = await documentAPI.parseMultiple(fileInfos)
      for (const doc of parsedDocs) {
        const exists = attachments.value.some(
          a => (doc.filePath && a.filePath === doc.filePath) || (!doc.filePath && a.filename === doc.filename)
        )
        if (exists) continue
        attachments.value.push({
          filename: doc.filename,
          filePath: doc.filePath,
          fileSize: doc.fileSize,
          fileType: doc.fileType,
          totalPages: doc.totalPages || doc.pageCount,
          previewPages: doc.images?.length,
        })
      }
    } else {
      for (const info of fileInfos) {
        if (attachments.value.some(a => a.filePath === info.path)) continue
        attachments.value.push({
          filename: info.name,
          filePath: info.path,
          fileSize: info.size,
          fileType: 'other',
        })
      }
    }
  } catch (err) {
    console.warn('[InlineMessageEditor] 解析附件失败:', err)
  } finally {
    isParsingDocs.value = false
  }
}

const ingestEditorFiles = async (files: FileList | File[]) => {
  if (props.submitting) return
  await ingestComposerAttachments(files, {
    ingestImages: handleDroppedImages,
    ingestDocuments: ingestDocumentFiles,
  })
}

const {
  isDragOver,
  handleDragEnter,
  handleDragOver,
  handleDragLeave,
  handleDrop,
} = useFileDropTarget(ingestEditorFiles)

const handlePaste = async (event: ClipboardEvent) => {
  if (props.submitting) return
  const plan = planComposerPaste(event)
  if (plan.kind === 'default') return
  event.preventDefault()
  await ingestEditorFiles(plan.files)
}

const selectAttachment = () => {
  if (props.submitting) return
  const input = document.createElement('input')
  input.type = 'file'
  input.multiple = true
  input.accept = ''
  input.onchange = async () => {
    if (!input.files || input.files.length === 0) return
    await ingestEditorFiles(input.files)
  }
  input.click()
}

const onAddButtonClick = (e: MouseEvent) => {
  addMenuByKeyboard.value = e.detail === 0
  addMenuOpen.value = !addMenuOpen.value
}

const closeAddMenu = () => {
  addMenuOpen.value = false
}

const onAddMenuAttach = () => {
  closeAddMenu()
  selectAttachment()
}

const onAddMenuScreenshot = () => {
  closeAddMenu()
  captureScreenshot()
}

const onAddMenuScreenshotHideWindow = () => {
  closeAddMenu()
  captureScreenshot({ hideMainWindow: true })
}

const onAddMenuScreenshotSettings = () => {
  closeAddMenu()
  openAppSettings?.('shortcuts')
}

watch(isAttaching, (attaching) => {
  if (attaching) closeAddMenu()
})

const isDirty = computed(() => {
  if (text.value !== props.initialText) return true
  if (newImages.value.length > 0) return true
  const origImages = props.initialImages ?? []
  if (retainedImages.value.length !== origImages.length) return true
  if (retainedImages.value.some((url, i) => url !== origImages[i])) return true
  const origAttachments = props.initialAttachments ?? []
  if (attachments.value.length !== origAttachments.length) return true
  if (attachments.value.some((a, i) => a.filename !== origAttachments[i]?.filename || a.filePath !== origAttachments[i]?.filePath)) return true
  return false
})

const TELEPORT_POPUP_SELECTOR = [
  '.composer-add-menu',
  '.composer-add-submenu',
  '.ai-profile-select-menu',
  '.ai-profile-select-submenu',
  '.confirm-overlay',
  '.modal-overlay',
  '[role="menu"]',
  '[role="listbox"]',
  '[role="dialog"]',
].join(', ')

const handleDocumentPointerDown = (e: PointerEvent) => {
  if (props.submitting || isAttaching.value || addMenuOpen.value) return
  if (isDirty.value) return
  const target = e.target as HTMLElement | null
  if (!target) return
  if (rootRef.value?.contains(target)) return
  if (target.closest?.(TELEPORT_POPUP_SELECTOR)) return
  emit('cancel')
}

const totalImageCount = computed(() => retainedImages.value.length + newImages.value.length)

const canSubmit = computed(() => {
  if (props.submitting || isAttaching.value) return false
  return text.value.trim().length > 0 || totalImageCount.value > 0 || attachments.value.length > 0
})

const resizeTextarea = () => {
  const el = textareaRef.value
  if (!el) return
  el.style.height = 'auto'
  el.style.height = `${Math.min(Math.max(el.scrollHeight, 44), 260)}px`
}

watch(text, () => {
  void nextTick(resizeTextarea)
})

onMounted(() => {
  document.addEventListener('pointerdown', handleDocumentPointerDown, true)
  void nextTick(() => {
    resizeTextarea()
    const el = textareaRef.value
    if (el) {
      el.focus()
      const len = el.value.length
      el.setSelectionRange(len, len)
    }
  })
})

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', handleDocumentPointerDown, true)
  if (!submittedSuccessfully) {
    discardNewImages()
  }
})

const removeRetainedImage = (idx: number) => {
  if (props.submitting) return
  retainedImages.value.splice(idx, 1)
}

const removeAttachment = (idx: number) => {
  if (props.submitting) return
  const removed = attachments.value[idx]
  attachments.value.splice(idx, 1)
  // 若正文中存在对应的内联附件占位标记，同步移除，避免重发残留空壳
  if (removed?.filename) {
    const zhToken = `[附件：${removed.filename}]`
    const enToken = `[Attachment: ${removed.filename}]`
    text.value = text.value.replace(zhToken, '').replace(enToken, '')
  }
}

const handlePreviewImage = (url: string) => {
  if (!url) return
  props.openImagePreview?.(url)
}

const handleCancel = () => {
  if (props.submitting) return
  discardNewImages()
  emit('cancel')
}

const handleSubmit = async () => {
  if (!canSubmit.value) return
  await ensurePendingImagePaths()
  const newImageUrls = getImageDataUrls()
  const newImageAttachments = getImageAttachments()
  const mergedAttachments = attachments.value.map(a => ({ ...a }))
  for (const imgAtt of newImageAttachments) {
    const exists = mergedAttachments.some(
      a => (imgAtt.filePath && a.filePath === imgAtt.filePath) || a.filename === imgAtt.filename
    )
    if (!exists) mergedAttachments.push(imgAtt)
  }
  submittedSuccessfully = true
  emit('submit', {
    message: text.value,
    images: [...retainedImages.value, ...newImageUrls],
    attachments: mergedAttachments,
  })
}

const handleKeydown = (e: KeyboardEvent) => {
  if (e.isComposing || e.keyCode === 229) return
  if (e.key === 'Escape') {
    e.preventDefault()
    e.stopPropagation()
    if (addMenuOpen.value) {
      closeAddMenu()
      return
    }
    handleCancel()
    return
  }
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault()
    void handleSubmit()
  }
}
</script>

<template>
  <div
    ref="rootRef"
    class="inline-msg-editor"
    :class="{ 'is-drag-over': isDragOver }"
    @click.stop
    @dragenter.stop="handleDragEnter"
    @dragover.stop="handleDragOver"
    @dragleave.stop="handleDragLeave"
    @drop.stop="handleDrop"
  >
    <div v-if="totalImageCount > 0" class="inline-msg-images">
      <div v-for="(imgUrl, idx) in retainedImages" :key="`ret-${idx}`" class="inline-msg-image-item">
        <img
          :src="imgUrl"
          class="inline-msg-image-thumb"
          @click="handlePreviewImage(imgUrl)"
        />
        <button
          type="button"
          class="inline-msg-remove-badge"
          :title="t('ai.editResend.removeImage')"
          :disabled="submitting"
          @click="removeRetainedImage(idx)"
        >
          <X :size="11" />
        </button>
      </div>
      <div v-for="img in newImages" :key="img.id" class="inline-msg-image-item">
        <img
          v-if="img.dataUrl"
          :src="img.dataUrl"
          :alt="img.name"
          class="inline-msg-image-thumb"
          @click="handlePreviewImage(img.dataUrl)"
        />
        <div v-else class="inline-msg-image-path-chip" :title="img.filePath || img.name">
          {{ img.name }}
        </div>
        <button
          type="button"
          class="inline-msg-remove-badge"
          :title="t('ai.editResend.removeImage')"
          :disabled="submitting"
          @click="removeNewImage(img.id)"
        >
          <X :size="11" />
        </button>
      </div>
    </div>

    <div v-if="attachments.length > 0" class="inline-msg-attachments">
      <div v-for="(file, idx) in attachments" :key="`${file.filename}-${idx}`" class="inline-msg-attachment-item">
        <FileAttachmentChip
          class="attachment-chip"
          :filename="file.filename"
          :file-type="file.fileType"
          :file-path="file.filePath"
          :label="file.fileType !== 'folder' ? formatFileSize(file.fileSize) : ''"
          :title="file.filePath || file.filename"
        />
        <button
          type="button"
          class="inline-msg-attachment-remove"
          :title="t('ai.editResend.removeAttachment')"
          :disabled="submitting"
          @click="removeAttachment(idx)"
        >
          <X :size="12" />
        </button>
      </div>
    </div>

    <textarea
      ref="textareaRef"
      v-model="text"
      class="inline-msg-textarea"
      :placeholder="t('ai.editResend.placeholder')"
      :disabled="submitting"
      rows="1"
      @keydown="handleKeydown"
      @paste="handlePaste"
    />

    <ComposerAddMenu
      :open="addMenuOpen"
      :anchor="addBtnEl"
      :focus-first="addMenuByKeyboard"
      :show-screenshot="true"
      :show-skill="false"
      @close="closeAddMenu"
      @attach="onAddMenuAttach"
      @screenshot="onAddMenuScreenshot"
      @screenshot-hide-window="onAddMenuScreenshotHideWindow"
      @screenshot-settings="onAddMenuScreenshotSettings"
    />

    <div class="inline-msg-footer">
      <div class="inline-msg-toolbar-left">
        <button
          ref="addBtnEl"
          type="button"
          class="inline-msg-add-btn"
          :class="{ 'is-open': addMenuOpen }"
          :disabled="submitting || isAttaching"
          :title="t('ai.addMenu')"
          :aria-label="t('ai.addMenu')"
          aria-haspopup="menu"
          :aria-expanded="addMenuOpen"
          @mousedown.prevent
          @click="onAddButtonClick"
        >
          <span v-if="isAttaching" class="inline-msg-spinner"></span>
          <Plus v-else :size="16" />
        </button>
        <slot name="footer-left" />
      </div>
      <div class="inline-msg-actions">
        <button
          type="button"
          class="inline-msg-btn inline-msg-btn--cancel"
          :disabled="submitting"
          @click="handleCancel"
        >
          {{ t('ai.editResend.cancel') }}
        </button>
        <button
          type="button"
          class="inline-msg-btn inline-msg-btn--submit"
          :disabled="!canSubmit"
          @click="handleSubmit"
        >
          {{ submitting ? t('ai.editResend.resending') : t('ai.editResend.resend') }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.inline-msg-editor {
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: min(580px, 100%);
  min-width: 280px;
  padding: 10px 12px 8px;
  background: var(--bg-secondary, var(--chat-user-bubble-bg));
  color: var(--text-primary);
  border: 1px solid var(--accent-color, var(--chat-user-bubble-border));
  border-radius: 12px;
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.12);
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}

.inline-msg-editor.is-drag-over {
  border-style: dashed;
  border-color: var(--accent-color, #3b82f6);
  box-shadow: 0 0 0 2px rgba(59, 130, 246, 0.18);
}

.inline-msg-textarea {
  width: 100%;
  resize: none;
  border: none;
  outline: none;
  background: transparent;
  color: var(--text-primary);
  font: inherit;
  font-size: 13.5px;
  line-height: 1.5;
  padding: 0;
  margin: 0;
  overflow-y: auto;
  box-sizing: border-box;
}

.inline-msg-textarea:focus {
  border: none;
  outline: none;
  box-shadow: none;
}

.inline-msg-textarea::placeholder {
  color: var(--text-muted);
}

.inline-msg-images {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.inline-msg-image-item {
  position: relative;
  display: inline-flex;
}

.inline-msg-image-thumb {
  width: 56px;
  height: 56px;
  object-fit: cover;
  border-radius: 6px;
  border: 1px solid var(--border-color);
  cursor: zoom-in;
}

.inline-msg-image-path-chip {
  max-width: 140px;
  padding: 4px 8px;
  font-size: 12px;
  border-radius: 6px;
  border: 1px solid var(--border-color);
  background: var(--bg-primary);
  color: var(--text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.inline-msg-remove-badge {
  position: absolute;
  top: -5px;
  right: -5px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  border: 1px solid var(--border-color);
  background: var(--bg-primary);
  color: var(--text-secondary);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  padding: 0;
}

.inline-msg-remove-badge:hover {
  color: var(--text-primary);
  background: var(--bg-hover);
}

.inline-msg-attachments {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.inline-msg-attachment-item {
  display: inline-flex;
  align-items: center;
  gap: 2px;
}

.inline-msg-attachment-remove {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  padding: 0;
}

.inline-msg-attachment-remove:hover {
  color: var(--text-primary);
  background: var(--bg-hover);
}

.inline-msg-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-top: 6px;
  border-top: 1px solid var(--border-subtle, var(--border-color));
}

.inline-msg-toolbar-left {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
}

.inline-msg-add-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  flex-shrink: 0;
  transition: background-color 0.15s ease, color 0.15s ease;
}

.inline-msg-add-btn:hover:not(:disabled),
.inline-msg-add-btn.is-open {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.inline-msg-add-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.inline-msg-spinner {
  width: 14px;
  height: 14px;
  border: 2px solid var(--border-color);
  border-top-color: var(--accent-color, #3b82f6);
  border-radius: 50%;
  animation: inline-msg-spin 0.8s linear infinite;
}

@keyframes inline-msg-spin {
  to {
    transform: rotate(360deg);
  }
}

.inline-msg-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.inline-msg-btn {
  height: 26px;
  padding: 0 11px;
  border-radius: 6px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 0.15s ease, opacity 0.15s ease;
}

.inline-msg-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.inline-msg-btn--cancel {
  border: 1px solid var(--border-color);
  background: transparent;
  color: var(--text-secondary);
}

.inline-msg-btn--cancel:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.inline-msg-btn--submit {
  border: 1px solid transparent;
  background: var(--accent-color, #3b82f6);
  color: #ffffff;
}

.inline-msg-btn--submit:hover:not(:disabled) {
  filter: brightness(1.08);
}
</style>
