/**
 * @file errors.test.ts 错误码单测（文案、可重试判定、共享工具委托，spec §9.3）
 * @author cuilanchao
 * @date 2026-11-30
 */
import { describe, expect, it } from 'vitest'
import { errnoCode, errorMessage, isRetryable, isStructuredError, toolError, UNLOCK_ERROR_CODES } from './errors'

describe('unlock errors', () => {
  it('错误码全集与 spec §9.3 一致（7 个 FU_*）', () => {
    expect([...UNLOCK_ERROR_CODES]).toEqual([
      'FU_INVALID_PAYLOAD',
      'FU_PATH_UNSUPPORTED',
      'FU_PATH_NOT_FOUND',
      'FU_TOO_MANY_FILES',
      'FU_QUERY_FAILED',
      'FU_KILL_FAILED',
      'FU_KILL_FORBIDDEN'
    ])
  })

  it('toolError 构造结构化错误，detail 缺省不带字段', () => {
    expect(toolError('FU_KILL_FORBIDDEN')).toEqual({
      code: 'FU_KILL_FORBIDDEN',
      message: '不允许结束该进程（系统进程或本应用自身）'
    })
    expect(toolError('FU_QUERY_FAILED', 'RmGetList rc=5')).toEqual({
      code: 'FU_QUERY_FAILED',
      message: '查询失败（Restart Manager 调用异常）',
      detail: 'RmGetList rc=5'
    })
    // 空 detail 同样不带字段
    expect(toolError('FU_INVALID_PAYLOAD', '')).toEqual({
      code: 'FU_INVALID_PAYLOAD',
      message: '参数无效'
    })
  })

  it('可重试仅 PATH_NOT_FOUND / QUERY_FAILED / KILL_FAILED', () => {
    expect(isRetryable('FU_PATH_NOT_FOUND')).toBe(true)
    expect(isRetryable('FU_QUERY_FAILED')).toBe(true)
    expect(isRetryable('FU_KILL_FAILED')).toBe(true)
    expect(isRetryable('FU_INVALID_PAYLOAD')).toBe(false)
    expect(isRetryable('FU_PATH_UNSUPPORTED')).toBe(false)
    expect(isRetryable('FU_TOO_MANY_FILES')).toBe(false)
    expect(isRetryable('FU_KILL_FORBIDDEN')).toBe(false)
    expect(isRetryable('UNKNOWN_CODE')).toBe(false)
  })

  it('errorMessage 已知码回显中文，未知码回退通用文案', () => {
    expect(errorMessage('FU_TOO_MANY_FILES')).toBe('目录内文件超过 1,000 个，请缩小范围或直接选择文件')
    expect(errorMessage('NOT_A_CODE')).toBe('操作失败')
  })

  it('结构化错误判定与 errno 提取委托 @lumin/shared', () => {
    expect(isStructuredError({ code: 'FU_KILL_FAILED', message: 'x' })).toBe(true)
    expect(isStructuredError(new Error('boom'))).toBe(false)
    expect(errnoCode({ code: 'EACCES', message: 'denied' })).toBe('EACCES')
    expect(errnoCode(new Error('no code'))).toBe('')
  })
})
