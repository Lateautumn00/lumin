import { describe, expect, it } from 'vitest'
import {
  MAX_BATCH_FILES,
  extensionOf,
  isAudioExtension,
  isVideoExtension,
  normalizeExtension,
  probePayloadSchema,
  processPayloadSchema,
  setOutputDirPayloadSchema,
  trimRangeError
} from './schema'

describe('扩展名归一', () => {
  it('大小写与点前缀归一', () => {
    expect(normalizeExtension('.MP4')).toBe('mp4')
    expect(normalizeExtension('WebM')).toBe('webm')
    expect(normalizeExtension('mp3')).toBe('mp3')
  })

  it('不在白名单返回 null', () => {
    expect(normalizeExtension('png')).toBeNull()
    expect(normalizeExtension('')).toBeNull()
  })

  it('从路径取扩展名（目录中的点不误判）', () => {
    expect(extensionOf('C:\\a.b\\样例 视频.MKV')).toBe('mkv')
    expect(extensionOf('/tmp/a.b/c')).toBeNull()
    expect(extensionOf('C:\\dir.with.dots\\file')).toBeNull()
  })

  it('视频扩展名判定', () => {
    expect(isVideoExtension('mp4')).toBe(true)
    expect(isVideoExtension('mp3')).toBe(false)
  })

  it('音频扩展名判定', () => {
    expect(isAudioExtension('mp3')).toBe(true)
    expect(isAudioExtension('flac')).toBe(true)
    expect(isAudioExtension('mp4')).toBe(false)
  })
})

describe('probe schema', () => {
  it('文件列表非空且上限', () => {
    expect(probePayloadSchema.safeParse({ files: ['a.mp4'] }).success).toBe(true)
    expect(probePayloadSchema.safeParse({ files: [] }).success).toBe(false)
    const tooMany = Array.from({ length: MAX_BATCH_FILES + 1 }, (_, i) => `f${i}.mp4`)
    expect(probePayloadSchema.safeParse({ files: tooMany }).success).toBe(false)
  })
})

