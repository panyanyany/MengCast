import { describe, expect, it, vi } from 'vitest'
import { createOutputModerator, frameTimes, outputModerationMode } from '#/server/output-moderation'
import type { GenerationRow } from '#/server/domain/rows'

const row = { id: 'gen_test',duration_seconds: 6,provider_meta: null } as GenerationRow

describe('输出审核能力与失败边界', () => {
  it('未知模式及生产mock立即报错；旧配置缺省off', () => {
    expect(outputModerationMode({})).toBe('off')
    expect(() => outputModerationMode({ OUTPUT_MODERATION: 'other' })).toThrow()
    expect(() => outputModerationMode({ OUTPUT_MODERATION: 'mock',APP_ENV: 'production' })).toThrow()
    expect(frameTimes(6)).toEqual([1,3,4.8])
  })
  it('拒绝后停止抽帧，不继续审核后续帧', async () => {
    const frame = vi.fn(async () => new Uint8Array([1]))
    const frames = async function* () { for (let i = 0; i < 3; i++) yield await frame() }
    const checkImage = vi.fn(async () => ({ allowed: false,reason: 'unsafe' }))
    const moderate = createOutputModerator({ OUTPUT_MODERATION: 'frames' },{ frames,checkImage })
    expect(await moderate(row,'key')).toMatchObject({ allowed: false })
    expect(frame).toHaveBeenCalledTimes(1)
  })
  it('抽帧及审核依赖异常保留原对象，不降级为审核通过', async () => {
    const error = new Error('extractor unavailable')
    const moderate = createOutputModerator({ OUTPUT_MODERATION: 'frames' },{ frames: async function* () { yield await Promise.reject(error) },checkImage: async () => ({ allowed: true }) })
    await expect(moderate(row,'key')).rejects.toBe(error)
  })
  it('mock可拒绝输出，off不调用任何外部能力', async () => {
    const frames = vi.fn(), checkImage = vi.fn()
    expect(await createOutputModerator({ OUTPUT_MODERATION: 'mock',APP_ENV: 'development' },{ frames,checkImage })({ ...row,provider_meta: '{"mockOutcome":"output_reject"}' },'key')).toMatchObject({ allowed: false })
    expect(await createOutputModerator({}, { frames,checkImage })(row,'key')).toEqual({ allowed: true })
    expect(frames).not.toHaveBeenCalled()
  })
})
