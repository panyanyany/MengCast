import { expect, it, vi } from 'vitest'
import { runMediaRetention, type MediaRetentionDependencies } from '../../src/server/media-retention'

const now = '2035-02-10T00:00:00.000Z'

/** 只在编排边界观测预算和基础故障；删除及原子事务由真实双库专项验证。 */
function dependencies(): MediaRetentionDependencies {
  return { userId: 'owner', candidates: { uploads: vi.fn(async () => []), outputs: vi.fn(async () => []) },
    recovery: { dueIds: vi.fn(async () => []), claimAttempt: vi.fn(async () => null) },
    upload: { claimUpload: vi.fn(async () => ({ kind: 'ineligible' as const })) },
    output: { claimOutput: vi.fn(async () => ({ kind: 'ineligible' as const })) },
    executor: { objects: { delete: vi.fn(async () => {}) },
      query: { findOperation: vi.fn(async () => null), findByReport: vi.fn(async () => null), listTargets: vi.fn(async () => []) },
      finish: { finishRetention: vi.fn(async () => { throw new Error('Unexpected finish') }) } },
  }
}

it('恢复优先且三类独立20预算，NULL认领不中断，用户范围和截止时间原样传递', async () => {
  const deps = dependencies(), order: string[] = []
  const ids = Array.from({ length: 20 }, (_, i) => `op:${i}`)
  deps.recovery.dueIds = vi.fn(async () => { order.push('recovery'); return ids })
  deps.candidates.uploads = vi.fn(async () => { order.push('uploads'); return ['upload'] })
  deps.candidates.outputs = vi.fn(async () => { order.push('outputs'); return ['generation'] })
  expect(await runMediaRetention(deps, { now, uploadBefore: 'upload-cutoff', outputBefore: 'output-cutoff' }))
    .toEqual({ uploads: 0, outputs: 0 })
  expect(order).toEqual(['recovery', 'uploads', 'outputs'])
  expect(deps.recovery.dueIds).toHaveBeenCalledWith({ eligibleBefore: '2035-02-09T23:55:00.000Z', limit: 20 })
  expect(deps.recovery.claimAttempt).toHaveBeenCalledTimes(20)
  expect(deps.candidates.uploads).toHaveBeenCalledWith({ eligibleBefore: 'upload-cutoff', limit: 20, userId: 'owner' })
  expect(deps.candidates.outputs).toHaveBeenCalledWith({ eligibleBefore: 'output-cutoff', limit: 20, userId: 'owner' })
  expect(deps.upload.claimUpload).toHaveBeenCalledWith({ uploadId: 'upload', eligibleBefore: 'upload-cutoff', now })
  expect(deps.output.claimOutput).toHaveBeenCalledWith({ generationId: 'generation', eligibleBefore: 'output-cutoff', now })
  expect(deps.executor.objects.delete).not.toHaveBeenCalled()
})

it('禁用新到期不禁prepared恢复，基础候选错误保留原对象与堆栈', async () => {
  const deps = dependencies(), original = new Error('database unavailable')
  await runMediaRetention(deps, { now, uploadBefore: null, outputBefore: null })
  expect(deps.recovery.dueIds).toHaveBeenCalledTimes(1)
  expect(deps.candidates.uploads).not.toHaveBeenCalled()
  expect(deps.candidates.outputs).not.toHaveBeenCalled()
  deps.recovery.dueIds = vi.fn(async () => { throw original })
  await expect(runMediaRetention(deps, { now, uploadBefore: 'cutoff', outputBefore: 'cutoff' })).rejects.toBe(original)
  expect(original.stack).toContain('database unavailable')
  expect(deps.candidates.uploads).not.toHaveBeenCalled()
})
