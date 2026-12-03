/**
 * @file parse.ts 单测（Q86/M87 方案 §5.3：核心纯函数 ≥80% 覆盖率）
 * @author cuilanchao
 * @date 2026-12-03
 * @description Magnet URI 各形态：hex/base32/btmh/hybrid 归一、dn 解码、tr 多值、so 区间展开、
 *              非法输入矩阵；base32 与独立 bigint 参考实现交叉验证。
 */
import { describe, expect, it } from 'vitest'
import { parseMagnet } from './parse'

/** base32 字母表（与 parse.ts 同源定义，独立算法实现做交叉验证） */
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

/** 参考实现：bigint 直接累乘（与位移实现完全独立，防移位溢出回归） */
function referenceBase32(input: string): string {
  let value = 0n
  for (const ch of input) value = value * 32n + BigInt(B32.indexOf(ch))
  return value.toString(16).padStart(40, '0')
}

describe('parseMagnet', () => {
  it('hex btih + dn 解码 + 多 tracker', () => {
    const parsed = parseMagnet(
      'magnet:?xt=urn:btih:08ADA5A7A6183AAE1E09D831DF6748D566095A10&dn=Sintel%20(2015)&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce&tr=udp%3A%2F%2Fopen.demonii.com%3A1337%2Fannounce'
    )
    expect(parsed).not.toBeNull()
    expect(parsed?.infoHash).toBe('08ada5a7a6183aae1e09d831df6748d566095a10')
    expect(parsed?.infoHashV2).toBeNull()
    expect(parsed?.displayName).toBe('Sintel (2015)')
    expect(parsed?.trackers).toEqual([
      'udp://tracker.opentrackr.org:1337/announce',
      'udp://open.demonii.com:1337/announce'
    ])
    expect(parsed?.select).toBeNull()
  })

  it('base32 btih 归一为 40 位小写 hex', () => {
    const vectors = [
      'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567',
      'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      'MZXW6YTBOIAAAAAAAAAAAAAAAAAAAAAA'
    ]
    for (const base32 of vectors) {
      const parsed = parseMagnet(`magnet:?xt=urn:btih:${base32}`)
      expect(parsed?.infoHash).toBe(referenceBase32(base32))
      expect(parsed?.infoHash).toMatch(/^[0-9a-f]{40}$/)
    }
  })

  it('btmh v2（1220 + 64hex）单独出现', () => {
    const v2 = 'a'.repeat(64)
    const parsed = parseMagnet(`magnet:?xt=urn:btmh:1220${v2}&dn=v2-only`)
    expect(parsed?.infoHash).toBeNull()
    expect(parsed?.infoHashV2).toBe(v2)
    expect(parsed?.displayName).toBe('v2-only')
  })

  it('hybrid：btih 与 btmh 并存（BEP 52）', () => {
    const parsed = parseMagnet(
      'magnet:?xt=urn:btih:dd8255ecdc7ca55fb0bbf81323d87062db1f6d1c&xt=urn:btmh:1220' +
        'b'.repeat(64)
    )
    expect(parsed?.infoHash).toBe('dd8255ecdc7ca55fb0bbf81323d87062db1f6d1c')
    expect(parsed?.infoHashV2).toBe('b'.repeat(64))
  })

  it('so= 文件索引与区间展开（BEP 53）', () => {
    const parsed = parseMagnet(
      'magnet:?xt=urn:btih:dd8255ecdc7ca55fb0bbf81323d87062db1f6d1c&so=0,2,4,6-8'
    )
    expect(parsed?.select).toEqual([0, 2, 4, 6, 7, 8])
  })

  it('so= 混入非法项时丢弃非法项，全非法 → null', () => {
    const hash = 'xt=urn:btih:dd8255ecdc7ca55fb0bbf81323d87062db1f6d1c'
    expect(parseMagnet(`magnet:?${hash}&so=1,x,3-2,5`)?.select).toEqual([1, 5])
    expect(parseMagnet(`magnet:?${hash}&so=abc,-`)?.select).toBeNull()
  })

  it('大小写不敏感 scheme 与首尾空白', () => {
    const parsed = parseMagnet('  MAGNET:?xt=urn:btih:dd8255ecdc7ca55fb0bbf81323d87062db1f6d1c  ')
    expect(parsed?.infoHash).toBe('dd8255ecdc7ca55fb0bbf81323d87062db1f6d1c')
  })

  it('非法输入矩阵 → null', () => {
    const bad = [
      '',
      '   ',
      'https://example.com/x',
      'magnet:', // 无 xt
      'magnet:?dn=no-hash',
      'magnet:?xt=urn:btih:zz8255ecdc7ca55fb0bbf81323d87062db1f6d1c', // 非 hex 字符
      'magnet:?xt=urn:btih:dd8255ecdc7ca55fb0bbf81323d87062db1f6d1', // 39 位
      'magnet:?xt=urn:btih:not-base32-32-characters-here!!',
      'magnet:?xt=urn:btmh:ffff' + 'a'.repeat(64), // 错误 multihash 前缀
      'magnet:?xt=urn:btih:' + 'a'.repeat(63) // 63 位（非 40/32/64 合法形态）
    ]
    for (const input of bad) expect(parseMagnet(input), input).toBeNull()
    // 非字符串入参（运行时脏数据）
    expect(parseMagnet(undefined as unknown as string)).toBeNull()
    expect(parseMagnet(123 as unknown as string)).toBeNull()
  })

  it('dn 缺失或为空串 → null', () => {
    const hash = 'magnet:?xt=urn:btih:dd8255ecdc7ca55fb0bbf81323d87062db1f6d1c'
    expect(parseMagnet(hash)?.displayName).toBeNull()
    expect(parseMagnet(`${hash}&dn=`)?.displayName).toBeNull()
  })

  it('参数顺序无关（dn/tr 在 xt 前）', () => {
    const parsed = parseMagnet(
      'magnet:?dn=BBB&tr=udp%3A%2F%2Fa.example%3A80%2Fannounce&xt=urn:btih:dd8255ecdc7ca55fb0bbf81323d87062db1f6d1c'
    )
    expect(parsed?.infoHash).toBe('dd8255ecdc7ca55fb0bbf81323d87062db1f6d1c')
    expect(parsed?.displayName).toBe('BBB')
    expect(parsed?.trackers).toEqual(['udp://a.example:80/announce'])
  })
})
