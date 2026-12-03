/**
 * @file magnet/stream.ts 单测（M3 路径 B，方案 §4.8/§4.16）
 * @author cuilanchao
 * @date 2026-12-03
 * @description parseByteRange RFC 7233 全矩阵（核心纯函数 ≥80% 口径）、exactLengthStream 超发截断
 *              （兜底 file.stream({end:0}) 缺陷）、resolver 200/206/416/404 与头口径、
 *              open/release 会话幂等。假引擎不触网不加载 webtorrent。
 */
import { describe, expect, it, vi } from 'vitest'
import type { MagnetEngine, MagnetStreamHandle } from './engine'
import { createMagnetStream, exactLengthStream, MAGNET_MEDIA_HOST, parseByteRange } from './stream'

const SAMPLE = new Uint8Array(Array.from({ length: 100 }, (_, i) => i % 256))

describe('parseByteRange（RFC 7233 单区间）', () => {
  it('缺省/非 bytes/多区间/畸形 → full（忽略按 200）', () => {
    expect(parseByteRange(null, 100)).toEqual({ kind: 'full' })
    expect(parseByteRange('', 100)).toEqual({ kind: 'full' })
    expect(parseByteRange('items=0-1', 100)).toEqual({ kind: 'full' })
    expect(parseByteRange('bytes=0-1,5-6', 100)).toEqual({ kind: 'full' })
    expect(parseByteRange('bytes=abc', 100)).toEqual({ kind: 'full' })
    expect(parseByteRange('bytes=-', 100)).toEqual({ kind: 'full' })
    expect(parseByteRange('bytes=0 - 1', 100)).toEqual({ kind: 'full' })
  })

  it('bytes=s-e：正常与 end 越界收敛', () => {
    expect(parseByteRange('bytes=10-20', 100)).toEqual({ kind: 'partial', start: 10, end: 20 })
    expect(parseByteRange('bytes=10-999', 100)).toEqual({ kind: 'partial', start: 10, end: 99 })
    expect(parseByteRange('bytes=0-0', 100)).toEqual({ kind: 'partial', start: 0, end: 0 })
  })

  it('bytes=s-e：start 越界 / 原始 s>e → unsatisfiable', () => {
    expect(parseByteRange('bytes=100-', 100)).toEqual({ kind: 'unsatisfiable' })
    expect(parseByteRange('bytes=100-200', 100)).toEqual({ kind: 'unsatisfiable' })
    expect(parseByteRange('bytes=50-40', 100)).toEqual({ kind: 'unsatisfiable' })
  })

  it('bytes=s-：开放尾区间', () => {
    expect(parseByteRange('bytes=0-', 100)).toEqual({ kind: 'partial', start: 0, end: 99 })
    expect(parseByteRange('bytes=99-', 100)).toEqual({ kind: 'partial', start: 99, end: 99 })
  })

  it('bytes=-N：后缀区间三态', () => {
    expect(parseByteRange('bytes=-0', 100)).toEqual({ kind: 'unsatisfiable' })
    expect(parseByteRange('bytes=-30', 100)).toEqual({ kind: 'partial', start: 70, end: 99 })
    expect(parseByteRange('bytes=-300', 100)).toEqual({ kind: 'partial', start: 0, end: 99 })
  })

  it('size 0：区间请求 unsatisfiable、整取仍 full', () => {
    expect(parseByteRange('bytes=0-', 0)).toEqual({ kind: 'unsatisfiable' })
    expect(parseByteRange('bytes=-1', 0)).toEqual({ kind: 'unsatisfiable' })
    expect(parseByteRange(null, 0)).toEqual({ kind: 'full' })
  })
})

describe('exactLengthStream', () => {
  it('源恰好等长 → 原样透传', async () => {
    const source = new ReadableStream<Uint8Array>({
      start: (c) => {
        c.enqueue(SAMPLE.subarray(0, 40))
        c.enqueue(SAMPLE.subarray(40))
        c.close()
      }
    })
    const out = await new Response(exactLengthStream(source, 100)).arrayBuffer()
    expect(new Uint8Array(out)).toEqual(SAMPLE)
  })

  it('源超发（file.stream end=0 缺陷）→ 截断到承诺长度', async () => {
    const source = new ReadableStream<Uint8Array>({
      start: (c) => {
        c.enqueue(SAMPLE)
        c.close()
      }
    })
    const out = await new Response(exactLengthStream(source, 1)).arrayBuffer()
    expect(new Uint8Array(out)).toEqual(SAMPLE.subarray(0, 1))
  })

  it('源欠发 → 按实际字节关闭（不悬挂）', async () => {
    const source = new ReadableStream<Uint8Array>({
      start: (c) => {
        c.enqueue(SAMPLE.subarray(0, 10))
        c.close()
      }
    })
    const out = await new Response(exactLengthStream(source, 100)).arrayBuffer()
    expect(new Uint8Array(out)).toEqual(SAMPLE.subarray(0, 10))
  })
})

