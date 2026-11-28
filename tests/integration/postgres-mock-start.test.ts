import { expect, it } from 'vitest'
import { site } from '../../src/config/site'
import { createPostgresMockJobs } from '../../src/server/platform/postgres-mock-jobs'
import { createPostgresMockStartStore } from '../../src/server/platform/database/postgres-mock-start-store'
import { createNativeNotifications } from '../../src/server/platform/native-notifications'
import { setupInitialSubmission } from './submission-initial-contract'
import { createAccountS3Fixture } from './native-account-s3-fixture'

/** 实际准入、原生退款与成熟SDK；只将poll入队动作作为可控失败边界。 */
async function fixture() {
  const h = await setupInitialSubmission('postgres', false), s3 = await createAccountS3Fixture()
  const style = site.styles[0], duration = site.durations[0], queued: number[] = []
  let queueError: Error | undefined
  try {
    await h.database.execute("UPDATE generations SET provider='mock',template_id=$1,duration_id=$2 WHERE id='generation'", [style.id, duration.id])
    const source = style.sources[duration.id]; if (!source) throw new Error('Missing configured mock source')
    await s3.storage.put(`templates/${source}`, new Response('actual mock source').body!, 'video/mp4')
    const jobs = createPostgresMockJobs({ pool: h.pool!, storage: s3.storage,
      notifications: createNativeNotifications(h.pool!, { email: { siteUrl: 'http://localhost' }, adminEmails: '', chatWebhookUrl: undefined }),
      queue: { async enqueue(_message, delay) { if (queueError) throw queueError; queued.push(delay ?? 0) } } })
    return { h, jobs, s3, queued, source, failQueue(error?: Error) { queueError = error },
      async row() { return h.database.first("SELECT status,attempts,provider_request_id,provider_meta,started_at,updated_at FROM generations WHERE id='generation'") },
      async close() { try { await s3.close() } finally { await h.close() } } }
  } catch (error) { try { await s3.close() } finally { await h.close() }; throw error }
}

it('queued mock原子启动，入队原错后重投仅续poll不重写时间或attempts', async () => {
  const f = await fixture()
  try {
    const error = new Error('Synthetic queue unavailable'); f.failQueue(error)
    await expect(f.jobs.submit('generation')).rejects.toBe(error)
    const row = await f.row(); expect(row).toMatchObject({ status: 'processing', attempts: 1, provider_request_id: 'mock_generation' })
    f.failQueue(); expect(await f.jobs.submit('generation')).toBe('polled')
    expect(await f.row()).toEqual(row); expect(f.queued).toEqual([2])
    expect(await f.h.database.query('SELECT * FROM generation_submissions')).toEqual([])
    await f.jobs.finishOwnedMock('owner', 'generation', 2)
    const object = await f.s3.storage.get('outputs/owner/generation.mp4')
    expect(object).not.toBeNull(); expect(await new Response(object!.body).text()).toBe('actual mock source')
  } finally { await f.close() }
})

it('真实PG并发mock准入只有一次更新，退款沿原请求只执行一次', async () => {
  const f = await fixture()
  try {
    await f.h.database.execute("UPDATE generations SET provider_meta=$1 WHERE id='generation'", ['{"mockOutcome":"fail"}'])
    expect(await Promise.all([f.jobs.submit('generation'), f.jobs.submit('generation')])).toEqual(['polled', 'polled'])
    expect(await f.row()).toMatchObject({ attempts: 1 })
    await f.h.database.execute("UPDATE generations SET provider_meta=jsonb_set(provider_meta::jsonb,'{readyAt}','0'::jsonb)::text WHERE id='generation'")
    expect(await f.jobs.poll('generation')).toBe('failed')
    expect(await f.jobs.poll('generation')).toBe('ineligible')
    expect(await f.h.database.first("SELECT status,refunded FROM generations WHERE id='generation'"))
      .toEqual({ status: 'failed', refunded: 1 })
    expect(await f.h.database.query("SELECT delta FROM credit_ledger WHERE reason='generation_refund'")).toEqual([{ delta: 10 }])
  } finally { await f.close() }
})

it('锁后拒绝禁用owner、pending/跨账户上传以及已清理任务，保持原行', async () => {
  for (const sql of ["UPDATE users SET status='banned' WHERE id='owner'", "UPDATE uploads SET write_state='pending' WHERE id='upload:owner'",
    "UPDATE uploads SET user_id='other' WHERE id='upload:owner'", "UPDATE generations SET removed_at='2035' WHERE id='generation'"]) {
    const f = await fixture()
    try {
      await f.h.database.execute(sql); const before = await f.row()
      expect(await f.jobs.submit('generation')).toBe('ineligible'); expect(await f.row()).toEqual(before); expect(f.queued).toEqual([])
    } finally { await f.close() }
  }
})

it('真实约束错误保持driver原错并回滚整个mock启动', async () => {
  const f = await fixture()
  try {
    await f.h.database.execute("ALTER TABLE generations ADD CONSTRAINT mock_start_probe CHECK (provider_request_id IS NULL)")
    const before = await f.row()
    await expect(createPostgresMockStartStore(f.h.pool!).startQueued('generation', '2035-06-01T00:00:04.000Z'))
      .rejects.toMatchObject({ code: '23514', constraint: 'mock_start_probe' })
    expect(await f.row()).toEqual(before)
  } finally { await f.close() }
})
