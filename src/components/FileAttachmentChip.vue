<script setup lang="ts">
/** 文件胶囊共用外观：编辑区和消息正文使用同一尺寸、排版与主题色。 */
import AttachmentFileIcon from './AttachmentFileIcon.vue'

withDefaults(defineProps<{
  filename?: string
  fileType?: string
  filePath?: string
  label?: string
  pending?: boolean
  failed?: boolean
  progress?: number | null
}>(), { filename: '', label: '', progress: null })
</script>

<template>
  <span
    class="file-attachment-chip"
    :class="{ 'is-pending': pending, 'has-error': failed }"
    :data-send-attachment="filename || undefined"
  >
    <template v-if="!pending">
      <AttachmentFileIcon class="file-chip-icon" :filename="filename" :file-type="fileType" :file-path="filePath" :size="14" />
      <span class="file-chip-name">{{ filename }}</span>
      <span v-if="label" class="file-chip-label">{{ label }}</span>
      <span v-if="failed" class="file-chip-warning">⚠️</span>
      <!-- 删除操作只在编辑区出现，落位后仍保留这块宽度，防止胶囊突然收缩。 -->
      <span class="file-chip-action"><slot name="action" /></span>
      <span v-if="progress !== null" class="file-chip-progress" :style="{ width: progress + '%' }" />
    </template>
    <slot />
  </span>
</template>

<style scoped>
.file-attachment-chip {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 0 6px;
  height: 20px;
  box-sizing: border-box;
  background: var(--bg-surface);
  border: 1px solid var(--border-color);
  border-radius: 6px;
  color: var(--text-primary);
  font-size: 12px;
  line-height: 1;
  max-width: 220px;
  vertical-align: middle;
  white-space: nowrap;
  overflow: hidden;
  user-select: none;
}
.file-attachment-chip.is-pending { width: 60px; }
.file-attachment-chip.has-error {
  border-color: rgba(var(--color-error-rgb), 0.5);
  background: rgba(var(--color-error-rgb), 0.05);
}
.file-attachment-chip.clickable { cursor: pointer; }
.file-attachment-chip:focus-visible {
  outline: 2px solid var(--accent-primary);
  outline-offset: 2px;
}
.file-chip-icon, .file-chip-warning { flex-shrink: 0; }
.file-chip-name {
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 110px;
}
.file-chip-label {
  color: var(--text-muted);
  font-size: 10px;
  flex-shrink: 0;
  font-variant-numeric: tabular-nums;
}
.file-chip-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  flex-shrink: 0;
}
.file-chip-progress {
  position: absolute;
  left: 0;
  bottom: 0;
  height: 2px;
  background: var(--accent-primary);
  transition: width 0.2s ease;
  pointer-events: none;
}
</style>
