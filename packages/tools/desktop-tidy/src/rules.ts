/**
 * @file 规则引擎纯函数（spec/desktop-tidy.md §3，进 80% 覆盖率）
 * @author cuilanchao
 * @date 2026-12-04
 * @description 排除项判定 / 类型分类（自定义 > 预设 > 其他）/ 日期分组 / 计划生成。
 *              零 IO、零 Electron 依赖，renderer 与主进程共用。
 */
import { extensionOf, uniqueFileName } from '@lumin/shared'
import { MAX_ENTRIES, type MovePlan, type ScanEntry, type TidyOptions } from './schema'

/** 预设类型规则：目标文件夹 → 扩展名列表（spec §3.2，全小写不带点） */
export const PRESET_TYPE_RULES: ReadonlyArray<{ folder: string; exts: readonly string[] }> = [
  {
    folder: '文档',
    exts: ['doc', 'docx', 'pdf', 'txt', 'rtf', 'xls', 'xlsx', 'ppt', 'pptx', 'csv', 'md']
  },
  { folder: '图片', exts: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'ico'] },
  { folder: '视频', exts: ['mp4', 'mkv', 'avi', 'mov', 'flv', 'webm', 'm4v'] },
  { folder: '音频', exts: ['mp3', 'wav', 'flac', 'm4a', 'ogg', 'aac'] },
  { folder: '压缩包', exts: ['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz'] },
  {
    folder: '代码',
    exts: [
      'js',
      'jsx',
      'ts',
      'tsx',
      'json',
      'xml',
      'yml',
      'yaml',
      'html',
      'css',
      'py',
      'java',
      'go',
      'rs',
      'c',
      'cpp',
      'h',
      'cs',
      'php',
      'sh',
      'sql'
    ]
  }
]

/** 其他类目标文件夹（spec §3.2 第 3 条） */
export const OTHERS_FOLDER = '其他'

/**
 * 扫描排除项判定（spec §2）：desktop.ini / .lnk 快捷方式 / 点开头文件
 * @param name 桌面根目录文件名
 */
export function isExcluded(name: string): boolean {
  const lower = name.toLowerCase()
  if (lower === 'desktop.ini') return true
  if (lower.endsWith('.lnk')) return true
  return name.startsWith('.')
}

/**
 * 类型模式分类（spec §3.2 优先级：自定义 > 预设 > 其他/跳过）
 * @param name 文件名
 * @param options 规则选项
 * @returns 目标文件夹名；`includeOthers=false` 且未命中时返回 null（跳过）
 */
export function classifyType(name: string, options: TidyOptions): string | null {
  const ext = extensionOf(name)
  if (ext !== null) {
    for (const rule of options.customRules) {
      if (!rule.enabled) continue
      if (rule.exts.some((candidate) => candidate.toLowerCase() === ext)) return rule.target
    }
    for (const preset of PRESET_TYPE_RULES) {
      if (preset.exts.includes(ext)) return preset.folder
    }
  }
  return options.includeOthers ? OTHERS_FOLDER : null
}

/**
 * 日期模式分组（spec §3.3：本地时区取年/年月）
 * @param mtimeMs 修改时间（ms）
 * @param granularity 年或月
 * @returns 目标文件夹路径（`2026` 或 `2026/09`）
 */
export function dateFolder(mtimeMs: number, granularity: 'year' | 'month'): string {
  const date = new Date(mtimeMs)
  const year = String(date.getFullYear())
  if (granularity === 'year') return year
  const month = String(date.getMonth() + 1).padStart(2, '0')
  return `${year}/${month}`
}

/**
 * 生成移动计划（spec §3.4）：分类 + 冲突重命名（含同批次已分配名）
 * @param entries 桌面根目录条目
 * @param options 规则选项
 * @param occupied 已占用名映射（key = 目标目录相对路径 lowercase，值 = 文件名 lowercase 集合）
 * @returns 移动计划；条目超 MAX_ENTRIES 时抛出由调用方转错误码
 */
export function planMoves(
  entries: readonly ScanEntry[],
  options: TidyOptions,
  occupied: ReadonlyMap<string, ReadonlySet<string>>
): { moves: MovePlan[]; skipped: number } {
  const moves: MovePlan[] = []
  let skipped = 0
  /** 目标目录 → 本批次已分配名（lowercase），避免批内撞名 */
  const assigned = new Map<string, Set<string>>()

  for (const entry of entries) {
    if (moves.length >= MAX_ENTRIES) break
    const folder =
      options.mode === 'date'
        ? dateFolder(entry.mtimeMs, options.dateGranularity)
        : classifyType(entry.name, options)
    if (folder === null) {
      skipped += 1
      continue
    }
    const dirKey = folder.toLowerCase()
    const used = new Set<string>([...(occupied.get(dirKey) ?? []), ...(assigned.get(dirKey) ?? [])])
    const target = uniqueFileName(used, entry.name)
    if (!assigned.has(dirKey)) assigned.set(dirKey, new Set())
    assigned.get(dirKey)?.add(target.toLowerCase())
    moves.push({ name: entry.name, target: `${folder}/${target}`, folder })
  }
  return { moves, skipped }
}
