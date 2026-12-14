/**
 * 巡检模板 Pinia store
 *
 * 模板与轮次快照存在既有配置存储里（config:get/setInspectionTemplates、
 * config:get/setInspectionRuns，与 sshSessions 同一套持久化机制），
 * 不另建数据库。轮次每模板最多保留 10 轮，防配置无限膨胀。
 *
 * 执行不走模型、不走伙计编排：直接复用终端通道——已有已连接的 SSH
 * 标签页就复用它的 pty，没有就以后台标签页（activate:false）新建连
 * 接，跑完就关掉；每条检查经 pty:executeInTerminal 跑，输出按
 * utils/inspection 的口径截断后存快照。
 */
import { ref, computed } from 'vue'
import { defineStore } from 'pinia'
import { v4 as uuidv4 } from 'uuid'
import { useConfigStore, type SshSession } from './config'
import { useTerminalStore } from './terminal'
import {
  evaluateInspectionCheck,
  diffInspectionRuns,
  sortInspectionDiff,
  truncateInspectionOutput,
  INSPECTION_CHECK_TIMEOUT_MS,
  INSPECTION_HOST_PARALLEL,
  INSPECTION_RUNS_KEEP_PER_TEMPLATE,
  type InspectionTemplate,
  type InspectionCheck,
  type InspectionRun,
  type InspectionHostResult,
  type InspectionCheckResult,
  type InspectionDiffItem,
} from '../utils/inspection'

export type { InspectionTemplate, InspectionCheck, InspectionRun, InspectionHostResult, InspectionCheckResult, InspectionDiffItem }

function newId(): string {
  return uuidv4()
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** 等一个 SSH 标签页连上（isConnected 且有 ptyId），超时返回 false */
async function waitForConnectedPty(terminalStore: ReturnType<typeof useTerminalStore>, tabId: string, timeoutMs = 30_000): Promise<string | null> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const tab = terminalStore.tabs.find(t => t.id === tabId)
    if (tab?.isConnected && tab.ptyId) return tab.ptyId
    if (tab && !tab.isLoading && !tab.isConnected) return null
    await sleep(300)
  }
  return null
}

