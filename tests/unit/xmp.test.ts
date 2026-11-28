import { describe, expect, it } from 'vitest'
import {
  buildXmpBox,
  buildXmpPacket,
  inspectForXmp,
  parseXmpAiInfo,
  readXmpFromBlob,
  scanTopLevelBoxes,
  type XmpFields,
} from '#/lib/xmp'

const fields: XmpFields = {
  generationId: 'gen_AbC123-xyz_',
  brand: 'ShrimpReel',
  model: 'fal-ai/wan/v2.2-14b/animate/replace',
  provider: 'fal',
  createdAt: '2026-11-01T10:00:00.000Z',
  verifyUrl: 'https://example.com/verify?id=gen_AbC123-xyz_',
}

function box(type: string, payloadSize: number, size?: number) {
  const out = new Uint8Array(8 + payloadSize)
  new DataView(out.buffer).setUint32(0, size ?? out.length)
  out.set(new TextEncoder().encode(type), 4)
  out.fill(0x2a, 8)
  return out
}

function concat(...parts: Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

// ftyp + moov + mdat，最后一个 box 有明确长度
const mp4 = () => concat(box('ftyp', 16), box('moov', 100), box('mdat', 5000))

describe('XMP 包与 box', () => {
  it('box：大小、uuid 类型、XMP UUID 正确；XMP 带 AI 来源类型和生成 id，且不含个人信息', () => {
    const packet = buildXmpPacket(fields)
    const bytes = buildXmpBox(packet)
    const view = new DataView(bytes.buffer)
    expect(view.getUint32(0)).toBe(bytes.length)
    expect(new TextDecoder().decode(bytes.subarray(4, 8))).toBe('uuid')
    expect(Array.from(bytes.subarray(8, 24), (b) => b.toString(16).padStart(2, '0')).join('')).toBe('be7acfcb97a942e89c71999491e3afac')
    expect(new TextDecoder().decode(bytes.subarray(24))).toBe(packet)
    expect(packet).toContain('trainedAlgorithmicMedia')
    expect(packet).toContain('<xmp:CreateDate>2026-11-01T10:00:00.000Z</xmp:CreateDate>')
    expect(packet).toContain('fal-ai/wan/v2.2-14b/animate/replace via fal')
    expect(packet).not.toMatch(/@/)
  })

  it('XMP 可解析：读回生成 id 和来源类型；转义字符不破坏结构；非本站格式返回 null', () => {
    const info = parseXmpAiInfo(buildXmpPacket({ ...fields, brand: 'A<B>&"C"' }))
    expect(info).toEqual({ generationId: 'gen_AbC123-xyz_', digitalSourceType: 'http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia' })
    expect(parseXmpAiInfo('<x:xmpmeta></x:xmpmeta>')).toBeNull()
    expect(parseXmpAiInfo('<aivideo:GenerationId>../../etc</aivideo:GenerationId>')).toBeNull()
  })
})

describe('顶层 box 遍历', () => {
  const read = (data: Uint8Array) => async (offset: number, length: number) => data.slice(offset, offset + length)

  it('列出顶层 box；64 位 largesize 和 size=0 都能识别', async () => {
    const large = new Uint8Array(24)
    const view = new DataView(large.buffer)
    view.setUint32(0, 1)
    large.set(new TextEncoder().encode('free'), 4)
    view.setUint32(12, 24)
    const data = concat(box('ftyp', 8), large, box('mdat', 20, 0))
    const scan = await scanTopLevelBoxes(read(data), data.length)
    expect(scan.ok).toBe(true)
    expect(scan.boxes.map((b) => [b.type, b.size, b.extendsToEnd])).toEqual([
      ['ftyp', 16, false],
      ['free', 24, false],
      ['mdat', 28, true],
    ])
  })

  it('box 长度越界、尾部残缺都判 invalid，不无限循环', async () => {
    const truncated = concat(box('ftyp', 8), box('mdat', 20, 500))
    expect(await scanTopLevelBoxes(read(truncated), truncated.length)).toMatchObject({ ok: false, reason: 'invalid' })
    const trailing = concat(box('ftyp', 8), new Uint8Array([1, 2, 3]))
    expect(await scanTopLevelBoxes(read(trailing), trailing.length)).toMatchObject({ ok: false, reason: 'invalid' })
  })

  it('inspectForXmp：可追加 / 已有标记 / size=0 / 不是 MP4', async () => {
    const plain = mp4()
    expect(await inspectForXmp(read(plain), plain.length)).toEqual({ kind: 'appendable' })
    const tagged = concat(plain, buildXmpBox(buildXmpPacket(fields)))
    expect(await inspectForXmp(read(tagged), tagged.length)).toMatchObject({ kind: 'has_xmp' })
    const open = concat(box('ftyp', 8), box('mdat', 100, 0))
    expect(await inspectForXmp(read(open), open.length)).toEqual({ kind: 'unsupported', reason: 'open_ended' })
    const other = concat(box('moov', 8), box('mdat', 8))
    expect(await inspectForXmp(read(other), other.length)).toEqual({ kind: 'unsupported', reason: 'not_mp4' })
  })

  it('浏览器侧：从 Blob 里读出 XMP，没标记的文件返回 null', async () => {
    const tagged = concat(mp4(), buildXmpBox(buildXmpPacket(fields)))
    const xmp = await readXmpFromBlob(new Blob([tagged]))
    expect(parseXmpAiInfo(xmp!)?.generationId).toBe(fields.generationId)
    expect(await readXmpFromBlob(new Blob([mp4()]))).toBeNull()
    expect(await readXmpFromBlob(new Blob([new Uint8Array([1, 2, 3])]))).toBeNull()
  })
})
