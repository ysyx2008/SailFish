/**
 * 邮箱技能执行器
 */

import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { createLogger } from '../../../../utils/logger'
import type { ToolResult, AgentConfig } from '../../types'

const log = createLogger('EmailExecutor')
import type { ToolExecutorConfig } from '../../tool-executor'
import { t } from '../../i18n'
import { riskNeedsConfirm } from '../../command-audit/confirm-policy'
import { getEmailCredential } from '../../../credential.service'
import {
  isSessionOpen,
  getSession,
  createSession,
  closeSession,
  getServerConfig,
  getActiveSession,
  setActiveAccountId,
  type EmailSession
} from './session'
import { getTerminalStateService } from '../../../terminal-state.service'
import {
  extractZipFile,
  isZipAttachmentFilename,
  resolveUniqueExtractDirForZip
} from '../../../../utils/zip-extract'
import { ensureUniquePath } from '../../../../utils/unique-path'

// 动态导入的模块
let ImapFlow: typeof import('imapflow').ImapFlow
let nodemailer: typeof import('nodemailer')
let simpleParser: typeof import('mailparser').simpleParser

/**
 * 初始化依赖模块
 */
async function initDependencies(): Promise<void> {
  if (!ImapFlow) {
    const imapflow = await import('imapflow')
    ImapFlow = imapflow.ImapFlow
  }
  if (!nodemailer) {
    nodemailer = await import('nodemailer')
  }
  if (!simpleParser) {
    const mailparser = await import('mailparser')
    simpleParser = mailparser.simpleParser
  }
}

/**
 * 邮箱账户配置（从渲染进程传入）
 */
interface EmailAccountConfig {
  id: string
  name: string
  email: string
  provider: string
  authType: 'password' | 'oauth2'
  imapHost?: string
  imapPort?: number
  smtpHost?: string
  smtpPort?: number
  smtpSecure?: boolean
  rejectUnauthorized?: boolean
}

// 缓存的账户配置（通过 IPC 从渲染进程获取）
let cachedAccounts: EmailAccountConfig[] = []

function emailAccountConfigChanged(prev: EmailAccountConfig, next: EmailAccountConfig): boolean {
  return (
    prev.email !== next.email ||
    prev.provider !== next.provider ||
    prev.authType !== next.authType ||
    prev.imapHost !== next.imapHost ||
    prev.imapPort !== next.imapPort ||
    prev.smtpHost !== next.smtpHost ||
    prev.smtpPort !== next.smtpPort ||
    prev.smtpSecure !== next.smtpSecure ||
    (prev.rejectUnauthorized !== false) !== (next.rejectUnauthorized !== false)
  )
}

/**
 * 设置邮箱账户配置（由主进程调用）
 * 移除或修改关键连接配置的账户会主动关闭旧会话，避免继续复用过期连接
 */
export function setEmailAccounts(accounts: EmailAccountConfig[]): void {
  const prevMap = new Map(cachedAccounts.map(a => [a.id, a]))
  const nextMap = new Map(accounts.map(a => [a.id, a]))

  for (const [id, prev] of prevMap) {
    const next = nextMap.get(id)
    if (!next || emailAccountConfigChanged(prev, next)) {
      if (isSessionOpen(id)) {
        log.info(`Closing stale email session for ${prev.email} (${id})`)
        void closeSession(id)
      }
    }
  }

  cachedAccounts = accounts
}

/**
 * 获取已配置的全部邮箱账户
 */
export function getEmailAccounts(): EmailAccountConfig[] {
  return [...cachedAccounts]
}

/**
 * 获取邮箱账户配置
 */
function getEmailAccount(accountId?: string): EmailAccountConfig | undefined {
  if (accountId) {
    return cachedAccounts.find(a => a.id === accountId)
  }
  return cachedAccounts[0]
}

type EnsureEmailSessionResult =
  | { ok: true; session: EmailSession; alreadyConnected: boolean }
  | { ok: false; error: string }

