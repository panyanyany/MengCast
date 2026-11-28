import { expect, it } from 'vitest'
import { recoverStaleJobs } from '../../src/server/job-recovery'
import { createPostgresJobRecoveryStore } from '../../src/server/platform/database/postgres-job-recovery-store'
import { createPostgresGenerationSubmissionStore } from '../../src/server/platform/database/postgres-generation-submission-store'
import { createPostgresGenerationFailureStore } from '../../src/server/platform/database/postgres-generation-failure-store'
import { createPostgresGenerationCreateStore } from '../../src/server/platform/database/postgres-generation-create-store'
import { applyPostgresLedger } from '../../src/server/platform/database/postgres-credits'
import { withPostgresAccountTransaction } from '../../src/server/platform/database/postgres-transactions'
import { createNativeNotifications } from '../../src/server/platform/native-notifications'
import { enqueueGenerationFailureNotification } from '../../src/server/notifications'
import { failGeneration } from '../../src/server/generation-failure'
import type { VideoJobMessage } from '../../src/server/platform/queue'
import { setupInitialSubmission, initialPlan } from './submission-initial-contract'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'
import { observeRecoveryDriver } from './takedown-recovery-store-contract'

const now = Date.parse('2035-06-01T01:00:00.000Z')
const stale = '2035-06-01T00:54:59.999Z', recent = '2035-06-01T00:30:00.000Z'
/** 复用真实准入及通知出箱；不创建假付费provider或伪造余额。 */
async function fixture() {
  const h = await setupInitialSubmission('postgres', false)
  try {
    await h.database.execute("UPDATE generations SET updated_at=$1,created_at=$2 WHERE id='generation'", [stale, recent])
    await h.database.execute("UPDATE generations SET updated_at=$1 WHERE id='other-generation'", [new Date(now).toISOString()])
    const messages: VideoJobMessage[] = [], unknown: { id: string; provider: string }[] = []
    const notification = createNativeNotifications(h.pool!, { email: { siteUrl: 'https://fixture.example' }, adminEmails: '', chatWebhookUrl: undefined })
    const failure = createPostgresGenerationFailureStore(h.pool!)
    const deps = { store: createPostgresJobRecoveryStore(h.pool!),
      enqueue: async (message: VideoJobMessage) => { messages.push(message) },
      fail: (id: string, code: string, message: string) => failGeneration({ store: failure,
        notifyFinished: id => enqueueGenerationFailureNotification(notification, id) }, id, code, message),
      reportUnknown: (id: string, provider: string) => { unknown.push({ id, provider }) } }
    return { h, deps, messages, unknown, run: () => recoverStaleJobs(deps, now), close: h.close,
      async snapshot(): Promise<Record<string, Record<string, unknown>[]>> {
        return { ...await recoveryStoreSnapshot(h), generation_submissions:
          await h.database.query<Record<string, unknown>>('SELECT * FROM generation_submissions ORDER BY generation_id,stage'),
          generation_scene_files: await h.database.query<Record<string, unknown>>('SELECT * FROM generation_scene_files ORDER BY generation_id') }
      } }
  } catch (error) { await h.close(); throw error }
}

