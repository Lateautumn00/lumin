/**
 * @file 主进程逻辑（纯 fs + Electron app.getPath）
 * @author cuilanchao
 * @date 2026-12-04
 * @description scan（sync 桌面根目录列表）/ plan（sync 规则生成计划）/ execute、undo
 *              （task，逐条移动 + 可取消 + 失败不中断）/ config、set-config（sync）。
 *              安全：execute 入参拒目录穿越（spec §4.1）；只移动不删除；日志供撤销（§4.2/§4.3）
 */
import { mkdir, readdir, readFile, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { app } from 'electron'
import { isStructuredError, makeError, uniqueFileName } from '@lumin/shared'
import type { MainPluginContext, RegisterMain, TaskHandlerContext } from '@lumin/plugin-api'
import {
  DEFAULT_OPTIONS,
  MAX_ENTRIES,
  configResultSchema,
  executePayloadSchema,
  journalSchema,
  moveTaskResultSchema,
  planPayloadSchema,
  planResultSchema,
  scanResultSchema,
  tidyOptionsSchema,
  type ConfigResult,
  type ExecutePayload,
  type Journal,
  type MoveFailure,
  type MovePair,
  type MoveTaskResult,
  type PlanPayload,
  type PlanResult,
  type ScanEntry,
  type ScanResult,
  type TidyOptions
} from './schema'
import { PRESET_TYPE_RULES, isExcluded, planMoves } from './rules'
import { errnoCode, toolError } from './errors'

/** 可注入依赖（单测传假件，避免真实磁盘与 Electron app） */
export interface DesktopTidyDeps {
  readdir: typeof readdir
  stat: typeof stat
  rename: typeof rename
  mkdir: typeof mkdir
  rmdir: typeof rmdir
  readFile: typeof readFile
  writeFile: typeof writeFile
  rm: typeof rm
  /** 桌面绝对路径（生产 = app.getPath('desktop')） */
  getDesktopPath: () => string
}

/** 默认依赖（真实 fs + Electron） */
function createDefaultDeps(): DesktopTidyDeps {
  return {
    readdir,
    stat,
    rename,
    mkdir,
    rmdir,
    readFile,
    writeFile,
    rm,
    getDesktopPath: () => app.getPath('desktop')
  }
}

/** stat 并发分批大小（避免同时打开过多句柄） */
const STAT_BATCH = 64

/** 执行日志固定路径（userData/desktop-tidy/last-run.json，spec §4.2） */
function journalPath(ctx: MainPluginContext): string {
  return join(ctx.paths.userData, 'desktop-tidy', 'last-run.json')
}

/**
 * 归一化 settings 中的选项（存量非法值回落默认，spec §3.1）
 * @param raw settings 原始值
 */
export function normalizeOptions(raw: unknown): TidyOptions {
  const parsed = tidyOptionsSchema.safeParse(raw)
  return parsed.success ? parsed.data : DEFAULT_OPTIONS
}

/**
 * 收集类型模式所有可能的目标目录（预设 + 自定义 + 其他），供占用集预读
 * @param options 规则选项
 */
function collectPotentialFolders(options: TidyOptions): string[] {
  const folders = new Set<string>()
  for (const rule of options.customRules) {
    if (rule.enabled) folders.add(rule.target)
  }
  for (const preset of PRESET_TYPE_RULES) folders.add(preset.folder)
  if (options.includeOthers) folders.add('其他')
  return [...folders]
}

/** 读取执行日志；不存在或损坏返回 null */
async function readJournal(ctx: MainPluginContext, deps: DesktopTidyDeps): Promise<Journal | null> {
  try {
    const raw = await deps.readFile(journalPath(ctx), 'utf8')
    const parsed = journalSchema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

/** 写执行日志（目录不存在时创建）；撤销全部成功时删除日志 */
async function writeJournal(
  ctx: MainPluginContext,
  deps: DesktopTidyDeps,
  journal: Journal | null
): Promise<void> {
  const path = journalPath(ctx)
  if (journal === null || journal.moves.length === 0) {
    await deps.rm(path, { force: true })
    return
  }
  await deps.mkdir(join(ctx.paths.userData, 'desktop-tidy'), { recursive: true })
  await deps.writeFile(path, JSON.stringify(journal), 'utf8')
}

/**
 * 注册 desktop-tidy 全部通道（可注入 deps 供测试）
 * @param ctx 主进程插件上下文
 * @param deps 可注入依赖
 */
export function registerWith(ctx: MainPluginContext, deps: DesktopTidyDeps): void {
  // —— scan（sync）：桌面根目录一层普通文件（排除项计数，超限报错） ——
  ctx.registerIpc('scan', async (): Promise<ScanResult> => {
    let desktop: string
    try {
      desktop = deps.getDesktopPath()
      if (desktop === '') throw new Error('empty desktop path')
    } catch (err) {
      throw toolError('DESK_PATH_UNRESOLVED', err instanceof Error ? err.message : '')
    }

    let dirents
    try {
      dirents = await deps.readdir(desktop, { withFileTypes: true })
    } catch (err) {
      throw toolError('DESK_SCAN_FAILED', errnoCode(err))
    }

    const fileNames = dirents.filter((entry) => entry.isFile()).map((entry) => entry.name)
    const names = fileNames.filter((name) => !isExcluded(name)).sort((a, b) => a.localeCompare(b))
    const excluded = fileNames.length - names.length

    if (names.length > MAX_ENTRIES) throw toolError('DESK_TOO_MANY')

    const entries: ScanEntry[] = []
    for (let index = 0; index < names.length; index += STAT_BATCH) {
      const chunk = names.slice(index, index + STAT_BATCH)
      const stats = await Promise.all(
        chunk.map(async (name) => {
          try {
            const info = await deps.stat(join(desktop, name))
            return { name, size: info.size, mtimeMs: info.mtimeMs }
          } catch {
            // 读取瞬间被删除/占用：跳过该条，不阻塞整表
            return null
          }
        })
      )
      for (const item of stats) if (item !== null) entries.push(item)
    }
    return scanResultSchema.parse({ desktop, entries, excluded })
  })

  // —— plan（sync）：按当前选项生成移动计划（目标目录已占用名参与冲突重命名） ——
  ctx.registerIpc('plan', async ({ payload }): Promise<PlanResult> => {
    const parsed = planPayloadSchema.safeParse(payload)
    if (!parsed.success) throw makeError('INVALID_PAYLOAD', '参数无效')
    const { entries, options } = parsed.data as PlanPayload

    let desktop: string
    try {
      desktop = deps.getDesktopPath()
      if (desktop === '') throw new Error('empty desktop path')
    } catch (err) {
      throw toolError('DESK_PATH_UNRESOLVED', err instanceof Error ? err.message : '')
    }

    const occupied = new Map<string, Set<string>>()
    if (options.mode === 'type') {
      for (const folder of collectPotentialFolders(options)) {
        const dirKey = folder.toLowerCase()
        try {
          const dirents = await deps.readdir(join(desktop, ...folder.split('/')), {
            withFileTypes: true
          })
          occupied.set(
            dirKey,
            new Set(
              dirents.filter((entry) => entry.isFile()).map((entry) => entry.name.toLowerCase())
            )
          )
        } catch {
          // 目录不存在（首次整理）→ 空占用集
        }
      }
    } else {
      // 日期模式：按条目日期预读已存在的年/月目录
      const folders = new Set<string>()
      for (const entry of entries) {
        const date = new Date(entry.mtimeMs)
        folders.add(String(date.getFullYear()))
        folders.add(`${date.getFullYear()}/${String(date.getMonth() + 1).padStart(2, '0')}`)
      }
      for (const folder of folders) {
        try {
          const dirents = await deps.readdir(join(desktop, ...folder.split('/')), {
            withFileTypes: true
          })
          occupied.set(
            folder.toLowerCase(),
            new Set(
              dirents.filter((entry) => entry.isFile()).map((entry) => entry.name.toLowerCase())
            )
          )
        } catch {
          // 目录不存在 → 空占用集
        }
      }
    }

    const { moves, skipped } = planMoves(entries, options, occupied)
    if (moves.length === 0) throw toolError('DESK_PLAN_EMPTY')
    return planResultSchema.parse({ desktop, moves, skipped })
  })

  // —— config / set-config（sync）：选项记忆 + 是否存在撤销日志 ——
  ctx.registerIpc('config', async (): Promise<ConfigResult> => {
    const raw = await ctx.settings.get<unknown>('options', null)
    const options = normalizeOptions(raw)
    const journal = await readJournal(ctx, deps)
    return configResultSchema.parse({ ...options, hasJournal: journal !== null })
  })
  ctx.registerIpc('set-config', async ({ payload }) => {
    const parsed = tidyOptionsSchema.safeParse(payload)
    if (!parsed.success) throw makeError('INVALID_PAYLOAD', '参数无效')
    await ctx.settings.set('options', parsed.data)
    return {}
  })

  // —— execute（task）：逐条移动，失败不中断，可取消，成功项写撤销日志 ——
  ctx.registerTask<ExecutePayload, MoveTaskResult>('execute', async (taskCtx) => {
    try {
      return await runExecute(taskCtx, ctx, deps)
    } catch (err) {
      if (isStructuredError(err)) throw err
      throw toolError('DESK_MOVE_FAILED', err instanceof Error ? err.message : '')
    }
  })

  // —— undo（task）：读日志逆向回滚，完成后重写/删除日志 ——
  ctx.registerTask<void, MoveTaskResult>('undo', async (taskCtx) => {
    try {
      return await runUndo(taskCtx, ctx, deps)
    } catch (err) {
      if (isStructuredError(err)) throw err
      throw toolError('DESK_UNDO_FAILED', err instanceof Error ? err.message : '')
    }
  })

  ctx.log.info('desktop-tidy registered')
}

/** 取桌面路径（统一错误码） */
function resolveDesktop(deps: DesktopTidyDeps): string {
  try {
    const desktop = deps.getDesktopPath()
    if (desktop === '') throw new Error('empty desktop path')
    return desktop
  } catch (err) {
    throw toolError('DESK_PATH_UNRESOLVED', err instanceof Error ? err.message : '')
  }
}

/**
 * execute 任务：逐条 mkdir + rename（目标占用二次冲突检测），失败不中断，
 * 取消即停；成功项落执行日志供 undo
 * @param taskCtx 任务上下文（payload 已 zod 校验）
 * @param ctx 插件上下文（日志路径）
 * @param deps 依赖
 */
async function runExecute(
  taskCtx: TaskHandlerContext<ExecutePayload>,
  ctx: MainPluginContext,
  deps: DesktopTidyDeps
): Promise<MoveTaskResult> {
  const parsed = executePayloadSchema.safeParse(taskCtx.payload)
  if (!parsed.success) throw toolError('DESK_INVALID_MOVE')
  const pairs = parsed.data.moves
  const desktop = resolveDesktop(deps)

  const moved: MovePair[] = []
  const failures: MoveFailure[] = []
  const total = pairs.length

  for (const [index, pair] of pairs.entries()) {
    if (taskCtx.signal.aborted) break
    taskCtx.emit({ kind: 'progress', current: index, total, message: pair.name })

    const segments = pair.target.split('/')
    const fileName = segments[segments.length - 1] ?? ''
    const dirSegments = segments.slice(0, -1)
    const targetDir = join(desktop, ...dirSegments)
    try {
      await deps.mkdir(targetDir, { recursive: true })
      // 执行期二次冲突检测：目标已存在 → (1) 后缀
      let finalName = fileName
      try {
        const occupied = await deps.readdir(targetDir, { withFileTypes: true })
        const used = new Set(
          occupied.filter((entry) => entry.isFile()).map((entry) => entry.name.toLowerCase())
        )
        finalName = uniqueFileName(used, fileName)
      } catch {
        // 目录读取失败（权限等）：按原名尝试，让 rename 报错归入失败
      }
      const target = join(targetDir, finalName)
      await deps.rename(join(desktop, pair.name), target)
      const relative =
        dirSegments.length === 0 ? finalName : `${dirSegments.join('/')}/${finalName}`
      moved.push({ name: pair.name, target: relative })
    } catch (err) {
      failures.push({
        name: pair.name,
        code: 'DESK_MOVE_FAILED',
        message: errnoCode(err) || (err instanceof Error ? err.message : '移动失败')
      })
    }
  }
  taskCtx.emit({ kind: 'progress', current: total, total, message: '' })

  if (moved.length > 0) {
    await writeJournal(ctx, deps, { at: Date.now(), moves: moved })
  }
  return moveTaskResultSchema.parse({ moved, failures })
}

/**
 * undo 任务：读日志逆向移动（桌面根同名 → (1) 后缀），失败不中断；
 * 全部成功删除日志，否则重写为剩余项
 * @param taskCtx 任务上下文
 * @param ctx 插件上下文
 * @param deps 依赖
 */
async function runUndo(
  taskCtx: TaskHandlerContext<void>,
  ctx: MainPluginContext,
  deps: DesktopTidyDeps
): Promise<MoveTaskResult> {
  const journal = await readJournal(ctx, deps)
  if (journal === null || journal.moves.length === 0) throw toolError('DESK_UNDO_UNAVAILABLE')
  const desktop = resolveDesktop(deps)

  const restored: MovePair[] = []
  const failures: MoveFailure[] = []
  const remaining: MovePair[] = []
  const total = journal.moves.length

  for (const [index, pair] of journal.moves.entries()) {
    if (taskCtx.signal.aborted) {
      remaining.push(...journal.moves.slice(index))
      break
    }
    taskCtx.emit({ kind: 'progress', current: index, total, message: pair.name })

    const segments = pair.target.split('/')
    const source = join(desktop, ...segments)
    try {
      // 桌面根同名冲突（用户后建了同名文件）→ (1) 后缀
      const rootNames = await deps.readdir(desktop, { withFileTypes: true })
      const used = new Set(
        rootNames.filter((entry) => entry.isFile()).map((entry) => entry.name.toLowerCase())
      )
      const finalName = uniqueFileName(used, pair.name)
      await deps.rename(source, join(desktop, finalName))
      restored.push({ name: pair.name, target: finalName })
    } catch (err) {
      failures.push({
        name: pair.name,
        code: 'DESK_UNDO_FAILED',
        message: errnoCode(err) || (err instanceof Error ? err.message : '撤销失败')
      })
      remaining.push(pair)
    }
  }
  taskCtx.emit({ kind: 'progress', current: total, total, message: '' })

  if (remaining.length === 0) {
    await writeJournal(ctx, deps, null)
    await cleanupEmptyDirs(deps, desktop, journal.moves)
  } else {
    await writeJournal(ctx, deps, { at: journal.at, moves: remaining })
  }
  return moveTaskResultSchema.parse({ moved: restored, failures })
}

/**
 * 撤销完成后清理本次整理产生的空目录（自底向上；仅删空目录，非空/无权限忽略）——恢复原状
 * @param deps 依赖
 * @param desktop 桌面绝对路径
 * @param pairs 日志中的原始移动项（取 target 的目录段，即整理时创建的目录）
 */
async function cleanupEmptyDirs(
  deps: DesktopTidyDeps,
  desktop: string,
  pairs: readonly MovePair[]
): Promise<void> {
  const dirs = new Set<string>()
  for (const pair of pairs) {
    const segments = pair.target.split('/').slice(0, -1)
    for (let depth = 1; depth <= segments.length; depth += 1) {
      dirs.add(segments.slice(0, depth).join('/'))
    }
  }
  // 深层目录先删（倒序），保证父目录在子目录之后尝试
  const ordered = [...dirs].sort((a, b) => b.split('/').length - a.split('/').length)
  for (const dir of ordered) {
    try {
      await deps.rmdir(join(desktop, ...dir.split('/')))
    } catch {
      // 目录非空/不存在/无权限 → 保留
    }
  }
}

/** 生产注册入口（壳 tool-mains.ts 调用；测试用 registerWith 注入假 deps） */
export const registerMain: RegisterMain = (ctx) => registerWith(ctx, createDefaultDeps())
