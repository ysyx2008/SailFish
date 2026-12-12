import { describe, expect, it } from 'vitest'
import {
  filterSessionsByQuery,
  rankSessionsByQuery,
  sessionMatchesQuery,
  splitHighlightSegments,
  type HostSearchable
} from './host-search'

const sessions: HostSearchable[] = [
  { name: '生产数据库', host: '10.0.10.2', username: 'root', port: 22 },
  { name: '做市商主机', host: '10.0.10.15', username: 'admin', port: 22 },
  { name: '办公电脑', host: '192.168.1.8', username: 'slovent', port: 2222 },
  { name: 'Backup-10', host: '10.0.20.5', username: 'backup', port: 22 }
]

describe('sessionMatchesQuery', () => {
  it('按 IP 前缀命中同一网段的主机', () => {
    expect(sessionMatchesQuery(sessions[0], '10.0.10.')).toBe(true)
    expect(sessionMatchesQuery(sessions[1], '10.0.10.')).toBe(true)
    expect(sessionMatchesQuery(sessions[2], '10.0.10.')).toBe(false)
  })

  it('按名称子串命中，大小写不敏感', () => {
    expect(sessionMatchesQuery(sessions[3], 'backup-10')).toBe(true)
    expect(sessionMatchesQuery(sessions[0], '数据')).toBe(true)
  })

  it('按用户名和端口命中', () => {
    expect(sessionMatchesQuery(sessions[2], 'slovent')).toBe(true)
    expect(sessionMatchesQuery(sessions[2], '2222')).toBe(true)
  })

  it('空查询全部命中', () => {
    expect(sessionMatchesQuery(sessions[0], '  ')).toBe(true)
  })
})

describe('filterSessionsByQuery', () => {
  it('输入 10.0.10. 只留下该网段两台主机', () => {
    const result = filterSessionsByQuery(sessions, '10.0.10.')
    expect(result.map(s => s.host)).toEqual(['10.0.10.2', '10.0.10.15'])
  })
})

describe('rankSessionsByQuery', () => {
  it('主机地址前缀命中排在名称命中之前', () => {
    const result = rankSessionsByQuery(filterSessionsByQuery(sessions, '10.0'), '10.0')
    expect(result.map(s => s.host)).toEqual(['10.0.10.2', '10.0.10.15', '10.0.20.5'])
  })
})

describe('SplitTargetPicker 分屏目标选择框场景', () => {
  // 选择框的用法：先按查询过滤，再按命中程度排序后展示
  const pickerFilter = (query: string) =>
    rankSessionsByQuery(filterSessionsByQuery(sessions, query), query)

  it('输入 10.0.10. 命中同网段多台主机', () => {
    expect(pickerFilter('10.0.10.').map(s => s.host)).toEqual(['10.0.10.2', '10.0.10.15'])
  })

  it('按名称命中（中文名称子串）', () => {
    expect(pickerFilter('做市').map(s => s.host)).toEqual(['10.0.10.15'])
    expect(pickerFilter('数据库').map(s => s.host)).toEqual(['10.0.10.2'])
  })

  it('无任何命中时返回空列表（界面显示“没有匹配的主机”）', () => {
    expect(pickerFilter('172.16.9.')).toEqual([])
    expect(pickerFilter('不存在的主机名')).toEqual([])
  })

  it('meta 各段（用户名/主机/端口）都能切出命中片段供高亮', () => {
    expect(splitHighlightSegments('10.0.10.15', '10.0.10.')).toEqual([
      { text: '10.0.10.', matched: true },
      { text: '15', matched: false }
    ])
    expect(splitHighlightSegments('2222', '2222')).toEqual([{ text: '2222', matched: true }])
    expect(splitHighlightSegments('slovent', 'SLOVENT')).toEqual([
      { text: 'slovent', matched: true }
    ])
  })
})

describe('splitHighlightSegments', () => {
  it('切出命中片段供高亮', () => {
    expect(splitHighlightSegments('10.0.10.15', '10.0.10.')).toEqual([
      { text: '10.0.10.', matched: true },
      { text: '15', matched: false }
    ])
  })

  it('无命中时整段未命中', () => {
    expect(splitHighlightSegments('abc', 'x')).toEqual([{ text: 'abc', matched: false }])
  })
})
