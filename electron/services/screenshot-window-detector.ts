/**
 * 跨平台可见顶层窗口枚举器（零原生 npm 依赖、零额外系统权限）。
 *
 * - macOS：通过系统自带 osascript (JXA) 调用 CoreGraphics CGWindowListCopyWindowInfo，
 *   天然按 Z-order 从顶到底返回全局逻辑像素（DIP）窗口边界，实测 ~70ms。
 * - Windows：通过系统自带 PowerShell 调用 Win32 EnumWindows + DwmGetWindowAttribute
 *   (DWMWA_EXTENDED_FRAME_BOUNDS 去除透明阴影边框，DWMWA_CLOAKED 过滤隐藏 UWP/虚拟桌面窗口)，
 *   再经由 screenToDipRect 转换为 Electron DIP 坐标。
 * - 其他平台：安全降级返回空数组。
 */
import { execFile } from 'child_process'
import { promisify } from 'util'
import { createLogger } from '../utils/logger'
import { MIN_DETECTED_WINDOW_EDGE, type DetectedWindowRect } from '@shared/screenshot-window-hit'
import type { DipRect } from '@shared/screenshot-geometry'

const execFileAsync = promisify(execFile)
const log = createLogger('ScreenshotWindowDetector')

const MACOS_TIMEOUT_MS = 1500
const WIN32_TIMEOUT_MS = 2500
const MAX_STDOUT_BYTES = 2 * 1024 * 1024

/**
 * macOS JXA：枚举当前屏幕所有 layer=0 的可见应用窗口（按 Z-order 从前到后），
 * 排除系统桌面/菜单栏/Dock/透明壳与过小窗口。
 */
const MACOS_JXA_WINDOW_LIST_SCRIPT = [
  'ObjC.import("CoreGraphics");',
  'const ref = $.CGWindowListCopyWindowInfo(',
  '  $.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements,',
  '  $.kCGNullWindowID',
  ');',
  'const arr = ref ? (ObjC.deepUnwrap(ObjC.castRefToObject(ref)) || []) : [];',
  'const skipOwners = new Set(["Window Server", "Dock", "Wallpaper", "Spotlight", "Notification Center"]);',
  'const out = [];',
  'for (const w of arr) {',
  '  if (w.kCGWindowLayer !== 0) continue;',
  '  if (w.kCGWindowIsOnscreen === false) continue;',
  '  if (typeof w.kCGWindowAlpha === "number" && w.kCGWindowAlpha <= 0.01) continue;',
  '  const owner = typeof w.kCGWindowOwnerName === "string" ? w.kCGWindowOwnerName : "";',
  '  if (skipOwners.has(owner)) continue;',
  '  const b = w.kCGWindowBounds;',
  `  if (!b || b.Width < ${MIN_DETECTED_WINDOW_EDGE} || b.Height < ${MIN_DETECTED_WINDOW_EDGE}) continue;`,
  '  out.push({',
  '    x: Math.round(b.X),',
  '    y: Math.round(b.Y),',
  '    width: Math.round(b.Width),',
  '    height: Math.round(b.Height),',
  '    owner,',
  '    title: typeof w.kCGWindowName === "string" ? w.kCGWindowName : ""',
  '  });',
  '}',
  'JSON.stringify(out);',
].join('\n')

/**
 * Windows PowerShell + P/Invoke：按 Z-order 从顶到底枚举所有可见顶层窗口的实际可视边界（物理像素）。
 */
