/**
 * @file magnet/node.ts 单测（假引擎注入，不触网、不加载 webtorrent 原生模块）
 * @author cuilanchao
 * @date 2026-12-03
 * @description magnet-probe / magnet-start / magnet-play / magnet-release 通道行为：payload 与 URI
 *              双重校验、引擎错误透传、默认下载目录与 mkdir、metadata/进度/finish 事件序列、2Hz 节流、
 *              取消占位返回、非结构化异常兜底 MAG_STREAM_ERROR、播放会话释放幂等与壳媒体源注册
 *              （Q86/M87 方案 §5.3 + M3 §4.16）
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  IpcHandler,
  MainPluginContext,
  MediaSourceResolver,
  TaskHandler,
  TaskHandlerContext
} from '@lumin/plugin-api'
import type { StructuredError, TaskUpdate } from '@lumin/shared'
import { manifest } from '../../manifest'
import { registerMagnetWith, METADATA_TIMEOUT_MS, type MagnetDeps } from './node'
import type {
  MagnetEngine,
  MagnetEngineOptions,
  MagnetMetadata,
  MagnetProgress,
  MagnetStreamHandle,
  MagnetStreamOptions
} from './engine'
import type { MagnetPlayResult, MagnetReleaseResult } from './schema'
import { MAGNET_MEDIA_HOST } from './stream'

const INFO_HASH = 'dd8255ecdc7ca55fb0bbf81323d87062db1f6d1c'

const sampleMetadata: MagnetMetadata = {
  infoHash: INFO_HASH,
  name: 'Big Buck Bunny',
  totalLength: 276445467,
  files: [{ path: 'Big Buck Bunny/Big Buck Bunny.mp4', length: 276134947, type: 'video/mp4' }]
}

const sampleProgress: MagnetProgress = {
  downloadedBytes: 13_822_273,
  totalLength: 276_445_467,
  speedBps: 1_572_864,
  peers: 12,
  progress: 0.05
}

interface Harness {
  ipc: Map<string, IpcHandler<unknown, unknown>>
  tasks: Map<string, TaskHandler<unknown, unknown>>
  /** 壳媒体源注册捕获（registerMediaSource） */
  mediaSources: Map<string, MediaSourceResolver>
  engine: MagnetEngine
  deps: MagnetDeps
  /** 引擎工厂入参捕获（M4 D2 uploadLimitBps 注入断言） */
  factoryOptions: Array<MagnetEngineOptions | undefined>
  /** settings.get 调用记录（键 + 默认值；M4 D2 断言） */
  settingsCalls: Array<[key: string, defaultValue: unknown]>
}

/**
 * 工具作用域 settings 假实现（M4 D2）：按逻辑键查注入值，缺省回 defaultValue；
 * 每次调用记录 [key, defaultValue] 供断言（不走 vi.fn——泛型签名会被 Mock 包装降级）
 */
function createSettingsGet(values: Record<string, number>): {
  get: <T>(key: string, defaultValue: T) => Promise<T>
  calls: Array<[key: string, defaultValue: unknown]>
} {
  const calls: Array<[key: string, defaultValue: unknown]> = []
  const get = async <T>(key: string, defaultValue: T): Promise<T> => {
    calls.push([key, defaultValue])
    const hit = Object.hasOwn(values, key) ? values[key] : undefined
    return (hit === undefined ? defaultValue : hit) as T
  }
  return { get, calls }
}

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  vi.useRealTimers()
})

function createHarness(engine: MagnetEngine, settingsValues: Record<string, number> = {}): Harness {
  const root = mkdtempSync(join(tmpdir(), 'lumin-magnet-test-'))
  roots.push(root)
  const ipc = new Map<string, IpcHandler<unknown, unknown>>()
  const tasks = new Map<string, TaskHandler<unknown, unknown>>()
  const mediaSources = new Map<string, MediaSourceResolver>()
  const factoryOptions: Array<MagnetEngineOptions | undefined> = []
  const settings = createSettingsGet(settingsValues)
  const now = 1_700_000_000_000
  const deps: MagnetDeps = {
    engineFactory: (options) => {
      factoryOptions.push(options)
      return engine
    },
    now: () => now
  }
  const ctx: MainPluginContext = {
    toolId: manifest.id,
    manifest,
    registerIpc: <P, R>(action: string, handler: IpcHandler<P, R>): void => {
      ipc.set(action, handler as unknown as IpcHandler<unknown, unknown>)
    },
    registerTask: <P, R>(action: string, handler: TaskHandler<P, R>): void => {
      tasks.set(action, handler as unknown as TaskHandler<unknown, unknown>)
    },
    registerMediaSource: (host: string, resolver: MediaSourceResolver): void => {
      if (mediaSources.has(host)) throw new Error(`媒体源已注册：${host}`)
      mediaSources.set(host, resolver)
    },
    settings: {
      get: settings.get,
      set: async (): Promise<void> => undefined
    },
    log: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined
    },
    paths: {
      temp: join(root, 'temp'),
      userData: join(root, 'userData'),
      binaries: join(root, 'bin')
    }
  }
  registerMagnetWith(ctx, deps)
  return { ipc, tasks, mediaSources, engine, deps, factoryOptions, settingsCalls: settings.calls }
}

