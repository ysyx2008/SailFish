<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { Download, FolderOpen, RefreshCw, Trash2, ExternalLink } from 'lucide-vue-next'
import type { CuaInstallProgress, CuaOverviewStatus, CuaWorkMode } from '@shared/types/cua'
import { showConfirm } from '../../composables/useConfirm'
import { confirmCuaRiskIfNeeded } from '../../composables/useCuaRiskConfirm'
import {
  SettingsPage,
  SettingsGroup,
  SettingRow,
  SettingToggle,
  SettingSegmented,
  SettingSlider,
  SettingNotice,
  SettingHelp,
} from './kit'

const { t } = useI18n()

const status = ref<CuaOverviewStatus | null>(null)
const loading = ref(false)
const busy = ref(false)
const checkingPerms = ref(false)
const permFeedback = ref<{ text: string; ok: boolean } | null>(null)
const errorMsg = ref('')
const progress = ref<CuaInstallProgress | null>(null)

let unsubProgress: (() => void) | null = null
let permFeedbackTimer: ReturnType<typeof setTimeout> | null = null
let bannerOpacityTimer: ReturnType<typeof setTimeout> | null = null

const isMac = computed(() => status.value?.permissions.platform === 'darwin')
const driverSupported = computed(() => status.value?.driver.supported ?? true)
const driverInstalled = computed(() => Boolean(status.value?.driver.installed))
const permissionsReady = computed(() => Boolean(status.value?.permissions.allGranted))
const workMode = computed<CuaWorkMode>(() => status.value?.workMode ?? 'foreground')

const workModeOptions = computed(() => [
  { value: 'foreground', label: t('computerUse.workModeForeground') },
  { value: 'background', label: t('computerUse.workModeBackground') },
])

const formatBytes = (bytes: number): string => {
  if (!bytes || bytes <= 0) return '0 MB'
  const mb = bytes / (1024 * 1024)
  return mb >= 10 ? `${mb.toFixed(0)} MB` : `${mb.toFixed(1)} MB`
}

const formatSpeed = (bps?: number): string => {
  if (!bps || bps < 1024) return ''
  if (bps >= 1024 * 1024) return `${(bps / (1024 * 1024)).toFixed(1)} MB/s`
  return `${(bps / 1024).toFixed(0)} KB/s`
}

const progressDetail = computed(() => {
  const p = progress.value
  if (!p || p.phase !== 'download') return ''
  const parts: string[] = []
  if (p.downloaded && p.total) {
    parts.push(`${formatBytes(p.downloaded)} / ${formatBytes(p.total)}`)
  }
  const speed = formatSpeed(p.bytesPerSecond)
  if (speed) parts.push(speed)
  if (p.etaSeconds && p.etaSeconds > 0) {
    parts.push(t('computerUse.etaSeconds', { seconds: p.etaSeconds }))
  }
  return parts.join(' · ')
})

const loadStatus = async () => {
  loading.value = true
  try {
    status.value = await window.electronAPI.cua.getStatus()
  } catch (err: any) {
    errorMsg.value = err?.message || String(err)
  } finally {
    loading.value = false
  }
}

const onToggleEnabled = async (next: boolean) => {
  errorMsg.value = ''
  if (next) {
    const confirmed = await confirmCuaRiskIfNeeded(t)
    if (!confirmed) return
  }
  const res = await window.electronAPI.cua.setEnabled(next)
  if (res.status) {
    status.value = res.status
  } else if (res.success && status.value) {
    status.value = { ...status.value, enabled: next }
  }
  if (!res.success && res.error) {
    errorMsg.value = res.error
  }
}

const onChangeWorkMode = async (next: string) => {
  const mode: CuaWorkMode = next === 'foreground' ? 'foreground' : 'background'
  if (mode === workMode.value) return
  errorMsg.value = ''
  const res = await window.electronAPI.cua.setWorkMode(mode)
  if (res.status) {
    status.value = res.status
  } else if (res.success && status.value) {
    status.value = { ...status.value, workMode: mode }
  }
  if (!res.success && res.error) {
    errorMsg.value = res.error
  }
}

