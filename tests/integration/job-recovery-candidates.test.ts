import { expect, it } from 'vitest'
import { ledgerStatements, type LedgerEntry } from '../../src/server/credits'
import { recoverStaleJobs } from '../../src/server/job-recovery'
import { createD1JobRecoveryStore } from '../../src/server/platform/database/d1-job-recovery-store'
import { createPostgresJobRecoveryStore } from '../../src/server/platform/database/postgres-job-recovery-store'
import { createD1GenerationCreateStore } from '../../src/server/platform/database/d1-generation-create-store'
import { createPostgresGenerationCreateStore } from '../../src/server/platform/database/postgres-generation-create-store'
import { applyPostgresLedger } from '../../src/server/platform/database/postgres-credits'
import { withPostgresAccountTransaction } from '../../src/server/platform/database/postgres-transactions'
import { setupInitialSubmission } from './submission-initial-contract'
import { recoveryStoreSnapshot } from './takedown-recovery-store-fixture'
import type { VideoJobMessage } from '../../src/server/platform/queue'

for (const backend of ['d1', 'postgres'] as const) it(`${backend}下架及到期候选不挤占恢复名额且扫描只读`, async () => {
  const h = await setupInitialSubmission(backend, false)
  const recent = '2035-06-01T00:30:00.000Z', stale = '2035-06-01T00:50:00.000Z'
  const mark = (n: number) => h.d1 ? '?' : `$${n}`
  try {
    const create = h.d1 ? createD1GenerationCreateStore(h.d1) : createPostgresGenerationCreateStore(h.pool!)
    for (let i = 0; i < 52; i++) {
      const userId = `candidate-owner-${i}`, uploadId = `candidate-upload-${i}`, id = `candidate-${i}`
      // 每个账户经真实入账和准入，只创建一个任务，遵守现有并发限制。
      await h.database.execute(`INSERT INTO users(id,email,created_at) VALUES (${mark(1)},${mark(2)},${mark(3)})`,
        [userId, `${userId}@example.test`, recent])
      await h.database.execute(`INSERT INTO uploads(id,user_id,r2_key,content_type,size_bytes,write_state,created_at)
        VALUES (${mark(1)},${mark(2)},${mark(3)},'image/png',1,'ready',${mark(4)})`, [uploadId, userId, `uploads/${userId}/original`, recent])
      const grant: LedgerEntry = { userId, delta: 2, reason: 'purchase', idempotencyKey: `candidate:${userId}` }
      if (h.d1) await h.d1.batch(ledgerStatements(h.d1, grant, recent))
      else await withPostgresAccountTransaction(h.pool!, [userId], db => applyPostgresLedger(db, grant, recent))
      await create.create({ id, userId, uploadId, templateId: 'default', durationId: 'short', durationSeconds: 5,
        creditsCost: 1, provider: 'fal', providerMeta: null, dailyCap: 0, now: recent })
      const flag = i % 2 ? 'removed_at' : 'expired_at', status = i % 3 ? 'queued' : 'processing'
      await h.database.execute(`UPDATE generations SET ${flag}=${mark(1)},status=${mark(2)},updated_at=${mark(3)} WHERE id=${mark(4)}`,
        [stale, status, stale, id])
    }
    await h.database.execute(`UPDATE generations SET created_at=${mark(1)},updated_at=${mark(2)} WHERE id='generation'`,
      [recent, '2035-06-01T00:54:00.000Z'])
    await h.database.execute(`UPDATE generations SET updated_at=${mark(1)} WHERE id='other-generation'`, ['2035-06-01T01:00:00.000Z'])
    const store = h.d1 ? createD1JobRecoveryStore(h.d1) : createPostgresJobRecoveryStore(h.pool!)
    const before = await recoveryStoreSnapshot(h), messages: VideoJobMessage[] = []
    expect((await store.scanStale('2035-06-01T00:55:00.000Z')).map(row => row.id)).toEqual(['generation'])
    await recoverStaleJobs({ store, enqueue: async message => { messages.push(message) },
      fail: async () => { throw new Error('不应执行超时退款') },
      reportUnknown: () => { throw new Error('不应出现未知提交') } }, Date.parse('2035-06-01T01:00:00.000Z'))
    expect(messages).toEqual([{ kind: 'submit', generationId: 'generation' }])
    expect(await recoveryStoreSnapshot(h)).toEqual(before)
  } finally { await h.close() }
})
