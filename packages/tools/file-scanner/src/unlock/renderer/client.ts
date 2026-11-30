/**
 * @file client.ts 占用查询页签 renderer 类型化 invoke 封装（M86，通道加 `unlock-` 前缀）
 * @author cuilanchao
 * @date 2026-11-30
 * @description unlock-query / unlock-kill 两同步通道封装，类型来自 schema.ts。
 *              入参先过 zod：既做前置校验，也把 Vue 响应式 Proxy 还原为纯对象（否则 IPC 结构化克隆报错）。
 */
import {
  killPayloadSchema,
  queryPayloadSchema,
  type KillPayload,
  type KillResult,
  type QueryPayload,
  type QueryResult
} from '../schema'

/** 查询占用进程（同步短任务，实测 <100ms，不走三段式） */
export function queryUnlock(payload: QueryPayload): Promise<QueryResult> {
  return window.lumin.invoke('file-scanner:unlock-query', queryPayloadSchema.parse(payload))
}

/** 结束占用进程（逐项确认后调用，spec §9.2 L2） */
export function killUnlock(payload: KillPayload): Promise<KillResult> {
  return window.lumin.invoke('file-scanner:unlock-kill', killPayloadSchema.parse(payload))
}
