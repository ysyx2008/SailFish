import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseLogLineTime } from '../../services/diagnostics/log-window'

const mockElectronLog = {
  transports: {
    console: { level: 'info' as string | false },
    file: {
      level: 'info' as string | false,
      maxSize: 1024,
      format: '',
      resolvePathFn: (() => '') as () => string,
    },
  },
  info: vi.fn(),
  scope: vi.fn(() => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  })),
}

vi.mock('electron-log/main', () => ({
  default: mockElectronLog,
}))

let tempUserData = ''

function tempLogDir(): string {
  return path.join(tempUserData, 'logs')
}

function todayLogPath(): string {
  const now = new Date()
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return path.join(tempLogDir(), `${y}-${m}-${d}.log`)
}

async function loadLogger() {
  vi.resetModules()
  return import('../logger')
}

describe('logger', () => {
  beforeEach(() => {
    tempUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-logger-test-'))
    mockElectronLog.transports.console.level = 'silly'
    mockElectronLog.transports.file.level = 'silly'
    mockElectronLog.info.mockClear()
  })

  afterEach(() => {
    fs.rmSync(tempUserData, { recursive: true, force: true })
  })

  it('校验合法日志级别并忽略非法值', async () => {
    const logger = await loadLogger()
    expect(logger.isLogLevel('debug')).toBe(true)
    expect(logger.isLogLevel('info')).toBe(true)
    expect(logger.isLogLevel('warn')).toBe(true)
    expect(logger.isLogLevel('error')).toBe(true)
    expect(logger.isLogLevel('silent')).toBe(true)
    expect(logger.isLogLevel('verbose')).toBe(false)
    expect(logger.isLogLevel(undefined)).toBe(false)

    logger.initLogging('info', { logDir: tempLogDir(), appVersion: '11.18.0-test' })
    logger.setLogLevel('invalid' as any)
    expect(logger.getLogLevel()).toBe('info')
    expect(mockElectronLog.transports.console.level).toBe('info')
    expect(mockElectronLog.transports.file.level).toBe('info')
  })

  it('console 和 file transport 级别完全跟随 setLogLevel', async () => {
    const logger = await loadLogger()
    logger.initLogging('warn', { logDir: tempLogDir(), appVersion: '11.18.0-test' })

    for (const [level, expected] of [
      ['debug', 'debug'],
      ['info', 'info'],
      ['warn', 'warn'],
      ['error', 'error'],
      ['silent', false],
    ] as const) {
      logger.setLogLevel(level)
      expect(logger.getLogLevel()).toBe(level)
      expect(mockElectronLog.transports.console.level).toBe(expected)
      expect(mockElectronLog.transports.file.level).toBe(expected)
    }
  })

  it('warn/error 级别启动时仍写入可被诊断窗口解析的 App Started 边界行', async () => {
    const logger = await loadLogger()
    logger.initLogging('warn', { logDir: tempLogDir(), appVersion: '11.18.0-test' })

    expect(mockElectronLog.transports.file.level).toBe('warn')
    expect(mockElectronLog.info).not.toHaveBeenCalled()

    const content = fs.readFileSync(todayLogPath(), 'utf-8').trim()
    expect(content).toContain('========== App Started | v11.18.0-test | ')
    expect(parseLogLineTime(content)).not.toBeNull()
  })

  it('silent 级别启动时不写 App Started', async () => {
    const logger = await loadLogger()
    logger.initLogging('silent', { logDir: tempLogDir(), appVersion: '11.18.0-test' })

    expect(mockElectronLog.transports.file.level).toBe(false)
    expect(mockElectronLog.info).not.toHaveBeenCalled()
    expect(fs.existsSync(todayLogPath())).toBe(false)
  })

  it('info/debug 级别启动时走 log.info 写入且不重复追加文件', async () => {
    const logger = await loadLogger()
    logger.initLogging('info', { logDir: tempLogDir(), appVersion: '11.18.0-test' })

    expect(mockElectronLog.transports.file.level).toBe('info')
    expect(mockElectronLog.info).toHaveBeenCalledTimes(1)
    expect(mockElectronLog.info.mock.calls[0][0]).toContain('========== App Started | v11.18.0-test | ')
    expect(fs.existsSync(todayLogPath())).toBe(false)
  })

  it('initLogging 传入非法级别时回退默认 warn', async () => {
    const logger = await loadLogger()
    logger.initLogging('bogus' as any, { logDir: tempLogDir(), appVersion: '11.18.0-test' })

    expect(logger.getLogLevel()).toBe('warn')
    expect(mockElectronLog.transports.console.level).toBe('warn')
    expect(mockElectronLog.transports.file.level).toBe('warn')
  })
})
