import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test'
import { clickSidebarTool } from './sidebar'
import type { LuminBridge } from '@lumin/plugin-api'

declare global {
  interface Window {
    lumin: LuminBridge
  }
}

const appDir = path.resolve(__dirname, '..')

/** 创建隔离桌面目录（e2e 绝不触真实桌面：启动后 app.setPath('desktop', tmp)） */
function makeDesktop(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lumin-dt-e2e-'))
}

/** 播种：可整理 4 项 + 排除 2 项（.lnk / desktop.ini）+ 非根目录子文件夹不扫 */
function seedFiles(dir: string): void {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, '季度 报告.pdf'), 'pdf')
  fs.writeFileSync(path.join(dir, 'photo.png'), 'png')
  fs.writeFileSync(path.join(dir, 'song.mp3'), 'mp3')
  fs.writeFileSync(path.join(dir, 'readme.txt'), 'txt')
  fs.writeFileSync(path.join(dir, 'app.lnk'), 'lnk')
  fs.writeFileSync(path.join(dir, 'desktop.ini'), 'ini')
  fs.mkdirSync(path.join(dir, '已有文件夹'))
  fs.writeFileSync(path.join(dir, '已有文件夹', 'inner.txt'), 'x')
}

/** 递归清理临时目录（rmSync 对中文路径静默失效 → 先枚举再删） */
function cleanupDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    // 环境清理失败不影响断言结果
  }
}