const WIN32_PS_WINDOW_LIST_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class SailFishWinEnum {
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out RECT pvAttribute, int cbAttribute);

  public class WinInfo {
    public int x; public int y; public int width; public int height; public string title;
  }

  public static List<WinInfo> GetVisibleWindows() {
    try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch {}
    var skipClasses = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
      "Shell_TrayWnd", "Shell_SecondaryTrayWnd", "Progman", "WorkerW", "Windows.UI.Core.CoreWindow"
    };
    var list = new List<WinInfo>();
    EnumWindows((hWnd, lParam) => {
      if (!IsWindowVisible(hWnd) || IsIconic(hWnd)) return true;
      int cloaked = 0;
      if (DwmGetWindowAttribute(hWnd, 14, out cloaked, sizeof(int)) == 0 && cloaked != 0) return true;
      var clsSb = new StringBuilder(128);
      GetClassName(hWnd, clsSb, clsSb.Capacity);
      if (skipClasses.Contains(clsSb.ToString())) return true;
      var titleSb = new StringBuilder(256);
      GetWindowText(hWnd, titleSb, titleSb.Capacity);
      string title = titleSb.ToString();
      int exStyle = GetWindowLong(hWnd, -20);
      if ((exStyle & 0x00000080) != 0 && string.IsNullOrEmpty(title)) return true;
      RECT rect;
      if (DwmGetWindowAttribute(hWnd, 9, out rect, Marshal.SizeOf(typeof(RECT))) != 0) {
        if (!GetWindowRect(hWnd, out rect)) return true;
      }
      int w = rect.Right - rect.Left;
      int h = rect.Bottom - rect.Top;
      if (w < ${MIN_DETECTED_WINDOW_EDGE} || h < ${MIN_DETECTED_WINDOW_EDGE}) return true;
      list.Add(new WinInfo { x = rect.Left, y = rect.Top, width = w, height = h, title = title });
      return true;
    }, IntPtr.Zero);
    return list;
  }
}
"@
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
ConvertTo-Json -InputObject ([SailFishWinEnum]::GetVisibleWindows()) -Compress
`.trim()

export interface WindowDetectorDeps {
  platform?: NodeJS.Platform
  execCommand?: (file: string, args: string[], timeoutMs: number) => Promise<string>
  /** Windows 物理像素矩形 → Electron DIP 矩形换算（由 Electron screen.screenToDipRect 提供） */
  screenToDipRect?: (physicalRect: DipRect) => DipRect
}

async function defaultExecCommand(file: string, args: string[], timeoutMs: number): Promise<string> {
  const { stdout } = await execFileAsync(file, args, {
    timeout: timeoutMs,
    maxBuffer: MAX_STDOUT_BYTES,
    windowsHide: true,
  })
  return stdout
}

/** 解析并校验子进程输出的 JSON 窗口列表（容忍 PowerShell 单对象而非数组的情况） */
export function parseDetectedWindowListJson(
  rawStdout: string,
  transformRect?: (rect: DipRect) => DipRect,
): DetectedWindowRect[] {
  const trimmed = rawStdout.trim()
  if (!trimmed) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return []
  }
  const items = Array.isArray(parsed) ? parsed : (parsed && typeof parsed === 'object' ? [parsed] : [])
  const result: DetectedWindowRect[] = []
  for (const entry of items) {
    if (!entry || typeof entry !== 'object') continue
    const rec = entry as Record<string, unknown>
    const x = Number(rec.x)
    const y = Number(rec.y)
    const width = Number(rec.width)
    const height = Number(rec.height)
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height)) {
      continue
    }
    if (width < MIN_DETECTED_WINDOW_EDGE || height < MIN_DETECTED_WINDOW_EDGE) continue
    const rect = transformRect
      ? transformRect({ x, y, width, height })
      : { x, y, width, height }
    if (
      !Number.isFinite(rect.x)
      || !Number.isFinite(rect.y)
      || !Number.isFinite(rect.width)
      || !Number.isFinite(rect.height)
      || rect.width < MIN_DETECTED_WINDOW_EDGE
      || rect.height < MIN_DETECTED_WINDOW_EDGE
    ) {
      continue
    }
    const item: DetectedWindowRect = {
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    }
    if (typeof rec.title === 'string' && rec.title) item.title = rec.title
    if (typeof rec.owner === 'string' && rec.owner) item.owner = rec.owner
    result.push(item)
  }
  return result
}

/**
 * 枚举当前屏幕上按 Z-order 从顶到底排列的可见软件窗口（全局 DIP 坐标）。
 * 任何平台限制或子进程失败都会安全返回空数组，绝不影响基础框选截图流程。
 */
export async function detectVisibleWindows(deps: WindowDetectorDeps = {}): Promise<DetectedWindowRect[]> {
  const platform = deps.platform ?? process.platform
  const execCommand = deps.execCommand ?? defaultExecCommand

  try {
    if (platform === 'darwin') {
      const stdout = await execCommand(
        'osascript',
        ['-l', 'JavaScript', '-e', MACOS_JXA_WINDOW_LIST_SCRIPT],
        MACOS_TIMEOUT_MS,
      )
      return parseDetectedWindowListJson(stdout)
    }

    if (platform === 'win32') {
      const stdout = await execCommand(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-WindowStyle',
          'Hidden',
          '-ExecutionPolicy',
          'Bypass',
          '-Command',
          WIN32_PS_WINDOW_LIST_SCRIPT,
        ],
        WIN32_TIMEOUT_MS,
      )
      return parseDetectedWindowListJson(stdout, deps.screenToDipRect)
    }
  } catch (error) {
    log.warn('detectVisibleWindows failed, falling back to manual drag selection', error)
  }

  return []
}
