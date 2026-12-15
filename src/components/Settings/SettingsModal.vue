<script setup lang="ts">
import { ref, onMounted, onUnmounted, computed, nextTick, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { X } from 'lucide-vue-next'
import { useConfigStore } from '../../stores/config'
import { oemConfig } from '../../config/oem.config'
import type { LocaleType } from '../../i18n'
import { getLocale } from '../../i18n'
import { getDownloadPageUrl, getWebsiteUrl, getChangelogPageUrl } from '../../config/urls'
import { getReleaseSummary } from '../../utils/releaseMeta'
import { showConfirm } from '../../composables/useConfirm'
import AiSettings from './AiSettings.vue'
import AiRulesSettings from './AiRulesSettings.vue'
import ThemeSettings from './ThemeSettings.vue'
import TerminalSettings from './TerminalSettings.vue'
import DataSettings from './DataSettings.vue'
import McpSettings from './McpSettings.vue'
import KnowledgeSettings from './KnowledgeSettings.vue'
import GeneralSettings from './GeneralSettings.vue'
import VoiceSettings from './VoiceSettings.vue'
import DiagnosticsSettings from './DiagnosticsSettings.vue'
import EmailSettings from './EmailSettings.vue'
import CalendarSettings from './CalendarSettings.vue'
import SkillSettings from './SkillSettings.vue'
import BrowserBridgeSettings from './BrowserBridgeSettings.vue'
import ComputerUseSettings from './ComputerUseSettings.vue'
import GatewaySettings from './GatewaySettings.vue'
import IMSettings from './IMSettings.vue'
import BastionSettings from './BastionSettings.vue'
import CommandRulesSettings from './CommandRulesSettings.vue'
import RiskPolicySettings from './RiskPolicySettings.vue'
import ShortcutSettings from './ShortcutSettings.vue'
import PluginSettings from './PluginSettings.vue'
import { provideUnsavedGuard } from './composables/useUnsavedGuard'
import sailfishLogo from 'virtual:oem-app-logo'
import { oemResolved } from '@shared/oem-resolve'

const { t, locale } = useI18n()

// Props
const props = defineProps<{
  initialTab?: string
  initialSection?: string
  pendingInstallSkillId?: string
}>()

const emit = defineEmits<{
  close: []
  restartSetup: []
  openFeedback: []
}>()

const configStore = useConfigStore()

type SettingsTab = 'ai' | 'aiRules' | 'mcp' | 'plugins' | 'skills' | 'knowledge' | 'email' | 'calendar' | 'im' | 'bastion' | 'gateway' | 'browserBridge' | 'computerUse' | 'theme' | 'terminal' | 'shortcuts' | 'data' | 'commandRules' | 'riskPolicy' | 'general' | 'voice' | 'diagnostics' | 'about'
// 默认选中「通用」（__STEAM_BUILD__ 由 vite define 注入）
const isSteamBuild = __STEAM_BUILD__
const activeTab = ref<SettingsTab>('general')
const appVersion = ref<string>('')
const showConfirmDialog = ref(false)

// 更新相关状态
const updateStatus = ref<UpdateStatusInfo>({ status: 'idle' })
const showUnlockAnimation = ref(false)
const showBadgeWithAnimation = ref(false)
const aboutContentRef = ref<HTMLElement | null>(null)
const qqGroupCopied = ref(false)

const inAppUpdateEnabled = oemResolved.inAppUpdateEnabled
const contactEmail = oemResolved.links.contactEmail
const licenseUrl = oemResolved.links.license
const qqGroupNumber = oemResolved.links.qqGroup

const writeClipboardReliable = async (text: string): Promise<boolean> => {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    try {
      const textarea = document.createElement('textarea')
      textarea.value = text
      textarea.style.cssText = 'position:fixed;opacity:0;left:-9999px'
      document.body.appendChild(textarea)
      textarea.select()
      const ok = document.execCommand('copy')
      document.body.removeChild(textarea)
      return ok
    } catch {
      return false
    }
  }
}

const copyQQGroup = async () => {
  const ok = qqGroupNumber ? await writeClipboardReliable(qqGroupNumber) : false
  if (ok) {
    qqGroupCopied.value = true
    setTimeout(() => { qqGroupCopied.value = false }, 2000)
  }
}

// 平台检测 - macOS 上仅支持检查更新 + 手动下载（无公证签名，不支持自动更新）
const isMac = computed(() => navigator.platform.toLowerCase().includes('mac'))
const downloadPageUrl = computed(() => getDownloadPageUrl(locale.value as LocaleType))
const changelogPageUrl = computed(() => getChangelogPageUrl(locale.value as LocaleType))
const websiteUrl = computed(() => getWebsiteUrl(locale.value as LocaleType))
const releaseSummary = ref('')

// 品牌信息
const brandName = computed(() => {
  const locale = getLocale()
  return locale === 'zh-CN' ? oemConfig.brand.name.zh : oemConfig.brand.name.en
})

const brandCopyright = computed(() => {
  const locale = getLocale()
  return locale === 'zh-CN' ? oemConfig.brand.copyright.zh : oemConfig.brand.copyright.en
})

// 赞助状态
const isSponsor = computed(() => configStore.isSponsor)
const showSponsor = computed(() => oemConfig.features.showSponsor)
const showFireworks = ref(false)

// 烟花数据 - 丰富多彩的烟花效果
const fireworkColors = ['#ff0044', '#ffd700', '#00ff88', '#ff6b6b', '#4ecdc4', '#a855f7', '#ff9f43', '#00ffcc', '#ff0066', '#ff1493', '#00ffff', '#ff4500']
const fireworksWave1 = Array.from({ length: 12 }, (_, i) => ({
  color: fireworkColors[i % fireworkColors.length],
  height: `${50 + Math.random() * 35}vh`,
  left: `${5 + i * 8}%`
}))
const fireworksWave2 = Array.from({ length: 10 }, (_, i) => ({
  color: fireworkColors[(i + 4) % fireworkColors.length],
  height: `${50 + Math.random() * 35}vh`,
  left: `${8 + i * 9}%`
}))
const fireworksWave3 = Array.from({ length: 10 }, (_, i) => ({
  color: fireworkColors[(i + 7) % fireworkColors.length],
  height: `${50 + Math.random() * 35}vh`,
  left: `${3 + i * 10}%`
}))
const shootingStars = [
  { color: '#ff6b6b', left: '20%', top: '10%' },
  { color: '#ffd700', left: '70%', top: '15%' },
  { color: '#4ecdc4', left: '40%', top: '8%' },
  { color: '#a855f7', left: '85%', top: '20%' },
  { color: '#00ff88', left: '10%', top: '25%' },
  { color: '#ff9f43', left: '55%', top: '12%' },
  { color: '#ff0066', left: '30%', top: '18%' },
  { color: '#00ffcc', left: '75%', top: '5%' },
  { color: '#ff0044', left: '5%', top: '30%' },
  { color: '#ffd700', left: '90%', top: '8%' },
  { color: '#00ff88', left: '50%', top: '22%' },
  { color: '#a855f7', left: '15%', top: '5%' }
]

// 闪烁星星
const sparkleStars = Array.from({ length: 30 }, () => ({
  color: fireworkColors[Math.floor(Math.random() * fireworkColors.length)],
  left: `${Math.random() * 100}%`,
  top: `${Math.random() * 60}%`,
  delay: Math.random() * 8,
  size: 3 + Math.random() * 4
}))

// 多种烟花爆炸形状
// 形状1: 大圆形爆炸 (24个粒子，更大距离)
const shapeCircle = Array.from({ length: 24 }, (_, i) => {
  const angle = (i * 15) * Math.PI / 180
  const distance = 100 + Math.random() * 60
  return { tx: Math.round(Math.cos(angle) * distance), ty: Math.round(Math.sin(angle) * distance) }
})

// 形状2: 心形爆炸
const shapeHeart = Array.from({ length: 32 }, (_, i) => {
  const t = (i / 32) * Math.PI * 2
  const scale = 8
  const x = scale * 16 * Math.pow(Math.sin(t), 3)
  const y = -scale * (13 * Math.cos(t) - 5 * Math.cos(2*t) - 2 * Math.cos(3*t) - Math.cos(4*t))
  return { tx: Math.round(x), ty: Math.round(y) }
})

