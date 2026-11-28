import { expect, test, vi } from 'vitest'
import { createBusinessHarness, type BusinessBackend } from './business-harness'
import { createD1CreditTransactions } from '../../src/server/platform/database/d1-transactions'
import { withPostgresAccountTransaction } from '../../src/server/platform/database/postgres-transactions'
import { applyPostgresLedger } from '../../src/server/platform/database/postgres-credits'

const seed = { userId: 'same-user', orderId: 'same-order', generationId: 'same-generation' }
for (const backend of ['d1', 'postgres'] satisfies BusinessBackend[]) {
  test(`${backend}: 共用场景核对原子入账及订单状态，两个场景相互隔离`, async () => {
    const first = await createBusinessHarness(backend)
    const second = await createBusinessHarness(backend)
    try {
      await first.seed(seed)
      await second.seed(seed)
      const entry = { userId: seed.userId, delta: 10, reason: 'purchase' as const, idempotencyKey: `order:${seed.orderId}` }
      // 这里只组合已有领域能力验证设施，不重新实现支付判断。
      if (first.d1) {
        await createD1CreditTransactions(first.d1).execute({ accountIds: [seed.userId], steps: [
          { kind: 'ledger', entry }, { kind: 'write', sql: "UPDATE orders SET status='paid' WHERE id=?", parameters: [seed.orderId] },
        ] })
      } else {
        await withPostgresAccountTransaction(first.pool!, [seed.userId], async (db) => {
          await applyPostgresLedger(db, entry)
          await db.execute("UPDATE orders SET status='paid' WHERE id=$1", [seed.orderId])
        })
      }
      expect(await first.read(seed)).toEqual({ balance: 10, ledger: 10, grants: 10, order: 'paid', generation: 'queued' })
      expect(await second.read(seed)).toEqual({ balance: 0, ledger: 0, grants: 0, order: 'pending', generation: 'queued' })
      await first.close()
      await first.close()
      expect((await second.read(seed)).order).toBe('pending')
    } finally { await Promise.all([first.close(), second.close()]) }
  })
}

test('错误后端及非批准 PG 目标直接拒绝，不使用隐式默认数据库', async () => {
  await expect(createBusinessHarness('other' as BusinessBackend)).rejects.toThrow('Unknown business test backend')
  await expect(createBusinessHarness('postgres', { TEST_DATABASE_URL: 'postgres://x:x@127.0.0.1:5432/app' })).rejects.toThrow('不是批准的独立测试目标')
})


test('初始化失败时即使清理也失败，仍保留原始数据库异常和堆栈', async () => {
  const postgresModule = await import('./postgres-harness')
  const migrationModule = await import('../../scripts/migrate-postgres.ts')
  const resource = await postgresModule.createPostgresHarness()
  const original = new Error('original migration constraint failure')
  const cleanup = new Error('cleanup connection failure')
  const create = vi.spyOn(postgresModule, 'createPostgresHarness').mockResolvedValue({ ...resource, close: async () => { throw cleanup } })
  const migration = vi.spyOn(migrationModule, 'migratePostgres').mockRejectedValue(original)
  try {
    await expect(createBusinessHarness('postgres')).rejects.toBe(original)
    expect(original.stack).toContain('original migration constraint failure')
  } finally {
    create.mockRestore()
    migration.mockRestore()
    await resource.close()
  }
})
