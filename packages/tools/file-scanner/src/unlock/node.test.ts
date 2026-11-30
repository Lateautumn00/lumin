/**
 * @file node.test.ts unlock 主进程通道单测（假 deps 注入，不触真实 fs / rstrtmgr.dll / taskkill）
 * @author cuilanchao
 * @date 2026-11-30
 * @description 覆盖：通道注册 / query 路径判定与文件-目录分流 / 空目录短路 /
 *              FU_* 错误映射 / kill 拒绝矩阵与错误透传（spec §9.2/§9.3）
 */
import { describe, expect, it, vi } from 'vitest'
import type { IpcHandler, MainPluginContext } from '@lumin/plugin-api'
import { manifest } from '../manifest'
import { toolError } from './errors'
import { createDefaultDeps, registerWith, type UnlockDeps } from './node'
import type { RmProcess } from './schema'

interface Harness {
  ipc: Map<string, IpcHandler<unknown, unknown>>
  deps: UnlockDeps
}

function createHarness(overrides: Partial<UnlockDeps> = {}): Harness {
  const ipc = new Map<string, IpcHandler<unknown, unknown>>()
  const deps: UnlockDeps = {
    statKind: vi.fn(async () => 'file' as const),
    collectFiles: vi.fn(async () => ({ files: [] as string[], skipped: 0 })),
    queryLockers: vi.fn((): RmProcess[] => []),
    killProcess: vi.fn(async () => undefined),
    ownPid: 5000,
    parentPid: 4000,
    sessionOf: vi.fn(() => 1),
    ...overrides
  }
  const ctx = {
    toolId: manifest.id,
    manifest,
    registerIpc: (action: string, handler: IpcHandler<unknown, unknown>) => {
      ipc.set(action, handler)
    },
    registerTask: () => undefined,
    settings: { get: async (_key: string, fallback: never) => fallback, set: async () => undefined },
    log: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
    paths: { temp: '', userData: '', binaries: '' }
  } as unknown as MainPluginContext
  registerWith(ctx, deps)
  return { ipc, deps }
}

function mustGet<K, V>(map: Map<K, V>, key: K): V {
  const value = map.get(key)
  if (value === undefined) throw new Error(`缺少 handler：${String(key)}`)
  return value
}

function invokeIpc(harness: Harness, action: string, payload: unknown): Promise<unknown> {
  return Promise.resolve(mustGet(harness.ipc, action)({ toolId: manifest.id, action, payload }))
}

const ROW_B: RmProcess = { pid: 300, name: 'b', appType: 1, restartable: true }
const ROW_A: RmProcess = { pid: 100, name: 'a', appType: 0, restartable: false }

describe('unlock 通道注册', () => {
  it('注册 query / kill 两同步通道', () => {
    const harness = createHarness()
    expect([...harness.ipc.keys()].sort()).toEqual(['kill', 'query'])
  })

  it('createDefaultDeps 组装真实依赖但不触 FFI（懒加载）', () => {
    const deps = createDefaultDeps()
    expect(deps.ownPid).toBe(process.pid)
    expect(deps.parentPid).toBeGreaterThan(0)
    expect(typeof deps.statKind).toBe('function')
    expect(typeof deps.queryLockers).toBe('function')
    expect(typeof deps.killProcess).toBe('function')
  })
})