// 形状3: 星形爆炸 (5角星)
const shapeStar = Array.from({ length: 30 }, (_, i) => {
  const angle = (i * 12) * Math.PI / 180
  const isOuter = i % 2 === 0
  const distance = isOuter ? (120 + Math.random() * 40) : (50 + Math.random() * 20)
  return { tx: Math.round(Math.cos(angle) * distance), ty: Math.round(Math.sin(angle) * distance) }
})

// 形状4: 双层圆环爆炸
const shapeDoubleRing = [
  ...Array.from({ length: 16 }, (_, i) => {
    const angle = (i * 22.5) * Math.PI / 180
    const distance = 70 + Math.random() * 20
    return { tx: Math.round(Math.cos(angle) * distance), ty: Math.round(Math.sin(angle) * distance) }
  }),
  ...Array.from({ length: 16 }, (_, i) => {
    const angle = ((i * 22.5) + 11.25) * Math.PI / 180
    const distance = 130 + Math.random() * 30
    return { tx: Math.round(Math.cos(angle) * distance), ty: Math.round(Math.sin(angle) * distance) }
  })
]

// 形状5: 螺旋爆炸
const shapeSpiral = Array.from({ length: 28 }, (_, i) => {
  const angle = (i * 40) * Math.PI / 180
  const distance = 40 + i * 4 + Math.random() * 15
  return { tx: Math.round(Math.cos(angle) * distance), ty: Math.round(Math.sin(angle) * distance) }
})

// 形状6: 菊花爆炸（带尾迹感）
const shapeChrysanthemum = Array.from({ length: 36 }, (_, i) => {
  const angle = (i * 10) * Math.PI / 180
  const wave = Math.sin(i * 3) * 20
  const distance = 90 + wave + Math.random() * 30
  return { tx: Math.round(Math.cos(angle) * distance), ty: Math.round(Math.sin(angle) * distance) }
})

// 所有形状数组
const allShapes = [shapeCircle, shapeHeart, shapeStar, shapeDoubleRing, shapeSpiral, shapeChrysanthemum]

// 为每个烟花预分配形状
const getRandomShape = () => allShapes[Math.floor(Math.random() * allShapes.length)]
const fireworkShapes1 = fireworksWave1.map(() => getRandomShape())
const fireworkShapes2 = fireworksWave2.map(() => getRandomShape())
const fireworkShapes3 = fireworksWave3.map(() => getRandomShape())

// 平滑滚动到顶部
const smoothScrollToTop = (element: HTMLElement, duration: number = 1500): Promise<void> => {
  return new Promise((resolve) => {
    const start = element.scrollTop
    const end = 0 // 滚动到顶部
    const distance = end - start
    const startTime = performance.now()

    const easeInOutCubic = (t: number): number => {
      return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2
    }

    const scroll = (currentTime: number) => {
      const elapsed = currentTime - startTime
      const progress = Math.min(elapsed / duration, 1)
      const easeProgress = easeInOutCubic(progress)
      
      element.scrollTop = start + distance * easeProgress

      if (progress < 1) {
        requestAnimationFrame(scroll)
      } else {
        resolve()
      }
    }

    requestAnimationFrame(scroll)
  })
}

// 确认支持
const handleConfirmSupport = async () => {
  showConfirmDialog.value = false
  await configStore.setSponsorStatus(true)
  showUnlockAnimation.value = true
  showFireworks.value = true
  
  // 延长庆祝时间，让用户充分感受
  setTimeout(async () => {
    showUnlockAnimation.value = false
    
    // 等待1秒，增加戏剧感
    await new Promise(resolve => setTimeout(resolve, 1000))
    
    // 获取滚动容器并执行渐进式滚动到顶部（徽章在顶部）
    const scrollContainer = aboutContentRef.value?.closest('.settings-content') as HTMLElement
    if (scrollContainer) {
      await smoothScrollToTop(scrollContainer, 1500)
    }
    
    // 滚动完成后，显示赞助者徽章（带动画）
    showBadgeWithAnimation.value = true
  }, 4000)
  
  // 烟花持续 10 秒（三波烟花）
  setTimeout(() => {
    showFireworks.value = false
  }, 10000)
}

// 重置赞助状态（用于测试）
const resetSponsorStatus = async () => {
  const confirmed = await showConfirm({
    type: 'warning',
    title: t('common.confirm'),
    message: t('sponsor.resetConfirm'),
  })
  if (confirmed) {
    await configStore.setSponsorStatus(false)
  }
}

// 检查更新
const checkForUpdates = async () => {
  updateStatus.value = { status: 'checking' }
  const result = await window.electronAPI.updater.checkForUpdates()
  if (!result.success && result.error) {
    updateStatus.value = { status: 'error', error: result.error }
  }
}

// 下载更新（使用当前选中的源）
const downloadUpdate = async () => {
  const source = updateStatus.value.sources?.current
  const result = await window.electronAPI.updater.downloadUpdate(source)
  if (!result.success && result.error) {
    updateStatus.value = { status: 'error', error: result.error }
  }
}

// 切换下载源
const switchSource = async (source: UpdateSource) => {
  await window.electronAPI.updater.setSource(source)
}

// 获取源的显示标签
const sourceLabel = (source: UpdateSource): string => {
  const labels = updateStatus.value.sources?.labels?.[source]
  if (!labels) return source
  return getLocale() === 'zh-CN' ? labels.zh : labels.en
}

// 格式化延迟
const formatLatency = (ms: number): string => {
  if (ms === Infinity || ms >= 5000) return t('about.sourceUnreachable')
  return `${ms}ms`
}

// 安装更新并重启
const installUpdate = async () => {
  await window.electronAPI.updater.quitAndInstall()
}

// 格式化文件大小
const formatBytes = (bytes: number): string => {
  if (bytes === 0) return '0 B'
  const k = 1024
  const sizes = ['B', 'KB', 'MB', 'GB']
  const i = Math.floor(Math.log(bytes) / Math.log(k))
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i]
}

// ESC 关闭处理
const handleKeydown = (e: KeyboardEvent) => {
  if (e.key === 'Escape') {
    // 如果有内部弹窗，先关闭内部弹窗，并阻止事件继续传播
    if (showConfirmDialog.value) {
      e.stopImmediatePropagation()
      showConfirmDialog.value = false
    } else {
      void requestClose()
    }
  }
}

// 模态框引用
const modalRef = ref<HTMLElement | null>(null)

// 更新状态变化监听器清理函数
let unsubscribeUpdater: (() => void) | null = null

// Steam 版仅保留 general/theme/terminal/data/about，其它 initialTab 均 fallback 到 theme
const STEAM_TABS: SettingsTab[] = ['general', 'theme', 'terminal', 'shortcuts', 'data', 'about']
const ALL_TABS: SettingsTab[] = ['ai', 'aiRules', 'mcp', 'plugins', 'skills', 'knowledge', 'email', 'calendar', 'im', 'gateway', 'browserBridge', 'computerUse', 'bastion', 'theme', 'terminal', 'shortcuts', 'data', 'commandRules', 'riskPolicy', 'general', 'voice', 'diagnostics', 'about']

const applyInitialTab = (tabName?: string) => {
  if (tabName && ALL_TABS.includes(tabName as SettingsTab)) {
    const tab = tabName as SettingsTab
    activeTab.value = isSteamBuild && !STEAM_TABS.includes(tab) ? 'general' : tab
  }
}

// 设置已打开时，外部通过菜单切换 tab（如"关于"），需要响应 prop 变化
watch(() => props.initialTab, async (newTab) => {
  if (newTab && newTab !== activeTab.value && !(await confirmLeaveIfDirty())) return
  applyInitialTab(newTab)
})

watch(
  () => [updateStatus.value.status, updateStatus.value.info?.version, locale.value] as const,
  async ([status, version]) => {
    if ((status === 'available' || status === 'downloaded') && version) {
      releaseSummary.value = (await getReleaseSummary(version, locale.value as LocaleType)) || ''
    } else {
      releaseSummary.value = ''
    }
  },
  { immediate: true },
)

// 初始化时设置初始 tab 和获取版本号
onMounted(async () => {
  applyInitialTab(props.initialTab)
  // 获取应用版本号
  appVersion.value = await window.electronAPI.app.getVersion()
  
  // 添加键盘事件监听
  document.addEventListener('keydown', handleKeydown)
  
  // 监听更新状态变化
  unsubscribeUpdater = window.electronAPI.updater.onStatusChanged((status) => {
    updateStatus.value = status
  })
  
  // 获取当前更新状态
  updateStatus.value = await window.electronAPI.updater.getStatus()

  // 聚焦到模态框容器使其可接收键盘事件
  await nextTick()
  modalRef.value?.focus()
})

