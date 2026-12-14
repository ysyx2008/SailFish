/**
 * Web 回合看门狗静默阈值配置测试：
 * 默认 15 分钟（900000）；存入合法值（≥60 秒）时用存的值；
 * 缺失/类型不对/过小一律回默认，避免把正常慢回合误判挂死。
 */
import { describe, it, expect, vi } from 'vitest'
import * as os from 'os'
import * as path from 'path'

const mockUserData = path.join(os.tmpdir(), `sf-watchdog-config-${process.pid}-${Date.now()}`)

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => {
      if (name === 'userData') return mockUserData
      throw new Error(`unexpected getPath: ${name}`)
    },
    getName: () => 'SailFish',
    getVersion: () => '1.0.0',
    isPackaged: false
  }
}))

import { ConfigService } from '../config.service'

describe('webTurnWatchdogTimeoutMs 配置', () => {
  it('未存过值时默认 15 分钟', () => {
    const config = new ConfigService()
    expect(config.get('webTurnWatchdogTimeoutMs')).toBe(900_000)
    expect(config.getWebTurnWatchdogTimeoutMs()).toBe(900_000)
  })

  it('存入合法值后用存的值', () => {
    const config = new ConfigService()
    config.set('webTurnWatchdogTimeoutMs', 1_200_000)
    expect(config.getWebTurnWatchdogTimeoutMs()).toBe(1_200_000)
  })

  it('存入过小的值回默认（防误杀正常慢回合）', () => {
    const config = new ConfigService()
    config.set('webTurnWatchdogTimeoutMs', 5_000 as never)
    expect(config.getWebTurnWatchdogTimeoutMs()).toBe(900_000)
  })
})