const onToggleDisableThinking = async (next: boolean) => {
  errorMsg.value = ''
  const res = await window.electronAPI.cua.setDisableThinking(next)
  if (res.status) {
    status.value = res.status
  } else if (res.success && status.value) {
    status.value = { ...status.value, disableThinking: next }
  }
  if (!res.success && res.error) {
    errorMsg.value = res.error
  }
}

const onToggleShowSubtitle = async (next: boolean) => {
  errorMsg.value = ''
  const res = await window.electronAPI.cua.setShowSubtitle(next)
  if (res.status) {
    status.value = res.status
  } else if (res.success && status.value) {
    status.value = { ...status.value, showSubtitle: next }
  }
  if (!res.success && res.error) {
    errorMsg.value = res.error
  }
}

const onToggleShowThinkingSubtitle = async (next: boolean) => {
  errorMsg.value = ''
  const res = await window.electronAPI.cua.setShowThinkingSubtitle(next)
  if (res.status) {
    status.value = res.status
  } else if (res.success && status.value) {
    status.value = { ...status.value, showThinkingSubtitle: next }
  }
  if (!res.success && res.error) {
    errorMsg.value = res.error
  }
}

const onChangeBannerOpacity = (next: number) => {
  if (status.value) {
    status.value = { ...status.value, bannerOpacity: next }
  }
  if (bannerOpacityTimer) {
    clearTimeout(bannerOpacityTimer)
  }
  bannerOpacityTimer = setTimeout(() => {
    bannerOpacityTimer = null
    void (async () => {
      errorMsg.value = ''
      const res = await window.electronAPI.cua.setBannerOpacity(next)
      if (res.status) {
        status.value = res.status
      }
      if (!res.success && res.error) {
        errorMsg.value = res.error
      }
    })()
  }, 180)
}

const installOnline = async () => {
  if (busy.value) return
  errorMsg.value = ''
  busy.value = true
  progress.value = { phase: 'download', percent: 2, message: t('computerUse.connecting') }
  try {
    const res = await window.electronAPI.cua.install()
    if (res.status) status.value = res.status
    if (!res.success && res.error) errorMsg.value = res.error
  } catch (err: any) {
    errorMsg.value = err?.message || String(err)
  } finally {
    busy.value = false
    progress.value = null
  }
}

const importLocal = async () => {
  if (busy.value) return
  errorMsg.value = ''
  busy.value = true
  try {
    const res = await window.electronAPI.cua.importLocal()
    if (res.status) status.value = res.status
    if (!res.canceled && !res.success && res.error) errorMsg.value = res.error
  } catch (err: any) {
    errorMsg.value = err?.message || String(err)
  } finally {
    busy.value = false
    progress.value = null
  }
}

const uninstallDriver = async () => {
  if (busy.value) return
  const ok = await showConfirm({
    type: 'danger',
    title: t('computerUse.uninstallTitle'),
    message: t('computerUse.uninstallConfirm'),
    confirmText: t('computerUse.uninstall'),
  })
  if (!ok) return
  errorMsg.value = ''
  busy.value = true
  try {
    const res = await window.electronAPI.cua.uninstall()
    if (res.status) status.value = res.status
    if (!res.success && res.error) errorMsg.value = res.error
  } catch (err: any) {
    errorMsg.value = err?.message || String(err)
  } finally {
    busy.value = false
  }
}

const openDownloadUrl = () => {
  const url = status.value?.driver.downloadUrl
  if (url) {
    void window.electronAPI.localFs.openExternal(url)
  }
}