/** 假句柄：按字节切片出流（overDeliver 模拟 webtorrent end=0 整段超发） */
function fakeHandle(
  bytes: Uint8Array,
  options: { overDeliver?: boolean } = {}
): { handle: MagnetStreamHandle; release: ReturnType<typeof vi.fn> } {
  const release = vi.fn()
  const handle: MagnetStreamHandle = {
    infoHash: 'a'.repeat(40),
    name: 'demo.mp4',
    path: 'demo.mp4',
    length: bytes.length,
    type: 'video/mp4',
    createStream: (start, end) =>
      new ReadableStream<Uint8Array>({
        start: (controller) => {
          controller.enqueue(options.overDeliver === true ? bytes : bytes.subarray(start, end + 1))
          controller.close()
        }
      }),
    release
  }
  return { handle, release }
}

function fakeEngine(handle: MagnetStreamHandle): MagnetEngine {
  return {
    probe: vi.fn(),
    start: vi.fn(),
    openStream: vi.fn(async () => handle)
  }
}

/** 最小 Request 替身（resolver 仅读 headers） */
function requestWithRange(range?: string): Request {
  const headers = new Headers()
  if (range !== undefined) headers.set('Range', range)
  return { headers } as unknown as Request
}

async function openSession(
  registry: ReturnType<typeof createMagnetStream>,
  handle: MagnetStreamHandle
): Promise<string> {
  const opened = await registry.open({
    uri: 'magnet:?xt=urn:btih:' + 'a'.repeat(40),
    fileIndex: 0,
    downloadDir: 'C:/tmp/magnet',
    timeoutMs: 1000
  })
  expect(opened.url.startsWith(`lumin-media://${MAGNET_MEDIA_HOST}/`)).toBe(true)
  expect(opened.size).toBe(handle.length)
  return opened.token
}

describe('createMagnetStream 会话与 resolver', () => {
  it('open → 引擎调用参数正确、token 唯一、形状经校验', async () => {
    const { handle } = fakeHandle(SAMPLE)
    const engine = fakeEngine(handle)
    const registry = createMagnetStream({ engineFactory: () => engine })
    const a = await openSession(registry, handle)
    const b = await openSession(registry, handle)
    expect(a).not.toBe(b)
    expect(engine.openStream).toHaveBeenCalledWith('magnet:?xt=urn:btih:' + 'a'.repeat(40), {
      fileIndex: 0,
      downloadDir: 'C:/tmp/magnet',
      timeoutMs: 1000
    })
  })

  it('未登记 token → 404', async () => {
    const { handle } = fakeHandle(SAMPLE)
    const registry = createMagnetStream({ engineFactory: () => fakeEngine(handle) })
    const response = await registry.resolver('no-such-token', requestWithRange())
    expect(response.status).toBe(404)
  })

  it('无 Range → 200 整取（Accept-Ranges/Content-Length/Content-Type）', async () => {
    const { handle } = fakeHandle(SAMPLE)
    const registry = createMagnetStream({ engineFactory: () => fakeEngine(handle) })
    const token = await openSession(registry, handle)
    const response = await registry.resolver(token, requestWithRange())
    expect(response.status).toBe(200)
    expect(response.headers.get('accept-ranges')).toBe('bytes')
    expect(response.headers.get('content-length')).toBe('100')
    expect(response.headers.get('content-type')).toBe('video/mp4')
    expect(response.headers.get('content-range')).toBeNull()
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(SAMPLE)
  })

  it('bytes=0-9 → 206 + Content-Range + 恰好 10 字节', async () => {
    const { handle } = fakeHandle(SAMPLE)
    const registry = createMagnetStream({ engineFactory: () => fakeEngine(handle) })
    const token = await openSession(registry, handle)
    const response = await registry.resolver(token, requestWithRange('bytes=0-9'))
    expect(response.status).toBe(206)
    expect(response.headers.get('content-range')).toBe('bytes 0-9/100')
    expect(response.headers.get('content-length')).toBe('10')
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(SAMPLE.subarray(0, 10))
  })

  it('start 越界 → 416 + Content-Range bytes */size', async () => {
    const { handle } = fakeHandle(SAMPLE)
    const registry = createMagnetStream({ engineFactory: () => fakeEngine(handle) })
    const token = await openSession(registry, handle)
    const response = await registry.resolver(token, requestWithRange('bytes=100-'))
    expect(response.status).toBe(416)
    expect(response.headers.get('content-range')).toBe('bytes */100')
  })

  it('bytes=0-0 超发源 → 恰好 1 字节（file.stream end=0 缺陷兜底）', async () => {
    const { handle } = fakeHandle(SAMPLE, { overDeliver: true })
    const registry = createMagnetStream({ engineFactory: () => fakeEngine(handle) })
    const token = await openSession(registry, handle)
    const response = await registry.resolver(token, requestWithRange('bytes=0-0'))
    expect(response.status).toBe(206)
    expect(response.headers.get('content-length')).toBe('1')
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(SAMPLE.subarray(0, 1))
  })

  it('release → 引擎句柄释放、后续请求 404、二次 release false', async () => {
    const { handle, release } = fakeHandle(SAMPLE)
    const registry = createMagnetStream({ engineFactory: () => fakeEngine(handle) })
    const token = await openSession(registry, handle)
    expect(registry.release(token)).toBe(true)
    expect(release).toHaveBeenCalledTimes(1)
    expect(registry.release(token)).toBe(false)
    expect(release).toHaveBeenCalledTimes(1)
    const response = await registry.resolver(token, requestWithRange())
    expect(response.status).toBe(404)
  })
})
