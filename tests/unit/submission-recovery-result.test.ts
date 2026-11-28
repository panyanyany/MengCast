import { expect, it, vi } from 'vitest'
import { createVideoJobHandlers } from '../../src/server/generations/video-job-handlers'
import type { GenerationRow } from '../../src/server/domain/rows'

/** 结果区分“不需要处理”与“付费结果待核对”，不能用true伪装恢复成功。 */
it('缺失任务和旧付费任务返回不同的恢复结果', async () => {
  let row: GenerationRow | null = null
  const reportUnknown = vi.fn(), submit = vi.fn()
  const jobs = { submit, poll: vi.fn() }
  const handlers = createVideoJobHandlers({ readGeneration: async () => row, readInitial: async () => null,
    singles: { fal: jobs, nanoapi: jobs, yir: jobs }, yir: jobs, mock: jobs, reportUnknown })
  expect(await handlers.restoreSubmission('missing')).toBe('terminal')
  row = { provider: 'fal', status: 'processing', attempts: 1, provider_request_id: null,
    removed_at: null, expired_at: null } as GenerationRow
  expect(await handlers.restoreSubmission('paid')).toBe('awaiting-reconciliation')
  expect(submit).not.toHaveBeenCalled()
  expect(reportUnknown).toHaveBeenCalledWith('paid', 'fal')
  row = { ...row, provider: 'mock' }
  expect(await handlers.restoreSubmission('mock')).toBe('not-applicable')
})
