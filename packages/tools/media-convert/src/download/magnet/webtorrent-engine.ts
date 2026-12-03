/**
 * @file 磁力引擎 α 实现：WebTorrent 3.0.21（Q86/M87 方案 §5.1 M-E；M1 PoC 锁定，报告 magnet-poc-report-2026-12-03）
 * @author cuilanchao
 * @date 2026-12-03
 * @description 惰性动态 import（webtorrent 为 ESM+顶层 await，主进程 CJS 产物不能同步 require，
 *              且避免启动期加载 node-datachannel 原生模块）；进程内共享单例 client；
 *              配置锁定 utp:false（M1 实测 utp-native 连接重置抛未处理错误崩进程）。
 *              错误映射：add 抛出→MAG_INVALID_URI / ready 超时→MAG_METADATA_TIMEOUT /
 *              ready 前 error→MAG_NO_PEERS / 下载阶段 error→MAG_STREAM_ERROR。
 *              M3（方案 §4.6 D3/D4，D3a 修订 2026-12-03）：managed 引用计数——同 infoHash 的
 *              probe/start/play 复用单 torrent（规避重复 add 自毁）；一律 deselect:true 创建
 *              （probe 不意外下载），start/stream 在 ready 后补全选（webtorrent 原生流式语义 =
 *              全量低优先级 + 读取范围 critical 提权，无后台回填则起播/seek 超阈）；settlePhase
 *              等 ready/done 并对已就绪/已完成短路（加入既有会话不挂死）；openStream 返回按偏移
 *              读取句柄供 lumin-media://magnet/ 出流。
 */
// eslint-disable-next-line @typescript-eslint/triple-slash-reference -- 库无内置类型：ambient d.ts 需三斜线拉入各消费方程序（apps/desktop typecheck 可见）
/// <reference path="./webtorrent.d.ts" />
import type {
  MagnetEngine,
  MagnetMetadata,
  MagnetProbeOptions,
  MagnetProgress,
  MagnetStartOptions,
  MagnetStartOutcome,
  MagnetStreamHandle,
  MagnetStreamOptions
} from './engine'
import { magnetError } from './errors'
import { parseMagnet } from './parse'

type WebTorrentModule = typeof import('webtorrent')
type WebTorrentClient = import('webtorrent').WebTorrentClient
type WebTorrentTorrent = import('webtorrent').WebTorrentTorrent

/** 下载阶段进度采样间隔（任务桥另有 2Hz 节流契约，见 magnet/node.ts） */
const PROGRESS_POLL_MS = 500

/** 单阶段等待结果 */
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

// —— M3 引用计数注册表（方案 §4.6 D3/D3b：同 infoHash 复用单 torrent，归零 linger 后销毁） ——

/** 会话角色（决定释放时的全选撤销账目） */
type MagnetRole = 'probe' | 'download' | 'stream'

/** linger 默认时长（D3b：归零后保留 torrent，复用已发现 peers，免下次 add 重新发现） */
const DEFAULT_LINGER_MS = 60_000

interface TorrentEntry {
  torrent: WebTorrentTorrent
  /** 活跃会话总数（归零 → linger 到期 destroy + 移出注册表） */
  totalRefs: number
  /** 活跃下载任务数（download/stream；归零 → 撤销全选，仅剩 probe 等只读会话） */
  downloadRefs: number
  /** 是否已补齐全量下载选择（start 或 stream 在 ready 后调用） */
  fullSelection: boolean
  /** 归零后的 linger destroy 定时器（期间新 acquire 复用并取消） */
  destroyTimer: ReturnType<typeof setTimeout> | null
}

/** key = parseMagnet 归一 infoHash（单线程下 check→add 无交错，Map 即事实源） */
const managed = new Map<string, TorrentEntry>()

/** acquire 产物：torrent + 角色化释放（幂等） */
interface AcquiredTorrent {
  infoHash: string
  torrent: WebTorrentTorrent
  /** 补齐全量下载选择（start/stream 在 ready 后调用；幂等） */
  ensureFullSelection: () => void
  /** 释放本次会话（幂等，once 保护） */
  release: () => void
}

