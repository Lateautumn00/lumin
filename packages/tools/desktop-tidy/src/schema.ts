/**
 * @file IPC 入参/出参 zod schema 与规则常量（AGENTS §6：入参全部 zod 校验）
 * @author cuilanchao
 * @date 2026-12-04
 * @description scan/plan/execute/undo/config/set-config 六通道契约 + 预设类型规则表
 *              + 执行日志形状（spec/desktop-tidy.md §3/§4）
 */
import { z } from 'zod'

/** 单次整理条目上限（spec §3.4：超出 → DESK_TOO_MANY） */
export const MAX_ENTRIES = 1000

/** 整理模式（spec §3.1：互斥） */
export const tidyModeSchema = z.enum(['type', 'date'])
export type TidyMode = z.infer<typeof tidyModeSchema>

/** 日期粒度（spec §3.3） */
export const dateGranularitySchema = z.enum(['year', 'month'])
export type DateGranularity = z.infer<typeof dateGranularitySchema>

/** 单条自定义规则（spec §3.1：扩展名 → 目标文件夹） */
export const customRuleSchema = z.object({
  /** 扩展名（小写、不带点；空串视为无效行） */
  exts: z.array(z.string().min(1).max(32)),
  /** 目标文件夹名（单段，不含分隔符与 `..`） */
  target: z
    .string()
    .min(1)
    .max(64)
    .refine((value) => !/[/\\:*?"<>|]/.test(value) && value !== '..' && value !== '.', {
      message: '目标文件夹名不合法'
    }),
  enabled: z.boolean()
})

export type CustomRule = z.infer<typeof customRuleSchema>

/** 规则选项（plan 入参与 settings 持久化同形；spec §3.1） */
export const tidyOptionsSchema = z.object({
  mode: tidyModeSchema,
  dateGranularity: dateGranularitySchema,
  includeOthers: z.boolean(),
  customRules: z.array(customRuleSchema).max(100)
})

export type TidyOptions = z.infer<typeof tidyOptionsSchema>

/** 选项默认值（readConfig 回落；spec §3.1） */
export const DEFAULT_OPTIONS: TidyOptions = {
  mode: 'type',
  dateGranularity: 'month',
  includeOthers: true,
  customRules: []
}

// —— scan（sync） ——

/** 桌面根目录单个可整理文件（size/mtime 供列表展示与日期分组） */
export const scanEntrySchema = z.object({
  name: z.string().min(1).max(255),
  size: z.number().int().nonnegative(),
  mtimeMs: z.number().nonnegative()
})

export type ScanEntry = z.infer<typeof scanEntrySchema>

export const scanResultSchema = z.object({
  /** 桌面绝对路径（app.getPath('desktop')） */
  desktop: z.string().min(1),
  entries: z.array(scanEntrySchema).max(MAX_ENTRIES),
  /** 被排除的系统/快捷方式/点开头文件数（spec §2） */
  excluded: z.number().int().nonnegative()
})

export type ScanResult = z.infer<typeof scanResultSchema>

// —— plan（sync） ——

export const planPayloadSchema = z.object({
  entries: z.array(scanEntrySchema).max(MAX_ENTRIES),
  options: tidyOptionsSchema
})

export type PlanPayload = z.infer<typeof planPayloadSchema>

/** 单条移动计划（target 为桌面相对路径，`/` 分隔；spec §3.4） */
export const movePlanSchema = z.object({
  name: z.string().min(1).max(255),
  target: z.string().min(1).max(512),
  folder: z.string().min(1).max(255)
})

export type MovePlan = z.infer<typeof movePlanSchema>

export const planResultSchema = z.object({
  desktop: z.string().min(1),
  moves: z.array(movePlanSchema).max(MAX_ENTRIES),
  /** includeOthers=false 时未命中被跳过的条数（spec §3.2） */
  skipped: z.number().int().nonnegative()
})

export type PlanResult = z.infer<typeof planResultSchema>

// —— execute / undo（task） ——

/** 单条移动：name = 桌面根文件名；target = 桌面相对路径（spec §4.1 安全校验） */
export const movePairSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(255)
    .refine((value) => !/[/\\:*?"<>|]/.test(value), { message: '文件名含非法字符' }),
  target: z
    .string()
    .min(1)
    .max(512)
    .refine(
      (value) => {
        if (value.startsWith('/') || value.includes(':')) return false
        const segments = value.split('/')
        return segments.every(
          (segment) => segment.length > 0 && segment !== '.' && segment !== '..'
        )
      },
      { message: '目标路径不合法' }
    )
})

export type MovePair = z.infer<typeof movePairSchema>

export const executePayloadSchema = z.object({
  moves: z.array(movePairSchema).min(1).max(MAX_ENTRIES)
})

export type ExecutePayload = z.infer<typeof executePayloadSchema>

/** 单条失败（批量语义：失败不中断批次） */
export const moveFailureSchema = z.object({
  name: z.string(),
  code: z.string(),
  message: z.string()
})

export type MoveFailure = z.infer<typeof moveFailureSchema>

export const moveTaskResultSchema = z.object({
  moved: z.array(movePairSchema),
  failures: z.array(moveFailureSchema)
})

export type MoveTaskResult = z.infer<typeof moveTaskResultSchema>

// —— config / set-config（sync） —

export const configResultSchema = tidyOptionsSchema.extend({
  /** 是否存在可撤销的执行日志（spec §4.3） */
  hasJournal: z.boolean()
})

export type ConfigResult = z.infer<typeof configResultSchema>

// —— 执行日志（userData/desktop-tidy/last-run.json，spec §4.2/§4.3） —

export const journalSchema = z.object({
  /** 执行完成时间戳（ms） */
  at: z.number().int().nonnegative(),
  moves: z.array(movePairSchema).max(MAX_ENTRIES)
})

export type Journal = z.infer<typeof journalSchema>
