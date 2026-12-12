/**
 * 长会话持久化优化测试：
 * - compressedArchives 外置到 archives/<id>.json，meta.json 保持轻量
 * - 兼容老格式（meta.json 内联 compressedArchives）并平滑外置
 * - 轻量读（omitMessages/omitArchives/omitWorkingContext/omitSteps）不破坏磁盘原数据
 * - knownCounts 增量保存与异步按 ID 读取
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { AgentRecordStore } from '../agent-record-store'
import { getSessionDirPath } from '../session-persistence'
import type { AgentRecord } from '@shared/types'

const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
const INLINE_IMG = `data:image/png;base64,${PNG_B64}`

function makeArchive(id: string, body: string, timestamp: number) {
  return {
    id,
    messages: [
      { role: 'user' as const, content: `巡检请求 ${id}` },
      { role: 'assistant' as const, content: body },
    ],
    summary: `摘要 ${id}`,
    timestamp,
  }
}

function makeRecord(id: string, overrides: Partial<AgentRecord> = {}): AgentRecord {
  const ts = overrides.timestamp ?? Date.UTC(2026, 10, 1, 10, 0, 0)
  return {
    id,
    kind: 'task',
    timestamp: ts,
    terminalId: 'tab-1',
    agentKey: 'tab-1',
    terminalType: 'ssh',
    sshHost: 'prod-01',
    userTask: '给我巡检',
    steps: [
      { id: 's1', type: 'user_task', content: '给我巡检', timestamp: ts },
      { id: 's2', type: 'message', content: '巡检正常', timestamp: ts + 100 },
      { id: 's3', type: 'final_result', content: '巡检完成', timestamp: ts + 200 },
    ],
    messages: [
      { role: 'user', content: '给我巡检' },
      { role: 'assistant', content: '巡检正常' },
    ],
    workingContext: [
      { role: 'system', content: 'sys' },
      { role: 'user', content: '最近巡检' },
    ],
    compressedArchives: [
      makeArchive('archive_1', '第 1 轮完整命令输出'.repeat(200), ts + 50),
      makeArchive('archive_2', '第 2 轮完整命令输出'.repeat(200), ts + 150),
    ],
    loadedSkills: ['terminal'],
    duration: 500,
    status: 'completed',
    ...overrides,
  }
}

describe('SessionPersistence 归档外置与轻量读', () => {
  let dir: string
  let store: AgentRecordStore

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sft-archives-'))
    store = new AgentRecordStore(dir)
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('将 compressedArchives 外置到 archives/<id>.json，meta.json 只保留 ID 列表且同步/异步读回完整', async () => {
    const rec = makeRecord('sess-ext-1')
    store.saveAgentRecord(rec)

    const sDir = getSessionDirPath(store.agentDirectory, '2026-11-01', rec.id)
    const metaRaw = JSON.parse(fs.readFileSync(path.join(sDir, 'meta.json'), 'utf-8'))

    expect(metaRaw.compressedArchives).toBeUndefined()
    expect(metaRaw.compressedArchiveIds).toEqual(['archive_1', 'archive_2'])
    expect(fs.existsSync(path.join(sDir, 'archives', 'archive_1.json'))).toBe(true)
    expect(fs.existsSync(path.join(sDir, 'archives', 'archive_2.json'))).toBe(true)

    const loadedSync = store.getAgentRecordById(rec.id)!
    const loadedAsync = (await store.getAgentRecordByIdAsync(rec.id))!

    for (const loaded of [loadedSync, loadedAsync]) {
      expect(loaded.compressedArchives?.map(a => a.id)).toEqual(['archive_1', 'archive_2'])
      expect(loaded.compressedArchives?.[0].messages[1].content).toBe(rec.compressedArchives![0].messages[1].content)
      expect(loaded.workingContext).toEqual(rec.workingContext)
      expect(loaded.messages).toHaveLength(2)
      expect(loaded.steps).toHaveLength(3)
    }
  })

  it('已落盘的归档文件不会在后续 checkpoint 中重复覆写，新增归档增量写出', () => {
    const rec = makeRecord('sess-inc-1', {
      compressedArchives: [makeArchive('archive_1', '第一份归档', 1000)],
    })
    store.saveAgentRecord(rec)

    const sDir = getSessionDirPath(store.agentDirectory, '2026-11-01', rec.id)
    const archive1Path = path.join(sDir, 'archives', 'archive_1.json')
    const sentinelTime = new Date(2020, 0, 1)
    fs.utimesSync(archive1Path, sentinelTime, sentinelTime)

    const rec2: AgentRecord = {
      ...rec,
      steps: [...rec.steps, { id: 's4', type: 'message', content: '第二轮', timestamp: rec.timestamp + 300 }],
      messages: [...(rec.messages ?? []), { role: 'user', content: '再来一次' }],
      compressedArchives: [
        rec.compressedArchives![0],
        makeArchive('archive_2', '第二份归档', 2000),
      ],
    }
    store.saveAgentRecord(rec2, { knownCounts: { steps: 3, messages: 2 } })

    // archive_1 未被覆写
    expect(fs.statSync(archive1Path).mtimeMs).toBe(sentinelTime.getTime())
    // archive_2 已增量写出
    expect(fs.existsSync(path.join(sDir, 'archives', 'archive_2.json'))).toBe(true)

    const loaded = store.getAgentRecordById(rec.id)!
    expect(loaded.steps.map(s => s.id)).toEqual(['s1', 's2', 's3', 's4'])
    expect(loaded.messages).toHaveLength(3)
    expect(loaded.compressedArchives?.map(a => a.id)).toEqual(['archive_1', 'archive_2'])
  })

  it('兼容老格式（meta.json 内联 compressedArchives），再次保存后无损迁移至外置目录', () => {
    const rec = makeRecord('sess-legacy-meta', { compressedArchives: undefined })
    store.saveAgentRecord(rec)

    const sDir = getSessionDirPath(store.agentDirectory, '2026-11-01', rec.id)
    const metaFile = path.join(sDir, 'meta.json')
    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf-8'))
    const legacyArchive = makeArchive('legacy_1', '历史内联正文', 1234)
    meta.compressedArchives = [legacyArchive]
    fs.writeFileSync(metaFile, JSON.stringify(meta, null, 2))

    // 读旧格式
    const loadedLegacy = store.getAgentRecordById(rec.id)!
    expect(loadedLegacy.compressedArchives?.map(a => a.id)).toEqual(['legacy_1'])
    expect(loadedLegacy.compressedArchives?.[0].messages[1].content).toBe('历史内联正文')

    // 续聊保存后：自动外置且 meta.json 不再内联大正文
    store.saveAgentRecord({
      ...loadedLegacy,
      compressedArchives: [
        ...(loadedLegacy.compressedArchives ?? []),
        makeArchive('archive_new', '新归档正文', 5678),
      ],
    })

    const metaAfter = JSON.parse(fs.readFileSync(metaFile, 'utf-8'))
    expect(metaAfter.compressedArchives).toBeUndefined()
    expect(metaAfter.compressedArchiveIds).toEqual(['legacy_1', 'archive_new'])
    expect(fs.existsSync(path.join(sDir, 'archives', 'legacy_1.json'))).toBe(true)
    expect(fs.existsSync(path.join(sDir, 'archives', 'archive_new.json'))).toBe(true)

    const reloaded = store.getAgentRecordById(rec.id)!
    expect(reloaded.compressedArchives?.map(a => a.id)).toEqual(['legacy_1', 'archive_new'])
  })

  it('崩溃在写完归档但 meta 未更新时仍可从 archives/ 目录补读，且特殊字符 ID 不会路径穿越', () => {
    const weirdId = '../escape/archive:1'
    const rec = makeRecord('sess-crash-1', {
      compressedArchives: [makeArchive(weirdId, '安全内容', 1000)],
    })
    store.saveAgentRecord(rec)

    const sDir = getSessionDirPath(store.agentDirectory, '2026-11-01', rec.id)
    // 确认未发生路径穿越
    const archiveFiles = fs.readdirSync(path.join(sDir, 'archives'))
    expect(archiveFiles).toHaveLength(1)
    expect(archiveFiles[0]).not.toContain('..')

    // 模拟崩溃：清空 meta.compressedArchiveIds，但目录里仍有归档文件
    const metaFile = path.join(sDir, 'meta.json')
    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf-8'))
    delete meta.compressedArchiveIds
    fs.writeFileSync(metaFile, JSON.stringify(meta, null, 2))

    const loaded = store.getAgentRecordById(rec.id)!
    expect(loaded.compressedArchives?.map(a => a.id)).toEqual([weirdId])
  })

  it('轻量读（UI 选项与 omitSteps）跳过后端大字段，且绝不回写破坏磁盘完整数据', async () => {
    const rec = makeRecord('sess-partial-1')
    store.saveAgentRecord(rec)

    // 人为把一条带内联 base64 图片的 step 塞进 steps.jsonl，模拟老记录触发 lazy 外化检查
    const sDir = getSessionDirPath(store.agentDirectory, '2026-11-01', rec.id)
    const stepsFile = path.join(sDir, 'steps.jsonl')
    const lines = fs.readFileSync(stepsFile, 'utf-8').trim().split('\n').map(l => JSON.parse(l))
    lines[0].images = [INLINE_IMG]
    fs.writeFileSync(stepsFile, lines.map(l => JSON.stringify(l)).join('\n') + '\n')

    // 前端常规轻量读
    const uiView = (await store.getAgentRecordByIdAsync(rec.id, {
      omitMessages: true,
      omitArchives: true,
      omitWorkingContext: true,
    }))!
    expect(uiView.steps).toHaveLength(3)
    expect(uiView.steps[0].images?.[0]).toMatch(/^sft-local:\/\/history-image\//)
    expect(uiView.messages).toEqual([])
    expect(uiView.compressedArchives).toBeUndefined()
    expect(uiView.workingContext).toBeUndefined()

    // 仅读元数据（技能胶囊）
    const metaOnly = (await store.getAgentRecordByIdAsync(rec.id, {
      omitMessages: true,
      omitArchives: true,
      omitWorkingContext: true,
      omitSteps: true,
    }))!
    expect(metaOnly.steps).toEqual([])
    expect(metaOnly.loadedSkills).toEqual(['terminal'])

    // 关键不变量：磁盘上的 messages / workingContext / archives 完好无损！
    const fullAfter = store.getAgentRecordById(rec.id)!
    expect(fullAfter.messages).toHaveLength(2)
    expect(fullAfter.workingContext).toEqual(rec.workingContext)
    expect(fullAfter.compressedArchives?.map(a => a.id)).toEqual(['archive_1', 'archive_2'])
  })

  it('删除会话时连同 archives 目录一起删除', () => {
    const rec = makeRecord('sess-del-1')
    store.saveAgentRecord(rec)
    const sDir = getSessionDirPath(store.agentDirectory, '2026-11-01', rec.id)
    expect(fs.existsSync(path.join(sDir, 'archives'))).toBe(true)

    expect(store.deleteAgentRecord(rec.id)).toBe(true)
    expect(fs.existsSync(sDir)).toBe(false)
  })
})