const refreshPermissions = async () => {
  if (checkingPerms.value) return
  errorMsg.value = ''
  checkingPerms.value = true
  permFeedback.value = null
  if (permFeedbackTimer) {
    clearTimeout(permFeedbackTimer)
    permFeedbackTimer = null
  }
  const startedAt = Date.now()
  try {
    const perms = await window.electronAPI.cua.checkPermissions()
    const elapsed = Date.now() - startedAt
    if (elapsed < 350) {
      await new Promise(resolve => setTimeout(resolve, 350 - elapsed))
    }
    if (status.value) {
      status.value = { ...status.value, permissions: perms }
    }
    permFeedback.value = {
      ok: perms.allGranted,
      text: perms.allGranted ? t('computerUse.recheckAllGranted') : t('computerUse.recheckMissing'),
    }
    permFeedbackTimer = setTimeout(() => {
      permFeedback.value = null
      permFeedbackTimer = null
    }, 3000)
  } catch (err: any) {
    errorMsg.value = err?.message || String(err)
  } finally {
    checkingPerms.value = false
  }
}

const openPermission = async (kind: 'screen' | 'accessibility') => {
  await window.electronAPI.cua.openPermissionSettings(kind)
}

onMounted(() => {
  void loadStatus()
  unsubProgress = window.electronAPI.cua.onInstallProgress((p) => {
    progress.value = p
  })
})

onBeforeUnmount(() => {
  unsubProgress?.()
  unsubProgress = null
  if (permFeedbackTimer) {
    clearTimeout(permFeedbackTimer)
    permFeedbackTimer = null
  }
  if (bannerOpacityTimer) {
    clearTimeout(bannerOpacityTimer)
    bannerOpacityTimer = null
  }
})
</script>