// 单飞建连表：同一账户并发连接时复用在途 Promise，防止泄漏重复 IMAP/SMTP 连接
const connectingEmailPromises = new Map<string, Promise<EnsureEmailSessionResult>>()

async function ensureEmailSession(accountId?: string): Promise<EnsureEmailSessionResult> {
  const account = getEmailAccount(accountId)
  if (!account) {
    return {
      ok: false,
      error: cachedAccounts.length === 0
        ? t('email.no_accounts_configured')
        : t('email.account_not_found', { id: accountId || 'unknown' })
    }
  }

  const inflight = connectingEmailPromises.get(account.id)
  if (inflight) {
    return await inflight
  }

  if (isSessionOpen(account.id)) {
    const existingSession = getSession(account.id)
    if (existingSession?.imapClient?.usable) {
      setActiveAccountId(account.id)
      return { ok: true, session: existingSession, alreadyConnected: true }
    }
    log.info(`IMAP connection lost for ${account.email}, reconnecting...`)
    await closeSession(account.id)
  }

  const connectTask = (async (): Promise<EnsureEmailSessionResult> => {
    const credential = await getEmailCredential(account.id)
    if (!credential) {
      return {
        ok: false,
        error: t('email.credential_not_found', { email: account.email })
      }
    }

    const serverConfig = getServerConfig(account.provider, {
      imapHost: account.imapHost,
      imapPort: account.imapPort,
      smtpHost: account.smtpHost,
      smtpPort: account.smtpPort,
      smtpSecure: account.smtpSecure
    })

    try {
      const imapClient = new ImapFlow({
        host: serverConfig.imapHost,
        port: serverConfig.imapPort,
        secure: true,
        auth: {
          user: account.email,
          pass: credential
        },
        logger: false,
        tls: {
          rejectUnauthorized: account.rejectUnauthorized !== false
        }
      })

      await imapClient.connect()

      const smtpTransporter = nodemailer.createTransport({
        host: serverConfig.smtpHost,
        port: serverConfig.smtpPort,
        secure: serverConfig.smtpSecure,
        auth: {
          user: account.email,
          pass: credential
        },
        tls: {
          rejectUnauthorized: account.rejectUnauthorized !== false
        }
      })

      await smtpTransporter.verify()

      const session = createSession(account.id, account.email, imapClient, smtpTransporter)
      return { ok: true, session, alreadyConnected: false }
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : t('email.connect_failed')
      return { ok: false, error: errorMsg }
    }
  })()

  connectingEmailPromises.set(account.id, connectTask)
  try {
    return await connectTask
  } finally {
    if (connectingEmailPromises.get(account.id) === connectTask) {
      connectingEmailPromises.delete(account.id)
    }
  }
}

async function resolveEmailSession(
  args: Record<string, unknown>,
  options?: { requireSmtp?: boolean }
): Promise<{ ok: true; session: EmailSession } | { ok: false; error: string }> {
  const rawAccountId = typeof args.account_id === 'string' ? args.account_id.trim() : undefined
  const accountId = rawAccountId || undefined

  if (accountId) {
    const ensured = await ensureEmailSession(accountId)
    if (!ensured.ok) return ensured
    if (options?.requireSmtp && !ensured.session.smtpTransporter) {
      return { ok: false, error: t('email.not_connected') }
    }
    return { ok: true, session: ensured.session }
  }

  const session = getActiveSession()
  if (options?.requireSmtp) {
    if (!session || !session.smtpTransporter) {
      return { ok: false, error: t('email.not_connected') }
    }
    return { ok: true, session }
  }

  if (!session || !session.imapClient) {
    return { ok: false, error: t('email.not_connected') }
  }

  if (!session.imapClient.usable) {
    await closeSession(session.accountId)
    return {
      ok: false,
      error: t('email.connection_lost') + ' ' + t('email.please_reconnect')
    }
  }

  return { ok: true, session }
}

/**
 * 执行邮箱技能工具
 */
