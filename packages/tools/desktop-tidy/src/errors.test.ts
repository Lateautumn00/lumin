/**
 * @file 错误模块单测（spec/desktop-tidy.md §5 错误码与重试判定）
 * @author cuilanchao
 * @date 2026-12-04
 * @description toolError 构造（含/不含 detail）、isRetryable、errorMessage、委托函数
 */
import { describe, expect, it } from 'vitest'
import {
  DESKTOP_TIDY_ERROR_CODES,
  errnoCode,
  errorMessage,
  isRetryable,
  isStructuredError,
  toolError
} from './errors'

describe('DESKTOP_TIDY 错误模块', () => {
  it('toolError 无 detail 时不带 detail 字段', () => {
    const err = toolError('DESK_PLAN_EMPTY')
    expect(err).toEqual({ code: 'DESK_PLAN_EMPTY', message: '没有可整理的文件' })
    expect('detail' in err).toBe(false)
  })

  it('toolError 有 detail 时携带', () => {
    const err = toolError('DESK_MOVE_FAILED', 'EACCES')
    expect(err.detail).toBe('EACCES')
    expect(isStructuredError(err)).toBe(true)
  })

  it('重试判定：路径/扫描/移动/撤销可重试，超限/计划空/参数/无日志不可', () => {
    expect(isRetryable('DESK_PATH_UNRESOLVED')).toBe(true)
    expect(isRetryable('DESK_SCAN_FAILED')).toBe(true)
    expect(isRetryable('DESK_MOVE_FAILED')).toBe(true)
    expect(isRetryable('DESK_UNDO_FAILED')).toBe(true)
    expect(isRetryable('DESK_TOO_MANY')).toBe(false)
    expect(isRetryable('DESK_PLAN_EMPTY')).toBe(false)
    expect(isRetryable('DESK_INVALID_MOVE')).toBe(false)
    expect(isRetryable('DESK_UNDO_UNAVAILABLE')).toBe(false)
    expect(isRetryable('UNKNOWN_CODE')).toBe(false)
  })

  it('errorMessage 已知码返回中文，未知码回退通用文案', () => {
    expect(errorMessage('DESK_TOO_MANY')).toContain('1,000')
    expect(errorMessage('NOT_A_CODE')).toBe('操作失败')
  })

  it('错误码表含 8 码且全 UPPER_SNAKE', () => {
    expect(DESKTOP_TIDY_ERROR_CODES).toHaveLength(8)
    for (const code of DESKTOP_TIDY_ERROR_CODES) {
      expect(code).toMatch(/^[A-Z][A-Z_]+$/)
    }
  })

  it('errnoCode 委托 shared（从 Error 取码）', () => {
    expect(errnoCode(new Error('x'))).toBe('')
    const withCode = Object.assign(new Error('denied'), { code: 'EACCES' })
    expect(errnoCode(withCode)).toBe('EACCES')
  })
})