<template>
  <SettingsPage
    :title="t('settings.tabs.computerUse')"
    :desc="t('computerUse.pageDesc')"
  >
    <template #actions>
      <SettingHelp :label="t('computerUse.helpLabel')" :title="t('computerUse.helpTitle')">
        <p>{{ t('computerUse.helpIntro') }}</p>
        <ul>
          <li>{{ t('computerUse.helpPoint1') }}</li>
          <li>{{ t('computerUse.helpPoint2') }}</li>
          <li>{{ t('computerUse.helpPoint3') }}</li>
          <li>{{ t('computerUse.helpPoint4') }}</li>
        </ul>
      </SettingHelp>
    </template>

    <SettingNotice v-if="errorMsg" tone="danger">
      {{ errorMsg }}
    </SettingNotice>

    <SettingNotice v-else-if="status && !driverSupported" tone="warn">
      {{ status.driver.unsupportedReason || t('computerUse.unsupported') }}
    </SettingNotice>

    <SettingNotice v-else-if="status?.enabled && !driverInstalled" tone="warn">
      {{ t('computerUse.enabledButNoDriver') }}
    </SettingNotice>

    <SettingNotice v-else-if="status?.enabled && isMac && !permissionsReady" tone="warn">
      {{ t('computerUse.enabledButNoPermission') }}
    </SettingNotice>

    <SettingNotice v-if="driverSupported" tone="warn">
      {{ t('computerUse.riskNotice') }}
    </SettingNotice>

    <!-- 启用开关与工作方式 -->
    <SettingsGroup :title="t('computerUse.groupBasic')">
      <SettingRow
        clickable
        :label="t('computerUse.enableLabel')"
        :desc="t('computerUse.enableDesc')"
      >
        <SettingToggle
          :model-value="Boolean(status?.enabled)"
          :disabled="loading || !driverSupported"
          @update:model-value="onToggleEnabled"
        />
      </SettingRow>
      <SettingRow
        :label="t('computerUse.workModeLabel')"
        :desc="workMode === 'background'
          ? t('computerUse.workModeBackgroundDesc')
          : t('computerUse.workModeForegroundDesc')"
      >
        <SettingSegmented
          :model-value="workMode"
          :options="workModeOptions"
          :disabled="loading || !driverSupported"
          @update:model-value="onChangeWorkMode"
        />
      </SettingRow>
      <SettingRow
        clickable
        :label="t('computerUse.disableThinkingLabel')"
        :desc="t('computerUse.disableThinkingDesc')"
      >
        <SettingToggle
          :model-value="status?.disableThinking ?? true"
          :disabled="loading || !driverSupported"
          @update:model-value="onToggleDisableThinking"
        />
      </SettingRow>
      <SettingRow
        clickable
        :label="t('computerUse.showSubtitleLabel')"
        :desc="t('computerUse.showSubtitleDesc')"
      >
        <SettingToggle
          :model-value="status?.showSubtitle ?? false"
          :disabled="loading || !driverSupported"
          @update:model-value="onToggleShowSubtitle"
        />
      </SettingRow>
      <SettingRow
        clickable
        :label="t('computerUse.showThinkingSubtitleLabel')"
        :desc="t('computerUse.showThinkingSubtitleDesc')"
      >
        <SettingToggle
          :model-value="status?.showThinkingSubtitle ?? false"
          :disabled="loading || !driverSupported"
          @update:model-value="onToggleShowThinkingSubtitle"
        />
      </SettingRow>
      <SettingRow
        :label="t('computerUse.bannerOpacityLabel')"
        :desc="t('computerUse.bannerOpacityDesc')"
      >
        <SettingSlider
          :model-value="status?.bannerOpacity ?? 90"
          :min="20"
          :max="100"
          :step="5"
          suffix="%"
          :disabled="loading || !driverSupported"
          @update:model-value="onChangeBannerOpacity"
        />
      </SettingRow>
    </SettingsGroup>

    <!-- 驱动组件 -->
    <SettingsGroup :title="t('computerUse.groupDriver')">
      <SettingRow
        :label="t('computerUse.driverLabel')"
        :desc="driverInstalled
          ? t('computerUse.driverInstalledDesc', { version: status?.driver.installedVersion })
          : t('computerUse.driverNotInstalledDesc', {
              version: status?.driver.recommendedVersion || '0.73.7',
              size: formatBytes(status?.driver.approxSizeBytes || 45100000),
            })"
      >
        <div class="cua-actions">
          <template v-if="!driverInstalled">
            <button
              type="button"
              class="btn btn-primary btn-sm"
              :disabled="busy || !driverSupported"
              @click="installOnline"
            >
              <Download :size="14" />
              {{ busy ? t('computerUse.installing') : t('computerUse.installOnline') }}
            </button>
            <button
              type="button"
              class="btn btn-sm"
              :disabled="busy || !driverSupported"
              @click="importLocal"
            >
              <FolderOpen :size="14" />
              {{ t('computerUse.importLocal') }}
            </button>
          </template>
          <template v-else>
            <span class="cua-status-pill is-ready">
              <span class="cua-status-dot" />
              {{ t('computerUse.statusReady') }}
            </span>
            <button
              type="button"
              class="btn btn-sm"
              :disabled="busy"
              @click="uninstallDriver"
            >
              <Trash2 :size="14" />
              {{ t('computerUse.uninstall') }}
            </button>
          </template>
        </div>
      </SettingRow>

      <div v-if="busy && progress" class="cua-progress-wrap">
        <div class="cua-progress-bar">
          <div class="cua-progress-fill" :style="{ width: `${Math.max(4, Math.min(100, progress.percent))}%` }" />
        </div>
        <div class="cua-progress-meta">
          <span>{{ progress.message || t('computerUse.installing') }}</span>
          <span v-if="progressDetail">{{ progressDetail }}</span>
        </div>
      </div>

      <SettingRow
        v-if="!driverInstalled && status?.driver.downloadUrl"
        :label="t('computerUse.offlineLabel')"
        :desc="t('computerUse.offlineDesc', { asset: status.driver.assetName })"
      >
        <button type="button" class="btn btn-sm" @click="openDownloadUrl">
          <ExternalLink :size="14" />
          {{ t('computerUse.openGithubRelease') }}
        </button>
      </SettingRow>
    </SettingsGroup>

    <!-- macOS 系统权限 -->
    <SettingsGroup v-if="isMac" :title="t('computerUse.groupPermissions')">
      <SettingRow
        :label="t('computerUse.screenRecordingLabel')"
        :desc="t('computerUse.screenRecordingDesc')"
      >
        <div class="cua-actions">
          <span
            class="cua-status-pill"
            :class="status?.permissions.screenRecording === 'granted' ? 'is-ready' : 'is-missing'"
          >
            <span class="cua-status-dot" />
            {{ status?.permissions.screenRecording === 'granted'
              ? t('computerUse.permGranted')
              : t('computerUse.permMissing') }}
          </span>
          <button
            v-if="status?.permissions.screenRecording !== 'granted'"
            type="button"
            class="btn btn-sm"
            @click="openPermission('screen')"
          >
            {{ t('computerUse.openSystemSettings') }}
          </button>
        </div>
      </SettingRow>

      <SettingRow
        :label="t('computerUse.accessibilityLabel')"
        :desc="t('computerUse.accessibilityDesc')"
      >
        <div class="cua-actions">
          <span
            class="cua-status-pill"
            :class="status?.permissions.accessibility === 'granted' ? 'is-ready' : 'is-missing'"
          >
            <span class="cua-status-dot" />
            {{ status?.permissions.accessibility === 'granted'
              ? t('computerUse.permGranted')
              : t('computerUse.permMissing') }}
          </span>
          <button
            v-if="status?.permissions.accessibility !== 'granted'"
            type="button"
            class="btn btn-sm"
            @click="openPermission('accessibility')"
          >
            {{ t('computerUse.openSystemSettings') }}
          </button>
        </div>
      </SettingRow>

      <SettingRow
        :label="t('computerUse.recheckLabel')"
        :desc="t('computerUse.recheckDesc')"
      >
        <div class="cua-actions">
          <span
            v-if="permFeedback"
            class="cua-feedback"
            :class="permFeedback.ok ? 'is-ok' : 'is-warn'"
          >
            {{ permFeedback.text }}
          </span>
          <button
            type="button"
            class="btn btn-sm"
            :disabled="checkingPerms"
            @click="refreshPermissions"
          >
            <RefreshCw :size="14" :class="{ spinning: checkingPerms }" />
            {{ checkingPerms ? t('computerUse.rechecking') : t('computerUse.recheckBtn') }}
          </button>
        </div>
      </SettingRow>
    </SettingsGroup>
  </SettingsPage>
