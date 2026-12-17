<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { Plus, Pencil, Trash2, X, Calendar, CheckCircle, AlertCircle, ShieldCheck, Loader2, RefreshCw } from 'lucide-vue-next'
import { useConfigStore, type CalendarAccount, type CalendarProvider, type AccountTestStatus, CALENDAR_PROVIDER_CONFIGS } from '../../stores/config'
import { showConfirm, showAlert } from '../../composables/useConfirm'
import AppSelect from '../common/AppSelect.vue'
import { SettingsPage, SettingsGroup, SettingRow } from './kit'
import { v4 as uuidv4 } from 'uuid'

const { t } = useI18n()
const configStore = useConfigStore()

// ESC 关闭处理
const handleKeydown = (e: KeyboardEvent) => {
  if (e.key === 'Escape' && showForm.value) {
    e.stopImmediatePropagation()
    showForm.value = false
  }
}

onMounted(async () => {
  document.addEventListener('keydown', handleKeydown, true)
  try {
    const status = await window.electronAPI.calendar?.getSyncStatus()
    if (status) {
      syncIntervalMinutes.value = status.intervalMinutes
      lastSyncedAt.value = status.lastSyncedAt
    }
  } catch {
    // ignore
  }
})

onUnmounted(() => {
  document.removeEventListener('keydown', handleKeydown, true)
})

// 状态
const showForm = ref(false)
const editingAccount = ref<CalendarAccount | null>(null)
const testingConnection = ref(false)
const testResult = ref<{ success: boolean; message: string } | null>(null)

// 后台自动同步设置
const syncIntervalMinutes = ref(15)
const lastSyncedAt = ref<number | null>(null)
const syncingNow = ref(false)

const syncIntervalOptions = computed(() => [
  { value: '5', label: t('calendarSettings.syncInterval5m') },
  { value: '15', label: t('calendarSettings.syncInterval15m') },
  { value: '30', label: t('calendarSettings.syncInterval30m') },
  { value: '60', label: t('calendarSettings.syncInterval60m') },
  { value: '0', label: t('calendarSettings.syncIntervalManual') },
])

// 新建日程默认时长设置
const defaultDurationOptions = computed(() => [
  { value: '15', label: t('calendarSettings.duration15m') },
  { value: '30', label: t('calendarSettings.duration30m') },
  { value: '45', label: t('calendarSettings.duration45m') },
  { value: '60', label: t('calendarSettings.duration60m') },
  { value: '90', label: t('calendarSettings.duration90m') },
  { value: '120', label: t('calendarSettings.duration120m') },
])

const onDefaultDurationChange = async (val: string | number) => {
  const minutes = Number(val)
  if (Number.isFinite(minutes)) {
    await configStore.setCalendarDefaultDurationMinutes(minutes)
  }
}

// 每日显示时段设置（开始时间 00:00~23:00，结束时间 01:00~24:00）
const formatHourLabel = (hour: number) => `${String(hour).padStart(2, '0')}:00`
const dayStartHourOptions = Array.from({ length: 24 }, (_, h) => ({
  value: String(h),
  label: formatHourLabel(h),
}))
const dayEndHourOptions = Array.from({ length: 24 }, (_, idx) => {
  const h = idx + 1
  return { value: String(h), label: formatHourLabel(h) }
})

const onDayStartHourChange = async (val: string | number) => {
  const start = Number(val)
  if (!Number.isFinite(start)) return
  const end = configStore.calendarDayEndHour <= start ? Math.min(24, start + 1) : configStore.calendarDayEndHour
  await configStore.setCalendarVisibleHours(start, end)
}

const onDayEndHourChange = async (val: string | number) => {
  const end = Number(val)
  if (!Number.isFinite(end)) return
  const start = configStore.calendarDayStartHour >= end ? Math.max(0, end - 1) : configStore.calendarDayStartHour
  await configStore.setCalendarVisibleHours(start, end)
}

