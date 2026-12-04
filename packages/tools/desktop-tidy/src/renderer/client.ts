/**
 * @file renderer 类型化 invoke 封装（AGENTS §6：只经 window.lumin 白名单 bridge）
 * @author cuilanchao
 * @date 2026-12-04
 * @description desktop-tidy 六通道的强类型客户端（契约与 schema.ts 同源）
 */
import type { LuminBridge } from '@lumin/plugin-api'
import type { ConfigResult, MoveTaskResult, PlanPayload, PlanResult, ScanResult } from '../schema'

/** 工具通道前缀 */
const CHANNEL = 'desktop-tidy'

/**
 * payload 转纯 JSON 结构
 * @description Vue ref/reactive 包装后的 Proxy 无法过 Electron IPC 结构化克隆
 * （DataCloneError: An object could not be cloned），带 payload 的 invoke 统一收口
 * @param value 待转换值（本工具 payload 均为 JSON 安全类型）
 * @returns 深拷贝后的纯 JSON 结构
 */
function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

/** invoke 白名单 bridge（LuminBridge 类型化，见 plugin-api/bridge.ts） */
declare global {
  interface Window {
    lumin: LuminBridge
  }
}

/** 扫描桌面根目录 */
export function scan(): Promise<ScanResult> {
  return window.lumin.invoke(`${CHANNEL}:scan`)
}

/** 按当前选项生成移动计划 */
export function plan(payload: PlanPayload): Promise<PlanResult> {
  return window.lumin.invoke(`${CHANNEL}:plan`, plain(payload))
}

/** 提交整理任务（返回 taskId，进度经 onTaskEvent 订阅） */
export function execute(payload: PlanResult['moves']): Promise<{ taskId: string }> {
  return window.lumin.invoke(`${CHANNEL}:execute`, plain({ moves: payload }))
}

/** 提交撤销任务 */
export function undo(): Promise<{ taskId: string }> {
  return window.lumin.invoke(`${CHANNEL}:undo`)
}

/** 读取选项与撤销日志状态 */
export function config(): Promise<ConfigResult> {
  return window.lumin.invoke(`${CHANNEL}:config`)
}

/** 保存选项 */
export function setConfig(
  payload: Omit<ConfigResult, 'hasJournal'>
): Promise<Record<string, never>> {
  return window.lumin.invoke(`${CHANNEL}:set-config`, plain(payload))
}

/** 订阅任务事件（progress/done/error） */
export function onTaskEvent(
  cb: (event: { taskId?: string; [k: string]: unknown }) => void
): () => void {
  return window.lumin.onTaskEvent(cb as Parameters<typeof window.lumin.onTaskEvent>[0])
}

/** 取消任务（壳通用通道 lumin:task:cancel，先订阅后提交的顺序见 ToolView） */
export function cancel(taskId: string): Promise<void> {
  return window.lumin.invoke('lumin:task:cancel', { taskId })
}

/** 在资源管理器中打开桌面（复用壳通道） */
export function revealPath(path: string): Promise<void> {
  return window.lumin.revealPath(path)
}

export type { ConfigResult, MoveTaskResult, PlanPayload, PlanResult, ScanResult }
