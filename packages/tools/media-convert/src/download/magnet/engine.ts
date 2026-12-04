/**
 * @file 磁力引擎抽象（Q86/M87 方案 §5.1 M-E：α=WebTorrent / β=Go sidecar 预留适配位）
 * @author cuilanchao
 * @date 2026-12-03
 * @description 与具体 BT 实现解耦的最小接口：probe 拉元数据、start 下载至完成。
 *              所有失败一律以 @lumin/shared 结构化错误（MAG_*）拒绝，便于任务桥直接透传。
 */

/** 单文件信息（投影自 torrent metadata） */
export interface MagnetFileInfo {
  /** torrent 内相对路径（含目录分隔） */
  path: string
  /** 字节数 */
  length: number
  /** MIME 类型（引擎按扩展名推断，未知为空串） */
  type: string
}

/** 资源元数据（metadata 获取完成后的投影） */
export interface MagnetMetadata {
  /** 归一化 infohash（v1 40 hex 或 v2 64 hex） */
  infoHash: string
  /** 资源名（torrent name） */
  name: string
  /** 全部文件总字节数 */
  totalLength: number
  /** 文件列表（引擎保序） */
  files: MagnetFileInfo[]
}

/** 下载进度快照（进度事件载荷） */
export interface MagnetProgress {
  /** 已下载字节数 */
  downloadedBytes: number
  /** 总字节数 */
  totalLength: number
  /** 当前下载速度（字节/秒） */
  speedBps: number
  /** 已连接 peer 数 */
  peers: number
  /** 完成度 0–1 */
  progress: number
}

/** start 任务回调 */
export interface MagnetStartHandlers {
  /** metadata 就绪（文件列表可展示） */
  onMetadata: (metadata: MagnetMetadata) => void
  /** 进度快照（引擎按自身节流节奏回调，任务桥再做 2Hz 节流） */
  onProgress: (progress: MagnetProgress) => void
}

/** probe 选项 */
export interface MagnetProbeOptions {
  /** metadata 获取超时（毫秒），超时以 MAG_METADATA_TIMEOUT 拒绝 */
  timeoutMs: number
  /** 落盘目录（M4 D3.1：probe 也显式落盘，消除 webtorrent 隐式 cwd；缺省 = 引擎默认路径） */
  downloadDir?: string
}

/** start 选项 */
export interface MagnetStartOptions extends MagnetProbeOptions {
  /** 下载根目录（引擎负责建目录） */
  downloadDir: string
  /** 任务取消信号（abort → 释放 torrent 并以 completed:false 履行） */
  signal: AbortSignal
  handlers: MagnetStartHandlers
}

/** start 履行结果（completed:false 表示被取消，任务队列统一终态 CANCELLED） */
export interface MagnetStartOutcome {
  infoHash: string
  completed: boolean
}

/** 打开播放会话选项（M3 路径 B，方案 §5.1 M-S） */
export interface MagnetStreamOptions {
  /** torrent 内文件下标（与 probe 返回 files 保序一致） */
  fileIndex: number
  /** 下载落盘目录（与 start 共用，边下边播产物持续写入） */
  downloadDir: string
  /** ready 等待超时（毫秒），超时 → MAG_METADATA_TIMEOUT */
  timeoutMs: number
}

/** 播放会话读取句柄（会话有效期内 torrent 不被销毁） */
export interface MagnetStreamHandle {
  infoHash: string
  /** 文件名（展示用） */
  name: string
  /** torrent 内相对路径 */
  path: string
  /** 字节数（>0，协议 Content-Length 口径） */
  length: number
  /** MIME（引擎按扩展名推断，未知为 application/octet-stream） */
  type: string
  /** 文件内字节闭区间读取；未下载区段按 piece 阻塞等待（webtorrent FileIterator 语义） */
  createStream(start: number, end: number): ReadableStream<Uint8Array>
  /** 释放会话（幂等；引用归零销毁 torrent） */
  release(): void
}

/** 引擎实例（一次 probe/start 的会话视角；实现内部可共享底层 client） */
export interface MagnetEngine {
  /** 获取元数据后即释放（不产生下载） */
  probe(uri: string, options: MagnetProbeOptions): Promise<MagnetMetadata>
  /** 下载至 done；abort 后释放 torrent 并 resolve completed:false */
  start(uri: string, options: MagnetStartOptions): Promise<MagnetStartOutcome>
  /** 打开播放会话：确保 torrent ready 并返回按偏移读取句柄 */
  openStream(uri: string, options: MagnetStreamOptions): Promise<MagnetStreamHandle>
}

/** 引擎工厂可选参数（M4：D2 上传限速注入 / D3b linger / D3.3 用后清理回调） */
export interface MagnetEngineOptions {
  /** 引用归零后 linger 保留时长（毫秒；<=0 立即销毁，单测注入；生产缺省 60s，D3b） */
  lingerMs?: number
  /** 上传限速（字节/秒；0 = 不限速 → client 置 -1；缺省 102400 = 100KB/s，D2 R8 定稿） */
  uploadLimitBps?: number
  /**
   * 纯 probe/play 会话归零销毁后的落盘文件删除（D3.3；start 持有过的不调用）。
   * 缺省真 fs 实现；单测注入 spy。fire-and-forget，失败静默（尽力而为清理）。
   */
  removeFiles?: (absolutePaths: string[]) => Promise<void>
}

/** 引擎工厂（node.ts 注入，单测替换为假件） */
export type MagnetEngineFactory = (options?: MagnetEngineOptions) => MagnetEngine