const onSyncIntervalChange = async (val: string | number) => {
  const minutes = Number(val)
  syncIntervalMinutes.value = minutes
  try {
    await window.electronAPI.calendar?.setSyncInterval(minutes)
  } catch {
    // ignore
  }
}

const syncCalendarNow = async () => {
  if (syncingNow.value) return
  syncingNow.value = true
  try {
    const res = await window.electronAPI.calendar?.syncNow()
    if (res?.syncedAt) {
      lastSyncedAt.value = res.syncedAt
    }
  } finally {
    syncingNow.value = false
  }
}

// 表单数据
const formData = ref<Partial<CalendarAccount> & { password?: string }>({
  name: '',
  username: '',
  provider: 'wecom',
  password: '',
  serverUrl: ''
})

// 计算属性
const accounts = computed(() => configStore.calendarAccounts)

// 服务商选项
const providerOptions: { value: CalendarProvider; label: string; icon: string }[] = [
  { value: 'wecom', label: '企业微信', icon: '💼' },
  { value: 'google', label: 'Google Calendar', icon: '📅' },
  { value: 'icloud', label: 'Apple iCloud', icon: '🍎' },
  { value: 'outlook', label: 'Microsoft Outlook', icon: '📧' },
  { value: 'caldav', label: '自定义 CalDAV', icon: '⚙️' }
]

// 重置表单
const resetForm = () => {
  formData.value = {
    name: '',
    username: '',
    provider: 'wecom',
    password: '',
    serverUrl: ''
  }
  editingAccount.value = null
  testResult.value = null
}

// 打开新增表单
const openNewAccount = () => {
  resetForm()
  showForm.value = true
}

// 打开编辑表单
const openEditAccount = async (account: CalendarAccount) => {
  editingAccount.value = account
  formData.value = {
    ...account,
    password: '' // 密码不回显，需要重新输入才会更新
  }
  testResult.value = null
  showForm.value = true
}

// 服务商变更时自动填充服务器配置
const onProviderChange = () => {
  const provider = formData.value.provider
  if (provider && provider !== 'caldav') {
    formData.value.serverUrl = CALENDAR_PROVIDER_CONFIGS[provider].serverUrl
  } else {
    formData.value.serverUrl = ''
  }
}

// 保存账户
const saveAccount = async () => {
  if (!formData.value.name || !formData.value.username) {
    return
  }

  // 自定义服务器需要填写服务器地址
  if (formData.value.provider === 'caldav') {
    if (!formData.value.serverUrl) {
      await showAlert(t('common.warning'), t('calendarSettings.serverRequired'))
      return
    }
  }

  // 新建账户必须填写密码
  if (!editingAccount.value && !formData.value.password) {
    await showAlert(t('common.warning'), t('calendarSettings.passwordRequired'))
    return
  }

  try {
    if (editingAccount.value) {
      // 若输入了新密码，先写入密钥链，再同步账户配置（避免传感器热重连时读不到新密码）
      if (formData.value.password) {
        await window.electronAPI.calendar?.setCredential(editingAccount.value.id, formData.value.password)
      }

      // 更新账户
      const updatedAccount: CalendarAccount = {
        ...editingAccount.value,
        name: formData.value.name!,
        username: formData.value.username!,
        provider: formData.value.provider!,
        serverUrl: formData.value.serverUrl
      }
      await configStore.updateCalendarAccount(updatedAccount)
    } else {
      // 新建账户：先写凭据再同步账户，确保传感器首次连接就能读到密码
      const newAccount: CalendarAccount = {
        id: uuidv4(),
        name: formData.value.name!,
        username: formData.value.username!,
        provider: formData.value.provider!,
        serverUrl: formData.value.serverUrl
      }
      if (formData.value.password) {
        await window.electronAPI.calendar?.setCredential(newAccount.id, formData.value.password)
      }
      try {
        await configStore.addCalendarAccount(newAccount)
      } catch (err) {
        if (formData.value.password) {
          await window.electronAPI.calendar?.deleteCredential(newAccount.id).catch(() => {})
        }
        throw err
      }
    }

    showForm.value = false
    resetForm()
  } catch (error) {
    console.error('Failed to save calendar account:', error)
    await showAlert(t('common.error'), t('calendarSettings.saveFailed'))
  }
}

