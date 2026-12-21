/**
 * OfficeCLI 薄直通参数分类、路径解析与输出格式化（纯函数，无 Electron / 子进程依赖）
 *
 * 供 officecli_run 逃生舱工具和 OfficeCli.runArgs 共用：
 * - 黑名单拦截常驻进程/预览服务及修改本机环境的子命令
 * - 区分只读与写操作（含 view -o/--out/--output 识别、未知子命令保守按写处理）
 * - 解析读写文件路径并支持相对路径重写
 * - 统一处理 exit code 2 caveats 与超长输出截断
 */

import * as path from 'path'

export const FORBIDDEN_RESIDENT_COMMANDS = new Set([
  'open',
  'close',
  'save',
  'watch',
  'unwatch',
])

export const FORBIDDEN_HOST_COMMANDS = new Set([
  'install',
  'mcp',
  'skills',
  'plugins',
])

export const READ_ONLY_SUBCOMMANDS = new Set([
  'help',
  'get',
  'query',
  'dump',
  'raw',
  'validate',
])

export const KNOWN_WRITE_SUBCOMMANDS = new Set([
  'set',
  'add',
  'remove',
  'move',
  'swap',
  'batch',
  'raw-set',
  'add-part',
  'import',
  'refresh',
])

const GLOBAL_INFO_FLAGS = new Set(['--help', '-h', '-?', '--version'])
const HELP_FLAGS = new Set(['--help', '-h', '-?'])

/** OfficeCLI 中携带单独下一个 token 作为值的参数标志 */
const VALUE_TAKING_FLAGS = new Set([
  '--prop',
  '--data',
  '--input',
  '--commands',
  '--type',
  '--locale',
  '--start',
  '--end',
  '--max-lines',
  '--limit',
  '--cols',
  '--page',
  '--out',
  '-o',
  '--output',
  '--range',
  '--screenshot-width',
  '--screenshot-height',
  '--grid',
  '--render',
  '--depth',
  '--fields',
  '--format',
  '--author',
  '--to',
  '--after',
  '--before',
  '--index',
  '--mode',
  '--password',
  '--sheet',
])

const OUTPUT_FLAG_NAMES = ['--output', '--out', '-o']

const WPS_EXTENSIONS = new Set(['.wps', '.wpt', '.et', '.ett', '.dps', '.dpt'])
const OFFICE_EXTENSIONS = new Set([
  '.docx',
  '.doc',
  '.docm',
  '.xlsx',
  '.xls',
  '.xlsm',
  '.pptx',
  '.ppt',
  '.pptm',
  ...WPS_EXTENSIONS,
])

export const DEFAULT_PASSTHROUGH_MAX_OUTPUT_CHARS = 16_000

export interface ArgPathRef {
  /** args 数组中的下标 */
  argIndex: number
  /** 原始路径文本（去掉 -o= / --out= / -o 等前缀后） */
  value: string
  /** 重写回 args[argIndex] 时的前缀（如 '--out='、'-o' 或 ''） */
  prefix: string
}

export type OfficeCliClassification =
  | {
      kind: 'invalid'
      reason: string
    }
  | {
      kind: 'forbidden'
      subcommand: string
      reason: string
    }
  | {
      kind: 'read'
      subcommand: string | null
      /** 只读源文件（如 get/query/dump/raw/validate/view 的首个位置参数），用于 WPS 透明只读代理 */
      sourcePath?: ArgPathRef
    }
  | {
      kind: 'write'
      subcommand: string
      /** 只读源文件（如 view -o 的源文档、merge 的模板） */
      sourcePath?: ArgPathRef
      /** 写入目标文件（风险检查 + .bak 备份 + WPS 写回代理） */
      targetPath?: ArgPathRef
      /** 仅做相对路径解析、不做备份/风险检查的辅助输入文件（如 import 的 csv、batch 的 --input、merge 的 --data 文件） */
      extraInputPaths: ArgPathRef[]
      isCreate: boolean
      isMerge: boolean
      hasForce: boolean
      /** 未在已知集合中的未来子命令，保守按写操作对待 */
      isUnknownSubcommand: boolean
      /** 若 targetPath 为 WPS 扩展名且需写回，标记为 true（view -o 输出非 Office 产物时不走 WPS 代理） */
      proxyWriteTarget: boolean
    }

