/**
 * @file node.ts 单测（真实临时目录 + 可注入 fs 依赖）
 * @author cuilanchao
 * @date 2026-12-04
 * @description 六通道行为：扫描排除与超限、计划生成与目录占用、选项归一、
 *              execute 穿越拒绝/失败不中断/取消/日志、undo 回滚与日志清理
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { app } from 'electron'
import type {
  IpcHandler,
  MainPluginContext,
  TaskHandler,
  TaskHandlerContext
} from '@lumin/plugin-api'
import type { StructuredError, TaskUpdate } from '@lumin/shared'
import { manifest } from './manifest'
import { registerMain, registerWith, type DesktopTidyDeps } from './node'
import { DEFAULT_OPTIONS, MAX_ENTRIES, type MoveTaskResult, type ScanResult } from './schema'

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '') }
}))

interface Harness {
  ipc: Map<string, IpcHandler<unknown, unknown>>
  tasks: Map<string, TaskHandler<unknown, unknown>>
  settings: Map<string, unknown>
  /** 桌面假目录（deps.getDesktopPath 指向它） */
  desktop: string
  /** userData 假目录 */
  userData: string
  deps: DesktopTidyDeps
}

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  vi.mocked(app.getPath).mockImplementation(() => '')
})

/**
 * 构造测试上下文（真实 fs 依赖，桌面与 userData 指向临时目录）
 * @param overrides 覆盖依赖（如 getDesktopPath 抛错）
 * @param opts.production 为 true 时经 registerMain（createDefaultDeps + app.getPath）注册
 */
function createHarness(
  overrides: Partial<DesktopTidyDeps> = {},
  opts: { production?: boolean } = {}
): Harness {
  const root = mkdtempSync(join(tmpdir(), 'lumin-dt-test-'))
  roots.push(root)
  const desktop = join(root, '桌面')
  const userData = join(root, 'userData')
  mkdirSync(desktop, { recursive: true })
  mkdirSync(userData, { recursive: true })

  const deps: DesktopTidyDeps = {
    readdir: readdir as unknown as DesktopTidyDeps['readdir'],
    stat: stat as unknown as DesktopTidyDeps['stat'],
    rename: rename as unknown as DesktopTidyDeps['rename'],
    mkdir: mkdir as unknown as DesktopTidyDeps['mkdir'],
    rmdir: rmdir as unknown as DesktopTidyDeps['rmdir'],
    readFile: readFile as unknown as DesktopTidyDeps['readFile'],
    writeFile: writeFile as unknown as DesktopTidyDeps['writeFile'],
    rm: rm as unknown as DesktopTidyDeps['rm'],
    getDesktopPath: () => desktop,
    ...overrides
  }

  const ipc = new Map<string, IpcHandler<unknown, unknown>>()
  const tasks = new Map<string, TaskHandler<unknown, unknown>>()
  const settings = new Map<string, unknown>()
  const ctx: MainPluginContext = {
    toolId: manifest.id,
    manifest,
    registerIpc: (action, handler) => {
      ipc.set(action, handler as unknown as IpcHandler<unknown, unknown>)
    },
    registerTask: (action, handler) => {
      tasks.set(action, handler as unknown as TaskHandler<unknown, unknown>)
    },
    settings: {
      get: async (key, defaultValue) =>
        settings.has(key) ? (settings.get(key) as never) : defaultValue,
      set: async (key, value) => {
        settings.set(key, value)
      }
    },
    log: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined
    },
    paths: { temp: join(root, 'temp'), userData, binaries: join(root, 'binaries') }
  }
  if (opts.production === true) {
    // 生产入口：createDefaultDeps（真实 fs + app.getPath）
    vi.mocked(app.getPath).mockReturnValue(desktop)
    registerMain(ctx)
  } else {
    registerWith(ctx, deps)
  }
  return { ipc, tasks, settings, desktop, userData, deps }
}

