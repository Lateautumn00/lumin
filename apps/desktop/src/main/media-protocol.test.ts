/**
 * @file 壳级媒体协议单测（M3，Q86/M87 方案 §4.2：按 host 分发 + registerMediaSource 校验）
 * @author cuilanchao
 * @date 2026-12-03
 * @description vi.mock electron 捕获 protocol.handle 注册的 handler；锁三类注册抛错、
 *              工具媒体源分发（token 透传/Response 返回/未注册 404/resolver 异常 500）、
 *              local 分支文件回源与 Range 透传不回归。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { toMediaUrl } from '@lumin/shared'

const { handleMock, fetchMock } = vi.hoisted(() => ({
  handleMock: vi.fn(),
  fetchMock: vi.fn()
}))

vi.mock('electron', () => ({
  protocol: {
    registerSchemesAsPrivileged: vi.fn(),
    handle: handleMock
  },
  net: { fetch: fetchMock }
}))

vi.mock('electron-log', () => ({
  default: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}))

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  vi.clearAllMocks()
})

/** 载入模块（隔离模块级 mediaSources Map：每例全新注册表） */
async function loadProtocol(): Promise<typeof import('./media-protocol')> {
  vi.resetModules()
  return import('./media-protocol')
}

/** 取 registerMediaHandler 注册的协议 handler */
function getHandler(): (request: Request) => Promise<Response> {
  expect(handleMock).toHaveBeenCalledTimes(1)
  const handler = handleMock.mock.calls[0]?.[1] as
    ((request: Request) => Promise<Response>) | undefined
  if (handler === undefined) throw new Error('protocol.handle 未收到 handler')
  return handler
}

/** 最小 Request 替身（handler 仅读 url 与 headers） */
function fakeRequest(url: string, headers: Record<string, string> = {}): Request {
  return { url, headers: new Headers(headers) } as unknown as Request
}

describe('registerMediaSource 校验', () => {
  it('非法 host（大写/下划线/首尾连字符/空）→ 抛错', async () => {
    const { registerMediaSource } = await loadProtocol()
    expect(() => registerMediaSource('Bad_Host', async () => new Response())).toThrow('非法媒体源')
    expect(() => registerMediaSource('-lead', async () => new Response())).toThrow('非法媒体源')
    expect(() => registerMediaSource('', async () => new Response())).toThrow('非法媒体源')
  })

  it('壳保留字 local → 抛错', async () => {
    const { registerMediaSource } = await loadProtocol()
    expect(() => registerMediaSource('local', async () => new Response())).toThrow('保留字')
  })

  it('重复注册同一 host → 抛错', async () => {
    const { registerMediaSource } = await loadProtocol()
    registerMediaSource('dup-src', async () => new Response('a'))
    expect(() => registerMediaSource('dup-src', async () => new Response('b'))).toThrow('已注册')
  })
})

describe('协议分发', () => {
  it('已注册 host → resolver 收到 token 与 request，返回其 Response', async () => {
    const { registerMediaSource, registerMediaHandler } = await loadProtocol()
    const seen: { token: string; url: string }[] = []
    registerMediaSource('magnet', async (token, request) => {
      seen.push({ token, url: request.url })
      return new Response('stream-bytes', { status: 206 })
    })
    registerMediaHandler()
    const handler = getHandler()
    const response = await handler(fakeRequest('lumin-media://magnet/tok-abc'))
    expect(response.status).toBe(206)
    expect(await response.text()).toBe('stream-bytes')
    expect(seen).toEqual([{ token: 'tok-abc', url: 'lumin-media://magnet/tok-abc' }])
  })

  it('未注册 host → 404', async () => {
    const { registerMediaHandler } = await loadProtocol()
    registerMediaHandler()
    const response = await getHandler()(fakeRequest('lumin-media://nosuch/tok'))
    expect(response.status).toBe(404)
  })

  it('已注册 host 但 token 为空 → 404', async () => {
    const { registerMediaSource, registerMediaHandler } = await loadProtocol()
    registerMediaSource('magnet', async () => new Response('x'))
    registerMediaHandler()
    const response = await getHandler()(fakeRequest('lumin-media://magnet/'))
    expect(response.status).toBe(404)
  })

  it('resolver 抛错 → 500（带日志）', async () => {
    const { registerMediaSource, registerMediaHandler } = await loadProtocol()
    registerMediaSource('magnet', async () => {
      throw new Error('piece wait failed')
    })
    registerMediaHandler()
    const response = await getHandler()(fakeRequest('lumin-media://magnet/tok'))
    expect(response.status).toBe(500)
  })

  it('URL 解析失败 → 404', async () => {
    const { registerMediaHandler } = await loadProtocol()
    registerMediaHandler()
    const response = await getHandler()(fakeRequest('not a url'))
    expect(response.status).toBe(404)
  })
})

describe('local 分支（既有行为回归）', () => {
  it('绝对路径文件 → net.fetch file:// URL 并透传 Range', async () => {
    const { registerMediaHandler } = await loadProtocol()
    const root = mkdtempSync(join(tmpdir(), 'lumin-media-proto-'))
    roots.push(root)
    const file = join(root, 'demo.mp4')
    writeFileSync(file, 'abc')
    fetchMock.mockResolvedValue(new Response('file-bytes'))
    registerMediaHandler()
    const response = await getHandler()(fakeRequest(toMediaUrl(file), { Range: 'bytes=0-9' }))
    expect(response.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [target, init] = fetchMock.mock.calls[0] as [string, { headers: Headers }]
    expect(target.startsWith('file:///')).toBe(true)
    expect(init.headers.get('Range')).toBe('bytes=0-9')
  })

  it('不存在的路径 → 404（不触发 net.fetch）', async () => {
    const { registerMediaHandler } = await loadProtocol()
    registerMediaHandler()
    const response = await getHandler()(fakeRequest(toMediaUrl('C:\\no\\such\\file.mp4')))
    expect(response.status).toBe(404)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
