import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp' },
  Notification: class {},
  powerMonitor: { on: vi.fn(), off: vi.fn() },
}))

vi.mock('electron-store', () => {
  return {
    default: class MemoryStore {
      private data: Record<string, unknown>
      constructor(opts?: { defaults?: Record<string, unknown> }) {
        this.data = structuredClone(opts?.defaults ?? {})
      }
      get(key: string) {
        return this.data[key]
      }
      set(key: string, value: unknown) {
        this.data[key] = value
      }
      has(key: string) {
        return key in this.data
      }
      delete(key: string) {
        delete this.data[key]
      }
    },
  }
})

import { WatchService } from '../watch.service'

describe('WatchService watch:changed notifications', () => {
  let service: WatchService
  let sendMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    sendMock = vi.fn()
    service = new WatchService()
    service.init({
      configService: { get: () => undefined, getSshSessions: () => [] } as any,
      agentService: {} as any,
      aiService: {} as any,
      sensorService: {
        fileWatch: { addTarget: vi.fn(), removeTarget: vi.fn() },
        calendar: { addTarget: vi.fn(), removeTarget: vi.fn() },
        email: { addTarget: vi.fn(), removeTarget: vi.fn() },
        commandProbe: { addTarget: vi.fn(), removeTarget: vi.fn() },
        httpProbe: { addTarget: vi.fn(), removeTarget: vi.fn() },
      } as any,
      mainWindow: {
        isDestroyed: () => false,
        webContents: {
          isDestroyed: () => false,
          send: sendMock,
        },
      } as any,
    })
  })

  it('create / toggle / update / delete 成功时通知前端 watch:changed', () => {
    const created = service.create({
      name: '晨间简报',
      prompt: '检查简报',
      triggers: [{ type: 'manual' }],
      execution: { type: 'assistant' },
      output: { type: 'log' },
    })
    expect(sendMock).toHaveBeenLastCalledWith('watch:changed', {
      watchId: created.id,
      action: 'created',
    })

    const toggled = service.toggle(created.id)
    expect(toggled?.enabled).toBe(false)
    expect(sendMock).toHaveBeenLastCalledWith('watch:changed', {
      watchId: created.id,
      action: 'toggled',
    })

    const updated = service.update(created.id, { name: '晨间简报（改）' })
    expect(updated?.name).toBe('晨间简报（改）')
    expect(sendMock).toHaveBeenLastCalledWith('watch:changed', {
      watchId: created.id,
      action: 'updated',
    })

    const deleted = service.delete(created.id)
    expect(deleted).toBe(true)
    expect(sendMock).toHaveBeenLastCalledWith('watch:changed', {
      watchId: created.id,
      action: 'deleted',
    })
  })

  it('操作不存在的 watchId 时不误发 watch:changed', () => {
    expect(service.toggle('non-existent')).toBeNull()
    expect(service.update('non-existent', { name: 'x' })).toBeNull()
    expect(service.delete('non-existent')).toBe(false)
    expect(sendMock).not.toHaveBeenCalled()
  })
})