// 删除账户
const deleteAccount = async (account: CalendarAccount) => {
  const confirmed = await showConfirm({
    type: 'danger',
    title: t('common.delete'),
    message: t('calendarSettings.confirmDelete', { name: account.name }),
    confirmText: t('common.delete'),
  })
  if (!confirmed) {
    return
  }

  try {
    await configStore.deleteCalendarAccount(account.id)
  } catch (error) {
    console.error('Failed to delete calendar account:', error)
  }
}

// 测试连接
const testConnection = async () => {
  if (!formData.value.username || !formData.value.password) {
    testResult.value = {
      success: false,
      message: t('calendarSettings.testNeedPassword')
    }
    return
  }

  testingConnection.value = true
  testResult.value = null

  try {
    const serverUrl = formData.value.provider === 'caldav' 
      ? formData.value.serverUrl 
      : CALENDAR_PROVIDER_CONFIGS[formData.value.provider!].serverUrl

    const result = await window.electronAPI.calendar?.testConnection({
      username: formData.value.username,
      password: formData.value.password,
      provider: formData.value.provider,
      serverUrl
    })

    testResult.value = result || { success: false, message: t('calendarSettings.testFailed') }
  } catch (error) {
    testResult.value = {
      success: false,
      message: error instanceof Error ? error.message : t('calendarSettings.testFailed')
    }
  } finally {
    testingConnection.value = false
  }
}

// 获取服务商显示名称
const getProviderLabel = (provider: CalendarProvider): string => {
  const option = providerOptions.find(p => p.value === provider)
  return option?.label || provider
}

// 获取服务商图标
const getProviderIcon = (provider: CalendarProvider): string => {
  const option = providerOptions.find(p => p.value === provider)
  return option?.icon || '📅'
}

// 验证中的账户 ID 集合
const verifyingAccounts = ref<Set<string>>(new Set())

// 验证已保存的账户连接
const verifyAccount = async (account: CalendarAccount) => {
  verifyingAccounts.value.add(account.id)
  try {
    const serverUrl = configStore.getCalendarServerUrl(account)
    const result = await window.electronAPI.calendar?.verifyAccount({
      id: account.id,
      username: account.username,
      provider: account.provider,
      serverUrl
    })
    const status: AccountTestStatus = result?.success ? 'success' : 'failed'
    await configStore.updateCalendarAccountStatus(account.id, status, result?.message)
  } catch (error) {
    await configStore.updateCalendarAccountStatus(account.id, 'failed', error instanceof Error ? error.message : t('calendarSettings.testFailed'))
  } finally {
    verifyingAccounts.value.delete(account.id)
  }
}

// 验证所有账户（串行执行，避免并发连接过多）
const verifyAllAccounts = async () => {
  for (const account of accounts.value) {
    await verifyAccount(account)
  }
}

// 格式化相对时间
const formatRelativeTime = (timestamp?: number): string => {
  if (!timestamp) return ''
  const diff = Date.now() - timestamp
  const minutes = Math.floor(diff / 60000)
  if (minutes < 1) return t('calendarSettings.justNow')
  if (minutes < 60) return t('calendarSettings.minutesAgo', { n: minutes })
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return t('calendarSettings.hoursAgo', { n: hours })
  const days = Math.floor(hours / 24)
  return t('calendarSettings.daysAgo', { n: days })
}

