import { describe, expect, it } from 'vitest'
import type { GenerationCreateCommand } from '../../src/server/generations/creation-store'
import { createPostgresGenerationCreateStore } from '../../src/server/platform/database/postgres-generation-create-store'
import { createPostgresMediaRetentionUploadStore } from '../../src/server/platform/database/postgres-media-retention-upload-store'
import { ApiError } from '../../src/server/util'
import { setupMediaRetentionFixture } from './media-retention-fixture'
import { assertRetentionRaceSnapshot, boundedRetention, closeRetentionRaceClients, expectedRetentionClaim,
  openRetentionRaceClient, settleRetention, waitRetentionBlocker, withRetentionClaim,
  type RetentionRaceSnapshot } from './media-retention-race-support'

/** 新任务全行来自准入命令与数据库默认值，不从实际返回结果填充业务期望。 */
function expectedGeneration(c: GenerationCreateCommand) {
  return {
    id: c.id, user_id: c.userId, template_id: c.templateId, duration_id: c.durationId,
    duration_seconds: c.durationSeconds, credits_cost: c.creditsCost, upload_id: c.uploadId,
    status: 'queued', provider: c.provider, provider_request_id: null, provider_meta: c.providerMeta,
    output_r2_key: null, error_code: null, error_message: null, attempts: 0, refunded: 0,
    provider_cost_cents: null, created_at: c.now, started_at: null, completed_at: null,
    updated_at: c.now, expired_at: null, removed_at: null, share_id: null,
    share_poster_key: null, shared_at: null,
  }
}

/** 只允许新任务、五分扣费及对应批次分配；随机流水ID仅验证既有格式。 */
function expectedAdmission(before: RetentionRaceSnapshot, c: GenerationCreateCommand): RetentionRaceSnapshot {
  const grants = before.credit_grants.filter(row => row.user_id === c.userId)
  expect(grants).toHaveLength(1)
  expect(grants[0].remaining).toBe(10)
  const ledgerKey = `generation:${c.id}`
  return {
    ...before,
    generations: [...before.generations, expectedGeneration(c)],
    users: before.users.map(row => row.id === c.userId ? { ...row, credits: 5 } : row),
    credit_grants: before.credit_grants.map(row => row.id === grants[0].id ? { ...row, remaining: 5 } : row),
    credit_ledger: [...before.credit_ledger, {
      id: '<generated-ledger-id>', user_id: c.userId, delta: -5,
      reason: 'generation', ref_id: c.id, idempotency_key: ledgerKey, note: null, created_at: c.now,
    }],
    credit_allocations: [...before.credit_allocations, { ledger_key: ledgerKey, grant_id: grants[0].id, amount: 5 }],
  }
}

describe('PG生成准入与上传到期认领真实锁竞争', () => {
  for (const first of ['admission', 'retention'] as const) {
    it(`${first}先持上传锁，另一原生事务等待真实提交后复核资格`, async () => {
      const f = await setupMediaRetentionFixture('postgres')
      const clients: Array<Awaited<ReturnType<typeof openRetentionRaceClient>>> = []
      const running: Array<ReturnType<typeof settleRetention>> = []
      try {
        const command: GenerationCreateCommand = {
          id: 'admission-race', userId: f.ids.owner, templateId: 'style', durationId: 'short',
          durationSeconds: 5, creditsCost: 5, uploadId: f.ids.upload, provider: 'mock',
          providerMeta: null, now: f.now, dailyCap: 0,
        }
        const retentionCommand = { uploadId: f.ids.upload, eligibleBefore: f.uploadBefore, now: f.now }
        const claim = expectedRetentionClaim({ id: f.ids.upload, userId: f.ids.owner,
          key: f.keys.upload, hash: null }, f.now)
        clients.push(await openRetentionRaceClient(f.h.pool!, true))
        clients.push(await openRetentionRaceClient(f.h.pool!))
        const [a, b] = clients
        expect(a.pid).not.toBe(b.pid)
        // 门只延后真实COMMIT；生产store仍执行原有账户锁、上传锁和全部业务SQL。
        const admission = createPostgresGenerationCreateStore(first === 'admission' ? a.pool : b.pool)
        const retention = createPostgresMediaRetentionUploadStore(first === 'retention' ? a.pool : b.pool)
        const firstTask = settleRetention<unknown>(first === 'admission'
          ? admission.create(command) : retention.claimUpload(retentionCommand))
        running.push(firstTask)
        await boundedRetention(Promise.race([a.reached, firstTask.then(result => {
          if (result.status === 'rejected') throw result.reason
          throw new Error('First transaction missed real COMMIT gate')
        })]))
        expect(a.ended()).toBeNull()
        expect(a.releases()).toBe(0)
        const secondTask = settleRetention<unknown>(first === 'admission'
          ? retention.claimUpload(retentionCommand) : admission.create(command))
        running.push(secondTask)
        const blockers = await waitRetentionBlocker(f.h.pool!, a.pid, b.pid, secondTask)
        expect(blockers).toContain(a.pid)
        expect(b.ended()).toBeNull()
        await assertRetentionRaceSnapshot(f, f.before, Object.values(f.keys))
        a.releaseGate()
        const firstResult = await boundedRetention(firstTask)
        const secondResult = await boundedRetention(secondTask)
        if (first === 'admission') {
          expect(firstResult).toEqual({ status: 'fulfilled', value: expectedGeneration(command) })
          expect(secondResult).toEqual({ status: 'fulfilled', value: { kind: 'ineligible' } })
          expect(b.ended()).toBe('COMMIT')
          // 只归一化不可预测的流水ID，避免全行排序受随机值影响；业务字段原样比较。
          const snapshot = async () => {
            const actual = await f.snapshot()
            const added = actual.credit_ledger.filter(row => row.idempotency_key === `generation:${command.id}`)
            expect(added).toHaveLength(1)
            expect(added[0].id).toMatch(/^led_[A-Za-z0-9_-]+$/)
            return { ...actual, credit_ledger: actual.credit_ledger.map(row =>
              row.idempotency_key === `generation:${command.id}` ? { ...row, id: '<generated-ledger-id>' } : row) }
          }
          await assertRetentionRaceSnapshot({ ...f, snapshot }, expectedAdmission(f.before, command), Object.values(f.keys))
        } else {
          expect(firstResult).toEqual({ status: 'fulfilled', value: { kind: 'prepared', ...claim } })
          expect(secondResult.status).toBe('rejected')
          if (secondResult.status !== 'rejected') throw new Error('Expired upload admission unexpectedly succeeded')
          expect(secondResult.reason).toBeInstanceOf(ApiError)
          expect(secondResult.reason).toMatchObject({ status: 400, code: 'invalid_upload' })
          expect(secondResult.reason.stack).toContain('invalid_upload')
          expect(b.ended()).toBe('ROLLBACK')
          await assertRetentionRaceSnapshot(f, withRetentionClaim(f.before, claim), Object.values(f.keys))
        }
        expect(a.ended()).toBe('COMMIT')
        for (const client of clients) expect(client.releases()).toBe(1)
        process.stdout.write(`retention admission evidence ${JSON.stringify({ first, holder: a.pid,
          waiter: b.pid, blockers, holderEnd: a.ended(), waiterEnd: b.ended(),
          logicalReleases: clients.map(client => client.releases()) })}\n`)
      } finally {
        for (const client of clients) client.releaseGate()
        await Promise.allSettled(running)
        try { await closeRetentionRaceClients(clients) } finally { await f.h.close() }
      }
    })
  }
})
