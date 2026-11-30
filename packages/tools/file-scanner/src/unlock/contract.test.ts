/**
 * @file contract.test.ts 纯函数单测（路径判定 / 类型映射 / 结果规整 / 拒绝矩阵，spec §9.2）
 * @author cuilanchao
 * @date 2026-11-30
 */
import { describe, expect, it, vi } from 'vitest'
import {
  appTypeLabel,
  displayProcessName,
  isLocalAbsolutePath,
  killForbiddenReason,
  normalizeProcesses
} from './contract'
import type { RmProcess } from './schema'

function row(pid: number, name = '', appType = 1): RmProcess {
  return { pid, name, appType, restartable: true }
}

describe('isLocalAbsolutePath', () => {
  it('放行本地固定盘绝对路径（反斜杠与正斜杠均接受）', () => {
    expect(isLocalAbsolutePath('C:\\文件.txt')).toBe(true)
    expect(isLocalAbsolutePath('D:/目录/子')).toBe(true)
    expect(isLocalAbsolutePath('e:\\')).toBe(true)
  })

  it('拒绝 UNC 与 \\\\?\\ 扩展前缀', () => {
    expect(isLocalAbsolutePath('\\\\server\\share\\f.txt')).toBe(false)
    expect(isLocalAbsolutePath('\\\\?\\C:\\文件.txt')).toBe(false)
    expect(isLocalAbsolutePath('//server/share')).toBe(false)
  })

  it('拒绝相对路径与盘符相对路径', () => {
    expect(isLocalAbsolutePath('C:文件.txt')).toBe(false)
    expect(isLocalAbsolutePath('相对\\路径.txt')).toBe(false)
    expect(isLocalAbsolutePath('/etc/passwd')).toBe(false)
    expect(isLocalAbsolutePath('')).toBe(false)
  })
})

describe('appTypeLabel', () => {
  it('RM_APP_TYPE 中文映射，越界回退未知', () => {
    expect(appTypeLabel(0)).toBe('未知')
    expect(appTypeLabel(1)).toBe('主窗口')
    expect(appTypeLabel(2)).toBe('服务')
    expect(appTypeLabel(3)).toBe('控制台')
    expect(appTypeLabel(9)).toBe('未知')
    expect(appTypeLabel(-1)).toBe('未知')
  })
})

describe('displayProcessName', () => {
  it('应用名原样展示', () => {
    expect(displayProcessName(row(100, '记事本'))).toBe('记事本')
  })

  it('空名（含纯空白）回退 进程 (PID)', () => {
    expect(displayProcessName(row(100, ''))).toBe('进程 (100)')
    expect(displayProcessName(row(200, '   '))).toBe('进程 (200)')
  })
})

describe('normalizeProcesses', () => {
  it('按 PID 升序 + PID 去重（保留首次出现）', () => {
    const input = [row(300, 'c'), row(100, 'a-first'), row(100, 'a-second'), row(200, 'b')]
    expect(normalizeProcesses(input)).toEqual([
      row(100, 'a-first'),
      row(200, 'b'),
      row(300, 'c')
    ])
  })

  it('空输入返回空数组', () => {
    expect(normalizeProcesses([])).toEqual([])
  })
})

describe('killForbiddenReason', () => {
  const own = 5000
  const parent = 4000

  it('PID ≤ 0 → invalid（不回调 sessionOf）', () => {
    const sessionOf = vi.fn(() => 1)
    expect(killForbiddenReason(0, own, parent, sessionOf)).toBe('invalid')
    expect(killForbiddenReason(-5, own, parent, sessionOf)).toBe('invalid')
    expect(sessionOf).not.toHaveBeenCalled()
  })

  it('PID 0–4 → system', () => {
    const sessionOf = vi.fn(() => 1)
    expect(killForbiddenReason(1, own, parent, sessionOf)).toBe('system')
    expect(killForbiddenReason(4, own, parent, sessionOf)).toBe('system')
    expect(sessionOf).not.toHaveBeenCalled()
  })

  it('自身与父进程 → own / parent', () => {
    const sessionOf = vi.fn(() => 1)
    expect(killForbiddenReason(own, own, parent, sessionOf)).toBe('own')
    expect(killForbiddenReason(parent, own, parent, sessionOf)).toBe('parent')
    expect(sessionOf).not.toHaveBeenCalled()
  })

  it('会话 0（服务会话）→ session0；会话 ≥1 放行', () => {
    expect(killForbiddenReason(9000, own, parent, () => 0)).toBe('session0')
    expect(killForbiddenReason(9000, own, parent, () => 1)).toBeNull()
  })

  it('会话读取失败（-1）不拦截，交由 taskkill 报错', () => {
    expect(killForbiddenReason(9000, own, parent, () => -1)).toBeNull()
  })

  it('sessionOf 仅在前面判定通过后调用一次', () => {
    const sessionOf = vi.fn(() => 1)
    expect(killForbiddenReason(9000, own, parent, sessionOf)).toBeNull()
    expect(sessionOf).toHaveBeenCalledTimes(1)
    expect(sessionOf).toHaveBeenCalledWith(9000)
  })
})