async function invokeIpc(harness: Harness, action: string, payload?: unknown): Promise<unknown> {
  const handler = harness.ipc.get(action)
  if (handler === undefined) throw new Error(`缺少 IPC handler：${action}`)
  return handler({ toolId: manifest.id, action, payload })
}

async function runTask(
  harness: Harness,
  action: 'execute' | 'undo',
  payload: unknown,
  opts: { signal?: AbortSignal } = {}
): Promise<{ result: unknown; updates: TaskUpdate[]; error?: StructuredError }> {
  const handler = harness.tasks.get(action)
  if (handler === undefined) throw new Error(`缺少 task handler：${action}`)
  const updates: TaskUpdate[] = []
  const taskCtx: TaskHandlerContext<unknown> = {
    toolId: manifest.id,
    action,
    payload,
    taskId: 'task-1',
    signal: opts.signal ?? new AbortController().signal,
    emit: (update) => updates.push(update)
  }
  try {
    const result = await handler(taskCtx)
    return { result, updates }
  } catch (err) {
    return { result: undefined, updates, error: err as StructuredError }
  }
}

/** 在桌面目录造文件 */
function touch(dir: string, name: string): void {
  writeFileSync(join(dir, name), 'x')
}

describe('scan', () => {
  it('仅收根目录普通文件并排除 desktop.ini/.lnk/点开头', async () => {
    const h = createHarness()
    touch(h.desktop, '报告.pdf')
    touch(h.desktop, '微信.lnk')
    touch(h.desktop, 'Desktop.ini')
    touch(h.desktop, '.gitignore')
    mkdirSync(join(h.desktop, '子文件夹'))
    const result = (await invokeIpc(h, 'scan')) as ScanResult
    expect(result.entries.map((e) => e.name)).toEqual(['报告.pdf'])
    expect(result.excluded).toBe(3)
    expect(result.desktop).toBe(h.desktop)
  })

  it('桌面路径获取失败 → DESK_PATH_UNRESOLVED', async () => {
    const h = createHarness({ getDesktopPath: () => '' })
    await expect(invokeIpc(h, 'scan')).rejects.toMatchObject({ code: 'DESK_PATH_UNRESOLVED' })
  })

  it('桌面不存在 → DESK_SCAN_FAILED', async () => {
    const h = createHarness({ getDesktopPath: () => join(h.userData, 'nope') })
    await expect(invokeIpc(h, 'scan')).rejects.toMatchObject({ code: 'DESK_SCAN_FAILED' })
  })

  it('超过 1000 个文件 → DESK_TOO_MANY', async () => {
    const h = createHarness()
    for (let i = 0; i <= MAX_ENTRIES; i++) touch(h.desktop, `f${i}.txt`)
    await expect(invokeIpc(h, 'scan')).rejects.toMatchObject({ code: 'DESK_TOO_MANY' })
  })

  it('单条 stat 失败 → 跳过该条不阻塞整表', async () => {
    const h = createHarness({
      stat: (async (path: Parameters<typeof stat>[0]) => {
        if (String(path).endsWith('bad.png')) throw new Error('locked')
        return stat(path)
      }) as unknown as DesktopTidyDeps['stat']
    })
    touch(h.desktop, 'ok.txt')
    touch(h.desktop, 'bad.png')
    const result = (await invokeIpc(h, 'scan')) as ScanResult
    expect(result.entries.map((e) => e.name)).toEqual(['ok.txt'])
  })

  it('getDesktopPath 抛非 Error → DESK_PATH_UNRESOLVED', async () => {
    const h = createHarness({
      getDesktopPath: () => {
        throw 'not-an-error'
      }
    })
    await expect(invokeIpc(h, 'scan')).rejects.toMatchObject({ code: 'DESK_PATH_UNRESOLVED' })
  })

  it('registerMain 生产入口经 app.getPath 注册并可扫描', async () => {
    const h = createHarness({}, { production: true })
    touch(h.desktop, 'a.pdf')
    const result = (await invokeIpc(h, 'scan')) as ScanResult
    expect(result.entries.map((e) => e.name)).toEqual(['a.pdf'])
  })
})

