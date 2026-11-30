/**
 * @file 目录递归枚举（主进程；Restart Manager 不支持目录路径，spec §9.2）
 * @author cuilanchao
 * @date 2026-11-30
 * @description 递归收集内部文件供批量注册：不跟随符号链接/junction、遇错计入 skipped、
 *              文件数上限 1,000（超出抛 `FU_TOO_MANY_FILES`）；io 可注入供单测
 */
import { readdir, lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { toolError } from './errors'
import { MAX_DIR_FILES } from './schema'

/** 目录项最小形态（withFileTypes 条目） */
export interface DirEntryLike {
  name: string
  isDirectory(): boolean
  isFile(): boolean
  isSymbolicLink(): boolean
}

/** 枚举依赖（测试注入假 readdir/lstat，不触真实磁盘） */
export interface DirIo {
  readdir(target: string): Promise<DirEntryLike[]>
  lstat(target: string): Promise<{ isSymbolicLink(): boolean }>
}

/** 生产实现：node:fs/promises */
const defaultIo: DirIo = {
  readdir: (target) => readdir(target, { withFileTypes: true }),
  lstat: (target) => lstat(target)
}

/** 枚举结果 */
export interface CollectedFiles {
  /** 收集到的文件绝对路径（注册查询用） */
  files: string[]
  /** 读取失败被跳过的条目数 */
  skipped: number
}

/**
 * 递归枚举目录内部文件
 * @param root 起始目录（用户选择的文件夹本身不判符号链接）
 * @param io 枚举依赖（缺省真实 fs）
 * @throws `FU_TOO_MANY_FILES` 文件数超过 1,000 上限
 */
export async function collectDirFiles(root: string, io: DirIo = defaultIo): Promise<CollectedFiles> {
  const files: string[] = []
  let skipped = 0
  const stack: string[] = [root]
  while (stack.length > 0) {
    const dir = stack.pop()
    if (dir === undefined) break
    let entries: DirEntryLike[]
    try {
      entries = await io.readdir(dir)
    } catch {
      skipped += 1
      continue
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        // 符号链接/junction 会绕回祖先造成死循环，lstat 判定后不递归
        let linked = false
        try {
          linked = (await io.lstat(full)).isSymbolicLink()
        } catch {
          skipped += 1
          continue
        }
        if (!linked) stack.push(full)
        continue
      }
      if (!entry.isFile() || entry.isSymbolicLink()) continue
      files.push(full)
      if (files.length > MAX_DIR_FILES) throw toolError('FU_TOO_MANY_FILES')
    }
  }
  return { files, skipped }
}
