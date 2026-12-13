<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount, nextTick, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { X } from 'lucide-vue-next'
import FileAttachmentChip from './FileAttachmentChip.vue'
import type { AttachmentInfo } from '@shared/types'

const props = defineProps<{
  initialText: string
  initialImages?: string[]
  initialAttachments?: AttachmentInfo[]
  submitting?: boolean
  formatFileSize: (bytes: number) => string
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

const text = ref(props.initialText)
const images = ref<string[]>([...(props.initialImages ?? [])])
const attachments = ref<AttachmentInfo[]>((props.initialAttachments ?? []).map(a => ({ ...a })))
const rootRef = ref<HTMLElement | null>(null)
const textareaRef = ref<HTMLTextAreaElement | null>(null)

const isDirty = computed(() => {
  if (text.value !== props.initialText) return true
  const origImages = props.initialImages ?? []
  if (images.value.length !== origImages.length) return true
  if (images.value.some((url, i) => url !== origImages[i])) return true
  const origAttachments = props.initialAttachments ?? []
  if (attachments.value.length !== origAttachments.length) return true
  if (attachments.value.some((a, i) => a.filename !== origAttachments[i]?.filename || a.filePath !== origAttachments[i]?.filePath)) return true
  return false
})

const handleDocumentPointerDown = (e: PointerEvent) => {
  if (props.submitting) return
  if (isDirty.value) return
  const target = e.target as Node | null
  if (rootRef.value && target && !rootRef.value.contains(target)) {
    emit('cancel')
  }
}

const canSubmit = computed(() => {
  if (props.submitting) return false
  return text.value.trim().length > 0 || images.value.length > 0 || attachments.value.length > 0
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
})

const removeImage = (idx: number) => {
  if (props.submitting) return
  images.value.splice(idx, 1)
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

const handleSubmit = () => {
  if (!canSubmit.value) return
  emit('submit', {
    message: text.value,
    images: [...images.value],
    attachments: attachments.value.map(a => ({ ...a })),
  })
}

const handleKeydown = (e: KeyboardEvent) => {
  if (e.isComposing || e.keyCode === 229) return
  if (e.key === 'Escape') {
    e.preventDefault()
    e.stopPropagation()
    if (!props.submitting) emit('cancel')
    return
  }
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault()
    handleSubmit()
  }
}
</script>

<template>
  <div ref="rootRef" class="inline-msg-editor" @click.stop>
    <textarea
      ref="textareaRef"
      v-model="text"
      class="inline-msg-textarea"
      :placeholder="t('ai.editResend.placeholder')"
      :disabled="submitting"
      rows="1"
      @keydown="handleKeydown"
    />

    <div v-if="images.length > 0" class="inline-msg-images">
      <div v-for="(imgUrl, idx) in images" :key="idx" class="inline-msg-image-item">
        <img :src="imgUrl" class="inline-msg-image-thumb" />
        <button
          type="button"
          class="inline-msg-remove-badge"
          :title="t('ai.editResend.removeImage')"
          :disabled="submitting"
          @click="removeImage(idx)"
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

    <div class="inline-msg-footer">
      <span class="inline-msg-hint">{{ t('ai.editResend.hint') }}</span>
      <div class="inline-msg-actions">
        <button
          type="button"
          class="inline-msg-btn inline-msg-btn--cancel"
          :disabled="submitting"
          @click="emit('cancel')"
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
  width: min(560px, 100%);
  min-width: 260px;
  padding: 10px 12px;
  background: var(--bg-secondary, var(--chat-user-bubble-bg));
  color: var(--text-primary);
  border: 1px solid var(--accent-color, var(--chat-user-bubble-border));
  border-radius: 12px;
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.12);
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
  gap: 12px;
  padding-top: 6px;
  border-top: 1px solid var(--border-subtle, var(--border-color));
}

.inline-msg-hint {
  font-size: 11.5px;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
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