const syncDesc = computed(() => {
  const status = lastSyncedAt.value
    ? t('calendarSettings.lastSynced', { time: formatRelativeTime(lastSyncedAt.value) })
    : t('calendarSettings.neverSynced')
  return `${t('calendarSettings.syncHint')} · ${status}`
})
</script>

<template>
  <div class="calendar-settings">
    <SettingsPage
      :title="t('calendarSettings.title')"
      :desc="t('calendarSettings.description')"
    >
      <template #actions>
        <button class="btn btn-primary btn-sm calendar-action-btn" @click="openNewAccount">
          <Plus :size="14" />
          {{ t('calendarSettings.addAccount') }}
        </button>
      </template>

      <!-- 上组：账户列表 -->
      <SettingsGroup
        :title="accounts.length > 0 ? t('calendarSettings.accountCount', { n: accounts.length }) : undefined"
        variant="plain"
      >
        <template v-if="accounts.length > 0" #actions>
          <button
            class="btn btn-outline btn-sm calendar-action-btn"
            @click="verifyAllAccounts"
            :disabled="verifyingAccounts.size > 0"
          >
            <ShieldCheck :size="14" />
            {{ t('calendarSettings.verifyAll') }}
          </button>
        </template>

        <div class="account-list">
          <div v-if="accounts.length === 0" class="empty-state">
            <Calendar :size="40" class="empty-icon" />
            <p>{{ t('calendarSettings.noAccounts') }}</p>
            <button class="btn btn-outline btn-sm calendar-action-btn" @click="openNewAccount">
              <Plus :size="14" />
              {{ t('calendarSettings.addFirstAccount') }}
            </button>
          </div>

          <div
            v-for="account in accounts"
            :key="account.id"
            class="account-card"
          >
            <div class="account-icon">
              {{ getProviderIcon(account.provider) }}
            </div>
            <div class="account-info">
              <div class="account-name">
                {{ account.name }}
                <span
                  v-if="account.lastTestStatus"
                  class="status-dot"
                  :class="account.lastTestStatus"
                  :title="account.lastTestMessage || ''"
                ></span>
              </div>
              <div class="account-username">{{ account.username }}</div>
              <div class="account-meta">
                <span class="provider-tag">{{ getProviderLabel(account.provider) }}</span>
                <span v-if="account.lastTestStatus === 'success'" class="status-tag success">
                  {{ t('calendarSettings.statusOk') }}
                </span>
                <span v-else-if="account.lastTestStatus === 'failed'" class="status-tag error" :title="account.lastTestMessage">
                  {{ t('calendarSettings.statusFailed') }}
                </span>
                <span v-else class="status-tag unknown">
                  {{ t('calendarSettings.statusUnknown') }}
                </span>
                <span v-if="account.lastTestTime" class="test-time">
                  {{ formatRelativeTime(account.lastTestTime) }}
                </span>
              </div>
            </div>
            <div class="account-actions">
              <button
                class="btn-icon"
                @click="verifyAccount(account)"
                :disabled="verifyingAccounts.has(account.id)"
                :title="t('calendarSettings.verify')"
              >
                <Loader2 v-if="verifyingAccounts.has(account.id)" :size="16" class="spin" />
                <ShieldCheck v-else :size="16" />
              </button>
              <button class="btn-icon" @click="openEditAccount(account)" :title="t('common.edit')">
                <Pencil :size="16" />
              </button>
              <button class="btn-icon danger" @click="deleteAccount(account)" :title="t('common.delete')">
                <Trash2 :size="16" />
              </button>
            </div>
          </div>
        </div>
      </SettingsGroup>

      <!-- 下组：显示与同步设置 -->
      <SettingsGroup :title="t('calendarSettings.preferencesGroupTitle')">
        <SettingRow
          :label="t('calendarSettings.defaultDurationTitle')"
          :desc="t('calendarSettings.defaultDurationHint')"
        >
          <div class="control-slot">
            <AppSelect
              class="slot-select"
              :modelValue="String(configStore.calendarDefaultDurationMinutes)"
              :options="defaultDurationOptions"
              @update:modelValue="onDefaultDurationChange"
            />
          </div>
        </SettingRow>

        <SettingRow
          :label="t('calendarSettings.visibleHoursTitle')"
          :desc="t('calendarSettings.visibleHoursHint')"
        >
          <div class="control-slot control-slot-range">
            <AppSelect
              class="slot-select-half"
              :modelValue="String(configStore.calendarDayStartHour)"
              :options="dayStartHourOptions"
              @update:modelValue="onDayStartHourChange"
            />
            <span class="hour-range-sep">{{ t('calendarSettings.visibleHoursTo') }}</span>
            <AppSelect
              class="slot-select-half"
              :modelValue="String(configStore.calendarDayEndHour)"
              :options="dayEndHourOptions"
              @update:modelValue="onDayEndHourChange"
            />
          </div>
        </SettingRow>

        <SettingRow
          v-if="accounts.length > 0"
          :label="t('calendarSettings.syncTitle')"
          :desc="syncDesc"
        >
          <div class="control-slot">
            <AppSelect
              class="slot-select-flex"
              :modelValue="String(syncIntervalMinutes)"
              :options="syncIntervalOptions"
              @update:modelValue="onSyncIntervalChange"
            />
            <button
              class="btn btn-outline btn-sm calendar-action-btn"
              @click="syncCalendarNow"
              :disabled="syncingNow"
            >
              <Loader2 v-if="syncingNow" :size="14" class="spin" />
              <RefreshCw v-else :size="14" />
              {{ syncingNow ? t('calendarSettings.syncing') : t('calendarSettings.syncNow') }}
            </button>
          </div>
        </SettingRow>
      </SettingsGroup>
    </SettingsPage>

    <!-- 添加/编辑表单弹窗 -->
    <div v-if="showForm" class="form-overlay">
      <div class="form-modal">
        <div class="form-header">
          <h4>{{ editingAccount ? t('calendarSettings.editAccount') : t('calendarSettings.addAccount') }}</h4>
          <button class="btn-icon" @click="showForm = false">
            <X :size="18" />
          </button>
        </div>

        <div class="form-body">
          <!-- 显示名称 -->
          <div class="form-group">
            <label>{{ t('calendarSettings.accountName') }}</label>
            <input
              v-model="formData.name"
              type="text"
              :placeholder="t('calendarSettings.accountNamePlaceholder')"
            />
          </div>

          <!-- 服务商选择 -->
          <div class="form-group">
            <label>{{ t('calendarSettings.provider') }}</label>
            <AppSelect
              :model-value="formData.provider || ''"
              :options="providerOptions.map(option => ({ value: option.value, label: `${option.icon} ${option.label}` }))"
              size="field"
              block
              @update:model-value="formData.provider = $event as CalendarProvider; onProviderChange()"
            />
          </div>

          <!-- 自定义服务器配置 -->
          <div v-if="formData.provider === 'caldav'" class="server-config">
            <div class="form-group">
              <label>CalDAV {{ t('calendarSettings.serverUrl') }}</label>
              <input v-model="formData.serverUrl" type="text" placeholder="https://caldav.example.com" />
            </div>
          </div>

          <!-- 用户名 -->
          <div class="form-group">
            <label>{{ t('calendarSettings.username') }}</label>
            <input
              v-model="formData.username"
              type="text"
              :placeholder="t('calendarSettings.usernamePlaceholder')"
            />
          </div>

          <!-- 密码 -->
          <div class="form-group">
            <label>
              {{ t('calendarSettings.password') }}
              <span v-if="editingAccount" class="optional">({{ t('calendarSettings.leaveEmptyToKeep') }})</span>
            </label>
            <input
              v-model="formData.password"
              type="password"
              :placeholder="editingAccount ? t('calendarSettings.passwordPlaceholderEdit') : t('calendarSettings.passwordPlaceholder')"
            />
            <p class="form-hint">
              {{ formData.provider === 'wecom' ? t('calendarSettings.wecomPasswordHint') : t('calendarSettings.passwordHint') }}
            </p>
          </div>

          <!-- 测试连接 -->
          <div class="test-section">
            <button
              class="btn btn-outline"
              @click="testConnection"
              :disabled="testingConnection"
            >
              <span v-if="testingConnection" class="spinner"></span>
              {{ testingConnection ? t('calendarSettings.testing') : t('calendarSettings.testConnection') }}
            </button>
            <div v-if="testResult" class="test-result" :class="{ success: testResult.success, error: !testResult.success }">
              <CheckCircle v-if="testResult.success" :size="16" />
              <AlertCircle v-else :size="16" />
              {{ testResult.message }}
            </div>
          </div>
        </div>

        <div class="form-footer">
          <button class="btn btn-outline" @click="showForm = false">
            {{ t('common.cancel') }}
          </button>
          <button class="btn btn-primary" @click="saveAccount">
            {{ t('common.save') }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.calendar-settings {
  display: flex;
  flex-direction: column;
}

/* 统一操作按钮尺寸（与下拉框同高） */
.calendar-action-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 30px;
  padding: 0 11px;
  font-size: 12px;
  line-height: 1;
  border-radius: var(--radius-sm);
  white-space: nowrap;
  flex-shrink: 0;
  box-sizing: border-box;
}