function mustGet<K, V>(map: Map<K, V>, key: K): V {
  const value = map.get(key)
  if (value === undefined) throw new Error(`缺少 handler：${String(key)}`)
  return value
}

async function invokeIpc(harness: Harness, action: string, payload: unknown): Promise<unknown> {
  return mustGet(harness.ipc, action)({ toolId: manifest.id, action, payload })
}

async function runTask(
  harness: Harness,
  payload: unknown,
  options: { taskId?: string; signal?: AbortSignal; action?: string } = {}
): Promise<{ result: unknown; updates: TaskUpdate[]; error?: StructuredError }> {
  const updates: TaskUpdate[] = []
  const taskCtx: TaskHandlerContext<unknown> = {
    toolId: manifest.id,
    action: options.action ?? 'magnet-start',
    payload,
    taskId: options.taskId ?? 'task-1',
    signal: options.signal ?? new AbortController().signal,
    emit: (update) => updates.push(update)
  }
  try {
    const result = await mustGet(harness.tasks, options.action ?? 'magnet-start')(taskCtx)
    return { result, updates }
  } catch (err) {
    return { result: undefined, updates, error: err as StructuredError }
  }
}

const validUri = `magnet:?xt=urn:btih:${INFO_HASH}&dn=Big+Buck+Bunny`

/** 可释放句柄工厂（magnet-play 成功路径；streamRelease 断言释放幂等） */
function createFakeHandle(release: () => void): MagnetStreamHandle {
  return {
    infoHash: INFO_HASH,
    name: 'Big Buck Bunny.mp4',
    path: 'Big Buck Bunny/Big Buck Bunny.mp4',
    length: 276_134_947,
    type: 'video/mp4',
    createStream: () =>
      new ReadableStream<Uint8Array>({
        start: (controller) => {
          controller.enqueue(new Uint8Array([1, 2, 3]))
          controller.close()
        }
      }),
    release
  }
}

function createFakeEngine(overrides: Partial<MagnetEngine> = {}): MagnetEngine & {
  streamRelease: ReturnType<typeof vi.fn>
} {
  const streamRelease = vi.fn()
  return {
    probe: vi.fn(async () => sampleMetadata),
    start: vi.fn(async (_uri, options) => {
      options.handlers.onMetadata(sampleMetadata)
      options.handlers.onProgress(sampleProgress)
      return { infoHash: INFO_HASH, completed: true }
    }),
    openStream: vi.fn(async (_uri: string, _options: MagnetStreamOptions) =>
      createFakeHandle(streamRelease)
    ),
    streamRelease,
    ...overrides
  }
}

