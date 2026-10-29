<script setup lang="ts">
/**
 * 已发出的消息：文字里夹着文件胶囊（与输入框里的位置一致）。
 * 点胶囊打开文件，右键由外层处理；文件夹没有有意义的大小，不显示。
 */
import FileAttachmentChip from './FileAttachmentChip.vue'
import HoverTipOverlay from './HoverTipOverlay.vue'
import { BUTTON_HOVER_TIP_DELAY_MS, useHoverTip } from '../composables/useHoverTip'
import type { AttachmentInfo } from '@shared/types'
import type { InlineSegment } from '../composables/message-attachment-inline'

defineProps<{
  segments: InlineSegment<AttachmentInfo>[]
  formatFileSize: (size: number) => string
}>()

const emit = defineEmits<{
  open: [file: AttachmentInfo]
  contextmenu: [event: MouseEvent, file: AttachmentInfo]
}>()

// 文件名在胶囊里可能被截断；Electron 下原生 title 不可靠，沿用项目里的悬浮提示。
// 消息常贴着窗口上沿，提示往下开，不被裁掉
const { hoverTip, showTip, hideTip } = useHoverTip({
  placement: 'bottom',
  delayMs: BUTTON_HOVER_TIP_DELAY_MS,
  wrap: true,
})
</script>

<template>
  <span class="inline-files-text">
    <template v-for="(seg, i) in segments" :key="i">
      <template v-if="seg.type === 'text'">{{ seg.text }}</template>
      <FileAttachmentChip
        v-else
        class="inline-file-chip"
        :filename="seg.file.filename"
        :file-type="seg.file.fileType"
        :file-path="seg.file.filePath"
        :label="seg.file.fileType !== 'folder' ? formatFileSize(seg.file.fileSize) : ''"
        :class="{ clickable: !!seg.file.filePath }"
        role="button"
        tabindex="0"
        @click="hideTip(); emit('open', seg.file)"
        @keydown.enter.prevent="emit('open', seg.file)"
        @keydown.space.prevent="emit('open', seg.file)"
        @mouseenter="showTip($event, seg.file.filePath || seg.file.filename)"
        @mouseleave="hideTip"
        @contextmenu="hideTip(); emit('contextmenu', $event, seg.file)"
      />
    </template>
    <HoverTipOverlay :tip="hoverTip" />
  </span>
</template>

<style scoped>
.inline-files-text {
  white-space: pre-wrap;
  word-break: break-word;
}
</style>
