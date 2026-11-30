/**
 * @file schema.test.ts IPC schema 单测（query/kill 载荷与回包，spec §9.1/§9.2）
 * @author cuilanchao
 * @date 2026-11-30
 */
import { describe, expect, it } from 'vitest'
import {
  killPayloadSchema,
  killResultSchema,
  MAX_DIR_FILES,
  queryPayloadSchema,
  queryResultSchema,
  rmProcessSchema,
  RM_PROCESS_INFO_STRIDE
} from './schema'

describe('unlock schema', () => {
  it('常量与 spec 一致（上限 1000、stride 668）', () => {
    expect(MAX_DIR_FILES).toBe(1000)
    expect(RM_PROCESS_INFO_STRIDE).toBe(668)
  })

  it('query 载荷：非空字符串且 ≤32767', () => {
    expect(queryPayloadSchema.safeParse({ path: 'C:\\占用文件.txt' }).success).toBe(true)
    expect(queryPayloadSchema.safeParse({ path: '' }).success).toBe(false)
    expect(queryPayloadSchema.safeParse({ path: 42 }).success).toBe(false)
    expect(queryPayloadSchema.safeParse({ path: 'x'.repeat(32768) }).success).toBe(false)
    expect(queryPayloadSchema.safeParse(null).success).toBe(false)
  })

  it('rmProcess 行：pid/appType 非负整数、name 字符串、restartable 布尔', () => {
    expect(
      rmProcessSchema.safeParse({ pid: 1234, name: '记事本', appType: 1, restartable: true })
        .success
    ).toBe(true)
    expect(rmProcessSchema.safeParse({ pid: -1, name: '', appType: 0, restartable: false }).success).toBe(
      false
    )
    expect(
      rmProcessSchema.safeParse({ pid: 1.5, name: '', appType: 0, restartable: false }).success
    ).toBe(false)
  })

  it('query 回包：kind 枚举与非负计数', () => {
    const ok = queryResultSchema.safeParse({
      path: 'C:\\目录',
      kind: 'dir',
      scanned: 12,
      skipped: 1,
      processes: [],
      elapsedMs: 43
    })
    expect(ok.success).toBe(true)
    expect(
      queryResultSchema.safeParse({
        path: 'C:\\文件',
        kind: 'network',
        scanned: 0,
        skipped: 0,
        processes: [],
        elapsedMs: 0
      }).success
    ).toBe(false)
    expect(
      queryResultSchema.safeParse({
        path: 'C:\\文件',
        kind: 'file',
        scanned: -1,
        skipped: 0,
        processes: [],
        elapsedMs: 0
      }).success
    ).toBe(false)
  })

  it('kill 载荷接受任意整数（拒绝矩阵在 contract 判定），回包仅 ok:true', () => {
    expect(killPayloadSchema.safeParse({ pid: 4321 }).success).toBe(true)
    expect(killPayloadSchema.safeParse({ pid: -3 }).success).toBe(true)
    expect(killPayloadSchema.safeParse({ pid: 1.2 }).success).toBe(false)
    expect(killResultSchema.safeParse({ ok: true }).success).toBe(true)
    expect(killResultSchema.safeParse({ ok: false }).success).toBe(false)
  })
})
