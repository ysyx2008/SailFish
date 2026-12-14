<script setup lang="ts">
import { ref, computed, watch, onMounted, onUnmounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { ShieldAlert, ExternalLink, X } from 'lucide-vue-next'
import type {
  McpElicitationRequest,
  McpElicitationResponse
} from '@shared/types'

const { t } = useI18n()

const queue = ref<McpElicitationRequest[]>([])
const current = computed(() => queue.value[0] ?? null)
const formValues = ref<Record<string, string | number | boolean | string[]>>({})
const validationError = ref('')

const urlHost = computed(() => {
  if (!current.value?.url) return ''
  try {
    return new URL(current.value.url).host
  } catch {
    return current.value.url
  }
})

function initForm(req: McpElicitationRequest | null) {
  validationError.value = ''
  const next: Record<string, string | number | boolean | string[]> = {}
  if (req?.mode === 'form' && req.fields) {
    for (const f of req.fields) {
      if (f.defaultValue !== undefined) {
        next[f.name] = Array.isArray(f.defaultValue) ? [...f.defaultValue] : f.defaultValue
      } else if (f.type === 'boolean') {
        next[f.name] = false
      } else if (f.type === 'multi_enum') {
        next[f.name] = []
      } else if (f.type === 'enum') {
        next[f.name] = f.options?.[0]?.value ?? ''
      } else {
        next[f.name] = ''
      }
    }
  }
  formValues.value = next
}

watch(current, (req) => {
  initForm(req)
})

function toggleMultiOption(fieldName: string, optionValue: string) {
  const cur = Array.isArray(formValues.value[fieldName])
    ? [...(formValues.value[fieldName] as string[])]
    : []
  const idx = cur.indexOf(optionValue)
  if (idx >= 0) cur.splice(idx, 1)
  else cur.push(optionValue)
  formValues.value[fieldName] = cur
}

async function submitResponse(action: McpElicitationResponse['action']) {
  const req = current.value
  if (!req) return

  let content: Record<string, string | number | boolean | string[]> | undefined
  if (action === 'accept' && req.mode === 'form' && req.fields && req.fields.length > 0) {
    const out: Record<string, string | number | boolean | string[]> = {}
    for (const f of req.fields) {
      const raw = formValues.value[f.name]
      if (f.type === 'number' || f.type === 'integer') {
        if (raw === '' || raw === undefined) {
          if (f.required) {
            validationError.value = t('mcpSettings.elicitationRequired', { field: f.title || f.name })
            return
          }
          continue
        }
        const num = Number(raw)
        if (!Number.isFinite(num) || (f.type === 'integer' && !Number.isInteger(num))) {
          validationError.value = t('mcpSettings.elicitationInvalidNumber', { field: f.title || f.name })
          return
        }
        out[f.name] = num
      } else if (f.type === 'boolean') {
        out[f.name] = Boolean(raw)
      } else if (f.type === 'multi_enum') {
        const arr = Array.isArray(raw) ? raw.map(v => String(v)) : []
        if (f.required && arr.length === 0) {
          validationError.value = t('mcpSettings.elicitationRequired', { field: f.title || f.name })
          return
        }
        if (arr.length > 0 || f.required) {
          out[f.name] = arr
        }
      } else {
        const str = String(raw ?? '')
        if (f.required && !str.trim()) {
          validationError.value = t('mcpSettings.elicitationRequired', { field: f.title || f.name })
          return
        }
        if (str !== '' || f.required) {
          out[f.name] = str
        }
      }
    }
    content = out
  }

  queue.value.shift()
  await window.electronAPI.mcp.respondElicitation(req.requestId, {
    action,
    ...(content ? { content } : {})
  })
}

const handleKeydown = (e: KeyboardEvent) => {
  if (!current.value) return
  if (e.key === 'Escape') {
    e.preventDefault()
    e.stopImmediatePropagation()
    void submitResponse('cancel')
  }
}

let unsubRequest: (() => void) | null = null
let unsubCancel: (() => void) | null = null

onMounted(() => {
  unsubRequest = window.electronAPI.mcp.onElicitationRequest((req) => {
    queue.value.push(req)
  })
  unsubCancel = window.electronAPI.mcp.onElicitationCancel((requestId) => {
    queue.value = queue.value.filter(item => item.requestId !== requestId)
  })
  document.addEventListener('keydown', handleKeydown, true)
})

onUnmounted(() => {
  unsubRequest?.()
  unsubCancel?.()
  document.removeEventListener('keydown', handleKeydown, true)
})
</script>

<template>
  <Teleport to="body">
    <div v-if="current" class="mcp-elicit-overlay">
      <div class="mcp-elicit-dialog" role="dialog" aria-modal="true">
        <div class="mcp-elicit-header">
          <div class="mcp-elicit-title">
            <ShieldAlert :size="18" class="mcp-elicit-icon" />
            <span>{{ t('mcpSettings.elicitationTitle', { server: current.serverName }) }}</span>
          </div>
          <button
            class="mcp-elicit-close"
            :title="t('common.cancel')"
            @click="submitResponse('cancel')"
          >
            <X :size="16" />
          </button>
        </div>

        <div class="mcp-elicit-body">
          <p class="mcp-elicit-message">{{ current.message }}</p>

          <!-- URL 模式 -->
          <div v-if="current.mode === 'url' && current.url" class="mcp-elicit-url-box">
            <div class="mcp-elicit-url-host">
              <ExternalLink :size="14" />
              <span>{{ urlHost }}</span>
            </div>
            <div class="mcp-elicit-url-full">{{ current.url }}</div>
            <p class="mcp-elicit-url-hint">{{ t('mcpSettings.elicitationUrlHint') }}</p>
          </div>

          <!-- Form 模式字段 -->
          <div v-if="current.mode === 'form' && current.fields && current.fields.length > 0" class="mcp-elicit-fields">
            <div v-for="field in current.fields" :key="field.name" class="mcp-elicit-field">
              <label v-if="field.type !== 'boolean'" class="mcp-elicit-label">
                <span>{{ field.title || field.name }}</span>
                <span v-if="field.required" class="mcp-elicit-req">*</span>
              </label>

              <label v-if="field.type === 'boolean'" class="mcp-elicit-checkbox-row">
                <input
                  type="checkbox"
                  :checked="Boolean(formValues[field.name])"
                  @change="formValues[field.name] = ($event.target as HTMLInputElement).checked"
                />
                <span>{{ field.title || field.name }}</span>
              </label>

              <select
                v-else-if="field.type === 'enum'"
                v-model="formValues[field.name]"
                class="mcp-elicit-input"
              >
                <option v-for="opt in field.options || []" :key="opt.value" :value="opt.value">
                  {{ opt.label }}
                </option>
              </select>

              <div v-else-if="field.type === 'multi_enum'" class="mcp-elicit-multi">
                <label
                  v-for="opt in field.options || []"
                  :key="opt.value"
                  class="mcp-elicit-checkbox-row"
                >
                  <input
                    type="checkbox"
                    :checked="Array.isArray(formValues[field.name]) && (formValues[field.name] as string[]).includes(opt.value)"
                    @change="toggleMultiOption(field.name, opt.value)"
                  />
                  <span>{{ opt.label }}</span>
                </label>
              </div>

              <input
                v-else-if="field.type === 'number' || field.type === 'integer'"
                v-model="formValues[field.name]"
                type="number"
                :step="field.type === 'integer' ? 1 : 'any'"
                :min="field.minimum"
                :max="field.maximum"
                class="mcp-elicit-input"
              />

              <input
                v-else
                v-model="formValues[field.name]"
                type="text"
                :minlength="field.minLength"
                :maxlength="field.maxLength"
                class="mcp-elicit-input"
              />

              <span v-if="field.description" class="mcp-elicit-desc">{{ field.description }}</span>
            </div>
          </div>

          <p v-if="validationError" class="mcp-elicit-error">{{ validationError }}</p>
        </div>

        <div class="mcp-elicit-footer">
          <button class="btn" @click="submitResponse('decline')">
            {{ t('mcpSettings.elicitationDecline') }}
          </button>
          <button class="btn btn-primary" @click="submitResponse('accept')">
            {{ current.mode === 'url' ? t('mcpSettings.elicitationOpenUrl') : t('mcpSettings.elicitationAccept') }}
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.mcp-elicit-overlay {
  position: fixed;
  inset: 0;
  z-index: 12000;
  background: rgba(0, 0, 0, 0.55);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
}

.mcp-elicit-dialog {
  width: 100%;
  max-width: 460px;
  max-height: 80vh;
  display: flex;
  flex-direction: column;
  background: var(--bg-primary, #1e1e1e);
  border: 1px solid var(--border-color, #333);
  border-radius: 12px;
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.45);
  overflow: hidden;
}

.mcp-elicit-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 14px 18px;
  border-bottom: 1px solid var(--border-color, #333);
}

.mcp-elicit-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 14px;
  font-weight: 600;
  color: var(--text-primary, #eee);
}

.mcp-elicit-icon {
  color: var(--warning-color, #f59e0b);
  flex-shrink: 0;
}

.mcp-elicit-close {
  background: transparent;
  border: none;
  color: var(--text-secondary, #999);
  cursor: pointer;
  padding: 4px;
  border-radius: 6px;
}

.mcp-elicit-close:hover {
  background: var(--bg-hover, rgba(255, 255, 255, 0.08));
  color: var(--text-primary, #eee);
}

.mcp-elicit-body {
  padding: 16px 18px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.mcp-elicit-message {
  margin: 0;
  font-size: 13px;
  line-height: 1.55;
  color: var(--text-primary, #eee);
  white-space: pre-wrap;
  word-break: break-word;
}

.mcp-elicit-url-box {
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--bg-secondary, #262626);
  border: 1px solid var(--border-color, #333);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.mcp-elicit-url-host {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  font-weight: 600;
  color: var(--accent-color, #3b82f6);
}

.mcp-elicit-url-full {
  font-size: 11px;
  color: var(--text-secondary, #999);
  word-break: break-all;
  font-family: monospace;
}

.mcp-elicit-url-hint {
  margin: 0;
  font-size: 12px;
  color: var(--text-secondary, #999);
}

.mcp-elicit-fields {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.mcp-elicit-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.mcp-elicit-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--text-primary, #eee);
}

.mcp-elicit-req {
  color: var(--danger-color, #ef4444);
  margin-left: 3px;
}

.mcp-elicit-input {
  width: 100%;
  box-sizing: border-box;
  padding: 7px 10px;
  font-size: 13px;
  border-radius: 6px;
  border: 1px solid var(--border-color, #3a3a3a);
  background: var(--bg-secondary, #262626);
  color: var(--text-primary, #eee);
}

.mcp-elicit-checkbox-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--text-primary, #eee);
  cursor: pointer;
}

.mcp-elicit-multi {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 6px 8px;
  border-radius: 6px;
  background: var(--bg-secondary, #262626);
  border: 1px solid var(--border-color, #3a3a3a);
}

.mcp-elicit-desc {
  font-size: 11px;
  color: var(--text-secondary, #999);
}

.mcp-elicit-error {
  margin: 0;
  font-size: 12px;
  color: var(--danger-color, #ef4444);
}

.mcp-elicit-footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px 18px;
  border-top: 1px solid var(--border-color, #333);
}
</style>
