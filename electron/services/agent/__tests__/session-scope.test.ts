/**
 * 会话作用域判定：用户 `@` 锁定的机器与目录，工具动手前按这里核对。
 * 口径与伙计 RemoteGrant 一致（id 认人 + 实时地址复核），本机路径归一化后再判包含。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { normalizeSessionScope, type SessionScope } from '@shared/types'
import {
  SessionScopeLock,
  scopeLockOf,
  normalizeLocalPath,
  isWithinDir,
} from '../session-scope'

const HOST_A: SessionScope['hosts'][number] = { id: 's1', name: '生产一号', address: 'ops@10.0.0.1:22' }
const HOST_B: SessionScope['hosts'][number] = { id: 's2', name: '生产二号', address: 'ops@10.0.0.2:2222' }

describe('normalizeSessionScope（收规范形）', () => {
  it('空范围不算锁定，返回 undefined', () => {
    expect(normalizeSessionScope(undefined)).toBeUndefined()
    expect(normalizeSessionScope({ hosts: [], directories: [] })).toBeUndefined()
    expect(normalizeSessionScope({ hosts: [], directories: [], localAllowed: true })).toBeUndefined()
    expect(normalizeSessionScope('nonsense')).toBeUndefined()
  })

  it('只把本机移出范围，也算锁定', () => {
    expect(normalizeSessionScope({ hosts: [], directories: [], localAllowed: false }))
      .toEqual({ hosts: [], directories: [], localAllowed: false })
  })

  it('主机按 id 去重、没 id 或没地址的条目丢掉；目录去重去空白', () => {
    const scope = normalizeSessionScope({
      hosts: [HOST_A, HOST_A, { id: '', name: 'x', address: 'a@b:22' }, { id: 's9', name: 'x' }],
      directories: ['/data/a', ' /data/a ', '', '/data/b'],
    })
    expect(scope?.hosts).toEqual([HOST_A])
    expect(scope?.directories).toEqual(['/data/a', '/data/b'])
  })
})

describe('scopeLockOf', () => {
  it('没锁过 / 锁了个空范围 → 没有判定器（行为与现状一致）', () => {
    expect(scopeLockOf(undefined)).toBeUndefined()
    expect(scopeLockOf({ hosts: [], directories: [] })).toBeUndefined()
  })

  it('任一维度锁了就有判定器', () => {
    expect(scopeLockOf({ hosts: [HOST_A], directories: [] })).toBeInstanceOf(SessionScopeLock)
    expect(scopeLockOf({ hosts: [], directories: ['/data'] })).toBeInstanceOf(SessionScopeLock)
    expect(scopeLockOf({ hosts: [], directories: [], localAllowed: false })).toBeInstanceOf(SessionScopeLock)
  })
})

describe('机器维度', () => {
  const lock = new SessionScopeLock({ hosts: [HOST_A, HOST_B], directories: [] })

  it('名单内的会话、地址没变 → 放行', () => {
    expect(lock.checkSession('s1', 'ops@10.0.0.1:22').allowed).toBe(true)
    expect(lock.checkSession('s2', 'ops@10.0.0.2:2222').allowed).toBe(true)
  })

  it('名单外的会话 → 拒绝，被拒目标是它的实时地址', () => {
    const v = lock.checkSession('sX', 'ops@10.0.0.9:22')
    expect(v.allowed).toBe(false)
    if (!v.allowed) {
      expect(v.deny.kind).toBe('host')
      expect(v.deny.target).toBe('ops@10.0.0.9:22')
    }
  })

  it('名单内的会话被改过地址 → 按改过的算，拒绝', () => {
    const v = lock.checkSession('s1', 'ops@10.0.0.1:2222')
    expect(v.allowed).toBe(false)
    if (!v.allowed) expect(v.deny.target).toBe('ops@10.0.0.1:2222')
  })

  it('会话已删、地址拿不到 → 拒绝', () => {
    expect(lock.checkSession('s1', undefined).allowed).toBe(false)
  })

  it('按实时地址核对（已开窗格）：名单内放行、名单外拒绝', () => {
    expect(lock.checkHostAddress('ops@10.0.0.2:2222').allowed).toBe(true)
    expect(lock.checkHostAddress('root@10.0.0.2:2222').allowed).toBe(false)
  })

  it('只锁了目录时，机器维度全放行', () => {
    const dirOnly = new SessionScopeLock({ hosts: [], directories: ['/data'] })
    expect(dirOnly.checkSession('anything', 'x@10.9.9.9:22').allowed).toBe(true)
    expect(dirOnly.checkHostAddress('x@10.9.9.9:22').allowed).toBe(true)
  })
})

describe('本机维度', () => {
  it('默认在范围内：只锁机器 / 只锁目录时本机都放行', () => {
    expect(new SessionScopeLock({ hosts: [HOST_A], directories: [] }).checkLocal().allowed).toBe(true)
    expect(new SessionScopeLock({ hosts: [], directories: ['/data'] }).checkLocal().allowed).toBe(true)
  })

  it('显式把本机移出范围 → 本机目标拒绝', () => {
    const v = new SessionScopeLock({ hosts: [HOST_A], directories: [], localAllowed: false }).checkLocal()
    expect(v.allowed).toBe(false)
    if (!v.allowed) expect(v.deny.kind).toBe('local')
  })
})

describe('目录维度（归一化后判包含）', () => {
  let root: string
  let inside: string
  let outside: string

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'sft-scope-'))
    inside = path.join(root, 'proj')
    outside = path.join(root, 'proj-evil')
    fs.mkdirSync(inside)
    fs.mkdirSync(outside)
    fs.mkdirSync(path.join(inside, 'sub'))
  })

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('锁定目录本身与子路径放行，目录外拒绝', () => {
    const lock = new SessionScopeLock({ hosts: [], directories: [inside] })
    expect(lock.checkLocalPath(inside, root).allowed).toBe(true)
    expect(lock.checkLocalPath(path.join(inside, 'sub', 'a.txt'), root).allowed).toBe(true)
    expect(lock.checkLocalPath(path.join(root, 'other.txt'), root).allowed).toBe(false)
  })

  it('同前缀的隔壁目录不算在内（按路径段比）', () => {
    const lock = new SessionScopeLock({ hosts: [], directories: [inside] })
    expect(lock.checkLocalPath(path.join(outside, 'a.txt'), root).allowed).toBe(false)
  })

  it('相对路径按 base 补全后再判', () => {
    const lock = new SessionScopeLock({ hosts: [], directories: [inside] })
    expect(lock.checkLocalPath('sub/a.txt', inside).allowed).toBe(true)
    expect(lock.checkLocalPath('../other.txt', inside).allowed).toBe(false)
  })

  it('`..` 绕路：先钻进锁定目录再跳出去，归一化后仍在外头 → 拒绝', () => {
    const lock = new SessionScopeLock({ hosts: [], directories: [inside] })
    const sneaky = path.join(inside, 'sub', '..', '..', 'proj-evil', 'a.txt')
    expect(lock.checkLocalPath(sneaky, root).allowed).toBe(false)
  })

  it('符号链接绕路：链接在目录内、真身在目录外 → 按真身判，拒绝', () => {
    const link = path.join(inside, 'escape')
    fs.symlinkSync(outside, link)
    const lock = new SessionScopeLock({ hosts: [], directories: [inside] })
    expect(lock.checkLocalPath(path.join(link, 'a.txt'), root).allowed).toBe(false)
    // 链接指向目录内则放行
    const innerLink = path.join(inside, 'inner-link')
    fs.symlinkSync(path.join(inside, 'sub'), innerLink)
    expect(lock.checkLocalPath(path.join(innerLink, 'a.txt'), root).allowed).toBe(true)
  })

  it('还不存在的新文件：按它将落的位置判', () => {
    const lock = new SessionScopeLock({ hosts: [], directories: [inside] })
    expect(lock.checkLocalPath(path.join(inside, 'new-dir', 'new.txt'), root).allowed).toBe(true)
    expect(lock.checkLocalPath(path.join(root, 'new.txt'), root).allowed).toBe(false)
  })

  it('只锁了机器时，目录维度全放行', () => {
    const hostOnly = new SessionScopeLock({ hosts: [HOST_A], directories: [] })
    expect(hostOnly.checkLocalPath('/anywhere/at/all.txt', root).allowed).toBe(true)
  })

  it('normalizeLocalPath：展开 ~、折叠 ..、解析符号链接', () => {
    expect(normalizeLocalPath('~/x', root)).toBe(path.join(os.homedir(), 'x'))
    expect(normalizeLocalPath('a/../b', root)).toBe(path.join(root, 'b'))
    const link = path.join(root, 'link')
    fs.symlinkSync(inside, link)
    expect(normalizeLocalPath(path.join(link, 'f.txt'), root))
      .toBe(path.join(fs.realpathSync(inside), 'f.txt'))
  })

  it('isWithinDir：目录本身算在内，根目录包含一切', () => {
    expect(isWithinDir('/a/b', '/a/b')).toBe(true)
    expect(isWithinDir('/a/b/c', '/a/b')).toBe(true)
    expect(isWithinDir('/a/bc', '/a/b')).toBe(false)
    expect(isWithinDir('/x/y', '/')).toBe(true)
  })
})