describe('plan', () => {
  it('生成计划并读取已存在目标目录占用（冲突 → (1)）', async () => {
    const h = createHarness()
    touch(h.desktop, 'a.png')
    mkdirSync(join(h.desktop, '图片'))
    touch(join(h.desktop, '图片'), 'a.png')
    const scan = (await invokeIpc(h, 'scan')) as ScanResult
    const result = (await invokeIpc(h, 'plan', {
      entries: scan.entries,
      options: DEFAULT_OPTIONS
    })) as { moves: Array<{ target: string }>; skipped: number }
    expect(result.moves[0]?.target).toBe('图片/a (1).png')
  })

  it('非法 payload → INVALID_PAYLOAD', async () => {
    const h = createHarness()
    await expect(invokeIpc(h, 'plan', { entries: 'x' })).rejects.toMatchObject({
      code: 'INVALID_PAYLOAD'
    })
  })

  it('无可整理文件 → DESK_PLAN_EMPTY', async () => {
    const h = createHarness()
    const opts = { ...DEFAULT_OPTIONS, includeOthers: false }
    await expect(
      invokeIpc(h, 'plan', { entries: [{ name: 'x.xyz', size: 1, mtimeMs: 1 }], options: opts })
    ).rejects.toMatchObject({ code: 'DESK_PLAN_EMPTY' })
  })

  it('自定义规则参与目标目录预读（enabled 收录 / disabled 跳过）', async () => {
    const h = createHarness()
    mkdirSync(join(h.desktop, '我的'), { recursive: true })
    const options = {
      ...DEFAULT_OPTIONS,
      customRules: [
        { exts: ['custom'], target: '我的', enabled: true },
        { exts: ['off'], target: '停用目录', enabled: false }
      ]
    }
    const result = (await invokeIpc(h, 'plan', {
      entries: [{ name: 'a.custom', size: 1, mtimeMs: 1 }],
      options
    })) as { moves: Array<{ target: string }> }
    expect(result.moves[0]?.target).toBe('我的/a.custom')
  })

  it('日期模式 plan 按月生成并预读已存在年目录', async () => {
    const h = createHarness()
    mkdirSync(join(h.desktop, '2026'), { recursive: true })
    touch(join(h.desktop, '2026'), 'old.png')
    const options = { ...DEFAULT_OPTIONS, mode: 'date' as const, dateGranularity: 'month' as const }
    const mtimeMs = new Date(2026, 8, 5).getTime()
    const result = (await invokeIpc(h, 'plan', {
      entries: [{ name: 'a.png', size: 1, mtimeMs }],
      options
    })) as { moves: Array<{ target: string }> }
    expect(result.moves[0]?.target).toBe('2026/09/a.png')
  })

  it('桌面路径为空 → DESK_PATH_UNRESOLVED', async () => {
    const h = createHarness({ getDesktopPath: () => '' })
    await expect(
      invokeIpc(h, 'plan', {
        entries: [{ name: 'a.png', size: 1, mtimeMs: 1 }],
        options: DEFAULT_OPTIONS
      })
    ).rejects.toMatchObject({ code: 'DESK_PATH_UNRESOLVED' })
  })

  it('plan getDesktopPath 抛非 Error → DESK_PATH_UNRESOLVED', async () => {
    const h = createHarness({
      getDesktopPath: () => {
        throw 'not-an-error'
      }
    })
    await expect(
      invokeIpc(h, 'plan', {
        entries: [{ name: 'a.png', size: 1, mtimeMs: 1 }],
        options: DEFAULT_OPTIONS
      })
    ).rejects.toMatchObject({ code: 'DESK_PATH_UNRESOLVED' })
  })
})