describe('unlock-query', () => {
  it('非法 payload → FU_INVALID_PAYLOAD', async () => {
    const harness = createHarness()
    await expect(invokeIpc(harness, 'query', null)).rejects.toMatchObject({
      code: 'FU_INVALID_PAYLOAD'
    })
    await expect(invokeIpc(harness, 'query', { path: '' })).rejects.toMatchObject({
      code: 'FU_INVALID_PAYLOAD'
    })
  })

  it('UNC / 扩展前缀路径 → FU_PATH_UNSUPPORTED（不触 stat）', async () => {
    const harness = createHarness()
    await expect(invokeIpc(harness, 'query', { path: '\\\\server\\share\\f.txt' })).rejects.toMatchObject(
      { code: 'FU_PATH_UNSUPPORTED' }
    )
    await expect(invokeIpc(harness, 'query', { path: '\\\\?\\C:\\f.txt' })).rejects.toMatchObject({
      code: 'FU_PATH_UNSUPPORTED'
    })
    await expect(invokeIpc(harness, 'query', { path: 'C:相对.txt' })).rejects.toMatchObject({
      code: 'FU_PATH_UNSUPPORTED'
    })
    expect(harness.deps.statKind).not.toHaveBeenCalled()
  })

  it('stat 失败 → FU_PATH_NOT_FOUND（detail 取 errno）', async () => {
    const harness = createHarness({
      statKind: vi.fn(async () => {
        throw Object.assign(new Error('missing'), { code: 'ENOENT' })
      })
    })
    await expect(invokeIpc(harness, 'query', { path: 'C:\\不存在.txt' })).rejects.toMatchObject({
      code: 'FU_PATH_NOT_FOUND',
      detail: 'ENOENT'
    })
  })

  it('文件：单路径注册，进程按 PID 升序去重回包', async () => {
    const harness = createHarness({
      queryLockers: vi.fn(() => [ROW_B, ROW_A, { ...ROW_B, name: 'dup' }])
    })
    const result = await invokeIpc(harness, 'query', { path: 'C:\\占用.txt' })
    expect(harness.deps.queryLockers).toHaveBeenCalledWith(['C:\\占用.txt'])
    expect(harness.deps.collectFiles).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      path: 'C:\\占用.txt',
      kind: 'file',
      scanned: 1,
      skipped: 0,
      processes: [ROW_A, ROW_B]
    })
    expect(result).toHaveProperty('elapsedMs', expect.any(Number))
  })

  it('目录：枚举后批量注册，skipped 透传', async () => {
    const harness = createHarness({
      statKind: vi.fn(async () => 'dir' as const),
      collectFiles: vi.fn(async () => ({ files: ['C:\\d\\a.txt', 'C:\\d\\b.txt'], skipped: 2 })),
      queryLockers: vi.fn(() => [ROW_B])
    })
    const result = await invokeIpc(harness, 'query', { path: 'C:\\d' })
    expect(harness.deps.queryLockers).toHaveBeenCalledWith(['C:\\d\\a.txt', 'C:\\d\\b.txt'])
    expect(result).toMatchObject({ kind: 'dir', scanned: 2, skipped: 2, processes: [ROW_B] })
  })

  it('空目录短路：不注册（RM 不接受 0 资源），直接回未占用', async () => {
    const harness = createHarness({ statKind: vi.fn(async () => 'dir' as const) })
    const result = await invokeIpc(harness, 'query', { path: 'C:\\空目录' })
    expect(harness.deps.queryLockers).not.toHaveBeenCalled()
    expect(result).toMatchObject({ kind: 'dir', scanned: 0, skipped: 0, processes: [] })
  })

  it('目录超上限 FU_TOO_MANY_FILES 透传', async () => {
    const harness = createHarness({
      statKind: vi.fn(async () => 'dir' as const),
      collectFiles: vi.fn(async () => {
        throw toolError('FU_TOO_MANY_FILES')
      })
    })
    await expect(invokeIpc(harness, 'query', { path: 'C:\\大目录' })).rejects.toMatchObject({
      code: 'FU_TOO_MANY_FILES'
    })
    expect(harness.deps.queryLockers).not.toHaveBeenCalled()
  })

  it('RM 查询失败 FU_QUERY_FAILED 透传', async () => {
    const harness = createHarness({
      queryLockers: vi.fn(() => {
        throw toolError('FU_QUERY_FAILED', 'RmGetList rc=5')
      })
    })
    await expect(invokeIpc(harness, 'query', { path: 'C:\\占用.txt' })).rejects.toMatchObject({
      code: 'FU_QUERY_FAILED',
      detail: 'RmGetList rc=5'
    })
  })
})

describe('unlock-kill', () => {
  it('拒绝矩阵：非法 / 系统 / 自身 / 父进程 / 会话 0，killProcess 不被调用', async () => {
    const harness = createHarness({ sessionOf: vi.fn(() => 0) })
    const cases: [unknown, string][] = [
      [{ pid: 0 }, 'invalid'],
      [{ pid: -3 }, 'invalid'],
      [{ pid: 4 }, 'system'],
      [{ pid: 5000 }, 'own'],
      [{ pid: 4000 }, 'parent'],
      [{ pid: 9000 }, 'session0']
    ]
    for (const [payload, detail] of cases) {
      await expect(invokeIpc(harness, 'kill', payload)).rejects.toMatchObject({
        code: 'FU_KILL_FORBIDDEN',
        detail
      })
    }
    expect(harness.deps.killProcess).not.toHaveBeenCalled()
    // sessionOf 仅在通过 PID 前置判定后调用一次（9000）
    expect(harness.deps.sessionOf).toHaveBeenCalledTimes(1)
    expect(harness.deps.sessionOf).toHaveBeenCalledWith(9000)
  })

  it('会话 ≥1 放行：调用 killProcess 并回 ok:true', async () => {
    const harness = createHarness()
    await expect(invokeIpc(harness, 'kill', { pid: 9000 })).resolves.toEqual({ ok: true })
    expect(harness.deps.killProcess).toHaveBeenCalledWith(9000)
  })

  it('killProcess 结构化错误原样透传', async () => {
    const harness = createHarness({
      killProcess: vi.fn(async () => {
        throw toolError('FU_KILL_FAILED', 'taskkill 退出码 1')
      })
    })
    await expect(invokeIpc(harness, 'kill', { pid: 9000 })).rejects.toMatchObject({
      code: 'FU_KILL_FAILED',
      detail: 'taskkill 退出码 1'
    })
  })

  it('非结构化错误 → FU_KILL_FAILED（detail 取 errno）', async () => {
    const harness = createHarness({
      killProcess: vi.fn(async () => {
        throw Object.assign(new Error('denied'), { code: 'EPERM' })
      })
    })
    await expect(invokeIpc(harness, 'kill', { pid: 9000 })).rejects.toMatchObject({
      code: 'FU_KILL_FAILED',
      detail: 'EPERM'
    })
  })

  it('非法 payload → FU_INVALID_PAYLOAD', async () => {
    const harness = createHarness()
    await expect(invokeIpc(harness, 'kill', { pid: 'abc' })).rejects.toMatchObject({
      code: 'FU_INVALID_PAYLOAD'
    })
    await expect(invokeIpc(harness, 'kill', {})).rejects.toMatchObject({
      code: 'FU_INVALID_PAYLOAD'
    })
  })
})