export async function executeEmailTool(
  toolName: string,
  ptyId: string,
  args: Record<string, unknown>,
  toolCallId: string,
  config: AgentConfig,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  await initDependencies()

  switch (toolName) {
    case 'email_connect':
      return await emailConnect(args, executor)
    case 'email_list':
      return await emailList(args, executor)
    case 'email_read':
      return await emailRead(args, executor)
    case 'email_download_attachment':
      return await emailDownloadAttachment(ptyId, args, executor)
    case 'email_search':
      return await emailSearch(args, executor)
    case 'email_send':
      return await emailSend(args, toolCallId, config, executor)
    case 'email_delete':
      return await emailDelete(args, toolCallId, config, executor)
    default:
      return { success: false, output: '', error: t('error.unknown_tool', { name: toolName }) }
  }
}

/**
 * 连接邮箱
 */
async function emailConnect(
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  const rawAccountId = typeof args.account_id === 'string' ? args.account_id.trim() : undefined
  const accountId = rawAccountId || undefined
  const ensured = await ensureEmailSession(accountId)
  if (!ensured.ok) {
    return { success: false, output: '', error: ensured.error }
  }

  const { session, alreadyConnected } = ensured
  let output = alreadyConnected
    ? t('email.already_connected', { email: session.email })
    : t('email.connected', { email: session.email })

  if (cachedAccounts.length > 1) {
    const accountsList = cachedAccounts
      .map(a => `- ${a.name} (${a.email}) ID: \`${a.id}\`${a.id === session.accountId ? ' [当前]' : ''}`)
      .join('\n')
    output += `\n\n已配置邮箱账户：\n${accountsList}`
  }

  executor.addStep({
    type: 'tool_result',
    content: output,
    toolName: 'email_connect',
    toolResult: output
  })

  return { success: true, output }
}

/**
 * 列出文件夹或邮件
 */
async function emailList(
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  const folder = args.folder as string | undefined
  const limit = Math.min(Math.max((args.limit as number) || 20, 1), 100)
  const page = Math.max((args.page as number) || 1, 1)

  // 获取目标或当前活动会话
  const resolved = await resolveEmailSession(args)
  if (!resolved.ok) {
    return { success: false, output: '', error: resolved.error }
  }
  const session = resolved.session
  const accountTag = cachedAccounts.length > 1 ? ` [${session.email}]` : ''

  try {
    if (!folder) {
      // 列出所有文件夹
      const mailboxes = await session.imapClient!.list()
      const folders = mailboxes.map(mb => {
        const flags = mb.flags ? Array.from(mb.flags).join(', ') : ''
        return `- **${mb.path}** ${flags ? `(${flags})` : ''}`
      })

      const output = `## ${t('email.folder_list')}${accountTag}\n\n${folders.join('\n')}`
      // content 简洁，toolResult 详细
      executor.addStep({
        type: 'tool_result',
        content: `📁 ${mailboxes.length} 个文件夹`,
        toolName: 'email_list',
        toolResult: output
      })

      return { success: true, output }
    }

    // 列出指定文件夹的邮件
    const lock = await session.imapClient.getMailboxLock(folder)
    try {
      const mailbox = session.imapClient.mailbox
      if (!mailbox) {
        return { success: false, output: '', error: t('email.folder_not_found', { folder }) }
      }

      const total = mailbox.exists || 0
      const start = Math.max(1, total - (page * limit) + 1)
      const end = Math.max(1, total - ((page - 1) * limit))

      if (total === 0) {
        const output = t('email.folder_empty', { folder })
        executor.addStep({
          type: 'tool_result',
          content: output,
          toolName: 'email_list',
          toolResult: output
        })
        return { success: true, output }
      }

      const messages: string[] = []
      for await (const message of session.imapClient.fetch(`${start}:${end}`, {
        envelope: true,
        flags: true,
        uid: true
      })) {
        const envelope = message.envelope
        if (!envelope) continue
        const flags = message.flags ? Array.from(message.flags) : []
        const seen = flags.includes('\\Seen') ? '' : '📬 '
        const flagged = flags.includes('\\Flagged') ? '⭐ ' : ''
        // 简化日期格式：只显示 MM/DD HH:mm
        const date = envelope.date ? formatShortDate(new Date(envelope.date)) : ''
        // 发件人只显示名字或邮箱前缀
        const fromAddr = envelope.from?.[0]
        const from = fromAddr ? formatAddress(fromAddr) : t('email.unknown_sender')
        const subject = envelope.subject || t('email.no_subject')

        messages.unshift(`- ${seen}${flagged}**${message.uid}** | ${from} | ${subject} | ${date}`)
      }

      const output = `## ${folder}${accountTag} (${total} ${t('email.total_messages')})\n\n${t('email.page_info', { page, limit })}\n\n${messages.join('\n')}`
      // content 简洁，toolResult 详细
      executor.addStep({
        type: 'tool_result',
        content: `📬 ${folder}: ${messages.length} 封邮件`,
        toolName: 'email_list',
        toolResult: output
      })

      return { success: true, output }
    } finally {
      lock.release()
    }
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : t('email.list_failed')
    return { success: false, output: '', error: errorMsg }
  }
}

