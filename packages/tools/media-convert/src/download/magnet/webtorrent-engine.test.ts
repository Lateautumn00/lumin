/**
 * @file webtorrent-engine 单测（vi.mock 隔离 webtorrent，不触网、不加载原生模块）
 * @author cuilanchao
 * @date 2026-12-03
 * @description M2 验收「取消后无残留」断言：probe/start 收尾经引用计数归零必调 torrent.destroy()；
 *              错误映射（超时→MAG_METADATA_TIMEOUT、error→MAG_NO_PEERS、add 抛出→MAG_INVALID_URI）；
 *              M3 新增（方案 §4.6，D3a 修订 2026-12-03）：同 infoHash 复用单 torrent（add 仅 1 次）、
 *              deselect:true 创建、ready/done 已就绪短路、start/stream 补全选与最后释放撤全选、
 *              openStream 下标校验与句柄委托。
 *              每例 resetModules 取全新模块单例（modulePromise/clientPromise/managed 缓存隔离）。
 */
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { MagnetMetadata } from './engine'

/** 假 torrent：事件 + 引擎读取的投影字段 + 生命周期/选择 spy */
class FakeTorrent extends EventEmitter {
  infoHash = 'a'.repeat(40)
  name = 'demo.mp4'
  /** 下载根（M4 D3.3 清理路径 = join(path, file.path)） */
  path = 'C:/tmp/magnet'
  length = 1024
  downloaded = 0
  progress = 0
  downloadSpeed = 0
  numPeers = 3
  ready = false
  done = false
  pieces: unknown[] = [{}, {}]
  files = [
    {
      name: 'demo.mp4',
      path: 'demo.mp4',
      length: 1024,
      type: 'video/mp4',
      stream: vi.fn(
        () =>
          new ReadableStream<Uint8Array>({
            start: (controller) => {
              controller.enqueue(new Uint8Array([1, 2, 3]))
              controller.close()
            }
          })
      )
    }
  ]
  destroy = vi.fn()
  select = vi.fn()
  deselect = vi.fn()
}

/** 清理回调 mock（模块级共享，loadEngine 每次 clear；必须先于 state 初始化） */
const removeFilesMock = vi.fn(async (_paths: string[]) => undefined)

/** 用例级行为开关（client 构造时会重建 add 实现，不能直接替换 mock 引用） */
const state: {
  torrent: FakeTorrent
  client: { uploadLimit: number } | null
  addThrows: boolean
  addCalls: Array<{ torrentId: string; opts?: { path?: string; deselect?: boolean } }>
  /** D3.3 清理回调 spy（loadEngine 自动注入，杜绝真 fs） */
  removeFiles: typeof removeFilesMock
} = {
  torrent: new FakeTorrent(),
  client: null,
  addThrows: false,
  addCalls: [],
  removeFiles: removeFilesMock
}

vi.mock('webtorrent', () => ({
  default: class FakeClient {
    uploadLimit = -1
    constructor() {
      state.client = this
    }
    add = (torrentId: string, opts?: { path?: string; deselect?: boolean }): FakeTorrent => {
      if (state.addThrows) throw new Error('invalid torrent id')
      state.addCalls.push({ torrentId, opts })
      return state.torrent
    }
    destroy = vi.fn()
  }
}))

/**
 * 每例重载引擎模块（清空模块级 client/module/managed 缓存）。
 * @param lingerMs 归零后 linger（缺省 0 = 立即 destroy，沿用 M3 断言语义）
 * @param extra 额外引擎选项（uploadLimitBps 等）
 */
async function loadEngine(
  lingerMs = 0,
  extra?: { uploadLimitBps?: number }
): Promise<ReturnType<import('./engine').MagnetEngineFactory>> {
  vi.resetModules()
  state.client = null
  state.removeFiles.mockClear()
  const mod = await import('./webtorrent-engine')
  return mod.createWebTorrentEngine({ lingerMs, removeFiles: state.removeFiles, ...extra })
}

beforeEach(() => {
  state.torrent = new FakeTorrent()
  state.addThrows = false
  state.addCalls = []
})

const validUri = `magnet:?xt=urn:btih:${'a'.repeat(40)}`
const flush = (ms = 5): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** 置 ready 并广播（settlePhase ready 阶段终态） */
function markReady(): void {
  state.torrent.ready = true
  state.torrent.emit('ready')
}