describe('process discriminated union', () => {
  /** 格式转换默认参数（就近覆盖） */
  const transcode = (overrides: Record<string, unknown> = {}) => ({
    format: 'webm',
    mode: 'encode',
    quality: 'high',
    codec: 'h264',
    resolution: { kind: 'original' },
    fps: 0,
    videoBitrateKbps: 0,
    audioBitrateKbps: 192,
    removeAudio: false,
    ...overrides
  })

  it('五模式合法入参均通过', () => {
    const base = { files: ['a.mp4'], outputDir: 'C:\\out' }
    expect(
      processPayloadSchema.safeParse({
        ...base,
        mode: 'transcode',
        options: transcode()
      }).success
    ).toBe(true)
    expect(
      processPayloadSchema.safeParse({
        ...base,
        mode: 'trim',
        options: { startSec: 0.5, endSec: 2, fastCopy: false }
      }).success
    ).toBe(true)
    expect(
      processPayloadSchema.safeParse({
        ...base,
        mode: 'extract-audio',
        options: { format: 'flac', bitrate: 320 }
      }).success
    ).toBe(true)
    expect(
      processPayloadSchema.safeParse({
        ...base,
        mode: 'audio-convert',
        options: { format: 'mp3', bitrate: 192, sampleRate: 0, channels: 0 }
      }).success
    ).toBe(true)
    expect(
      processPayloadSchema.safeParse({
        ...base,
        mode: 'compress',
        options: { level: 'medium', maxHeight: 720 }
      }).success
    ).toBe(true)
  })

  it('extract-audio 采样率/声道：缺省补 0、显式值通过、非法值拒绝（M90）', () => {
    const base = { files: ['a.mp4'], outputDir: 'C:\\out', mode: 'extract-audio' as const }
    // 缺省 → default(0)
    const defaulted = processPayloadSchema.safeParse({
      ...base,
      options: { format: 'mp3', bitrate: 192 }
    })
    expect(defaulted.success).toBe(true)
    if (defaulted.success && defaulted.data.mode === 'extract-audio') {
      expect(defaulted.data.options.sampleRate).toBe(0)
      expect(defaulted.data.options.channels).toBe(0)
    }
    // 显式值通过
    expect(
      processPayloadSchema.safeParse({
        ...base,
        options: { format: 'wav', bitrate: 128, sampleRate: 48000, channels: 2 }
      }).success
    ).toBe(true)
    // 非法采样率 / 声道拒绝
    expect(
      processPayloadSchema.safeParse({
        ...base,
        options: { format: 'mp3', bitrate: 192, sampleRate: 32000, channels: 0 }
      }).success
    ).toBe(false)
    expect(
      processPayloadSchema.safeParse({
        ...base,
        options: { format: 'mp3', bitrate: 192, sampleRate: 0, channels: 3 }
      }).success
    ).toBe(false)
  })

  it('八容器 / 七音频格式均被接受', () => {
    const base = { files: ['a.mp4'], outputDir: 'C:\\out' }
    for (const format of ['mp4', 'mkv', 'webm', 'mov', 'avi', 'flv', 'ts', 'm4v']) {
      const codec =
        format === 'webm' || format === 'avi' || format === 'flv' || format === 'ts'
          ? 'h264'
          : 'h265'
      expect(
        processPayloadSchema.safeParse({
          ...base,
          mode: 'transcode',
          options: transcode({ format, codec })
        }).success
      ).toBe(true)
    }
    for (const format of ['mp3', 'm4a', 'wav', 'flac', 'ogg', 'aac', 'opus']) {
      expect(
        processPayloadSchema.safeParse({
          ...base,
          mode: 'audio-convert',
          options: { format, bitrate: 192, sampleRate: 48000, channels: 2 }
        }).success
      ).toBe(true)
    }
  })

  it('非法组合被拒（webm+H.265 / 奇数自定义分辨率 / 非法音频格式）', () => {
    const base = { files: ['a.mp4'], outputDir: 'C:\\out' }
    expect(
      processPayloadSchema.safeParse({
        ...base,
        mode: 'transcode',
        options: transcode({ format: 'webm', codec: 'h265' })
      }).success
    ).toBe(false)
    expect(
      processPayloadSchema.safeParse({
        ...base,
        mode: 'transcode',
        options: transcode({
          format: 'mp4',
          codec: 'h264',
          resolution: { kind: 'custom', width: 641, height: 360 }
        })
      }).success
    ).toBe(false)
    expect(
      processPayloadSchema.safeParse({
        ...base,
        mode: 'audio-convert',
        options: { format: 'wma', bitrate: 192, sampleRate: 0, channels: 0 }
      }).success
    ).toBe(false)
  })

  it('remux 模式跳过编码器组合校验', () => {
    const base = { files: ['a.mp4'], outputDir: 'C:\\out' }
    expect(
      processPayloadSchema.safeParse({
        ...base,
        mode: 'transcode',
        options: transcode({ format: 'avi', codec: 'h265', mode: 'remux' })
      }).success
    ).toBe(true)
  })

  it('非法码率 / 分辨率上限被拒', () => {
    const base = { files: ['a.mp4'], outputDir: 'C:\\out' }
    expect(
      processPayloadSchema.safeParse({
        ...base,
        mode: 'extract-audio',
        options: { format: 'mp3', bitrate: 256 }
      }).success
    ).toBe(false)
    expect(
      processPayloadSchema.safeParse({
        ...base,
        mode: 'compress',
        options: { level: 'medium', maxHeight: 999 }
      }).success
    ).toBe(false)
  })

  it('截取结束时间超 24h 被拒', () => {
    expect(
      processPayloadSchema.safeParse({
        files: ['a.mp4'],
        outputDir: 'C:\\out',
        mode: 'trim',
        options: { startSec: 0, endSec: 24 * 60 * 60 + 1, fastCopy: false }
      }).success
    ).toBe(false)
  })
})

describe('trimRangeError', () => {
  it('结束必须大于开始', () => {
    expect(trimRangeError({ startSec: 5, endSec: 5, fastCopy: false })).not.toBeNull()
    expect(trimRangeError({ startSec: 5, endSec: 4, fastCopy: false })).not.toBeNull()
  })

  it('合法区间返回 null', () => {
    expect(trimRangeError({ startSec: 0.5, endSec: 2, fastCopy: true })).toBeNull()
  })

  it('超过 24 小时被拒', () => {
    expect(trimRangeError({ startSec: 0, endSec: 24 * 60 * 60 + 1, fastCopy: false })).toBe(
      '截取片段不能超过 24 小时'
    )
  })
})

describe('set-output-dir schema', () => {
  it('空串被拒', () => {
    expect(setOutputDirPayloadSchema.safeParse({ outputDir: '' }).success).toBe(false)
    expect(setOutputDirPayloadSchema.safeParse({ outputDir: 'C:\\out' }).success).toBe(true)
  })
})
