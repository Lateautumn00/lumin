/**
 * @file 占用查询纯函数（renderer / 主进程共用，单一真相源）
 * @author cuilanchao
 * @date 2026-11-30
 * @description 本地路径判定、进程类型中文映射、结果规整与结束进程拒绝矩阵（spec §9.2/§9.4）
 */
import type { RmProcess } from './schema'

/**
 * 是否本地固定盘绝对路径：拒绝 UNC（`\\server`）、`\\?\` 扩展前缀与相对/盘符相对路径
 * @param target 待判定路径
 */
export function isLocalAbsolutePath(target: string): boolean {
  if (target.startsWith('\\')) return false
  return /^[a-zA-Z]:[\\/]/.test(target)
}

/**
 * RM `dwAppType` → 中文（0 未知 / 1 主窗口 / 2 服务 / 3 控制台，越界回退未知）
 * @param appType RM 返回的进程类型码
 */
export function appTypeLabel(appType: number): string {
  switch (appType) {
    case 1:
      return '主窗口'
    case 2:
      return '服务'
    case 3:
      return '控制台'
    default:
      return '未知'
  }
}

/**
 * 应用名展示（空名回退 `进程 (PID)`，spec §9.2 结果表）
 * @param process 占用进程行
 */
export function displayProcessName(process: Pick<RmProcess, 'name' | 'pid'>): string {
  return process.name.trim() === '' ? `进程 (${process.pid})` : process.name
}

/**
 * 结果规整：PID 去重（保留首次出现）+ 按 PID 升序（spec §9.2）
 * @param rows Restart Manager 返回的原始行
 */
export function normalizeProcesses(rows: readonly RmProcess[]): RmProcess[] {
  const seen = new Set<number>()
  const result: RmProcess[] = []
  for (const row of rows) {
    if (seen.has(row.pid)) continue
    seen.add(row.pid)
    result.push(row)
  }
  return result.sort((left, right) => left.pid - right.pid)
}

/** 结束进程拒绝原因（spec §9.2 L2 执行） */
export type KillForbiddenReason = 'invalid' | 'system' | 'own' | 'parent' | 'session0'

/**
 * 结束进程拒绝矩阵：PID 非法 / 系统关键进程（0–4）/ 本应用自身 / 父进程 / 会话 0 进程
 * @param pid 目标 PID
 * @param ownPid 本应用进程 PID
 * @param parentPid 本应用父进程 PID
 * @param sessionOf 读取进程会话号的回调（前面判定通过才调用；非 0 放行）
 * @returns 拒绝原因；允许结束返回 null
 */
export function killForbiddenReason(
  pid: number,
  ownPid: number,
  parentPid: number,
  sessionOf: (target: number) => number
): KillForbiddenReason | null {
  if (pid <= 0) return 'invalid'
  if (pid < 5) return 'system'
  if (pid === ownPid) return 'own'
  if (pid === parentPid) return 'parent'
  return sessionOf(pid) === 0 ? 'session0' : null
}
