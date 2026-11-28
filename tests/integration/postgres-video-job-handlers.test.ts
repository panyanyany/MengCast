import { expect, it } from 'vitest'
import { createPostgresVideoJobHandlers } from '../../src/server/platform/postgres-video-job-handlers'
import { createNativeNotifications } from '../../src/server/platform/native-notifications'
import { dispatchVideoJob } from '../../src/server/platform/queue'
import { postgresYirFixture } from './postgres-yir-jobs-fixture'

/** 当前站点选mock，历史Yir仍走真实PG和原HTTP/S3，不注入假的业务handler。 */
async function fixture() {
  const f = await postgresYirFixture(), reports: string[] = [], queued: number[] = []
  const handlers = createPostgresVideoJobHandlers({ pool: f.h.pool!, ...f.resources,
    video: { APP_ENV: 'development', VIDEO_PROVIDER: 'mock', SITE_URL: f.resources.config.SITE_URL,
      YIR_API_KEY: 'synthetic-yir', FAL_KEY: 'synthetic-fal', NANOAPI_API_KEY: 'synthetic-nano' },
    outputTransport: f.resources.transport, queue: { async enqueue(_message, delay) { queued.push(delay ?? 0) } },
    notifications: createNativeNotifications(f.h.pool!, { email: { siteUrl: 'http://localhost' }, adminEmails: '', chatWebhookUrl: undefined }),
    reportUnknown: (id, provider) => { reports.push(`${provider}:${id}`) } })
  return { ...f, handlers, reports, queued,
    run: (kind: 'submit' | 'poll') => dispatchVideoJob({ kind, generationId: 'generation' }, handlers) }
}

it('当前mock不改变历史Yir选择，持久scene在配置移除后仍推进到video专用完成', async () => {
  const f = await fixture()
  try {
    await f.run('submit'); f.removeScene(); await f.run('submit')
    await f.run('poll'); await f.run('poll')
    expect(f.stored()).toEqual(f.movie)
    expect(await f.h.database.first("SELECT status,provider_cost_cents FROM generations WHERE id='generation'"))
      .toEqual({ status: 'succeeded', provider_cost_cents: 0 })
    expect(f.reports).toEqual([]); expect(f.queued).toEqual([20, 20, 20])
    const calls = [...f.calls]; await f.run('submit'); await f.run('poll'); expect(f.calls).toEqual(calls)
  } finally { await f.close() }
})

it('mock原生准入只续本地poll，submit死信仍交原退款政策', async () => {
  const f = await fixture()
  try {
    await f.h.database.execute("UPDATE generations SET provider='mock' WHERE id='generation'")
    await f.run('submit')
    expect(await f.h.database.first("SELECT status,attempts,provider_request_id FROM generations WHERE id='generation'"))
      .toEqual({ status: 'processing', attempts: 1, provider_request_id: 'mock_generation' })
    expect(f.calls).toEqual([]); expect(f.queued).toEqual([2]); expect(await f.handlers.restoreSubmission('generation')).toBe('not-applicable')
  } finally { await f.close() }
})

it('旧processing无计划保诊断且零付费，已尝试queued不补建计划', async () => {
  const f = await fixture()
  try {
    for (const status of ['processing', 'queued']) {
      await f.h.database.execute("UPDATE generations SET status=$1,attempts=1 WHERE id='generation'", [status])
      await f.run('submit'); await f.run('poll')
    }
    expect(f.reports).toEqual(Array(4).fill('yir:generation')); expect(f.calls).toEqual([]); expect(f.queued).toEqual([])
    expect(await f.h.database.query('SELECT * FROM generation_submissions')).toEqual([])
    expect(await f.handlers.restoreSubmission('generation')).toBe('awaiting-reconciliation')
  } finally { await f.close() }
})

it('未知持久provider明确报错，不默认Fal或服从当前mock', async () => {
  const f = await fixture()
  try {
    await f.h.database.execute("UPDATE generations SET provider='unsupported' WHERE id='generation'")
    await expect(f.run('submit')).rejects.toThrow('Unsupported persisted video provider')
    expect(f.calls).toEqual([]); expect(f.queued).toEqual([]); expect(f.reports).toEqual([])
  } finally { await f.close() }
})

for (const provider of ['fal', 'nanoapi', 'yir'] as const) it(`实际${provider} single经持久provider分派完成，忽略当前mock选择`, async () => {
  const f = await fixture()
  try {
    f.removeScene()
    await f.h.database.execute("UPDATE generations SET provider=$1 WHERE id='generation'", [provider])
    await f.run('submit'); await f.run('submit'); await f.run('poll')
    expect(f.stored()).toEqual(f.movie)
    expect(await f.h.database.first("SELECT phase,stage,provider FROM generation_submissions WHERE generation_id='generation'"))
      .toEqual({ phase: 'accepted', stage: 'single', provider })
    expect(await f.h.database.first("SELECT status FROM generations WHERE id='generation'"))
      .toEqual({ status: 'succeeded' })
    expect(f.calls.filter(call => call.startsWith('POST'))).toHaveLength(1)
    expect(f.queued).toEqual([20, 20]); expect(f.reports).toEqual([])
  } finally { await f.close() }
})