interface PositionalToken {
  argIndex: number
  value: string
}

export function isWpsExtension(filePath: string): boolean {
  return WPS_EXTENSIONS.has(path.extname(filePath).toLowerCase())
}

export function isOfficeDocumentExtension(filePath: string): boolean {
  return OFFICE_EXTENSIONS.has(path.extname(filePath).toLowerCase())
}

/** 提取 subcommand（跳过开头的全局 flag）及其后的位置参数 */
function parseCommandAndPositionals(args: string[]): {
  subcommandIndex: number
  subcommand: string | null
  positionals: PositionalToken[]
} {
  let subcommandIndex = -1
  let subcommand: string | null = null
  const positionals: PositionalToken[] = []

  let i = 0
  while (i < args.length) {
    const token = args[i]
    if (token === '--') {
      // -- 之后全部视作位置参数
      for (let j = i + 1; j < args.length; j++) {
        if (subcommand === null) {
          subcommandIndex = j
          subcommand = args[j]
        } else {
          positionals.push({ argIndex: j, value: args[j] })
        }
      }
      break
    }

    if (token.startsWith('-') && token !== '-') {
      if (token.includes('=')) {
        i += 1
        continue
      }
      // 短附着输出标志 -o/path
      if (token.startsWith('-o') && token.length > 2) {
        i += 1
        continue
      }
      if (VALUE_TAKING_FLAGS.has(token)) {
        i += 2
        continue
      }
      i += 1
      continue
    }

    if (subcommand === null) {
      subcommandIndex = i
      subcommand = token
    } else {
      positionals.push({ argIndex: i, value: token })
    }
    i += 1
  }

  return { subcommandIndex, subcommand, positionals }
}

/** 从 args 中提取输出文件标志（-o / --out / --output） */
function findOutputFlagRef(args: string[]): { ref?: ArgPathRef; missingValue?: boolean } {
  for (let i = 0; i < args.length; i++) {
    const token = args[i]
    if (token === '--') break

    // 独立标志：-o <val> / --out <val> / --output <val>
    if (OUTPUT_FLAG_NAMES.includes(token)) {
      const next = args[i + 1]
      if (!next || !next.trim()) {
        return { missingValue: true }
      }
      return { ref: { argIndex: i + 1, value: next, prefix: '' } }
    }

    // 等号形式：-o=<val> / --out=<val> / --output=<val>
    for (const flag of OUTPUT_FLAG_NAMES) {
      const eqPrefix = `${flag}=`
      if (token.startsWith(eqPrefix)) {
        const val = token.slice(eqPrefix.length)
        if (!val.trim()) {
          return { missingValue: true }
        }
        return { ref: { argIndex: i, value: val, prefix: eqPrefix } }
      }
    }

    // 短附着形式：-o<path>
    if (token.startsWith('-o') && token.length > 2 && !token.startsWith('-o=')) {
      const val = token.slice(2)
      if (!val.trim()) {
        return { missingValue: true }
      }
      return { ref: { argIndex: i, value: val, prefix: '-o' } }
    }
  }
  return {}
}

/** 从 args 中提取某个长选项的值引用（支持 --flag <val> 和 --flag=<val>） */
function findLongFlagValueRef(args: string[], flagName: string): ArgPathRef | undefined {
  const eqPrefix = `${flagName}=`
  for (let i = 0; i < args.length; i++) {
    const token = args[i]
    if (token === '--') break
    if (token === flagName) {
      const next = args[i + 1]
      if (next && next.trim()) {
        return { argIndex: i + 1, value: next, prefix: '' }
      }
      return undefined
    }
    if (token.startsWith(eqPrefix)) {
      const val = token.slice(eqPrefix.length)
      if (val.trim()) {
        return { argIndex: i, value: val, prefix: eqPrefix }
      }
      return undefined
    }
  }
  return undefined
}

function hasFlag(args: string[], flag: string): boolean {
  for (const token of args) {
    if (token === '--') break
    if (token === flag) return true
  }
  return false
}

function hasAnyHelpFlag(args: string[]): boolean {
  for (const token of args) {
    if (token === '--') break
    if (HELP_FLAGS.has(token)) return true
  }
  return false
}

