<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { Plus, Pencil, Trash2, X, Mail, CheckCircle, AlertCircle, ShieldCheck, Loader2 } from 'lucide-vue-next'
import { useConfigStore, type EmailAccount, type EmailProvider, type AccountTestStatus, EMAIL_PROVIDER_CONFIGS } from '../../stores/config'
import { showConfirm, showAlert } from '../../composables/useConfirm'
import AppSelect from '../common/AppSelect.vue'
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

onMounted(() => {
  document.addEventListener('keydown', handleKeydown, true)
})

onUnmounted(() => {
  document.removeEventListener('keydown', handleKeydown, true)
})

// 状态
const showForm = ref(false)
const editingAccount = ref<EmailAccount | null>(null)
const testingConnection = ref(false)
const testResult = ref<{ success: boolean; message: string } | null>(null)

// 表单数据
const formData = ref<Partial<EmailAccount> & { password?: string }>({
  name: '',
  email: '',
  provider: 'gmail',
  authType: 'password',
  password: '',
  imapHost: '',
  imapPort: 993,
  smtpHost: '',
  smtpPort: 465,
  smtpSecure: true,
  rejectUnauthorized: true
})

// 计算属性
const accounts = computed(() => configStore.emailAccounts)

// 服务商选项
const providerOptions: { value: EmailProvider; label: string; icon: string }[] = [
  { value: 'gmail', label: 'Gmail', icon: '📧' },
  { value: 'outlook', label: 'Outlook / Hotmail', icon: '📨' },
  { value: 'qq', label: 'QQ 邮箱', icon: '🐧' },
  { value: '163', label: '163 邮箱', icon: '📬' },
  { value: 'custom', label: '自定义服务器', icon: '⚙️' }
]