onUnmounted(() => {
  document.removeEventListener('keydown', handleKeydown)
  // 清理更新状态监听器
  if (unsubscribeUpdater) {
    unsubscribeUpdater()
    unsubscribeUpdater = null
  }
})

// Steam 版只留偏好 + 系统（数据、关于），隐藏 AI、集成、安全、诊断
const tabGroups = computed(() => {
  if (isSteamBuild) {
    return [
      {
        label: t('settings.groups.preferences'),
        tabs: [
          { id: 'general' as const, label: t('settings.tabs.general'), icon: '🧭' },
          { id: 'theme' as const, label: t('settings.tabs.theme'), icon: '🎨' },
          { id: 'terminal' as const, label: t('settings.tabs.terminal'), icon: '⚙️' },
          { id: 'shortcuts' as const, label: t('settings.tabs.shortcuts'), icon: '⌨️' }
        ]
      },
      {
        label: t('settings.groups.system'),
        tabs: [
          { id: 'data' as const, label: t('settings.tabs.data'), icon: '💾' },
          { id: 'about' as const, label: t('settings.tabs.about'), icon: 'ℹ️' }
        ]
      }
    ]
  }
  return [
    {
      label: t('settings.groups.preferences'),
      tabs: [
        { id: 'general' as const, label: t('settings.tabs.general'), icon: '🧭' },
        { id: 'theme' as const, label: t('settings.tabs.theme'), icon: '🎨' },
        { id: 'terminal' as const, label: t('settings.tabs.terminal'), icon: '⚙️' },
        { id: 'shortcuts' as const, label: t('settings.tabs.shortcuts'), icon: '⌨️' }
      ]
    },
    {
      label: t('settings.groups.ai'),
      tabs: [
        { id: 'ai' as const, label: t('settings.tabs.ai'), icon: '🤖' },
        { id: 'aiRules' as const, label: t('settings.tabs.aiRules'), icon: '📋' },
        { id: 'knowledge' as const, label: t('settings.tabs.knowledge'), icon: '💡' },
        { id: 'skills' as const, label: t('settings.tabs.skills'), icon: '✨' },
        { id: 'mcp' as const, label: t('settings.tabs.mcp'), icon: '🔌' },
        { id: 'voice' as const, label: t('settings.tabs.voice'), icon: '🎙️' }
      ]
    },
    {
      label: t('settings.groups.integration'),
      tabs: [
        { id: 'im' as const, label: t('settings.tabs.im'), icon: '💬' },
        { id: 'gateway' as const, label: t('settings.tabs.gateway'), icon: '🌐' },
        { id: 'browserBridge' as const, label: t('settings.tabs.browserBridge'), icon: '🌍' },
        { id: 'computerUse' as const, label: t('settings.tabs.computerUse'), icon: '🖥️' },
        { id: 'email' as const, label: t('settings.tabs.email'), icon: '📧' },
        { id: 'calendar' as const, label: t('settings.tabs.calendar'), icon: '📅' },
        { id: 'bastion' as const, label: t('settings.tabs.bastion'), icon: '🛡️' },
        { id: 'plugins' as const, label: t('settings.tabs.plugins'), icon: '🧩' }
      ]
    },
    {
      label: t('settings.groups.security'),
      tabs: [
        { id: 'commandRules' as const, label: t('settings.tabs.commandRules'), icon: '🔐' },
        { id: 'riskPolicy' as const, label: t('settings.tabs.riskPolicy'), icon: '⚖️' }
      ]
    },
    {
      label: t('settings.groups.system'),
      tabs: [
        { id: 'data' as const, label: t('settings.tabs.data'), icon: '💾' },
        { id: 'diagnostics' as const, label: t('settings.tabs.diagnostics'), icon: '🩺' },
        { id: 'about' as const, label: t('settings.tabs.about'), icon: 'ℹ️' }
      ]
    }
  ]
})

// 少数几页（风险策略这类）要求显式点保存，切走前得问一声，否则改动无声就没了
const unsavedGuard = provideUnsavedGuard()

async function confirmLeaveIfDirty(): Promise<boolean> {
  if (!unsavedGuard.hasUnsaved()) return true
  const confirmed = await showConfirm({
    type: 'warning',
    title: t('common.confirm'),
    message: t('settings.unsavedLeave'),
  })
  if (confirmed) unsavedGuard.reset()
  return confirmed
}

const switchTab = async (tab: SettingsTab) => {
  if (tab === activeTab.value) return
  if (!(await confirmLeaveIfDirty())) return
  activeTab.value = tab
}

const requestClose = async () => {
  if (!(await confirmLeaveIfDirty())) return
  emit('close')
}

const restartSetup = async () => {
  const confirmed = await showConfirm({
    type: 'warning',
    title: t('common.confirm'),
    message: t('settings.restartSetupConfirm'),
  })
  if (confirmed) {
    await configStore.setSetupCompleted(false)
    emit('restartSetup')
    emit('close')
  }
}

// 处理收款码图片加载失败
const onQrImageError = (event: Event) => {
  const img = event.target as HTMLImageElement
  img.style.display = 'none'
  // 在图片位置显示占位符
  const placeholder = document.createElement('div')
  placeholder.className = 'qr-placeholder'
  placeholder.textContent = '📷'
  img.parentElement?.insertBefore(placeholder, img)
}
</script>