for (const status of ['queued', 'processing'] as const) it(`${status}五分钟严格边界且仅补原消息不改19表`, async () => {
  const f = await fixture()
  try {
    await f.h.database.execute("UPDATE generations SET status=$1,provider_request_id=$2,updated_at=$3 WHERE id='generation'",
      [status, status === 'processing' ? 'remote' : null, '2035-06-01T00:55:00.000Z'])
    const before = await f.snapshot(); expect(Object.keys(before)).toHaveLength(19)
    await f.run(); expect(f.messages).toEqual([])
    await f.h.database.execute("UPDATE generations SET updated_at=$1 WHERE id='generation'", [stale])
    const eligible = await f.snapshot(); await f.run()
    expect(f.messages).toEqual([{ kind: status === 'queued' ? 'submit' : 'poll', generationId: 'generation' }])
    expect(await f.snapshot()).toEqual(eligible); expect(f.unknown).toEqual([])
  } finally { await f.close() }
})
for (const phase of ['prepared', 'accepted', 'inflight', 'unknown', 'retired', 'absent'] as const) {
  it(`processing无request的${phase}事实仅prepared/accepted可补submit`, async () => {
    const f = await fixture()
    try {
      if (phase !== 'absent') {
        await createPostgresGenerationSubmissionStore(f.h.pool!).prepare(initialPlan())
        if (phase === 'retired') await f.h.database.execute(`UPDATE generation_submissions
          SET retired_at=$1,endpoint=NULL,raw_body=NULL,continuation_body=NULL,result_meta=NULL`, [recent])
        else if (phase !== 'prepared') await f.h.database.execute(`UPDATE generation_submissions SET phase=$1,claim_token='claim',
          request_id=$2,result_meta=$3,accepted_at=$4`, [phase, phase === 'accepted' ? 'remote' : null,
          phase === 'accepted' ? '{}' : null, phase === 'accepted' ? recent : null])
      }
      // 明确持久历史窗口：尚未应用request，但processing与stale事实已存在。
      await f.h.database.execute("UPDATE generations SET status='processing',attempts=1 WHERE id='generation'")
      const before = await f.snapshot(); await f.run()
      const recoverable = phase === 'prepared' || phase === 'accepted'
      expect(f.messages).toEqual(recoverable ? [{ kind: 'submit', generationId: 'generation' }] : [])
      expect(f.unknown).toEqual(recoverable ? [] : [{ id: 'generation', provider: 'fal' }])
      expect(await f.snapshot()).toEqual(before)
    } finally { await f.close() }
  })
}
it('非Fal未知提交只诊断，终态不扫描，未知不会盲POST', async () => {
  const f = await fixture()
  try {
    await f.h.database.execute("UPDATE generations SET status='processing',provider='nanoapi' WHERE id='generation'")
    const before = await f.snapshot(); await f.run()
    expect(f.messages).toEqual([]); expect(f.unknown).toEqual([{ id: 'generation', provider: 'nanoapi' }])
    expect(await f.snapshot()).toEqual(before)
    for (const status of ['succeeded', 'failed']) {
      await f.h.database.execute("UPDATE generations SET status=$1 WHERE id='generation'", [status]); f.unknown.length = 0
      await f.run(); expect(f.messages).toEqual([]); expect(f.unknown).toEqual([])
    }
  } finally { await f.close() }
})
it('45分钟严格边界，超1ms真实原路退款和唯一入箱，终态重放不写', async () => {
  const f = await fixture()
  try {
    await f.h.database.execute("UPDATE generations SET created_at='2035-06-01T00:15:00.000Z' WHERE id='generation'")
    await f.run(); expect(f.messages).toEqual([{ kind: 'submit', generationId: 'generation' }]); f.messages.length = 0
    await f.h.database.execute("UPDATE generations SET created_at='2035-06-01T00:14:59.999Z' WHERE id='generation'")
    await f.run(); expect(f.messages).toEqual([])
    expect(await f.h.read({ userId: 'owner', orderId: 'missing', generationId: 'generation' }))
      .toMatchObject({ balance: 20, grants: 20, ledger: 20, generation: 'failed' })
    expect(await f.h.read({ userId: 'other', orderId: 'missing', generationId: 'other-generation' }))
      .toMatchObject({ balance: 10, grants: 10, ledger: 10 })
    expect(await f.h.database.query("SELECT delta,idempotency_key FROM credit_ledger WHERE reason='generation_refund'"))
      .toEqual([{ delta: 10, idempotency_key: 'generation_refund:generation' }])
    expect(await f.h.database.query('SELECT dedupe_key,template,status FROM email_outbox'))
      .toEqual([{ dedupe_key: 'generation_failed:generation', template: 'generation_failed', status: 'skipped' }])
    const after = await f.snapshot(); await f.run(); expect(await f.snapshot()).toEqual(after)
  } finally { await f.close() }
})
it('原生候选按updated_at升序且LIMIT50，真实准入额外任务不复制账务SQL', async () => {
  const f = await fixture()
  try {
    const create = createPostgresGenerationCreateStore(f.h.pool!)
    for (let i = 0; i < 55; i++) {
      const id = `extra-${String(i).padStart(2, '0')}`, userId = `recovery-owner-${i}`, uploadId = `recovery-upload-${i}`
      // 每个真实账户只有一个active任务，保现并发上限3；不靠改quota造分页数据。
      await f.h.database.execute('INSERT INTO users(id,email,created_at) VALUES ($1,$2,$3)', [userId, `${userId}@example.test`, recent])
      await f.h.database.execute(`INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,write_state,created_at)
        VALUES ($1,$2,$3,'image/png',1,'ready',$4)`, [uploadId, userId, `uploads/${userId}/original`, recent])
      await withPostgresAccountTransaction(f.h.pool!, [userId], db => applyPostgresLedger(db,
        { userId, delta: 2, reason: 'purchase', idempotencyKey: `recovery-seed:${userId}` }, recent))
      await create.create({ id, userId, uploadId, templateId: 'default', durationId: 'short',
        durationSeconds: 5, creditsCost: 1, provider: 'fal', providerMeta: null, dailyCap: 0, now: recent })
      await f.h.database.execute('UPDATE generations SET updated_at=$1 WHERE id=$2', [new Date(Date.parse(stale) - (55 - i) * 1000).toISOString(), id])
    }
    const before = await f.snapshot(); await f.run()
    expect(f.messages).toEqual(Array.from({ length: 50 }, (_, i) => ({ kind: 'submit', generationId: `extra-${String(i).padStart(2, '0')}` })))
    expect(await f.snapshot()).toEqual(before)
  } finally { await f.close() }
})
it('实际SELECT故障原Error/stack不转空列表，整表不变', async () => {
  const f = await fixture()
  try {
    const before = await f.snapshot(); await f.h.database.execute('ALTER TABLE generations RENAME TO missing_recovery_generations')
    const observed = observeRecoveryDriver(f.h); let failure: unknown
    try { await recoverStaleJobs({ ...f.deps, store: createPostgresJobRecoveryStore(observed.native.pool!) }, now) }
    catch (error) { failure = error }
    finally { await f.h.database.execute('ALTER TABLE missing_recovery_generations RENAME TO generations') }
    expect(observed.errors).toHaveLength(1); expect(failure).toBe(observed.errors[0]!.error)
    expect(failure).toBeInstanceOf(Error); expect(failure instanceof Error ? failure.stack : undefined).toBe(observed.errors[0]!.stack)
    expect(await f.snapshot()).toEqual(before); expect(f.messages).toEqual([])
  } finally { await f.close() }
})
