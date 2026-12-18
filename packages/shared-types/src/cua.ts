/**
 * 操作电脑（Computer Use / CUA）前后端共享类型
 */

export type CuaPermissionState = 'granted' | 'denied' | 'not-determined' | 'unsupported'

export type CuaWorkMode = 'background' | 'foreground'

export interface CuaPermissionsStatus {
  platform: 'darwin' | 'win32' | 'linux' | 'other'
  /** macOS 屏幕录制权限；非 macOS 视为 granted */
  screenRecording: CuaPermissionState
  /** macOS 辅助功能权限；非 macOS 视为 granted */
  accessibility: CuaPermissionState
  /** 当前是否满足全部必需权限 */
  allGranted: boolean
}

export interface CuaDriverStatus {
  /** 是否支持当前平台与架构 */
  supported: boolean
  /** 当前平台不支持时的说明 */
  unsupportedReason?: string
  /** 驱动是否已安装且可执行 */
  installed: boolean
  /** 已安装版本号 */
  installedVersion: string | null
  /** 当前锁定的推荐版本号 */
  recommendedVersion: string
  /** 预计下载体积（字节） */
  approxSizeBytes: number
  /** 安装根目录 */
  installRoot: string
  /** 官方下载地址（供离线下载参考） */
  downloadUrl: string | null
  /** 期望的压缩包文件名 */
  assetName: string | null
}

export interface CuaOverviewStatus {
  /** 内置技能 computer-use 是否已开启 */
  enabled: boolean
  /** 操作电脑工作方式：默认 foreground（前台），可切换为 background（后台） */
  workMode: CuaWorkMode
  /** 操作电脑时是否自动关闭模型思考模式（默认开启，加快桌面操作响应） */
  disableThinking: boolean
  /** 是否在底部胶囊上方显示回复浮动字幕（默认关闭） */
  showSubtitle: boolean
  /** 是否在底部胶囊上方显示思考浮动字幕（默认关闭） */
  showThinkingSubtitle: boolean
  /** 底部状态胶囊不透明度百分比（20–100，默认 90） */
  bannerOpacity: number
  driver: CuaDriverStatus
  permissions: CuaPermissionsStatus
}

export interface CuaInstallProgress {
  phase: 'download' | 'verify' | 'extract' | 'done' | 'error'
  percent: number
  downloaded?: number
  total?: number
  bytesPerSecond?: number
  etaSeconds?: number
  message?: string
}

export interface CuaOperationResult {
  success: boolean
  status?: CuaOverviewStatus
  error?: string
  canceled?: boolean
}