/* 账户列表 */
.account-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.empty-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 28px 20px;
  background: var(--bg-surface);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-md);
  color: var(--text-muted);
  text-align: center;
}

.empty-icon {
  opacity: 0.35;
  margin-bottom: 10px;
}

.empty-state p {
  margin: 0 0 14px;
  font-size: 13px;
}

.account-card {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 12px 14px;
  background: var(--bg-surface);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-md);
  transition: border-color 0.2s ease;
}

.account-card:hover {
  border-color: color-mix(in srgb, var(--accent-primary) 50%, var(--border-color));
}

.account-icon {
  font-size: 24px;
  width: 44px;
  height: 44px;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--bg-primary);
  border-radius: 8px;
  flex-shrink: 0;
}

.account-info {
  flex: 1;
  min-width: 0;
}

.account-name {
  font-size: 14px;
  font-weight: 600;
  color: var(--text-primary);
  margin-bottom: 2px;
}

.account-username {
  font-size: 12px;
  color: var(--text-secondary);
  margin-bottom: 6px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.account-meta {
  display: flex;
  align-items: center;
  gap: 8px;
}

.provider-tag {
  font-size: 11px;
  padding: 1px 7px;
  border-radius: 4px;
  background: var(--bg-primary);
  color: var(--text-muted);
}

/* 设置行右侧控件槽：统一宽 256px、高 30px，三行左缘与右缘对齐 */
.control-slot {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 256px;
  flex-shrink: 0;
}

.control-slot-range {
  gap: 6px;
}

.slot-select {
  width: 100%;
}

.slot-select-half,
.slot-select-flex {
  flex: 1;
  min-width: 0;
}

.control-slot :deep(.app-select-trigger) {
  height: 30px;
  min-width: 0;
  padding: 0 10px;
  font-size: 12px;
  box-sizing: border-box;
}

.hour-range-sep {
  font-size: 12px;
  color: var(--text-muted);
  flex-shrink: 0;
}

/* 状态圆点 */
.status-dot {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  margin-left: 6px;
  vertical-align: middle;
}

.status-dot.success {
  background: var(--brand-vital);
  box-shadow: 0 0 4px rgba(var(--brand-vital-rgb), 0.4);
}

.status-dot.failed {
  background: var(--color-error);
  box-shadow: 0 0 4px rgba(var(--color-error-rgb), 0.4);
}

.status-dot.unknown {
  background: var(--text-muted);
  opacity: 0.5;
}

/* 状态标签 */
.status-tag {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 4px;
}

.status-tag.success {
  background: rgba(var(--color-success-rgb), 0.15);
  color: var(--color-success);
}

.status-tag.error {
  background: rgba(var(--color-error-rgb), 0.15);
  color: var(--color-error);
}

.status-tag.unknown {
  background: var(--bg-primary);
  color: var(--text-muted);
}

.test-time {
  font-size: 11px;
  color: var(--text-muted);
}

/* 旋转动画 */
.spin {
  animation: spin 1s linear infinite;
}

.account-actions {
  display: flex;
  gap: 4px;
}

.btn-icon {
  width: 32px;
  height: 32px;
  display: flex;
  align-items: center;
  justify-content: center;
  background: transparent;
  border: none;
  border-radius: 6px;
  color: var(--text-secondary);
  cursor: pointer;
  transition: all 0.2s ease;
}

.btn-icon:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.btn-icon.danger:hover {
  background: rgba(var(--color-error-rgb), 0.1);
  color: var(--color-error);
}

/* 表单弹窗 */
.form-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.6);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 2000;
  animation: calendarFadeIn 0.2s ease;
}

