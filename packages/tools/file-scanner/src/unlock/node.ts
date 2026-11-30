/**
 * @file unlock 主进程通道注册（M86 占用查询与解除）
 * @author cuilanchao
 * @date 2026-11-30
 * @description 两同步通道：query（文件直查 / 文件夹枚举后批量查）与 kill（taskkill 数组传参）；
 *              查询实测 <100ms 走单 invoke 不走三段式（spec §9.1）；deps 可注入供单测
 */
import { stat } from 'node:fs/promises'
import { runProcess } from '@lumin/node-kit'
import type { MainPluginContext, RegisterMain } from '@lumin/plugin-api'
import type { ZodType } from 'zod'
import { isLocalAbsolutePath, killForbiddenReason, normalizeProcesses } from './contract'
import { collectDirFiles } from './dir'
import { errnoCode, isStructuredError, toolError } from './errors'
import { queryLockers, sessionOf } from './rm'
import {
  killPayloadSchema,
  killResultSchema,
  queryPayloadSchema,
  queryResultSchema,
  type KillResult,
  type QueryResult,
  type RmProcess
} from './schema'

/** taskkill 超时（同 dev-toolbox 口径） */
const PROCESS_TIMEOUT_MS = 15_000

/** 工具可用的外部能力（生产实现组装真实 fs/RM/taskkill，测试注入假件） */
export interface UnlockDeps {
  /** 判定路径类型（stat 失败由 handler 统一映射 `FU_PATH_NOT_FOUND`） */
  statKind(target: string): Promise<'file' | 'dir'>
  /** 递归枚举目录内部文件（超上限抛 `FU_TOO_MANY_FILES`） */
  collectFiles(root: string): Promise<{ files: string[]; skipped: number }>
  /** Restart Manager 批量查询占用进程（原始行） */
  queryLockers(paths: readonly string[]): RmProcess[]
  /** 结束进程（非 0 退出抛 `FU_KILL_FAILED`） */
  killProcess(pid: number): Promise<void>
  ownPid: number
  parentPid: number
  /** 进程会话号（读取失败返回 -1） */
  sessionOf(pid: number): number
}

/** zod 校验：失败统一 FU_INVALID_PAYLOAD（取首条 issue 文案） */
function parseOrThrow<T>(schema: ZodType<T>, payload: unknown): T {
  const parsed = schema.safeParse(payload)
  if (!parsed.success) {
    throw toolError('FU_INVALID_PAYLOAD', parsed.error.issues[0]?.message ?? '')
  }
  return parsed.data
}

/** 生产依赖：node:fs、rstrtmgr.dll 与 taskkill */
export function createDefaultDeps(): UnlockDeps {
  return {
    statKind: async (target) => ((await stat(target)).isDirectory() ? 'dir' : 'file'),
    collectFiles: (root) => collectDirFiles(root),
    queryLockers: (paths) => queryLockers(paths),
    killProcess: async (pid) => {
      const result = await runProcess({
        command: 'taskkill',
        args: ['/PID', String(pid), '/T', '/F'],
        timeoutMs: PROCESS_TIMEOUT_MS,
        encoding: 'gbk'
      })
      if (result.code !== 0) {
        throw toolError(
          'FU_KILL_FAILED',
          result.stderr.trim() || `taskkill 退出码 ${result.code ?? 'null'}`
        )
      }
    },
    ownPid: process.pid,
    parentPid: process.ppid,
    sessionOf: (pid) => sessionOf(pid)
  }
}

/** 注册两通道（可注入 deps 供测试），经 MergedPrefix 适配为 `unlock-query` / `unlock-kill` */
export function registerWith(ctx: MainPluginContext, deps: UnlockDeps): void {
  ctx.registerIpc('query', async ({ payload }): Promise<QueryResult> => {
    const parsed = parseOrThrow(queryPayloadSchema, payload)
    if (!isLocalAbsolutePath(parsed.path)) throw toolError('FU_PATH_UNSUPPORTED')
    let kind: 'file' | 'dir'
    try {
      kind = await deps.statKind(parsed.path)
    } catch (err) {
      throw toolError('FU_PATH_NOT_FOUND', errnoCode(err))
    }
    const startedAt = Date.now()
    let files: string[]
    let skipped: number
    if (kind === 'file') {
      files = [parsed.path]
      skipped = 0
    } else {
      const collected = await deps.collectFiles(parsed.path)
      files = collected.files
      skipped = collected.skipped
    }
    // 空目录没有可注册资源，直接出「未被占用」结果（RM 不接受 0 资源注册）
    const processes = files.length === 0 ? [] : normalizeProcesses(deps.queryLockers(files))
    return queryResultSchema.parse({
      path: parsed.path,
      kind,
      scanned: files.length,
      skipped,
      processes,
      elapsedMs: Date.now() - startedAt
    })
  })

  ctx.registerIpc('kill', async ({ payload }): Promise<KillResult> => {
    const parsed = parseOrThrow(killPayloadSchema, payload)
    const reason = killForbiddenReason(
      parsed.pid,
      deps.ownPid,
      deps.parentPid,
      (target) => deps.sessionOf(target)
    )
    if (reason !== null) throw toolError('FU_KILL_FORBIDDEN', reason)
    try {
      await deps.killProcess(parsed.pid)
    } catch (err) {
      if (isStructuredError(err)) throw err
      throw toolError('FU_KILL_FAILED', errnoCode(err))
    }
    return killResultSchema.parse({ ok: true })
  })

  ctx.log.info('file-scanner unlock registered')
}

/** 生产注册入口（MergedPrefix 适配后调用） */
export const registerMain: RegisterMain = (ctx) => {
  registerWith(ctx, createDefaultDeps())
}