describe('config / set-config', () => {
  it('set-config 落库 + config 回读（默认 hasJournal=false）', async () => {
    const h = createHarness()
    const options = { ...DEFAULT_OPTIONS, mode: 'date' as const }
    await invokeIpc(h, 'set-config', options)
    const result = (await invokeIpc(h, 'config')) as { mode: string; hasJournal: boolean }
    expect(result.mode).toBe('date')
    expect(result.hasJournal).toBe(false)
  })

  it('set-config 非法值 → INVALID_PAYLOAD', async () => {
    const h = createHarness()
    await expect(invokeIpc(h, 'set-config', { mode: 'nope' })).rejects.toMatchObject({
      code: 'INVALID_PAYLOAD'
    })
  })

  it('settings 存量非法值回落默认', async () => {
    const h = createHarness()
    h.settings.set('options', { mode: 'broken' })
    const result = (await invokeIpc(h, 'config')) as { mode: string }
    expect(result.mode).toBe('type')
  })
})

describe('execute', () => {
  it('逐条移动并写撤销日志', async () => {
    const h = createHarness()
    touch(h.desktop, 'a.png')
    touch(h.desktop, 'b.txt')
    const { result, updates } = await runTask(h, 'execute', {
      moves: [
        { name: 'a.png', target: '图片/a.png' },
        { name: 'b.txt', target: '文档/b.txt' }
      ]
    })
    const done = result as MoveTaskResult
    expect(done.moved).toHaveLength(2)
    expect(done.failures).toHaveLength(0)
    expect(readdirSync(join(h.desktop, '图片'))).toEqual(['a.png'])
    expect(readdirSync(join(h.desktop, '文档'))).toEqual(['b.txt'])
    expect(updates.some((u) => u.kind === 'progress')).toBe(true)
    // 日志存在 → config.hasJournal=true
    const config = (await invokeIpc(h, 'config')) as { hasJournal: boolean }
    expect(config.hasJournal).toBe(true)
  })

  it('目标已存在 → 执行期 (1) 后缀', async () => {
    const h = createHarness()
    touch(h.desktop, 'a.png')
    mkdirSync(join(h.desktop, '图片'))
    touch(join(h.desktop, '图片'), 'a.png')
    const { result } = await runTask(h, 'execute', {
      moves: [{ name: 'a.png', target: '图片/a.png' }]
    })
    const done = result as MoveTaskResult
    expect(done.moved[0]?.target).toBe('图片/a (1).png')
    expect(readdirSync(join(h.desktop, '图片'))).toEqual(['a (1).png', 'a.png'])
  })

  it('目录穿越 / 非法文件名 → DESK_INVALID_MOVE（整批拒绝）', async () => {
    const h = createHarness()
    touch(h.desktop, 'a.txt')
    for (const bad of [
      { name: 'a.txt', target: '../a.txt' },
      { name: 'a.txt', target: '/abs/a.txt' },
      { name: 'a.txt', target: 'C:/a.txt' },
      { name: '../a.txt', target: '文档/a.txt' },
      { name: 'a.txt', target: '文档//a.txt' }
    ]) {
      const { error } = await runTask(h, 'execute', { moves: [bad] })
      expect(error?.code).toBe('DESK_INVALID_MOVE')
    }
    // 未发生任何移动
    expect(readdirSync(h.desktop)).toEqual(['a.txt'])
  })

  it('单条失败不中断整批', async () => {
    const h = createHarness()
    touch(h.desktop, 'ok.txt')
    const { result } = await runTask(h, 'execute', {
      moves: [
        { name: 'missing.txt', target: '文档/missing.txt' },
        { name: 'ok.txt', target: '文档/ok.txt' }
      ]
    })
    const done = result as MoveTaskResult
    expect(done.moved).toHaveLength(1)
    expect(done.failures).toHaveLength(1)
    expect(done.failures[0]?.code).toBe('DESK_MOVE_FAILED')
    expect(readdirSync(join(h.desktop, '文档'))).toEqual(['ok.txt'])
  })

  it('取消 → 已移动部分保留', async () => {
    const h = createHarness()
    touch(h.desktop, 'a.txt')
    touch(h.desktop, 'b.txt')
    const controller = new AbortController()
    controller.abort()
    const { result } = await runTask(
      h,
      'execute',
      {
        moves: [
          { name: 'a.txt', target: '文档/a.txt' },
          { name: 'b.txt', target: '文档/b.txt' }
        ]
      },
      { signal: controller.signal }
    )
    const done = result as MoveTaskResult
    expect(done.moved).toHaveLength(0)
    expect(readdirSync(h.desktop).sort()).toEqual(['a.txt', 'b.txt'])
  })

  it('非法 payload（zod 层）→ DESK_INVALID_MOVE', async () => {
    const h = createHarness()
    const { error } = await runTask(h, 'execute', { moves: [] })
    expect(error?.code).toBe('DESK_INVALID_MOVE')
  })

  it('桌面路径为空 → DESK_PATH_UNRESOLVED', async () => {
    const h = createHarness({ getDesktopPath: () => '' })
    const { error } = await runTask(h, 'execute', {
      moves: [{ name: 'a.txt', target: '文档/a.txt' }]
    })
    expect(error?.code).toBe('DESK_PATH_UNRESOLVED')
    expect(error?.detail).toBe('empty desktop path')
  })

  it('execute getDesktopPath 抛非 Error → DESK_PATH_UNRESOLVED', async () => {
    const h = createHarness({
      getDesktopPath: () => {
        throw 'not-an-error'
      }
    })
    const { error } = await runTask(h, 'execute', {
      moves: [{ name: 'a.txt', target: '文档/a.txt' }]
    })
    expect(error?.code).toBe('DESK_PATH_UNRESOLVED')
    expect(error?.detail).toBeUndefined()
  })

  it('target 无目录段（根目录移动）→ relative 即文件名', async () => {
    const h = createHarness()
    touch(h.desktop, 'a.txt')
    const { result } = await runTask(h, 'execute', {
      moves: [{ name: 'a.txt', target: 'b.txt' }]
    })
    const done = result as MoveTaskResult
    expect(done.moved[0]?.target).toBe('b.txt')
    expect(readdirSync(h.desktop)).toEqual(['b.txt'])
  })

  it('移动失败且错误无 errno → message 取 Error.message', async () => {
    const h = createHarness({
      rename: (async () => {
        throw new Error('boom')
      }) as unknown as DesktopTidyDeps['rename']
    })
    touch(h.desktop, 'a.txt')
    const { result } = await runTask(h, 'execute', {
      moves: [{ name: 'a.txt', target: '文档/a.txt' }]
    })
    const done = result as MoveTaskResult
    expect(done.failures[0]?.message).toBe('boom')
  })

  it('移动失败且抛非 Error → message 回退固定文案', async () => {
    const h = createHarness({
      rename: (async () => {
        throw 'not-an-error'
      }) as unknown as DesktopTidyDeps['rename']
    })
    touch(h.desktop, 'a.txt')
    const { result } = await runTask(h, 'execute', {
      moves: [{ name: 'a.txt', target: '文档/a.txt' }]
    })
    const done = result as MoveTaskResult
    expect(done.failures[0]?.message).toBe('移动失败')
  })

  it('写撤销日志抛非结构化错误 → 归一 DESK_MOVE_FAILED', async () => {
    const h = createHarness({
      writeFile: (async () => {
        throw new Error('disk full')
      }) as unknown as DesktopTidyDeps['writeFile']
    })
    touch(h.desktop, 'a.txt')
    const { error } = await runTask(h, 'execute', {
      moves: [{ name: 'a.txt', target: '文档/a.txt' }]
    })
    expect(error?.code).toBe('DESK_MOVE_FAILED')
    expect(error?.detail).toBe('disk full')
  })

  it('写撤销日志抛非 Error → detail 为空串', async () => {
    const h = createHarness({
      writeFile: (async () => {
        throw 'not-an-error'
      }) as unknown as DesktopTidyDeps['writeFile']
    })
    touch(h.desktop, 'a.txt')
    const { error } = await runTask(h, 'execute', {
      moves: [{ name: 'a.txt', target: '文档/a.txt' }]
    })
    expect(error?.code).toBe('DESK_MOVE_FAILED')
    expect(error?.detail).toBeUndefined()
  })
})

