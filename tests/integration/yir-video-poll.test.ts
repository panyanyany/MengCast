import { describe, expect, it } from 'vitest'
import { videoPollFixture } from './yir-video-poll-fixture'

for (const backend of ['d1', 'postgres'] as const) describe(`${backend} Yir独立video完成`, () => {
  it('实际SDK写入成片、冻结scene加实际video费用，只通知一次，终态重放零外发', async () => {
    const f = await videoPollFixture(backend)
    try {
      expect(await f.run()).toBe('succeeded')
      expect(f.objects.get(f.key)).toEqual(f.bytes)
      expect(await f.h.database.first("SELECT status,provider_cost_cents,output_r2_key FROM generations WHERE id='generation'"))
        .toEqual({ status: 'succeeded', provider_cost_cents: 18, output_r2_key: f.key })
      expect(await f.h.database.query('SELECT template,status FROM email_outbox'))
        .toEqual([{ template: 'generation_succeeded', status: 'skipped' }])
      const before = await f.snapshot(), calls = [...f.calls]
      expect(Object.keys(before)).toHaveLength(19)
      expect(await f.run()).toBe('ineligible'); expect(await f.snapshot()).toEqual(before); expect(f.calls).toEqual(calls)
      expect(f.calls.filter(call => call.startsWith('POST'))).toEqual([])
    } finally { await f.close() }
  })
  it('video实际0覆盖冻结估算；缺失账单只使用首次冻结video成本', async () => {
    for (const actual of [0, null]) {
      const f = await videoPollFixture(backend, 23)
      try {
        f.amount(actual); expect(await f.run()).toBe('succeeded')
        expect(await f.h.database.first("SELECT provider_cost_cents FROM generations WHERE id='generation'"))
          .toEqual({ provider_cost_cents: actual === 0 ? 7 : 30 })
      } finally { await f.close() }
    }
  })
  it('没有实际账单或冻结估算时明确抛错，不下载、入账或伪造零费用', async () => {
    const f = await videoPollFixture(backend)
    try {
      f.amount(null); const before = await f.snapshot()
      await expect(f.run()).rejects.toThrow('Frozen Yir video cost is unavailable')
      expect(await f.snapshot()).toEqual(before); expect(f.objects.size).toBe(0)
      expect(f.calls).toEqual(['GET /v1/jobs/video-remote/status', 'GET /v1/jobs/video-remote'])
    } finally { await f.close() }
  })
  it('pending续排20秒，原created超时先退款且不再查上游', async () => {
    const f = await videoPollFixture(backend)
    try {
      f.state('running'); const queued = f.queued.length
      expect(await f.run()).toBe('pending'); expect(f.queued.slice(queued)).toEqual([20])
      const calls = [...f.calls]; f.now('2035-06-01T00:46:00.000Z')
      expect(await f.run()).toBe('failed'); expect(f.calls).toEqual(calls)
      expect(await f.h.database.first("SELECT status,refunded,error_code FROM generations WHERE id='generation'"))
        .toEqual({ status: 'failed', refunded: 1, error_code: 'timeout' })
      const before = await f.snapshot(); expect(await f.run()).toBe('ineligible'); expect(await f.snapshot()).toEqual(before)
    } finally { await f.close() }
  })
  it('明确video失败只退款一次；协议错误保留原十九表且不当pending', async () => {
    for (const state of ['failed', 'unrecognised']) {
      const f = await videoPollFixture(backend)
      try {
        f.state(state); const before = await f.snapshot(), queued = f.queued.length
        if (state === 'failed') {
          expect(await f.run()).toBe('failed')
          expect(await f.h.database.first("SELECT status,refunded FROM generations WHERE id='generation'"))
            .toEqual({ status: 'failed', refunded: 1 })
          const after = await f.snapshot(); expect(await f.run()).toBe('ineligible'); expect(await f.snapshot()).toEqual(after)
        } else {
          await expect(f.run()).rejects.toThrow('Invalid Yir video protocol'); expect(await f.snapshot()).toEqual(before)
        }
        expect(f.objects.size).toBe(0); expect(f.queued).toHaveLength(queued)
      } finally { await f.close() }
    }
  })
  it('并发完成只有一个通知赢家，同key合法成片不被失败CAS删除', async () => {
    const f = await videoPollFixture(backend)
    try {
      const status = f.deps.provider.status
      let arrived = 0, release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      // 两个真实GET都完成后放行，使两个消费者确实持有同一accepted快照。
      f.deps.provider.status = async (...args) => {
        const result = await status(...args); if (++arrived === 2) release(); await gate; return result
      }
      expect(await Promise.all([f.run(), f.run()])).toEqual(['succeeded', 'succeeded'])
      expect(f.objects.get(f.key)).toEqual(f.bytes)
      expect(f.calls.filter(call => call.startsWith('DELETE'))).toEqual([])
      expect(await f.h.database.query('SELECT template,status FROM email_outbox'))
        .toEqual([{ template: 'generation_succeeded', status: 'skipped' }])
    } finally { await f.close() }
  })
  it('下载落盘后失去完成资格，保留实际成本并经SDK删除无主对象', async () => {
    const f = await videoPollFixture(backend)
    try {
      const write = f.deps.writer.putStream
      f.deps.writer.putStream = async (...args) => {
        await write(...args)
        // 用真实原生退款事务形成晚到下载，完成不能复活失败任务。
        expect(await f.deps.failure.fail({ generationId: 'generation', expectedRequestId: 'video-remote',
          code: 'test_terminal', message: 'Synthetic terminal race', now: f.deps.now() })).toBe(true)
      }
      expect(await f.run()).toBe('discarded'); expect(f.objects.size).toBe(0)
      expect(f.calls.filter(call => call.startsWith('DELETE'))).toEqual([`DELETE /bucket/${f.key}`])
      expect(await f.h.database.first("SELECT status,refunded,provider_cost_cents FROM generations WHERE id='generation'"))
        .toEqual({ status: 'failed', refunded: 1, provider_cost_cents: 18 })
    } finally { await f.close() }
  })
})
