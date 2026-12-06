/**
 * 已保存主机的搜索匹配工具。
 *
 * 远程连接窗口的搜索框和会话列表过滤共用同一套口径：
 * 对名称、主机地址、用户名、端口做大小写不敏感的子串匹配，
 * 因此输入 IP 前缀（如 `10.0.10.`）就能命中 `10.0.10.2`、`10.0.10.15`。
 */

/** 参与搜索的主机字段（结构化子集，避免工具层反向依赖 store） */
export interface HostSearchable {
  name: string
  host: string
  username: string
  port: number
}

export function normalizeHostQuery(query: string): string {
  return query.trim().toLowerCase()
}

/** 单台主机是否命中查询（空查询视为全部命中） */
export function sessionMatchesQuery(session: HostSearchable, query: string): boolean {
  const text = normalizeHostQuery(query)
  if (!text) return true
  return (
    session.name.toLowerCase().includes(text) ||
    session.host.toLowerCase().includes(text) ||
    session.username.toLowerCase().includes(text) ||
    String(session.port).includes(text)
  )
}

/** 按查询过滤主机列表，保持原有顺序 */
export function filterSessionsByQuery<T extends HostSearchable>(sessions: T[], query: string): T[] {
  if (!normalizeHostQuery(query)) return sessions
  return sessions.filter(s => sessionMatchesQuery(s, query))
}

/**
 * 给下拉提示排序：主机地址前缀命中最优先，其次名称前缀命中，
 * 再次地址子串命中，其余（名称/用户名/端口子串）最后；同档保持原顺序。
 */
export function rankSessionsByQuery<T extends HostSearchable>(sessions: T[], query: string): T[] {
  const text = normalizeHostQuery(query)
  if (!text) return sessions
  const score = (s: T): number => {
    if (s.host.toLowerCase().startsWith(text)) return 0
    if (s.name.toLowerCase().startsWith(text)) return 1
    if (s.host.toLowerCase().includes(text)) return 2
    return 3
  }
  return sessions
    .map((session, index) => ({ session, index, score: score(session) }))
    .sort((a, b) => a.score - b.score || a.index - b.index)
    .map(item => item.session)
}

/** 把文本按命中片段切开，供界面高亮匹配部分 */
export function splitHighlightSegments(
  text: string,
  query: string
): { text: string; matched: boolean }[] {
  const needle = normalizeHostQuery(query)
  if (!needle || !text) return [{ text, matched: false }]
  const haystack = text.toLowerCase()
  const segments: { text: string; matched: boolean }[] = []
  let cursor = 0
  for (;;) {
    const hit = haystack.indexOf(needle, cursor)
    if (hit === -1) break
    if (hit > cursor) segments.push({ text: text.slice(cursor, hit), matched: false })
    segments.push({ text: text.slice(hit, hit + needle.length), matched: true })
    cursor = hit + needle.length
  }
  if (cursor < text.length) segments.push({ text: text.slice(cursor), matched: false })
  return segments.length > 0 ? segments : [{ text, matched: false }]
}
