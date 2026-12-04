/**
 * @file 磁力链接解析纯函数（Q86/M87 方案 §5.1 M-P；核心纯函数 ≥80% 覆盖率口径）
 * @author cuilanchao
 * @date 2026-12-03
 * @description Magnet URI（BEP 3/52/53）→ 结构化字段：btih hex/base32 归一、btmh v2 hash、
 *              dn 解码、tr 多值收集、so 文件索引展开。非法输入返回 null，由调用方抛 MAG_INVALID_URI。
 *              解析产物仅用于校验与展示——引擎侧仍透传原始 URI 交 parse-torrent/webtorrent 复解析。
 */

/** 解析产物（字段均可空：v1/v2 hash 至少存在其一，否则整体 null） */
export interface ParsedMagnet {
  /** v1 infohash（`urn:btih:`，40 位小写 hex；base32 已归一） */
  infoHash: string | null
  /** v2 infohash（`urn:btmh:1220<64hex>`，BEP 52；无则 null） */
  infoHashV2: string | null
  /** dn 显示名（percent-decode 后；缺失为 null） */
  displayName: string | null
  /** tr tracker 列表（保持原序，含重复项） */
  trackers: string[]
  /** so= 文件索引展开（如 `0,2,4,6-8` → [0,2,4,6,7,8]；缺失或全非法为 null） */
  select: number[] | null
}

/** 40 位 hex v1 hash */
const BTIH_HEX_RE = /^[0-9a-f]{40}$/i
/** 32 位 base32 v1 hash（RFC 4648 字母表 A-Z2-7） */
const BTIH_BASE32_RE = /^[A-Z2-7]{32}$/
/** btmh：multihash 前缀 1220（sha2-256，32 字节）+ 64 位 hex */
const BTMH_RE = /^1220[0-9a-f]{64}$/i
/** base32 字母表（索引即 5bit 值） */
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

/**
 * RFC 4648 base32 → 小写 hex（32 字符 = 160bit = 20 字节，恰为 40 hex）
 * @param input 32 位 base32 串（调用方已做字符集校验）
 */
function base32ToHex(input: string): string {
  let buffer = 0
  let bits = 0
  let hex = ''
  for (const ch of input) {
    buffer = (buffer << 5) | BASE32_ALPHABET.indexOf(ch)
    bits += 5
    if (bits >= 8) {
      bits -= 8
      hex += ((buffer >> bits) & 0xff).toString(16).padStart(2, '0')
      // 只保留未消费位，避免 32 位按位运算溢出
      buffer &= (1 << bits) - 1
    }
  }
  return hex
}

/**
 * 展开 BEP 53 so= 选择区间（`0,2,4,6-8` → [0,2,4,6,7,8]，0 起始、含区间）
 * @param raw `so=` 原始值
 * @returns 索引数组；无任何合法项返回 null
 */
function parseSelect(raw: string): number[] | null {
  const indices: number[] = []
  for (const token of raw.split(',')) {
    const trimmed = token.trim()
    if (trimmed === '') continue
    const range = /^(\d+)-(\d+)$/.exec(trimmed)
    if (range !== null) {
      const from = Number(range[1])
      const to = Number(range[2])
      if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || to < from) continue
      for (let i = from; i <= to; i += 1) indices.push(i)
      continue
    }
    if (/^\d+$/.test(trimmed)) {
      const index = Number(trimmed)
      if (Number.isSafeInteger(index)) indices.push(index)
    }
  }
  return indices.length > 0 ? indices : null
}

/**
 * 解析 Magnet URI。参数顺序无关（BEP 规范），percent-decode 交给 URLSearchParams。
 * @param raw 用户输入（前后空白会被裁剪）
 * @returns 解析产物；非磁力/无 xt/两代 hash 均非法时返回 null
 */
export function parseMagnet(raw: string): ParsedMagnet | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed.toLowerCase().startsWith('magnet:?')) return null
  const queryIndex = trimmed.indexOf('?')
  if (queryIndex < 0) return null

  let params: URLSearchParams
  try {
    params = new URLSearchParams(trimmed.slice(queryIndex + 1))
  } catch {
    return null
  }

  let infoHash: string | null = null
  let infoHashV2: string | null = null
  for (const xt of params.getAll('xt')) {
    const topic = xt.toLowerCase()
    if (topic.startsWith('urn:btih:')) {
      const value = xt.slice('urn:btih:'.length)
      if (BTIH_HEX_RE.test(value)) {
        infoHash = value.toLowerCase()
      } else if (BTIH_BASE32_RE.test(value.toUpperCase())) {
        infoHash = base32ToHex(value.toUpperCase())
      }
    } else if (topic.startsWith('urn:btmh:')) {
      // 剥 multihash 前缀 1220（sha2-256，32 字节）后仅保留 64 位 hex hash
      const value = xt.slice('urn:btmh:'.length)
      if (BTMH_RE.test(value)) infoHashV2 = value.slice(4).toLowerCase()
    }
  }
  // 至少一代 hash 合法才算可解析磁力
  if (infoHash === null && infoHashV2 === null) return null

  const displayName = params.get('dn')
  const selectRaw = params.get('so')
  return {
    infoHash,
    infoHashV2,
    displayName: displayName !== null && displayName !== '' ? displayName : null,
    trackers: params.getAll('tr'),
    select: selectRaw !== null ? parseSelect(selectRaw) : null
  }
}