<template>
  <div class="modal-overlay">
    <!-- 全屏烟花效果 -->
    <div v-if="showFireworks" class="fireworks-container">
      <!-- 第一波烟花 -->
      <div 
        v-for="(fw, i) in fireworksWave1" 
        :key="`w1-${i}`" 
        class="firework wave-1"
        :style="{ '--i': i, '--color': fw.color, '--height': fw.height, left: fw.left }"
      >
        <div 
          v-for="(p, j) in fireworkShapes1[i]" 
          :key="j" 
          class="firework-particle"
          :style="{ '--tx': p.tx + 'px', '--ty': p.ty + 'px' }"
        ></div>
      </div>
      <!-- 第二波烟花 -->
      <div 
        v-for="(fw, i) in fireworksWave2" 
        :key="`w2-${i}`" 
        class="firework wave-2"
        :style="{ '--i': i, '--color': fw.color, '--height': fw.height, left: fw.left }"
      >
        <div 
          v-for="(p, j) in fireworkShapes2[i]" 
          :key="j" 
          class="firework-particle"
          :style="{ '--tx': p.tx + 'px', '--ty': p.ty + 'px' }"
        ></div>
      </div>
      <!-- 第三波烟花 -->
      <div 
        v-for="(fw, i) in fireworksWave3" 
        :key="`w3-${i}`" 
        class="firework wave-3"
        :style="{ '--i': i, '--color': fw.color, '--height': fw.height, left: fw.left }"
      >
        <div 
          v-for="(p, j) in fireworkShapes3[i]" 
          :key="j" 
          class="firework-particle"
          :style="{ '--tx': p.tx + 'px', '--ty': p.ty + 'px' }"
        ></div>
      </div>
      <!-- 流星尾迹 -->
      <div 
        v-for="(star, i) in shootingStars" 
        :key="`star-${i}`" 
        class="shooting-star"
        :style="{ '--i': i, '--color': star.color, left: star.left, top: star.top }"
      ></div>
      <!-- 闪烁星星 -->
      <div 
        v-for="(star, i) in sparkleStars" 
        :key="`sparkle-${i}`" 
        class="sparkle-star"
        :style="{ 
          '--color': star.color, 
          '--delay': star.delay + 's',
          '--size': star.size + 'px',
          left: star.left, 
          top: star.top 
        }"
      ></div>
    </div>
    <div ref="modalRef" class="settings-modal settings-scope" tabindex="-1">
      <div class="settings-header">
        <h2>{{ t('settings.title') }}</h2>
        <button class="btn-icon btn-icon-header" @click="requestClose" :title="t('settings.closeSettings')">
          <X :size="18" />
        </button>
      </div>
      <div class="settings-body">
        <nav class="settings-nav">
          <div v-for="(group, gi) in tabGroups" :key="gi" class="nav-group">
            <div class="nav-group-label">{{ group.label }}</div>
            <button
              v-for="tab in group.tabs"
              :key="tab.id"
              class="nav-item"
              :class="{ active: activeTab === tab.id }"
              @click="switchTab(tab.id)"
            >
              <span class="nav-icon">{{ tab.icon }}</span>
              <span>{{ tab.label }}</span>
            </button>
          </div>
        </nav>
        <div class="settings-content">
          <AiSettings v-if="activeTab === 'ai'" />
          <AiRulesSettings v-else-if="activeTab === 'aiRules'" />
          <VoiceSettings v-else-if="activeTab === 'voice'" :initial-section="props.initialSection" />
          <McpSettings v-else-if="activeTab === 'mcp'" />
          <PluginSettings v-else-if="activeTab === 'plugins'" />
          <SkillSettings v-else-if="activeTab === 'skills'" :pending-install-skill-id="props.pendingInstallSkillId" @open-tab="switchTab" />
          <KnowledgeSettings v-else-if="activeTab === 'knowledge'" />
          <EmailSettings v-else-if="activeTab === 'email'" />
          <CalendarSettings v-else-if="activeTab === 'calendar'" />
          <IMSettings v-else-if="activeTab === 'im'" @close="requestClose" />
          <BastionSettings v-else-if="activeTab === 'bastion'" />
          <CommandRulesSettings v-else-if="activeTab === 'commandRules'" />
          <RiskPolicySettings v-else-if="activeTab === 'riskPolicy'" />
          <GatewaySettings v-else-if="activeTab === 'gateway'" />
          <BrowserBridgeSettings v-else-if="activeTab === 'browserBridge'" />
          <ComputerUseSettings v-else-if="activeTab === 'computerUse'" />
          <ThemeSettings v-else-if="activeTab === 'theme'" />
          <TerminalSettings v-else-if="activeTab === 'terminal'" />
          <ShortcutSettings v-else-if="activeTab === 'shortcuts'" />
          <DataSettings v-else-if="activeTab === 'data'" />
          <DiagnosticsSettings v-else-if="activeTab === 'diagnostics'" @open-feedback="emit('openFeedback')" />
          <GeneralSettings v-else-if="activeTab === 'general'" />
          <div v-else-if="activeTab === 'about'" ref="aboutContentRef" class="about-content">
            <div class="about-logo">
              <img :src="sailfishLogo" alt="Sailfish" class="about-sailfish-logo" />
            </div>
            <h3>{{ brandName }}</h3>
            <p class="version">{{ t('common.version') }} {{ oemConfig.brand.version || appVersion }}</p>
            
            <!-- 更新检测区域 -->
            <div v-if="inAppUpdateEnabled" class="update-section">
              <!-- 检查更新按钮 -->
              <button
                type="button"
                v-if="updateStatus.status === 'idle' || updateStatus.status === 'not-available' || updateStatus.status === 'error'"
                class="btn btn-outline update-btn"
                @click="checkForUpdates"
              >
                🔄 {{ t('about.checkUpdate') }}
              </button>
              
              <!-- 检查中状态 -->
              <div v-else-if="updateStatus.status === 'checking'" class="update-status checking">
                <span class="update-spinner"></span>
                <span>{{ t('about.checkingUpdate') }}</span>
              </div>
              
              <!-- 发现新版本 -->
              <div v-else-if="updateStatus.status === 'available'" class="update-status available">
                <div class="update-info">
                  <span class="update-icon">🎉</span>
                  <span>{{ t('about.newVersionAvailable', { version: updateStatus.info?.version }) }}</span>
                </div>
                <p v-if="releaseSummary" class="update-summary">{{ releaseSummary }}</p>
                <a v-if="changelogPageUrl" :href="changelogPageUrl" target="_blank" class="update-changelog-link">{{ t('about.viewChangelog') }}</a>
                <!-- macOS：前往下载页手动更新 -->
                <template v-if="isMac">
                  <a 
                    v-if="downloadPageUrl"
                    :href="downloadPageUrl" 
                    target="_blank"
                    class="btn btn-outline update-btn"
                  >
                    🔗 {{ t('about.goToDownload') }}
                  </a>
                </template>
                <!-- Windows/Linux：自动下载 + 安装 -->
                <template v-else>
                  <div class="update-available-stack">
                    <div v-if="updateStatus.sources" class="source-selector">
                      <span class="source-label">{{ t('about.downloadSource') }}</span>
                      <div class="source-options">
                        <button
                          v-for="src in (['github', 'oss'] as const)"
                          :key="src"
                          class="source-option"
                          :class="{ active: updateStatus.sources.current === src, recommended: updateStatus.sources.recommended === src }"
                          @click="switchSource(src)"
                        >
                          <span class="source-name">{{ sourceLabel(src) }}</span>
                          <span class="source-latency">{{ formatLatency(updateStatus.sources.latency[src]) }}</span>
                          <span v-if="updateStatus.sources.recommended === src" class="source-badge">{{ t('about.sourceRecommended') }}</span>
                        </button>
                      </div>
                    </div>
                    <button type="button" class="btn btn-primary update-btn update-download-btn" @click="downloadUpdate">
                      ⬇️ {{ t('about.downloadUpdate') }}
                    </button>
                  </div>
                </template>
              </div>
              
              <!-- 下载中状态（仅非 macOS） -->
              <div v-else-if="!isMac && updateStatus.status === 'downloading'" class="update-status downloading">
                <div class="update-info">
                  <span>{{ t('about.downloadingUpdate') }}</span>
                  <span class="download-percent">{{ updateStatus.progress?.percent.toFixed(1) }}%</span>
                </div>
                <div class="progress-bar">
                  <div class="progress-fill" :style="{ width: `${updateStatus.progress?.percent || 0}%` }"></div>
                </div>
                <div class="download-details">
                  <span>{{ formatBytes(updateStatus.progress?.transferred || 0) }} / {{ formatBytes(updateStatus.progress?.total || 0) }}</span>
                  <span>{{ formatBytes(updateStatus.progress?.bytesPerSecond || 0) }}/s</span>
                </div>
              </div>
              
              <!-- 下载完成，等待安装（仅非 macOS） -->
              <div v-else-if="!isMac && updateStatus.status === 'downloaded'" class="update-status downloaded">
                <div class="update-info">
                  <span class="update-icon">✅</span>
                  <span>{{ t('about.updateReady', { version: updateStatus.info?.version }) }}</span>
                </div>
                <p v-if="releaseSummary" class="update-summary">{{ releaseSummary }}</p>
                <a v-if="changelogPageUrl" :href="changelogPageUrl" target="_blank" class="update-changelog-link">{{ t('about.viewChangelog') }}</a>
                <button type="button" class="btn btn-primary update-btn" @click="installUpdate">
                  🚀 {{ t('about.installAndRestart') }}
                </button>
              </div>
              
              <!-- 已是最新版本（刚检查完） -->
              <div v-if="updateStatus.status === 'not-available'" class="update-hint success">
                ✓ {{ t('about.upToDate') }}
              </div>
              
              <!-- 错误状态 -->
              <div v-if="updateStatus.status === 'error'" class="update-hint error">
                ⚠️ {{ updateStatus.error || t('about.updateError') }}
              </div>
            </div>
            
            <p v-if="!isSteamBuild" class="description">
              {{ t('about.description') }}
            </p>
            <div class="about-links">
              <a v-if="websiteUrl" :href="websiteUrl" target="_blank" class="about-link">{{ t('about.website') }}</a>
              <a v-if="contactEmail" :href="`mailto:${contactEmail}`" class="about-link">{{ t('about.contact') }}</a>
              <button
                v-if="qqGroupNumber"
                type="button"
                class="about-link about-link-action"
                :title="`QQ: ${qqGroupNumber}`"
                @click="copyQQGroup"
              >
                {{ qqGroupCopied ? t('about.qqGroupCopied') : t('about.qqGroup') }}
              </button>
              <a v-if="licenseUrl" :href="licenseUrl" target="_blank" class="about-link">{{ t('about.license') }}</a>
              <button
                type="button"
                class="about-link about-link-action"
                @click="emit('openFeedback')"
              >
                {{ t('shell.feedback') }}
              </button>
            </div>
            
            <!-- 赞助者徽章（放大醒目版） -->
            <div 
              v-if="showSponsor && isSponsor && (showBadgeWithAnimation || !showFireworks)" 
              class="sponsor-badge sponsor-badge-large"
              :class="{ 'badge-dramatic-entrance': showBadgeWithAnimation }"
            >
              <span class="badge-icon">✨</span>
              <span class="badge-text">{{ t('sponsor.badge') }}</span>
              <!-- 常驻彩带效果 -->
              <div class="badge-confetti">
                <div class="mini-confetti" v-for="i in 8" :key="i" :style="{ '--i': i }"></div>
              </div>
            </div>
            
            <!-- 赞助支持部分 -->
            <div v-if="showSponsor" class="support-section" :class="{ 'sponsor-mode': isSponsor }">
              <div class="support-divider"></div>
              <h4 class="support-title">☕ {{ t('about.supportTitle') }}</h4>
              <p class="support-description">{{ t('about.supportDescription') }}</p>
              
              <!-- 收款码（赞助者模式下也保留显示） -->
              <div class="qr-codes" :class="{ 'qr-codes-small': isSponsor }">
                <div class="qr-code-item">
                  <div class="qr-wrapper wechat">
                    <img src="../../assets/wechat-pay.png" alt="WeChat Pay" class="qr-image" @error="onQrImageError" />
                    <div class="qr-hover-heart">❤️</div>
                  </div>
                  <span class="qr-label">💚 {{ t('about.wechatPay') }}</span>
                </div>
              </div>
              
              <!-- 我已支持按钮（仅非赞助者显示） -->
              <div v-if="!isSponsor" class="support-action">
                <button class="btn btn-primary sponsor-confirm-btn" @click="showConfirmDialog = true">
                  {{ t('sponsor.confirmButton') }}
                </button>
              </div>
              
              <!-- 感谢寄语 -->
              <div class="thanks-card" :class="{ 'unlocked': isSponsor, 'celebrating': showUnlockAnimation }">
                <!-- 庆祝彩带效果 -->
                <div v-if="showUnlockAnimation" class="confetti-container">
                  <div class="confetti" v-for="i in 20" :key="i" :style="{ '--i': i }"></div>
                </div>
                <div class="thanks-icon" :class="{ 'animate': showUnlockAnimation }">
                  {{ showUnlockAnimation ? '🎉' : '🎁' }}
                </div>
                <p class="thanks-message" :class="{ 'celebrate-text': showUnlockAnimation }">
                  {{ showUnlockAnimation ? '🎊 ' + t('sponsor.thanksUnlock') + ' 🎊' : t('about.thanksMessage') }}
                </p>
                <p v-if="!showUnlockAnimation" class="thanks-detail">{{ t('about.thanksDetail') }}</p>
                <div v-if="showUnlockAnimation" class="unlock-perks">
                  <span class="perk-item">✨ {{ t('sponsor.exclusive') }}{{ t('themeSettings.title') }}</span>
                  <span class="perk-item">🏅 {{ t('sponsor.badge') }}</span>
                </div>
              </div>
              
              <!-- 重置赞助状态（仅赞助者可见，用于测试） -->
              <button hidden v-if="isSponsor" class="reset-sponsor-btn" @click="resetSponsorStatus">
                {{ t('sponsor.resetButton') }}
              </button>
            </div>
            
            <div class="about-actions">
              <button class="btn btn-outline" @click="restartSetup">
                🔄 {{ t('settings.restartSetup') }}
              </button>
            </div>
            <p class="copyright">
              {{ brandCopyright }}
            </p>
          </div>
          
          <!-- 确认支持弹窗 -->
          <div v-if="showConfirmDialog" class="confirm-dialog-overlay" @click.self="showConfirmDialog = false">
            <div class="confirm-dialog">
              <h3>{{ t('sponsor.confirmTitle') }}</h3>
              <p>{{ t('sponsor.confirmMessage') }}</p>
              <div class="dialog-actions">
                <button class="btn btn-outline" @click="showConfirmDialog = false">
                  {{ t('common.cancel') }}
                </button>
                <button class="btn btn-primary" @click="handleConfirmSupport">
                  {{ t('common.confirm') }}
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.modal-overlay {
  position: fixed;
  inset: 0;
  background: transparent;
  display: flex;
  z-index: 1000;
  animation: fadeIn 0.15s ease;
}