/**
 * 读取邮件
 */
async function emailRead(
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  const folder = (args.folder as string) || 'INBOX'
  const uid = args.uid as number

  if (!uid) {
    return { success: false, output: '', error: t('email.uid_required') }
  }

  const resolved = await resolveEmailSession(args)
  if (!resolved.ok) {
    return { success: false, output: '', error: resolved.error }
  }
  const session = resolved.session

  try {
    const lock = await session.imapClient!.getMailboxLock(folder)
    try {
      // 获取邮件源
      const message = await session.imapClient.fetchOne(String(uid), {
        source: true,
        uid: true
      }, { uid: true })

      if (!message || !message.source) {
        return { success: false, output: '', error: t('email.message_not_found', { uid }) }
      }

      // 解析邮件
      const parsed = await simpleParser(message.source)

      // 构建输出 - 使用简洁格式
      let output = `## ${parsed.subject || t('email.no_subject')}\n\n`
      // 发件人只显示名字
      const fromName = parsed.from?.value?.[0] 
        ? formatAddress(parsed.from.value[0])
        : (parsed.from?.text || t('email.unknown_sender'))
      output += `**${t('email.from')}**: ${fromName}\n`
      // 收件人和抄送限制显示数量
      const toText = formatAddressList(parsed.to)
      if (toText) output += `**${t('email.to')}**: ${toText}\n`
      if (parsed.cc) {
        const ccText = formatAddressList(parsed.cc)
        if (ccText) output += `**${t('email.cc')}**: ${ccText}\n`
      }
      output += `**${t('email.date')}**: ${parsed.date?.toLocaleString() || ''}\n`
      output += `**UID**: ${uid}\n\n`

      // 正文
      output += `### ${t('email.body')}\n\n`
      if (parsed.text) {
        // 限制正文长度
        const bodyText = parsed.text.length > 5000
          ? parsed.text.substring(0, 5000) + `\n\n... (${t('email.body_truncated')})`
          : parsed.text
        output += bodyText + '\n'
      } else if (parsed.html) {
        output += `(HTML ${t('email.content')}, ${t('email.text_not_available')})\n`
      } else {
        output += t('email.no_content') + '\n'
      }

      // 附件
      if (parsed.attachments && parsed.attachments.length > 0) {
        output += `\n### ${t('email.attachments')} (${parsed.attachments.length})\n\n`
        parsed.attachments.forEach((att, i) => {
          const size = att.size ? `${(att.size / 1024).toFixed(1)} KB` : t('email.unknown_size')
          output += `${i + 1}. ${att.filename || t('email.unnamed_attachment')} (${size})\n`
        })
      }

      // content 简洁（只显示标题），toolResult 详细
      const subject = parsed.subject || t('email.no_subject')
      executor.addStep({
        type: 'tool_result',
        content: `📧 ${subject}`,
        toolName: 'email_read',
        toolResult: output
      })

      return { success: true, output }
    } finally {
      lock.release()
    }
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : t('email.read_failed')
    return { success: false, output: '', error: errorMsg }
  }
}