describe('magnet-probe', () => {
  it('payload 缺 uri → MAG_INVALID_URI（引擎不被调用）', async () => {
    const engine = createFakeEngine()
    const harness = createHarness(engine)
    await expect(invokeIpc(harness, 'magnet-probe', {})).rejects.toMatchObject({
      code: 'MAG_INVALID_URI'
    })
    expect(engine.probe).not.toHaveBeenCalled()
  })

  it('非磁力字符串 → MAG_INVALID_URI（引擎不被调用）', async () => {
    const engine = createFakeEngine()
    const harness = createHarness(engine)
    await expect(
      invokeIpc(harness, 'magnet-probe', { uri: 'https://example.com/not-magnet' })
    ).rejects.toMatchObject({ code: 'MAG_INVALID_URI' })
    expect(engine.probe).not.toHaveBeenCalled()
  })

  it('合法磁力 → 透传引擎元数据并经 schema 校验', async () => {
    const engine = createFakeEngine()
    const harness = createHarness(engine)
    const result = await invokeIpc(harness, 'magnet-probe', { uri: validUri })
    expect(result).toEqual(sampleMetadata)
    expect(engine.probe).toHaveBeenCalledWith(validUri, {
      timeoutMs: METADATA_TIMEOUT_MS,
      downloadDir: expect.stringContaining(join('userData', 'magnet'))
    })
  })

  it('引擎 MAG_METADATA_TIMEOUT 结构化错误原样透传', async () => {
    const timeoutError: StructuredError = { code: 'MAG_METADATA_TIMEOUT', message: '超时' }
    const engine = createFakeEngine({
      probe: vi.fn(async () => Promise.reject(timeoutError))
    })
    const harness = createHarness(engine)
    await expect(invokeIpc(harness, 'magnet-probe', { uri: validUri })).rejects.toEqual(
      timeoutError
    )
  })
})

describe('M4 合规注入（spec magnet-m4-spec §2）', () => {
  it('D2：probe 入口读 uploadLimit 设置（缺省 100）并注入引擎工厂 102400 B/s', async () => {
    const engine = createFakeEngine()
    const harness = createHarness(engine)
    await invokeIpc(harness, 'magnet-probe', { uri: validUri })
    expect(harness.settingsCalls).toContainEqual(['magnet.uploadLimit', 100])
    const last = harness.factoryOptions[harness.factoryOptions.length - 1]
    expect(last?.uploadLimitBps).toBe(102_400)
  })

  it('D2：settings=0 → 注入 0（不限速）；200 → 204800', async () => {
    const off = createHarness(createFakeEngine(), { 'magnet.uploadLimit': 0 })
    await invokeIpc(off, 'magnet-probe', { uri: validUri })
    const offLast = off.factoryOptions[off.factoryOptions.length - 1]
    expect(offLast?.uploadLimitBps).toBe(0)

    const custom = createHarness(createFakeEngine(), { 'magnet.uploadLimit': 200 })
    await invokeIpc(custom, 'magnet-probe', { uri: validUri })
    const customLast = custom.factoryOptions[custom.factoryOptions.length - 1]
    expect(customLast?.uploadLimitBps).toBe(204_800)
  })

  it('D2：magnet-start 入口同样 refresh 并注入', async () => {
    const engine = createFakeEngine()
    const harness = createHarness(engine, { 'magnet.uploadLimit': 50 })
    const { error } = await runTask(harness, { uri: validUri })
    expect(error).toBeUndefined()
    expect(harness.settingsCalls).toContainEqual(['magnet.uploadLimit', 100])
    const last = harness.factoryOptions[harness.factoryOptions.length - 1]
    expect(last?.uploadLimitBps).toBe(51_200)
  })

  it('D2：magnet-play（stream 工厂路径）同样注入', async () => {
    const engine = createFakeEngine()
    const harness = createHarness(engine, { 'magnet.uploadLimit': 250 })
    await invokeIpc(harness, 'magnet-play', { uri: validUri, fileIndex: 0 })
    const last = harness.factoryOptions[harness.factoryOptions.length - 1]
    expect(last?.uploadLimitBps).toBe(256_000)
  })
})

