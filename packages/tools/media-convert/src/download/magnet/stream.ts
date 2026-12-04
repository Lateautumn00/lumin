/**
 * @file 磁力播放会话与 lumin-media://magnet/ 出流（M3 路径 B，Q86/M87 方案 §5.1 M-S / §4.8）
 * @author cuilanchao
 * @date 2026-12-03
 * @description 会话注册表（token → 引擎读取句柄）+ 壳协议 resolver：RFC 7233 单区间解析（纯函数）、
 *              200/206/416 响应与 Content-Range/Content-Length 精确字节口径；
 *              exactLengthStream 兜底 webtorrent file.stream({end:0}) 回退整个文件的边界缺陷。
 *              注册经 MainPluginContext.registerMediaSource('magnet', resolver)（壳零工具知识）。
 */
import { randomBytes } from 'node:crypto'
import type { MediaSourceResolver } from '@lumin/plugin-api'
import { MEDIA_URL_SCHEME } from '@lumin/shared'
import type { MagnetEngineFactory, MagnetStreamHandle } from './engine'

/** 媒体源 host（壳保留 `local`；本工具占 `magnet`） */
export const MAGNET_MEDIA_HOST = 'magnet'

/** RFC 7233 单区间解析结果 */
export type ByteRangeResult =
  { kind: 'full' } | { kind: 'partial'; start: number; end: number } | { kind: 'unsatisfiable' }

/**
 * RFC 7233 Range 头解析（纯函数，核心纯函数 ≥80% 覆盖口径）
 *
 * 规则（方案 §4.8 锁定）：
 * - null/空串、非 `bytes=` 前缀、多区间（含 `,`，不支持 multipart）、其他 unit、畸形 → full（按200 忽略）
 * - `bytes=s-e`：s > size-1 → unsatisfiable；e ≥ size → 收敛 size-1；原始 s > e → unsatisfiable
 * - `bytes=s-`：s > size-1 → unsatisfiable；end = size-1
 * - `bytes=-N`：N ≤ 0 → unsatisfiable；N ≥ size → 0..size-1；否则 size-N..size-1
 * - size === 0：任意合法区间请求 → unsatisfiable（无 Range 整取仍 full）
 * @param header 请求头 Range 原值（可空）
 * @param size 资源总字节数
 */
export function parseByteRange(header: string | null, size: number): ByteRangeResult {
  if (header === null || header === '') return { kind: 'full' }
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (match === null) return { kind: 'full' }
  const startText = match[1] ?? ''
  const endText = match[2] ?? ''
  if (startText === '' && endText === '') return { kind: 'full' }
  if (size === 0) return { kind: 'unsatisfiable' }

  // 后缀区间 bytes=-N
  if (startText === '') {
    const suffix = Number(endText)
    if (suffix <= 0) return { kind: 'unsatisfiable' }
    if (suffix >= size) return { kind: 'partial', start: 0, end: size - 1 }
    return { kind: 'partial', start: size - suffix, end: size - 1 }
  }

  const start = Number(startText)
  if (start > size - 1) return { kind: 'unsatisfiable' }
  if (endText === '') return { kind: 'partial', start, end: size - 1 }
  const end = Number(endText)
  if (end < start) return { kind: 'unsatisfiable' }
  if (end > size - 1) return { kind: 'partial', start, end: size - 1 }
  return { kind: 'partial', start, end }
}

/**
 * 精确字节封装：累计输出到 length 即关闭并取消源。
 * 兜底两件事：① webtorrent `file.stream({end:0})` 把 end=0 当 falsy 回退为整个文件（file.js L199-201）；
 * ② 保证响应体字节数与 Content-Length 严格一致
 * @param source 源流（可能超发）
 * @param length 承诺字节数
 */
