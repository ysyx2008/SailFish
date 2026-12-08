/**
 * 主会话的作用域判定：用户 `@` 锁定的机器与目录，工具动手前在这里核对。
 *
 * 判定口径与伙计的 RemoteGrant 一致：主机按已存会话 id 认人、连接时核对实时地址
 * 与选中时是否一致；区别只在名单来源（用户 `@` 选 vs 派出时批准）。
 * 本机路径先归一化（相对路径、`.`/`..`、符号链接都算清）再判包含，不给绕路留口子。
 */
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { isScopeLocked, type SessionScope } from '@shared/types'

export type ScopeDenyKind = 'host' | 'directory' | 'local'

export interface ScopeDeny {
  kind: ScopeDenyKind
  /** 被拒的目标（主机地址 / 归一化后的本机路径 / 本机） */
  target: string
}

export type ScopeVerdict = { allowed: true } | { allowed: false; deny: ScopeDeny }

const ALLOW: ScopeVerdict = { allowed: true }

function deny(kind: ScopeDenyKind, target: string): ScopeVerdict {
  return { allowed: false, deny: { kind, target } }
}

export class SessionScopeLock {
  constructor(private readonly scope: SessionScope) {}

  get raw(): SessionScope {
    return this.scope
  }

  /** 机器维度是否收紧（有主机条目，或本机被显式移除） */
  get hostLocked(): boolean {
    return this.scope.hosts.length > 0 || this.scope.localAllowed === false
  }

  /** 目录维度是否收紧 */
  get dirLocked(): boolean {
    return this.scope.directories.length > 0
  }

  /** 本机是否在范围内（缺省在内，显式移除才出去） */
  get localAllowed(): boolean {
    return this.scope.localAllowed !== false
  }

  /** 本机目标（本地终端、本机命令、本机文件工具的机器面） */
  checkLocal(): ScopeVerdict {
    if (!this.hostLocked) return ALLOW
    return this.localAllowed ? ALLOW : deny('local', 'local')
  }

  /**
   * 按已存会话 id 核对（开窗格、派伙计）：id 必须在名单内，
   * 且这台会话现在的地址与选中时一致——选中后被改过地址的，按改过处理，不许连。
   * currentAddress 拿不到（会话已删）时同样拒绝。
   */
  checkSession(sessionId: string, currentAddress: string | undefined): ScopeVerdict {
    if (!this.hostLocked) return ALLOW
    const granted = this.scope.hosts.find(h => h.id === sessionId)
    if (!granted) return deny('host', currentAddress ?? sessionId)
    if (!currentAddress || currentAddress !== granted.address) {
      return deny('host', currentAddress ?? granted.address)
    }
    return ALLOW
  }

  /** 按实时地址核对（已开着的窗格）：地址与名单里某台一致才放行 */
  checkHostAddress(address: string): ScopeVerdict {
    if (!this.hostLocked) return ALLOW
    return this.scope.hosts.some(h => h.address === address)
      ? ALLOW
      : deny('host', address)
  }

  /**
   * 本机路径核对目录维度。入参是工具自己口径解析出的本机路径（相对路径按 baseDir 补全），
   * 这里再做归一化（含符号链接）后与锁定目录比包含。
   */
  checkLocalPath(rawPath: string, baseDir: string): ScopeVerdict {
    if (!this.dirLocked) return ALLOW
    const target = normalizeLocalPath(rawPath, baseDir)
    const inside = this.scope.directories.some(dir =>
      isWithinDir(target, normalizeLocalPath(dir, baseDir))
    )
    return inside ? ALLOW : deny('directory', target)
  }
}

/** 没锁过时返回 undefined；锁了返回判定器 */
export function scopeLockOf(scope: SessionScope | undefined): SessionScopeLock | undefined {
  return isScopeLocked(scope) && scope ? new SessionScopeLock(scope) : undefined
}

/**
 * 本机路径归一化：展开 `~`、相对路径按 baseDir 补成绝对、`.`/`..` 折叠，
 * 再把真实存在的那一段换成 realpath（符号链接算清），不存在的尾巴原样拼回。
 */
export function normalizeLocalPath(rawPath: string, baseDir: string): string {
  let p = rawPath.trim()
  if (p === '~') p = os.homedir()
  else if (p.startsWith('~/') || p.startsWith('~\\')) p = path.join(os.homedir(), p.slice(2))
  if (!path.isAbsolute(p)) p = path.resolve(baseDir, p)
  p = path.resolve(p)
  return realpathExistingPrefix(p)
}

function realpathExistingPrefix(p: string): string {
  let current = p
  const rest: string[] = []
  for (;;) {
    try {
      const real = fs.realpathSync(current)
      return rest.length > 0 ? path.join(real, ...rest.reverse()) : real
    } catch {
      const parent = path.dirname(current)
      if (parent === current) return p
      rest.push(path.basename(current))
      current = parent
    }
  }
}

function comparable(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p
}

/** target 是否就是 dir 本身或落在 dir 之内（按路径段比，不按字符串前缀凑） */
export function isWithinDir(target: string, dir: string): boolean {
  const t = comparable(target)
  const d = comparable(dir)
  if (t === d) return true
  return t.startsWith(d.endsWith(path.sep) ? d : d + path.sep)
}
