/**
 * @file 工具错误码（UPPER_SNAKE；文案见 docs/spec/file-scanner.md §9.3，改动须同步 spec）
 * @author cuilanchao
 * @date 2026-11-30
 * @description 占用查询与解除页签（M86）专属结构化错误：构造、重试判定与共享工具委托
 */
import {
  errnoCode as sharedErrnoCode,
  isStructuredError as sharedIsStructuredError,
  type StructuredError
} from '@lumin/shared'

/** 错误码全集（spec §9.3）；取消由壳统一 `CANCELLED`，不单列 */
export const UNLOCK_ERROR_CODES = [
  'FU_INVALID_PAYLOAD',
  'FU_PATH_UNSUPPORTED',
  'FU_PATH_NOT_FOUND',
  'FU_TOO_MANY_FILES',
  'FU_QUERY_FAILED',
  'FU_KILL_FAILED',
  'FU_KILL_FORBIDDEN'
] as const

export type UnlockErrorCode = (typeof UNLOCK_ERROR_CODES)[number]

/** 错误码 → 中文文案（renderer 展示；spec §9.3 同源） */
const MESSAGES: Record<UnlockErrorCode, string> = {
  FU_INVALID_PAYLOAD: '参数无效',
  FU_PATH_UNSUPPORTED: '仅支持本地固定盘路径（不支持网络盘或 UNC 路径）',
  FU_PATH_NOT_FOUND: '路径不存在或无权限访问',
  FU_TOO_MANY_FILES: '目录内文件超过 1,000 个，请缩小范围或直接选择文件',
  FU_QUERY_FAILED: '查询失败（Restart Manager 调用异常）',
  FU_KILL_FAILED: '结束进程失败（进程可能已退出或权限不足）',
  FU_KILL_FORBIDDEN: '不允许结束该进程（系统进程或本应用自身）'
}

/** 可重试错误码（renderer 据此显示 [重试]） */
const RETRYABLE = new Set<UnlockErrorCode>([
  'FU_PATH_NOT_FOUND',
  'FU_QUERY_FAILED',
  'FU_KILL_FAILED'
])

/**
 * 构造结构化错误（detail 缺省时不带字段）
 * @param code 工具错误码
 * @param detail 可选技术细节（rc 码、errno、拒绝原因等）
 */
export function toolError(code: UnlockErrorCode, detail?: string): StructuredError {
  const message = MESSAGES[code]
  return detail === undefined || detail === '' ? { code, message } : { code, message, detail }
}

/**
 * 判断错误码是否可重试
 * @param code 结构化错误码字符串
 */
export function isRetryable(code: string): boolean {
  return RETRYABLE.has(code as UnlockErrorCode)
}

/** 取错误中文文案（未知码回退通用文案） */
export function errorMessage(code: string): string {
  return MESSAGES[code as UnlockErrorCode] ?? '操作失败'
}

/** 判断抛出物是否已是结构化错误（委托 `@lumin/shared` 单一真相源） */
export const isStructuredError = sharedIsStructuredError

/** 从任意错误取 errno 码（如 EACCES），无则空串（委托 `@lumin/shared`） */
export const errnoCode = sharedErrnoCode
