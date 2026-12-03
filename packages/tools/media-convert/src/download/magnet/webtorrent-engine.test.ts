/**
 * @file webtorrent-engine 单测（vi.mock 隔离 webtorrent，不触网、不加载原生模块）
 * @author cuilanchao
 * @date 2026-12-03
 * @description M2 验收「取消后无残留」断言：probe/start 收尾必调 torrent.destroy()；
 *              错误映射（超时→MAG_METADATA_TIMEOUT、error→MAG_NO_PEERS、add 抛出→MAG_INVALID_URI）；
 *              每例 resetModules 取全新模块单例（modulePromise/clientPromise 缓存隔离）。
 */
import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { MagnetMetadata } from './engine'

/** 假 torrent：事件 + 引擎读取的投影字段 + destroy spy */
class FakeTorrent extends EventEmitter {
  infoHash = 'a'.repeat(40)
  name = 'demo.mp4'
  length = 1024
  downloaded = 0
  progress = 0
  downloadSpeed = 0
  numPeers = 3
  files = [{ path: 'demo.mp4', length: 1024, type: 'video/mp4' }]
  destroy = vi.fn()
}

/** 用例级行为开关（client 构造时会重建 add 实现，不能直接替换 mock 引用） */
const state: { torrent: FakeTorrent; addThrows: boolean } = {
  torrent: new FakeTorrent(),
  addThrows: false
}

vi.mock('webtorrent', () => ({
  default: class FakeClient {
    add = (torrentId: string): FakeTorrent => {
      void torrentId
      if (state.addThrows) throw new Error('invalid torrent id')
      return state.torrent
    }
    destroy = vi.fn()
  }
}))

/** 每例重载引擎模块（清空模块级 client/module 缓存） */
async function loadEngine(): Promise<ReturnType<import('./engine').MagnetEngineFactory>> {
  vi.resetModules()
  const mod = await import('./webtorrent-engine')
  return mod.createWebTorrentEngine()
}

beforeEach(() => {
  state.torrent = new FakeTorrent()
  state.addThrows = false
})

const validUri = `magnet:?xt=urn:btih:${'a'.repeat(40)}`
const flush = (ms = 5): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe('webtorrent-engine probe', () => {
  it('metadata 就绪 → 返回投影并 destroy（无下载残留）', async () => {
    const engine = await loadEngine()
    const promise = engine.probe(validUri, { timeoutMs: 1000 })
    await flush()
    state.torrent.emit('metadata')
    const metadata: MagnetMetadata = await promise
    expect(metadata).toEqual({
      infoHash: 'a'.repeat(40),
      name: 'demo.mp4',
      totalLength: 1024,
      files: [{ path: 'demo.mp4', length: 1024, type: 'video/mp4' }]
    })
    expect(state.torrent.destroy).toHaveBeenCalledTimes(1)
  })

  it('超时无 metadata → MAG_METADATA_TIMEOUT 且 destroy', async () => {
    const engine = await loadEngine()
    await expect(engine.probe(validUri, { timeoutMs: 10 })).rejects.toMatchObject({
      code: 'MAG_METADATA_TIMEOUT'
    })
    expect(state.torrent.destroy).toHaveBeenCalledTimes(1)
  })

  it('torrent error → MAG_NO_PEERS 且 destroy', async () => {
    const engine = await loadEngine()
    const promise = engine.probe(validUri, { timeoutMs: 1000 })
    await flush()
    state.torrent.emit('error', new Error('handshake timeout'))
    await expect(promise).rejects.toMatchObject({ code: 'MAG_NO_PEERS' })
    expect(state.torrent.destroy).toHaveBeenCalledTimes(1)
  })

  it('add 同步抛出 → MAG_INVALID_URI', async () => {
    const engine = await loadEngine()
    state.addThrows = true
    await expect(engine.probe(validUri, { timeoutMs: 100 })).rejects.toMatchObject({
      code: 'MAG_INVALID_URI'
    })
    expect(state.torrent.destroy).not.toHaveBeenCalled()
  })
})

describe('webtorrent-engine start', () => {
  it('信号已中止 → 不 add、直接 completed:false（零残留）', async () => {
    const engine = await loadEngine()
    const controller = new AbortController()
    controller.abort()
    const result = await engine.start(validUri, {
      downloadDir: 'C:/tmp/x',
      timeoutMs: 1000,
      signal: controller.signal,
      handlers: { onMetadata: vi.fn(), onProgress: vi.fn() }
    })
    expect(result).toEqual({ infoHash: '', completed: false })
    expect(state.torrent.destroy).not.toHaveBeenCalled()
  })

  it('metadata 阶段取消 → completed:false 且 destroy（M2 验收：无残留连接）', async () => {
    const engine = await loadEngine()
    const controller = new AbortController()
    const onMetadata = vi.fn()
    const promise = engine.start(validUri, {
      downloadDir: 'C:/tmp/x',
      timeoutMs: 5000,
      signal: controller.signal,
      handlers: { onMetadata, onProgress: vi.fn() }
    })
    await flush()
    controller.abort()
    const result = await promise
    expect(result.completed).toBe(false)
    expect(onMetadata).not.toHaveBeenCalled()
    expect(state.torrent.destroy).toHaveBeenCalledTimes(1)
  })

  it('下载完成 → onMetadata 触发、completed:true、destroy', async () => {
    const engine = await loadEngine()
    const onMetadata = vi.fn()
    const onProgress = vi.fn()
    const promise = engine.start(validUri, {
      downloadDir: 'C:/tmp/x',
      timeoutMs: 5000,
      signal: new AbortController().signal,
      handlers: { onMetadata, onProgress }
    })
    await flush()
    state.torrent.emit('metadata')
    await flush()
    state.torrent.progress = 1
    state.torrent.emit('done')
    const result = await promise
    expect(result).toEqual({ infoHash: 'a'.repeat(40), completed: true })
    expect(onMetadata).toHaveBeenCalledTimes(1)
    expect(state.torrent.destroy).toHaveBeenCalledTimes(1)
  })

  it('下载阶段 error → MAG_STREAM_ERROR 且 destroy', async () => {
    const engine = await loadEngine()
    const promise = engine.start(validUri, {
      downloadDir: 'C:/tmp/x',
      timeoutMs: 5000,
      signal: new AbortController().signal,
      handlers: { onMetadata: vi.fn(), onProgress: vi.fn() }
    })
    await flush()
    state.torrent.emit('metadata')
    await flush()
    state.torrent.emit('error', new Error('peer wire aborted'))
    await expect(promise).rejects.toMatchObject({ code: 'MAG_STREAM_ERROR' })
    expect(state.torrent.destroy).toHaveBeenCalledTimes(1)
  })
})