/**
 * 下载附件
 */
async function emailDownloadAttachment(
  ptyId: string,
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  const folder = (args.folder as string) || 'INBOX'
  const uid = args.uid as number
  const attachmentIndex = args.attachment_index as number
  const saveDirArg = args.save_dir as string | undefined
  const extractArg = args.extract as boolean | undefined

  if (!uid) {
    return { success: false, output: '', error: t('email.uid_required') }
  }

  if (!attachmentIndex || attachmentIndex < 1) {
    return { success: false, output: '', error: t('email.attachment_index_required') }
  }

  const resolved = await resolveEmailSession(args)
  if (!resolved.ok) {
    return { success: false, output: '', error: resolved.error }
  }
  const session = resolved.session

  try {
    const lock = await session.imapClient!.getMailboxLock(folder)
    try {
      const message = await session.imapClient.fetchOne(String(uid), {
        source: true,
        uid: true
      }, { uid: true })

      if (!message || !message.source) {
        return { success: false, output: '', error: t('email.message_not_found', { uid }) }
      }

      const parsed = await simpleParser(message.source)
      const attachments = parsed.attachments || []

      if (attachments.length === 0) {
        return { success: false, output: '', error: t('email.no_attachments') }
      }

      const attachment = attachments[attachmentIndex - 1]
      if (!attachment) {
        return {
          success: false,
          output: '',
          error: t('email.attachment_index_out_of_range', {
            index: attachmentIndex,
            count: attachments.length
          })
        }
      }

      const saveDir = resolveAttachmentSaveDir(ptyId, executor, saveDirArg)
      fs.mkdirSync(saveDir, { recursive: true })

      const attachmentName = getAttachmentFilename(attachment.filename, attachmentIndex)
      const savePath = ensureUniquePath(path.join(saveDir, attachmentName))
      const content = await attachmentContentToBuffer(attachment.content)
      fs.writeFileSync(savePath, content)

      let output = t('email.attachment_downloaded', {
        filename: path.basename(savePath),
        path: savePath
      })

      const shouldExtract = extractArg ?? isZipAttachmentFilename(path.basename(savePath))
      if (shouldExtract && isZipAttachmentFilename(path.basename(savePath))) {
        const extractDir = resolveUniqueExtractDirForZip(savePath)
        const { files } = extractZipFile(savePath, extractDir)
        const fileList = files.map(f => `- ${f}`).join('\n')
        output += '\n\n' + t('email.attachment_extracted', {
          count: files.length,
          dir: extractDir,
          files: fileList
        })
      }

      executor.addStep({
        type: 'tool_result',
        content: `📎 ${path.basename(savePath)}`,
        toolName: 'email_download_attachment',
        toolResult: output
      })

      return { success: true, output }
    } finally {
      lock.release()
    }
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : t('email.attachment_download_failed')
    return { success: false, output: '', error: errorMsg }
  }
}

/**
 * 搜索邮件
 */