/**
 * 取得 torrent 会话（创建或复用）。
 * 创建一律 deselect:true——probe 不产生意外下载，start/stream 显式补全选（D3a：stream 计入
 * downloadRefs，释放时对称撤全选）；归零后 linger 延迟 destroy（D3b：复用已发现 peers）
 * @param uri 磁力链接（调用方已过 parseMagnet 校验，此处再判一层防引擎直调）
 * @param role 会话角色
 * @param downloadDir 创建时的落盘目录（复用已有 entry 时以先创建者为准）
 * @param lingerMs 归零后保留时长（<=0 立即销毁，单测注入）
 */
async function acquire(
  uri: string,
  role: MagnetRole,
  downloadDir: string | undefined,
  lingerMs: number
): Promise<AcquiredTorrent> {
  const parsed = parseMagnet(uri)
  if (parsed === null) throw magnetError('MAG_INVALID_URI')
  // 引用计数 key：v1/v2 至少其一（parseMagnet 对两者皆空已返回 null，此处为类型收窄）
  const infoHashKey = parsed.infoHash ?? parsed.infoHashV2
  if (infoHashKey === null) throw magnetError('MAG_INVALID_URI')
  const client = await getClient()
  let entry = managed.get(infoHashKey)
  if (entry === undefined) {
    let torrent: WebTorrentTorrent
    try {
      torrent = client.add(uri, {
        deselect: true,
        ...(downloadDir !== undefined ? { path: downloadDir } : {})
      })
    } catch (err) {
      throw magnetError('MAG_INVALID_URI', err instanceof Error ? err.message : undefined)
    }
    entry = { torrent, totalRefs: 0, downloadRefs: 0, fullSelection: false, destroyTimer: null }
    managed.set(infoHashKey, entry)
  } else if (entry.destroyTimer !== null) {
    // linger 期间复用：取消挂起的 destroy（D3b）
    clearTimeout(entry.destroyTimer)
    entry.destroyTimer = null
  }
  const target = entry
  target.totalRefs += 1
  // D3a：stream 同样计入下载账目（play 会话需全量低优先级回填，否则起播/seek 超阈）
  if (role === 'download' || role === 'stream') target.downloadRefs += 1

  let released = false
  const release = (): void => {
    if (released) return
    released = true
    if (role === 'download' || role === 'stream') {
      target.downloadRefs -= 1
      if (target.downloadRefs === 0 && target.fullSelection) {
        target.fullSelection = false
        const last = target.torrent.pieces.length - 1
        if (last >= 0) target.torrent.deselect(0, last)
      }
    }
    target.totalRefs -= 1
    if (target.totalRefs <= 0) {
      if (lingerMs <= 0) {
        managed.delete(infoHashKey)
        target.torrent.destroy()
      } else if (target.destroyTimer === null) {
        // D3b：延迟 destroy，期间新 acquire 复用（peers/wire 保活，起播免重新发现）
        target.destroyTimer = setTimeout(() => {
          if (target.totalRefs <= 0 && managed.get(infoHashKey) === target) {
            managed.delete(infoHashKey)
            target.torrent.destroy()
          }
        }, lingerMs)
      }
    }
  }

  return {
    infoHash: infoHashKey,
    torrent: target.torrent,
    ensureFullSelection: (): void => {
      if (target.fullSelection) return
      const last = target.torrent.pieces.length - 1
      if (last < 0) return
      target.torrent.select(0, last)
      target.fullSelection = true
    },
    release
  }
}

/**
 * 等待单阶段终态：ready/done 事件（含已就绪短路）/ 取消信号 / error / ready 超时
 * @param torrent 目标 torrent
 * @param phase ready（metadata+store 就绪，带超时）或 download（全部完成，无超时）
 * @param options 超时与取消信号
 */
