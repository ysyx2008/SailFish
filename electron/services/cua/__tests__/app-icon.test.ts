import { describe, it, expect } from 'vitest'
import { extractAppIconTargetPath } from '../app-icon'

describe('cua app icon path resolution', () => {
  it('extracts outermost .app bundle path for standard macOS apps', () => {
    expect(extractAppIconTargetPath('/Applications/Firefox.app/Contents/MacOS/firefox')).toBe(
      '/Applications/Firefox.app'
    )
  })

  it('extracts outermost host .app for nested helper processes', () => {
    expect(
      extractAppIconTargetPath(
        '/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Renderer).app/Contents/MacOS/Code Helper'
      )
    ).toBe('/Applications/Visual Studio Code.app')
  })

  it('returns original path when no .app segment is present (e.g. Windows .exe)', () => {
    expect(extractAppIconTargetPath('C:\\Program Files\\Mozilla Firefox\\firefox.exe')).toBe(
      'C:\\Program Files\\Mozilla Firefox\\firefox.exe'
    )
  })

  it('handles empty or whitespace input safely', () => {
    expect(extractAppIconTargetPath('   ')).toBe('')
  })
})
