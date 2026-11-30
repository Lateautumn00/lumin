/**
 * @file rm.test.ts Restart Manager 解析与调用序单测（假 bindings 注入，不触 rstrtmgr.dll）
 * @author cuilanchao
 * @date 2026-11-30
 * @description 覆盖：stride=668 结构体解析（按 spec 固定偏移构造回归）/ ERROR_MORE_DATA 二次分配 /
 *              各调用失败 → FU_QUERY_FAILED / 会话必然 EndSession / 会话键为 GUID
 */
import { describe, expect, it, vi, type Mock } from 'vitest'
import { parseRmProcessInfo, queryLockers, type RmBindings } from './rm'
import { RM_PROCESS_INFO_STRIDE } from './schema'

interface RowSpec {
  pid: number
  name: string
  appType: number
  restartable: boolean
}

/** 按 Spike 实测布局构造缓冲（偏移写死 = 规格回归，不引用实现常量） */
function buildProcessBuffer(rows: readonly RowSpec[]): Buffer {
  const stride = 668
  const buf = Buffer.alloc(rows.length * stride)
  rows.forEach((row, index) => {
    const offset = index * stride
    buf.writeUInt32LE(row.pid, offset)
    buf.writeUInt32LE(row.appType, offset + 660)
    buf.writeInt32LE(row.restartable ? 1 : 0, offset + 664)
    Buffer.from(row.name, 'utf16le').copy(buf, offset + 12)
  })
  return buf
}

/** 捕获同步抛出物（toolError 抛结构化对象而非 Error，不能用 toThrowError） */
function catchThrow(fn: () => unknown): unknown {
  try {
    fn()
  } catch (err) {
    return err
  }
  throw new Error('期望抛出但未抛出')
}

interface FakeOptions {
  startRc?: number
  registerRc?: number
  /** 首次 getList 返回码（234 触发二次分配） */
  firstListRc?: number
  /** 二次 getList 返回码 */
  secondListRc?: number
  needed?: number
  rows?: readonly RowSpec[]
}

interface Fake {
  bindings: RmBindings
  endSession: Mock<(handle: number) => number>
  registerCalls(): number
  listCalls(): number
  lastKey(): string
}

function createFake(options: FakeOptions = {}): Fake {
  const rows = options.rows ?? []
  const needed = options.needed ?? rows.length
  let registerCalls = 0
  let listCalls = 0
  let lastKey = ''

  const bindings: RmBindings = {
    startSession: (session, _flags, key) => {
      lastKey = key.toString('utf16le').replace(/\0$/, '')
      session.writeUInt32LE(7, 0)
      return options.startRc ?? 0
    },
    endSession: vi.fn<(handle: number) => number>(() => 0),
    registerResources: () => {
      registerCalls += 1
      return options.registerRc ?? 0
    },
    getList: (_session, neededBuf, countBuf, procBuf, _reboot) => {
      listCalls += 1
      neededBuf.writeUInt32LE(needed, 0)
      if (listCalls === 1) {
        if ((options.firstListRc ?? 0) !== 0) return options.firstListRc ?? 0
        countBuf.writeUInt32LE(Math.min(needed, 20), 0)
        buildProcessBuffer(rows).copy(procBuf)
        return 0
      }
      countBuf.writeUInt32LE(needed, 0)
      buildProcessBuffer(rows).copy(procBuf)
      return options.secondListRc ?? 0
    }
  }

  return {
    bindings,
    endSession: bindings.endSession as Mock<(handle: number) => number>,
    registerCalls: () => registerCalls,
    listCalls: () => listCalls,
    lastKey: () => lastKey
  }
}

