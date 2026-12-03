/**
 * @file webtorrent 模块类型声明（该库 3.0.21 无内置类型，手写所用子集）
 * @author cuilanchao
 * @date 2026-12-03
 * @description 仅声明磁力引擎实际调用的 API（client.add/destroy、torrent 元数据与事件、file 投影）；
 * 本文件是无 import/export 的全局脚本（ambient declare module），
 * 消费方（webtorrent-engine.ts）以三斜线引用拉入各自程序（lunar-javascript.d.ts 同口径）
 */

declare module 'webtorrent' {
  import type { EventEmitter } from 'node:events'

  /** torrent 内单文件投影 */
  export interface WebTorrentFileInfo {
    path: string
    length: number
    type: string
  }

  /** 单 torrent（事件：metadata / done / error） */
  export interface WebTorrentTorrent extends EventEmitter {
    infoHash: string
    name: string
    length: number
    downloaded: number
    /** 0–1 完成度 */
    progress: number
    downloadSpeed: number
    numPeers: number
    files: WebTorrentFileInfo[]
    destroy(cb?: () => void): void
  }

  /** Client 构造选项（M2 锁定：utp:false，见 magnet-poc-report §4.1） */
  export interface WebTorrentClientOptions {
    dht?: boolean
    tracker?: boolean
    utp?: boolean
    lsd?: boolean
    natUpnp?: boolean
    natPmp?: boolean
    webSeeds?: boolean
  }

  /** 引擎 client（进程内共享单例） */
  export interface WebTorrentClient extends EventEmitter {
    add(torrentId: string, opts?: { path?: string }): WebTorrentTorrent
    destroy(cb?: (err?: Error) => void): void
  }

  interface WebTorrentConstructor {
    new (options?: WebTorrentClientOptions): WebTorrentClient
    readonly VERSION: string
  }

  const WebTorrent: WebTorrentConstructor
  export default WebTorrent
}
