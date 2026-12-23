/**
 * 关切的消息交给联络来说：真实窗口、隔离数据，走完「关切触发 → 联络转述 → 界面」整条链路。
 * npx vite build && node scripts/ui-e2e/companion-relay.mjs
 * E2E_SHOT=/tmp/shots 存截图；E2E_REAL=1 改用桌面里配好的真实模型（借用配置的副本，会花 token），只打印对话供人看。
 */
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { launchApp } from './launch.mjs'

const REAL = process.env.E2E_REAL === '1'
const ROUNDS = Number(process.env.E2E_ROUNDS || 1)
const shotDir = process.env.E2E_SHOT
if (shotDir) fs.mkdirSync(shotDir, { recursive: true })
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sft-companion-relay-'))
const failures = []
const check = (label, ok, detail) => {
  if (!ok) failures.push(label)
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${label}${ok || detail === undefined ? '' : ` — ${JSON.stringify(detail).slice(0, 600)}`}`)
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function until(label, probe, ms = 30_000) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    const value = await probe()
    if (value) return value
    await sleep(150)
  }
  throw new Error(`等不到：${label}`)
}

const EVENTS = {
  邮件盯梢: '房东发来邮件：这个月房租 3500 元，请在周五前转账。',
  快递跟踪: '顺丰包裹已放到 3 号柜，取件码 8842，今晚 10 点前取走。',
  服务器巡检: 'web-02 磁盘用了 91%，主要是 /var/log 占的。',
}

// 真实模型用：每件都不一样，不然后几轮会被当成重复推送。第三项是说到了就一定会出现的字
const REAL_EVENTS = [
  ['邮件盯梢', '房东发来邮件：这个月房租 3500 元，请在周五前转账。', '房租'],
  ['服务器巡检', 'web-02 磁盘用了 91%，主要是 /var/log 占的。', '91'],
  ['快递跟踪', '顺丰包裹已放到 3 号柜，取件码 8842，今晚 10 点前取走。', '8842'],
  ['天气提醒', '明天下午有雨，气温降到 6 度，出门带伞。', '雨'],
  ['代码仓库', 'PR 217 的检查没过：登录页的测试超时。', '217'],
  ['日程提醒', '后天上午 10 点和张律师见面，地点在国贸三期。', '律师'],
  ['航班跟踪', '你 28 号的 CA1831 改到 15:40 起飞，晚了两小时。', '1831'],
  ['域名到期', 'example-shop.com 还有 7 天到期，没开自动续费。', 'example-shop'],
  ['账单盯梢', '信用卡本期账单 6218.40 元，最后还款日是 1 月 3 日。', '6218'],
  ['竞品动态', '竞品昨晚发了 3.2 版，新增了离线模式。', '离线'],
  ['备份检查', '昨晚的数据库备份失败了，原因是目标盘空间不够。', '备份'],
  ['图书馆', '借的《置身事内》后天到期，还能续借一次。', '置身事内'],
  ['股票盯梢', '你关注的那只银行股今天跌了 4.1%，到了你设的提醒线。', '4.1'],
  ['证书检查', 'api 域名的 HTTPS 证书 5 天后过期。', '证书'],
  ['客户邮件', '李总回邮件了：报价可以接受，希望下周一签合同。', '李总'],
  ['论文追踪', '你关注的作者今天新挂了一篇讲长期记忆的论文。', '论文'],
  ['水电提醒', '家里电费余额只剩 18 元，预计明天用完。', '电费'],
  ['社区回复', '你在论坛提的问题有人回答了，建议把缓存关掉再试。', '缓存'],
]

// ---------- 假模型 ----------
const textOf = m => typeof m?.content === 'string' ? m.content : JSON.stringify(m?.content ?? '')
let modelDown = false
let holdUserReply
const server = http.createServer((req, res) => {
  const chunks = []
  req.on('data', c => chunks.push(c))
  req.on('end', async () => {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
    const last = body.messages?.at(-1)
    const text = textOf(last)
    const send = (delta, finish = 'stop') => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end([{ delta, finish_reason: null }, { delta: {}, finish_reason: finish }]
        .map(c => `data: ${JSON.stringify({ choices: [{ index: 0, ...c }] })}\n\n`).join('') + 'data: [DONE]\n\n')
    }
    if (!body.tools?.length) return send({ content: '好' })
    const event = Object.keys(EVENTS).find(name => text.includes(`触发：${name}`))
    if (last?.role === 'user' && event) {
      return send({ tool_calls: [{ index: 0, id: `call_${Date.now()}`, type: 'function', function: { name: 'talk_to_user', arguments: JSON.stringify({ message: EVENTS[event] }) } }] }, 'tool_calls')
    }
    if (last?.role === 'tool') return send({ content: '已处理。' })
    if (last?.role === 'user' && text.includes('问我一个问题')) {
      return send({ tool_calls: [{ index: 0, id: `call_${Date.now()}`, type: 'function', function: { name: 'ask_user', arguments: JSON.stringify({ question: '海边还是山里？', options: ['海边', '山里'] }) } }] }, 'tool_calls')
    }
    if (text.includes('后台来的消息')) {
      if (modelDown) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify({ error: { message: 'mock down', type: 'invalid_request_error' } }))
      }
      return send({ content: `联络转述：${Object.keys(EVENTS).filter(n => text.includes(EVENTS[n])).join('、')}` })
    }
    if (holdUserReply) await holdUserReply
    send({ content: '周末可以去爬山。' })
  })
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))

if (REAL) {
  const { borrowDesktopData, resolveDesktopUserData } = createRequire(import.meta.url)('../../electron/cli/cli-data.js')
  borrowDesktopData(resolveDesktopUserData(), dir)
  // 只要模型配置。凭据里有聊天渠道的登录，带进来会让隔离实例去连用户真实的微信
  fs.rmSync(path.join(dir, 'credentials.json'), { force: true })
}

const app = await launchApp(dir)
const appLog = []
app.process().stdout?.on('data', d => appLog.push(String(d)))
app.process().stderr?.on('data', d => appLog.push(String(d)))
const page = await app.firstWindow()
page.setDefaultTimeout(20_000)
const shot = async name => { if (shotDir) await page.screenshot({ path: path.join(shotDir, `${name}.png`) }) }

async function openCompanion() {
  await until('联络标签', () => page.evaluate(() => {
    const store = document.querySelector('#app')?.__vue_app__?.config.globalProperties.$pinia?._s.get('terminal')
    if (!store) return false
    let tab = store.tabs.find(t => t.agentId === '__companion__')
    if (!tab) {
      const id = store.createAssistantTab({ agentId: '__companion__', title: '联络', activate: false })
      tab = store.tabs.find(t => t.id === id)
    }
    store.markAssistantSkipOnboarding(tab.id)
    store.focusHubConversation(tab.id)
    window.__relay = { store, id: tab.id }
    return true
  }).catch(() => false))
  await page.getByText('联络', { exact: true }).first().click()
}
const steps = () => page.evaluate(() => {
  const tab = window.__relay.store.tabs.find(t => t.id === window.__relay.id)
  return (tab.agentState?.steps ?? []).map(s => ({ type: s.type, content: s.content, tool: s.toolName, relayed: s.relayedMessages?.map(m => m.name) }))
})
const running = () => page.evaluate(() => window.__relay.store.tabs.find(t => t.id === window.__relay.id).agentState?.isRunning === true)
const idle = (ms = 30_000) => until('联络闲下来', async () => {
  if (await running()) return false
  await sleep(700)
  return !(await running())
}, ms)
const ids = {}
const trigger = name => page.evaluate(id => window.electronAPI.watch.trigger(id), ids[name])
async function say(text) {
  const input = page.locator('.composer-editor:visible, [contenteditable="true"]:visible, textarea:visible').last()
  await input.fill(text)
  await input.press('Enter')
}
const relayedCount = list => list.filter(s => s.relayed?.length).flatMap(s => s.relayed).length

try {
  await until('配置接口', () => page.evaluate(() => !!window.electronAPI?.config).catch(() => false), 60_000)
  await page.evaluate(async url => {
    const { config } = window.electronAPI
    await config.setSetupCompleted(true)
    await config.set('imWeChatAutoConnect', false)
    await config.set('agentOnboardingCompleted', true)
    await config.set('agentOnboardingShown', true)
    if (url) {
      await config.setAiProfiles([{ id: 'e2e', name: 'e2e', apiUrl: url, apiKey: 'x', model: 'e2e' }])
      await config.setActiveAiProfile('e2e')
    }
  }, REAL ? '' : `http://127.0.0.1:${server.address().port}/v1`)
  await page.reload()
  await sleep(1500)
  // 真机上另开着旗鱼时会弹「浏览器助手没连上」之类的提示，和这次要看的无关
  for (let i = 0; i < 3; i++) await page.locator('.confirm-overlay button:visible').last().click({ timeout: 3000 }).catch(() => {})
  await openCompanion()
  for (const [name, text] of REAL ? REAL_EVENTS : Object.entries(EVENTS)) {
    const watch = await page.evaluate(p => window.electronAPI.watch.create(p), {
      name, triggers: [{ type: 'manual' }], execution: { type: 'assistant', timeout: 120 }, output: { type: 'silent' }, enabled: true,
      prompt: `触发：${name}。这是一次链路测试：直接调用 talk_to_user，message 原样填「${text}」，然后结束，不做别的。`,
    })
    ids[name] = watch.id
  }

  if (REAL) await realRounds()
  else await scripted()
} catch (err) {
  failures.push(err.message)
  console.error(err)
  await shot('error').catch(() => {})
  console.error('对话：', JSON.stringify(await steps().catch(() => []), null, 1))
  console.error('应用日志：', appLog.join('').split('\n').filter(l => /watch|relay|companion|error|fail/i.test(l)).slice(-40).join('\n'))
  console.error('关切记录：', JSON.stringify(await page.evaluate(() => window.electronAPI.watch.getHistory()).catch(() => []), null, 1))
} finally {
  await app.close().catch(() => {})
  server.close()
  fs.rmSync(dir, { recursive: true, force: true })
}
console.log(failures.length ? `RESULT FAIL ${failures.length}` : 'RESULT PASS')
process.exit(failures.length ? 1 : 0)

