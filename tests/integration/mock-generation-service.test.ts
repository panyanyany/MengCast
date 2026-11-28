import { expect, it } from 'vitest'
import { setupMockGeneration } from './mock-generation-fixture'
import { finishOwnedMock } from '../../src/server/generations/mock-generation-service'

for (const backend of ['d1', 'postgres'] as const) {
  it(`${backend}输出拒绝只退款一次且不公开成片；未知审核故障保留重试资格`, async () => {
    const f = await setupMockGeneration(backend)
    try {
      const error = new Error('review service unavailable')
      f.deps.prepareOutput = async () => { throw error }
      await expect(f.finish(1)).rejects.toBe(error)
      expect(await f.h.database.first("SELECT status,refunded,output_r2_key FROM generations WHERE id='generation'"))
        .toEqual({ status: 'processing',refunded: 0,output_r2_key: null })
      f.deps.prepareOutput = async () => ({ allowed: false,reason: 'unsafe' })
      await f.finish(5)
      expect(await f.h.read({ userId: 'owner',orderId: 'missing',generationId: 'generation' }))
        .toMatchObject({ balance: 20,ledger: 20,grants: 20,generation: 'failed' })
      expect(await f.h.database.query("SELECT delta FROM credit_ledger WHERE reason='generation_refund'"))
        .toEqual([{ delta: 10 }])
      expect(await f.h.database.first("SELECT output_r2_key,provider_cost_cents,error_code FROM generations WHERE id='generation'"))
        .toEqual({ output_r2_key: null,provider_cost_cents: 0,error_code: 'output_rejected' })
    } finally { await f.close() }
  })
  it(`${backend}后处理持续故障至死信退款仍保留非零成本，退款仅一次`, async () => {
    const f = await setupMockGeneration(backend)
    try {
      const status = f.deps.provider.status
      f.deps.provider.status = async (...args) => {
        const result = await status(...args)
        return result.state === 'completed' ? { ...result, costCents: 37 } : result
      }
      const error = new Error('review unavailable')
      f.deps.prepareOutput = async () => { throw error }
      await expect(f.finish(1)).rejects.toBe(error)
      expect(await f.h.database.first("SELECT provider_cost_cents,status FROM generations WHERE id='generation'"))
        .toEqual({ provider_cost_cents: 37, status: 'processing' })
      // 模拟运输层重试耗尽调用同一真实退款store，不伪造成功终态。
      const command = { generationId: 'generation', code: 'dead_letter', message: 'retries exhausted', now: '2035-06-01T00:02:00.000Z' }
      expect(await f.deps.failure.fail(command)).toBe(true)
      expect(await f.deps.failure.fail(command)).toBe(false)
      expect(await f.h.database.first("SELECT provider_cost_cents,status,refunded FROM generations WHERE id='generation'"))
        .toEqual({ provider_cost_cents: 37, status: 'failed', refunded: 1 })
      expect(await f.h.database.query("SELECT delta FROM credit_ledger WHERE reason='generation_refund'"))
        .toEqual([{ delta: 10 }])
    } finally { await f.close() }
  })
  for (const count of [1, 5]) it(`${backend}finish实际${count}路轮询，唯一完成通知且复制模板字节`, async () => {
    const f = await setupMockGeneration(backend)
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let task: Promise<void> | undefined
    try {
      f.onPut(() => gate)
      const before = await f.snapshot(); expect(Object.keys(before)).toHaveLength(19)
      task = f.finish(count)
      await expect.poll(f.putCount, { timeout: 3000 }).toBe(count)
      release(); await task
      expect(f.pollCount()).toBe(count); expect(f.deleted).toEqual([])
      expect(f.objects.get('outputs/owner/generation.mp4')).toEqual(f.bytes)
      expect(f.objects.get('templates/source.mp4')).toEqual(f.bytes)
      const after = await f.snapshot()
      const expectedGeneration = { ...before.generations.find(row => row.id === 'generation'), status: 'succeeded',
        provider_meta: { mockOutcome: null, readyAt: 0, sourceKey: 'templates/source.mp4', kept: '中文' },
        output_r2_key: 'outputs/owner/generation.mp4', provider_cost_cents: 0,
        completed_at: '2035-06-01T00:01:00.000Z', updated_at: '2035-06-01T00:01:00.000Z' }
      // 通知的生成ID/实际运行时间单独校验，其余18张责任/账务表必须独立保持。
      expect({ ...after, email_outbox: before.email_outbox }).toEqual({ ...before,
        generations: before.generations.map(row => row.id === 'generation' ? expectedGeneration : row) })
      expect(await f.h.database.query('SELECT dedupe_key,template,status,to_email,user_id FROM email_outbox')).toEqual([
        { dedupe_key: 'generation_succeeded:generation', template: 'generation_succeeded', status: 'skipped', to_email: 'owner@example.test', user_id: 'owner' },
      ])
      expect(after.email_outbox).toHaveLength(1)
      for (const userId of ['owner', 'other']) expect(await f.h.read({ userId, orderId: 'missing', generationId: userId === 'owner' ? 'generation' : 'other-generation' }))
        .toMatchObject({ balance: 10, ledger: 10, grants: 10 })
      const puts = f.putCount(); expect(await f.run()).toBe('ineligible')
      expect(await f.snapshot()).toEqual(after); expect(f.putCount()).toBe(puts)
    } finally { release(); await task?.catch(() => {}); await f.close() }
  })
  it(`${backend}pending恰45分钟仍2s续排，超过1ms真实原路退款一次`, async () => {
    const f = await setupMockGeneration(backend)
    try {
      f.now('2035-06-01T00:45:00.000Z'); expect(await f.run()).toBe('pending')
      expect(f.queued).toEqual([{ generationId: 'generation', delay: 2 }])
      f.now('2035-06-01T00:45:00.001Z'); expect(await f.run()).toBe('failed')
      expect(await f.h.read({ userId: 'owner', orderId: 'missing', generationId: 'generation' })).toMatchObject({ balance: 20, ledger: 20, grants: 20 })
      expect(await f.h.database.query("SELECT idempotency_key,delta FROM credit_ledger WHERE reason='generation_refund'"))
        .toEqual([{ idempotency_key: 'generation_refund:generation', delta: 10 }])
      const after = await f.snapshot(); await f.run(); expect(await f.snapshot()).toEqual(after)
      expect(after.email_outbox).toHaveLength(1); expect(f.putCount()).toBe(0)
    } finally { await f.close() }
  })
  it(`${backend}模板缺失真实唯一退款/失败通知，非enqueue成功`, async () => {
    const f = await setupMockGeneration(backend)
    try {
      f.objects.clear(); await f.finish(5)
      expect(await f.h.read({ userId: 'owner', orderId: 'missing', generationId: 'generation' })).toMatchObject({ balance: 20, ledger: 20, grants: 20, generation: 'failed' })
      expect(await f.h.database.query('SELECT dedupe_key,template,status FROM email_outbox')).toEqual([
        { dedupe_key: 'generation_failed:generation', template: 'generation_failed', status: 'skipped' },
      ])
      const after = await f.snapshot(); await f.run(); expect(await f.snapshot()).toEqual(after)
      expect(f.queued).toEqual([]); expect(f.putCount()).toBe(0)
    } finally { await f.close() }
  })
  it(`${backend}真实mock失败状态原路退回，终态重放不再通知`, async () => {
    const f = await setupMockGeneration(backend)
    try {
      await f.h.database.execute(`UPDATE generations SET provider_meta=${f.h.d1 ? '?' : '$1'} WHERE id='generation'`,
        ['{"mockOutcome":"fail","readyAt":0,"sourceKey":"templates/source.mp4"}'])
      expect(await f.run()).toBe('failed')
      expect(await f.h.read({ userId: 'owner', orderId: 'missing', generationId: 'generation' })).toMatchObject({ balance: 20, ledger: 20, grants: 20 })
      const after = await f.snapshot(); await f.run(); expect(await f.snapshot()).toEqual(after)
      expect(after.email_outbox).toHaveLength(1); expect(f.putCount()).toBe(0)
    } finally { await f.close() }
  })
  for (const phase of ['get', 'put'] as const) it(`${backend}存储${phase}原Error-stack不写成功/退款`, async () => {
    const f = await setupMockGeneration(backend)
    try {
      await f.deps.arm.armOwned('owner', 'generation'); const before = await f.snapshot()
      const error = new Error('Storage failure'), stack = error.stack
      f.failStorage(phase, error); await expect(f.run()).rejects.toBe(error); expect(error.stack).toBe(stack)
      expect(await f.snapshot()).toEqual(before); expect(f.deleted).toEqual([])
    } finally { await f.close() }
  })
  it(`${backend}PUT后失资格补费用再删除，不生成成功通知`, async () => {
    const f = await setupMockGeneration(backend)
    try {
      f.onPut(async () => { await f.h.database.execute("UPDATE generations SET removed_at='removed' WHERE id='generation'") })
      await f.deps.arm.armOwned('owner', 'generation'); expect(await f.run()).toBe('discarded')
      expect(f.deleted).toEqual(['outputs/owner/generation.mp4']); expect(f.objects.has('outputs/owner/generation.mp4')).toBe(false)
      expect(await f.h.database.first("SELECT provider_cost_cents FROM generations WHERE id='generation'")).toEqual({ provider_cost_cents: 0 })
      expect((await f.snapshot()).email_outbox).toEqual([])
    } finally { await f.close() }
  })
  it(`${backend}wrong owner404零写，terminal arm可改meta但实际poll不复制`, async () => {
    const f = await setupMockGeneration(backend)
    try {
      const before = await f.snapshot(); await expect(finishOwnedMock(f.deps, 'other', 'generation', 5)).rejects.toMatchObject({ status: 404 })
      expect(await f.snapshot()).toEqual(before)
      await f.h.database.execute("UPDATE generations SET status='succeeded' WHERE id='generation'")
      await f.finish(5); expect(f.pollCount()).toBe(0); expect(f.putCount()).toBe(0)
      expect((await f.snapshot()).email_outbox).toEqual([])
    } finally { await f.close() }
  })
  it(`${backend}旧request在status后变更CAS拒绝续排；坏JSON原错不兜底`, async () => {
    const f = await setupMockGeneration(backend)
    try {
      f.onStatus(async () => { await f.h.database.execute("UPDATE generations SET provider_request_id='new' WHERE id='generation'") })
      expect(await f.run()).toBe('pending'); expect(f.queued).toEqual([])
      await f.h.database.execute("UPDATE generations SET provider_meta='{broken' WHERE id='generation'")
      await expect(f.run()).rejects.toBeInstanceOf(SyntaxError); expect(f.putCount()).toBe(0)
    } finally { await f.close() }
  })
}
