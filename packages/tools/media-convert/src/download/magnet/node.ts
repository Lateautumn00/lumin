/**
 * @file 磁力功能主进程注册（Q86/M87 方案 §5.1 M-D：三段式任务桥）
 * @author cuilanchao
 * @date 2026-12-03
 * @description `magnet-probe`（sync，30s metadata 超时）与 `magnet-start`（task，进度 2Hz 节流、
 *              取消 = signal → 引擎释放 torrent，队列统一终态 CANCELLED）。
 *              通道经根 node.ts 裸 action 注册为 `media-convert:magnet-*`（不加 download- 前缀，
 *              与方案 §4.87 契约一致）；deps 可注入便于单测（download/node.ts 同口径）。
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tail } from '@lumin/node-kit'
import { isStructuredError } from '@lumin/shared'
import type { MainPluginContext, RegisterMain } from '@lumin/plugin-api'
import { parseMagnet } from './parse'
import { magnetError } from './errors'
import {
  magnetProbePayloadSchema,
  magnetProbeResultSchema,
  magnetStartPayloadSchema,
  magnetStartResultSchema,
  type MagnetStartPayload,
  type MagnetStartResult
} from './schema'
import type { MagnetEngineFactory, MagnetProgress } from './engine'
import { createWebTorrentEngine } from './webtorrent-engine'

/** metadata 获取超时（方案 §6 M1/G1 同口径：30s） */
export const METADATA_TIMEOUT_MS = 30_000

/** 进度事件节流间隔（≤2Hz，方案 §6 M3 验收） */
export const PROGRESS_THROTTLE_MS = 500

/** 可注入依赖（单测传假引擎） */
export interface MagnetDeps {
  /** 引擎工厂（默认 WebTorrent α 实现） */
  engineFactory: MagnetEngineFactory
  /** 当前时间戳（毫秒），单测固定 */
  now: () => number
}

/** 字节/秒 → 人类可读速率（KB/s、MB/s，保留一位小数） */
function formatSpeed(bytesPerSecond: number): string {
  if (bytesPerSecond >= 1024 * 1024) return `${(bytesPerSecond / 1024 / 1024).toFixed(1)} MB/s`
  if (bytesPerSecond >= 1024) return `${(bytesPerSecond / 1024).toFixed(1)} KB/s`
  return `${Math.round(bytesPerSecond)} B/s`
}

/**
 * 注册磁力通道（根 ctx 裸 action → `media-convert:magnet-*`；可注入 deps 供测试）
 * @param ctx 主进程插件上下文
 * @param deps 可注入依赖
 */
export function registerMagnetWith(ctx: MainPluginContext, deps: MagnetDeps): void {
  // —— magnet-probe（sync）：解析校验 → 拉元数据（30s 超时）→ 立即释放，不产生下载 ——
  ctx.registerIpc('magnet-probe', async ({ payload }) => {
    const parsed = magnetProbePayloadSchema.safeParse(payload)
    if (!parsed.success) throw magnetError('MAG_INVALID_URI')
    if (parseMagnet(parsed.data.uri) === null) throw magnetError('MAG_INVALID_URI')
    const metadata = await deps
      .engineFactory()
      .probe(parsed.data.uri, { timeoutMs: METADATA_TIMEOUT_MS })
    return magnetProbeResultSchema.parse(metadata)
  })

  // —— magnet-start（task）：三段式长任务，metadata → 下载进度 → done；取消 = signal ——
  ctx.registerTask<MagnetStartPayload, MagnetStartResult>('magnet-start', async (taskCtx) => {
    const parsed = magnetStartPayloadSchema.safeParse(taskCtx.payload)
    if (!parsed.success) throw magnetError('MAG_INVALID_URI')
    if (parseMagnet(parsed.data.uri) === null) throw magnetError('MAG_INVALID_URI')
    const downloadDir = parsed.data.downloadDir ?? join(ctx.paths.userData, 'magnet')
    try {
      mkdirSync(downloadDir, { recursive: true })
    } catch (err) {
      // 方案 §4.87 固定 5 错误码，目录不可写并入 MAG_STREAM_ERROR（detail 带 errno）
      throw magnetError('MAG_STREAM_ERROR', err instanceof Error ? err.message : String(err))
    }

    const engine = deps.engineFactory()
    let lastEmitAt = 0
    let metadataInfoHash = ''
    try {
      const outcome = await engine.start(parsed.data.uri, {
        downloadDir,
        timeoutMs: METADATA_TIMEOUT_MS,
        signal: taskCtx.signal,
        handlers: {
          onMetadata: (metadata) => {
            metadataInfoHash = metadata.infoHash
            taskCtx.emit({
              kind: 'progress',
              current: 0,
              total: 100,
              stage: 'metadata',
              message: `${metadata.name} · ${metadata.files.length} 个文件`
            })
          },
          onProgress: (progress: MagnetProgress) => {
            const now = deps.now()
            if (now - lastEmitAt < PROGRESS_THROTTLE_MS) return
            lastEmitAt = now
            taskCtx.emit({
              kind: 'progress',
              current: Math.round(progress.progress * 100),
              total: 100,
              stage: 'download',
              message: `已下载 ${(progress.downloadedBytes / 1024 / 1024).toFixed(1)}MB / ${(progress.totalLength / 1024 / 1024).toFixed(1)}MB · ${formatSpeed(progress.speedBps)} · ${progress.peers} 个节点`
            })
          }
        }
      })
      // 取消：占位返回，队列对 abort 的 handler 统一终态 CANCELLED（task-queue 兜底）
      if (taskCtx.signal.aborted || !outcome.completed) {
        return { infoHash: outcome.infoHash || metadataInfoHash, outputPath: '' }
      }
      taskCtx.emit({ kind: 'progress', current: 100, total: 100, stage: 'finish', message: '' })
      return magnetStartResultSchema.parse({
        infoHash: outcome.infoHash,
        outputPath: downloadDir
      })
    } catch (err) {
      // 兜底：非结构化异常包 MAG_STREAM_ERROR；结构化错误原样透传
      if (isStructuredError(err)) throw err
      if (err instanceof Error) throw magnetError('MAG_STREAM_ERROR', tail(err.message))
      throw err
    }
  })

  ctx.log.info('media-convert magnet registered')
}

/** 生产注册入口（根 node.ts 调用；测试用 registerMagnetWith 注入假引擎） */
export const registerMain: RegisterMain = (ctx) =>
  registerMagnetWith(ctx, { engineFactory: createWebTorrentEngine, now: () => Date.now() })
