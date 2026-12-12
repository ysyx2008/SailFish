import { ref } from 'vue'
import { describe, expect, it, vi } from 'vitest'
import type { SessionGroup, SshSession } from '../stores/config'
import { useSessionList } from './useSessionList'

const mockState = {
  sshSessions: [] as SshSession[],
  sessionGroups: [] as SessionGroup[],
  sessionSortBy: 'custom' as const,
  defaultGroupSortOrder: -1,
}

vi.mock('vue-i18n', () => ({
  useI18n: () => ({ t: (key: string) => (key === 'session.defaultGroup' ? '默认' : key) }),
}))

vi.mock('../stores/config', () => ({
  useConfigStore: () => mockState,
}))

function makeSession(partial: Partial<SshSession> & Pick<SshSession, 'id' | 'name' | 'host'>): SshSession {
  return {
    port: 22,
    username: 'root',
    authType: 'password',
    ...partial,
  } as SshSession
}

describe('useSessionList 搜索分组与排序', () => {
  it('未搜索时保留所有分组（含空分组）；搜索时隐藏 0 命中空分组并在组内按命中优先排序', () => {
    mockState.sessionGroups = [
      { id: 'g-prod', name: '生产环境', sortOrder: 1 },
      { id: 'g-empty', name: '测试环境', sortOrder: 2 },
    ]
    mockState.sshSessions = [
      makeSession({ id: 's1', name: 'MacBook Air Server', host: '192.168.31.116', username: 'yushen' }),
      makeSession({ id: 's2', name: '10.0 备份节点', host: '192.168.1.9', groupId: 'g-prod', sortOrder: 1 }),
      makeSession({ id: 's3', name: '核心网关', host: '10.0.10.2', groupId: 'g-prod', sortOrder: 2 }),
    ]

    const searchText = ref('')
    const { groupedSessions } = useSessionList(searchText)

    expect(Object.keys(groupedSessions.value)).toEqual(['生产环境', '测试环境', '默认'])
    expect(groupedSessions.value['测试环境'].sessions).toEqual([])

    // 输入 116：只留下有命中的「默认」组，不展示空分组
    searchText.value = '116'
    expect(Object.keys(groupedSessions.value)).toEqual(['默认'])
    expect(groupedSessions.value['默认'].sessions.map(s => s.id)).toEqual(['s1'])

    // 输入 10.0：组内 IP 前缀命中的 s3 排在仅名称命中的 s2 前面
    searchText.value = '10.0'
    expect(Object.keys(groupedSessions.value)).toEqual(['生产环境'])
    expect(groupedSessions.value['生产环境'].sessions.map(s => s.id)).toEqual(['s3', 's2'])

    // 无命中时返回空对象，触发空态提示
    searchText.value = 'no-such-host'
    expect(Object.keys(groupedSessions.value)).toEqual([])

    // 清空后恢复所有分组与原排序
    searchText.value = ''
    expect(Object.keys(groupedSessions.value)).toEqual(['生产环境', '测试环境', '默认'])
    expect(groupedSessions.value['生产环境'].sessions.map(s => s.id)).toEqual(['s2', 's3'])
  })
})
