/**
 * @file dir.test.ts 目录递归枚举单测（假 io 注入，spec §9.2 文件夹场景）
 * @author cuilanchao
 * @date 2026-11-30
 * @description 覆盖：递归收集 / 符号链接与 junction 不递归 / 非常规文件跳过 /
 *              读取失败计入 skipped / 1,000 上限抛 FU_TOO_MANY_FILES / 空目录
 */
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { collectDirFiles, type DirEntryLike, type DirIo } from './dir'
import { MAX_DIR_FILES } from './schema'

/** 虚拟目录项类型：junction 模拟 dirent.isDirectory()=true 但 lstat 判为链接的真实形态 */
type SpecKind = 'file' | 'dir' | 'junction' | 'symlinkFile' | 'other'

interface Spec {
  kind: SpecKind
  lstatError?: boolean
}

interface DirNode {
  entries: Record<string, Spec>
  failReaddir?: boolean
}

/** 由虚拟树构造 DirIo（路径 → 条目；lstat 按完整路径查） */
function createIo(tree: Record<string, DirNode>): { io: DirIo; lstatCalls: string[] } {
  const specs = new Map<string, Spec>()
  for (const [dir, node] of Object.entries(tree)) {
    for (const [name, spec] of Object.entries(node.entries)) {
      specs.set(join(dir, name), spec)
    }
  }
  const lstatCalls: string[] = []
  const io: DirIo = {
    readdir: async (target) => {
      const node = tree[target]
      if (node === undefined || node.failReaddir === true) throw new Error('EACCES')
      return Object.entries(node.entries).map(([name, spec]): DirEntryLike => ({
        name,
        isDirectory: () => spec.kind === 'dir' || spec.kind === 'junction',
        isFile: () => spec.kind === 'file',
        isSymbolicLink: () => spec.kind === 'junction' || spec.kind === 'symlinkFile'
      }))
    },
    lstat: async (target) => {
      lstatCalls.push(target)
      const spec = specs.get(target)
      if (spec === undefined || spec.lstatError === true) throw new Error('ENOENT')
      return { isSymbolicLink: () => spec.kind === 'junction' || spec.kind === 'symlinkFile' }
    }
  }
  return { io, lstatCalls }
}

const ROOT = 'C:\\根'

describe('collectDirFiles', () => {
  it('递归收集文件，目录继续下钻', async () => {
    const { io } = createIo({
      [ROOT]: { entries: { 'a.txt': { kind: 'file' }, 子: { kind: 'dir' } } },
      [join(ROOT, '子')]: { entries: { 'b.txt': { kind: 'file' } } }
    })
    const result = await collectDirFiles(ROOT, io)
    expect(result.files.sort()).toEqual([join(ROOT, 'a.txt'), join(ROOT, '子', 'b.txt')])
    expect(result.skipped).toBe(0)
  })

  it('junction（dirent 显示目录、lstat 判链接）不递归，防祖先回绕死循环', async () => {
    const { io, lstatCalls } = createIo({
      [ROOT]: { entries: { 回绕: { kind: 'junction' } } }
    })
    const result = await collectDirFiles(ROOT, io)
    expect(result.files).toEqual([])
    expect(result.skipped).toBe(0)
    expect(lstatCalls).toEqual([join(ROOT, '回绕')])
  })

  it('符号链接文件与非常规文件（管道等）不注册', async () => {
    const { io } = createIo({
      [ROOT]: {
        entries: {
          '真实.txt': { kind: 'file' },
          '链接.txt': { kind: 'symlinkFile' },
          '命名管道': { kind: 'other' }
        }
      }
    })
    const result = await collectDirFiles(ROOT, io)
    expect(result.files).toEqual([join(ROOT, '真实.txt')])
    expect(result.skipped).toBe(0)
  })

  it('readdir 失败的子目录计入 skipped，其余继续', async () => {
    const { io } = createIo({
      [ROOT]: { entries: { 好: { kind: 'dir' }, 坏: { kind: 'dir' } } },
      [join(ROOT, '好')]: { entries: { 'x.txt': { kind: 'file' } } },
      [join(ROOT, '坏')]: { entries: {}, failReaddir: true }
    })
    const result = await collectDirFiles(ROOT, io)
    expect(result.files).toEqual([join(ROOT, '好', 'x.txt')])
    expect(result.skipped).toBe(1)
  })

  it('lstat 失败的子目录计入 skipped 且不下钻', async () => {
    const { io } = createIo({
      [ROOT]: { entries: { 目录: { kind: 'dir', lstatError: true } } }
    })
    const result = await collectDirFiles(ROOT, io)
    expect(result.files).toEqual([])
    expect(result.skipped).toBe(1)
  })

  it('超过 1,000 个文件抛 FU_TOO_MANY_FILES', async () => {
    const entries: Record<string, Spec> = {}
    for (let index = 0; index <= MAX_DIR_FILES; index += 1) {
      entries[`f${index}.txt`] = { kind: 'file' }
    }
    const { io } = createIo({ [ROOT]: { entries } })
    await expect(collectDirFiles(ROOT, io)).rejects.toMatchObject({
      code: 'FU_TOO_MANY_FILES'
    })
  })

  it('恰好 1,000 个文件不报错', async () => {
    const entries: Record<string, Spec> = {}
    for (let index = 0; index < MAX_DIR_FILES; index += 1) {
      entries[`f${index}.txt`] = { kind: 'file' }
    }
    const { io } = createIo({ [ROOT]: { entries } })
    const result = await collectDirFiles(ROOT, io)
    expect(result.files).toHaveLength(MAX_DIR_FILES)
  })

  it('空目录返回空结果', async () => {
    const { io } = createIo({ [ROOT]: { entries: {} } })
    expect(await collectDirFiles(ROOT, io)).toEqual({ files: [], skipped: 0 })
  })
})