// 重置表单
const resetForm = () => {
  formData.value = {
    name: '',
    email: '',
    provider: 'gmail',
    authType: 'password',
    password: '',
    imapHost: '',
    imapPort: 993,
    smtpHost: '',
    smtpPort: 465,
    smtpSecure: true,
    rejectUnauthorized: true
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
const openEditAccount = async (account: EmailAccount) => {
  editingAccount.value = account
  formData.value = {
    ...account,
    password: '', // 密码不回显，需要重新输入才会更新
    // 确保旧账户有默认值
    rejectUnauthorized: account.rejectUnauthorized !== false
  }
  testResult.value = null
  showForm.value = true
}

// 服务商变更时自动填充服务器配置
const onProviderChange = () => {
  const provider = formData.value.provider
  if (provider && provider !== 'custom') {
    const config = EMAIL_PROVIDER_CONFIGS[provider]
    formData.value.imapHost = config.imapHost
    formData.value.imapPort = config.imapPort
    formData.value.smtpHost = config.smtpHost
    formData.value.smtpPort = config.smtpPort
    formData.value.smtpSecure = config.smtpSecure
  }
}

// 保存账户
const saveAccount = async () => {
  if (!formData.value.name || !formData.value.email) {
    return
  }

  // 自定义服务器需要填写服务器地址
  if (formData.value.provider === 'custom') {
    if (!formData.value.imapHost || !formData.value.smtpHost) {
      await showAlert(t('common.warning'), t('emailSettings.serverRequired'))
      return
    }
  }

  // 新建账户必须填写密码
  if (!editingAccount.value && !formData.value.password) {
    await showAlert(t('common.warning'), t('emailSettings.passwordRequired'))
    return
  }

  try {
    if (editingAccount.value) {
      // 若输入了新密码，先写入密钥链，再同步账户配置（避免传感器热重连时读不到新密码）
      if (formData.value.password) {
        await window.electronAPI.email?.setCredential(editingAccount.value.id, formData.value.password)
      }

      // 更新账户
      const updatedAccount: EmailAccount = {
        ...editingAccount.value,
        name: formData.value.name!,
        email: formData.value.email!,
        provider: formData.value.provider!,
        authType: formData.value.authType!,
        imapHost: formData.value.imapHost,
        imapPort: formData.value.imapPort,
        smtpHost: formData.value.smtpHost,
        smtpPort: formData.value.smtpPort,
        smtpSecure: formData.value.smtpSecure,
        rejectUnauthorized: formData.value.rejectUnauthorized
      }
      await configStore.updateEmailAccount(updatedAccount)
    } else {
      // 新建账户：先写凭据再同步账户，确保传感器首次连接就能读到密码
      const newAccount: EmailAccount = {
        id: uuidv4(),
        name: formData.value.name!,
        email: formData.value.email!,
        provider: formData.value.provider!,
        authType: formData.value.authType!,
        imapHost: formData.value.imapHost,
        imapPort: formData.value.imapPort,
        smtpHost: formData.value.smtpHost,
        smtpPort: formData.value.smtpPort,
        smtpSecure: formData.value.smtpSecure,
        rejectUnauthorized: formData.value.rejectUnauthorized
      }
      if (formData.value.password) {
        await window.electronAPI.email?.setCredential(newAccount.id, formData.value.password)
      }
      try {
        await configStore.addEmailAccount(newAccount)
      } catch (err) {
        if (formData.value.password) {
          await window.electronAPI.email?.deleteCredential(newAccount.id).catch(() => {})
        }
        throw err
      }
    }

    showForm.value = false
    resetForm()
  } catch (error) {
    console.error('Failed to save email account:', error)
    await showAlert(t('common.error'), t('emailSettings.saveFailed'))
  }
}

// 删除账户
const deleteAccount = async (account: EmailAccount) => {
  const confirmed = await showConfirm({
    type: 'danger',
    title: t('common.delete'),
    message: t('emailSettings.confirmDelete', { name: account.name }),
    confirmText: t('common.delete'),
  })
  if (!confirmed) {
    return
  }

  try {
    await configStore.deleteEmailAccount(account.id)
  } catch (error) {
    console.error('Failed to delete email account:', error)
  }
}

// 测试连接
const testConnection = async () => {
  if (!formData.value.email || !formData.value.password) {
    testResult.value = {
      success: false,
      message: t('emailSettings.testNeedPassword')
    }
    return
  }

  testingConnection.value = true
  testResult.value = null

  try {
    const result = await window.electronAPI.email?.testConnection({
      email: formData.value.email,
      password: formData.value.password,
      provider: formData.value.provider,
      imapHost: formData.value.imapHost,
      imapPort: formData.value.imapPort,
      smtpHost: formData.value.smtpHost,
      smtpPort: formData.value.smtpPort,
      smtpSecure: formData.value.smtpSecure,
      rejectUnauthorized: formData.value.rejectUnauthorized
    })

    testResult.value = result || { success: false, message: t('emailSettings.testFailed') }
  } catch (error) {
    testResult.value = {
      success: false,
      message: error instanceof Error ? error.message : t('emailSettings.testFailed')
    }
  } finally {
    testingConnection.value = false
  }
}

// 获取服务商显示名称
const getProviderLabel = (provider: EmailProvider): string => {
  const option = providerOptions.find(p => p.value === provider)
  return option?.label || provider
}

// 获取服务商图标
const getProviderIcon = (provider: EmailProvider): string => {
  const option = providerOptions.find(p => p.value === provider)
  return option?.icon || '📧'
}

// 验证中的账户 ID 集合
const verifyingAccounts = ref<Set<string>>(new Set())

// 验证已保存的账户连接
const verifyAccount = async (account: EmailAccount) => {
  verifyingAccounts.value.add(account.id)
  try {
    const serverConfig = configStore.getEmailServerConfig(account)
    const result = await window.electronAPI.email?.verifyAccount({
      id: account.id,
      email: account.email,
      provider: account.provider,
      imapHost: serverConfig.imapHost,
      imapPort: serverConfig.imapPort,
      smtpHost: serverConfig.smtpHost,
      smtpPort: serverConfig.smtpPort,
      smtpSecure: serverConfig.smtpSecure,
      rejectUnauthorized: account.rejectUnauthorized
    })
    const status: AccountTestStatus = result?.success ? 'success' : 'failed'
    await configStore.updateEmailAccountStatus(account.id, status, result?.message)
  } catch (error) {
    await configStore.updateEmailAccountStatus(account.id, 'failed', error instanceof Error ? error.message : t('emailSettings.testFailed'))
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
  if (minutes < 1) return t('emailSettings.justNow')
  if (minutes < 60) return t('emailSettings.minutesAgo', { n: minutes })
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return t('emailSettings.hoursAgo', { n: hours })
  const days = Math.floor(hours / 24)
  return t('emailSettings.daysAgo', { n: days })
}
</script>

<template>
  <div class="email-settings">
    <div class="settings-section">
      <div class="section-header">
        <h4>{{ t('emailSettings.title') }}</h4>
        <button class="btn btn-primary btn-sm" @click="openNewAccount">
          <Plus :size="14" />
          {{ t('emailSettings.addAccount') }}
        </button>
      </div>

      <p class="section-desc">
        {{ t('emailSettings.description') }}
      </p>

      <!-- 账户概览 -->
      <div v-if="accounts.length > 0" class="status-summary">
        <span class="summary-count">{{ t('emailSettings.accountCount', { n: accounts.length }) }}</span>
        <button class="btn btn-outline btn-sm" @click="verifyAllAccounts" :disabled="verifyingAccounts.size > 0">
          <ShieldCheck :size="14" />
          {{ t('emailSettings.verifyAll') }}
        </button>
      </div>

      <!-- 账户列表 -->
      <div class="account-list">
      <div v-if="accounts.length === 0" class="empty-state">
        <Mail :size="48" class="empty-icon" />
        <p>{{ t('emailSettings.noAccounts') }}</p>
        <button class="btn btn-outline" @click="openNewAccount">
          <Plus :size="16" />
          {{ t('emailSettings.addFirstAccount') }}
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
          <div class="account-email">{{ account.email }}</div>
          <div class="account-meta">
            <span class="provider-tag">{{ getProviderLabel(account.provider) }}</span>
            <span class="auth-tag">{{ account.authType === 'oauth2' ? 'OAuth2' : t('emailSettings.passwordAuth') }}</span>
            <span v-if="account.lastTestStatus === 'success'" class="status-tag success">
              {{ t('emailSettings.statusOk') }}
            </span>
            <span v-else-if="account.lastTestStatus === 'failed'" class="status-tag error" :title="account.lastTestMessage">
              {{ t('emailSettings.statusFailed') }}
            </span>
            <span v-else class="status-tag unknown">
              {{ t('emailSettings.statusUnknown') }}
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
            :title="t('emailSettings.verify')"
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
    </div>

    <!-- 添加/编辑表单弹窗 -->
    <div v-if="showForm" class="form-overlay">
      <div class="form-modal">
        <div class="form-header">
          <h4>{{ editingAccount ? t('emailSettings.editAccount') : t('emailSettings.addAccount') }}</h4>
          <button class="btn-icon" @click="showForm = false">
            <X :size="18" />
          </button>
        </div>

        <div class="form-body">
          <!-- 显示名称 -->
          <div class="form-group">
            <label>{{ t('emailSettings.accountName') }}</label>
            <input
              v-model="formData.name"
              type="text"
              :placeholder="t('emailSettings.accountNamePlaceholder')"
            />
          </div>

          <!-- 邮箱地址 -->
          <div class="form-group">
            <label>{{ t('emailSettings.emailAddress') }}</label>
            <input
              v-model="formData.email"
              type="email"
              :placeholder="t('emailSettings.emailPlaceholder')"
            />
          </div>

          <!-- 服务商选择 -->
          <div class="form-group">
            <label>{{ t('emailSettings.provider') }}</label>
            <AppSelect
              :model-value="formData.provider || ''"
              :options="providerOptions.map(option => ({ value: option.value, label: `${option.icon} ${option.label}` }))"
              size="field"
              block
              @update:model-value="formData.provider = $event as EmailProvider; onProviderChange()"
            />
          </div>

          <!-- 自定义服务器配置 -->
          <div v-if="formData.provider === 'custom'" class="server-config">
            <div class="form-row">
              <div class="form-group">
                <label>IMAP {{ t('emailSettings.server') }}</label>
                <input v-model="formData.imapHost" type="text" placeholder="imap.example.com" />
              </div>
              <div class="form-group small">
                <label>{{ t('emailSettings.port') }}</label>
                <input v-model.number="formData.imapPort" type="number" placeholder="993" />
              </div>
            </div>
            <div class="form-row">
              <div class="form-group">
                <label>SMTP {{ t('emailSettings.server') }}</label>
                <input v-model="formData.smtpHost" type="text" placeholder="smtp.example.com" />
              </div>
              <div class="form-group small">
                <label>{{ t('emailSettings.port') }}</label>
                <input v-model.number="formData.smtpPort" type="number" placeholder="465" />
              </div>
            </div>
            <div class="form-group checkbox-group">
              <label>
                <input v-model="formData.smtpSecure" type="checkbox" />
                {{ t('emailSettings.useSSL') }}
              </label>
            </div>
            <div class="form-group checkbox-group">
              <label>
                <input v-model="formData.rejectUnauthorized" type="checkbox" />
                {{ t('emailSettings.verifyCertificate') }}
              </label>
              <p class="form-hint">
                {{ t('emailSettings.verifyCertificateHint') }}
              </p>
            </div>
          </div>

          <!-- 密码 -->
          <div class="form-group">
            <label>
              {{ t('emailSettings.password') }}
              <span v-if="editingAccount" class="optional">({{ t('emailSettings.leaveEmptyToKeep') }})</span>
            </label>
            <input
              v-model="formData.password"
              type="password"
              :placeholder="editingAccount ? t('emailSettings.passwordPlaceholderEdit') : t('emailSettings.passwordPlaceholder')"
            />
            <p class="form-hint">
              {{ t('emailSettings.passwordHint') }}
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
              {{ testingConnection ? t('emailSettings.testing') : t('emailSettings.testConnection') }}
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
.email-settings {
  display: flex;
  flex-direction: column;
  gap: 20px;
}


.section-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-height: 28px;
  margin-bottom: 8px;
}

.section-header h4 {
  font-size: 14px;
  font-weight: 600;
}

.section-desc {
  font-size: 12px;
  color: var(--text-muted);
  line-height: 1.5;
  margin-bottom: 16px;
}

/* 账户列表 */
.account-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.empty-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 40px 20px;
  color: var(--text-muted);
  text-align: center;
}

.empty-icon {
  opacity: 0.3;
  margin-bottom: 16px;
}

.empty-state p {
  margin-bottom: 16px;
}

.account-card {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 12px;
  background: var(--bg-secondary);
  border: 1px solid var(--border-color);
  border-radius: 8px;
  transition: all 0.2s ease;
}

.account-card:hover {
  border-color: var(--accent-primary);
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.1);
}