describe('webtorrent-engine probe', () => {
  it('ready 就绪 → 返回投影并经引用归零 destroy（无下载残留）', async () => {
    const engine = await loadEngine()
    const promise = engine.probe(validUri, { timeoutMs: 1000 })
    await flush()
    markReady()
    const metadata: MagnetMetadata = await promise
    expect(metadata).toEqual({
      infoHash: 'a'.repeat(40),
      name: 'demo.mp4',
      totalLength: 1024,
      files: [{ path: 'demo.mp4', length: 1024, type: 'video/mp4' }]
    })
    expect(state.torrent.destroy).toHaveBeenCalledTimes(1)
    // M3：一律 deselect:true 创建（probe 不再意外下载）
    expect(state.addCalls[0]?.opts).toEqual({ deselect: true })
  })

  it('torrent 已 ready（复用会话）→ 短路立即返回，不等事件', async () => {
    const engine = await loadEngine()
    state.torrent.ready = true
    const metadata = await engine.probe(validUri, { timeoutMs: 1000 })
    expect(metadata.infoHash).toBe('a'.repeat(40))
    expect(state.torrent.destroy).toHaveBeenCalledTimes(1)
  })

  it('超时无 ready → MAG_METADATA_TIMEOUT 且 destroy', async () => {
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

  it('D3b linger：归零后延迟到期才 destroy；期间复用不重复 add', async () => {
    const engine = await loadEngine(40)
    state.torrent.ready = true
    await engine.probe(validUri, { timeoutMs: 1000 })
    // 归零后 linger 未到期：不立即销毁（peers/wire 保留供 play 复用）
    expect(state.torrent.destroy).not.toHaveBeenCalled()
    // linger 期间复用：add 仅 1 次，取消挂起的 destroy 定时器
    const metadata = await engine.probe(validUri, { timeoutMs: 1000 })
    expect(metadata.name).toBe('demo.mp4')
    expect(state.addCalls).toHaveLength(1)
    expect(state.torrent.destroy).not.toHaveBeenCalled()
    // 再次归零 → linger 到期 → destroy（且仅 1 次）
    await flush(80)
    expect(state.torrent.destroy).toHaveBeenCalledTimes(1)
  })
})

describe('webtorrent-engine M4（spec magnet-m4-spec §2）', () => {
  it('D2：上传限速缺省 102400 生效到 client；uploadLimitBps:0 → -1 不限', async () => {
    const engine = await loadEngine()
    state.torrent.ready = true
    await engine.probe(validUri, { timeoutMs: 1000 })
    expect(state.client?.uploadLimit).toBe(102_400)

    // 0 = 不限速（settings 可关）→ client 置 -1
    const unlimited = await loadEngine(0, { uploadLimitBps: 0 })
    state.torrent.ready = true
    await unlimited.probe(validUri, { timeoutMs: 1000 })
    expect(state.client?.uploadLimit).toBe(-1)
  })

  it('D3.1：probe 显式 downloadDir → add 带 path（消除隐式 cwd）', async () => {
    const engine = await loadEngine()
    state.torrent.ready = true
    await engine.probe(validUri, { timeoutMs: 1000, downloadDir: 'C:/tmp/magnet' })
    expect(state.addCalls[0]?.opts).toEqual({ deselect: true, path: 'C:/tmp/magnet' })
  })

  it('D3.3：纯 probe 会话归零销毁后清理落盘（join(path, file.path)）', async () => {
    const engine = await loadEngine()
    state.torrent.ready = true
    await engine.probe(validUri, { timeoutMs: 1000 })
    expect(state.torrent.destroy).toHaveBeenCalledTimes(1)
    expect(state.removeFiles).toHaveBeenCalledWith([join('C:/tmp/magnet', 'demo.mp4')])
  })

  it('D3.3：start 持有过的会话归零销毁不清理（用户资产/续传保留）', async () => {
    const engine = await loadEngine()
    state.torrent.ready = true
    const promise = engine.start(validUri, {
      downloadDir: 'C:/tmp/magnet',
      timeoutMs: 1000,
      signal: new AbortController().signal,
      handlers: { onMetadata: vi.fn(), onProgress: vi.fn() }
    })
    await flush()
    state.torrent.done = true
    state.torrent.emit('done')
    await promise
    expect(state.torrent.destroy).toHaveBeenCalledTimes(1)
    expect(state.removeFiles).not.toHaveBeenCalled()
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
    expect(state.addCalls).toHaveLength(0)
    expect(state.torrent.destroy).not.toHaveBeenCalled()
  })

  it('ready 阶段取消 → completed:false 且 destroy（M2 验收：无残留连接）', async () => {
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

  it('下载完成 → onMetadata 触发、completed:true、destroy、补齐全选', async () => {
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
    markReady()
    await flush()
    state.torrent.done = true
    state.torrent.emit('done')
    const result = await promise
    expect(result).toEqual({ infoHash: 'a'.repeat(40), completed: true })
    expect(onMetadata).toHaveBeenCalledTimes(1)
    // M3：deselect 创建后由 start 补全选（pieces 2 块 → select(0,1)）
    expect(state.addCalls[0]?.opts).toEqual({ deselect: true, path: 'C:/tmp/x' })
    expect(state.torrent.select).toHaveBeenCalledWith(0, 1)
    expect(state.torrent.destroy).toHaveBeenCalledTimes(1)
  })

  it('torrent 已 done（复用已完成会话）→ 短路 completed:true', async () => {
    const engine = await loadEngine()
    state.torrent.ready = true
    state.torrent.done = true
    const result = await engine.start(validUri, {
      downloadDir: 'C:/tmp/x',
      timeoutMs: 1000,
      signal: new AbortController().signal,
      handlers: { onMetadata: vi.fn(), onProgress: vi.fn() }
    })
    expect(result.completed).toBe(true)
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
    markReady()
    await flush()
    state.torrent.emit('error', new Error('peer wire aborted'))
    await expect(promise).rejects.toMatchObject({ code: 'MAG_STREAM_ERROR' })
    expect(state.torrent.destroy).toHaveBeenCalledTimes(1)
  })
})

describe('webtorrent-engine openStream（M3 路径 B）', () => {
  it('ready 后返回句柄；createStream 委托 file.stream；release 幂等归零销毁', async () => {
    const engine = await loadEngine()
    const promise = engine.openStream(validUri, {
      fileIndex: 0,
      downloadDir: 'C:/tmp/x',
      timeoutMs: 1000
    })
    await flush()
    markReady()
    const handle = await promise
    expect(handle).toMatchObject({
      infoHash: 'a'.repeat(40),
      name: 'demo.mp4',
      path: 'demo.mp4',
      length: 1024,
      type: 'video/mp4'
    })
    expect(state.torrent.destroy).not.toHaveBeenCalled()
    // D3a：stream ready 后补全量低优先级选择（读取范围经 critical 提权）
    expect(state.torrent.select).toHaveBeenCalledWith(0, 1)
    const stream = handle.createStream(0, 99)
    expect(state.torrent.files[0]?.stream).toHaveBeenCalledWith({ start: 0, end: 99 })
    expect(stream).toBeInstanceOf(ReadableStream)
    handle.release()
    handle.release()
    // D3a：stream 释放计入下载账目 → 撤全选，再归零销毁
    expect(state.torrent.deselect).toHaveBeenCalledWith(0, 1)
    expect(state.torrent.destroy).toHaveBeenCalledTimes(1)
  })

  it('同 infoHash 并发会话复用单 torrent（add 仅 1 次）；全部释放才 destroy', async () => {
    const engine = await loadEngine()
    const probePromise = engine.probe(validUri, { timeoutMs: 1000 })
    await flush()
    const streamPromise = engine.openStream(validUri, {
      fileIndex: 0,
      downloadDir: 'C:/tmp/x',
      timeoutMs: 1000
    })
    await flush()
    expect(state.addCalls).toHaveLength(1)
    markReady()
    await probePromise
    const handle = await streamPromise
    expect(state.torrent.destroy).not.toHaveBeenCalled()
    handle.release()
    expect(state.torrent.destroy).toHaveBeenCalledTimes(1)
  })

  it('下载与播放并存：下载释放不撤全选不销毁；最后释放（播放）才撤全选销毁', async () => {
    const engine = await loadEngine()
    const startPromise = engine.start(validUri, {
      downloadDir: 'C:/tmp/x',
      timeoutMs: 5000,
      signal: new AbortController().signal,
      handlers: { onMetadata: vi.fn(), onProgress: vi.fn() }
    })
    await flush()
    const streamPromise = engine.openStream(validUri, {
      fileIndex: 0,
      downloadDir: 'C:/tmp/x',
      timeoutMs: 1000
    })
    await flush()
    markReady()
    await streamPromise.then((handle) => {
      // 下载完成 → start 释放：downloadRefs 2→1（播放仍持）→ 不撤全选不销毁
      state.torrent.done = true
      state.torrent.emit('done')
      return startPromise.then(() => {
        expect(state.torrent.deselect).not.toHaveBeenCalled()
        expect(state.torrent.destroy).not.toHaveBeenCalled()
        // 播放释放 → downloadRefs 1→0 撤全选，totalRefs 1→0 销毁
        handle.release()
        expect(state.torrent.deselect).toHaveBeenCalledWith(0, 1)
        expect(state.torrent.destroy).toHaveBeenCalledTimes(1)
      })
    })
  })

  it('文件下标越界 → MAG_STREAM_ERROR 且释放（destroy）', async () => {
    const engine = await loadEngine()
    const promise = engine.openStream(validUri, {
      fileIndex: 9,
      downloadDir: 'C:/tmp/x',
      timeoutMs: 1000
    })
    await flush()
    markReady()
    await expect(promise).rejects.toMatchObject({ code: 'MAG_STREAM_ERROR' })
    expect(state.torrent.destroy).toHaveBeenCalledTimes(1)
  })

  it('超时无 ready → MAG_METADATA_TIMEOUT 且释放（destroy）', async () => {
    const engine = await loadEngine()
    await expect(
      engine.openStream(validUri, { fileIndex: 0, downloadDir: 'C:/tmp/x', timeoutMs: 10 })
    ).rejects.toMatchObject({ code: 'MAG_METADATA_TIMEOUT' })
    expect(state.torrent.destroy).toHaveBeenCalledTimes(1)
  })
})