export const useInspectionStore = defineStore('inspection', () => {
  const configStore = useConfigStore()
  const templates = ref<InspectionTemplate[]>([])
  const runs = ref<InspectionRun[]>([])
  const loaded = ref(false)

  const runningTemplateId = ref<string | null>(null)
  const progressDone = ref(0)
  const progressTotal = ref(0)
  const currentRun = ref<InspectionRun | null>(null)
  const lastDiff = ref<InspectionDiffItem[]>([])
  const lastIsBaseline = ref(false)
  const cancelRequested = ref(false)

  const isRunning = computed(() => runningTemplateId.value !== null)

  async function load(): Promise<void> {
    if (loaded.value) return
    try {
      templates.value = (await window.electronAPI.config.getInspectionTemplates()) || []
      runs.value = (await window.electronAPI.config.getInspectionRuns()) || []
    } catch {
      templates.value = []
      runs.value = []
    }
    loaded.value = true
  }

  async function saveTemplates(): Promise<void> {
    await window.electronAPI.config.setInspectionTemplates(JSON.parse(JSON.stringify(templates.value)))
  }

  async function saveRuns(): Promise<void> {
    await window.electronAPI.config.setInspectionRuns(JSON.parse(JSON.stringify(runs.value)))
  }

  function createTemplate(name: string): InspectionTemplate {
    const template: InspectionTemplate = {
      id: newId(),
      name: name.trim() || '未命名模板',
      checks: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
    templates.value.push(template)
    void saveTemplates()
    return template
  }

  function updateTemplate(template: InspectionTemplate): void {
    const index = templates.value.findIndex(t => t.id === template.id)
    if (index === -1) return
    templates.value[index] = { ...template, updatedAt: Date.now() }
    void saveTemplates()
  }

  function deleteTemplate(id: string): void {
    templates.value = templates.value.filter(t => t.id !== id)
    void saveTemplates()
  }

  function runsOfTemplate(templateId: string): InspectionRun[] {
    return runs.value
      .filter(r => r.templateId === templateId)
      .sort((a, b) => b.startedAt - a.startedAt)
  }

  function sessionsOfGroup(groupId: string): SshSession[] {
    return configStore.sshSessions.filter(s => (s.groupId || s.group || '') === groupId)
  }

  function sessionGroupName(groupId: string): string {
    return configStore.sessionGroups.find(g => g.id === groupId)?.name || groupId
  }

  /** 在一台主机上跑完一个模板的全部检查项（串行：同一 pty 内命令必须排队） */
  async function runOnSession(
    terminalStore: ReturnType<typeof useTerminalStore>,
    template: InspectionTemplate,
    session: SshSession
  ): Promise<InspectionHostResult> {
    const hostResult: InspectionHostResult = {
      sessionId: session.id,
      sessionName: session.name,
      host: session.host,
      results: [],
    }
    let tabId: string | null = null
    let createdTab = false
    let ptyId: string | null = null
    try {
      const existing = terminalStore.tabs.find(
        t => t.type === 'ssh' && t.sshSessionId === session.id && t.isConnected && t.ptyId
      )
      if (existing?.ptyId) {
        ptyId = existing.ptyId
      } else {
        const group = configStore.sessionGroups.find(g => g.id === (session.groupId || session.group))
        tabId = await terminalStore.createTab(
          'ssh',
          {
            host: session.host,
            port: session.port,
            username: session.username,
            password: session.password,
            privateKeyPath: session.privateKeyPath,
            passphrase: session.passphrase,
            jumpHost: session.jumpHostOverride ?? group?.jumpHost,
            encoding: session.encoding || 'utf-8',
            sessionId: session.id,
          },
          undefined,
          undefined,
          { id: newId(), activate: false }
        )
        createdTab = true
        ptyId = await waitForConnectedPty(terminalStore, tabId)
      }
      if (!ptyId) {
        for (const check of template.checks) {
          hostResult.results.push({
            checkId: check.id,
            checkName: check.name,
            status: 'error',
            output: '',
            durationMs: 0,
            error: '连接失败或超时',
          })
        }
        return hostResult
      }
      for (const check of template.checks) {
        if (cancelRequested.value) {
          hostResult.results.push({
            checkId: check.id,
            checkName: check.name,
            status: 'skipped',
            output: '',
            durationMs: 0,
          })
          continue
        }
        const started = Date.now()
        try {
          const outcome = await window.electronAPI.pty.executeInTerminal(
            ptyId,
            check.command,
            INSPECTION_CHECK_TIMEOUT_MS
          )
          const durationMs = Date.now() - started
          if (outcome.status === 'completed') {
            const output = truncateInspectionOutput(outcome.output || '')
            hostResult.results.push({
              checkId: check.id,
              checkName: check.name,
              status: evaluateInspectionCheck(check, output),
              output,
              durationMs,
            })
          } else if (outcome.status === 'timeout') {
            hostResult.results.push({
              checkId: check.id,
              checkName: check.name,
              status: 'error',
              output: truncateInspectionOutput(outcome.output || ''),
              durationMs,
              error: '命令执行超时',
            })
          } else {
            hostResult.results.push({
              checkId: check.id,
              checkName: check.name,
              status: 'error',
              output: '',
              durationMs,
              error: '终端实例不存在',
            })
          }
        } catch (err) {
          hostResult.results.push({
            checkId: check.id,
            checkName: check.name,
            status: 'error',
            output: '',
            durationMs: Date.now() - started,
            error: err instanceof Error ? err.message : String(err),
          })
        }
      }
      return hostResult
    } finally {
      // 本轮新建的后台标签页用完即关，不污染标签栏；复用的已有标签页不动
      if (createdTab && tabId) {
        await terminalStore.closeTab(tabId, true).catch(() => {})
      }
    }
  }

  /**
   * 跑一轮巡检：选模板 + 选主机组（复用已有主机分组）。主机间最多 4 路
   * 并行，同一主机内的检查项串行。跑完存快照并与上一轮同模板结果对比。
   */
  async function runInspection(template: InspectionTemplate, sessions: SshSession[]): Promise<InspectionRun | null> {
    if (runningTemplateId.value) return null
    if (template.checks.length === 0 || sessions.length === 0) return null
    const terminalStore = useTerminalStore()
    const previous = runsOfTemplate(template.id)[0] || null
    runningTemplateId.value = template.id
    cancelRequested.value = false
    progressDone.value = 0
    progressTotal.value = sessions.length
    const startedAt = Date.now()
    const hosts: InspectionHostResult[] = []
    try {
      // 固定 4 路并发的工作池
      const queue = [...sessions]
      const workers = Array.from({ length: Math.min(INSPECTION_HOST_PARALLEL, queue.length) }, async () => {
        while (queue.length > 0) {
          const session = queue.shift()
          if (!session) break
          const hostResult = await runOnSession(terminalStore, template, session)
          hosts.push(hostResult)
          progressDone.value += 1
        }
      })
      await Promise.all(workers)
      const run: InspectionRun = {
        id: newId(),
        templateId: template.id,
        templateName: template.name,
        startedAt,
        finishedAt: Date.now(),
        hosts,
      }
      // 存快照：每模板最多保留 10 轮（本轮 + 同模板旧轮次取前 9 轮）
      const sameTemplate = runs.value.filter(r => r.templateId === template.id)
      const others = runs.value.filter(r => r.templateId !== template.id)
      runs.value = [run, ...sameTemplate.slice(0, INSPECTION_RUNS_KEEP_PER_TEMPLATE - 1), ...others]
      await saveRuns()
      currentRun.value = run
      lastIsBaseline.value = !previous
      lastDiff.value = sortInspectionDiff(diffInspectionRuns(previous, run))
      return run
    } finally {
      runningTemplateId.value = null
    }
  }

  function requestCancel(): void {
    cancelRequested.value = true
  }

  return {
    templates,
    runs,
    loaded,
    runningTemplateId,
    progressDone,
    progressTotal,
    currentRun,
    lastDiff,
    lastIsBaseline,
    isRunning,
    load,
    createTemplate,
    updateTemplate,
    deleteTemplate,
    runsOfTemplate,
    sessionsOfGroup,
    sessionGroupName,
    runInspection,
    requestCancel,
  }
})
