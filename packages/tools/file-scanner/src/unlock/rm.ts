/**
 * @file Restart Manager FFI 查询（主进程，koffi 调 rstrtmgr.dll；M86）
 * @author cuilanchao
 * @date 2026-11-30
 * @description RmStartSession → RmRegisterResources → RmGetList（ERROR_MORE_DATA 二次分配）→ RmEndSession；
 *              结构体偏移按 Spike 实测 stride=668（调研 §9.2，网上常见「name@0/pid@520」有误）；
 *              bindings 可注入，单测不加载 DLL。会话耗时首查 <100ms，走同步单 invoke（spec §9.1）
 */
import { randomUUID } from 'node:crypto'
import { address, load } from 'koffi'
import { toolError } from './errors'
import { RM_PROCESS_INFO_STRIDE, type RmProcess } from './schema'

/** `RmGetList` 缓冲不足：按 `pnProcInfoNeeded` 重新分配后二次调用 */
const ERROR_MORE_DATA = 234

/** 结构体字段偏移（Spike 双锁进程实验定死，调研 §9.2） */
const OFFSET_PID = 0
const OFFSET_NAME = 12
const NAME_BYTES = 520 // 260 WCHAR
const OFFSET_APP_TYPE = 660
const OFFSET_RESTARTABLE = 664

/** 首次分配的进程条目数（不足走 ERROR_MORE_DATA 二次分配） */
const INITIAL_PROCESS_CAPACITY = 20

/** Restart Manager FFI 绑定（测试注入假实现，不触 rstrtmgr.dll） */
export interface RmBindings {
  startSession(session: Buffer, flags: number, key: Buffer): number
  endSession(handle: number): number
  registerResources(
    handle: number,
    nFiles: number,
    pathArray: Buffer,
    nApplications: number,
    applications: Buffer | null,
    nServices: number,
    services: Buffer | null
  ): number
  getList(
    handle: number,
    needed: Buffer,
    count: Buffer,
    processes: Buffer,
    reboot: Buffer
  ): number
}

let cachedBindings: RmBindings | null = null

/** 懒加载 rstrtmgr.dll（仅真实查询触发；单测注入假 bindings 不加载） */
export function getRmBindings(): RmBindings {
  if (cachedBindings === null) {
    const dll = load('rstrtmgr.dll')
    cachedBindings = {
      startSession: dll.func(
        'unsigned long RmStartSession(unsigned int *pSessionHandle, unsigned int dwSessionFlags, char *strSessionKey)'
      ),
      endSession: dll.func('unsigned long RmEndSession(unsigned int dwSessionHandle)'),
      registerResources: dll.func(
        'unsigned long RmRegisterResources(unsigned int dwSessionHandle, unsigned int nFiles, const char **rgsFileNames, unsigned int nApplications, void *rgApplications, unsigned int nServices, const char **rgServiceNames)'
      ),
      getList: dll.func(
        'unsigned long RmGetList(unsigned int dwSessionHandle, unsigned int *pnProcInfoNeeded, unsigned int *pnProcInfo, unsigned long *rgAffectedApps, unsigned int *pnRebootReasons)'
      )
    }
  }
  return cachedBindings
}

/**
 * 解析 `RM_PROCESS_INFO` 缓冲（stride=668 布局，单测按固定偏移构造回归）
 * @param buf 进程信息缓冲
 * @param count 实际条目数（`pnProcInfo` 回写值）
 */
export function parseRmProcessInfo(buf: Buffer, count: number): RmProcess[] {
  const rows: RmProcess[] = []
  for (let index = 0; index < count; index += 1) {
    const offset = index * RM_PROCESS_INFO_STRIDE
    const name = buf
      .subarray(offset + OFFSET_NAME, offset + OFFSET_NAME + NAME_BYTES)
      .toString('utf16le')
      .split('\0')[0]
    rows.push({
      pid: buf.readUInt32LE(offset + OFFSET_PID),
      name: name ?? '',
      appType: buf.readUInt32LE(offset + OFFSET_APP_TYPE),
      restartable: buf.readInt32LE(offset + OFFSET_RESTARTABLE) !== 0
    })
  }
  return rows
}

/**
 * 查询一批文件的占用进程（同步短阻塞，实测首查 <100ms）
 * @param paths 待注册的文件绝对路径（目录不可注册，调用方先枚举）
 * @param rm FFI 绑定（缺省懒加载 rstrtmgr.dll）
 * @throws `FU_QUERY_FAILED` 任一 RM 调用返回非 0（detail 带 rc 码）
 */
export function queryLockers(paths: readonly string[], rm: RmBindings = getRmBindings()): RmProcess[] {
  const session = Buffer.alloc(4)
  // 会话键必须是唯一 GUID：随机生成，避免异常退出残留会话导致后续复用失败
  const key = Buffer.from(`${randomUUID()}\0`, 'utf16le')
  const started = rm.startSession(session, 0, key)
  if (started !== 0) throw toolError('FU_QUERY_FAILED', `RmStartSession rc=${started}`)
  const handle = session.readUInt32LE(0)
  try {
    const pathBufs = paths.map((target) => Buffer.from(`${target}\0`, 'utf16le'))
    const pointers = Buffer.alloc(pathBufs.length * 8)
    pathBufs.forEach((buf, index) => {
      pointers.writeBigUInt64LE(address(buf), index * 8)
    })
    const registered = rm.registerResources(handle, pathBufs.length, pointers, 0, null, 0, null)
    if (registered !== 0) throw toolError('FU_QUERY_FAILED', `RmRegisterResources rc=${registered}`)

    const neededBuf = Buffer.alloc(4)
    const countBuf = Buffer.alloc(4)
    const rebootBuf = Buffer.alloc(4)
    let capacity = INITIAL_PROCESS_CAPACITY
    let procBuf = Buffer.alloc(capacity * RM_PROCESS_INFO_STRIDE)
    countBuf.writeUInt32LE(capacity)
    let code = rm.getList(handle, neededBuf, countBuf, procBuf, rebootBuf)
    if (code === ERROR_MORE_DATA) {
      capacity = neededBuf.readUInt32LE(0)
      procBuf = Buffer.alloc(capacity * RM_PROCESS_INFO_STRIDE)
      countBuf.writeUInt32LE(capacity)
      code = rm.getList(handle, neededBuf, countBuf, procBuf, rebootBuf)
    }
    if (code !== 0) throw toolError('FU_QUERY_FAILED', `RmGetList rc=${code}`)
    return parseRmProcessInfo(procBuf, countBuf.readUInt32LE(0))
  } finally {
    rm.endSession(handle)
  }
}

let sessionIdReader: ((pid: number) => number) | null = null

/**
 * 读取进程会话号（kernel32 `ProcessIdToSessionId`；失败返回 -1）
 * @param pid 目标进程
 */
export function sessionOf(pid: number): number {
  if (sessionIdReader === null) {
    const kernel32 = load('kernel32.dll')
    const check = kernel32.func(
      'bool ProcessIdToSessionId(unsigned int dwProcessId, unsigned int *pSessionId)'
    )
    sessionIdReader = (target) => {
      const buf = Buffer.alloc(4)
      return check(target, buf) === 0 ? -1 : buf.readUInt32LE(0)
    }
  }
  return sessionIdReader(pid)
}
