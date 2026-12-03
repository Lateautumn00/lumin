/**
 * @file 磁力功能错误码（UPPER_SNAKE；Q86/M87 方案 §5.1 M-X 固定 5 码，改动须同步 plan.md §4.87）
 * @author cuilanchao
 * @date 2026-12-03
 * @description MAG_* 结构化错误：构造与中文文案（renderer 展示）；格式同 download/errors.ts
 */
import type { StructuredError } from '@lumin/shared'

/** 磁力功能错误码全集（plan §4.87） */
export const MAGNET_ERROR_CODES = [
  'MAG_INVALID_URI',
  'MAG_METADATA_TIMEOUT',
  'MAG_NO_PEERS',
  'MAG_ENGINE_MISSING',
  'MAG_STREAM_ERROR'
] as const

export type MagnetErrorCode = (typeof MAGNET_ERROR_CODES)[number]

/** 错误码 → 中文文案（renderer 展示） */
const MESSAGES: Record<MagnetErrorCode, string> = {
  MAG_INVALID_URI: '磁力链接格式不正确，请检查后重试',
  MAG_METADATA_TIMEOUT: '获取资源元数据超时，请稍后重试',
  MAG_NO_PEERS: '未能连接到任何资源节点，请检查网络后重试',
  MAG_ENGINE_MISSING: '磁力引擎加载失败，请重启应用后重试',
  MAG_STREAM_ERROR: '传输中断，请查看详情或稍后重试'
}

/**
 * 构造结构化错误（detail 缺省时不带字段）
 * @param code 磁力错误码
 * @param detail 可选技术细节（引擎异常尾行等）
 */
export function magnetError(code: MagnetErrorCode, detail?: string): StructuredError {
  const message = MESSAGES[code]
  return detail === undefined || detail === '' ? { code, message } : { code, message, detail }
}