.settings-modal {
  width: 100%;
  height: 100%;
  background: var(--bg-secondary);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  animation: fadeIn 0.15s ease;
}

.settings-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  /* 与欢迎页 / 壳层顶条同一行高，红绿灯按这个高度垂直居中 */
  height: var(--workbench-panel-header-height, 38px);
  padding: 0 12px;
  border-bottom: 1px solid var(--border-color);
  background: var(--bg-tertiary);
}

.settings-header h2 {
  font-size: 13px;
  font-weight: 600;
  padding-left: 4px;
}

.settings-body {
  display: flex;
  flex: 1;
  overflow: hidden;
}

.settings-nav {
  width: 200px;
  min-width: 200px;
  padding: 12px;
  background: var(--bg-tertiary);
  border-right: 1px solid var(--border-color);
  display: flex;
  flex-direction: column;
  gap: 0;
  overflow-y: auto;
}

.nav-group {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.nav-group + .nav-group {
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--border-color);
}

.nav-group-label {
  font-size: 11px;
  font-weight: 600;
  color: var(--text-tertiary);
  text-transform: uppercase;
  letter-spacing: 0.05em;
  padding: 4px 12px 6px;
  user-select: none;
}

.nav-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 5px 10px;
  font-size: 13px;
  line-height: 1.4;
  color: var(--text-secondary);
  background: transparent;
  border: none;
  border-radius: 6px;
  cursor: pointer;
  transition: all 0.15s ease;
  text-align: left;
}

.nav-item:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.nav-item.active {
  background: var(--accent-primary);
  color: var(--accent-contrast);
}

.nav-icon {
  font-size: 14px;
}

.settings-content {
  flex: 1;
  padding: 28px 32px;
  overflow-y: auto;
  user-select: text;
  -webkit-user-select: text;
}

/* 内容限宽居中：面板是整窗铺满的，不限宽时设置行会随窗口无限拉伸，
   项目名钉最左、控件钉最右，中间几百像素空白，眼睛要横跨整屏才能把两者关联起来。
   限宽加在直接子元素（各设置页的根节点）而非容器本身，
   是为了让滚动条保持贴在窗口右边缘，而不是跟着内容缩进来。 */
.settings-content > * {
  max-width: 760px;
  margin-left: auto;
  margin-right: auto;
}

/* 关于页面 */
.about-content {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  padding-top: 20px;
  padding-bottom: 20px;
  user-select: text;
  -webkit-user-select: text;
}

.about-logo {
  display: flex;
  justify-content: center;
  margin-bottom: 16px;
}

.about-sailfish-logo {
  width: 100px;
  height: 100px;
  object-fit: contain;
}

.about-content h3 {
  font-size: 24px;
  font-weight: 600;
  margin-bottom: 8px;
}

.version {
  color: var(--text-muted);
  font-size: 14px;
  margin-bottom: 12px;
}

/* 更新检测区域 */
.update-section {
  margin-bottom: 16px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  width: 100%;
  max-width: 440px;
}

.update-btn {
  padding: 6px 16px;
  font-size: 13px;
  border-radius: 6px;
  cursor: pointer;
  transition: all 0.2s ease;
}

.update-btn:hover:not(:disabled) {
  transform: translateY(-1px);
}

.update-btn:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.update-status {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 12px 16px;
  border-radius: 8px;
  background: var(--bg-tertiary);
  min-width: 280px;
}

.update-status.checking {
  color: var(--text-secondary);
}

.update-status.available {
  background: linear-gradient(135deg, rgba(76, 175, 80, 0.1) 0%, rgba(139, 195, 74, 0.1) 100%);
  border: 1px solid rgba(76, 175, 80, 0.3);
}

.update-status.downloading {
  background: linear-gradient(135deg, rgba(33, 150, 243, 0.1) 0%, rgba(3, 169, 244, 0.1) 100%);
  border: 1px solid rgba(33, 150, 243, 0.3);
}

.update-status.downloaded {
  background: linear-gradient(135deg, rgba(76, 175, 80, 0.15) 0%, rgba(139, 195, 74, 0.15) 100%);
  border: 1px solid rgba(76, 175, 80, 0.4);
}

.update-info {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 14px;
}

.update-summary {
  margin: 8px 0;
  font-size: 13px;
  line-height: 1.5;
  color: var(--text-secondary);
  text-align: left;
}

.update-changelog-link {
  display: inline-block;
  margin-bottom: 12px;
  font-size: 13px;
  color: var(--accent-primary);
  text-decoration: none;
}

.update-changelog-link:hover {
  text-decoration: underline;
}

.update-icon {
  font-size: 18px;
}

.update-spinner {
  width: 16px;
  height: 16px;
  border: 2px solid var(--border-color);
  border-top-color: var(--accent-primary);
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
}

