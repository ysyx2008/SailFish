import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockApp = vi.hoisted(() => ({
  isPackaged: false,
  getVersion: () => '1.0.0',
}))

vi.mock('electron', () => ({
  app: mockApp,
}))

import { oemResolved, SAILFISH_APP_ID } from '@shared/oem-resolve'
import { buildCuaDriverSpawnArgs } from '../client'

describe('buildCuaDriverSpawnArgs', () => {
  beforeEach(() => {
    mockApp.isPackaged = false
  })

  it('passes real oemResolved appId via --host-bundle-id on packaged macOS builds', () => {
    mockApp.isPackaged = true
    const args = buildCuaDriverSpawnArgs({ platform: 'darwin' })
    expect(args).toEqual([
      'mcp',
      '--direct',
      '--embedded',
      '--host-bundle-id',
      oemResolved.identity.appId,
    ])
    expect(oemResolved.identity.appId).toBe(SAILFISH_APP_ID)
    expect(args).not.toContain('com.sailfish.terminal')
  })

  it('uses custom OEM appId when provided on packaged macOS builds', () => {
    const args = buildCuaDriverSpawnArgs({
      platform: 'darwin',
      isPackaged: true,
      appId: 'com.acme.desktop',
    })
    expect(args).toEqual([
      'mcp',
      '--direct',
      '--embedded',
      '--host-bundle-id',
      'com.acme.desktop',
    ])
  })

  it('omits --host-bundle-id in unpackaged dev mode on macOS', () => {
    mockApp.isPackaged = false
    const args = buildCuaDriverSpawnArgs({ platform: 'darwin' })
    expect(args).toEqual(['mcp', '--direct', '--embedded'])
  })

  it('omits --host-bundle-id on non-macOS platforms even when packaged', () => {
    const args = buildCuaDriverSpawnArgs({ platform: 'win32', isPackaged: true })
    expect(args).toEqual(['mcp', '--direct', '--embedded'])
  })
})