describe('parseRmProcessInfo', () => {
  it('按 stride=668 / pid@0 / name@12 / appType@660 / restartable@664 解析', () => {
    const buf = buildProcessBuffer([
      { pid: 1234, name: '记事本', appType: 1, restartable: true },
      { pid: 88, name: 'spoolsv', appType: 2, restartable: false }
    ])
    expect(RM_PROCESS_INFO_STRIDE).toBe(668)
    expect(parseRmProcessInfo(buf, 2)).toEqual([
      { pid: 1234, name: '记事本', appType: 1, restartable: true },
      { pid: 88, name: 'spoolsv', appType: 2, restartable: false }
    ])
  })

  it('名称尾部 NUL 截断；count=0 返回空数组', () => {
    const buf = buildProcessBuffer([{ pid: 1, name: 'chrome', appType: 0, restartable: true }])
    expect(parseRmProcessInfo(buf, 1)[0]?.name).toBe('chrome')
    expect(parseRmProcessInfo(buf, 0)).toEqual([])
  })

  it('应用名为空（260 WCHAR 全 NUL）解析为空串', () => {
    const buf = buildProcessBuffer([{ pid: 9, name: '', appType: 0, restartable: false }])
    expect(parseRmProcessInfo(buf, 1)[0]?.name).toBe('')
  })
})

describe('queryLockers', () => {
  it('正常调用序：StartSession → RegisterResources → GetList → EndSession', () => {
    const fake = createFake({
      rows: [{ pid: 500, name: '占用者', appType: 1, restartable: true }]
    })
    const result = queryLockers(['C:\\a.txt', 'C:\\b.txt'], fake.bindings)
    expect(result).toEqual([{ pid: 500, name: '占用者', appType: 1, restartable: true }])
    expect(fake.registerCalls()).toBe(1)
    expect(fake.listCalls()).toBe(1)
    expect(fake.endSession).toHaveBeenCalledWith(7)
    // 会话键为 UUID GUID（RmStartSession 要求唯一 GUID）
    expect(fake.lastKey()).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    )
  })

  it('首查 ERROR_MORE_DATA(234) 按 needed 重新分配后二次调用', () => {
    const rows = Array.from({ length: 30 }, (_, index) => ({
      pid: 1000 + index,
      name: `p${index}`,
      appType: 0,
      restartable: true
    }))
    const fake = createFake({ firstListRc: 234, needed: 30, rows })
    const result = queryLockers(['C:\\big.file'], fake.bindings)
    expect(fake.listCalls()).toBe(2)
    expect(result).toHaveLength(30)
    expect(result[0]?.pid).toBe(1000)
    expect(result[29]?.pid).toBe(1029)
    expect(fake.endSession).toHaveBeenCalledTimes(1)
  })

  it('RmStartSession 失败 → FU_QUERY_FAILED，不进入后续调用', () => {
    const fake = createFake({ startRc: 6 })
    expect(catchThrow(() => queryLockers(['C:\\a'], fake.bindings))).toMatchObject({
      code: 'FU_QUERY_FAILED',
      detail: 'RmStartSession rc=6'
    })
    expect(fake.registerCalls()).toBe(0)
    expect(fake.endSession).not.toHaveBeenCalled()
  })

  it('RmRegisterResources 失败 → FU_QUERY_FAILED，且仍 EndSession', () => {
    const fake = createFake({ registerRc: 87 })
    expect(catchThrow(() => queryLockers(['C:\\a'], fake.bindings))).toMatchObject({
      code: 'FU_QUERY_FAILED',
      detail: 'RmRegisterResources rc=87'
    })
    expect(fake.endSession).toHaveBeenCalledWith(7)
  })

  it('RmGetList 二次调用仍失败 → FU_QUERY_FAILED，且仍 EndSession', () => {
    const fake = createFake({ firstListRc: 234, needed: 5, secondListRc: 5 })
    expect(catchThrow(() => queryLockers(['C:\\a'], fake.bindings))).toMatchObject({
      code: 'FU_QUERY_FAILED',
      detail: 'RmGetList rc=5'
    })
    expect(fake.listCalls()).toBe(2)
    expect(fake.endSession).toHaveBeenCalledTimes(1)
  })

  it('RmGetList 首次非 0 非 234 → 直接失败', () => {
    const fake = createFake({ firstListRc: 5 })
    expect(catchThrow(() => queryLockers(['C:\\a'], fake.bindings))).toMatchObject({
      code: 'FU_QUERY_FAILED',
      detail: 'RmGetList rc=5'
    })
    expect(fake.listCalls()).toBe(1)
  })
})
