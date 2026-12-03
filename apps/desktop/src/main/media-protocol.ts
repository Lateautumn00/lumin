/**
 * @file 壳级本地媒体自定义协议（lumin-media://local/<token>，+ 工具注册的媒体源 host）
 * @author cuilanchao
 * @date 2026-11-24
 * @description 开发态 renderer 由 http://localhost 提供，Chromium 的 URL safety check 会拒绝从 http 页面
 *              加载 file:// 媒体（MediaError 4 / SRC_NOT_SUPPORTED）；UNC 网络路径同理。这里注册标准
 *              自定义协议，由主进程校验路径后经 Chromium file 后端流式回源（支持 Range / seek）。
 *              scheme 注册必须在 app ready 前完成，handler 注册必须在 ready 后完成。
 *              M3（Q86/M87 方案 §4.2 D2）：按 hostname 分发——`local` 为壳保留回源分支，其余 host
 *              由工具经 MainPluginContext.registerMediaSource 注入 resolver（壳零工具知识）。
 */
import { net, protocol } from 'electron'
import log from 'electron-log'
import { stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { MediaSourceResolver } from '@lumin/plugin-api'
import { fromMediaUrl, MEDIA_URL_SCHEME, MEDIA_URL_HOST } from '@lumin/shared'

/** 工具注册的媒体源（host → resolver；运行时单源，随工具装载注册） */
const mediaSources = new Map<string, MediaSourceResolver>()

/**
 * 注册媒体源 host（plugin-host 注入 MainPluginContext 后转此）。
 * 非法 host / 壳保留字 / 重复注册一律抛错，随工具装载失败暴露（loadTools 收敛为 failed 项）
 * @param host lumin-media://<host>/ 的 hostname（小写字母数字与连字符，非首位连字符）
 * @param resolver token → 流式响应（Range 语义由实现方负责）
 */
export function registerMediaSource(host: string, resolver: MediaSourceResolver): void {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(host)) throw new Error(`非法媒体源 host：${host}`)
  if (host === MEDIA_URL_HOST) throw new Error(`媒体源 host 为壳保留字：${host}`)
  if (mediaSources.has(host)) throw new Error(`媒体源已注册：${host}`)
  mediaSources.set(host, resolver)
}

/**
 * app ready 前调用：登记特权 scheme
 * standard 让 host 参与解析，secure 允许被 http 开发源加载，stream 支持流式响应
 */
export function registerMediaScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: MEDIA_URL_SCHEME,
      privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true }
    }
  ])
}

/**
 * 请求 URL → 本地普通文件绝对路径；非法请求返回 null（协议 handler 回 404）
 * @param requestUrl 渲染进程发起的请求 URL
 */
async function resolveMediaFile(requestUrl: string): Promise<string | null> {
  const decoded = fromMediaUrl(requestUrl)
  if (decoded === null || !isAbsolute(decoded)) return null
  try {
    const info = await stat(decoded)
    return info.isFile() ? decoded : null
  } catch {
    return null
  }
}

/** 统一 404（未注册 host / 非法 URL / local 解析失败） */
function notFound(): Response {
  return new Response('Not Found', {
    status: 404,
    headers: { 'content-type': 'text/plain; charset=utf-8' }
  })
}

/** app ready 后调用：接管 lumin-media 请求 */
export function registerMediaHandler(): void {
  protocol.handle(MEDIA_URL_SCHEME, async (request) => {
    // —— local：壳保留分支（文件回源，语义与 M2 前一致） ——
    let hostname: string
    let pathname: string
    try {
      const url = new URL(request.url)
      hostname = url.hostname.toLowerCase()
      pathname = url.pathname
    } catch {
      return notFound()
    }
    if (hostname === MEDIA_URL_HOST) {
      const filePath = await resolveMediaFile(request.url)
      if (filePath === null) return notFound()
      try {
        // 透传 Range，保证拖动进度条时按 206 分段读取而非整文件重下
        const headers = new Headers()
        const range = request.headers.get('Range')
        if (range !== null) headers.set('Range', range)
        return await net.fetch(pathToFileURL(filePath).href, { headers })
      } catch (err) {
        log.error('媒体协议读取失败', filePath, err)
        return new Response('Internal Error', {
          status: 500,
          headers: { 'content-type': 'text/plain; charset=utf-8' }
        })
      }
    }

    // —— 工具媒体源：按 host 分发（M3 路径 B，Q86/M87 方案 §4.2） ——
    const resolver = mediaSources.get(hostname)
    if (resolver === undefined) return notFound()
    const token = decodeURIComponent(pathname.replace(/^\/+/, ''))
    if (token === '') return notFound()
    try {
      return await resolver(token, request)
    } catch (err) {
      log.error('媒体源读取失败', hostname, token, err)
      return new Response('Internal Error', {
        status: 500,
        headers: { 'content-type': 'text/plain; charset=utf-8' }
      })
    }
  })
}