describe('magnet-start', () => {
  it('非法 URI → MAG_INVALID_URI（引擎不被调用）', async () => {
    const engine = createFakeEngine()
    const harness = createHarness(engine)
    const { error } = await runTask(harness, { uri: 'magnet:?xt=garbage' })
    expect(error).toMatchObject({ code: 'MAG_INVALID_URI' })
    expect(engine.start).not.toHaveBeenCalled()
  })

  it('默认下载目录 userData/magnet 被创建并传给引擎', async () => {
    const engine = createFakeEngine()
    const harness = createHarness(engine)
    const { result, updates, error } = await runTask(harness, { uri: validUri })
    expect(error).toBeUndefined()
    const call = vi.mocked(engine.start).mock.calls[0]
    if (call === undefined) throw new Error('engine.start 未被调用')
    expect(call[1].downloadDir.endsWith(join('userData', 'magnet'))).toBe(true)
    expect(existsSync(call[1].downloadDir)).toBe(true)
    expect(result).toEqual({ infoHash: INFO_HASH, outputPath: call[1].downloadDir })
    // 事件序列：metadata → download → finish
    expect(updates.map((u) => (u.kind === 'progress' ? u.stage : u.kind))).toEqual([
      'metadata',
      'download',
      'finish'
    ])
    expect(updates[0]).toMatchObject({ kind: 'progress', current: 0, total: 100 })
    expect(updates[2]).toMatchObject({ kind: 'progress', current: 100, total: 100 })
  })

  it('显式 downloadDir 覆盖默认值', async () => {
    const engine = createFakeEngine()
    const harness = createHarness(engine)
    const custom = join(mkdtempSync(join(tmpdir(), 'lumin-magnet-dir-')), 'custom')
    roots.push(join(custom, '..'))
    await runTask(harness, { uri: validUri, downloadDir: custom })
    const call = vi.mocked(engine.start).mock.calls[0]
    if (call === undefined) throw new Error('engine.start 未被调用')
    expect(call[1].downloadDir).toBe(custom)
  })

  it('进度事件按 500ms 节流（now 不推进时只发首条）', async () => {
    const engine = createFakeEngine({
      start: vi.fn(async (_uri, options) => {
        options.handlers.onMetadata(sampleMetadata)
        options.handlers.onProgress(sampleProgress)
        options.handlers.onProgress(sampleProgress)
        options.handlers.onProgress(sampleProgress)
        return { infoHash: INFO_HASH, completed: true }
      })
    })
    const harness = createHarness(engine)
    const { updates } = await runTask(harness, { uri: validUri })
    const downloadEvents = updates.filter((u) => u.kind === 'progress' && u.stage === 'download')
    // now 固定（时间不推进）→ 仅第一条通过节流
    expect(downloadEvents).toHaveLength(1)
    expect(downloadEvents[0]).toMatchObject({
      current: 5,
      message: expect.stringContaining('12 个节点')
    })
  })

  it('已中止 signal → 占位返回不抛错（队列统一 CANCELLED）', async () => {
    const engine = createFakeEngine({
      start: vi.fn(async (_uri, options) => {
        if (options.signal.aborted) return { infoHash: '', completed: false }
        return { infoHash: INFO_HASH, completed: true }
      })
    })
    const harness = createHarness(engine)
    const controller = new AbortController()
    controller.abort()
    const { result, error } = await runTask(
      harness,
      { uri: validUri },
      { signal: controller.signal }
    )
    expect(error).toBeUndefined()
    expect(result).toEqual({ infoHash: '', outputPath: '' })
  })

  it('引擎结构化错误原样透传（MAG_NO_PEERS）', async () => {
    const noPeers: StructuredError = { code: 'MAG_NO_PEERS', message: '无节点' }
    const engine = createFakeEngine({
      start: vi.fn(() => Promise.reject(noPeers))
    })
    const harness = createHarness(engine)
    const { error } = await runTask(harness, { uri: validUri })
    expect(error).toEqual(noPeers)
  })

  it('引擎抛非结构化异常 → 兜底 MAG_STREAM_ERROR 带 detail', async () => {
    const engine = createFakeEngine({
      start: vi.fn(() => Promise.reject(new Error('socket hang up')))
    })
    const harness = createHarness(engine)
    const { error } = await runTask(harness, { uri: validUri })
    expect(error).toMatchObject({ code: 'MAG_STREAM_ERROR', detail: 'socket hang up' })
  })
})