.account-icon {
  font-size: 28px;
  width: 48px;
  height: 48px;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--bg-primary);
  border-radius: 10px;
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

.account-email {
  font-size: 13px;
  color: var(--text-secondary);
  margin-bottom: 6px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.account-meta {
  display: flex;
  gap: 8px;
}

.provider-tag,
.auth-tag {
  font-size: 11px;
  padding: 2px 8px;
  border-radius: 4px;
  background: var(--bg-primary);
  color: var(--text-muted);
}

/* 账户概览 */
.status-summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 14px;
  background: var(--bg-secondary);
  border: 1px solid var(--border-color);
  border-radius: 8px;
  margin-bottom: 12px;
}

.summary-count {
  font-size: 13px;
  color: var(--text-secondary);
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
  animation: emailFadeIn 0.2s ease;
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
  animation: emailSlideIn 0.2s ease;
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
.form-group input[type="email"],
.form-group input[type="password"],
.form-group input[type="number"],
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

.form-row {
  display: flex;
  gap: 12px;
}

.form-row .form-group {
  flex: 1;
}

.form-row .form-group.small {
  flex: 0 0 100px;
}

.checkbox-group label {
  display: flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
}

.checkbox-group input[type="checkbox"] {
  width: 16px;
  height: 16px;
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

@keyframes emailFadeIn {
  from { opacity: 0; }
  to { opacity: 1; }
}

@keyframes emailSlideIn {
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

