import { createD1SingleJobs } from '../../src/server/platform/d1-single-jobs'
import { createFalProvider } from '../../src/server/video/fal'
import { createNanoapiProvider } from '../../src/server/video/nanoapi'
import { createYirProvider } from '../../src/server/video/yir'
import { expect, it } from 'vitest'
import { postgresYirFixture } from './postgres-yir-jobs-fixture'

it('D1具体Yir从queued经scene/Files真实上传/video到SDK成片，零实际费用不被估算覆盖', async () => {
  const f = await postgresYirFixture('d1')
  try {
    expect(await f.jobs.submit('generation')).toBe('polled')
    const initial = [...f.calls]
    f.removeScene(); expect(await f.jobs.submit('generation')).toBe('polled'); expect(f.calls).toEqual(initial)
    expect(await f.jobs.poll('generation')).toBe('polled'); expect(f.uploaded()).toEqual(f.scene)
    expect(await f.h.database.query("SELECT stage,phase,request_id FROM generation_submissions WHERE generation_id='generation' ORDER BY stage"))
      .toEqual([{ stage: 'scene', phase: 'accepted', request_id: 'scene' }, { stage: 'video', phase: 'accepted', request_id: 'video' }])
    const video = f.calls.length
    expect(await f.jobs.poll('generation')).toBe('succeeded'); expect(f.stored()).toEqual(f.movie)
    expect(f.calls.slice(video)).toEqual(['GET /v1/jobs/video/status', 'GET /v1/jobs/video', 'GET /movie', 'PUT /bucket/outputs/owner/generation.mp4'])
    expect(await f.h.database.first("SELECT status,provider_cost_cents,refunded FROM generations WHERE id='generation'"))
      .toEqual({ status: 'succeeded', provider_cost_cents: 0, refunded: 0 })
    expect(await f.h.database.query('SELECT template,status FROM email_outbox')).toEqual([{ template: 'generation_succeeded', status: 'skipped' }])
    expect(f.calls.filter(call => call === 'POST /v1/images/generations')).toHaveLength(1)
    expect(f.calls.filter(call => call === 'POST /v1/videos/generations')).toHaveLength(1)
    const calls = [...f.calls]; expect(await f.jobs.poll('generation')).toBe('ineligible'); expect(f.calls).toEqual(calls)
    expect(f.queued).toEqual([20, 20, 20])
  } finally { await f.close() }
})

it('D1具体video提交结果未知时只续排，不重新查scene、注册Files或重发付费POST', async () => {
  const f = await postgresYirFixture('d1')
  try {
    expect(await f.jobs.submit('generation')).toBe('polled'); f.dropVideo()
    await expect(f.jobs.poll('generation')).rejects.toBeInstanceOf(Error)
    expect(await f.h.database.first("SELECT phase,request_id FROM generation_submissions WHERE stage='video' AND generation_id='generation'"))
      .toEqual({ phase: 'unknown', request_id: null })
    const calls = [...f.calls]; expect(await f.jobs.poll('generation')).toBe('pending'); expect(f.calls).toEqual(calls)
    expect(f.queued).toEqual([20, 20]); expect(f.stored()).toBeUndefined()
  } finally { await f.close() }
})

for (const providerId of ['fal', 'nanoapi', 'yir'] as const) {
  it(`D1具体${providerId} single唯一实际POST、只读GET及对象完成`, async () => {
    const f = await postgresYirFixture('d1')
    try {
      f.removeScene()
      await f.h.database.execute('UPDATE generations SET provider=? WHERE id=?', [providerId, 'generation'])
      const config = { ...f.resources.config, FAL_KEY: 'synthetic-fal', NANOAPI_API_KEY: 'synthetic-nano', YIR_API_KEY: 'synthetic-yir' }
      const providers = { fal: createFalProvider(config, f.resources.transport),
        nanoapi: createNanoapiProvider(config, f.resources.transport), yir: createYirProvider(config, f.resources.transport) }
      const jobs = createD1SingleJobs({ ...f.resources.options, db: f.h.d1!, providerId, provider: providers[providerId] })
      expect(await jobs.submit('generation')).toBe('polled')
      const submitted = [...f.calls]
      expect(await jobs.submit('generation')).toBe('polled'); expect(f.calls).toEqual(submitted)
      expect(await jobs.poll('generation')).toBe('succeeded')
      expect(f.stored()).toEqual(f.movie)
      expect(await f.h.database.first("SELECT provider,status,attempts,refunded FROM generations WHERE id='generation'"))
        .toEqual({ provider: providerId, status: 'succeeded', attempts: 1, refunded: 0 })
      expect(f.calls.filter(call => call.startsWith('POST '))).toHaveLength(1)
    } finally { await f.close() }
  })
}