describe('magnet-play（M3 路径 B）', () => {
  it('非法 payload / 非磁力 → MAG_INVALID_URI 且引擎不被调用', async () => {
    const engine = createFakeEngine()
    const harness = createHarness(engine)
    await expect(
      invokeIpc(harness, 'magnet-play', { uri: 'x', fileIndex: 0 })
    ).rejects.toMatchObject({ code: 'MAG_INVALID_URI' })
    await expect(invokeIpc(harness, 'magnet-play', { uri: validUri })).rejects.toMatchObject({
      code: 'MAG_INVALID_URI'
    })
    await expect(
      invokeIpc(harness, 'magnet-play', { uri: 'magnet:?xt=garbage', fileIndex: 0 })
    ).rejects.toMatchObject({ code: 'MAG_INVALID_URI' })
    expect(engine.openStream).not.toHaveBeenCalled()
  })

  it('成功 → token/url/name/size/mime，且默认目录创建、引擎入参正确', async () => {
    const engine = createFakeEngine()
    const harness = createHarness(engine)
    const result = (await invokeIpc(harness, 'magnet-play', {
      uri: validUri,
      fileIndex: 0
    })) as MagnetPlayResult
    expect(result).toMatchObject({
      name: 'Big Buck Bunny.mp4',
      size: 276_134_947,
      mime: 'video/mp4'
    })
    expect(result.url).toBe(`lumin-media://${MAGNET_MEDIA_HOST}/${result.token}`)
    expect(result.token.length).toBeGreaterThanOrEqual(16)
    const call = vi.mocked(engine.openStream).mock.calls[0]
    if (call === undefined) throw new Error('engine.openStream 未被调用')
    expect(call[0]).toBe(validUri)
    expect(call[1].fileIndex).toBe(0)
    expect(call[1].timeoutMs).toBe(METADATA_TIMEOUT_MS)
    expect(call[1].downloadDir.endsWith(join('userData', 'magnet'))).toBe(true)
    expect(existsSync(call[1].downloadDir)).toBe(true)
  })

  it('引擎结构化错误（MAG_METADATA_TIMEOUT）原样透传', async () => {
    const timeoutError: StructuredError = { code: 'MAG_METADATA_TIMEOUT', message: '超时' }
    const engine = createFakeEngine({
      openStream: vi.fn(() => Promise.reject(timeoutError))
    })
    const harness = createHarness(engine)
    await expect(
      invokeIpc(harness, 'magnet-play', { uri: validUri, fileIndex: 0 })
    ).rejects.toEqual(timeoutError)
  })

  it('引擎抛非结构化异常 → 兜底 MAG_STREAM_ERROR 带 detail', async () => {
    const engine = createFakeEngine({
      openStream: vi.fn(() => Promise.reject(new Error('piece wait failed')))
    })
    const harness = createHarness(engine)
    await expect(
      invokeIpc(harness, 'magnet-play', { uri: validUri, fileIndex: 0 })
    ).rejects.toMatchObject({ code: 'MAG_STREAM_ERROR', detail: 'piece wait failed' })
  })
})

describe('magnet-release（M3 幂等释放）', () => {
  it('未知 token / 非法 payload → released:false（不抛错）', async () => {
    const engine = createFakeEngine()
    const harness = createHarness(engine)
    expect(await invokeIpc(harness, 'magnet-release', { token: 'no-such-token' })).toEqual({
      released: false
    })
    expect(await invokeIpc(harness, 'magnet-release', {})).toEqual({ released: false })
  })

  it('open 后 release → true 且句柄释放一次；二次 release false', async () => {
    const engine = createFakeEngine()
    const harness = createHarness(engine)
    const opened = (await invokeIpc(harness, 'magnet-play', {
      uri: validUri,
      fileIndex: 0
    })) as MagnetPlayResult
    const first = (await invokeIpc(harness, 'magnet-release', {
      token: opened.token
    })) as MagnetReleaseResult
    expect(first).toEqual({ released: true })
    expect(engine.streamRelease).toHaveBeenCalledTimes(1)
    const second = (await invokeIpc(harness, 'magnet-release', {
      token: opened.token
    })) as MagnetReleaseResult
    expect(second).toEqual({ released: false })
    expect(engine.streamRelease).toHaveBeenCalledTimes(1)
  })
})

describe('registerMediaSource（壳媒体源注册）', () => {
  it('以 host=magnet 注册；resolver 未知 token → 404、已 open token → 206 出流', async () => {
    const engine = createFakeEngine()
    const harness = createHarness(engine)
    expect(harness.mediaSources.has(MAGNET_MEDIA_HOST)).toBe(true)
    const resolver = harness.mediaSources.get(MAGNET_MEDIA_HOST)
    if (resolver === undefined) throw new Error('resolver 未注册')
    const unknown = await resolver('no-such-token', { headers: new Headers() } as Request)
    expect(unknown.status).toBe(404)

    const opened = (await invokeIpc(harness, 'magnet-play', {
      uri: validUri,
      fileIndex: 0
    })) as MagnetPlayResult
    const streamed = await resolver(opened.token, {
      headers: new Headers({ Range: 'bytes=0-1' })
    } as Request)
    expect(streamed.status).toBe(206)
    expect(streamed.headers.get('content-range')).toBe('bytes 0-1/276134947')
    expect(new Uint8Array(await streamed.arrayBuffer())).toEqual(new Uint8Array([1, 2]))
  })
})