function settlePhase(
  torrent: WebTorrentTorrent,
  phase: 'ready' | 'download',
  options: Pick<MagnetProbeOptions, 'timeoutMs'> & { signal: AbortSignal }
): Promise<PhaseOutcome> {
  return new Promise<PhaseOutcome>((resolve, reject) => {
    const doneEvent = phase === 'ready' ? 'ready' : 'done'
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
        phase === 'ready'
          ? magnetError('MAG_NO_PEERS', detail)
          : magnetError('MAG_STREAM_ERROR', detail)
      )
    }
    function onAbort(): void {
      finish('aborted')
    }

    if (phase === 'ready') {
      timer = setTimeout(() => fail(magnetError('MAG_METADATA_TIMEOUT')), options.timeoutMs)
    }
    if (options.signal.aborted) {
      finish('aborted')
      return
    }
    // 已就绪/已完成短路：加入进行中的会话时事件早已错过，监听会挂死（方案 §4.6 D4）
    if (phase === 'ready' ? torrent.ready : torrent.done) {
      finish('done')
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

/** 引擎工厂可选参数（D3b：lingerMs 注入，生产缺省 60s，单测传 0 归零即销毁） */
export interface WebTorrentEngineOptions {
  lingerMs?: number
}

/** 以已中止信号直接 add 会照常入列——先短路，避免创建无用 torrent */
function createEngine(options?: WebTorrentEngineOptions): MagnetEngine {
  const lingerMs = options?.lingerMs ?? DEFAULT_LINGER_MS
  return {
    async probe(uri: string, options: MagnetProbeOptions): Promise<MagnetMetadata> {
      const { torrent, release } = await acquire(uri, 'probe', undefined, lingerMs)
      // probe 无用户取消语义：用一次性 signal 仅复用 settlePhase 的超时/error 通道
      const controller = new AbortController()
      try {
        await settlePhase(torrent, 'ready', { ...options, signal: controller.signal })
        return projectMetadata(torrent)
      } finally {
        release()
      }
    },

    async start(uri: string, options: MagnetStartOptions): Promise<MagnetStartOutcome> {
      if (options.signal.aborted) return { infoHash: '', completed: false }
      const { torrent, ensureFullSelection, release } = await acquire(
        uri,
        'download',
        options.downloadDir,
        lingerMs
      )
      // 常驻兜底 error 监听：阶段间隙的 error 不至于触发 EventEmitter 未处理崩溃
      const swallowError = (): void => undefined
      torrent.on('error', swallowError)
      let pollTimer: ReturnType<typeof setInterval> | null = null
      try {
        const readyPhase = await settlePhase(torrent, 'ready', options)
        if (readyPhase === 'aborted') return { infoHash: torrent.infoHash, completed: false }
        ensureFullSelection()
        options.handlers.onMetadata(projectMetadata(torrent))
        pollTimer = setInterval(
          () => options.handlers.onProgress(projectProgress(torrent)),
          PROGRESS_POLL_MS
        )
        const downloadPhase = await settlePhase(torrent, 'download', options)
        return { infoHash: torrent.infoHash, completed: downloadPhase === 'done' }
      } finally {
        if (pollTimer !== null) clearInterval(pollTimer)
        torrent.removeListener('error', swallowError)
        release()
      }
    },

    async openStream(uri: string, options: MagnetStreamOptions): Promise<MagnetStreamHandle> {
      const { infoHash, torrent, ensureFullSelection, release } = await acquire(
        uri,
        'stream',
        options.downloadDir,
        lingerMs
      )
      // 一次性 signal：会话无用户取消语义，仅复用 settlePhase 超时/error 通道（probe 同款）
      const controller = new AbortController()
      let handed = false
      try {
        await settlePhase(torrent, 'ready', {
          timeoutMs: options.timeoutMs,
          signal: controller.signal
        })
        // D3a：play 会话 ready 后补全量低优先级选择（读取范围经 FileIterator critical 提权）
        ensureFullSelection()
        const file = torrent.files[options.fileIndex]
        if (file === undefined || file.length <= 0) {
          throw magnetError('MAG_STREAM_ERROR', `文件下标越界：${options.fileIndex}`)
        }
        handed = true
        return {
          infoHash,
          name: file.name,
          path: file.path,
          length: file.length,
          type: file.type,
          createStream: (start, end) => file.stream({ start, end }),
          release
        }
      } finally {
        if (!handed) release()
      }
    }
  }
}

/**
 * 工厂（node.ts 注入点；每次调用返回共享 client + 引用计数注册表上的会话视图）。
 * 参数签名比 MagnetEngineFactory 多一个可选 options——按值兼容可直接注入 deps.engineFactory
 */
export const createWebTorrentEngine: (options?: WebTorrentEngineOptions) => MagnetEngine =
  createEngine