export function exactLengthStream(
  source: ReadableStream<Uint8Array>,
  length: number
): ReadableStream<Uint8Array> {
  const reader = source.getReader()
  let sent = 0
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (sent >= length) {
        controller.close()
        await reader.cancel()
        return
      }
      const { done, value } = await reader.read()
      if (done) {
        controller.close()
        return
      }
      const chunk = value as Uint8Array
      const remaining = length - sent
      if (chunk.byteLength >= remaining) {
        controller.enqueue(chunk.subarray(0, remaining))
        sent = length
        controller.close()
        await reader.cancel()
        return
      }
      sent += chunk.byteLength
      controller.enqueue(chunk)
    },
    cancel(reason) {
      return reader.cancel(reason)
    }
  })
}

/** 可注入依赖（node.ts 注入，单测传假引擎） */
export interface MagnetStreamDeps {
  /** 引擎工厂（M4：带 options——node 层注入 uploadLimitBps 等） */
  engineFactory: MagnetEngineFactory
}

/** 打开会话入参（downloadDir 与 start 共用默认目录） */
export interface MagnetStreamOpenInput {
  uri: string
  fileIndex: number
  downloadDir: string
  timeoutMs: number
}

/** 打开会话产物（magnet-play 返回形状） */
export interface MagnetStreamOpened {
  token: string
  url: string
  name: string
  size: number
  mime: string
}

/** 会话注册表（每次 registerMagnetWith 创建一份，测试天然隔离） */
export interface MagnetStreamRegistry {
  /** 壳协议分发入口（lumin-media://magnet/<token> → 200/206/416） */
  resolver: MediaSourceResolver
  /** 打开播放会话（engine.openStream 就绪后登记 token） */
  open(input: MagnetStreamOpenInput): Promise<MagnetStreamOpened>
  /** 释放会话（幂等；未知 token → false） */
  release(token: string): boolean
}

/** 已登记的播放会话 */
interface PlaySession {
  handle: MagnetStreamHandle
  size: number
  mime: string
}

/** 统一 404（未登记 token） */
function notFound(): Response {
  return new Response('Not Found', {
    status: 404,
    headers: { 'content-type': 'text/plain; charset=utf-8' }
  })
}

/**
 * 创建磁力播放会话注册表
 * @param deps 可注入依赖（默认在 node.ts 传真实引擎工厂）
 */
export function createMagnetStream(deps: MagnetStreamDeps): MagnetStreamRegistry {
  const sessions = new Map<string, PlaySession>()

  return {
    async open(input: MagnetStreamOpenInput): Promise<MagnetStreamOpened> {
      const handle = await deps.engineFactory().openStream(input.uri, {
        fileIndex: input.fileIndex,
        downloadDir: input.downloadDir,
        timeoutMs: input.timeoutMs
      })
      const token = randomBytes(16).toString('base64url')
      sessions.set(token, { handle, size: handle.length, mime: handle.type })
      return {
        token,
        url: `${MEDIA_URL_SCHEME}://${MAGNET_MEDIA_HOST}/${token}`,
        name: handle.name,
        size: handle.length,
        mime: handle.type
      }
    },

    release(token: string): boolean {
      const session = sessions.get(token)
      if (session === undefined) return false
      sessions.delete(token)
      session.handle.release()
      return true
    },

    resolver: async (token, request) => {
      const session = sessions.get(token)
      if (session === undefined) return notFound()
      const { handle, size, mime } = session
      const range = parseByteRange(request.headers.get('Range'), size)
      if (range.kind === 'unsatisfiable') {
        return new Response(null, {
          status: 416,
          headers: { 'content-range': `bytes */${size}` }
        })
      }
      const start = range.kind === 'partial' ? range.start : 0
      const end = range.kind === 'partial' ? range.end : size - 1
      const length = end - start + 1
      const headers = new Headers({
        'content-type': mime,
        'accept-ranges': 'bytes',
        'content-length': String(length)
      })
      if (range.kind === 'partial') {
        headers.set('content-range', `bytes ${start}-${end}/${size}`)
      }
      const body = exactLengthStream(handle.createStream(start, end), length)
      return new Response(body, {
        status: range.kind === 'partial' ? 206 : 200,
        headers
      })
    }
  }
}