.form-modal {
  width: 480px;
  max-width: 90vw;
  max-height: 85vh;
  background: var(--bg-secondary);
  border-radius: 12px;
  box-shadow: 0 25px 50px rgba(0, 0, 0, 0.4);
  display: flex;
  flex-direction: column;
  animation: calendarSlideIn 0.2s ease;
}

.form-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 16px 20px;
  border-bottom: 1px solid var(--border-color);
}

.form-header h4 {
  font-size: 16px;
  font-weight: 600;
  margin: 0;
}

.form-body {
  padding: 20px;
  overflow-y: auto;
  flex: 1;
}

.form-group {
  margin-bottom: 16px;
}

.form-group label {
  display: block;
  font-size: 13px;
  font-weight: 500;
  color: var(--text-secondary);
  margin-bottom: 6px;
}

.form-group input[type="text"],
.form-group input[type="password"],
.form-group select {
  width: 100%;
  padding: 10px 12px;
  font-size: 14px;
  background: var(--bg-primary);
  border: 1px solid var(--border-color);
  border-radius: 8px;
  color: var(--text-primary);
  transition: all 0.2s ease;
}

.form-group input:focus,
.form-group select:focus {
  outline: none;
  border-color: var(--accent-primary);
  box-shadow: 0 0 0 3px rgba(var(--accent-primary-rgb), 0.1);
}

