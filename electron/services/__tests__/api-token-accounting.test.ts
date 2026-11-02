import { beforeEach, afterEach, it, expect, vi } from 'vitest'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import * as os from 'node:os'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
let dir: string
vi.mock('electron', () => ({ app: { getPath: () => dir, getName: () => 'SailFish', getVersion: () => 'test' } }))
vi.mock('../ai-debug.service', () => ({ getAiDebugService: () => new Proxy({}, { get: () => () => {} }) }))
import { AiService } from '../ai.service'
import { getTokenUsageLedger } from '../token-usage-ledger'
let server: http.Server
let ai: AiService
const usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, prompt_tokens_details: { cached_tokens: 80 } }
let reply = 'normal'
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sf-api-usage-'))
  reply = 'normal'
  server = http.createServer((req, res) => {
    let raw = ''; req.on('data', chunk => { raw += chunk }); req.on('end', () => {
      const body = JSON.parse(raw)
      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        const frame = (v: unknown) => res.write(`data: ${JSON.stringify(v)}\n\n`)
        frame({ choices: [{ delta: { content: 'ok' }, finish_reason: null }] })
        if (reply !== 'no-usage') frame({ choices: [], usage })
        if (reply === 'retry') { reply = 'normal'; setTimeout(() => res.destroy(), 20); return }
        if (reply === 'abort') return
        if (reply !== 'no-usage') frame({ choices: [], usage }) // 累计 usage 重复帧，不能相加
        res.end('data: [DONE]\n\n')
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage }))
      }
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const profile = { id: 'usage-test', name: 'fixture', model: 'fixture', apiUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/chat/completions`, apiKey: 'test' }
  ai = new AiService({ getAiProfiles: () => [profile], getActiveAiProfile: () => profile.id, get: () => false } as never)
})
afterEach(async () => { ai.dispose(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await fs.rm(dir, { recursive: true, force: true }) })
function stream() {
  return new Promise<void>((resolve, reject) => { void ai.chatWithToolsStream([{ role: 'user', content: 'hi' }], [], () => {}, () => {}, () => resolve(), reject, undefined, undefined, 'usage-stream') })
}
it('真实非流式 HTTP 与流式 HTTP 每次只记一笔；缓存为输入子集', async () => {
  await ai.chatWithTools([{ role: 'user', content: 'hi' }], [])
  await stream()
  expect((await getTokenUsageLedger().getStats()).total).toMatchObject({ total_tokens: 220, cache_hit_tokens: 160, requestCount: 2 })
})
it('首次请求发送前冻结历史基线，不迁入请求后更新的会话用量', async () => {
  await fs.mkdir(path.join(dir, 'history'), { recursive: true })
  const file = path.join(dir, 'history/agent-index.jsonl')
  await fs.writeFile(file, JSON.stringify({ op: 'put', e: { id: 'old', tokenUsage: { prompt_tokens: 90, completion_tokens: 10 } } }) + '\n')
  await ai.chatWithTools([{ role: 'user', content: 'hi' }], [])
  await fs.appendFile(file, JSON.stringify({ op: 'put', e: { id: 'old', tokenUsage: usage } }) + '\n')
  expect((await getTokenUsageLedger().getStats()).total.total_tokens).toBe(210)
})
it('中断已收到 usage 的请求仍入账', async () => {
  reply = 'abort'
  const pending = stream()
  await vi.waitFor(async () => {
    // usage 已进入流解析器后再取消，避免依赖固定毫秒数。
    expect((ai as unknown as { abortControllers: Map<string, AbortController> }).abortControllers.has('usage-stream')).toBe(true)
    await new Promise(resolve => setTimeout(resolve, 40))
  })
  ai.abort('usage-stream')
  await pending
  expect((await getTokenUsageLedger().getStats()).total).toMatchObject({ total_tokens: 110, requestCount: 1 })
})
it('插件 provider 返回的真实 usage 也进入账本', async () => {
  ai.setPluginProviders([{ id: 'fixture', name: 'fixture', match: () => true, chatWithTools: async () => ({ content: 'ok', usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }) }])
  await ai.chatWithTools([{ role: 'user', content: 'hi' }], [])
  expect((await getTokenUsageLedger().getStats()).total.total_tokens).toBe(110)
})

it('流在收到真实 usage 后断线重试，两次物理请求各记一笔', async () => {
  reply = 'retry'
  await stream()
  expect((await getTokenUsageLedger().getStats()).total).toMatchObject({ total_tokens: 220, requestCount: 2 })
}, 15000)
it('接口缺少 usage 时不把估算计入实际用量', async () => {
  reply = 'no-usage'
  await stream()
  expect((await getTokenUsageLedger().getStats()).total).toMatchObject({ total_tokens: 0, requestCount: 0 })
})
