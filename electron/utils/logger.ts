import * as path from 'path'
import * as fs from 'fs'
import log from 'electron-log/main'
import type { LogLevel } from '@shared/types'

export type { LogLevel }

const LOG_LEVEL_MAP: Record<LogLevel, import('electron-log').LogLevel | false> = {
  debug: 'debug',
  info: 'info',
  warn: 'warn',
  error: 'error',
  silent: false,
}

export function isLogLevel(value: unknown): value is LogLevel {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(LOG_LEVEL_MAP, value)
}

let _level: LogLevel = 'warn'
let _logDir: string | null = null
let _initialized = false

const LOG_RETENTION_DAYS = 30

export interface Logger {
  debug: (...args: unknown[]) => void
  info: (...args: unknown[]) => void
  warn: (...args: unknown[]) => void
  error: (...args: unknown[]) => void
}

function getDateString(now = new Date()): string {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function getTimeString(now = new Date()): string {
  const h = String(now.getHours()).padStart(2, '0')
  const m = String(now.getMinutes()).padStart(2, '0')
  const s = String(now.getSeconds()).padStart(2, '0')
  const ms = String(now.getMilliseconds()).padStart(3, '0')
  return `${h}:${m}:${s}.${ms}`
}

function resolveLogDir(): string {
  try {
    const { app } = require('electron')
    return path.join(app.getPath('userData'), 'logs')
  } catch {
    return path.join(require('os').homedir(), '.sailfish', 'logs')
  }
}

function cleanOldLogs(logDir: string): void {
  try {
    const files = fs.readdirSync(logDir)
    const cutoff = Date.now() - LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000
    for (const file of files) {
      if (!file.endsWith('.log')) continue
      const match = file.match(/^(\d{4}-\d{2}-\d{2})\.log$/)
      if (!match) continue
      const fileTime = new Date(match[1]).getTime()
      if (isNaN(fileTime) || fileTime < cutoff) {
        fs.unlinkSync(path.join(logDir, file))
      }
    }
  } catch {
    // best effort
  }
}

function writeAppStartedMarker(logDir: string, appVersion: string): void {
  if (_level === 'silent') return
  const now = new Date()
  const marker = `========== App Started | v${appVersion} | ${now.toISOString()} ==========`
  if (_level === 'debug' || _level === 'info') {
    log.info(marker)
    return
  }
  // 级别低于 info 时仍单独补一行启动边界，保证崩溃诊断的时间窗切分不失效
  try {
    fs.appendFileSync(
      path.join(logDir, `${getDateString(now)}.log`),
      `[${getTimeString(now)}] [info]  ${marker}\n`,
      'utf-8'
    )
  } catch {
    // best effort
  }
}

export interface InitLoggingOptions {
  logDir?: string
  appVersion?: string
}

export function initLogging(level?: LogLevel, options?: InitLoggingOptions): void {
  if (_initialized) return
  _initialized = true

  _logDir = options?.logDir ?? resolveLogDir()
  if (!fs.existsSync(_logDir)) {
    fs.mkdirSync(_logDir, { recursive: true })
  }

  const logDir = _logDir
  log.transports.file.resolvePathFn = () => {
    return path.join(logDir, `${getDateString()}.log`)
  }
  log.transports.file.maxSize = 0
  log.transports.file.format = '[{h}:{i}:{s}.{ms}] [{level}]{scope} {text}'

  if (isLogLevel(level)) {
    setLogLevel(level)
  } else {
    applyLogLevel()
  }

  const appVersion = options?.appVersion ?? (() => {
    try { return require('electron').app.getVersion() } catch { return 'unknown' }
  })()
  writeAppStartedMarker(logDir, appVersion)

  setImmediate(() => cleanOldLogs(logDir))
}

function applyLogLevel(): void {
  const mapped = LOG_LEVEL_MAP[_level]
  const transportLevel = mapped === false ? false : mapped
  log.transports.console.level = transportLevel
  log.transports.file.level = transportLevel
}

export function setLogLevel(level: LogLevel): void {
  if (!isLogLevel(level)) return
  _level = level
  if (_initialized) {
    applyLogLevel()
  }
}

export function getLogLevel(): LogLevel {
  return _level
}

export function getLogDir(): string | null {
  return _logDir
}

export function createLogger(tag: string): Logger {
  return log.scope(tag)
}