test.describe('桌面整理 e2e（desktop-tidy 冒烟）', () => {
  let app: ElectronApplication
  let desktop = ''

  test.beforeEach(async () => {
    app = await electron.launch({ args: ['.'], cwd: appDir })
    desktop = makeDesktop()
    const page = await app.firstWindow()
    // 隔离桌面：注册的 getDesktopPath 每次读 app.getPath('desktop')，动态生效
    await app.evaluate(({ app: electronApp }, dir: string) => {
      electronApp.setPath('desktop', dir)
    }, desktop)
    await page.waitForLoadState('domcontentloaded')
  })

  test.afterEach(async () => {
    await app.close()
    if (desktop !== '') cleanupDir(desktop)
  })

  test('空态 → 扫描预览 → 类型整理 → 撤销恢复（全链路）', async () => {
    const page = await app.firstWindow()
    seedFiles(desktop)

    await clickSidebarTool(page, '桌面整理')
    // 空态
    await expect(page.getByText('整理你的桌面')).toBeVisible()
    await expect(page.getByText(/按类型 \/ 日期把桌面根目录的散落文件归类/)).toBeVisible()

    // 扫描 → 预览统计（4 可整理 + 2 排除）
    await page.locator('form').getByRole('button', { name: '扫描桌面' }).click()
    await expect(page.getByText(/共\s*4\s*项可整理/)).toBeVisible()
    await expect(page.getByText(/已排除 2 个系统\/快捷方式文件/)).toBeVisible()
    await expect(page.locator('.n-data-table tbody tr')).toHaveCount(4)

    // 目标列即落盘路径（预设分组：pdf/txt→文档、png→图片、mp3→音频）
    const tableText = await page.locator('.n-data-table tbody').innerText()
    expect(tableText).toContain('文档/季度 报告.pdf')
    expect(tableText).toContain('图片/photo.png')
    expect(tableText).toContain('音频/song.mp3')

    // 确认整理（NPopconfirm 二段确认）
    await page.getByRole('button', { name: /确认整理（4）/ }).click()
    await page
      .locator('.n-popconfirm')
      .getByRole('button', { name: '确认整理', exact: true })
      .click()
    await expect(page.getByText(/整理完成：移动 4 项/)).toBeVisible()

    // 落盘断言：根目录仅剩排除项与子目录，文件按类型归位
    expect(fs.readdirSync(desktop).sort()).toEqual([
      'app.lnk',
      'desktop.ini',
      '图片',
      '已有文件夹',
      '文档',
      '音频'
    ])
    expect(fs.existsSync(path.join(desktop, '文档', '季度 报告.pdf'))).toBe(true)
    expect(fs.existsSync(path.join(desktop, '图片', 'photo.png'))).toBe(true)
    expect(fs.existsSync(path.join(desktop, '音频', 'song.mp3'))).toBe(true)
    expect(fs.existsSync(path.join(desktop, '文档', 'readme.txt'))).toBe(true)
    expect(fs.existsSync(path.join(desktop, 'app.lnk'))).toBe(true)
    expect(fs.existsSync(path.join(desktop, 'desktop.ini'))).toBe(true)

    // 撤销 → 全部恢复原名（含中文空格名），空目录清理
    await page.getByRole('button', { name: '撤销上次整理' }).click()
    await expect(page.getByText(/撤销完成：恢复 4 项/)).toBeVisible()
    expect(fs.readdirSync(desktop).sort()).toEqual([
      'app.lnk',
      'desktop.ini',
      'photo.png',
      'readme.txt',
      'song.mp3',
      '季度 报告.pdf',
      '已有文件夹'
    ])
    expect(fs.existsSync(path.join(desktop, '已有文件夹', 'inner.txt'))).toBe(true)
  })

  test('日期模式 replan + 自定义规则优先于预设', async () => {
    const page = await app.firstWindow()
    seedFiles(desktop)

    await clickSidebarTool(page, '桌面整理')
    await page.locator('form').getByRole('button', { name: '扫描桌面' }).click()
    await expect(page.getByText(/共\s*4\s*项可整理/)).toBeVisible()

    // 切「按日期」→ 自动 replan，目标按本地年/月分组（执行前验证）
    await page.locator('.n-radio', { hasText: '按日期' }).click()
    const now = new Date()
    const year = String(now.getFullYear())
    const month = String(now.getMonth() + 1).padStart(2, '0')
    const dateTable = await page.locator('.n-data-table tbody').innerText()
    expect(dateTable).toContain(`${year}/${month}/photo.png`)

    // 切回「按类型」+ 自定义规则 png → 我的收藏（覆盖预设「图片」）
    await page.locator('.n-radio', { hasText: '按类型' }).click()
    await page.getByRole('button', { name: '添加规则' }).click()
    await page.getByPlaceholder('扩展名，逗号分隔').fill('png')
    await page.getByPlaceholder('目标文件夹').fill('我的收藏')
    await page.getByRole('button', { name: '保存规则' }).click()
    await expect(page.getByText(/共\s*4\s*项可整理/)).toBeVisible()
    const ruleTable = await page.locator('.n-data-table tbody').innerText()
    expect(ruleTable).toContain('我的收藏/photo.png')

    // 清理规则恢复默认（e2e 与真实用户共用 settings，不留残留）
    await page.getByRole('button', { name: '删除该规则' }).click()
    await page.getByRole('button', { name: '保存规则' }).click()
    const restoredTable = await page.locator('.n-data-table tbody').innerText()
    expect(restoredTable).toContain('图片/photo.png')
  })

  test('超限报错态 + 通道契约错误码（DESK_TOO_MANY / INVALID_MOVE / config 往返）', async () => {
    const page = await app.firstWindow()
    // 1,001 个条目触发上限
    for (let i = 0; i <= 1000; i += 1) {
      fs.writeFileSync(path.join(desktop, `f${i}.txt`), 'x')
    }

    await clickSidebarTool(page, '桌面整理')
    await page.locator('form').getByRole('button', { name: '扫描桌面' }).click()
    // 报错态：结构化错误码 → 中文文案（TOO_MANY 不可重试，无重试按钮）
    const alert = page.getByRole('alert')
    await expect(alert).toBeVisible()
    await expect(alert).toContainText('DESK_TOO_MANY')
    await expect(alert).toContainText('桌面文件超过 1,000 个')
    await expect(alert.getByRole('button', { name: '重试' })).toHaveCount(0)

    // 通道契约：execute 走任务三段式——invoke 立即回 taskId，非法 payload 经 task error 事件返回
    const execProbe = await page.evaluate(async () => {
      const events: Array<{ kind?: string; error?: { code?: string } }> = []
      const off = window.lumin.onTaskEvent((e) => events.push(e as (typeof events)[number]))
      try {
        const res = await window.lumin.invoke('desktop-tidy:execute', { moves: [] })
        await new Promise((r) => setTimeout(r, 500))
        return { taskId: (res as { taskId?: string }).taskId, events }
      } finally {
        off()
      }
    })
    expect(execProbe.taskId).toBeTruthy()
    expect(execProbe.events.some((e) => e.kind === 'error' && e.error?.code === 'DESK_INVALID_MOVE')).toBe(
      true
    )

    // config 往返：选项落盘 + hasJournal（此前测试已撤销清日志）
    const conf = await page.evaluate(() =>
      window.lumin.invoke<{
        mode: string
        dateGranularity: string
        includeOthers: boolean
        customRules: unknown[]
        hasJournal: boolean
      }>('desktop-tidy:config')
    )
    expect(conf.mode).toBe('type')
    expect(conf.dateGranularity).toBe('month')
    expect(conf.includeOthers).toBe(true)
    expect(conf.customRules).toEqual([])
    expect(conf.hasJournal).toBe(false)
  })
})