async function scripted() {
  // 1. 闲着
  await trigger('邮件盯梢')
  await until('转述', async () => (await steps()).some(s => s.type === 'proactive_notice'))
  await idle()
  let list = await steps()
  check('闲着：来由在前，联络说的话在后', list[0].type === 'task_receipt' && list[0].relayed?.[0] === '邮件盯梢' && list.some(s => s.type === 'proactive_notice' && s.content === '联络转述：邮件盯梢'), list)
  const visible = () => page.locator('.ai-messages:visible').innerText()
  check('闲着：界面写明是谁发来的', (await visible()).includes('关切「邮件盯梢」有新消息') && (await visible()).includes('已处理'), await visible())
  check('原文平时收着', !(await visible()).includes('房东发来邮件'))
  await shot('idle')
  await page.locator('.process-fold__row:visible').first().click()
  await sleep(400)
  check('点开能看到关切写的原文', (await visible()).includes('房东发来邮件'))
  await shot('idle-open')

  // 2. 正在聊，三件一起来
  let release
  holdUserReply = new Promise(resolve => { release = resolve })
  await say('周末去哪玩？')
  await until('开始回复', running)
  await Promise.all(Object.keys(EVENTS).map(trigger))
  await sleep(4000)
  check('正在聊：没打断它的回复', !(await steps()).slice(list.length).some(s => s.relayed))
  holdUserReply = undefined
  release()
  await until('三件都读到', async () => relayedCount(await steps()) === 4)
  await idle()
  const chat = (await steps()).slice(list.length)
  const at = content => chat.findIndex(s => s.content?.includes(content))
  check('正在聊：先答完用户，再说来的三件', at('周末可以去爬山') >= 0 && at('周末可以去爬山') < at('联络转述'), chat)
  check('三件一次取齐', chat.filter(s => s.relayed).length === 1, chat.map(s => s.relayed))
  await shot('chatting')

  // 3. 联络没说成
  list = await steps()
  modelDown = true
  await trigger('快递跟踪')
  await until('原文', async () => (await steps()).slice(list.length).some(s => s.type === 'proactive_notice' && s.content === EVENTS['快递跟踪']))
  await idle()
  modelDown = false
  check('模型出错：几秒内收到原文，只有一条', (await steps()).slice(list.length).filter(s => s.type === 'proactive_notice').length === 1)
  await shot('fallback')

  // 4. 停在提问上等用户，等满时限的原文不跟着等（时限在单测里验，这里直接推界面这一步）
  list = await steps()
  await say('问我一个问题')
  await until('提问', async () => (await steps()).slice(list.length).some(s => s.type === 'asking'))
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('watch:proactive-message', { agentId: '__companion__', message: '等太久的原文', watchName: '', alreadyAlerted: true }))
  await sleep(600)
  check('等用户回答时：原文当场出现，问题还开着', await running() && (await visible()).includes('等太久的原文'), await steps())
  await shot('asking')
  await say('山里')
  await idle()
  check('答完后原文没有再冒一次', (await steps()).filter(s => s.content === '等太久的原文').length === 1)

  // 5. 重新打开
  await page.reload()
  await sleep(2500)
  await openCompanion()
  await until('历史恢复', async () => (await steps()).length > 3)
  await sleep(500)
  const again = await steps()
  const notices = again.filter(s => s.type === 'proactive_notice').map(s => s.content)
  check('重新打开：说成的不多出原文，没说成的原文还在', notices.filter(c => c === EVENTS['快递跟踪']).length === 1 && !notices.includes(EVENTS['邮件盯梢']), notices)
  check('重新打开：来由还在', relayedCount(again) === 5, again.map(s => s.relayed))
  await shot('reopened')
}

