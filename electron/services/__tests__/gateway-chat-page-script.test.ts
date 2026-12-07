import { describe, it, expect } from 'vitest'
// @ts-ignore
import { GatewayService } from '../gateway.service'

// 回归守卫：Web 聊天页是主进程模板字符串拼出的自包含 HTML，页内 <script>
// 若有一处语法错误，浏览器会整块丢弃脚本（doLogin 等函数全部未定义、登录
// 按钮点击报 ReferenceError），而页面外观与服务端单测都看不出来。
// 2026-12-07 思考块改动曾因注释里写了未转义的换行序列把注释撑裂成裸代码，
// 导致 Web 端无法登录——此测试把「实际发出的脚本必须能被 JS 引擎解析」钉死。
describe('gateway chat page script', () => {
  it('served page script parses and defines doLogin', () => {
    const svc: any = new (GatewayService as any)()
    svc.setDependencies({ webChatService: { getConfigValue: (_k: string) => 'zh-CN' } })
    const html: string = svc.getChatPageHtml()
    const m = html.match(/<script>([\s\S]*?)<\/script>/)
    expect(m, 'chat page should contain a script block').toBeTruthy()
    const script = m![1]
    // 能构造出 Function 即语法合法（不执行）
    expect(() => new Function(script)).not.toThrow()
    expect(script).toContain('function doLogin()')
    expect(script).toContain('function formatContent(')
  })
})