@keyframes spin {
  to { transform: rotate(360deg); }
}

.progress-bar {
  width: 100%;
  height: 6px;
  background: var(--bg-primary);
  border-radius: 3px;
  overflow: hidden;
}

.progress-fill {
  height: 100%;
  background: linear-gradient(90deg, var(--accent-primary), #4ecdc4);
  border-radius: 3px;
  transition: width 0.3s ease;
}

.download-percent {
  font-weight: 600;
  color: var(--accent-primary);
}

.download-details {
  display: flex;
  justify-content: space-between;
  width: 100%;
  font-size: 11px;
  color: var(--text-muted);
}

.update-hint {
  font-size: 12px;
  padding: 4px 12px;
  border-radius: 12px;
}

.update-hint.success {
  color: #4caf50;
  background: rgba(76, 175, 80, 0.1);
}

.update-hint.error {
  color: var(--color-error);
  background: rgba(var(--color-error-rgb), 0.1);
}

/* 新版本：下载源 + 下载按钮并排（窄屏仍纵向） */
.update-available-stack {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 10px;
  width: 100%;
}

@media (min-width: 380px) {
  .update-available-stack {
    flex-direction: row;
    flex-wrap: wrap;
    align-items: flex-end;
    justify-content: center;
    gap: 12px 16px;
  }

  .update-available-stack .source-selector {
    flex: 1 1 200px;
    min-width: 0;
  }

  .update-available-stack .update-download-btn {
    flex: 0 0 auto;
    align-self: center;
  }
}

.source-selector {
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.source-label {
  font-size: 12px;
  color: var(--text-secondary);
}

.source-options {
  display: flex;
  gap: 8px;
}

.source-option {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1.5px solid var(--border-color);
  background: var(--bg-primary);
  cursor: pointer;
  transition: all 0.2s ease;
  position: relative;
}

.source-option:hover {
  border-color: var(--accent-primary);
  background: var(--bg-secondary);
}

.source-option.active {
  border-color: var(--accent-primary);
  background: rgba(var(--accent-primary-rgb, 59, 130, 246), 0.08);
  box-shadow: 0 0 0 1px var(--accent-primary);
}

.source-name {
  font-size: 12px;
  font-weight: 500;
  color: var(--text-primary);
}

.source-latency {
  font-size: 11px;
  color: var(--text-muted);
}

.source-badge {
  position: absolute;
  top: -8px;
  right: -4px;
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 8px;
  background: var(--accent-primary);
  color: #fff;
  white-space: nowrap;
}

.description {
  color: var(--text-secondary);
  font-size: 14px;
  max-width: 300px;
  margin-bottom: 24px;
}

.about-links {
  display: flex;
  gap: 20px;
  margin-bottom: 24px;
}

.about-link {
  color: var(--accent-primary);
  text-decoration: none;
  font-size: 13px;
  cursor: pointer;
}

.about-link:hover {
  text-decoration: underline;
}

/* 无 href 的交互项用 button 复位，避免被当成可选中文本（I 形光标） */
.about-link-action {
  font: inherit;
  background: none;
  border: none;
  padding: 0;
  margin: 0;
}

.producer {
  color: var(--text-secondary);
  font-size: 13px;
  margin-bottom: 12px;
}

.about-actions {
  margin: 24px 0;
}

.copyright {
  color: var(--text-muted);
  font-size: 12px;
}

/* 赞助支持部分样式 */
.support-section {
  width: 100%;
  max-width: 400px;
  margin: 16px 0;
}

.support-divider {
  width: 100%;
  height: 1px;
  background: var(--border-color);
  margin: 16px 0;
}

.support-title {
  font-size: 16px;
  font-weight: 600;
  margin-bottom: 8px;
  color: var(--text-primary);
}

.support-description {
  font-size: 13px;
  color: var(--text-secondary);
  margin-bottom: 16px;
}

.qr-codes {
  display: flex;
  justify-content: center;
  gap: 60px;
  margin-bottom: 20px;
}

.qr-code-item {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
}

.qr-wrapper {
  position: relative;
  border-radius: 12px;
  padding: 6px;
  transition: all 0.3s ease;
  cursor: pointer;
}

.qr-wrapper.wechat {
  background: linear-gradient(135deg, #07c160 0%, #2aae67 100%);
}

.qr-wrapper:hover {
  transform: scale(1.05) translateY(-4px);
  box-shadow: 0 12px 24px rgba(0, 0, 0, 0.15);
}

.qr-wrapper:hover .qr-hover-heart {
  opacity: 1;
  transform: translate(-50%, -50%) scale(1);
}

.qr-hover-heart {
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%) scale(0.5);
  font-size: 32px;
  opacity: 0;
  transition: all 0.3s ease;
  pointer-events: none;
  filter: drop-shadow(0 2px 4px rgba(0, 0, 0, 0.2));
  animation: heartPulse 1.5s ease-in-out infinite;
}

@keyframes heartPulse {
  0%, 100% { transform: translate(-50%, -50%) scale(1); }
  50% { transform: translate(-50%, -50%) scale(1.15); }
}

.qr-image {
  width: 160px;
  height: 160px;
  border-radius: 8px;
  object-fit: contain;
  background: white;
  display: block;
}

.qr-placeholder {
  width: 160px;
  height: 160px;
  border-radius: 8px;
  border: 1px dashed var(--border-color);
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 32px;
  background: var(--bg-tertiary);
  color: var(--text-muted);
}

.qr-label {
  font-size: 13px;
  font-weight: 500;
  color: var(--text-secondary);
}

/* 感谢卡片 */
.thanks-card {
  background: linear-gradient(135deg, rgba(255, 107, 107, 0.08) 0%, rgba(255, 159, 67, 0.08) 100%);
  border: 1px solid rgba(255, 107, 107, 0.2);
  border-radius: 12px;
  padding: 16px 20px;
  text-align: center;
  margin-top: 8px;
}

.thanks-icon {
  font-size: 28px;
  margin-bottom: 8px;
  animation: giftBounce 2s ease-in-out infinite;
}

@keyframes giftBounce {
  0%, 100% { transform: translateY(0) rotate(0deg); }
  25% { transform: translateY(-4px) rotate(-5deg); }
  75% { transform: translateY(-4px) rotate(5deg); }
}

.thanks-message {
  font-size: 14px;
  font-weight: 500;
  color: var(--text-primary);
  margin: 0 0 6px 0;
}

.thanks-detail {
  font-size: 12px;
  color: var(--text-secondary);
  margin: 0;
  line-height: 1.5;
}

.thanks-card.unlocked {
  background: linear-gradient(135deg, rgba(255, 215, 0, 0.15) 0%, rgba(255, 165, 0, 0.15) 100%);
  border-color: rgba(255, 215, 0, 0.3);
}

.thanks-card.celebrating {
  background: linear-gradient(135deg, rgba(255, 215, 0, 0.25) 0%, rgba(255, 165, 0, 0.25) 100%);
  border-color: rgba(255, 215, 0, 0.5);
  animation: cardGlow 1s ease-in-out infinite alternate;
  position: relative;
  overflow: hidden;
}

@keyframes cardGlow {
  from {
    box-shadow: 0 0 10px rgba(255, 215, 0, 0.3), 0 0 20px rgba(255, 165, 0, 0.2);
  }
  to {
    box-shadow: 0 0 20px rgba(255, 215, 0, 0.5), 0 0 40px rgba(255, 165, 0, 0.3);
  }
}

/* 彩带容器 */
.confetti-container {
  position: absolute;
  inset: 0;
  pointer-events: none;
  overflow: hidden;
}

.confetti {
  position: absolute;
  width: 10px;
  height: 10px;
  top: -10px;
  left: calc(var(--i) * 5%);
  animation: confettiFall 3s ease-out forwards;
  animation-delay: calc(var(--i) * 0.1s);
}

.confetti:nth-child(odd) {
  background: #ffd700;
  border-radius: 50%;
}

.confetti:nth-child(even) {
  background: #ff6b6b;
  transform: rotate(45deg);
}

.confetti:nth-child(3n) {
  background: #4ecdc4;
  border-radius: 2px;
}

.confetti:nth-child(4n) {
  background: #ff9f43;
  width: 8px;
  height: 8px;
}

@keyframes confettiFall {
  0% {
    transform: translateY(0) rotate(0deg) scale(0);
    opacity: 1;
  }
  20% {
    transform: translateY(20px) rotate(90deg) scale(1);
    opacity: 1;
  }
  100% {
    transform: translateY(150px) rotate(720deg) scale(0.5);
    opacity: 0;
  }
}

.thanks-icon.animate {
  animation: unlockCelebrate 1s ease-out;
  font-size: 36px;
}

@keyframes unlockCelebrate {
  0% { transform: scale(0) rotate(-180deg); opacity: 0; }
  50% { transform: scale(1.4) rotate(10deg); opacity: 1; }
  70% { transform: scale(0.9) rotate(-5deg); }
  100% { transform: scale(1) rotate(0deg); opacity: 1; }
}

.celebrate-text {
  font-size: 16px !important;
  font-weight: 700 !important;
  background: linear-gradient(90deg, #ffd700, #ff6b6b, #ffd700);
  background-size: 200% auto;
  -webkit-background-clip: text;
  -webkit-text-fill-color: transparent;
  background-clip: text;
  animation: shimmer 2s linear infinite;
}

@keyframes shimmer {
  to {
    background-position: 200% center;
  }
}

.unlock-perks {
  display: flex;
  gap: 12px;
  justify-content: center;
  margin-top: 12px;
  animation: fadeInUp 0.5s ease-out 0.3s both;
}

.perk-item {
  padding: 6px 12px;
  background: rgba(255, 215, 0, 0.2);
  border: 1px solid rgba(255, 215, 0, 0.4);
  border-radius: 16px;
  font-size: 12px;
  font-weight: 600;
  color: #ffd700;
  animation: perkPop 0.4s ease-out backwards;
}

.perk-item:nth-child(1) { animation-delay: 0.5s; }
.perk-item:nth-child(2) { animation-delay: 0.7s; }

@keyframes perkPop {
  0% { transform: scale(0); opacity: 0; }
  70% { transform: scale(1.1); }
  100% { transform: scale(1); opacity: 1; }
}

@keyframes fadeInUp {
  from {
    opacity: 0;
    transform: translateY(10px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

/* 赞助者徽章 */
.sponsor-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 8px 16px;
  background: linear-gradient(135deg, rgba(255, 215, 0, 0.25) 0%, rgba(255, 165, 0, 0.25) 100%);
  border: 1px solid rgba(255, 215, 0, 0.5);
  border-radius: 20px;
  margin-bottom: 16px;
  animation: badgeAppear 0.6s ease-out, badgeShine 3s ease-in-out infinite;
  position: relative;
  overflow: hidden;
}

.sponsor-badge::before {
  content: '';
  position: absolute;
  top: 0;
  left: -100%;
  width: 100%;
  height: 100%;
  background: linear-gradient(90deg, transparent, rgba(255, 255, 255, 0.3), transparent);
  animation: badgeSweep 3s ease-in-out infinite;
}

@keyframes badgeAppear {
  0% { transform: scale(0) rotate(-10deg); opacity: 0; }
  60% { transform: scale(1.1) rotate(3deg); }
  100% { transform: scale(1) rotate(0deg); opacity: 1; }
}

@keyframes badgeShine {
  0%, 100% { box-shadow: 0 0 10px rgba(255, 215, 0, 0.3); }
  50% { box-shadow: 0 0 20px rgba(255, 215, 0, 0.5), 0 0 30px rgba(255, 165, 0, 0.3); }
}

@keyframes badgeSweep {
  0%, 100% { left: -100%; }
  50% { left: 100%; }
}

.badge-icon {
  font-size: 16px;
  animation: badgeIconPulse 2s ease-in-out infinite;
}

@keyframes badgeIconPulse {
  0%, 100% { transform: scale(1); }
  50% { transform: scale(1.2); }
}

.badge-text {
  font-size: 13px;
  font-weight: 600;
  color: #ffd700;
  text-shadow: 0 0 10px rgba(255, 215, 0, 0.5);
}

/* 支持按钮 */
.support-action {
  margin: 16px 0;
  text-align: center;
}

.sponsor-confirm-btn {
  padding: 10px 24px;
  font-size: 14px;
  font-weight: 600;
  background: linear-gradient(135deg, #ffd700 0%, #ffa500 100%);
  color: #1a1a1a;
  border: none;
  border-radius: 8px;
  cursor: pointer;
  transition: all 0.3s ease;
}

.sponsor-confirm-btn:hover {
  transform: translateY(-2px);
  box-shadow: 0 8px 16px rgba(255, 215, 0, 0.3);
}

/* 确认弹窗 */
.confirm-dialog-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.7);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 2000;
  animation: fadeIn 0.2s ease;
}

.confirm-dialog {
  background: var(--bg-secondary);
  border-radius: 12px;
  padding: 24px;
  max-width: 400px;
  width: 90%;
  box-shadow: 0 25px 50px rgba(0, 0, 0, 0.5);
  animation: fadeInUp 0.2s ease;
}

.confirm-dialog h3 {
  font-size: 18px;
  font-weight: 600;
  margin-bottom: 12px;
  color: var(--text-primary);
}

.confirm-dialog p {
  font-size: 14px;
  color: var(--text-secondary);
  margin-bottom: 20px;
  line-height: 1.6;
}

.dialog-actions {
  display: flex;
  gap: 12px;
  justify-content: flex-end;
}

.dialog-actions .btn {
  padding: 8px 16px;
  font-size: 14px;
}

@keyframes fadeIn {
  from { opacity: 0; }
  to { opacity: 1; }
}


/* 全屏烟花效果 */
.fireworks-container {
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: 3000;
  overflow: hidden;
  background: radial-gradient(ellipse at center bottom, rgba(0, 0, 0, 0.1) 0%, transparent 70%);
}

.firework {
  position: absolute;
  bottom: 0;
  width: 12px;
  height: 12px;
  border-radius: 50%;
  animation: fireworkMove 1.2s ease-out forwards;
  will-change: transform;
  contain: layout style;
}

.firework::before {
  content: '';
  position: absolute;
  width: 100%;
  height: 100%;
  border-radius: 50%;
  background: var(--color);
  box-shadow: 0 0 12px var(--color), 0 0 24px var(--color), 0 0 36px rgba(255, 255, 255, 0.3);
  animation: fireworkLaunch 1.2s ease-out forwards;
}

/* 烟花发射尾迹 */
.firework::after {
  content: '';
  position: absolute;
  width: 4px;
  height: 30px;
  background: linear-gradient(to bottom, var(--color), transparent);
  border-radius: 2px;
  left: 50%;
  top: 100%;
  transform: translateX(-50%);
  opacity: 0.8;
  animation: fireworkTrail 1.2s ease-out forwards;
}

@keyframes fireworkTrail {
  0% { opacity: 0.8; height: 30px; }
  50% { opacity: 0.4; height: 15px; }
  51% { opacity: 0; }
  100% { opacity: 0; }
}

/* 第一波烟花 - 立即发射 */
.firework.wave-1 {
  animation-delay: calc(var(--i) * 0.15s);
}
.firework.wave-1::before {
  animation-delay: calc(var(--i) * 0.15s);
}

/* 第二波烟花 - 延迟发射 */
.firework.wave-2 {
  animation-delay: calc(2s + var(--i) * 0.18s);
}
.firework.wave-2::before {
  animation-delay: calc(2s + var(--i) * 0.18s);
}

/* 第三波烟花 - 更晚发射 */
.firework.wave-3 {
  animation-delay: calc(4s + var(--i) * 0.2s);
}
.firework.wave-3::before {
  animation-delay: calc(4s + var(--i) * 0.2s);
}

/* fireworkMove 让父元素移动到爆炸位置并保持在那里（粒子跟随） */
@keyframes fireworkMove {
  0% {
    transform: translateY(0);
  }
  50% {
    transform: translateY(calc(var(--height) * -1));
  }
  100% {
    transform: translateY(calc(var(--height) * -1));
  }
}

/* fireworkLaunch 控制烟花弹（::before 伪元素）的发光和消失 */
@keyframes fireworkLaunch {
  0% {
    transform: scale(1);
    opacity: 1;
  }
  50% {
    transform: scale(1);
    opacity: 1;
  }
  51% {
    transform: scale(2);
    opacity: 0;
  }
  100% {
    transform: scale(2);
    opacity: 0;
  }
}

.firework-particle {
  position: absolute;
  top: 50%;
  left: 50%;
  margin-left: -5px;
  margin-top: -5px;
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: var(--color);
  box-shadow: 0 0 6px var(--color), 0 0 12px var(--color);
  opacity: 0;
  will-change: transform, opacity;
  contain: layout style;
}

.wave-1 .firework-particle {
  animation: fireworkExplode 1.8s ease-out forwards;
  animation-delay: calc(var(--i) * 0.15s + 0.6s);
}

.wave-2 .firework-particle {
  animation: fireworkExplode 1.8s ease-out forwards;
  animation-delay: calc(2s + var(--i) * 0.18s + 0.6s);
}

.wave-3 .firework-particle {
  animation: fireworkExplode 1.8s ease-out forwards;
  animation-delay: calc(4s + var(--i) * 0.2s + 0.6s);
}

@keyframes fireworkExplode {
  0% {
    transform: translate(0, 0) scale(0);
    opacity: 1;
    filter: brightness(2);
  }
  8% {
    transform: translate(0, 0) scale(1.8);
    opacity: 1;
    filter: brightness(2);
  }
  15% {
    transform: translate(calc(var(--tx) * 0.15), calc(var(--ty) * 0.15)) scale(1.4);
    opacity: 1;
    filter: brightness(1.5);
  }
  40% {
    transform: translate(calc(var(--tx) * 0.6), calc(var(--ty) * 0.6)) scale(1);
    opacity: 0.9;
    filter: brightness(1.2);
  }
  70% {
    transform: translate(calc(var(--tx) * 0.9), calc(var(--ty) * 0.9 + 20px)) scale(0.6);
    opacity: 0.5;
    filter: brightness(1);
  }
  100% {
    transform: translate(var(--tx), calc(var(--ty) + 40px)) scale(0.1);
    opacity: 0;
    filter: brightness(0.8);
  }
}

/* 流星尾迹效果 */
.shooting-star {
  position: absolute;
  width: 4px;
  height: 4px;
  border-radius: 50%;
  background: var(--color);
  opacity: 0;
  animation: shootingStar 3s ease-out infinite;
  animation-delay: calc(var(--i) * 0.7s);
}

@keyframes shootingStar {
  0% {
    transform: translateX(0) translateY(0) scale(1);
    opacity: 0;
    background: var(--color);
    box-shadow: 0 0 6px var(--color);
  }
  5% {
    opacity: 1;
  }
  40% {
    transform: translateX(150px) translateY(80px) scale(0.5);
    opacity: 0.8;
  }
  100% {
    transform: translateX(300px) translateY(160px) scale(0);
    opacity: 0;
  }
}

/* 闪烁星星效果 */
.sparkle-star {
  position: absolute;
  width: var(--size);
  height: var(--size);
  background: var(--color);
  border-radius: 50%;
  box-shadow: 0 0 6px var(--color), 0 0 12px var(--color);
  animation: sparkle 1.5s ease-in-out infinite;
  animation-delay: var(--delay);
}

.sparkle-star::before,
.sparkle-star::after {
  content: '';
  position: absolute;
  background: var(--color);
}

.sparkle-star::before {
  width: 100%;
  height: 2px;
  top: 50%;
  left: -50%;
  transform: translateY(-50%);
  width: 200%;
}

.sparkle-star::after {
  width: 2px;
  height: 200%;
  left: 50%;
  top: -50%;
  transform: translateX(-50%);
}

@keyframes sparkle {
  0%, 100% {
    transform: scale(0.3) rotate(0deg);
    opacity: 0.3;
  }
  50% {
    transform: scale(1.2) rotate(180deg);
    opacity: 1;
  }
}

/* 赞助者模式下的样式弱化 */
.support-section.sponsor-mode .support-title {
  font-size: 13px;
  color: var(--text-muted);
  opacity: 0.7;
}

.support-section.sponsor-mode .support-description {
  font-size: 11px;
  color: var(--text-muted);
  opacity: 0.6;
}

/* 赞助者模式下二维码缩小 */
.qr-codes-small {
  transform: scale(0.7);
  transform-origin: center;
  margin: -15px 0;
  opacity: 0.85;
}

.qr-codes-small .qr-image {
  width: 120px;
  height: 120px;
}

/* 放大版赞助者徽章 */
.sponsor-badge-large {
  padding: 12px 24px !important;
  font-size: 15px;
  position: relative;
  overflow: visible;
}

/* 戏剧性入场动画 */
.badge-dramatic-entrance {
  animation: dramaticBadgeAppear 1.2s cubic-bezier(0.34, 1.56, 0.64, 1) forwards, 
             badgeShine 3s ease-in-out infinite 1.2s !important;
}

@keyframes dramaticBadgeAppear {
  0% {
    transform: scale(0) rotate(-180deg);
    opacity: 0;
    filter: blur(10px);
  }
  30% {
    transform: scale(0.3) rotate(-90deg);
    opacity: 0.3;
    filter: blur(5px);
  }
  60% {
    transform: scale(1.3) rotate(10deg);
    opacity: 1;
    filter: blur(0);
  }
  75% {
    transform: scale(0.9) rotate(-5deg);
  }
  90% {
    transform: scale(1.1) rotate(2deg);
  }
  100% {
    transform: scale(1) rotate(0deg);
    opacity: 1;
    filter: blur(0);
  }
}

/* 入场时的光芒爆发效果 */
.badge-dramatic-entrance::after {
  content: '';
  position: absolute;
  inset: -20px;
  border-radius: 50%;
  background: radial-gradient(circle, rgba(255, 215, 0, 0.6) 0%, transparent 70%);
  animation: badgeBurst 1s ease-out forwards;
  pointer-events: none;
  z-index: -1;
}

@keyframes badgeBurst {
  0% {
    transform: scale(0);
    opacity: 1;
  }
  50% {
    transform: scale(2);
    opacity: 0.6;
  }
  100% {
    transform: scale(3);
    opacity: 0;
  }
}

.sponsor-badge-large .badge-icon {
  font-size: 20px !important;
}

.sponsor-badge-large .badge-text {
  font-size: 15px !important;
}

/* 徽章常驻彩带效果 */
.badge-confetti {
  position: absolute;
  inset: -20px;
  pointer-events: none;
  overflow: visible;
}

.mini-confetti {
  position: absolute;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  animation: miniConfettiFall 3s ease-in-out infinite;
  animation-delay: calc(var(--i) * 0.4s);
}

.mini-confetti:nth-child(1) { left: 0%; top: 50%; background: #ffd700; }
.mini-confetti:nth-child(2) { left: 100%; top: 50%; background: #ff6b6b; }
.mini-confetti:nth-child(3) { left: 20%; top: 0%; background: #4ecdc4; }
.mini-confetti:nth-child(4) { left: 80%; top: 0%; background: #a855f7; }
.mini-confetti:nth-child(5) { left: 10%; top: 100%; background: #ff9f43; }
.mini-confetti:nth-child(6) { left: 90%; top: 100%; background: #ffd700; }
.mini-confetti:nth-child(7) { left: 50%; top: 0%; background: #ff6b6b; }
.mini-confetti:nth-child(8) { left: 50%; top: 100%; background: #4ecdc4; }

@keyframes miniConfettiFall {
  0%, 100% {
    transform: translateY(0) scale(0.5);
    opacity: 0;
  }
  10% {
    opacity: 1;
    transform: translateY(0) scale(1);
  }
  50% {
    opacity: 0.8;
    transform: translateY(5px) scale(0.8);
  }
  90% {
    opacity: 0.3;
    transform: translateY(10px) scale(0.5);
  }
}

/* 重置赞助状态按钮 */
.reset-sponsor-btn {
  margin-top: 12px;
  padding: 4px 12px;
  font-size: 11px;
  color: var(--text-muted);
  background: transparent;
  border: 1px solid var(--border-color);
  border-radius: 4px;
  cursor: pointer;
  opacity: 0.6;
  transition: all 0.2s ease;
}

.reset-sponsor-btn:hover {
  opacity: 1;
  color: var(--text-secondary);
  border-color: var(--text-muted);
}

/* ==================== Header 与主标题"旗鱼"左对齐 ==================== */
/* macOS 非全屏下红绿灯浮层贴在 modal 左上角，header 需要和 app-header 同步让位；
   使用 --mac-traffic-light-inset（与主 header 同源）保证"控制面板"标题与"旗鱼"左边界对齐；
   全屏时红绿灯消失，恢复默认 12px */
.app-container.is-mac .settings-header {
  padding-left: var(--mac-traffic-light-inset);
}
.app-container.is-mac.is-fullscreen .settings-header {
  padding-left: 12px;
}
</style>