async function emailSearch(
  args: Record<string, unknown>,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  const folder = (args.folder as string) || 'INBOX'
  const limit = Math.min(Math.max((args.limit as number) || 20, 1), 100)

  const resolved = await resolveEmailSession(args)
  if (!resolved.ok) {
    return { success: false, output: '', error: resolved.error }
  }
  const session = resolved.session
  const accountTag = cachedAccounts.length > 1 ? ` [${session.email}]` : ''

  try {
    const lock = await session.imapClient!.getMailboxLock(folder)
    try {
      // 构建搜索条件
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const searchCriteria: any = {}

      if (args.from) searchCriteria.from = args.from as string
      if (args.to) searchCriteria.to = args.to as string
      if (args.subject) searchCriteria.subject = args.subject as string
      if (args.text) searchCriteria.body = args.text as string
      if (args.since) searchCriteria.since = new Date(args.since as string)
      if (args.before) searchCriteria.before = new Date(args.before as string)
      if (args.unseen === true) searchCriteria.unseen = true

      // 执行搜索
      const searchResult = await session.imapClient.search(searchCriteria, { uid: true })
      const uids = Array.isArray(searchResult) ? searchResult : []

      if (uids.length === 0) {
        const output = t('email.no_results')
        executor.addStep({
          type: 'tool_result',
          content: output,
          toolName: 'email_search',
          toolResult: output
        })
        return { success: true, output }
      }

      // 获取最近的邮件
      const recentUids = uids.slice(-limit).reverse()
      const messages: string[] = []

      for await (const message of session.imapClient.fetch(recentUids.join(','), {
        envelope: true,
        flags: true,
        uid: true
      }, { uid: true })) {
        const envelope = message.envelope
        if (!envelope) continue
        const flags = message.flags ? Array.from(message.flags) : []
        const seen = flags.includes('\\Seen') ? '' : '📬 '
        const date = envelope.date ? formatShortDate(new Date(envelope.date)) : ''
        const fromAddr = envelope.from?.[0]
        const from = fromAddr ? formatAddress(fromAddr) : t('email.unknown_sender')
        const subject = envelope.subject || t('email.no_subject')

        messages.push(`- ${seen}**${message.uid}** | ${from} | ${subject} | ${date}`)
      }

      const output = `## ${t('email.search_results')}${accountTag} (${uids.length} ${t('email.found')})\n\n${t('email.showing', { count: messages.length })}\n\n${messages.join('\n')}`
      // content 简洁，toolResult 详细
      executor.addStep({
        type: 'tool_result',
        content: `🔍 搜索到 ${uids.length} 封邮件`,
        toolName: 'email_search',
        toolResult: output
      })

      return { success: true, output }
    } finally {
      lock.release()
    }
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : t('email.search_failed')
    return { success: false, output: '', error: errorMsg }
  }
}

/**
 * 发送邮件
 */
async function emailSend(
  args: Record<string, unknown>,
  toolCallId: string,
  config: AgentConfig,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  const to = args.to as string
  const subject = args.subject as string
  const body = args.body as string | undefined
  const html = args.html as string | undefined
  const cc = args.cc as string | undefined
  const bcc = args.bcc as string | undefined
  const attachments = args.attachments as string[] | undefined

  if (!to || !subject) {
    return { success: false, output: '', error: t('email.to_and_subject_required') }
  }

  const resolved = await resolveEmailSession(args, { requireSmtp: true })
  if (!resolved.ok) {
    return { success: false, output: '', error: resolved.error }
  }
  const session = resolved.session

  // 构建确认信息（多账户下明确发件邮箱）
  let confirmInfo = `${t('email.send_confirm')}\n\n`
  confirmInfo += `**${t('email.from')}**: ${session.email}\n`
  confirmInfo += `**${t('email.to')}**: ${to}\n`
  if (cc) confirmInfo += `**${t('email.cc')}**: ${cc}\n`
  if (bcc) confirmInfo += `**${t('email.bcc')}**: ${bcc}\n`
  confirmInfo += `**${t('email.subject')}**: ${subject}\n`
  if (body || html) {
    const bodyLen = (html || body || '').length
    confirmInfo += `**${t('email.body')}**: ${bodyLen} ${t('email.chars')}\n`
  }
  if (attachments && attachments.length > 0) {
    confirmInfo += `**${t('email.attachments')}**: ${attachments.length} ${t('email.files')}\n`
  }

  // 请求用户确认
  executor.addStep({
    type: 'tool_call',
    content: confirmInfo,
    toolName: 'email_send',
    toolArgs: { from: session.email, to, subject, body, html, cc, bcc, attachments },
    riskLevel: 'dangerous'
  })

  const approved = riskNeedsConfirm('dangerous', config.executionMode, config.commandRiskPolicy)
    ? await executor.waitForConfirmation(
        toolCallId,
        'email_send',
        { from: session.email, to, subject, body, html, cc, bcc, attachments },
        'dangerous'
      )
    : true

  if (!approved) {
    return { success: false, output: '', error: t('email.user_rejected') }
  }

  try {
    // 构建邮件选项
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const mailOptions: any = {
      from: session.email,
      to,
      subject,
      text: body,
      html: html
    }

    if (cc) mailOptions.cc = cc
    if (bcc) mailOptions.bcc = bcc

    // 处理附件
    if (attachments && attachments.length > 0) {
      mailOptions.attachments = attachments.map(filePath => {
        const absolutePath = path.isAbsolute(filePath) ? filePath : path.resolve(filePath)
        if (!fs.existsSync(absolutePath)) {
          throw new Error(t('email.attachment_not_found', { path: filePath }))
        }
        return {
          filename: path.basename(absolutePath),
          path: absolutePath
        }
      })
    }

    // 发送邮件
    const info = await session.smtpTransporter!.sendMail(mailOptions)

    const output = t('email.sent_success', { to, messageId: info.messageId })
    executor.addStep({
      type: 'tool_result',
      content: output,
      toolName: 'email_send',
      toolResult: output
    })

    return { success: true, output }
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : t('email.send_failed')
    return { success: false, output: '', error: errorMsg }
  }
}

