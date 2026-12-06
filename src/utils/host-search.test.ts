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
