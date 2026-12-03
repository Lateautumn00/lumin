/**
 * @file 磁力引擎 α 实现：WebTorrent 3.0.21（Q86/M87 方案 §5.1 M-E；M1 PoC 锁定，报告 magnet-poc-report-2026-12-03）
 * @author cuilanchao
 * @date 2026-12-03
 * @description 惰性动态 import（webtorrent 为 ESM+顶层 await，主进程 CJS 产物不能同步 require，
 *              且避免启动期加载 node-datachannel 原生模块）；进程内共享单例 client；
 *              配置锁定 utp:false（M1 实测 utp-native 连接重置抛未处理错误崩进程）。
 *              错误映射：add 抛出→MAG_INVALID_URI / metadata 超时→MAG_METADATA_TIMEOUT /
 *              metadata 阶段 error→MAG_NO_PEERS / 下载阶段 error→MAG_STREAM_ERROR。
 */
// eslint-disable-next-line @typescript-eslint/triple-slash-reference -- 库无内置类型：ambient d.ts 需三斜线拉入各消费方程序（apps/desktop typecheck 可见）
/// <reference path="./webtorrent.d.ts" />
import type {
  MagnetEngine,
  MagnetEngineFactory,
  MagnetMetadata,
  MagnetProbeOptions,
  MagnetProgress,
  MagnetStartOptions,
  MagnetStartOutcome
} from './engine'
import { magnetError } from './errors'

type WebTorrentModule = typeof import('webtorrent')
type WebTorrentClient = import('webtorrent').WebTorrentClient
type WebTorrentTorrent = import('webtorrent').WebTorrentTorrent

/** 下载阶段进度采样间隔（任务桥另有 2Hz 节流契约，见 magnet/node.ts） */
const PROGRESS_POLL_MS = 500

/** metadata 阶段等待结果 */
type PhaseOutcome = 'done' | 'aborted'

/** webtorrent 模块缓存（加载失败清空以便重试） */
let modulePromise: Promise<WebTorrentModule> | null = null

/** 惰性加载 webtorrent（失败 → MAG_ENGINE_MISSING，detail 带原始异常） */
function loadWebTorrent(): Promise<WebTorrentModule> {
  if (modulePromise === null) {
    modulePromise = import('webtorrent').catch((err: unknown) => {
      modulePromise = null
      throw magnetError('MAG_ENGINE_MISSING', err instanceof Error ? err.message : String(err))
    })
  }
  return modulePromise
}

/** 进程内共享 client 单例（失败清空以便重试） */
let clientPromise: Promise<WebTorrentClient> | null = null

/** 获取共享 client（配置锁定：DHT+tracker 开、纯 TCP、关本地发现与 NAT 映射） */
function getClient(): Promise<WebTorrentClient> {
  if (clientPromise === null) {
    clientPromise = loadWebTorrent()
      .then(
        (mod) =>
          new mod.default({
            dht: true,
            tracker: true,
            utp: false,
            lsd: false,
            natUpnp: false,
            natPmp: false
          })
      )
      .catch((err: unknown) => {
        clientPromise = null
        throw err
      })
  }
  return clientPromise
}

/**
 * 等待单阶段终态：done 事件 / 取消信号 / error / metadata 超时
 * @param torrent 目标 torrent
 * @param phase metadata（等待 metadata 事件，带超时）或 download（等待 done，无超时）
 * @param options 超时与取消信号
 */
