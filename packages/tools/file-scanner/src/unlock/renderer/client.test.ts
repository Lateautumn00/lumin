/**
 * @file client.test.ts renderer invoke 封装单测（断言通道名与入参，spec §9.1）
 * @author cuilanchao
 * @date 2026-11-30
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { killUnlock, queryUnlock } from './client'

const invoke = vi.fn()

beforeEach(() => {
  invoke.mockReset()
  invoke.mockResolvedValue({ ok: true })
  vi.stubGlobal('window', { lumin: { invoke } })
})

describe('unlock client', () => {
  it('queryUnlock 走 file-scanner:unlock-query 并透传 payload', async () => {
    const outcome = {
      path: 'C:\\a.txt',
      kind: 'file' as const,
      scanned: 1,
      skipped: 0,
      processes: [],
      elapsedMs: 12
    }
    invoke.mockResolvedValue(outcome)
    await expect(queryUnlock({ path: 'C:\\a.txt' })).resolves.toEqual(outcome)
    expect(invoke).toHaveBeenCalledWith('file-scanner:unlock-query', { path: 'C:\\a.txt' })
  })

  it('killUnlock 走 file-scanner:unlock-kill', async () => {
    await expect(killUnlock({ pid: 42 })).resolves.toEqual({ ok: true })
    expect(invoke).toHaveBeenCalledWith('file-scanner:unlock-kill', { pid: 42 })
  })

  it('入参先过 zod：空路径 / 非整数 PID 直接抛出，不发 IPC', () => {
    expect(() => queryUnlock({ path: '' })).toThrow()
    expect(() => killUnlock({ pid: 1.5 })).toThrow()
    expect(invoke).not.toHaveBeenCalled()
  })
})
