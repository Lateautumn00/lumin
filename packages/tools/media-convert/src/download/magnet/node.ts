/**
 * @file 磁力功能主进程注册（Q86/M87 方案 §5.1 M-D：三段式任务桥）
 * @author cuilanchao
 * @date 2026-12-03
 * @description `magnet-probe`（sync，30s metadata 超时）、`magnet-start`（task，进度 2Hz 节流、
 *              取消 = signal → 引擎释放 torrent，队列统一终态 CANCELLED）与 M3 的
 *              `magnet-play` / `magnet-release`（sync 播放会话，出流经壳 lumin-media://magnet/）。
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
  magnetPlayPayloadSchema,
  magnetPlayResultSchema,
  magnetProbePayloadSchema,
  magnetProbeResultSchema,
  magnetReleasePayloadSchema,
  magnetReleaseResultSchema,
  magnetStartPayloadSchema,
  magnetStartResultSchema,
  type MagnetPlayPayload,
  type MagnetPlayResult,
  type MagnetReleasePayload,
  type MagnetReleaseResult,
  type MagnetStartPayload,
  type MagnetStartResult
} from './schema'
import type { MagnetEngineFactory, MagnetEngineOptions, MagnetProgress } from './engine'
import { createMagnetStream, MAGNET_MEDIA_HOST } from './stream'
import { createWebTorrentEngine } from './webtorrent-engine'

/** metadata 获取超时（方案 §6 M1/G1 同口径：30s） */
export const METADATA_TIMEOUT_MS = 30_000

/** 进度事件节流间隔（≤2Hz，方案 §6 M3 验收） */
export const PROGRESS_THROTTLE_MS = 500

/** 上传限速 settings 键（M4 D2：R8 定稿默认 100 KB/s，0 = 不限速；完整键 tools.media-convert.magnet.uploadLimit） */
export const UPLOAD_LIMIT_KEY = 'magnet.uploadLimit'

/** 上传限速缺省（KB/s，D2 R8 定稿） */
export const DEFAULT_UPLOAD_LIMIT_KBPS = 100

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
  /** 默认落盘目录（probe/start/play 三处共用） */
  const defaultDownloadDir = join(ctx.paths.userData, 'magnet')

  // —— M4 D2：上传限速（settings KB/s → 引擎字节/秒；0 = 不限速） ——
  let uploadLimitBps = DEFAULT_UPLOAD_LIMIT_KBPS * 1024
  const refreshUploadLimit = async (): Promise<void> => {
    const kbps = await ctx.settings
      .get<number>(UPLOAD_LIMIT_KEY, DEFAULT_UPLOAD_LIMIT_KBPS)
      .catch(() => DEFAULT_UPLOAD_LIMIT_KBPS)
    uploadLimitBps = Number.isFinite(kbps) && kbps > 0 ? Math.round(kbps * 1024) : 0
  }
  /** 引擎工厂（包装注入当前限速；probe/start/play 入口先 refresh 再调用） */
  const engineFactory = (options?: MagnetEngineOptions): ReturnType<MagnetEngineFactory> =>
    deps.engineFactory({ ...options, uploadLimitBps })

  // —— 播放会话注册表（M3 路径 B）：出流 resolver 经壳协议按 host='magnet' 分发 ——
  const stream = createMagnetStream({ engineFactory })
  ctx.registerMediaSource?.(MAGNET_MEDIA_HOST, stream.resolver)

  /** 下载/播放落盘目录落盘（start 与 play 共用默认目录；不可写 → MAG_STREAM_ERROR 带 errno） */
  const ensureDownloadDir = (downloadDir: string): void => {
    try {
      mkdirSync(downloadDir, { recursive: true })
    } catch (err) {
      // 方案 §4.87 固定 5 错误码，目录不可写并入 MAG_STREAM_ERROR（detail 带 errno）
      throw magnetError('MAG_STREAM_ERROR', err instanceof Error ? err.message : String(err))
    }
  }

  // —— magnet-probe（sync）：解析校验 → 拉元数据（30s 超时）→ 立即释放，不产生下载 ——
  ctx.registerIpc('magnet-probe', async ({ payload }) => {
    const parsed = magnetProbePayloadSchema.safeParse(payload)
    if (!parsed.success) throw magnetError('MAG_INVALID_URI')
    if (parseMagnet(parsed.data.uri) === null) throw magnetError('MAG_INVALID_URI')
    await refreshUploadLimit()
    // M4 D3.1：probe 也显式落盘目录（消除 webtorrent 隐式 cwd）
    ensureDownloadDir(defaultDownloadDir)
    const metadata = await engineFactory().probe(parsed.data.uri, {
      timeoutMs: METADATA_TIMEOUT_MS,
      downloadDir: defaultDownloadDir
    })
    return magnetProbeResultSchema.parse(metadata)
  })

  // —— magnet-start（task）：三段式长任务，metadata → 下载进度 → done；取消 = signal ——
  ctx.registerTask<MagnetStartPayload, MagnetStartResult>('magnet-start', async (taskCtx) => {
    const parsed = magnetStartPayloadSchema.safeParse(taskCtx.payload)
    if (!parsed.success) throw magnetError('MAG_INVALID_URI')
    if (parseMagnet(parsed.data.uri) === null) throw magnetError('MAG_INVALID_URI')
    const downloadDir = parsed.data.downloadDir ?? defaultDownloadDir
    ensureDownloadDir(downloadDir)
    await refreshUploadLimit()

    const engine = engineFactory()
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

  // —— magnet-play（sync）：打开播放会话 → lumin-media://magnet/<token> 可播 URL（M3） ——
  ctx.registerIpc<MagnetPlayPayload, MagnetPlayResult>('magnet-play', async ({ payload }) => {
    const parsed = magnetPlayPayloadSchema.safeParse(payload)
    if (!parsed.success) throw magnetError('MAG_INVALID_URI')
    if (parseMagnet(parsed.data.uri) === null) throw magnetError('MAG_INVALID_URI')
    await refreshUploadLimit()
    const downloadDir = defaultDownloadDir
    ensureDownloadDir(downloadDir)
    try {
      const opened = await stream.open({
        uri: parsed.data.uri,
        fileIndex: parsed.data.fileIndex,
        downloadDir,
        timeoutMs: METADATA_TIMEOUT_MS
      })
      return magnetPlayResultSchema.parse(opened)
    } catch (err) {
      // 兜底：非结构化异常包 MAG_STREAM_ERROR；结构化错误（MAG_*）原样透传
      if (isStructuredError(err)) throw err
      if (err instanceof Error) throw magnetError('MAG_STREAM_ERROR', tail(err.message))
      throw err
    }
  })

  // —— magnet-release（sync）：释放播放会话（幂等；未知 token → released:false，不抛错） ——
  ctx.registerIpc<MagnetReleasePayload, MagnetReleaseResult>(
    'magnet-release',
    async ({ payload }) => {
      const parsed = magnetReleasePayloadSchema.safeParse(payload)
      if (!parsed.success) return magnetReleaseResultSchema.parse({ released: false })
      return magnetReleaseResultSchema.parse({ released: stream.release(parsed.data.token) })
    }
  )

  ctx.log.info('media-convert magnet registered')
}

/** 生产注册入口（根 node.ts 调用；测试用 registerMagnetWith 注入假引擎） */
export const registerMain: RegisterMain = (ctx) =>
  registerMagnetWith(ctx, { engineFactory: createWebTorrentEngine, now: () => Date.now() })
