/**
 * @file 规则引擎单测（spec/desktop-tidy.md §3/§8，覆盖率 ≥80%）
 * @author cuilanchao
 * @date 2026-12-04
 * @description 排除项 / 类型分类优先级 / 日期分组 / 计划生成与冲突重命名
 */
import { describe, expect, it } from 'vitest'
import { OTHERS_FOLDER, dateFolder, isExcluded, planMoves, classifyType } from './rules'
import { DEFAULT_OPTIONS, MAX_ENTRIES, type ScanEntry, type TidyOptions } from './schema'

/** 构造条目 */
function entry(name: string, mtimeMs = Date.UTC(2026, 5, 15)): ScanEntry {
  return { name, size: 1, mtimeMs }
}

/** 默认选项覆盖 */
function options(overrides: Partial<TidyOptions> = {}): TidyOptions {
  return { ...DEFAULT_OPTIONS, ...overrides }
}

describe('isExcluded（spec §2 排除项）', () => {
  it('desktop.ini 大小写不敏感', () => {
    expect(isExcluded('desktop.ini')).toBe(true)
    expect(isExcluded('Desktop.INI')).toBe(true)
    expect(isExcluded('desktop.ini.txt')).toBe(false)
  })

  it('.lnk 快捷方式一律排除', () => {
    expect(isExcluded('微信.lnk')).toBe(true)
    expect(isExcluded('APP.LNK')).toBe(true)
    expect(isExcluded('link.txt')).toBe(false)
  })

  it('点开头文件排除', () => {
    expect(isExcluded('.gitignore')).toBe(true)
    expect(isExcluded('.env.local')).toBe(true)
    expect(isExcluded('a.txt')).toBe(false)
  })
})

describe('classifyType（spec §3.2 优先级）', () => {
  it('预设 7 类命中', () => {
    const cases: Array<[string, string]> = [
      ['报告.pdf', '文档'],
      ['照片.JPG', '图片'],
      ['视频.mp4', '视频'],
      ['歌曲.flac', '音频'],
      ['备份.zip', '压缩包'],
      ['main.ts', '代码'],
      ['未知文件.xyz', OTHERS_FOLDER]
    ]
    for (const [name, folder] of cases) {
      expect(classifyType(name, options())).toBe(folder)
    }
  })

  it('扩展名大小写不敏感', () => {
    expect(classifyType('A.PNG', options())).toBe('图片')
    expect(classifyType('B.Py', options())).toBe('代码')
  })

  it('自定义规则优先于预设', () => {
    const opts = options({
      customRules: [{ exts: ['pdf'], target: '合同', enabled: true }]
    })
    expect(classifyType('报告.pdf', opts)).toBe('合同')
    // 自定义未启用 → 回落预设
    const disabled = options({
      customRules: [{ exts: ['pdf'], target: '合同', enabled: false }]
    })
    expect(classifyType('报告.pdf', disabled)).toBe('文档')
  })

  it('多条自定义规则按列表顺序取第一条命中', () => {
    const opts = options({
      customRules: [
        { exts: ['pdf', 'doc'], target: '第一批', enabled: true },
        { exts: ['pdf'], target: '第二批', enabled: true }
      ]
    })
    expect(classifyType('x.pdf', opts)).toBe('第一批')
  })

  it('includeOthers=false 时未命中返回 null（跳过）', () => {
    expect(classifyType('未知.xyz', options({ includeOthers: false }))).toBeNull()
    // 命中预设仍返回
    expect(classifyType('a.png', options({ includeOthers: false }))).toBe('图片')
  })

  it('无扩展名文件 → 其他（或跳过）', () => {
    expect(classifyType('README', options())).toBe(OTHERS_FOLDER)
    expect(classifyType('README', options({ includeOthers: false }))).toBeNull()
  })
})

describe('dateFolder（spec §3.3）', () => {
  it('按月分组为 年/月 两层', () => {
    const ts = new Date(2026, 0, 5).getTime()
    expect(dateFolder(ts, 'month')).toBe('2026/01')
  })

  it('按年分组单层', () => {
    const ts = new Date(2026, 11, 31).getTime()
    expect(dateFolder(ts, 'year')).toBe('2026')
  })

  it('本地时区取值（12 月不跨年）', () => {
    const ts = new Date(2025, 11, 31, 23, 59).getTime()
    expect(dateFolder(ts, 'month')).toBe('2025/12')
  })
})

describe('planMoves（spec §3.4）', () => {
  const empty = new Map<string, Set<string>>()

  it('类型模式生成 folder/target', () => {
    const { moves, skipped } = planMoves([entry('a.png'), entry('b.xyz')], options(), empty)
    expect(skipped).toBe(0)
    expect(moves).toEqual([
      { name: 'a.png', target: '图片/a.png', folder: '图片' },
      { name: 'b.xyz', target: '其他/b.xyz', folder: '其他' }
    ])
  })

  it('includeOthers=false 时跳过未命中并计数', () => {
    const { moves, skipped } = planMoves(
      [entry('a.png'), entry('b.xyz')],
      options({ includeOthers: false }),
      empty
    )
    expect(moves).toHaveLength(1)
    expect(skipped).toBe(1)
  })

  it('日期模式按 mtime 分组', () => {
    const ts = new Date(2026, 2, 10).getTime()
    const { moves } = planMoves([entry('a.txt', ts)], options({ mode: 'date' }), empty)
    expect(moves[0]?.target).toBe('2026/03/a.txt')
  })

  it('目标目录已占用 → (1) 后缀', () => {
    const occupied = new Map([['图片', new Set(['a.png'])]])
    const { moves } = planMoves([entry('a.png')], options(), occupied)
    expect(moves[0]?.target).toBe('图片/a (1).png')
  })

  it('同批次撞名（大小写不同源）→ 批内去重', () => {
    // Windows 大小写不敏感：同目录不会出现 A.png 与 a.png，用目标目录已占用模拟批内分配
    const occupied = new Map([['图片', new Set(['a.png'.toLowerCase()])]])
    const { moves } = planMoves([entry('a.png')], options(), occupied)
    expect(moves[0]?.target).toBe('图片/a (1).png')
  })

  it('空计划 skipped 全计（date 模式必有目标，用 type 跳过场景）', () => {
    const { moves, skipped } = planMoves(
      [entry('x.xyz'), entry('y.bin')],
      options({ includeOthers: false }),
      empty
    )
    expect(moves).toHaveLength(0)
    expect(skipped).toBe(2)
  })

  it('条目数达上限时截断', () => {
    const entries = Array.from({ length: MAX_ENTRIES + 10 }, (_, i) => entry(`f${i}.txt`))
    const { moves } = planMoves(entries, options(), empty)
    expect(moves).toHaveLength(MAX_ENTRIES)
  })
})