function isLikelyFilePath(token: string): boolean {
  if (!token || !token.trim()) return false
  if (token.startsWith('/body') || token.startsWith('/slide') || token.startsWith('/sheet')) {
    return false
  }
  return isOfficeDocumentExtension(token)
}

function makeForbiddenReason(subcommand: string): string {
  if (FORBIDDEN_RESIDENT_COMMANDS.has(subcommand)) {
    return `officecli 子命令 "${subcommand}" 属于常驻进程或预览服务控制命令，已被 SailFish 禁用。SailFish 以无状态方式管理文档并自动刷新右侧预览，请直接调用 get/query/view/set/batch 等子命令，或优先使用 word_*/excel_*/ppt_* 主力工具。`
  }
  return `officecli 子命令 "${subcommand}" 会修改本机环境或安装插件/MCP/技能，已被 SailFish 禁用。`
}

/**
 * 分类并解析 officecli 参数数组。
 * `fileExists` 用于未知子命令判断首个位置参数是否为已存在的目标文件。
 */
export function classifyOfficeCliArgs(
  args: string[],
  fileExists?: (rawPath: string) => boolean
): OfficeCliClassification {
  if (!Array.isArray(args) || args.length === 0) {
    return {
      kind: 'invalid',
      reason: 'args 不能为空，请传入至少一个 officecli 参数（例如 ["help", "docx"]）。',
    }
  }

  for (const item of args) {
    if (typeof item !== 'string') {
      return {
        kind: 'invalid',
        reason: 'args 中的每一项都必须是字符串。',
      }
    }
  }

  const { subcommand, positionals } = parseCommandAndPositionals(args)

  // 无子命令：仅允许全局信息 flag（--help / -h / -? / --version）
  if (subcommand === null) {
    const hasGlobalInfo = args.some(t => GLOBAL_INFO_FLAGS.has(t))
    if (hasGlobalInfo) {
      return { kind: 'read', subcommand: null }
    }
    return {
      kind: 'invalid',
      reason: '未识别到 officecli 子命令或有效的全局参数（--help / --version）。',
    }
  }

  const cmd = subcommand.toLowerCase()

  // 黑名单最优先（包括带 --help 的黑名单命令也拒绝）
  if (FORBIDDEN_RESIDENT_COMMANDS.has(cmd) || FORBIDDEN_HOST_COMMANDS.has(cmd)) {
    return {
      kind: 'forbidden',
      subcommand: cmd,
      reason: makeForbiddenReason(cmd),
    }
  }

  // 非黑名单子命令带 --help / -h / -? 时按只读处理
  if (hasAnyHelpFlag(args)) {
    return { kind: 'read', subcommand: cmd }
  }

  // view 需要特别识别 -o / --out / --output
  if (cmd === 'view') {
    const sourcePath = positionals[0]
      ? { argIndex: positionals[0].argIndex, value: positionals[0].value, prefix: '' }
      : undefined
    const outputFlag = findOutputFlagRef(args)
    if (outputFlag.missingValue) {
      return {
        kind: 'invalid',
        reason: 'view 命令包含 -o/--out/--output 参数但未提供输出文件路径。',
      }
    }
    if (outputFlag.ref) {
      return {
        kind: 'write',
        subcommand: cmd,
        sourcePath,
        targetPath: outputFlag.ref,
        extraInputPaths: [],
        isCreate: false,
        isMerge: false,
        hasForce: false,
        isUnknownSubcommand: false,
        proxyWriteTarget: false,
      }
    }
    return { kind: 'read', subcommand: cmd, sourcePath }
  }

  // 只读子命令
  if (READ_ONLY_SUBCOMMANDS.has(cmd)) {
    const sourcePath = cmd !== 'help' && positionals[0]
      ? { argIndex: positionals[0].argIndex, value: positionals[0].value, prefix: '' }
      : undefined
    return { kind: 'read', subcommand: cmd, sourcePath }
  }

  // create：<file> [--force]
  if (cmd === 'create') {
    const targetPath = positionals[0]
      ? { argIndex: positionals[0].argIndex, value: positionals[0].value, prefix: '' }
      : undefined
    return {
      kind: 'write',
      subcommand: cmd,
      targetPath,
      extraInputPaths: [],
      isCreate: true,
      isMerge: false,
      hasForce: hasFlag(args, '--force'),
      isUnknownSubcommand: false,
      proxyWriteTarget: false,
    }
  }

  // merge：<template> <output> [--data <json|file>] [--force]
  if (cmd === 'merge') {
    const sourcePath = positionals[0]
      ? { argIndex: positionals[0].argIndex, value: positionals[0].value, prefix: '' }
      : undefined
    const targetPath = positionals[1]
      ? { argIndex: positionals[1].argIndex, value: positionals[1].value, prefix: '' }
      : undefined
    const extraInputPaths: ArgPathRef[] = []
    const dataRef = findLongFlagValueRef(args, '--data')
    if (dataRef) {
      const trimmed = dataRef.value.trim()
      // 仅当不是内联 JSON 时视为潜在文件路径
      if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
        extraInputPaths.push(dataRef)
      }
    }
    return {
      kind: 'write',
      subcommand: cmd,
      sourcePath,
      targetPath,
      extraInputPaths,
      isCreate: false,
      isMerge: true,
      hasForce: hasFlag(args, '--force'),
      isUnknownSubcommand: false,
      proxyWriteTarget: true,
    }
  }

  // 已知写操作：第一个位置参数为目标文件
  if (KNOWN_WRITE_SUBCOMMANDS.has(cmd)) {
    const targetPath = positionals[0]
      ? { argIndex: positionals[0].argIndex, value: positionals[0].value, prefix: '' }
      : undefined
    const extraInputPaths: ArgPathRef[] = []
    if (cmd === 'import' && positionals[2]) {
      extraInputPaths.push({
        argIndex: positionals[2].argIndex,
        value: positionals[2].value,
        prefix: '',
      })
    }
    if (cmd === 'batch') {
      const inputRef = findLongFlagValueRef(args, '--input')
      if (inputRef) extraInputPaths.push(inputRef)
    }
    return {
      kind: 'write',
      subcommand: cmd,
      targetPath,
      extraInputPaths,
      isCreate: false,
      isMerge: false,
      hasForce: hasFlag(args, '--force'),
      isUnknownSubcommand: false,
      proxyWriteTarget: true,
    }
  }

  // 未识别的新增子命令：不拦截，保守按写操作对待
  const firstPos = positionals[0]
  const targetPath = firstPos && (isLikelyFilePath(firstPos.value) || Boolean(fileExists?.(firstPos.value)))
    ? { argIndex: firstPos.argIndex, value: firstPos.value, prefix: '' }
    : undefined

  return {
    kind: 'write',
    subcommand: cmd,
    targetPath,
    extraInputPaths: [],
    isCreate: false,
    isMerge: false,
    hasForce: hasFlag(args, '--force'),
    isUnknownSubcommand: true,
    proxyWriteTarget: Boolean(targetPath),
  }
}

