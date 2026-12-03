/**
 * @file 磁力通道 IPC schema（AGENTS §6：入参经 zod 校验后才进 handler；Q86/M87 方案 §5.1 M-D）
 * @author cuilanchao
 * @date 2026-12-03
 * @description `media-convert:magnet-probe`（sync）与 `media-convert:magnet-start`（task）的
 *              入参/出参契约；语义校验（Magnet URI 合法性）由 parseMagnet 在 handler 内完成。
 */
import { z } from 'zod'

/** 磁力链接入参（≤4096 防滥用；合法性由 parseMagnet 判定） */
export const magnetUriSchema = z.string().min(1).max(4096)

/** `media-convert:magnet-probe` 入参 */
export const magnetProbePayloadSchema = z.object({
  uri: magnetUriSchema
})
export type MagnetProbePayload = z.infer<typeof magnetProbePayloadSchema>

/** 文件条目（投影自引擎 MagnetFileInfo） */
export const magnetFileInfoSchema = z.object({
  path: z.string().min(1),
  length: z.number().int().positive(),
  type: z.string()
})
export type MagnetFileInfo = z.infer<typeof magnetFileInfoSchema>

/** probe 返回（metadata 投影：v1 40 hex 或 v2 64 hex） */
export const magnetProbeResultSchema = z.object({
  infoHash: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
  name: z.string().min(1),
  totalLength: z.number().int().nonnegative(),
  files: z.array(magnetFileInfoSchema).min(1)
})
export type MagnetProbeResult = z.infer<typeof magnetProbeResultSchema>

/** `media-convert:magnet-start` 入参（长任务提交；downloadDir 缺省 = userData/magnet） */
export const magnetStartPayloadSchema = z.object({
  uri: magnetUriSchema,
  downloadDir: z.string().min(1).optional()
})
export type MagnetStartPayload = z.infer<typeof magnetStartPayloadSchema>

/** start 完成 done result（outputPath = 下载根目录，M3 播放接入后再细化到具体文件） */
export const magnetStartResultSchema = z.object({
  infoHash: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
  outputPath: z.string().min(1)
})
export type MagnetStartResult = z.infer<typeof magnetStartResultSchema>
