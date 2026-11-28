import { afterEach, expect, it, vi } from 'vitest'
import { prepareCompletion } from '#/server/generations/prepare-completion'
import { PermanentOutputError } from '#/server/generations/output-processing'
import type { GenerationRow } from '#/server/domain/rows'

const row = { id: 'g' } as GenerationRow
const command = { generationId: 'g', userId: 'u', outputKey: 'out', costCents: 37, now: 'now', expectedRequestId: 'request' }
afterEach(() => vi.restoreAllMocks())

it('暂时处理故障原样抛出前已记录真实成本，不能以成功掩盖', async () => {
  const recordCostIfMissing = vi.fn(async () => {})
  const error = new Error('review offline')
  await expect(prepareCompletion({ recordCostIfMissing }, async () => {
    expect(recordCostIfMissing).toHaveBeenCalledWith(command)
    throw error
  }, row, command)).rejects.toBe(error)
})

it('拒绝类别保留内部诊断，用户消息不包含服务商类别', async () => {
  const log = vi.spyOn(console, 'warn').mockImplementation(() => {})
  expect(await prepareCompletion({ recordCostIfMissing: async () => {} },
    async () => ({ allowed: false, reason: 'sexual' }), row, command))
    .toEqual({ code: 'output_rejected', message: 'Output review rejected the video' })
  expect(log).toHaveBeenCalledWith('Output review rejected', { generationId: 'g', reason: 'sexual' })
})

it('永久错误保留原Error供排查，交给既有失败退款路径', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  const error = new PermanentOutputError('bad media', { cause: new Error('decoder') })
  expect(await prepareCompletion({ recordCostIfMissing: async () => {} }, async () => { throw error }, row, command))
    .toEqual({ code: 'invalid_output', message: 'bad media' })
  expect(log).toHaveBeenCalledWith('Permanent output processing failure', { generationId: 'g' }, error)
})
