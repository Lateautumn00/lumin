/**
 * @file webtorrent 模块类型声明（该库 3.0.21 无内置类型，手写所用子集）
 * @author cuilanchao
 * @date 2026-12-03
 * @description 仅声明磁力引擎实际调用的 API（client.add/destroy、torrent 元数据与事件、file 投影与流读取）；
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

  /** torrent 内单文件（M3 播放流读取） */
  export interface WebTorrentFile extends WebTorrentFileInfo {
    name: string
    /** WhatWG 流（cancel → 取消 piece 等待并 deselect 读取区间） */
    stream(opts?: { start?: number; end?: number }): ReadableStream<Uint8Array>
  }

  /** 单 torrent（事件：ready / done / error） */
  export interface WebTorrentTorrent extends EventEmitter {
    infoHash: string
    name: string
    /** 下载根目录（M4 D3.3：清理绝对路径 = join(path, file.path)，webtorrent torrent.js:696 同式） */
    path: string
    length: number
    downloaded: number
    /** 0–1 完成度 */
    progress: number
    downloadSpeed: number
    numPeers: number
    /** metadata + 存储就绪（settlePhase ready 阶段短路与事件双通道） */
    ready: boolean
    /** 全部 piece 校验完成（settlePhase download 阶段短路） */
    done: boolean
    /** piece 表（引擎仅用 length 与 select/deselect 范围） */
    pieces: unknown[]
    files: WebTorrentFile[]
    select(start: number, end: number, priority?: number): void
    deselect(start: number, end: number): void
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
    /**
     * 上传限速（字节/秒，-1 = 不限）——client 级 ThrottleGroup 统一节流，
     * 对全部 peer（含后续 add 的 torrent）生效（M4 D2，webtorrent index.js:455）
     */
    uploadLimit: number
    add(torrentId: string, opts?: { path?: string; deselect?: boolean }): WebTorrentTorrent
    destroy(cb?: (err?: Error) => void): void
  }

  interface WebTorrentConstructor {
    new (options?: WebTorrentClientOptions): WebTorrentClient
    readonly VERSION: string
  }

  const WebTorrent: WebTorrentConstructor
  export default WebTorrent
}