/**
 * 删除/移动邮件
 */
async function emailDelete(
  args: Record<string, unknown>,
  toolCallId: string,
  config: AgentConfig,
  executor: ToolExecutorConfig
): Promise<ToolResult> {
  const folder = (args.folder as string) || 'INBOX'
  const uids = args.uids as number[]
  const action = args.action as 'trash' | 'delete' | 'move'
  const targetFolder = args.target_folder as string | undefined

  if (!uids || uids.length === 0) {
    return { success: false, output: '', error: t('email.uids_required') }
  }

  if (action === 'move' && !targetFolder) {
    return { success: false, output: '', error: t('email.target_folder_required') }
  }

  const resolved = await resolveEmailSession(args)
  if (!resolved.ok) {
    return { success: false, output: '', error: resolved.error }
  }
  const session = resolved.session

  // 构建确认信息
  const actionText = action === 'trash' ? t('email.action_trash')
    : action === 'delete' ? t('email.action_delete')
    : t('email.action_move', { folder: targetFolder || '' })

  const accountLine = `\n**${t('email.from')}**: ${session.email}`
  const confirmInfo = `${actionText}${accountLine}\n\n${t('email.affected_messages')}: ${uids.length}\nUIDs: ${uids.join(', ')}`

  // 删除/移动邮件：标 dangerous，宽松模式也会确认
  executor.addStep({
    type: 'tool_call',
    content: confirmInfo,
    toolName: 'email_delete',
    toolArgs: { action, count: uids.length },
    riskLevel: 'dangerous'
  })

  const approved = riskNeedsConfirm('dangerous', config.executionMode, config.commandRiskPolicy)
    ? await executor.waitForConfirmation(
        toolCallId,
        'email_delete',
        { action, uids },
        'dangerous'
      )
    : true

  if (!approved) {
    return { success: false, output: '', error: t('email.user_rejected') }
  }

  try {
    const lock = await session.imapClient!.getMailboxLock(folder)
    try {
      const uidSequence = uids.join(',')

      switch (action) {
        case 'trash':
          // 移动到垃圾箱
          await session.imapClient.messageMove(uidSequence, 'Trash', { uid: true })
          break
        case 'delete':
          // 永久删除
          await session.imapClient.messageDelete(uidSequence, { uid: true })
          break
        case 'move':
          // 移动到目标文件夹
          await session.imapClient.messageMove(uidSequence, targetFolder!, { uid: true })
          break
      }

      const output = t('email.operation_success', { count: uids.length, action: actionText })
      executor.addStep({
        type: 'tool_result',
        content: output,
        toolName: 'email_delete',
        toolResult: output
      })

      return { success: true, output }
    } finally {
      lock.release()
    }
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : t('email.operation_failed')
    return { success: false, output: '', error: errorMsg }
  }
}

// ============ 辅助函数 ============

/**
 * 检查会话是否有效
 */