</template>

<style scoped>
.cua-actions {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  flex-shrink: 0;
}

.cua-status-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: var(--fs-desc);
  color: var(--text-secondary);
}

.cua-status-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--text-muted);
}

.cua-status-pill.is-ready {
  color: var(--text-primary);
}

.cua-status-pill.is-ready .cua-status-dot {
  background: var(--color-success);
}

.cua-status-pill.is-missing {
  color: var(--color-warning);
}

.cua-status-pill.is-missing .cua-status-dot {
  background: var(--color-warning);
}

.cua-progress-wrap {
  padding: var(--sp-2) var(--sp-4) var(--sp-3);
  display: flex;
  flex-direction: column;
  gap: var(--sp-1);
}

.cua-progress-bar {
  height: 6px;
  border-radius: var(--radius-full);
  background: var(--bg-tertiary);
  overflow: hidden;
}

.cua-progress-fill {
  height: 100%;
  background: var(--accent-primary);
  transition: width 0.2s ease;
}

.cua-progress-meta {
  display: flex;
  justify-content: space-between;
  font-size: var(--fs-desc);
  color: var(--text-secondary);
}

.cua-feedback {
  font-size: var(--fs-desc);
}

.cua-feedback.is-ok {
  color: var(--color-success);
}

.cua-feedback.is-warn {
  color: var(--color-warning);
}

.spinning {
  animation: cua-spin 0.8s linear infinite;
}

@keyframes cua-spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}
</style>
