import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ALL_FORMATS, BufferSource, Input } from 'mediabunny'
import { site } from '#/config/site'
import { createOutputProcessing, PermanentOutputError, MAX_MUSIC_INPUT_BYTES } from '#/server/generations/output-processing'
import { readXmpFromBlob } from '#/lib/xmp'
import type { GenerationRow } from '#/server/domain/rows'
import type { OutputStorage } from '#/server/generations/output-storage'

const video = new Uint8Array(readFileSync('tests/fixtures/video-6s.mp4'))
const audio = new Uint8Array(readFileSync('tests/fixtures/music-6s.m4a'))
const row = { id: 'gen_1234567890123456',template_id: site.styles[0].id,duration_id: site.durations[0].id,provider: 'mock',created_at: '2026-11-04T10:00:00Z' } as GenerationRow
const settings = site.styles[0] as { music: Readonly<Record<string,string>> | null }
afterEach(() => { settings.music = null; (site.aiMetadata as { enabled: boolean }).enabled = false; vi.restoreAllMocks() })

/** 内存版本存储核对条件覆盖；纯媒体处理仍使用真实MP4和AAC。 */
function fixture() {
  let bytes = video, version = 'v1'
  const storage: OutputStorage = {
    async head() { return { size: bytes.length,etag: version } },
    async read(_key,etag,range) {
      if (etag !== version) return null
      const part = range ? bytes.slice(range.offset,range.offset+range.length) : bytes
      return { size: part.length,etag,body: new Blob([new Uint8Array(part)]).stream() }
    },
    async replace(_key,etag,body,length) {
      if (etag !== version) return false
      bytes = new Uint8Array(await new Response(body).arrayBuffer())
      expect(bytes.length).toBe(length); version+='x'; return true
    },
  }
  return { storage,bytes: () => bytes }
}

describe('成片统一处理顺序及版本保护', () => {
  it('混流成功后审核，使用真实音轨而不重新编码视频', async () => {
    settings.music = { [row.duration_id]: 'music.m4a' }
    const f = fixture()
    const moderate = vi.fn(async () => {
      const input = new Input({ source: new BufferSource(f.bytes()),formats: ALL_FORMATS })
      try { expect(await input.getPrimaryAudioTrack()).not.toBeNull() } finally { input.dispose() }
      return { allowed: true as const }
    })
    const process = createOutputProcessing({ objects: f.storage,templates: { get: async () => ({ size: audio.length,body: new Blob([new Uint8Array(audio)]).stream(),contentType: 'audio/mp4' }) },moderate,siteUrl: 'https://example.test' })
    expect(await process(row,'out')).toEqual({ allowed: true as const })
    expect(moderate).toHaveBeenCalledOnce()
  })
  it('音乐配置缺少对象必须报错，不能返回原片冒充处理成功', async () => {
    settings.music = { [row.duration_id]: 'missing.m4a' }
    const f = fixture(), moderate = vi.fn()
    await expect(createOutputProcessing({ objects: f.storage,templates: { get: async () => null },moderate,siteUrl: 'https://example.test' })(row,'out')).rejects.toBeInstanceOf(PermanentOutputError)
    expect(moderate).not.toHaveBeenCalled()
  })
  it('审核通过后流式追加XMP，重试不重复追加', async () => {
    (site.aiMetadata as { enabled: boolean }).enabled = true
    const f = fixture()
    const process = createOutputProcessing({ objects: f.storage,templates: { get: async () => null },moderate: async () => ({ allowed: true as const }),siteUrl: 'https://example.test' })
    await process(row,'out')
    const firstSize = f.bytes().length
    const info = await readXmpFromBlob(new Blob([new Uint8Array(f.bytes())]))
    expect(info).toContain(`<aivideo:GenerationId>${row.id}</aivideo:GenerationId>`)
    await process(row,'out')
    expect(f.bytes().length).toBe(firstSize)
  })
  it('输入各自合法但合计超预算时不读视频或音乐，原片继续审核', async () => {
    settings.music = { [row.duration_id]: 'music.m4a' }
    const f = fixture(), cancel = vi.fn(), read = vi.spyOn(f.storage, 'read')
    f.storage.head = async () => ({ size: MAX_MUSIC_INPUT_BYTES / 2, etag: 'v1' })
    const stream = new ReadableStream<Uint8Array>({ cancel })
    const moderate = vi.fn(async () => ({ allowed: true as const }))
    const process = createOutputProcessing({ objects: f.storage,
      templates: { get: async () => ({ size: MAX_MUSIC_INPUT_BYTES / 2 + 1, body: stream, contentType: 'audio/mp4' }) },
      moderate, siteUrl: 'https://example.test' })
    expect(await process(row, 'out')).toEqual({ allowed: true })
    expect(read).not.toHaveBeenCalled()
    expect(cancel).toHaveBeenCalledOnce()
    expect(moderate).toHaveBeenCalledOnce()
  })
  it('条件覆盖失败保留错误，不能继续成功完成', async () => {
    settings.music = { [row.duration_id]: 'music.m4a' }
    const f = fixture(); f.storage.replace = async () => false
    await expect(createOutputProcessing({ objects: f.storage,templates: { get: async () => ({ size: audio.length,body: new Blob([new Uint8Array(audio)]).stream(),contentType: 'audio/mp4' }) },moderate: async () => ({ allowed: true as const }),siteUrl: 'https://example.test' })(row,'out')).rejects.toThrow('Output changed')
  })
})