function _isSessionValid(session: ReturnType<typeof getSession>): boolean {
  return !!session?.imapClient?.usable
}

/**
 * 截断输出
 */
function _truncateOutput(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text
  return text.slice(0, maxLength) + '\n\n... (' + t('email.output_truncated') + ')'
}

/**
 * 将附件内容转换为 Buffer
 */
async function attachmentContentToBuffer(content: unknown): Promise<Buffer> {
  if (Buffer.isBuffer(content)) {
    return content
  }

  if (content && typeof (content as NodeJS.ReadableStream)[Symbol.asyncIterator] === 'function') {
    const chunks: Buffer[] = []
    for await (const chunk of content as AsyncIterable<Buffer | string>) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }
    return Buffer.concat(chunks)
  }

  throw new Error(t('email.attachment_content_unavailable'))
}

/**
 * 解析附件保存目录
 */
function resolveAttachmentSaveDir(
  ptyId: string,
  executor: ToolExecutorConfig,
  saveDir?: string
): string {
  if (saveDir) {
    return resolvePathFromTerminal(ptyId, executor, saveDir)
  }

  return path.join(os.homedir(), 'Downloads', 'email-attachments')
}

/**
 * 解析路径。仅本地终端使用 cwd 解析相对路径，SSH 终端回退到本地家目录。
 */
function resolvePathFromTerminal(
  ptyId: string,
  executor: ToolExecutorConfig,
  filePath: string
): string {
  if (path.isAbsolute(filePath)) {
    return filePath
  }

  const terminalType = executor.terminalService.getTerminalType(ptyId)
  if (terminalType === 'local') {
    const cwd = getTerminalCwd(ptyId)
    if (cwd) {
      return path.resolve(cwd, filePath)
    }
  }

  return path.resolve(os.homedir(), filePath)
}

/**
 * 获取终端当前目录
 */
function getTerminalCwd(ptyId: string): string | undefined {
  const terminalStateService = getTerminalStateService()
  return terminalStateService.getCwd(ptyId)
}

/**
 * 生成附件文件名
 */
function getAttachmentFilename(filename: string | undefined, attachmentIndex: number): string {
  const safeName = filename ? path.basename(filename) : ''
  return safeName || `attachment-${attachmentIndex}`
}

/**
 * 格式化简短日期：MM/DD HH:mm
 */
function formatShortDate(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  const hours = String(date.getHours()).padStart(2, '0')
  const minutes = String(date.getMinutes()).padStart(2, '0')
  return `${month}/${day} ${hours}:${minutes}`
}

/**
 * 格式化邮箱地址，只保留名字或邮箱前缀
 */
function formatAddress(addr: { name?: string; address?: string }): string {
  if (addr.name) {
    return addr.name
  }
  if (addr.address) {
    // 只取邮箱 @ 前面的部分
    return addr.address.split('@')[0]
  }
  return ''
}

/**
 * 格式化地址列表，限制显示数量
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function formatAddressList(addresses: any, maxCount: number = 3): string {
  if (!addresses) return ''
  
  // 统一转为数组 - 处理 mailparser 的 AddressObject 类型
  let addrArray: Array<{ name?: string; address?: string }> = []
  
  if (Array.isArray(addresses)) {
    // AddressObject[] - 提取每个对象的 value
    addresses.forEach(addr => {
      if (addr.value && Array.isArray(addr.value)) {
        addrArray.push(...addr.value)
      } else if (addr.address) {
        addrArray.push(addr)
      }
    })
  } else if (addresses.value && Array.isArray(addresses.value)) {
    // 单个 AddressObject
    addrArray = addresses.value
  } else if (addresses.address) {
    addrArray = [addresses]
  }
  
  if (addrArray.length === 0) return ''
  
  const formatted = addrArray.slice(0, maxCount).map(formatAddress).filter(Boolean)
  
  if (addrArray.length > maxCount) {
    return formatted.join(', ') + ` 等 ${addrArray.length} 人`
  }
  
  return formatted.join(', ')
}