describe('undo', () => {
  it('无日志 → DESK_UNDO_UNAVAILABLE', async () => {
    const h = createHarness()
    const { error } = await runTask(h, 'undo', undefined)
    expect(error?.code).toBe('DESK_UNDO_UNAVAILABLE')
  })

  it('execute 后 undo 恢复原名并删除日志', async () => {
    const h = createHarness()
    touch(h.desktop, 'a.png')
    await runTask(h, 'execute', { moves: [{ name: 'a.png', target: '图片/a.png' }] })
    // 文件已移入子目录，桌面根只剩该目录
    expect(readdirSync(h.desktop)).toEqual(['图片'])

    const { result } = await runTask(h, 'undo', undefined)
    const done = result as MoveTaskResult
    expect(done.moved).toHaveLength(1)
    expect(readdirSync(h.desktop)).toEqual(['a.png'])
    // 日志已删 → hasJournal=false
    const config = (await invokeIpc(h, 'config')) as { hasJournal: boolean }
    expect(config.hasJournal).toBe(false)
  })

  it('桌面根已有同名 → (1) 后缀，原文件不被覆盖', async () => {
    const h = createHarness()
    touch(h.desktop, 'a.png')
    await runTask(h, 'execute', { moves: [{ name: 'a.png', target: '图片/a.png' }] })
    touch(h.desktop, 'a.png') // 用户后建同名
    const { result } = await runTask(h, 'undo', undefined)
    const done = result as MoveTaskResult
    expect(done.moved[0]?.target).toBe('a (1).png')
    expect(readdirSync(h.desktop).sort()).toEqual(['a (1).png', 'a.png'])
    // 还有剩余/已恢复均写日志或删除：本例全部恢复 → 日志删除
    const config = (await invokeIpc(h, 'config')) as { hasJournal: boolean }
    expect(config.hasJournal).toBe(false)
  })

  it('undo 部分失败保留日志剩余项', async () => {
    const h = createHarness()
    touch(h.desktop, 'a.png')
    await runTask(h, 'execute', { moves: [{ name: 'a.png', target: '图片/a.png' }] })
    // 手动破坏源文件（模拟被外部删除）；本环境 rmSync 被安全软件静默拦截，改用 unlinkSync
    unlinkSync(join(h.desktop, '图片', 'a.png'))
    const { result } = await runTask(h, 'undo', undefined)
    const done = result as MoveTaskResult
    expect(done.failures).toHaveLength(1)
    expect(done.failures[0]?.code).toBe('DESK_UNDO_FAILED')
    // 剩余项日志保留 → hasJournal 仍为 true
    const config = (await invokeIpc(h, 'config')) as { hasJournal: boolean }
    expect(config.hasJournal).toBe(true)
  })

  it('日志损坏 → 按无日志处理', async () => {
    const h = createHarness()
    mkdirSync(join(h.userData, 'desktop-tidy'), { recursive: true })
    writeFileSync(join(h.userData, 'desktop-tidy', 'last-run.json'), '{broken')
    const { error } = await runTask(h, 'undo', undefined)
    expect(error?.code).toBe('DESK_UNDO_UNAVAILABLE')
  })

  it('日志 JSON 合法但 schema 不符 → 按无日志处理', async () => {
    const h = createHarness()
    mkdirSync(join(h.userData, 'desktop-tidy'), { recursive: true })
    writeFileSync(join(h.userData, 'desktop-tidy', 'last-run.json'), '{"foo":1}')
    const config = (await invokeIpc(h, 'config')) as { hasJournal: boolean }
    expect(config.hasJournal).toBe(false)
  })

  it('信号已取消 → 剩余项全部保留并重写日志', async () => {
    const h = createHarness()
    touch(h.desktop, 'a.png')
    await runTask(h, 'execute', { moves: [{ name: 'a.png', target: '图片/a.png' }] })
    const controller = new AbortController()
    controller.abort()
    const { result } = await runTask(h, 'undo', undefined, { signal: controller.signal })
    const done = result as MoveTaskResult
    expect(done.moved).toHaveLength(0)
    expect(readdirSync(join(h.desktop, '图片'))).toEqual(['a.png'])
    const config = (await invokeIpc(h, 'config')) as { hasJournal: boolean }
    expect(config.hasJournal).toBe(true)
  })

  it('撤销失败且错误无 errno → message 取 Error.message', async () => {
    const h = createHarness()
    touch(h.desktop, 'a.png')
    await runTask(h, 'execute', { moves: [{ name: 'a.png', target: '图片/a.png' }] })
    h.deps.rename = (async () => {
      throw new Error('boom')
    }) as unknown as DesktopTidyDeps['rename']
    const { result } = await runTask(h, 'undo', undefined)
    const done = result as MoveTaskResult
    expect(done.failures[0]?.message).toBe('boom')
  })

  it('撤销失败且抛非 Error → message 回退固定文案', async () => {
    const h = createHarness()
    touch(h.desktop, 'a.png')
    await runTask(h, 'execute', { moves: [{ name: 'a.png', target: '图片/a.png' }] })
    h.deps.rename = (async () => {
      throw 'not-an-error'
    }) as unknown as DesktopTidyDeps['rename']
    const { result } = await runTask(h, 'undo', undefined)
    const done = result as MoveTaskResult
    expect(done.failures[0]?.message).toBe('撤销失败')
  })

  it('撤销部分失败写剩余日志抛非结构化错误 → 归一 DESK_UNDO_FAILED', async () => {
    const h = createHarness()
    touch(h.desktop, 'a.png')
    touch(h.desktop, 'b.png')
    await runTask(h, 'execute', {
      moves: [
        { name: 'a.png', target: '图片/a.png' },
        { name: 'b.png', target: '文档/b.png' }
      ]
    })
    // 制造一条撤销失败（源被外部删除）→ remaining>0 → 走 writeFile 分支
    unlinkSync(join(h.desktop, '文档', 'b.png'))
    h.deps.writeFile = (async () => {
      throw new Error('disk full')
    }) as unknown as DesktopTidyDeps['writeFile']
    const { error } = await runTask(h, 'undo', undefined)
    expect(error?.code).toBe('DESK_UNDO_FAILED')
    expect(error?.detail).toBe('disk full')
  })

  it('撤销后清理多个不同深度空目录（自底向上）', async () => {
    const h = createHarness()
    touch(h.desktop, 'a.png')
    touch(h.desktop, 'b.txt')
    await runTask(h, 'execute', {
      moves: [
        { name: 'a.png', target: '图片/a.png' },
        { name: 'b.txt', target: '文档/深度/inner/b.txt' }
      ]
    })
    const { result } = await runTask(h, 'undo', undefined)
    const done = result as MoveTaskResult
    expect(done.moved).toHaveLength(2)
    expect(readdirSync(h.desktop).sort()).toEqual(['a.png', 'b.txt'])
  })

  it('execute 后 config.hasJournal=true（日志已落盘）', async () => {
    const h = createHarness()
    touch(h.desktop, 'a.png')
    await runTask(h, 'execute', { moves: [{ name: 'a.png', target: '图片/a.png' }] })
    const config = (await invokeIpc(h, 'config')) as { hasJournal: boolean }
    expect(config.hasJournal).toBe(true)
  })
})