.form-group .optional {
  font-weight: 400;
  color: var(--text-muted);
  font-size: 12px;
}

.form-hint {
  font-size: 12px;
  color: var(--text-muted);
  margin-top: 6px;
  line-height: 1.4;
}

.server-config {
  padding: 16px;
  background: var(--bg-tertiary);
  border-radius: 8px;
  margin-bottom: 16px;
}

/* 测试连接 */
.test-section {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 16px;
  background: var(--bg-tertiary);
  border-radius: 8px;
  margin-top: 8px;
}

.test-result {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
}

.test-result.success {
  color: var(--color-success);
}

.test-result.error {
  color: var(--color-error);
}

.spinner {
  width: 14px;
  height: 14px;
  border: 2px solid var(--border-color);
  border-top-color: var(--accent-primary);
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
  margin-right: 6px;
}

@keyframes spin {
  to { transform: rotate(360deg); }
}

.form-footer {
  display: flex;
  justify-content: flex-end;
  gap: 12px;
  padding: 16px 20px;
  border-top: 1px solid var(--border-color);
}

@keyframes calendarFadeIn {
  from { opacity: 0; }
  to { opacity: 1; }
}

@keyframes calendarSlideIn {
  from {
    transform: translateY(-20px);
    opacity: 0;
  }
  to {
    transform: translateY(0);
    opacity: 1;
  }
}
</style>