/** 将参数引用替换为新值（保留 -o / --out= 等前缀） */
export function rewriteArgRef(args: string[], ref: ArgPathRef, newValue: string): string[] {
  const next = [...args]
  next[ref.argIndex] = `${ref.prefix}${newValue}`
  return next
}

/** 截断超长输出，避免单次直通撑爆上下文 */
export function truncatePassthroughOutput(
  text: string,
  maxChars = DEFAULT_PASSTHROUGH_MAX_OUTPUT_CHARS
): { text: string; truncated: boolean; originalLength: number } {
  const originalLength = text.length
  if (originalLength <= maxChars) {
    return { text, truncated: false, originalLength }
  }
  const notice = `\n\n[输出已截断：共 ${originalLength} 字符，仅显示前 ${maxChars} 字符。可改用 --max-lines、--limit、--range 或更精确的选择器缩小范围。]`
  const sliceLen = Math.max(0, maxChars - notice.length)
  return {
    text: text.slice(0, sliceLen) + notice,
    truncated: true,
    originalLength,
  }
}

/** 判定 officecli 执行是否成功：exit 0，或 exit 2 且 JSON envelope 未标记 success=false */
export function isOfficeCliExitSuccess(
  code: number | null,
  jsonPayload: Record<string, unknown> | null
): boolean {
  if (code === 0) return true
  if (code === 2) {
    if (jsonPayload && typeof jsonPayload.success === 'boolean') {
      return jsonPayload.success
    }
    return true
  }
  return false
}
