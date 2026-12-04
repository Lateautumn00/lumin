/**
 * @file 工具错误码（UPPER_SNAKE；文案见 spec/desktop-tidy.md §5，改动须同步 spec）
 * @author cuilanchao
 * @date 2026-12-04
 * @description desktop-tidy 专属结构化错误：构造、重试判定与共享工具委托
 */
import {
  errnoCode as sharedErrnoCode,
  isStructuredError as sharedIsStructuredError,
  type StructuredError
} from '@lumin/shared'

/** desktop-tidy 错误码全集（spec §5） */
export const DESKTOP_TIDY_ERROR_CODES = [
  'DESK_PATH_UNRESOLVED',
  'DESK_SCAN_FAILED',
  'DESK_TOO_MANY',
  'DESK_PLAN_EMPTY',
  'DESK_INVALID_MOVE',
  'DESK_MOVE_FAILED',
  'DESK_UNDO_UNAVAILABLE',
  'DESK_UNDO_FAILED'
] as const

export type DesktopTidyErrorCode = (typeof DESKTOP_TIDY_ERROR_CODES)[number]

/** 错误码 → 中文文案（renderer 展示；spec §5 同源） */
const MESSAGES: Record<DesktopTidyErrorCode, string> = {
  DESK_PATH_UNRESOLVED: '无法获取桌面路径',
  DESK_SCAN_FAILED: '读取桌面失败（无权限或路径不存在）',
  DESK_TOO_MANY: '桌面文件超过 1,000 个，请先手动整理一部分',
  DESK_PLAN_EMPTY: '没有可整理的文件',
  DESK_INVALID_MOVE: '整理计划参数无效',
  DESK_MOVE_FAILED: '部分文件移动失败（可能被占用或无权限）',
  DESK_UNDO_UNAVAILABLE: '没有可撤销的整理记录',
  DESK_UNDO_FAILED: '部分文件撤销失败'
}

/** 可重试错误码（renderer 据此显示 [重试]） */
const RETRYABLE = new Set<DesktopTidyErrorCode>([
  'DESK_PATH_UNRESOLVED',
  'DESK_SCAN_FAILED',
  'DESK_MOVE_FAILED',
  'DESK_UNDO_FAILED'
])

/**
 * 构造结构化错误（detail 缺省时不带字段）
 * @param code 工具错误码
 * @param detail 可选技术细节（errno 等）
 */
export function toolError(code: DesktopTidyErrorCode, detail?: string): StructuredError {
  const message = MESSAGES[code]
  return detail === undefined || detail === '' ? { code, message } : { code, message, detail }
}

/**
 * 判断错误码是否可重试
 * @param code 结构化错误码字符串
 */
export function isRetryable(code: string): boolean {
  return RETRYABLE.has(code as DesktopTidyErrorCode)
}

/** 取错误中文文案（未知码回退通用文案） */
export function errorMessage(code: string): string {
  return MESSAGES[code as DesktopTidyErrorCode] ?? '操作失败'
}

/** 判断抛出物是否已是结构化错误（委托 `@lumin/shared` 单一真相源） */
export const isStructuredError = sharedIsStructuredError

/** 从任意错误取 errno 码（如 EACCES），无则空串（委托 `@lumin/shared`） */
export const errnoCode = sharedErrnoCode
