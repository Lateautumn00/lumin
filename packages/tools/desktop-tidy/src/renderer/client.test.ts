/**
 * @file renderer client 单测（mock window.lumin，验证通道名与参数）
 * @author cuilanchao
 * @date 2026-12-04
 * @description 六通道封装 + revealPath/cancel 走白名单 bridge 的契约
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  cancel,
  config,
  execute,
  onTaskEvent,
  plan,
  revealPath,
  scan,
  setConfig,
  undo
} from './client'
import { DEFAULT_OPTIONS } from '../schema'

const invoke = vi.fn(async (channel: string) => {
  if (channel === 'desktop-tidy:scan') {
    return { desktop: 'C:/Desktop', entries: [], excluded: 0 }
  }
  if (channel === 'desktop-tidy:config') {
    return { ...DEFAULT_OPTIONS, hasJournal: false }
  }
  if (channel.endsWith(':execute') || channel.endsWith(':undo')) return { taskId: 't1' }
  return {}
})
const onTask = vi.fn(() => () => undefined)

beforeEach(() => {
  invoke.mockClear()
  onTask.mockClear()
  vi.stubGlobal('window', { lumin: { invoke, onTaskEvent: onTask } })
})

describe('desktop-tidy renderer client', () => {
  it('scan 走 desktop-tidy:scan', async () => {
    const result = await scan()
    expect(invoke).toHaveBeenCalledWith('desktop-tidy:scan')
    expect(result.desktop).toBe('C:/Desktop')
  })

  it('plan 携带 entries + options', async () => {
    await plan({ entries: [], options: DEFAULT_OPTIONS })
    expect(invoke).toHaveBeenCalledWith('desktop-tidy:plan', {
      entries: [],
      options: DEFAULT_OPTIONS
    })
  })

  it('execute 携带 moves 并返回 taskId', async () => {
    const { taskId } = await execute([{ name: 'a.png', target: '图片/a.png', folder: '图片' }])
    expect(taskId).toBe('t1')
    expect(invoke).toHaveBeenCalledWith('desktop-tidy:execute', {
      moves: [{ name: 'a.png', target: '图片/a.png', folder: '图片' }]
    })
  })

  it('undo 走 desktop-tidy:undo', async () => {
    await undo()
    expect(invoke).toHaveBeenCalledWith('desktop-tidy:undo')
  })

  it('config / setConfig 走对应通道', async () => {
    const conf = await config()
    expect(conf.hasJournal).toBe(false)
    await setConfig(DEFAULT_OPTIONS)
    expect(invoke).toHaveBeenLastCalledWith('desktop-tidy:set-config', DEFAULT_OPTIONS)
  })

  it('cancel 走壳通用 lumin:task:cancel', async () => {
    await cancel('t9')
    expect(invoke).toHaveBeenCalledWith('lumin:task:cancel', { taskId: 't9' })
  })

  it('revealPath 走壳 bridge（不占通道）', async () => {
    const reveal = vi.fn(async () => undefined)
    vi.stubGlobal('window', { lumin: { invoke, onTaskEvent: onTask, revealPath: reveal } })
    await revealPath('C:/Desktop')
    expect(reveal).toHaveBeenCalledWith('C:/Desktop')
    expect(invoke).not.toHaveBeenCalled()
  })

  it('onTaskEvent 透传订阅并返回退订', () => {
    const off = onTaskEvent(() => undefined)
    expect(onTask).toHaveBeenCalledTimes(1)
    expect(typeof off).toBe('function')
  })
})
