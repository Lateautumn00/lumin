/**
 * @file 媒体工具箱 - 磁力功能 renderer 类型化 invoke 封装（AGENTS §6：renderer 只经 window.lumin 白名单 bridge）
 * @author cuilanchao
 * @date 2026-12-03
 * @description magnet-probe（sync）、magnet-start（三段式第一段返回 taskId）与 M3 播放会话
 *              magnet-play / magnet-release（sync）的 promise 封装，
 *              入参出参类型来自 download/magnet/schema.ts（Q86/M87 方案 §5.1 M-C）
 */
import type {
  MagnetPlayPayload,
  MagnetPlayResult,
  MagnetProbePayload,
  MagnetProbeResult,
  MagnetReleasePayload,
  MagnetReleaseResult,
  MagnetStartPayload
} from '../../download/magnet/schema'

/** 探测磁力资源元数据（30s 超时，失败以 MAG_* 结构化错误拒绝） */
export function probe(payload: MagnetProbePayload): Promise<MagnetProbeResult> {
  return window.lumin.invoke('media-convert:magnet-probe', payload)
}

/** 提交磁力下载长任务，立即返回 taskId（三段式第一段；progress/done/cancel 走通用任务事件） */
export function start(payload: MagnetStartPayload): Promise<{ taskId: string }> {
  return window.lumin.invoke('media-convert:magnet-start', payload)
}

/** 打开播放会话（sync）：返回 lumin-media://magnet/ 可播 URL + 会话 token（M3 路径 B） */
export function play(payload: MagnetPlayPayload): Promise<MagnetPlayResult> {
  return window.lumin.invoke('media-convert:magnet-play', payload)
}

/** 释放播放会话（sync 幂等）：未知 token → released:false，不抛错 */
export function release(payload: MagnetReleasePayload): Promise<MagnetReleaseResult> {
  return window.lumin.invoke('media-convert:magnet-release', payload)
}