async function realRounds() {
  const print = async (label, from) => {
    console.log(`\n===== ${label}`)
    for (const s of (await steps()).slice(from)) {
      if (['user_task', 'user_supplement', 'task_receipt', 'message', 'proactive_notice', 'error', 'asking'].includes(s.type)) {
        console.log(`[${s.type}] ${s.relayed ? `来由：${s.relayed.join('、')}` : (s.content || '').replace(/<details[\s\S]*?<\/details>/g, '').trim()}`)
      } else if (s.type === 'tool_call') console.log(`[tool] ${s.tool}`)
    }
  }
  const seen = async (from, n) => {
    await until(`${n} 件都读到`, async () => relayedCount((await steps()).slice(from)) >= n, 180_000)
    await idle(180_000)
  }
  // 每轮用掉六件，最多三轮
  const queue = [...REAL_EVENTS]
  const missed = []
  let told = 0
  const round = async (label, n, start) => {
    const from = (await steps()).length
    const events = queue.splice(0, n)
    await start(() => Promise.all(events.map(([name]) => trigger(name))), from)
    await seen(from, n)
    await print(label, from)
    const said = (await steps()).slice(from).filter(s => ['message', 'proactive_notice'].includes(s.type)).map(s => s.content).join('\n')
    for (const [name, , key] of events) said.includes(key) ? told++ : missed.push(`${label}：${name}`)
  }
  for (let i = 1; i <= Math.min(ROUNDS, 3); i++) {
    await round(`第 ${i} 轮 · 闲着来一件`, 1, fire => fire())
    await round(`第 ${i} 轮 · 正在聊来一件`, 1, async fire => {
      await say(['用三四百字讲讲为什么海水是咸的。', '用三四百字讲讲飞机为什么能飞。', '用三四百字讲讲咖啡因怎么提神。'][i - 1])
      await until('开始回复', running)
      await fire()
    })
    await round(`第 ${i} 轮 · 闲着同时来三件`, 3, fire => fire())
    await round(`第 ${i} 轮 · 正等用户回答`, 1, async (fire, from) => {
      const [topic, a, b] = [['周末想出去玩', '海边', '山里'], ['想养个宠物', '猫', '狗'], ['晚上想做顿饭', '中餐', '西餐']][i - 1]
      await say(`我${topic}，用提问的工具问我一个问题：选${a}还是${b}。等我回答再给建议。`)
      await until('提问', async () => (await steps()).slice(from).some(s => s.type === 'asking'), 120_000)
      await fire()
      await sleep(15_000)
      await say(b)
    })
  }
  console.log(`\n说到 ${told} 件，漏说 ${missed.length} 件${missed.length ? `：\n${missed.join('\n')}` : ''}`)
}
