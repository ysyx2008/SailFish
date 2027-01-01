import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MenuItemConstructorOptions } from 'electron'

const { buildFromTemplate } = vi.hoisted(() => ({
  buildFromTemplate: vi.fn((template: MenuItemConstructorOptions[]) => template),
}))

vi.mock('electron', () => ({
  Menu: { buildFromTemplate },
  shell: {},
  clipboard: {},
  BrowserWindow: class {},
  app: { name: 'SailFish' },
}))

import { MenuService } from '../menu.service'

const ORIGINAL_PLATFORM = process.platform

function setPlatform(platform: NodeJS.Platform) {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
}

describe('退出菜单项位置', () => {
  afterEach(() => {
    setPlatform(ORIGINAL_PLATFORM)
    buildFromTemplate.mockClear()
  })

  it('Windows：退出放在汉堡菜单顶层最底部，不在「终端」二级菜单里', () => {
    setPlatform('win32')
    const service = new MenuService()
    const template = service.buildMenu() as unknown as MenuItemConstructorOptions[]

    const terminalMenu = template.find(item => item.label === '终端')
    const terminalSubmenu = (terminalMenu?.submenu ?? []) as MenuItemConstructorOptions[]
    expect(terminalSubmenu.some(item => item.role === 'quit')).toBe(false)

    expect(template.slice(-2)).toEqual([
      { type: 'separator' },
      { label: '退出', role: 'quit' },
    ])
  })

  it('macOS：退出留在「旗鱼」应用菜单底部，不出现在顶层末尾', () => {
    setPlatform('darwin')
    const service = new MenuService()
    const template = service.buildMenu() as unknown as MenuItemConstructorOptions[]

    expect(template.at(-1)?.role).not.toBe('quit')
    const appSubmenu = (template[0]?.submenu ?? []) as MenuItemConstructorOptions[]
    expect(appSubmenu.at(-1)).toMatchObject({ label: '退出旗鱼', accelerator: 'Command+Q' })
  })

  it('Linux：保留在「终端」二级菜单底部，不加到横排顶层', () => {
    setPlatform('linux')
    const service = new MenuService()
    const template = service.buildMenu() as unknown as MenuItemConstructorOptions[]

    expect(template.at(-1)?.role).not.toBe('quit')
    const terminalMenu = template.find(item => item.label === '终端')
    const terminalSubmenu = (terminalMenu?.submenu ?? []) as MenuItemConstructorOptions[]
    expect(terminalSubmenu.slice(-2)).toEqual([
      { type: 'separator' },
      { label: '退出', role: 'quit' },
    ])
  })
})

describe('退出确认的话', () => {
  const service = new MenuService()

  it('只有终端没关：只说终端', () => {
    const { detail } = service.getQuitConfirmDialogOptions({ terminals: 2, runningTasks: 0 })
    expect(detail).toBe('还有 2 个终端没关，退出会把它们关掉。')
  })

  it('只有任务在跑：只说任务', () => {
    const { detail } = service.getQuitConfirmDialogOptions({ terminals: 0, runningTasks: 1 })
    expect(detail).toBe('有 1 个任务正在进行，退出会把它们打断。')
  })

  it('两样都有：分两行各说各的', () => {
    const { detail } = service.getQuitConfirmDialogOptions({ terminals: 1, runningTasks: 3 })
    expect(detail.split('\n')).toEqual([
      '还有 1 个终端没关，退出会把它们关掉。',
      '有 3 个任务正在进行，退出会把它们打断。',
    ])
  })

  it('英文不分单复数', () => {
    service.setLanguage('en-US')
    const { detail } = service.getQuitConfirmDialogOptions({ terminals: 1, runningTasks: 1 })
    expect(detail).toBe(
      'Terminals still open: 1. Quitting will close them.\nTasks in progress: 1. Quitting will interrupt them.'
    )
    service.setLanguage('zh-CN')
  })
})
