/**
 * 日程面板 UI E2E 验收脚本（隔离数据目录，隐身静音窗口）
 * 覆盖：秘书菜单入口、周视图/列表视图、缓存秒开与去重合并、待办池新建、
 *       时间块拖动改时、详情抽屉（本地块与锁定外部日程）、主题切换、Esc 层级关闭。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { launchApp } from './launch.mjs'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sft-calendar-e2e-'))
const shotDir = process.env.E2E_SHOT || path.join(dir, 'shots')
fs.mkdirSync(shotDir, { recursive: true })

function localYmd(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function getMonday(d) {
  const day = d.getDay()
  const diff = day === 0 ? -6 : 1 - day
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + diff, 0, 0, 0, 0)
}

function addDays(d, n) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, 0, 0, 0, 0)
}

function icsDate(d, h, m) {
  const pad = v => String(v).padStart(2, '0')
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}T${pad(h)}${pad(m)}00`
}

function icsAllDay(d) {
  const pad = v => String(v).padStart(2, '0')
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`
}

// 预置隔离数据目录里的日历缓存（当周真实日期，保证开屏即见完整排布）
const monday = getMonday(new Date())
const tue = addDays(monday, 1)
const wed = addDays(monday, 2)
const thu = addDays(monday, 3)
const fri = addDays(monday, 4)

const calUrl = 'https://caldav.example.test/work/'
const cacheDir = path.join(dir, 'calendar-cache')
fs.mkdirSync(cacheDir, { recursive: true })
fs.writeFileSync(
  path.join(cacheDir, 'acc-e2e.json'),
  JSON.stringify({
    version: 1,
    accountId: 'acc-e2e',
    updatedAt: Date.now(),
    calendars: [
      { id: calUrl, url: calUrl, name: '工作日历', color: '#3b82f6', readonly: false },
    ],
    events: {
      [calUrl]: {
        [`${calUrl}standup.ics`]: {
          etag: 'e-standup',
          data: [
            'BEGIN:VCALENDAR',
            'VERSION:2.0',
            'BEGIN:VEVENT',
            'UID:weekly-standup',
            'SUMMARY:研发早会',
            `DTSTART:${icsDate(monday, 9, 30)}`,
            `DTEND:${icsDate(monday, 10, 0)}`,
            'RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR',
            'ORGANIZER:mailto:lead@example.test',
            'LOCATION:大会议室',
            'END:VEVENT',
            'END:VCALENDAR',
          ].join('\r\n'),
        },
        [`${calUrl}linked.ics`]: {
          etag: 'e-linked',
          data: [
            'BEGIN:VCALENDAR',
            'VERSION:2.0',
            'BEGIN:VEVENT',
            'UID:ev-linked-todo',
            'SUMMARY:完成季度架构评审稿',
            `DTSTART:${icsDate(tue, 14, 0)}`,
            `DTEND:${icsDate(tue, 15, 30)}`,
            'ORGANIZER:mailto:me@example.test',
            'END:VEVENT',
            'END:VCALENDAR',
          ].join('\r\n'),
        },
        [`${calUrl}allday.ics`]: {
          etag: 'e-allday',
          data: [
            'BEGIN:VCALENDAR',
            'VERSION:2.0',
            'BEGIN:VEVENT',
            'UID:ev-release-day',
            'SUMMARY:版本封板日',
            `DTSTART;VALUE=DATE:${icsAllDay(thu)}`,
            `DTEND;VALUE=DATE:${icsAllDay(fri)}`,
            'END:VEVENT',
            'END:VCALENDAR',
          ].join('\r\n'),
        },
        [`${calUrl}overlap-a.ics`]: {
          etag: 'e-overlap-a',
          data: [
            'BEGIN:VCALENDAR',
            'VERSION:2.0',
            'BEGIN:VEVENT',
            'UID:ev-overlap-a',
            'SUMMARY:国元证券与深交所智能体联合评审会',
            `DTSTART:${icsDate(thu, 13, 0)}`,
            `DTEND:${icsDate(thu, 15, 0)}`,
            'LOCATION:同济901（总部大楼-36楼）',
            'END:VEVENT',
            'END:VCALENDAR',
          ].join('\r\n'),
        },
        [`${calUrl}overlap-b.ics`]: {
          etag: 'e-overlap-b',
          data: [
            'BEGIN:VCALENDAR',
            'VERSION:2.0',
            'BEGIN:VEVENT',
            'UID:ev-overlap-b',
            'SUMMARY:大湾区科技大会分论坛筹备同步',
            `DTSTART:${icsDate(thu, 13, 30)}`,
            `DTEND:${icsDate(thu, 15, 30)}`,
            'LOCATION:合作经济广场',
            'END:VEVENT',
            'END:VCALENDAR',
          ].join('\r\n'),
        },
        [`${calUrl}my-weekly.ics`]: {
          etag: 'e-my-weekly',
          data: [
            'BEGIN:VCALENDAR',
            'VERSION:2.0',
            'BEGIN:VEVENT',
            'UID:ev-my-weekly',
            'SUMMARY:个人周复盘',
            `DTSTART:${icsDate(tue, 16, 0)}`,
            `DTEND:${icsDate(tue, 17, 0)}`,
            'RRULE:FREQ=WEEKLY;BYDAY=TU',
            'ORGANIZER:mailto:me@example.test',
            'END:VEVENT',
            'END:VCALENDAR',
          ].join('\r\n'),
        },
      },
    },
    syncMeta: {
      [calUrl]: { syncedAt: Date.now() - 120000 },
    },
  })
)

const app = await launchApp(dir)
const page = await app.firstWindow()
const errors = []
page.on('pageerror', err => errors.push(err.message))
const pause = ms => new Promise(r => setTimeout(r, ms))
const check = (label, cond, detail = '') => {
  assert.ok(cond, `${label}: ${detail}`)
  console.log('OK ' + label)
}
async function dismissDialogs() {
  for (let i = 0; i < 5; i++) {
    const ok = page.locator('.confirm-overlay button:visible').last()
    if (!await ok.count()) return
    await ok.click({ force: true })
    await pause(200)
  }
}
async function safeClick(locator) {
  for (let i = 0; i < 6; i++) {
    await dismissDialogs()
    try {
      await locator.click({ timeout: 2500 })
      return
    } catch {
      await pause(300)
    }
  }
  await dismissDialogs()
  await locator.click()
}

try {
  await page.waitForFunction(() => !!window.electronAPI?.config)
  await page.evaluate(
    async ({ tueIsoStart, tueIsoEnd, wedIsoStart, wedIsoEnd, wedYmd }) => {
      await window.electronAPI.config.setSetupCompleted(true)
      await window.electronAPI.config.setAiProfiles([
        { id: 'e2e', name: 'e2e', apiUrl: 'http://127.0.0.1:1/v1', apiKey: 'x', model: 'e2e' },
      ])
      await window.electronAPI.config.setActiveAiProfile('e2e')

      // 注册测试日历账户（纯缓存读，不连接真实网络）
      await window.electronAPI.calendar.syncAccounts([
        {
          id: 'acc-e2e',
          name: '测试工作账号',
          provider: 'wecom',
          username: 'me@example.test',
          serverUrl: 'https://caldav.example.test',
        },
      ])

      // 创建 3 条待办：1 条关联外部日程、1 条纯本地时间块、1 条未排期但周三截止
      const tLinked = await window.electronAPI.todo.create({
        title: '完成季度架构评审稿',
        priority: 'high',
        description: '补充缓存架构图与回滚策略',
      })
      await window.electronAPI.todo.appendJournal(tLinked.id, {
        kind: 'scheduled',
        start: tueIsoStart,
        end: tueIsoEnd,
        calendarId: 'https://caldav.example.test/work/',
        eventId: 'ev-linked-todo',
      })

      const tLocal = await window.electronAPI.todo.create({
        title: '整理客户反馈清单',
        priority: 'normal',
      })
      await window.electronAPI.todo.appendJournal(tLocal.id, {
        kind: 'scheduled',
        start: wedIsoStart,
        end: wedIsoEnd,
      })

      await window.electronAPI.todo.create({
        title: '提交本月报销单',
        priority: 'urgent',
        dueDate: wedYmd,
      })
    },
    {
      tueIsoStart: new Date(tue.getFullYear(), tue.getMonth(), tue.getDate(), 14, 0).toISOString(),
      tueIsoEnd: new Date(tue.getFullYear(), tue.getMonth(), tue.getDate(), 15, 30).toISOString(),
      wedIsoStart: new Date(wed.getFullYear(), wed.getMonth(), wed.getDate(), 10, 30).toISOString(),
      wedIsoEnd: new Date(wed.getFullYear(), wed.getMonth(), wed.getDate(), 12, 0).toISOString(),
      wedYmd: localYmd(wed),
    }
  )

  await page.reload()
  await page.locator('.secretary-btn').waitFor()
  await pause(300)

  // 从秘书菜单打开「日程」
  await page.locator('.secretary-btn').dispatchEvent('click')
  await page.locator('.secretary-menu .menu-item').filter({ hasText: /日程|Calendar/ }).dispatchEvent('click')
  await page.locator('.calendar-panel').waitFor()
  await pause(500)

  // 验证日程面板为独立全屏，顶栏贴窗口最上沿（38px，无多余空白）且可拖拽
  const calMetrics = await page.evaluate(() => {
    const panel = document.querySelector('.calendar-panel')
    const header = document.querySelector('.cal-header')
    const rect = panel.getBoundingClientRect()
    const hRect = header.getBoundingClientRect()
    const style = getComputedStyle(header)
    return {
      vw: window.innerWidth,
      vh: window.innerHeight,
      pLeft: Math.round(rect.left),
      pTop: Math.round(rect.top),
      pWidth: Math.round(rect.width),
      pHeight: Math.round(rect.height),
      hTop: Math.round(hRect.top),
      hHeight: Math.round(hRect.height),
      drag: style.webkitAppRegion || style.getPropertyValue('-webkit-app-region'),
    }
  })
  check(
    '日程面板占满整个窗口（独立全屏）',
    calMetrics.pLeft === 0 && calMetrics.pTop === 0 && calMetrics.pWidth === calMetrics.vw && calMetrics.pHeight === calMetrics.vh,
    JSON.stringify(calMetrics)
  )
  check(
    '日程顶栏贴顶 38px 且整条可拖拽',
    calMetrics.hTop === 0 && calMetrics.hHeight === 38 && calMetrics.drag === 'drag',
    JSON.stringify(calMetrics)
  )

  // 验证周视图表头、全天行与 24h 时间网格 7 列竖线像素级对齐（不受纵向滚动条宽度偏移）
  const colAlign = await page.evaluate(() => {
    const heads = [...document.querySelectorAll('.week-head-row .day-head-cell')].map(el => el.getBoundingClientRect())
    const alldays = [...document.querySelectorAll('.allday-row .allday-cell')].map(el => el.getBoundingClientRect())
    const cols = [...document.querySelectorAll('.day-columns .day-column')].map(el => el.getBoundingClientRect())
    let maxHeadDiff = 0
    let maxAlldayDiff = 0
    for (let i = 0; i < 7; i++) {
      maxHeadDiff = Math.max(
        maxHeadDiff,
        Math.abs(heads[i].left - cols[i].left),
        Math.abs(heads[i].right - cols[i].right)
      )
      if (alldays[i]) {
        maxAlldayDiff = Math.max(
          maxAlldayDiff,
          Math.abs(alldays[i].left - cols[i].left),
          Math.abs(alldays[i].right - cols[i].right)
        )
      }
    }
    return {
      count: [heads.length, alldays.length, cols.length],
      maxHeadDiff: Number(maxHeadDiff.toFixed(2)),
      maxAlldayDiff: Number(maxAlldayDiff.toFixed(2)),
    }
  })
  check(
    '周视图表头、全天行与时间网格 7 列竖线严格对齐（误差 < 0.5px）',
    colAlign.count[0] === 7 && colAlign.count[2] === 7 && colAlign.maxHeadDiff < 0.5 && colAlign.maxAlldayDiff < 0.5,
    JSON.stringify(colAlign)
  )

  // 验证并排窄块按可用竖向高度动态放宽多行标题，且地点独立换行展示
  const narrowMetrics = await page.evaluate(() => {
    const el = [...document.querySelectorAll('.time-block.is-narrow.is-multiline')].find(n =>
      n.textContent?.includes('国元证券与深交所智能体联合评审会')
    )
    if (!el) return null
    const title = el.querySelector('.block-title')
    const loc = el.querySelector('.block-location')
    return {
      titleLines: Number(getComputedStyle(el).getPropertyValue('--title-lines')),
      titleHeight: Math.round(title.getBoundingClientRect().height),
      locText: loc?.textContent?.trim() ?? '',
      locHeight: loc ? Math.round(loc.getBoundingClientRect().height) : 0,
    }
  })
  check(
    '并排窄块充分利用竖向空间展示多行标题与独立地点行',
    Boolean(
      narrowMetrics &&
      narrowMetrics.titleLines >= 3 &&
      narrowMetrics.titleHeight >= 40 &&
      narrowMetrics.locText.includes('同济901') &&
      narrowMetrics.locHeight > 0
    ),
    JSON.stringify(narrowMetrics)
  )

  // 验证左侧待办池
  const poolCount = await page.locator('.pool-card').count()
  check('左侧待办池正确加载 3 条活跃待办', poolCount === 3, `count=${poolCount}`)

  // 验证去重合并：ev-linked-todo 只渲染 1 块 linked-todo-event
  const linkedBlocks = await page.locator('.time-block.is-linked-block').count()
  const linkedTitleMatches = await page.locator('.time-block').filter({ hasText: '完成季度架构评审稿' }).count()
  check('已同步待办与外部日程去重合并为同一块', linkedBlocks === 1 && linkedTitleMatches === 1, `linked=${linkedBlocks}, matches=${linkedTitleMatches}`)

  // 验证纯本地待办时间块存在
  const localBlocks = await page.locator('.time-block.is-todo-block').count()
  check('纯本地待办时间块正常渲染', localBlocks === 1, `local=${localBlocks}`)

  // 验证重复日程展开（MO, WE, FR = 3 场）且带锁定态
  const standupBlocks = await page.locator('.time-block.is-locked').filter({ hasText: '研发早会' }).count()
  check('每周重复日程精确展开 3 场且自动锁定', standupBlocks === 3, `standup=${standupBlocks}`)

  // 验证顶部全天/截止区（全天事件 + 周三截止待办）
  const alldayChips = await page.locator('.allday-chip').count()
  check('顶部全天/截止区正确渲染全天日程与截止待办', alldayChips === 2, `chips=${alldayChips}`)

  // 在待办池快速新建待办
  await page.locator('.pool-add-input').fill('准备周五分享 PPT')
  await page.locator('.pool-add-input').press('Enter')
  await page.waitForFunction(() => document.querySelectorAll('.pool-card').length === 4)
  check('待办池回车快速新建待办生效', true)

  // 截取深色主题主图
  await page.screenshot({ path: path.join(shotDir, 'calendar-week-dark.png') })

  // 验证左下角有「返回」按钮、右上角保留关闭按钮，且月份选择器居中显示
  const headerLayout = await page.evaluate(() => {
    const backBtn = document.querySelector('.pool-back-btn')
    const closeBtn = document.querySelector('.cal-close-btn')
    const newBtn = document.querySelector('.cal-new-btn')
    const center = document.querySelector('.cal-header-center')
    const monthLabel = document.querySelector('.cal-header-center .month-label')
    const cRect = center?.getBoundingClientRect()
    return {
      hasBack: Boolean(backBtn),
      hasClose: Boolean(closeBtn),
      hasNew: !newBtn,
      monthText: monthLabel?.textContent?.trim() ?? '',
      centerOffset: cRect ? Math.round(Math.abs((cRect.left + cRect.right) / 2 - window.innerWidth / 2)) : 999,
    }
  })
  check(
    '左下角提供返回按钮、右上角保留关闭按钮、顶栏不再有新建按钮且月份选择器居中显示',
    headerLayout.hasBack && headerLayout.hasClose && headerLayout.hasNew && /\d{4}年\d{1,2}月|[A-Z][a-z]{2} \d{4}/.test(headerLayout.monthText) && headerLayout.centerOffset <= 12,
    JSON.stringify(headerLayout)
  )

  // 验证左侧栏顶部常驻迷你月历：6×7 共 42 格、今天高亮、当前周行高亮、有日程下划线、翻月不打断当前周、点击任意日期跳转周
  const miniCalInitial = await page.evaluate(() => {
    const mini = document.querySelector('.todo-pool .mini-calendar')
    const poolHeader = document.querySelector('.todo-pool .pool-header')
    const cells = document.querySelectorAll('.mini-calendar .mini-cal-day')
    const activeWeeks = document.querySelectorAll('.mini-calendar .mini-cal-week.is-active-week')
    const todayCells = document.querySelectorAll('.mini-calendar .mini-cal-day.is-today')
    const markedCells = document.querySelectorAll('.mini-calendar .mini-cal-day.has-items')
    const title = document.querySelector('.mini-calendar .mini-cal-title')?.textContent?.trim() ?? ''
    const miniRect = mini?.getBoundingClientRect()
    const poolRect = poolHeader?.getBoundingClientRect()
    return {
      abovePool: Boolean(miniRect && poolRect && miniRect.bottom <= poolRect.top + 1),
      cellCount: cells.length,
      activeWeekCount: activeWeeks.length,
      todayCount: todayCells.length,
      markedCount: markedCells.length,
      title,
    }
  })
  check(
    '左侧左上方常驻 6×7 迷你月历（含今天高亮、当前周高亮与日程下划线）',
    miniCalInitial.abovePool &&
      miniCalInitial.cellCount === 42 &&
      miniCalInitial.activeWeekCount === 1 &&
      miniCalInitial.todayCount === 1 &&
      miniCalInitial.markedCount >= 3,
    JSON.stringify(miniCalInitial)
  )

  // 点击迷你月历下个月箭头：仅切换迷你月历月份，不打断右侧当前周；再点击下月 15 号跳转并同步顶栏年月
  const headerMonthBefore = await page.locator('.cal-header-center .month-label').textContent()
  await page.locator('.mini-cal-nav-btn').nth(1).click()
  await page.waitForTimeout(150)
  const afterShiftMonth = await page.evaluate(() => ({
    miniTitle: document.querySelector('.mini-calendar .mini-cal-title')?.textContent?.trim() ?? '',
    headerMonth: document.querySelector('.cal-header-center .month-label')?.textContent?.trim() ?? '',
  }))
  check(
    '迷你月历翻月时仅预览目标月，不打断右侧当前周视图',
    afterShiftMonth.miniTitle !== miniCalInitial.title && afterShiftMonth.headerMonth === headerMonthBefore?.trim(),
    JSON.stringify({ before: headerMonthBefore?.trim(), miniBefore: miniCalInitial.title, ...afterShiftMonth })
  )
  await page.locator('.mini-calendar .mini-cal-day:not(.is-outside)').nth(14).click()
  await page.waitForTimeout(200)
  const afterPickDay = await page.evaluate(() => ({
    headerMonth: document.querySelector('.cal-header-center .month-label')?.textContent?.trim() ?? '',
    selectedCount: document.querySelectorAll('.mini-calendar .mini-cal-day.is-selected').length,
    activeWeekCount: document.querySelectorAll('.mini-calendar .mini-cal-week.is-active-week').length,
  }))
  check(
    '点击迷你月历日期立即跳转到对应周并更新高亮与顶栏年月',
    afterPickDay.headerMonth === afterShiftMonth.miniTitle &&
      afterPickDay.selectedCount === 1 &&
      afterPickDay.activeWeekCount === 1,
    JSON.stringify(afterPickDay)
  )
  // 点「今天」回到本周，并验证迷你月历自动同步回本月
  await page.locator('.cal-header-right .nav-pill').first().click()
  await page.waitForTimeout(200)
  const backTodayTitle = await page.locator('.mini-calendar .mini-cal-title').textContent()
  check(
    '点击顶栏「今天」后迷你月历自动同步回本月',
    backTodayTitle?.trim() === miniCalInitial.title,
    JSON.stringify({ expected: miniCalInitial.title, actual: backTodayTitle?.trim() })
  )

  // 验证在周视图空白格悬停预瞄 + 单击常驻图形化草稿块 + 不遮挡草稿块的贴边浮层
  const clickTarget = await page.evaluate(() => {
    const body = document.querySelector('.week-grid-scroll')
    const cols = document.querySelectorAll('.day-column')
    const friCol = cols[4]
    if (!body || !friCol) return null
    const bRect = body.getBoundingClientRect()
    const cRect = friCol.getBoundingClientRect()
    // 在周五列中从 45% 高度附近向下找一个不被任何日程块覆盖的空白点
    const blocks = Array.from(friCol.querySelectorAll('.time-block')).map(el => el.getBoundingClientRect())
    const x = Math.round(cRect.left + cRect.width / 2)
    for (let y = Math.round(bRect.top + bRect.height * 0.45); y < bRect.bottom - 60; y += 8) {
      if (!blocks.some(r => y >= r.top - 20 && y <= r.bottom + 40)) return { x, y }
    }
    return null
  })
  check('定位到周视图空白格点击坐标', Boolean(clickTarget))
  if (clickTarget) {
    // 本机环境可能周期性弹出「浏览器助手被占用」确认框，等它稳定消失后再悬停
    for (let i = 0; i < 6; i++) {
      await dismissDialogs()
      await pause(600)
      if (!(await page.locator('.confirm-overlay').count())) break
    }
    await page.mouse.move(clickTarget.x - 3, clickTarget.y - 3)
    await page.mouse.move(clickTarget.x, clickTarget.y)
    await page.waitForTimeout(120)
    const hoverText = await page.evaluate(() => {
      const el = document.querySelector('.hover-slot-preview')
      return el ? el.textContent?.trim() ?? '' : ''
    })
    check('鼠标悬停周视图空白格时显示 15 分钟刻度预瞄时间段', /\d{2}:\d{2}–\d{2}:\d{2}/.test(hoverText), `hoverText=${hoverText}`)

    await page.mouse.click(clickTarget.x, clickTarget.y)
    await page.locator('.quick-create-card').waitFor()
    await page.waitForTimeout(150)
    const qcInfo = await page.evaluate(() => {
      const card = document.querySelector('.quick-create-card')
      const dtInputs = Array.from(card?.querySelectorAll('input[type="datetime-local"]') ?? [])
      const startMs = dtInputs[0] ? new Date(dtInputs[0].value).getTime() : 0
      const endMs = dtInputs[1] ? new Date(dtInputs[1].value).getTime() : 0
      const select = card?.querySelector('select')
      const optionValues = select ? Array.from(select.options).map(o => o.value) : []
      return {
        hasTypeSwitch: Boolean(card?.querySelector('.qc-type-switch')),
        hasAllday: Boolean(card?.querySelector('.qc-allday-row')),
        dtCount: dtInputs.length,
        durationMin: startMs && endMs ? Math.round((endMs - startMs) / 60000) : -1,
        hasTextarea: Boolean(card?.querySelector('textarea')),
        hasLocalTodoOption: optionValues.includes('__local_todo__'),
      }
    })
    check(
      '新建弹窗去掉顶部双 Tab、默认时长 30 分钟且写入日历下拉含本地待办选项',
      !qcInfo.hasTypeSwitch && qcInfo.hasAllday && qcInfo.dtCount === 2 && qcInfo.durationMin === 30 && qcInfo.hasTextarea && qcInfo.hasLocalTodoOption,
      JSON.stringify(qcInfo)
    )
    await page.screenshot({ path: path.join(shotDir, 'calendar-quick-create.png') })
    await page.locator('.quick-create-card input[type="text"]').first().fill('周五大评审')
    await page.waitForTimeout(120)

    const draftCheck = await page.evaluate(() => {
      const draft = document.querySelector('.draft-preview')
      const card = document.querySelector('.quick-create-card')
      const overlay = document.querySelector('.quick-create-overlay')
      const inputs = Array.from(document.querySelectorAll('.quick-create-card input[type="datetime-local"]'))
      const durationMin = inputs.length >= 2
        ? Math.round((new Date(inputs[1].value).getTime() - new Date(inputs[0].value).getTime()) / 60000)
        : -1
      if (!draft || !card || !overlay) return { ok: false }
      const dRect = draft.getBoundingClientRect()
      const cRect = card.getBoundingClientRect()
      const nonOverlapping = cRect.right <= dRect.left + 1 || cRect.left >= dRect.right - 1
      const insideViewport = cRect.top >= 40 && cRect.bottom <= window.innerHeight - 10 && cRect.left >= 10 && cRect.right <= window.innerWidth - 10
      return {
        ok: true,
        durationMin,
        draftTime: draft.querySelector('.draft-time')?.textContent?.trim() ?? '',
        draftTitle: draft.querySelector('.draft-title')?.textContent?.trim() ?? '',
        anchored: overlay.classList.contains('is-anchored') && card.classList.contains('is-anchored'),
        nonOverlapping,
        insideViewport,
        dRect: { l: Math.round(dRect.left), r: Math.round(dRect.right), t: Math.round(dRect.top), b: Math.round(dRect.bottom) },
        cRect: { l: Math.round(cRect.left), r: Math.round(cRect.right), t: Math.round(cRect.top), b: Math.round(cRect.bottom) },
      }
    })
    check(
      '空白格单击后时间轴常驻图形化草稿块（实时同步标题/时段）且贴边浮层不遮挡草稿块、完整落在视口内',
      Boolean(
        draftCheck.ok &&
        draftCheck.durationMin === 30 &&
        draftCheck.draftTime === hoverText &&
        draftCheck.draftTitle === '周五大评审' &&
        draftCheck.anchored &&
        draftCheck.nonOverlapping &&
        draftCheck.insideViewport
      ),
      JSON.stringify({ hoverText, ...draftCheck })
    )
    await page.screenshot({ path: path.join(shotDir, 'calendar-week-draft-create.png') })
    await safeClick(page.locator('.quick-create-card .top-icon-btn'))
    await page.locator('.quick-create-card').waitFor({ state: 'detached' })
    check('关闭新建浮层后图形化草稿块同步清除', (await page.locator('.draft-preview').count()) === 0)
  }

  // 验证日视图（单列 24h 时间轴、顶部日期+星期、翻天与迷你月历联动、空白单击草稿块+靠右浮层）
  await safeClick(page.locator('.view-switch-btn[data-view="day"]'))
  await page.locator('.week-view.is-day-view').waitFor()
  await pause(200)
  // 从迷你月历切到周四（有全天日程和并排重叠日程），验收日视图完整排版
  await page.locator(`.mini-calendar .mini-cal-day[data-ymd="${localYmd(thu)}"]`).click()
  await pause(200)
  const dayInfo = await page.evaluate(() => ({
    colCount: document.querySelectorAll('.week-view.is-day-view .day-column').length,
    blockCount: document.querySelectorAll('.week-view.is-day-view .time-block').length,
    allDayCount: document.querySelectorAll('.week-view.is-day-view .allday-chip').length,
    headerText: document.querySelector('.cal-header-center .month-label')?.textContent?.trim() ?? '',
  }))
  check(
    '日视图展示单列 24h 时间轴、日程/全天区与顶栏具体日期星期',
    dayInfo.colCount === 1 &&
      dayInfo.blockCount === 2 &&
      dayInfo.allDayCount === 1 &&
      /\d{4}年\d{1,2}月\d{1,2}日|[A-Z][a-z]{2} \d{1,2}, \d{4}/.test(dayInfo.headerText),
    JSON.stringify(dayInfo)
  )
  await page.screenshot({ path: path.join(shotDir, 'calendar-day-dark.png') })
  // 翻到下一天验证标题更新
  await page.locator('.cal-nav-arrows button').nth(1).click()
  await pause(150)
  const nextDayHeader = (await page.locator('.cal-header-center .month-label').textContent())?.trim() ?? ''
  check('日视图点下一天箭头正确切日', nextDayHeader !== dayInfo.headerText, JSON.stringify({ before: dayInfo.headerText, after: nextDayHeader }))
  // 点今天回到当天
  await page.locator('.cal-header-right .nav-pill').first().click()
  await pause(150)

  // 验证月视图（6×7 共 42 格、日程与待办渲染、单击日格弹出锚定新建且高亮草稿日、点日期数字直达日视图）
  await safeClick(page.locator('.view-switch-btn[data-view="month"]'))
  await page.locator('.month-view').waitFor()
  await pause(200)
  const monthInfo = await page.evaluate(() => ({
    cellCount: document.querySelectorAll('.month-view .month-cell').length,
    itemCount: document.querySelectorAll('.month-view .month-item').length,
    todayCount: document.querySelectorAll('.month-view .month-day-num.is-today').length,
  }))
  check(
    '月视图展示 6×7 共 42 格并正常渲染当月日程与待办条',
    monthInfo.cellCount === 42 && monthInfo.itemCount >= 5 && monthInfo.todayCount === 1,
    JSON.stringify(monthInfo)
  )
  await page.screenshot({ path: path.join(shotDir, 'calendar-month-dark.png') })
  // 单击月视图非今天空白日格弹出锚定新建并显示草稿高亮
  const monthCellToClick = page.locator('.month-view .month-cell:not(.is-outside)').nth(10)
  await monthCellToClick.click()
  await page.locator('.quick-create-card').waitFor()
  await pause(120)
  const monthDraftState = await page.evaluate(() => ({
    draftDayCount: document.querySelectorAll('.month-view .month-cell.is-draft-day').length,
    draftItemCount: document.querySelectorAll('.month-view .month-item.is-draft').length,
    anchored: Boolean(document.querySelector('.quick-create-card.is-anchored')),
  }))
  check(
    '月视图单击日格高亮目标日并渲染草稿条，同时贴边展开新建浮层',
    monthDraftState.draftDayCount === 1 && monthDraftState.draftItemCount === 1 && monthDraftState.anchored,
    JSON.stringify(monthDraftState)
  )
  await page.keyboard.press('Escape')
  await page.locator('.quick-create-card').waitFor({ state: 'detached' })
  // 点月视图日期数字直接跳进该日视图
  await page.locator('.month-view .month-cell:not(.is-outside) .month-day-num').nth(14).click()
  await page.locator('.week-view.is-day-view').waitFor()
  check('点击月视图日期数字直接进入该日的日视图', (await page.locator('.week-view.is-day-view').count()) === 1)

  // 切回周视图继续验证详情抽屉与列表/全部待办联动
  await safeClick(page.locator('.view-switch-btn[data-view="week"]'))
  await page.locator('.week-view:not(.is-day-view)').waitFor()
  await page.locator('.cal-header-right .nav-pill').first().click()
  await pause(200)

  // 点击顶部全天/截止区的截止待办，验证停留在日程面板并打开右侧可编辑待办详情抽屉（不擅自跳去待办页）
  await page.locator('.allday-chip.is-due-todo').first().click()
  await page.locator('.detail-drawer').waitFor()
  const dueTitleInput = page.locator('.detail-drawer .todo-detail-title-input')
  const dueDetailTitle = await dueTitleInput.inputValue()
  check(
    '点击顶部截止待办在当前日程页打开右侧可编辑详情抽屉（不跳离）',
    (await page.locator('.calendar-panel').isVisible()) && dueDetailTitle.includes('提交本月报销单'),
    `title=${dueDetailTitle}`
  )
  await page.screenshot({ path: path.join(shotDir, 'calendar-detail-due-todo.png') })

  // 点击本地时间块，验证右侧详情抽屉弹出且左侧待办池对应卡片同步高亮；取消完成再恢复也保持选中
  await page.locator('.time-block.is-todo-block').first().dispatchEvent('pointerdown', { button: 0, bubbles: true })
  await page.evaluate(() => window.dispatchEvent(new PointerEvent('pointerup')))
  await page.locator('.detail-drawer').waitFor()
  const hasSyncBtn = await page.locator('.sync-cal-box button').count()
  const poolSelectedCount = await page.locator('.pool-card.is-selected').count()
  check('点击本地待办块打开详情抽屉并同步高亮左侧待办池对应卡片', hasSyncBtn === 1 && poolSelectedCount === 1, `syncBtn=${hasSyncBtn}, poolSelected=${poolSelectedCount}`)
  // 先在详情里标记完成（从左侧活跃池移除），再取消完成回到左侧池，验证依然自动选中
  await page.locator('.detail-drawer .pool-check').click()
  await pause(200)
  await page.locator('.detail-drawer .pool-check').click()
  await pause(200)
  const reselectedAfterUndo = await page.locator('.pool-card.is-selected').count()
  check('待办块取消完成后回到左侧待办池仍保持高亮选中', reselectedAfterUndo === 1, `reselected=${reselectedAfterUndo}`)
  await page.screenshot({ path: path.join(shotDir, 'calendar-detail-todo.png') })

  // 点击锁定的重复日程，验证详情显示锁定提示与「找秘书处理」按钮
  await page.locator('.time-block.is-locked').first().dispatchEvent('pointerdown', { button: 0, bubbles: true })
  await page.evaluate(() => window.dispatchEvent(new PointerEvent('pointerup')))
  await pause(200)
  const lockedNoticeVisible = await page.locator('.locked-notice').isVisible()
  const askSecVisible = await page.locator('.btn-secretary').isVisible()
  const descHeight = await page.evaluate(() => {
    const el = document.querySelector('.detail-drawer .field-textarea--grow')
    return el ? Math.round(el.getBoundingClientRect().height) : 0
  })
  check('点击锁定重复日程显示锁定说明与「找秘书处理」', lockedNoticeVisible && askSecVisible)
  check('日程详情说明框撑满抽屉剩余竖向空间（>= 140px）', descHeight >= 140, `descHeight=${descHeight}`)
  await page.screenshot({ path: path.join(shotDir, 'calendar-detail-event.png') })

  // 验证自己发起的重复日程不再锁定：有拉边手柄、可编辑、点保存弹「仅这一场 / 整个系列」选择框
  const ownRecurringBlock = page.locator('.time-block').filter({ hasText: '个人周复盘' }).first()
  const ownRecurringLocked = await ownRecurringBlock.evaluate(el => el.classList.contains('is-locked'))
  const ownRecurringResizeCount = await ownRecurringBlock.locator('.resize-handle').count()
  check('自己发起的重复日程不锁定且提供拉边改时长手柄', !ownRecurringLocked && ownRecurringResizeCount === 1, `locked=${ownRecurringLocked}, resize=${ownRecurringResizeCount}`)
  await ownRecurringBlock.dispatchEvent('pointerdown', { button: 0, bubbles: true })
  await page.evaluate(() => window.dispatchEvent(new PointerEvent('pointerup')))
  await pause(200)
  const ownSaveVisible = await page.locator('.detail-drawer .btn-primary-sm').isVisible()
  check('自己发起的重复日程详情可编辑并显示保存按钮', ownSaveVisible)
  await safeClick(page.locator('.detail-drawer .btn-primary-sm'))
  await page.locator('.recurring-scope-card').waitFor({ timeout: 2000 })
  const scopeButtons = await page.locator('.recurring-scope-card [data-scope]').count()
  check('保存自己发起的重复日程弹出「仅这一场 / 整个系列」范围选择', scopeButtons === 2, `scopeButtons=${scopeButtons}`)
  await page.screenshot({ path: path.join(shotDir, 'calendar-recurring-scope.png') })
  await page.keyboard.press('Escape')
  await pause(150)
  check('Esc 先关闭范围选择弹窗并保留详情抽屉', (await page.locator('.recurring-scope-card').count()) === 0 && (await page.locator('.detail-drawer').count()) === 1)

  // Esc 先关详情，面板仍在（若本机开着正式版触发「浏览器助手被占用」提示框，先点掉）
  const preEscConfirm = page.locator('.confirm-overlay button').first()
  if ((await preEscConfirm.count()) > 0) {
    await preEscConfirm.click()
    await page.locator('.confirm-overlay').waitFor({ state: 'detached', timeout: 2000 }).catch(() => {})
  }
  await page.keyboard.press('Escape')
  await pause(150)
  check('第一次 Esc 关闭右侧详情抽屉', (await page.locator('.detail-drawer').count()) === 0)
  check('面板本身仍保持打开', await page.locator('.calendar-panel').isVisible())

  // 切换到列表视图（Agenda）并截图
  await safeClick(page.locator('.view-switch-btn[data-view="list"]'))
  await page.locator('.agenda-view').waitFor()
  const agendaMetrics = await page.evaluate(() => {
    const days = [...document.querySelectorAll('.agenda-day')]
    const rows = document.querySelectorAll('.agenda-row').length
    const clippedDays = days
      .filter(d => d.scrollHeight > d.clientHeight + 1)
      .map(d => ({ text: d.querySelector('.agenda-day-header')?.textContent?.trim(), scrollH: d.scrollHeight, clientH: d.clientHeight }))
    return { rows, dayCount: days.length, clippedDays }
  })
  check('列表视图正常渲染全部日程与待办块且各日卡片不被压缩截断', agendaMetrics.rows >= 7 && agendaMetrics.clippedDays.length === 0, JSON.stringify(agendaMetrics))
  await page.screenshot({ path: path.join(shotDir, 'calendar-agenda-dark.png') })

  // 记录周视图下左下角「返回」按钮的屏幕位置，供全部待办视图对齐比对
  const weekBackRect = await page.evaluate(() => {
    const el = document.querySelector('.pool-back-btn')
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { left: Math.round(r.left), bottom: Math.round(window.innerHeight - r.bottom), height: Math.round(r.height) }
  })

  // 切换到「全部待办」视图：顶部菜单栏保持不变（仅选项卡切换），左下角保持返回按钮，主画布渲染完整待办列表
  await safeClick(page.locator('.view-switch-btn[data-view="todos"]'))
  await page.locator('.todo-panel.is-embedded .todo-row').first().waitFor()
  const allTodosState = await page.evaluate(() => {
    const cornerBack = document.querySelector('.corner-back-btn')
    const backRect = cornerBack?.getBoundingClientRect()
    return {
      poolVisible: Boolean(document.querySelector('.todo-pool')),
      centerVisible: Boolean(document.querySelector('.cal-header-center')),
      todayVisible: Boolean(document.querySelector('.cal-header-right .nav-pill')),
      topBackVisible: Boolean(document.querySelector('.top-back-btn')),
      embeddedHeaderVisible: Boolean(document.querySelector('.todo-panel.is-embedded .todo-header')),
      rowCount: document.querySelectorAll('.todo-panel.is-embedded .todo-row').length,
      cornerBack: backRect
        ? { left: Math.round(backRect.left), bottom: Math.round(window.innerHeight - backRect.bottom), height: Math.round(backRect.height) }
        : null,
    }
  })
  check(
    '全部待办视图保持顶部菜单栏不变（无左上返回、月份/今天仍在）且不渲染重复大标题',
    !allTodosState.poolVisible &&
      allTodosState.centerVisible &&
      allTodosState.todayVisible &&
      !allTodosState.topBackVisible &&
      !allTodosState.embeddedHeaderVisible &&
      allTodosState.rowCount >= 4,
    JSON.stringify(allTodosState)
  )
  check(
    '全部待办视图下返回按钮仍保持在左下角同一坐标位置',
    Boolean(
      weekBackRect &&
      allTodosState.cornerBack &&
      Math.abs(weekBackRect.left - allTodosState.cornerBack.left) <= 2 &&
      Math.abs(weekBackRect.bottom - allTodosState.cornerBack.bottom) <= 2
    ),
    JSON.stringify({ weekBackRect, cornerBack: allTodosState.cornerBack })
  )
  await page.locator('.todo-panel.is-embedded .todo-row').first().click()
  await page.locator('.todo-panel.is-embedded .todo-detail').waitFor()
  await page.screenshot({ path: path.join(shotDir, 'calendar-all-todos-dark.png') })
  // 在全部待办视图里按 Esc：第一次先关待办详情抽屉，第二次返回到日程主界面（列表视图）
  await page.keyboard.press('Escape')
  await pause(200)
  check(
    '全部待办视图下第一次 Esc 先关闭待办详情抽屉、停留在全部待办',
    (await page.locator('.todo-panel.is-embedded .todo-detail').count()) === 0 &&
      (await page.locator('.todo-panel.is-embedded').count()) === 1
  )
  await page.keyboard.press('Escape')
  await pause(200)
  check(
    '全部待办视图下第二次 Esc 返回到之前的日程主界面（列表视图）且恢复待办池',
    (await page.locator('.agenda-view').count()) === 1 &&
      (await page.locator('.todo-pool').count()) === 1 &&
      (await page.locator('.calendar-panel').isVisible())
  )

  // 切回周视图，从左侧待办池点击「全部」进入全部待办，再点击左下角「返回」回到周视图
  await safeClick(page.locator('.view-switch-btn[data-view="week"]'))
  await page.locator('.week-view').waitFor()
  await page.locator('.pool-link').click()
  await page.locator('.todo-panel.is-embedded .todo-row').first().waitFor()
  await page.locator('.corner-back-btn').click()
  await page.locator('.week-view').waitFor()
  check(
    '从待办池点「全部」进入全部待办后，点击左下角「返回」回到周视图且恢复待办池',
    (await page.locator('.week-view').count()) === 1 && (await page.locator('.todo-pool').count()) === 1
  )

  // 验证每日显示时段默认 08:00-22:00 自适应一屏 + 休息区淡色标记 + 上下仍可滚动全天
  const visibleHoursMetrics = await page.evaluate(() => {
    const scrollEl = document.querySelector('.week-grid-scroll')
    const firstSlot = document.querySelector('.day-column .hour-slot')
    const offHourCount = document.querySelectorAll('.day-column .hour-slot.is-off-hours').length
    const slotH = firstSlot ? Math.round(firstSlot.getBoundingClientRect().height) : 0
    return {
      clientHeight: scrollEl ? scrollEl.clientHeight : 0,
      scrollHeight: scrollEl ? scrollEl.scrollHeight : 0,
      scrollTop: scrollEl ? Math.round(scrollEl.scrollTop) : 0,
      slotH,
      offHourCount,
    }
  })
  check(
    '默认每日显示时段（08:00–22:00）自适应一屏且休息区有区分、全天仍可滚动',
    visibleHoursMetrics.slotH >= 38 &&
      visibleHoursMetrics.slotH <= 84 &&
      visibleHoursMetrics.scrollHeight > visibleHoursMetrics.clientHeight &&
      visibleHoursMetrics.offHourCount === 70,
    JSON.stringify(visibleHoursMetrics)
  )

  // 调整每日显示时段为 09:00-18:00，验证每小时行高自动变舒展且滚动对齐 09:00
  await page.evaluate(async () => {
    const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia
    const cfg = pinia._s.get('config')
    await cfg.setCalendarVisibleHours(9, 18)
  })
  await pause(250)
  const narrowRangeMetrics = await page.evaluate(() => {
    const scrollEl = document.querySelector('.week-grid-scroll')
    const firstSlot = document.querySelector('.day-column .hour-slot')
    const offHourCount = document.querySelectorAll('.day-column .hour-slot.is-off-hours').length
    const slotH = firstSlot ? Math.round(firstSlot.getBoundingClientRect().height) : 0
    return {
      scrollTop: scrollEl ? Math.round(scrollEl.scrollTop) : 0,
      slotH,
      offHourCount,
    }
  })
  check(
    '调整每日显示时段为 09:00–18:00 后行高自动变舒展且休息区同步更新',
    narrowRangeMetrics.slotH > visibleHoursMetrics.slotH && narrowRangeMetrics.offHourCount === 105,
    JSON.stringify({ before: visibleHoursMetrics, after: narrowRangeMetrics })
  )
  await page.evaluate(async () => {
    const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia
    const cfg = pinia._s.get('config')
    await cfg.setCalendarVisibleHours(8, 22)
  })
  await pause(200)

  await page.evaluate(async () => {
    const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia
    const cfg = pinia._s.get('config')
    await cfg.setUiThemeMode('manual')
    await cfg.setUiTheme('light')
  })
  await pause(250)
  await page.screenshot({ path: path.join(shotDir, 'calendar-week-light.png') })

  // 若本机同时开着另一份旗鱼导致弹出「浏览器助手被占用」提示框，先点掉并等其淡出后再测 Esc
  const envConfirmBtn = page.locator('.confirm-overlay button').first()
  if ((await envConfirmBtn.count()) > 0) {
    await envConfirmBtn.click()
    await page.locator('.confirm-overlay').waitFor({ state: 'detached', timeout: 2000 }).catch(() => {})
  }

  // 再按 Esc 关闭整个日程面板
  await page.keyboard.press('Escape')
  await pause(200)
  check('第二次 Esc 关闭日程面板', (await page.locator('.calendar-panel').count()) === 0)

  // 切回深色主题，顺带核验联系人 / 记忆面板不再有顶部多余空白，且页头贴顶可拖
  await page.evaluate(async () => {
    const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia
    const cfg = pinia._s.get('config')
    await cfg.setUiTheme('dark')
  })
  await pause(200)

  for (const [label, menuRe, headerSel, shotName] of [
    ['联系人面板', /联系人|Contact/i, '.contact-header', 'contact-top-dark.png'],
    ['记忆面板', /记忆|Memory/i, '.memory-header', 'memory-top-dark.png'],
  ]) {
    await page.locator('.secretary-btn').dispatchEvent('click')
    await page.locator('.secretary-menu .menu-item').filter({ hasText: menuRe }).first().dispatchEvent('click')
    await page.locator(headerSel).waitFor()
    await pause(250)
    const m = await page.evaluate((sel) => {
      const h = document.querySelector(sel)
      const r = h.getBoundingClientRect()
      const shellTop = document.querySelector('.shell-top--main')
      const style = getComputedStyle(h)
      return {
        top: Math.round(r.top),
        hasShellTop: !!shellTop,
        drag: style.webkitAppRegion || style.getPropertyValue('-webkit-app-region'),
      }
    }, headerSel)
    check(`${label}顶栏贴顶无叠空且可拖拽`, m.top === 0 && !m.hasShellTop && m.drag === 'drag', JSON.stringify(m))
    await page.screenshot({ path: path.join(shotDir, shotName) })
  }

  // 验证原有 openTodos() 路由统一落入全屏工作台的「全部待办」视图
  await page.evaluate(() => {
    const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia
    pinia._s.get('terminal').openTodos()
  })
  await page.locator('.calendar-panel .todo-panel.is-embedded').waitFor()
  check('openTodos() 统一路由到「日程与待办」全屏工作台的「全部待办」视图', true)
  await page.keyboard.press('Escape')
  await page.locator('.week-view').waitFor()
  check('从全部待办按 Esc 退回到日程主视图（周视图）', (await page.locator('.week-view').count()) === 1)
  await page.locator('.cal-close-btn').click()
  await pause(200)
  check('点击右上角关闭按钮直接关闭日程工作台', (await page.locator('.calendar-panel').count()) === 0)

  check('全程无页面未捕获异常', errors.length === 0, errors.join('; '))
  console.log('SHOTS_DIR=' + shotDir)
} finally {
  await app.close()
}
