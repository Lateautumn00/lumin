/**
 * @file IPC 入参/出参 zod schema（AGENTS §6：入参全部 zod 校验）
 * @author cuilanchao
 * @date 2026-11-30
 * @description unlock-query / unlock-kill 两同步通道的契约与常量（spec §9.1/§9.2）
 */
import { z } from 'zod'

/** 目录内可注册文件上限（超出报 `FU_TOO_MANY_FILES`，spec §9.2） */
export const MAX_DIR_FILES = 1000

/** `RM_PROCESS_INFO` 结构体 stride（Spike 实测：pid@0 + name@12 + appType@660 + restartable@664，调研 §9.2） */
export const RM_PROCESS_INFO_STRIDE = 668

export const queryPayloadSchema = z.object({
  path: z.string().min(1).max(32767)
})

export type QueryPayload = z.infer<typeof queryPayloadSchema>

/** Restart Manager 返回的占用进程原始行（规整前） */
export const rmProcessSchema = z.object({
  pid: z.number().int().nonnegative(),
  name: z.string(),
  /** RM_APP_TYPE：0 未知 / 1 主窗口 / 2 服务 / 3 控制台（文案映射见 contract.appTypeLabel） */
  appType: z.number().int().nonnegative(),
  restartable: z.boolean()
})

export type RmProcess = z.infer<typeof rmProcessSchema>

export const queryResultSchema = z.object({
  path: z.string().min(1),
  kind: z.enum(['file', 'dir']),
  /** 注册查询的文件数（文件 = 1；文件夹 = 枚举结果） */
  scanned: z.number().int().nonnegative(),
  /** 枚举阶段读取失败被跳过的条目数 */
  skipped: z.number().int().nonnegative(),
  processes: z.array(rmProcessSchema),
  elapsedMs: z.number().nonnegative()
})

export type QueryResult = z.infer<typeof queryResultSchema>

export const killPayloadSchema = z.object({
  pid: z.number().int()
})

export type KillPayload = z.infer<typeof killPayloadSchema>

export const killResultSchema = z.object({
  ok: z.literal(true)
})

export type KillResult = z.infer<typeof killResultSchema>
