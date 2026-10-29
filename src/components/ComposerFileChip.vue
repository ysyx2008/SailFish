<script setup lang="ts">
/**
 * 输入框文字里的一枚文件胶囊：图标 + 文件名 + 大小（解析中显示进度）+ ×。
 * 解析中与解析好用同一个外壳，只换文字与进度条，位置和高度不跳。
 * 单击留给编辑器（选中、退格删除）；双击打开、右键菜单交给外层。
 */
import { computed } from 'vue'
import { X } from 'lucide-vue-next'
import FileAttachmentChip from './FileAttachmentChip.vue'
import HoverTipOverlay from './HoverTipOverlay.vue'
import { BUTTON_HOVER_TIP_DELAY_MS, useHoverTip } from '../composables/useHoverTip'
import { CHIP_ACTION_ATTR } from '../composables/composer-chip-node'
import type { ChipDoc, ChipParsingDoc } from '../composables/useComposerAttachmentChips'

type ParsingView = ChipParsingDoc & { status?: string; percent?: number }
type ChipViewModel =
  | { kind: 'doc'; doc: ChipDoc & { fileType: string } }
  | { kind: 'parsing'; doc: ParsingView }

const props = defineProps<{
  view: ChipViewModel | null
  statusLabel: string
  /** 悬停时显示的完整说明（胶囊里的文件名可能被截断） */
  tip: string
  removeTitle: string
}>()

const emit = defineEmits<{
  remove: []
  /** 双击：打开这个文件 */
  open: []
  contextmenu: [event: MouseEvent]
}>()

const isFailed = computed(() => {
  const v = props.view
  if (!v) return false
  return v.kind === 'parsing' ? v.doc.status === 'failed' : !!v.doc.error
})
const progress = computed(() => {
  const v = props.view
  if (!v || v.kind !== 'parsing' || v.doc.status === 'failed') return null
  return Math.max(4, Math.min(100, v.doc.percent ?? 0))
})

const actionAttr = { [CHIP_ACTION_ATTR]: '' }

// Electron 下原生 title 不可靠，沿用项目里的悬浮提示
const { hoverTip, showTip, hideTip } = useHoverTip({
  placement: 'top',
  delayMs: BUTTON_HOVER_TIP_DELAY_MS,
  wrap: true,
})
function onHover(e: MouseEvent) {
  if (props.tip) showTip(e, props.tip)
}
function onOpen() {
  hideTip()
  emit('open')
}
function onContextMenu(e: MouseEvent) {
  hideTip()
  emit('contextmenu', e)
}
</script>

<template>
  <FileAttachmentChip
    v-if="view"
    class="doc-chip"
    :filename="view.doc.filename"
    :file-type="view.kind === 'doc' ? view.doc.fileType : undefined"
    :file-path="view.kind === 'doc' ? view.doc.filePath : undefined"
    :label="statusLabel"
    :failed="isFailed"
    :progress="progress"
    @mouseenter="onHover"
    @mouseleave="hideTip"
    @dblclick="onOpen"
    @contextmenu="onContextMenu"
  >
    <template #action>
      <button type="button" class="doc-remove" v-bind="actionAttr" :title="removeTitle"
        @mousedown.prevent @click.stop="hideTip(); emit('remove')">
        <X :size="10" />
      </button>
    </template>
    <HoverTipOverlay :tip="hoverTip" />
  </FileAttachmentChip>
  <FileAttachmentChip v-else class="doc-chip" pending />
</template>

<style scoped>
.doc-remove {
  display: inline-flex;
  padding: 2px;
  background: transparent;
  border: none;
  color: var(--text-muted);
  cursor: pointer;
  border-radius: 3px;
  opacity: 0.5;
  transition: all 0.2s;
  flex-shrink: 0;
}

.doc-remove:hover {
  opacity: 1;
  background: rgba(var(--color-error-rgb), 0.1);
  color: var(--color-error);
}

</style>