function settlePhase(
  torrent: WebTorrentTorrent,
  phase: 'metadata' | 'download',
  options: Pick<MagnetProbeOptions, 'timeoutMs'> & { signal: AbortSignal }
): Promise<PhaseOutcome> {
  return new Promise<PhaseOutcome>((resolve, reject) => {
    const doneEvent = phase === 'metadata' ? 'metadata' : 'done'
    let timer: ReturnType<typeof setTimeout> | null = null

    const cleanup = (): void => {
      if (timer !== null) clearTimeout(timer)
      torrent.removeListener(doneEvent, onDone)
      torrent.removeListener('error', onError)
      options.signal.removeEventListener('abort', onAbort)
    }
    const finish = (outcome: PhaseOutcome): void => {
      cleanup()
      resolve(outcome)
    }
    const fail = (err: ReturnType<typeof magnetError>): void => {
      cleanup()
      reject(err)
    }
    function onDone(): void {
      finish('done')
    }
    function onError(err: Error): void {
      const detail = err instanceof Error ? err.message : String(err)
      fail(
        phase === 'metadata'
          ? magnetError('MAG_NO_PEERS', detail)
          : magnetError('MAG_STREAM_ERROR', detail)
      )
    }
    function onAbort(): void {
      finish('aborted')
    }

    if (phase === 'metadata') {
      timer = setTimeout(() => fail(magnetError('MAG_METADATA_TIMEOUT')), options.timeoutMs)
    }
    if (options.signal.aborted) {
      finish('aborted')
      return
    }
    torrent.once(doneEvent, onDone)
    torrent.once('error', onError)
    options.signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** metadata → 传输投影（schema 侧再做 zod 校验） */
function projectMetadata(torrent: WebTorrentTorrent): MagnetMetadata {
  return {
    infoHash: torrent.infoHash,
    name: torrent.name,
    totalLength: torrent.length,
    files: torrent.files.map((file) => ({ path: file.path, length: file.length, type: file.type }))
  }
}

/** torrent 快照 → 进度投影 */
function projectProgress(torrent: WebTorrentTorrent): MagnetProgress {
  return {
    downloadedBytes: torrent.downloaded,
    totalLength: torrent.length,
    speedBps: torrent.downloadSpeed,
    peers: torrent.numPeers,
    progress: torrent.progress
  }
}

/** 以已中止信号直接 add 会照常入列——先短路，避免创建无用 torrent */
function createEngine(): MagnetEngine {
  return {
    async probe(uri: string, options: MagnetProbeOptions): Promise<MagnetMetadata> {
      const client = await getClient()
      let torrent: WebTorrentTorrent
      try {
        torrent = client.add(uri)
      } catch (err) {
        throw magnetError('MAG_INVALID_URI', err instanceof Error ? err.message : undefined)
      }
      // probe 无用户取消语义：用一次性 signal 仅复用 settlePhase 的超时/error 通道
      const controller = new AbortController()
      try {
        await settlePhase(torrent, 'metadata', { ...options, signal: controller.signal })
        return projectMetadata(torrent)
      } finally {
        torrent.destroy()
      }
    },

    async start(uri: string, options: MagnetStartOptions): Promise<MagnetStartOutcome> {
      if (options.signal.aborted) return { infoHash: '', completed: false }
      const client = await getClient()
      let torrent: WebTorrentTorrent
      try {
        torrent = client.add(uri, { path: options.downloadDir })
      } catch (err) {
        throw magnetError('MAG_INVALID_URI', err instanceof Error ? err.message : undefined)
      }
      // 常驻兜底 error 监听：阶段间隙的 error 不至于触发 EventEmitter 未处理崩溃
      const swallowError = (): void => undefined
      torrent.on('error', swallowError)
      let pollTimer: ReturnType<typeof setInterval> | null = null
      const release = (): void => {
        if (pollTimer !== null) {
          clearInterval(pollTimer)
          pollTimer = null
        }
        torrent.removeListener('error', swallowError)
        torrent.destroy()
      }
      try {
        const metadataPhase = await settlePhase(torrent, 'metadata', options)
        if (metadataPhase === 'aborted') return { infoHash: torrent.infoHash, completed: false }
        options.handlers.onMetadata(projectMetadata(torrent))
        pollTimer = setInterval(
          () => options.handlers.onProgress(projectProgress(torrent)),
          PROGRESS_POLL_MS
        )
        const downloadPhase = await settlePhase(torrent, 'download', options)
        return { infoHash: torrent.infoHash, completed: downloadPhase === 'done' }
      } finally {
        release()
      }
    }
  }
}

/** 工厂（node.ts 注入点；每次调用返回共享 client 上的会话视图） */
export const createWebTorrentEngine: MagnetEngineFactory = createEngine
